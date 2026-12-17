'use strict';
/**
 * Local AI Agent Harness Runner for CrewFlashMob Functional E2E Scenarios.
 *
 * Detects installed local AI CLI harnesses (Codex, Claude Code, Gemini CLI,
 * Grok CLI, Antigravity CLI, Cursor Agent, GitHub Copilot CLI, OpenCode, Pi),
 * builds an isolated sandbox E2E prompt, invokes the real local harness in
 * headless/non-interactive mode so agents develop artifacts from scratch, and
 * captures transcripts, git diffs, artifact inventories, and timing metrics.
 *
 * Zero external dependencies (Node.js >= 18).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const {
  detectRuntimeHarness,
  describeProviderPolicy,
  DEFAULT_AGENT_TURN_LIMITS,
  computeWorkAnchoredTurnBudget,
} = require('./harness');
const { TURN_CAP_ALERT_PHRASES } = require('./board-audit');
const {
  OFFICIAL_HANDLES,
  READ_ONLY_FENCE_PERSONAS,
  filterScopedPersonas,
  normalizePersonaMountId,
} = require('./flashmob');
const { resolvePersonaPluginDirs } = require('./crew-infra');
const {
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
  inspectHostModelHealth,
  selectRoleExecutionPolicy,
  runBoundedLaunchCheck,
} = require('./host-capabilities');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  VALID_PROMPT_WEIGHTS: COMPILER_PROMPT_WEIGHTS,
  PERSONA_PROMPT_SPECS,
  PERSONA_ALIASES,
  compilePersonaPrompt,
} = require('./prompt-compiler');

const REPO_ROOT = path.resolve(__dirname, '..');
const FLASHMOB_CLI_JS = path.join(REPO_ROOT, 'bin', 'crew-flashmob.js');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes per scenario
const MIN_TIMEOUT_SEC = 10;
const MAX_TIMEOUT_SEC = 3600;
const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_TELEMETRY_OUTPUT_TAIL_BYTES = 32 * 1024;
const MAX_SANDBOX_PLAN_BYTES = 64 * 1024;

let waveTelemetryMod = null;
function loadWaveTelemetry() {
  if (!waveTelemetryMod) {
    waveTelemetryMod = require('./wave-telemetry');
  }
  return waveTelemetryMod;
}

let resourceLimitsMod = null;
function loadResourceLimits() {
  if (!resourceLimitsMod) {
    resourceLimitsMod = require('./resource-limits');
  }
  return resourceLimitsMod;
}

let optimizeHarnessesMod = null;
function loadOptimizeHarnesses() {
  if (!optimizeHarnessesMod) {
    optimizeHarnessesMod = require('../scripts/optimize-harnesses');
  }
  return optimizeHarnessesMod;
}

let piCrewGuardMod = null;
function loadPiCrewGuard() {
  if (!piCrewGuardMod) {
    piCrewGuardMod = require('../hooks/pi-crew-guard');
  }
  return piCrewGuardMod;
}

const DANGEROUS_ENV_VARS = Object.freeze([
  'NODE_OPTIONS',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
]);

const NESTED_SESSION_ENV_VARS = Object.freeze([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'ANTIGRAVITY_SESSION_ID',
  'AGY_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_AGENT',
  'AGY_CONFIG_DIR',
  'CODEX_THREAD_ID',
  'GROK_SESSION_ID',
]);

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
]);

const HARNESS_PRIORITY = Object.freeze([
  'codex',
  'claude',
  'gemini',
  'grok',
  'antigravity',
  'cursor',
  'copilot',
  'opencode',
  'pi',
]);

const MCP_REQUIRED_UI_PERSONAS = Object.freeze(new Set(['hipster']));

function parseTeamOverride(rawTeam) {
  if (rawTeam === undefined || rawTeam === null || rawTeam === false || rawTeam === '') {
    return null;
  }
  const items = Array.isArray(rawTeam)
    ? rawTeam.map((v) => String(v || '').trim()).filter(Boolean)
    : typeof rawTeam === 'string'
      ? rawTeam.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  if (items.length === 0) return null;

  const isAll = items.some((s) => s.toLowerCase() === 'all');
  if (isAll) {
    return {
      isAll: true,
      explicitNamed: new Set(),
      personas: ['flashmob', ...Object.keys(OFFICIAL_HANDLES).filter((id) => id !== 'headhoncho')],
    };
  }

  const personas = [];
  const explicitNamed = new Set();
  for (const item of items) {
    const id = normalizePersonaMountId(item);
    if (!id) continue;
    explicitNamed.add(id);
    if (!personas.includes(id)) personas.push(id);
  }
  return personas.length > 0 ? { isAll: false, explicitNamed, personas } : null;
}

function isReadOnlyFencePluginDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const parts = dirPath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const fenceId of READ_ONLY_FENCE_PERSONAS) {
    if (parts.includes(fenceId) || parts.includes(`${fenceId}-local`)) {
      return true;
    }
  }
  return false;
}

function sliceRequiresMcp({ activePersonas = [], hasWebUi = undefined, requireMcp = false } = {}) {
  if (requireMcp === true) return true;
  if (hasWebUi !== true) return false;
  for (const raw of Array.isArray(activePersonas) ? activePersonas : []) {
    const id = normalizePersonaMountId(raw);
    if (id && MCP_REQUIRED_UI_PERSONAS.has(id)) return true;
  }
  return false;
}

function lookupPluginDirFromMap(mapOrObj, personaId) {
  if (!mapOrObj || typeof personaId !== 'string') return null;
  const keys = personaId === 'flashmob' ? ['flashmob', 'crew-flashmob'] : [personaId];
  for (const key of keys) {
    const val = mapOrObj instanceof Map ? mapOrObj.get(key) : Object.prototype.hasOwnProperty.call(mapOrObj, key) ? mapOrObj[key] : null;
    if (typeof val === 'string' && val.trim() && !val.includes('\0') && !/[\x00-\x1f\x7f]/.test(val)) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Resolve minimal scoped `activePersonas` and `--plugin-dir` list for a Claude
 * Code invocation. Isolates global plugins and defaults to CrewFlashMob + the
 * slice/stage's active persona(s), never mounting all 16 globally installed
 * plugins and never mounting read-only write-fencing plugins (`tinfoil`) on
 * writable sessions.
 */
function resolveClaudeScopedPlugins(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const isWritable = opts.writes !== false;
  const allowReadOnlyFence =
    opts.allowReadOnlyFence === true || (!isWritable && opts.allowReadOnlyFence !== false);
  const explicitTeam = parseTeamOverride(opts.team);
  const hasWebUi = typeof opts.hasWebUi === 'boolean' ? opts.hasWebUi : undefined;

  const rawPersonas = [];
  if (opts.includeFlashmob !== false && opts.topology !== 'single-freehand') {
    rawPersonas.push('flashmob');
  }
  if (Array.isArray(opts.activePersonas)) {
    rawPersonas.push(...opts.activePersonas);
  }
  if (typeof opts.slicePersona === 'string' && opts.slicePersona.trim()) {
    rawPersonas.push(opts.slicePersona.trim());
  }
  if (typeof opts.persona === 'string' && opts.persona.trim()) {
    rawPersonas.push(opts.persona.trim());
  }
  if (explicitTeam) {
    rawPersonas.push(...explicitTeam.personas);
  }

  let scopedPersonas;
  if (opts.topology === 'single-freehand' && !explicitTeam && !opts.activePersonas && !opts.slicePersona && !opts.persona && !Array.isArray(opts.pluginDirs)) {
    scopedPersonas = [];
  } else if (explicitTeam && !explicitTeam.isAll) {
    // Preserve caller's explicit --team roster while still protecting writable sessions from read-only fence hooks
    scopedPersonas = [];
    const seen = new Set();
    for (const raw of rawPersonas) {
      const id = normalizePersonaMountId(raw);
      if (!id || seen.has(id)) continue;
      if (READ_ONLY_FENCE_PERSONAS.has(id) && (isWritable || !allowReadOnlyFence)) continue;
      seen.add(id);
      scopedPersonas.push(id);
    }
  } else {
    scopedPersonas = filterScopedPersonas(rawPersonas, {
      writes: isWritable,
      hasWebUi,
      allowReadOnlyFence,
    });
  }

  // If caller passed explicit pluginDirs, validate/filter and return directly
  if (Array.isArray(opts.pluginDirs)) {
    const dedupDirs = [];
    const seenDirs = new Set();
    for (const rawDir of opts.pluginDirs) {
      if (typeof rawDir !== 'string') continue;
      const trimmed = rawDir.trim();
      if (!trimmed || trimmed.includes('\0') || /[\x00-\x1f\x7f]/.test(trimmed)) continue;
      if (isWritable && !allowReadOnlyFence && isReadOnlyFencePluginDir(trimmed)) continue;
      if (seenDirs.has(trimmed)) continue;
      seenDirs.add(trimmed);
      dedupDirs.push(trimmed);
    }
    return {
      activePersonas: scopedPersonas,
      pluginDirs: dedupDirs,
    };
  }

  if (scopedPersonas.length === 0) {
    return { activePersonas: [], pluginDirs: [] };
  }

  const resolvedDirs = [];
  const seenDirs = new Set();
  const missingPersonas = [];
  const pushDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const trimmed = dir.trim();
    if (isWritable && !allowReadOnlyFence && isReadOnlyFencePluginDir(trimmed)) return;
    if (!seenDirs.has(trimmed)) {
      seenDirs.add(trimmed);
      resolvedDirs.push(trimmed);
    }
  };

  for (const personaId of scopedPersonas) {
    const mapped = lookupPluginDirFromMap(opts.pluginDirResolver, personaId);
    if (mapped) {
      pushDir(mapped);
    } else {
      missingPersonas.push(personaId);
    }
  }

  if (missingPersonas.length > 0) {
    const diskMap = resolvePersonaPluginDirs(opts.env || process.env, 'claude', missingPersonas, {
      includeRepoRootFallback: true,
    });
    for (const personaId of missingPersonas) {
      const found = lookupPluginDirFromMap(diskMap, personaId);
      if (found) pushDir(found);
    }
  }

  return {
    activePersonas: scopedPersonas,
    pluginDirs: resolvedDirs,
  };
}

const CODEX_RESEARCH_PERSONAS = Object.freeze(new Set(['rainmaker', 'storyteller', 'redline']));
const VERIFIER_HANDLE_SUFFIXES = Object.freeze([
  '-auditor',
  '-reviewer',
  '-verifier',
  '-redteam',
  '-postmortem',
  '-triage',
]);

function resolveOptimizerLookupEnv(env, home) {
  if (env && typeof env === 'object') return env;
  if (typeof home === 'string' && home.trim()) {
    const resolvedHome = path.resolve(home.trim());
    return { HOME: resolvedHome, USERPROFILE: resolvedHome };
  }
  return process.env;
}

function isVerifierHandleOrRole({ slicePersona, persona, kind, role } = {}) {
  if (kind === 'verifier') return true;
  const normRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
  if (normRole === 'review' || normRole === 'verify' || normRole === 'triage') return true;
  for (const raw of [slicePersona, persona]) {
    if (typeof raw !== 'string') continue;
    const lower = raw.trim().toLowerCase();
    if (lower === 'verifier' || lower.startsWith('verifier-')) return true;
    if (VERIFIER_HANDLE_SUFFIXES.some((s) => lower.endsWith(s))) return true;
  }
  return false;
}

function resolveCodexSlicePersona({ slicePersona, persona, activePersonas, lane } = {}) {
  for (const raw of [slicePersona, persona]) {
    if (typeof raw === 'string' && raw.trim()) {
      const id = normalizePersonaMountId(raw.trim());
      if (id && id !== 'flashmob') return id;
    }
  }
  const normLane = typeof lane === 'string' ? lane.trim().toLowerCase() : '';
  if (normLane === 'value') return 'rainmaker';
  if (normLane === 'policy') return 'redline';
  if (normLane === 'narrative') return 'storyteller';
  if (Array.isArray(activePersonas)) {
    const nonCoord = [];
    for (const raw of activePersonas) {
      const id = normalizePersonaMountId(raw);
      if (id && id !== 'flashmob' && !nonCoord.includes(id)) nonCoord.push(id);
    }
    if (nonCoord.length === 1) return nonCoord[0];
  }
  return null;
}

function isCodexReadOnlyResearchSlice(opts = {}) {
  if (opts.writes === true) return false;
  if (isVerifierHandleOrRole(opts)) return false;
  const normRole = typeof opts.role === 'string' ? opts.role.trim().toLowerCase() : '';
  const normLane = typeof opts.lane === 'string' ? opts.lane.trim().toLowerCase() : '';
  const resolvedPersona = resolveCodexSlicePersona(opts);
  if (!resolvedPersona || !CODEX_RESEARCH_PERSONAS.has(resolvedPersona)) {
    return normRole === 'research' && opts.writes !== true;
  }
  if (opts.writes === false) return true;
  return (
    resolvedPersona === 'rainmaker' ||
    resolvedPersona === 'redline' ||
    normRole === 'research' ||
    normRole === 'value' ||
    normLane === 'value' ||
    normLane === 'policy'
  );
}

function hasTamperedGeminiReadonlyPolicy(env, home) {
  try {
    const lookupEnv = resolveOptimizerLookupEnv(env, home);
    const effHome =
      typeof home === 'string' && home.trim()
        ? path.resolve(home.trim())
        : path.resolve(getHomeDir(lookupEnv));
    const geminiDir = path.join(effHome, '.gemini');
    const policiesDir = path.join(geminiDir, 'policies');
    const policyPath = path.join(policiesDir, 'crew-verifier-readonly.json');
    for (const [candidate, expectDir] of [
      [geminiDir, true],
      [policiesDir, true],
      [policyPath, false],
    ]) {
      try {
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink()) return true;
        if (expectDir ? !st.isDirectory() : !st.isFile()) return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function hasTamperedCursorCliConfig(env, home) {
  try {
    const lookupEnv = resolveOptimizerLookupEnv(env, home);
    const effHome =
      typeof home === 'string' && home.trim()
        ? path.resolve(home.trim())
        : path.resolve(getHomeDir(lookupEnv));
    const rawOverride =
      lookupEnv && typeof lookupEnv.CURSOR_CONFIG_DIR === 'string'
        ? lookupEnv.CURSOR_CONFIG_DIR.trim()
        : '';
    const cursorDir = rawOverride ? path.resolve(rawOverride) : path.join(effHome, '.cursor');
    const cfgPath = path.join(cursorDir, 'cli-config.json');
    for (const [candidate, expectDir] of [
      [cursorDir, true],
      [cfgPath, false],
    ]) {
      try {
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink()) return true;
        if (expectDir ? !st.isDirectory() : !st.isFile()) return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function resolveSafeTempBaseDir() {
  const rawTmp = path.resolve(os.tmpdir());
  const darwinRootSymlinks = new Set(['/tmp', '/var', '/etc']);
  const baseTmp =
    process.platform === 'darwin' && darwinRootSymlinks.has(rawTmp)
      ? fs.realpathSync(rawTmp)
      : rawTmp;
  assertNoAncestorSymlinks(baseTmp, 'ephemeral slice temp root');
  const st = assertNotSymlinkIfExists(baseTmp, 'ephemeral slice temp root');
  if (!st || !st.isDirectory()) {
    throw new Error(`Invalid ephemeral slice temp root: ${baseTmp}`);
  }
  return baseTmp;
}

function cleanupInvocationPaths(cleanupPaths) {
  if (!Array.isArray(cleanupPaths) || cleanupPaths.length === 0) return;
  const allowedPrefixes = [];
  try {
    const baseTmp = resolveSafeTempBaseDir();
    allowedPrefixes.push(`${baseTmp}${path.sep}`);
    const realTmp = fs.realpathSync(baseTmp);
    if (realTmp !== baseTmp) {
      allowedPrefixes.push(`${realTmp}${path.sep}`);
    }
  } catch {
    // Proceed with fail-closed symlink checks below
  }
  for (const rawPath of cleanupPaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    try {
      const resolved = path.resolve(rawPath);
      if (
        allowedPrefixes.length > 0 &&
        !allowedPrefixes.some((prefix) => resolved.startsWith(prefix))
      ) {
        continue;
      }
      assertNoAncestorSymlinks(resolved, 'ephemeral invocation cleanup path');
      const st = assertNotSymlinkIfExists(resolved, 'ephemeral invocation cleanup path');
      if (!st) continue;
      if (st.isDirectory()) {
        fs.rmSync(resolved, { recursive: true, force: true });
      } else {
        fs.unlinkSync(resolved);
      }
    } catch {
      // Best-effort fail-closed cleanup; never follow symlinks or mask run outcome
    }
  }
}

function createEphemeralOpenCodeSliceConfigFile({ writes, owns } = {}) {
  const { buildEphemeralOpenCodeSliceConfig } = loadOptimizeHarnesses();
  const baseTmp = resolveSafeTempBaseDir();
  const ephemeralDir = fs.mkdtempSync(path.join(baseTmp, 'crew-opencode-slice-'));
  try {
    fs.chmodSync(ephemeralDir, 0o700);
    const sliceCfg = buildEphemeralOpenCodeSliceConfig({ writes, owns });
    const hasRawOwns =
      (Array.isArray(owns) && owns.length > 0) ||
      (typeof owns === 'string' && Boolean(owns.trim()));
    if (
      writes !== false &&
      hasRawOwns &&
      sliceCfg &&
      sliceCfg.permission &&
      sliceCfg.permission.edit &&
      sliceCfg.permission.edit['*'] === 'allow'
    ) {
      sliceCfg.permission.edit = {
        '*': 'deny',
        '.crew/flashmob/**': 'allow',
      };
    }
    const configPath = path.join(ephemeralDir, 'opencode.json');
    writeAtomicNoFollow(
      configPath,
      `${JSON.stringify(sliceCfg, null, 2)}\n`,
      'ephemeral OpenCode slice config',
      0o600,
      ephemeralDir
    );
    return { ephemeralDir, configPath };
  } catch (err) {
    cleanupInvocationPaths([ephemeralDir]);
    throw err;
  }
}

/**
 * Adapter table for invoking each local AI harness non-interactively against a
 * sandbox workspace directory. Never invokes a shell — always returns an argv
 * array suitable for `child_process.spawn(binary, args, { shell: false })`.
 */
const HARNESS_ADAPTERS = Object.freeze({
  codex: {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    binaries: ['codex'],
    buildInvocation({
      prompt,
      cwd,
      lastMessagePath,
      model,
      effort,
      writes,
      slicePersona,
      persona,
      activePersonas,
      role,
      lane,
      kind,
      env,
      home,
    }) {
      const lookupEnv = resolveOptimizerLookupEnv(env, home);
      const { hasCodexProfile } = loadOptimizeHarnesses();
      const isResearch = isCodexReadOnlyResearchSlice({
        writes,
        slicePersona,
        persona,
        activePersonas,
        role,
        lane,
        kind,
      });
      const isReadOnly = writes === false || isResearch;
      const sandboxMode = isReadOnly ? 'read-only' : 'workspace-write';

      let profile = null;
      if (isResearch && hasCodexProfile(lookupEnv, 'crew-research', { home })) {
        profile = 'crew-research';
      } else if (writes === false && hasCodexProfile(lookupEnv, 'crew-verifier', { home })) {
        profile = 'crew-verifier';
      } else if (!isReadOnly && hasCodexProfile(lookupEnv, 'crew-worker', { home })) {
        profile = 'crew-worker';
      }

      const args = [
        'exec',
        '-s',
        sandboxMode,
        ...(profile ? ['-p', profile] : []),
        '--skip-git-repo-check',
        '--ephemeral',
        '-C',
        cwd,
        '-o',
        lastMessagePath,
      ];
      if (model) args.push('-m', model);
      if (typeof effort === 'string' && /^[a-z0-9_-]{1,24}$/i.test(effort.trim())) {
        args.push('-c', `model_reasoning_effort="${effort.trim().toLowerCase()}"`);
      }
      args.push(prompt);
      return { args, stdinText: null };
    },
  },
  claude: {
    id: 'claude',
    name: 'Claude Code CLI',
    binaries: ['claude'],
    buildInvocation({
      prompt,
      model,
      pluginDirs,
      activePersonas,
      slicePersona,
      persona,
      team,
      writes,
      hasWebUi,
      allowReadOnlyFence,
      includeFlashmob,
      topology,
      mcpConfig,
      mcpConfigs,
      requireMcp,
      settingSources = '',
      strictMcpConfig = true,
      maxTurns = null,
      bypassPermissions = true,
      pluginDirResolver,
      env,
    }) {
      const permissionMode = bypassPermissions === false ? 'plan' : 'bypassPermissions';
      const args = [
        '-p',
        prompt,
        '--permission-mode',
        permissionMode,
        '--output-format',
        'text',
      ];
      if (settingSources !== null && settingSources !== undefined) {
        args.push('--setting-sources', String(settingSources));
      }
      if (strictMcpConfig !== false) {
        args.push('--strict-mcp-config');
      }

      const scoped = resolveClaudeScopedPlugins({
        pluginDirs,
        activePersonas,
        slicePersona,
        persona,
        team,
        writes,
        hasWebUi,
        allowReadOnlyFence,
        includeFlashmob,
        topology,
        pluginDirResolver,
        env,
      });
      for (const dir of scoped.pluginDirs) {
        args.push('--plugin-dir', dir);
      }

      const rawMcpConfigs = [];
      if (typeof mcpConfig === 'string' && mcpConfig.trim()) {
        rawMcpConfigs.push(mcpConfig.trim());
      }
      if (Array.isArray(mcpConfigs)) {
        for (const cfg of mcpConfigs) {
          if (typeof cfg === 'string' && cfg.trim()) {
            rawMcpConfigs.push(cfg.trim());
          }
        }
      }
      if (
        rawMcpConfigs.length > 0 &&
        sliceRequiresMcp({
          activePersonas: scoped.activePersonas,
          hasWebUi,
          requireMcp: Boolean(requireMcp),
        })
      ) {
        for (const cfg of rawMcpConfigs) {
          args.push('--mcp-config', cfg);
        }
      }

      if (
        Number.isInteger(maxTurns) &&
        maxTurns >= 10 &&
        maxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
      ) {
        args.push('--max-turns', String(maxTurns));
      }
      if (model) args.push('--model', model);
      return {
        args,
        stdinText: null,
        activePersonas: scoped.activePersonas,
        pluginDirs: scoped.pluginDirs,
      };
    },
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    binaries: ['gemini'],
    buildInvocation({ prompt, model, writes, bypassPermissions = true, env, home }) {
      const lookupEnv = resolveOptimizerLookupEnv(env, home);
      const args = ['-p', prompt];
      if (writes === false) {
        const { resolveGeminiReadonlyPolicyPath } = loadOptimizeHarnesses();
        const policyPath = resolveGeminiReadonlyPolicyPath(lookupEnv, { home });
        if (policyPath) {
          args.push('--policy', policyPath);
        } else if (bypassPermissions !== false && !hasTamperedGeminiReadonlyPolicy(lookupEnv, home)) {
          args.push('--approval-mode', 'yolo');
        }
      } else if (bypassPermissions !== false) {
        args.push('--approval-mode', 'yolo');
      }
      args.push('--skip-trust');
      if (model) args.push('-m', model);
      return { args, stdinText: null };
    },
  },
  grok: {
    id: 'grok',
    name: 'Grok CLI',
    binaries: ['grok'],
    buildInvocation({ cwd, promptFile, model, bypassPermissions = true }) {
      const args = [
        '--cwd',
        cwd,
        '--permission-mode',
        bypassPermissions === false ? 'plan' : 'bypassPermissions',
        ...(bypassPermissions === false ? ['--sandbox', 'enabled'] : ['--always-approve']),
        '--output-format',
        'plain',
        '--prompt-file',
        promptFile,
      ];
      if (model) args.push('--model', model);
      return { args, stdinText: null };
    },
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity CLI (agy)',
    binaries: ['agy'],
    buildInvocation({ prompt, model, effort, timeoutMs, bypassPermissions = true }) {
      const args = [
        '--print',
        prompt,
        '--mode',
        'auto',
        ...(bypassPermissions === false
          ? ['--sandbox', '--new-project', '--disable-slash-commands']
          : ['--dangerously-skip-permissions']),
        '--output-format',
        'text',
      ];
      if (timeoutMs && timeoutMs > 0) {
        args.push('--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`);
      }
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      return { args, stdinText: null };
    },
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor Agent CLI',
    binaries: ['cursor-agent'],
    buildInvocation({ prompt, model, writes, force, env, home }) {
      const lookupEnv = resolveOptimizerLookupEnv(env, home);
      const { hasManagedCursorCliConfig } = loadOptimizeHarnesses();
      const omitForce =
        force !== true &&
        (writes === false ||
          hasManagedCursorCliConfig(lookupEnv, { home }) ||
          hasTamperedCursorCliConfig(lookupEnv, home));
      const args = ['-p', prompt];
      if (!omitForce) {
        args.push('--force');
      }
      if (model) args.push('--model', model);
      return { args, stdinText: null };
    },
  },
  copilot: {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    binaries: ['copilot'],
    buildInvocation({ prompt, model, writes }) {
      const args = ['-p', prompt];
      if (writes !== false) {
        args.push('--allow-all-tools');
      }
      if (model) args.push('--model', model);
      return { args, stdinText: null };
    },
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode CLI',
    binaries: ['opencode', 'kilo'],
    buildInvocation({ prompt, model, writes, owns }) {
      const args = ['run'];
      if (model) args.push('--model', model);
      args.push(prompt);
      const hasOwns =
        (Array.isArray(owns) && owns.length > 0) ||
        (typeof owns === 'string' && Boolean(owns.trim()));
      if (writes === false || hasOwns) {
        const { ephemeralDir, configPath } = createEphemeralOpenCodeSliceConfigFile({
          writes,
          owns,
        });
        return {
          args,
          stdinText: null,
          envOverrides: { OPENCODE_CONFIG: configPath },
          cleanupPaths: [ephemeralDir],
        };
      }
      return { args, stdinText: null };
    },
  },
  pi: {
    id: 'pi',
    name: 'Pi Coding Agent CLI',
    binaries: ['omp', 'pi'],
    buildInvocation({ prompt, model, writes, owns }) {
      const args = ['-p', prompt];
      if (model) args.push('--model', model);
      const envOverrides = {};
      if (writes === false) {
        envOverrides.CREW_SLICE_READONLY = '1';
      }
      const hasOwns =
        (Array.isArray(owns) && owns.length > 0) ||
        (typeof owns === 'string' && Boolean(owns.trim()));
      if (hasOwns) {
        const { parseSliceOwns } = loadPiCrewGuard();
        const parsedOwns = parseSliceOwns(owns);
        envOverrides.CREW_SLICE_OWNS =
          parsedOwns.length > 0 ? parsedOwns.join(',') : '.crew/flashmob/**';
      }
      if (Object.keys(envOverrides).length > 0) {
        return { args, stdinText: null, envOverrides };
      }
      return { args, stdinText: null };
    },
  },
});

function normalizeHarnessAlias(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'agy') return 'antigravity';
  if (val === 'claude-code') return 'claude';
  if (val === 'gemini-cli') return 'gemini';
  if (val === 'omp' || val === 'oh-my-pi') return 'pi';
  if (val === 'kilo') return 'opencode';
  return val;
}

function validateSafeOptionString(raw, flagName, maxLen = 128) {
  if (raw === undefined || raw === null) return null;
  const val = String(raw).trim();
  if (!val || val.length > maxLen) {
    throw new Error(`Invalid ${flagName}: must be 1..${maxLen} non-control characters`);
  }
  for (let i = 0; i < val.length; i += 1) {
    const code = val.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error(`Invalid ${flagName}: control characters are not allowed`);
    }
  }
  return val;
}

function parseTimeoutSeconds(raw, fallback = DEFAULT_TIMEOUT_MS / 1000) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid --timeout '${str}': expected integer seconds (${MIN_TIMEOUT_SEC}..${MAX_TIMEOUT_SEC})`);
  }
  const n = Number.parseInt(str, 10);
  if (n < MIN_TIMEOUT_SEC || n > MAX_TIMEOUT_SEC) {
    throw new Error(`Invalid --timeout ${n}: must be between ${MIN_TIMEOUT_SEC} and ${MAX_TIMEOUT_SEC} seconds`);
  }
  return n;
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaryOnPath(binaryName, env = process.env) {
  const pathVal = String((env && env.PATH) || '');
  if (!pathVal) return null;
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  if (env && env.HOME && process.platform !== 'win32') {
    for (const extra of [
      path.join(env.HOME, '.local', 'bin'),
      path.join(env.HOME, '.grok', 'bin'),
      path.join(env.HOME, '.trogdor', 'shims'),
    ]) {
      if (!dirs.includes(extra)) dirs.push(extra);
    }
  }
  const exts =
    process.platform === 'win32'
      ? String((env && env.PATHEXT) || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function detectAvailableHarnesses(env = process.env) {
  return HARNESS_PRIORITY.map((id) => {
    const adapter = HARNESS_ADAPTERS[id];
    let binary = adapter.binaries[0];
    let binaryPath = null;
    for (const candidate of adapter.binaries) {
      const found = findBinaryOnPath(candidate, env);
      if (found) {
        binary = candidate;
        binaryPath = found;
        break;
      }
    }
    return {
      id: adapter.id,
      name: adapter.name,
      binary,
      binaryPath,
      available: Boolean(binaryPath),
    };
  });
}

function resolveHarnessSelection(requested = 'auto', env = process.env, { harnessBin = null } = {}) {
  const normalized = normalizeHarnessAlias(requested || 'auto');

  if (harnessBin) {
    const resolvedBin = path.resolve(harnessBin);
    if (!isExecutableFile(resolvedBin)) {
      throw new Error(`--harness-bin is not an executable file: ${resolvedBin}`);
    }
    if (!normalized || normalized === 'auto' || !Object.prototype.hasOwnProperty.call(HARNESS_ADAPTERS, normalized)) {
      throw new Error(
        `--harness-bin requires an explicit supported --harness <id> (supported: ${HARNESS_PRIORITY.join(', ')})`
      );
    }
    const adapter = HARNESS_ADAPTERS[normalized];
    return {
      id: adapter.id,
      name: adapter.name,
      binary: path.basename(resolvedBin),
      binaryPath: resolvedBin,
      available: true,
      reason: 'explicit --harness-bin',
    };
  }

  const detected = detectAvailableHarnesses(env);

  if (normalized === '' || normalized === 'auto') {
    const runtime = detectRuntimeHarness(env);
    if (runtime.host) {
      const activeMatch = detected.find((h) => h.id === runtime.host && h.available);
      if (activeMatch) {
        return { ...activeMatch, reason: `active runtime (${runtime.source})` };
      }
    }
    const firstAvailable = detected.find((h) => h.available);
    if (firstAvailable) {
      return { ...firstAvailable, reason: 'first detected on PATH' };
    }
    throw new Error(
      `No supported local AI agent harness CLI found on PATH (checked: ${HARNESS_PRIORITY.map((id) => HARNESS_ADAPTERS[id].binaries.join('/')).join(', ')}). Install a harness or pass --harness <id>.`
    );
  }

  if (!Object.prototype.hasOwnProperty.call(HARNESS_ADAPTERS, normalized)) {
    throw new Error(
      `Unsupported harness '${requested}'. Supported harnesses: ${HARNESS_PRIORITY.join(', ')}.`
    );
  }
  const found = detected.find((h) => h.id === normalized);
  if (!found || !found.available) {
    throw new Error(
      `Harness '${normalized}' (${HARNESS_ADAPTERS[normalized].name}) was requested, but '${HARNESS_ADAPTERS[normalized].binaries.join('/')}' was not found on PATH.`
    );
  }
  return { ...found, reason: 'explicit --harness' };
}

function resolveHarnessList(requested = 'auto', env = process.env, { harnessBin = null } = {}) {
  const parts = String(requested || 'auto')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return [resolveHarnessSelection('auto', env, { harnessBin })];
  if (harnessBin && parts.length !== 1) {
    throw new Error('--harness-bin requires exactly one explicit --harness <id>');
  }
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const resolved = resolveHarnessSelection(part, env, { harnessBin });
    if (!seen.has(resolved.id)) {
      seen.add(resolved.id);
      out.push(resolved);
    }
  }
  return out;
}

/**
 * Extracts the fenced copy-paste `/crew-flashmob` prompt from a scenario's
 * PROMPT.md file, falling back to the full file if no fenced block exists.
 * Uses a strictly O(N) indexOf fence scan (zero regex backtracking).
 */
function extractPromptBlock(promptMarkdown) {
  const raw = String(promptMarkdown || '');
  let flashmobFallback = null;
  let pos = 0;
  while (pos < raw.length) {
    const openIdx = raw.indexOf('```', pos);
    if (openIdx === -1) break;
    const nlIdx = raw.indexOf('\n', openIdx + 3);
    if (nlIdx === -1) break;
    let infoEnd = nlIdx;
    if (infoEnd > openIdx + 3 && raw[infoEnd - 1] === '\r') {
      infoEnd -= 1;
    }
    const info = raw.slice(openIdx + 3, infoEnd);
    const closeIdx = raw.indexOf('```', nlIdx + 1);
    if (closeIdx === -1) break;
    const body = raw.slice(nlIdx + 1, closeIdx);
    if (info === 'text') {
      return body.trim();
    }
    if (flashmobFallback === null && body.startsWith('/crew-flashmob')) {
      flashmobFallback = body.trim();
    }
    pos = closeIdx + 3;
  }
  if (flashmobFallback !== null) return flashmobFallback;
  return raw.trim();
}

function buildE2ePrompt(scenario, harnessId, sandboxDir, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const topology = typeof opts.topology === 'string' ? opts.topology.trim().toLowerCase() : 'flashmob-guided';
  const defaultWeightForTopo =
    topology === 'single-freehand' || topology === 'flashmob-lean' ? 'lean' : 'guided';
  const rawWeight =
    typeof opts.promptWeight === 'string' && opts.promptWeight.trim()
      ? opts.promptWeight.trim().toLowerCase()
      : defaultWeightForTopo;
  const promptWeight =
    rawWeight === 'ultra_lean' || rawWeight === 'ultralean'
      ? 'ultra-lean'
      : rawWeight === 'frontier_lean' || rawWeight === 'frontier-lean'
        ? 'lean'
        : rawWeight === 'guided_crutch' || rawWeight === 'guided-crutch'
          ? 'guided'
          : rawWeight === 'auto'
            ? defaultWeightForTopo
            : rawWeight;
  const rawStyle = typeof opts.promptStyle === 'string' ? opts.promptStyle.trim().toLowerCase() : '';
  const hasExplicitPromptStyle = Boolean(rawStyle && rawStyle !== 'auto');
  const customGuidance = typeof opts.customGuidance === 'string' ? opts.customGuidance.trim() : '';
  const fullAuto = Boolean(opts.fullAuto || opts.fullAutoPushback);
  const rawMd = fs.readFileSync(scenario.promptPath, 'utf8');
  const corePrompt = extractPromptBlock(rawMd);
  const slug = scenario.meta.slug;

  let activeTopicBlock = [];
  try {
    const topicPath = path.join(sandboxDir, 'topic-brief.json');
    const topicSt = assertNotSymlinkIfExists(topicPath, 'topic-brief.json');
    if (topicSt && topicSt.isFile()) {
      const topic = JSON.parse(readRegularFileBounded(topicPath, 256 * 1024, 'topic-brief.json', sandboxDir));
      if (topic && topic.title) {
        activeTopicBlock = [
          '',
          'ACTIVE EXECUTIVE DECK TOPIC (loaded from `topic-brief.json` in this workspace):',
          `- Topic Title: ${topic.title}`,
          `- Audience: ${topic.audience || 'Senior Executive Leadership & Board of Directors'}`,
          `- Quarter: ${topic.quarter || '2026-Q4'}`,
          `- Selection Mode: ${topic.selectionMode || (topic.custom ? 'custom' : 'curated')}`,
          `- Executive Ask: ${topic.executiveAsk || 'See topic-brief.json'}`,
        ];
      }
    }
  } catch {
    // Ignore unreadable optional topic-brief.json
  }

  // Deterministic Prompt Compiler path when `ultra-lean` or an explicit `promptStyle` framing is requested.
  if (promptWeight === 'ultra-lean' || hasExplicitPromptStyle) {
    const compilerWeight = COMPILER_PROMPT_WEIGHTS.includes(promptWeight) ? promptWeight : 'guided';
    const compilerStyle = hasExplicitPromptStyle ? rawStyle : 'invariant-contract';
    const compilerCeremony =
      topology === 'single-freehand'
        ? 'off'
        : typeof opts.boardCeremony === 'string' && opts.boardCeremony.trim()
          ? opts.boardCeremony.trim().toLowerCase()
          : compilerWeight === 'strict'
            ? 'full'
            : 'minimal';
    const rawPersona =
      typeof opts.persona === 'string' && opts.persona.trim()
        ? opts.persona.trim().toLowerCase().replace(/^[@/]/, '')
        : 'coordinator';
    const safePersona =
      Object.prototype.hasOwnProperty.call(PERSONA_PROMPT_SPECS, rawPersona) ||
      Object.prototype.hasOwnProperty.call(PERSONA_ALIASES, rawPersona)
        ? rawPersona
        : 'coordinator';
    const compiled = compilePersonaPrompt({
      persona: safePersona,
      promptWeight: compilerWeight,
      promptStyle: compilerStyle,
      boardCeremony: compilerCeremony,
      ztcpMode: opts.ztcpMode || null,
      customGuidance,
    });

    const lines = [
      `Workspace: ${sandboxDir} (work strictly inside this directory; do not access parent paths).`,
      topology === 'single-freehand'
        ? `Mode: Single Frontier Agent (weight=${compiled.promptWeight}, style=${compiled.promptStyle}${fullAuto ? ', Full-Auto' : ''}).`
        : `Mode: CrewFlashMob Compiled (host=${harnessId}, slug=${slug}, weight=${compiled.promptWeight}, style=${compiled.promptStyle}${fullAuto ? ', Full-Auto' : ''}). Follow pipeline-priority order (HeadHoncho -> RainMaker -> PropellerHead -> Builders -> Read-only Verifiers; never lead initial decomposition with EdgeLord) and validate \`.crew/flashmob/${slug}/board.md\` via \`crew-flashmob board validate --file .crew/flashmob/${slug}/board.md\`.`,
      ...(fullAuto && topology !== 'single-freehand'
        ? [
            `Full-Auto Pushback Resolution: Route every read-only verifier or EdgeLord [PUSHBACK] autonomously back to the owning slice, re-verify, and log [FIXED] + [APPROVED] on \`.crew/flashmob/${slug}/board.md\` without pausing for human input.`,
          ]
        : []),
      '',
      compiled.text,
      ...activeTopicBlock,
      '',
      topology === 'single-freehand' ? 'DELIVERABLES & ACCEPTANCE REQUIREMENTS:' : 'SPECIFICATION:',
      topology === 'single-freehand' ? corePrompt.replace(/^\/crew-flashmob\s*/i, '') : corePrompt,
      '',
    ];
    return lines.join('\n');
  }

  // FrontierLean single-agent Freehand mode: minimal outcome-only prompt, zero board/wave ceremony.
  if (topology === 'single-freehand') {
    const lines = [
      `Workspace: ${sandboxDir} (work strictly inside this directory; do not access parent paths).`,
      fullAuto
        ? 'Mode: Single Frontier Agent (`FrontierLean`, Full-Auto). No multi-agent ceremony, board posts, or subagents are required—organize your own edits and verification directly around the deliverables below.'
        : 'Mode: Single Frontier Agent (`FrontierLean`). No multi-agent ceremony, board posts, or subagents are required—organize your own edits and verification directly around the deliverables below.',
      'Deliver every required artifact by fixing/replacing the starter files, run self-contained checks to prove everything passes, and finish autonomously without asking questions.',
      ...(customGuidance ? [`Model guidance: ${customGuidance}`] : []),
      ...activeTopicBlock,
      '',
      'DELIVERABLES & ACCEPTANCE REQUIREMENTS:',
      corePrompt.replace(/^\/crew-flashmob\s*/i, ''),
      '',
    ];
    return lines.join('\n');
  }

  // FrontierLean multi-lane CrewFlashMob mode: terse slice boundaries + verifier gate (+ opt-in full-auto pushback resolution).
  if (topology === 'flashmob-lean' || promptWeight === 'lean') {
    const lines = [
      `Workspace: ${sandboxDir} (isolated; do not access parent paths).`,
      fullAuto
        ? `Mode: CrewFlashMob Lean (host=${harnessId}, slug=${slug}, Full-Auto). Follow disjoint file ownership in \`plan.json\`, run independent read-only verification + adversarial audit, and finish autonomously without human input.`
        : `Mode: CrewFlashMob Lean (host=${harnessId}, slug=${slug}). Follow disjoint file ownership in \`plan.json\`, post concise completion + read-only verifier \`APPROVED\` sign-offs to \`.crew/flashmob/${slug}/board.md\`, verify with \`crew-flashmob board validate --file .crew/flashmob/${slug}/board.md\`, run functional checks, and finish autonomously.`,
      ...(fullAuto
        ? [
            `Full-Auto Pushback Resolution: Whenever a read-only verifier, EdgeLord red-team, or peer persona raises a pushback, defect, contract mismatch, or security/UX gap, do NOT waive it or pause for human sign-off — autonomously pick the strongest, safest resolution, route the fix back to the owning slice, re-verify, and log both the pushback and its verified fix on \`.crew/flashmob/${slug}/board.md\` before posting \`APPROVED\` and validating with \`crew-flashmob board validate --file .crew/flashmob/${slug}/board.md\`.`,
          ]
        : []),
      ...(customGuidance ? [`Model guidance: ${customGuidance}`] : []),
      ...activeTopicBlock,
      '',
      'SPECIFICATION:',
      corePrompt,
      '',
    ];
    return lines.join('\n');
  }

  const guidedRules = [
    '1. Work STRICTLY inside the current working directory. Do NOT read, copy from, or inspect any files outside this workspace (never access parent directories or reference solutions).',
    '2. Develop every required deliverable from scratch by fixing and replacing the flawed starter files in this workspace.',
    `3. Follow the CrewFlashMob plan in \`plan.json\` (host: \`${harnessId}\`, flashmob slug: \`${slug}\`) in pipeline-priority order: HeadHoncho coordinates, RainMaker frames scope/value cutlines and PropellerHead decomposes architecture BEFORE builders execute, and EdgeLord red-team / read-only verifiers check AFTER work is drafted (never lead initial decomposition with EdgeLord). Use \`crew-flashmob\` (already available on PATH) to validate the plan, initialize \`.crew/flashmob/${slug}/board.md\`, post worker completion updates via \`crew-flashmob board post\`, and record independent read-only verifier \`APPROVED\` sign-offs before finishing.`,
    `4. Verify \`.crew/flashmob/${slug}/board.md\` exits 0 with \`crew-flashmob board validate --file .crew/flashmob/${slug}/board.md\`.`,
    '5. Run your own functional checks (syntax, Node execution, links, privacy/math assertions, etc.) inside this workspace before completing.',
    '6. Do NOT stop to ask clarifying questions — execute all lanes and independent verification autonomously to completion.',
  ];
  let nextRuleNum = 7;
  if (promptWeight === 'strict') {
    guidedRules.push(
      `${nextRuleNum}. STRICT GOVERNANCE & ZERO-WAIVER VERIFICATION: Enforce full board ceremony, RainMaker scope/contract discipline, and independent read-only verification + red-team edge-case review across all slices. Never waive a failing check, contract mismatch, or security/edge-case defect without verified remediation on \`.crew/flashmob/${slug}/board.md\`.`
    );
    nextRuleNum += 1;
  }
  if (fullAuto) {
    guidedRules.push(
      `${nextRuleNum}. FULL-AUTO PUSHBACK RESOLUTION (ZERO HUMAN INTERVENTION): Operate in strict full-auto mode. Never pause to ask a human for approval, tradeoffs, or sign-off. Whenever a read-only verifier, EdgeLord red-team, or peer persona pushes back with a defect, edge-case failure, contract/UI mismatch, or corner-cutting concern, treat the pushback as blocking: autonomously choose the highest-rigor technical path, send the required fix back to the owning slice, re-run verification, and record the pushback and verified resolution on \`.crew/flashmob/${slug}/board.md\` until all verifiers post \`APPROVED\`.`
    );
    nextRuleNum += 1;
  }
  if (customGuidance) {
    guidedRules.push(`${nextRuleNum}. Model guidance: ${customGuidance}`);
  }

  return [
    `You are running a real functional end-to-end CrewFlashMob test inside this isolated workspace: ${sandboxDir}`,
    '',
    fullAuto
      ? 'CRITICAL E2E ISOLATION, FULL-AUTO & PUSHBACK RESOLUTION RULES:'
      : 'CRITICAL E2E ISOLATION & COMPLETION RULES:',
    ...guidedRules,
    ...activeTopicBlock,
    '',
    '---',
    'SCENARIO BRIEF (from PROMPT.md):',
    '---',
    corePrompt,
    '',
  ].join('\n');
}

function formatSafeWindowsShim(nodeBin, cliPath) {
  for (const val of [nodeBin, cliPath]) {
    if (/["\r\n\0]/.test(String(val))) {
      throw new Error(`Refusing unsafe Windows shim path containing quote or control char: ${val}`);
    }
  }
  const safeNode = String(nodeBin).replace(/%/g, '%%');
  const safeCli = String(cliPath).replace(/%/g, '%%');
  return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${safeNode}" "${safeCli}" %*\r\n`;
}

function createFlashmobCliShim(artifactsDir) {
  const binDir = path.join(artifactsDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of ['crew-flashmob', 'crew-mob']) {
    if (process.platform === 'win32') {
      const shimPath = path.join(binDir, `${name}.cmd`);
      writeAtomicNoFollow(shimPath, formatSafeWindowsShim(process.execPath, FLASHMOB_CLI_JS), `${name}.cmd shim`);
    } else {
      const shimPath = path.join(binDir, name);
      const quotedNode = `'${String(process.execPath).replace(/'/g, `'\\''`)}'`;
      const quotedCli = `'${String(FLASHMOB_CLI_JS).replace(/'/g, `'\\''`)}'`;
      const content = `#!/bin/sh\nexec ${quotedNode} ${quotedCli} "$@"\n`;
      writeAtomicNoFollow(shimPath, content, `${name} shim`, 0o755);
      fs.chmodSync(shimPath, 0o755);
    }
  }
  return binDir;
}

function buildChildEnv(baseEnv, shimBinDir, harnessId, model = null) {
  const env = { ...(baseEnv || process.env) };
  for (const key of DANGEROUS_ENV_VARS) {
    delete env[key];
  }
  for (const key of NESTED_SESSION_ENV_VARS) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.NO_COLOR = '1';
  if (harnessId === 'codex' && String(env.TERM || '').trim().toLowerCase() === 'dumb') {
    delete env.TERM;
  }
  if (harnessId) env.CREW_HARNESS = harnessId;
  if (typeof model === 'string' && model.trim()) {
    env.CREW_MODEL = model.trim();
  }
  if (harnessId) {
    const rawToggle = env.CREW_RESOURCE_LIMITS !== undefined
      ? String(env.CREW_RESOURCE_LIMITS).trim().toLowerCase()
      : '';
    if (rawToggle !== '0' && rawToggle !== 'false' && rawToggle !== 'off' && rawToggle !== 'no') {
      try {
        const { resolveEffectiveResourceLimits } = loadResourceLimits();
        const resolved = resolveEffectiveResourceLimits({
          env,
          harness: harnessId,
          respectExistingEnv: true,
          includeNodeOptions: false,
        });
        if (resolved && resolved.enabled && resolved.env && typeof resolved.env === 'object') {
          for (const [k, v] of Object.entries(resolved.env)) {
            if (DANGEROUS_ENV_VARS.includes(k)) continue;
            if (env[k] === undefined && v !== undefined && v !== null) {
              env[k] = String(v);
            }
          }
        }
      } catch {
        // Best-effort hardware auto-tuning; never fail child spawn on unreadable config
      }
    }
  }
  if (shimBinDir) {
    env.PATH = shimBinDir + path.delimiter + String(env.PATH || '');
  }
  return env;
}

function runGitSafe(cwd, args, env = process.env) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin) return { ok: false, stdout: '', stderr: 'git not found' };
  const res = spawnSync(gitBin, [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: buildChildEnv(env, null, null),
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

function initSandboxGitRepo(sandboxDir, env = process.env) {
  const initRes = runGitSafe(sandboxDir, ['init', '-q'], env);
  if (!initRes.ok) return { initialized: false, reason: initRes.stderr.trim() || 'git init failed' };
  runGitSafe(sandboxDir, ['config', 'user.name', 'CrewFlashMob E2E'], env);
  runGitSafe(sandboxDir, ['config', 'user.email', 'e2e@crew-flashmob.local'], env);
  runGitSafe(sandboxDir, ['add', '-A'], env);
  const commitRes = runGitSafe(sandboxDir, ['commit', '-q', '--no-gpg-sign', '--no-verify', '-m', 'baseline: flawed starter fixture'], env);
  return { initialized: commitRes.ok, reason: commitRes.ok ? '' : commitRes.stderr.trim() };
}

function collectSandboxArtifactChanges(sandboxDir, env = process.env) {
  const st = runGitSafe(sandboxDir, ['status', '--porcelain=v1', '--untracked-files=all'], env);
  if (!st.ok) {
    return { gitTracked: false, created: [], modified: [], deleted: [], all: [], diffText: '' };
  }
  const created = [];
  const modified = [];
  const deleted = [];
  const all = [];
  for (const rawLine of st.stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    const file = rawLine.slice(3).trim();
    if (!file || file.startsWith('.e2e-artifacts/') || file === 'VERIFICATION_REPORT.md') continue;
    all.push({ status: code.trim(), path: file });
    if (code === '??' || code.includes('A')) created.push(file);
    else if (code.includes('D')) deleted.push(file);
    else modified.push(file);
  }

  const diffRes = runGitSafe(sandboxDir, ['diff', '--', '.', ':!.e2e-artifacts', ':!VERIFICATION_REPORT.md'], env);
  const sections = [];
  if (diffRes.ok && diffRes.stdout.trim()) {
    sections.push(diffRes.stdout.trimEnd());
  }
  for (const rel of created) {
    const full = path.join(sandboxDir, rel);
    try {
      const fStat = fs.lstatSync(full);
      if (fStat.isFile() && !fStat.isSymbolicLink() && fStat.size <= 64 * 1024) {
        const body = fs.readFileSync(full, 'utf8');
        sections.push(`--- /dev/null\n+++ b/${rel}\n${body.split(/\r?\n/).map((l) => `+${l}`).join('\n')}`);
      } else {
        sections.push(`--- /dev/null\n+++ b/${rel}\n+ (new file, ${fStat.size} bytes)`);
      }
    } catch {}
  }
  let diffText = sections.length > 0 ? `${sections.join('\n\n')}\n` : '# No workspace changes detected\n';
  if (Buffer.byteLength(diffText, 'utf8') > MAX_DIFF_BYTES) {
    diffText = `${diffText.slice(0, MAX_DIFF_BYTES)}\n# ...[diff truncated at 1 MB]...\n`;
  }

  return { gitTracked: true, created, modified, deleted, all, diffText };
}

const ALLOWED_TELEMETRY_META_KEYS = new Set([
  'recorded_at', 'recordedAt',
  'flashmob_slug', 'flashmobSlug',
  'wave_number', 'waveNumber',
  'slice_id', 'sliceId',
  'persona_id', 'personaId',
  'lane',
  'checker_handle', 'checkerHandle',
  'worker_model_family', 'workerModelFamily',
  'checker_model_family', 'checkerModelFamily',
  'latency_ms', 'latencyMs',
  'retry_count', 'retryCount',
  'checker_verdict', 'checkerVerdict',
  'input_tokens', 'inputTokens',
  'output_tokens', 'outputTokens',
  'cached_tokens', 'cachedTokens',
  'estimated_cost_usd', 'estimatedCostUsd',
  'files_owned_count', 'filesOwnedCount',
  'backend',
]);

function resolveTelemetryDbOption(telemetryDb) {
  if (telemetryDb === undefined || telemetryDb === null || telemetryDb === false || telemetryDb === '') {
    return null;
  }
  if (telemetryDb === true) {
    return { enabled: true, dbPath: undefined };
  }
  if (typeof telemetryDb === 'string') {
    const trimmed = telemetryDb.trim();
    if (!trimmed) return null;
    return { enabled: true, dbPath: trimmed };
  }
  throw new Error('Invalid telemetryDb: expected a SQLite file path string or boolean');
}

function toSafeTelemetrySlug(raw, fallback) {
  if (typeof raw === 'string') {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[^a-z]+/, '')
      .slice(0, 48)
      .replace(/-+$/g, '');
    if (cleaned.length >= 2 && cleaned.length <= 48 && /^[a-z][a-z0-9-]*[a-z0-9]$/.test(cleaned)) {
      return cleaned;
    }
  }
  return fallback;
}

function inferModelFamily(model, harnessId) {
  if (typeof model === 'string' && model.trim()) {
    const lower = model.trim().toLowerCase();
    if (/^(?:claude|anthropic)|(?:fable|sonnet|opus|haiku)/.test(lower)) return 'anthropic';
    if (/^(?:gpt|o1|o3|o4|codex|openai|astra)/.test(lower)) return 'openai';
    if (/^(?:gemini|antigravity|gemma)|(?:neon|carbon)/.test(lower)) return 'google';
    if (/^(?:grok|xai)/.test(lower)) return 'xai';
    if (/^[a-z0-9][a-z0-9._:/-]{0,63}$/.test(lower)) return lower;
  }
  if (typeof harnessId === 'string' && harnessId.trim()) {
    const normalized = normalizeHarnessAlias(harnessId);
    const policy = describeProviderPolicy(normalized);
    if (policy && policy.provider && policy.provider !== 'multi') {
      return policy.provider;
    }
    if (/^[a-z0-9][a-z0-9._:/-]{0,63}$/.test(normalized)) {
      return normalized;
    }
  }
  return 'unknown';
}

function extractLastNumberMatch(text, regex, parser) {
  let last = null;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const val = parser(match[1]);
    if (Number.isFinite(val) && val >= 0) {
      last = val;
    }
  }
  return last;
}

function extractTokenMetricsFromOutput(outputText) {
  const raw = typeof outputText === 'string' ? outputText : '';
  const sample =
    raw.length > MAX_TELEMETRY_OUTPUT_TAIL_BYTES
      ? raw.slice(raw.length - MAX_TELEMETRY_OUTPUT_TAIL_BYTES)
      : raw;

  const parseIntSafe = (s) => {
    const n = Number.parseInt(s, 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
  };
  const parseFloatSafe = (s) => {
    const n = Number.parseFloat(s);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  };

  const inputTokens =
    extractLastNumberMatch(sample, /"?(?:input_tokens|inputTokens)"?\s*[:=]\s*(\d{1,12})\b/g, parseIntSafe) ?? 0;
  const outputTokens =
    extractLastNumberMatch(sample, /"?(?:output_tokens|outputTokens)"?\s*[:=]\s*(\d{1,12})\b/g, parseIntSafe) ?? 0;
  const cachedTokens =
    extractLastNumberMatch(
      sample,
      /"?(?:cached_tokens|cachedTokens|cache_read_input_tokens)"?\s*[:=]\s*(\d{1,12})\b/g,
      parseIntSafe
    ) ?? 0;
  const estimatedCostUsd =
    extractLastNumberMatch(
      sample,
      /"?(?:estimated_cost_usd|estimatedCostUsd|total_cost_usd|cost_usd)"?\s*[:=]\s*(\d{1,6}(?:\.\d{1,8})?)\b/g,
      parseFloatSafe
    ) ?? 0;

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    estimated_cost_usd: estimatedCostUsd,
  };
}

function pickTelemetryMetaField(meta, snakeKey, camelKey) {
  const hasSnake = Object.prototype.hasOwnProperty.call(meta, snakeKey) && meta[snakeKey] !== undefined;
  const hasCamel = camelKey && Object.prototype.hasOwnProperty.call(meta, camelKey) && meta[camelKey] !== undefined;
  if (hasSnake && hasCamel && meta[snakeKey] !== meta[camelKey]) {
    throw new Error(`Conflicting telemetry values for '${snakeKey}' and '${camelKey}'`);
  }
  if (hasSnake) return meta[snakeKey];
  if (hasCamel) return meta[camelKey];
  return undefined;
}

function readSandboxPlanDefaults(resolvedCwd) {
  if (!resolvedCwd) return { flashmobSlug: null, filesOwnedCount: 0, activePersonas: null, writes: undefined };
  const planPath = path.join(resolvedCwd, 'plan.json');
  try {
    const st = assertNotSymlinkIfExists(planPath, 'sandbox plan.json');
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_SANDBOX_PLAN_BYTES) {
      return { flashmobSlug: null, filesOwnedCount: 0, activePersonas: null, writes: undefined };
    }
    const parsed = JSON.parse(
      readRegularFileBounded(planPath, MAX_SANDBOX_PLAN_BYTES, 'sandbox plan.json', resolvedCwd)
    );
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { flashmobSlug: null, filesOwnedCount: 0, activePersonas: null, writes: undefined };
    }
    const flashmobSlug =
      typeof parsed.name === 'string' ? toSafeTelemetrySlug(parsed.name, null) : null;
    let filesOwnedCount = 0;
    let hasWritable = false;
    let sawWritesFlag = false;
    const items = Array.isArray(parsed.slices)
      ? parsed.slices
      : Array.isArray(parsed.members)
        ? parsed.members.filter((m) => m && m.kind === 'worker')
        : [];
    for (const item of items) {
      if (item && Array.isArray(item.owns)) {
        filesOwnedCount += item.owns.length;
      }
      if (item && typeof item.writes === 'boolean') {
        sawWritesFlag = true;
        if (item.writes) hasWritable = true;
      }
    }
    const activePersonas = Array.isArray(parsed.activePersonas) ? parsed.activePersonas : null;
    let recommendedMaxTurns =
      Number.isInteger(parsed.recommendedMaxTurns) &&
      parsed.recommendedMaxTurns >= 10 &&
      parsed.recommendedMaxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
        ? parsed.recommendedMaxTurns
        : null;
    if (recommendedMaxTurns === null && Array.isArray(parsed.members)) {
      for (const m of parsed.members) {
        if (
          m &&
          Number.isInteger(m.recommendedMaxTurns) &&
          m.recommendedMaxTurns >= 10 &&
          m.recommendedMaxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
        ) {
          recommendedMaxTurns = Math.max(recommendedMaxTurns || 0, m.recommendedMaxTurns);
        }
      }
    }
    return {
      flashmobSlug,
      filesOwnedCount,
      activePersonas,
      writes: sawWritesFlag ? hasWritable : undefined,
      recommendedMaxTurns,
    };
  } catch {
    return { flashmobSlug: null, filesOwnedCount: 0, activePersonas: null, writes: undefined, recommendedMaxTurns: null };
  }
}

function buildWaveTelemetryEvent({
  execution = null,
  harnessId = null,
  model = null,
  cwd = null,
  telemetry = null,
  outputTail = '',
}) {
  if (telemetry !== null && telemetry !== undefined && (typeof telemetry !== 'object' || Array.isArray(telemetry))) {
    throw new Error('Invalid telemetry options: expected a plain object');
  }
  const meta = telemetry || {};
  for (const key of Object.keys(meta)) {
    if (!ALLOWED_TELEMETRY_META_KEYS.has(key)) {
      throw new Error(`Unknown telemetry option '${key}'`);
    }
  }

  const explicitSlug = pickTelemetryMetaField(meta, 'flashmob_slug', 'flashmobSlug');
  const explicitFilesOwned = pickTelemetryMetaField(meta, 'files_owned_count', 'filesOwnedCount');
  const needsPlanDefaults = explicitSlug === undefined || explicitFilesOwned === undefined;
  const planDefaults = needsPlanDefaults && cwd ? readSandboxPlanDefaults(cwd) : { flashmobSlug: null, filesOwnedCount: 0 };

  const flashmob_slug =
    explicitSlug !== undefined
      ? explicitSlug
      : planDefaults.flashmobSlug || toSafeTelemetrySlug(cwd ? path.basename(cwd) : '', 'e2e-run');

  const wave_number = pickTelemetryMetaField(meta, 'wave_number', 'waveNumber') ?? 1;
  const slice_id = pickTelemetryMetaField(meta, 'slice_id', 'sliceId') ?? 'e2e-wave';
  const persona_id = pickTelemetryMetaField(meta, 'persona_id', 'personaId') ?? 'coordinator';
  const lane = pickTelemetryMetaField(meta, 'lane', null) ?? 'implement';
  const checker_handle = pickTelemetryMetaField(meta, 'checker_handle', 'checkerHandle') ?? null;
  const worker_model_family =
    pickTelemetryMetaField(meta, 'worker_model_family', 'workerModelFamily') ??
    inferModelFamily(model, harnessId);
  const checker_model_family =
    pickTelemetryMetaField(meta, 'checker_model_family', 'checkerModelFamily') ?? null;

  const latency_ms =
    pickTelemetryMetaField(meta, 'latency_ms', 'latencyMs') ??
    (execution && Number.isFinite(execution.durationMs) ? Math.max(0, Math.round(execution.durationMs)) : 0);
  const retry_count = pickTelemetryMetaField(meta, 'retry_count', 'retryCount') ?? 0;

  let checker_verdict = pickTelemetryMetaField(meta, 'checker_verdict', 'checkerVerdict');
  if (checker_verdict === undefined) {
    if (execution && (execution.timedOut || execution.exitCode !== 0)) {
      checker_verdict = 'error';
    } else {
      checker_verdict = 'pass';
    }
  }

  const extracted = outputTail ? extractTokenMetricsFromOutput(outputTail) : {
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    estimated_cost_usd: 0,
  };

  const input_tokens = pickTelemetryMetaField(meta, 'input_tokens', 'inputTokens') ?? extracted.input_tokens;
  const output_tokens = pickTelemetryMetaField(meta, 'output_tokens', 'outputTokens') ?? extracted.output_tokens;
  const cached_tokens = pickTelemetryMetaField(meta, 'cached_tokens', 'cachedTokens') ?? extracted.cached_tokens;
  const estimated_cost_usd =
    pickTelemetryMetaField(meta, 'estimated_cost_usd', 'estimatedCostUsd') ?? extracted.estimated_cost_usd;
  const files_owned_count = explicitFilesOwned !== undefined ? explicitFilesOwned : planDefaults.filesOwnedCount;
  const recorded_at = pickTelemetryMetaField(meta, 'recorded_at', 'recordedAt');

  const event = {
    flashmob_slug,
    wave_number,
    slice_id,
    persona_id,
    lane,
    checker_handle,
    worker_model_family,
    checker_model_family,
    latency_ms,
    retry_count,
    checker_verdict,
    input_tokens,
    output_tokens,
    cached_tokens,
    estimated_cost_usd,
    files_owned_count,
  };
  if (recorded_at !== undefined) {
    event.recorded_at = recorded_at;
  }
  return event;
}

/**
 * Optionally record a completed scenario/wave execution into local SQLite
 * wave telemetry when `telemetryDb` is explicitly set. Returns `null` with
 * zero module-load or I/O overhead when `telemetryDb` is unset.
 */
function recordWaveRunTelemetry({
  telemetryDb = null,
  telemetry = null,
  execution = null,
  harnessId = null,
  model = null,
  cwd = process.cwd(),
  env = process.env,
  outputTail = '',
  backend = undefined,
} = {}) {
  const telemetryOpt = resolveTelemetryDbOption(telemetryDb);
  if (!telemetryOpt) return null;

  const waveTelemetry = loadWaveTelemetry();
  if (cwd !== undefined && cwd !== null) {
    assertNoAncestorSymlinks(cwd, 'telemetry working directory');
  }
  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
  const rawEvent = buildWaveTelemetryEvent({
    execution,
    harnessId,
    model,
    cwd: resolvedCwd,
    telemetry,
    outputTail,
  });
  const validatedEvent = waveTelemetry.validateWaveEvent(rawEvent);
  const effectiveBackend =
    backend !== undefined
      ? backend
      : telemetry && typeof telemetry === 'object' && !Array.isArray(telemetry)
        ? telemetry.backend
        : undefined;
  const receipt = waveTelemetry.recordWaveEvent(validatedEvent, {
    dbPath: telemetryOpt.dbPath,
    cwd: resolvedCwd,
    env,
    backend: effectiveBackend,
  });
  return {
    ...receipt,
    event: validatedEvent,
  };
}

function invokeLocalHarness({
  harnessId,
  binaryPath,
  prompt,
  cwd,
  artifactsDir,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  model = null,
  effort = null,
  env = process.env,
  streamTo = null,
  telemetryDb = null,
  telemetry = null,
  pluginDirs = undefined,
  activePersonas = undefined,
  slicePersona = undefined,
  persona = undefined,
  team = undefined,
  writes = undefined,
  owns = undefined,
  force = undefined,
  home = undefined,
  role = undefined,
  lane = undefined,
  kind = undefined,
  hasWebUi = undefined,
  allowReadOnlyFence = undefined,
  includeFlashmob = undefined,
  topology = undefined,
  mcpConfig = undefined,
  mcpConfigs = undefined,
  requireMcp = undefined,
  settingSources = undefined,
  strictMcpConfig = undefined,
  maxTurns = undefined,
  bypassPermissions = true,
  pluginDirResolver = undefined,
}) {
  assertNoAncestorSymlinks(cwd, 'E2E sandbox directory');
  assertNoAncestorSymlinks(artifactsDir, 'E2E artifacts directory');
  const resolvedCwd = path.resolve(cwd);
  const resolvedArtifacts = path.resolve(artifactsDir);
  const cwdSt = assertNotSymlinkIfExists(resolvedCwd, 'E2E sandbox directory');
  if (!cwdSt || !cwdSt.isDirectory()) {
    throw new Error(`E2E sandbox directory not found: ${resolvedCwd}`);
  }
  const telemetryOpt = resolveTelemetryDbOption(telemetryDb);
  if (telemetryOpt) {
    const waveTelemetry = loadWaveTelemetry();
    const requestedBackend =
      telemetry && typeof telemetry === 'object' && !Array.isArray(telemetry)
        ? telemetry.backend
        : undefined;
    waveTelemetry.detectSqliteBackend({ backend: requestedBackend });
    waveTelemetry.resolveTelemetryDbPath({
      dbPath: telemetryOpt.dbPath,
      cwd: resolvedCwd,
      env,
    });
    const probeEvent = buildWaveTelemetryEvent({
      execution: { exitCode: 0, timedOut: false, durationMs: 0 },
      harnessId,
      model,
      cwd: resolvedCwd,
      telemetry,
      outputTail: '',
    });
    waveTelemetry.validateWaveEvent(probeEvent);
  }
  fs.mkdirSync(resolvedArtifacts, { recursive: true });

  const adapter = HARNESS_ADAPTERS[harnessId];
  if (!adapter) {
    throw new Error(`Unsupported harness '${harnessId}'`);
  }

  const promptFile = path.join(resolvedArtifacts, 'prompt.txt');
  const transcriptPath = path.join(resolvedArtifacts, 'agent-transcript.log');
  const lastMessagePath = path.join(resolvedArtifacts, 'last-message.txt');
  writeAtomicNoFollow(promptFile, prompt, 'E2E prompt file');

  const shimBinDir = createFlashmobCliShim(resolvedArtifacts);
  const childEnv = buildChildEnv(env, shimBinDir, harnessId, model);
  let effectiveActivePersonas = activePersonas;
  let effectiveWrites = writes;
  const planDefaults = readSandboxPlanDefaults(resolvedCwd);
  if (
    harnessId === 'claude' &&
    pluginDirs === undefined &&
    effectiveActivePersonas === undefined &&
    slicePersona === undefined &&
    persona === undefined &&
    team === undefined &&
    topology !== 'single-freehand'
  ) {
    if (Array.isArray(planDefaults.activePersonas) && planDefaults.activePersonas.length > 0) {
      effectiveActivePersonas = planDefaults.activePersonas;
    }
    if (effectiveWrites === undefined && planDefaults.writes !== undefined) {
      effectiveWrites = planDefaults.writes;
    }
  }
  const isSoloRun = topology === 'single-freehand' || topology === 'solo-guided';
  let effectiveMaxTurns = maxTurns;
  if (
    !(
      Number.isInteger(effectiveMaxTurns) &&
      effectiveMaxTurns >= 10 &&
      effectiveMaxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
    )
  ) {
    if (!isSoloRun && Number.isInteger(planDefaults.recommendedMaxTurns)) {
      effectiveMaxTurns = planDefaults.recommendedMaxTurns;
    } else {
      const budget = computeWorkAnchoredTurnBudget({
        role: isSoloRun ? 'solo' : effectiveWrites === false ? 'audit' : 'worker',
        ownedPathCount: planDefaults.filesOwnedCount || 0,
        multiSurface: Boolean(hasWebUi),
      });
      effectiveMaxTurns = budget.recommendedMaxTurns;
    }
  }
  const invocation = adapter.buildInvocation({
    prompt,
    cwd: resolvedCwd,
    promptFile,
    lastMessagePath,
    model,
    effort,
    timeoutMs,
    pluginDirs,
    activePersonas: effectiveActivePersonas,
    slicePersona,
    persona,
    team,
    writes: effectiveWrites,
    owns,
    force,
    home,
    role,
    lane,
    kind,
    hasWebUi,
    allowReadOnlyFence,
    includeFlashmob,
    topology,
    mcpConfig,
    mcpConfigs,
    requireMcp,
    settingSources,
    strictMcpConfig,
    maxTurns: effectiveMaxTurns,
    bypassPermissions,
    pluginDirResolver,
    env: childEnv,
  });

  let resolvedBinary = binaryPath || null;
  try {
    if (
      invocation &&
      invocation.envOverrides &&
      typeof invocation.envOverrides === 'object' &&
      !Array.isArray(invocation.envOverrides)
    ) {
      for (const [key, val] of Object.entries(invocation.envOverrides)) {
        if (DANGEROUS_ENV_VARS.includes(key)) continue;
        if (val === undefined || val === null) {
          delete childEnv[key];
        } else {
          childEnv[key] = String(val);
        }
      }
    }

    if (!resolvedBinary) {
      for (const candidate of adapter.binaries) {
        const found = findBinaryOnPath(candidate, childEnv);
        if (found) {
          resolvedBinary = found;
          break;
        }
      }
    }
    if (!resolvedBinary) {
      throw new Error(
        `Binary '${adapter.binaries.join('/')}' for harness '${harnessId}' not found on PATH`
      );
    }
  } catch (syncErr) {
    cleanupInvocationPaths(invocation && invocation.cleanupPaths);
    throw syncErr;
  }

  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const logStream = fs.createWriteStream(transcriptPath, { flags: 'w', encoding: 'utf8' });
    logStream.write(`# CrewFlashMob E2E Agent Transcript\n`);
    logStream.write(`# Harness: ${harnessId} (${adapter.name})\n`);
    logStream.write(`# Binary:  ${resolvedBinary}\n`);
    logStream.write(`# CWD:     ${resolvedCwd}\n`);
    logStream.write(`# Started: ${new Date(startedAt).toISOString()}\n\n`);

    const child = spawn(resolvedBinary, invocation.args, {
      cwd: resolvedCwd,
      env: childEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let timedOut = false;
    let killTimer = null;
    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            logStream.write(`\n\n[E2E RUNNER] Timeout exceeded (${timeoutMs} ms); sending SIGTERM...\n`);
            try {
              child.kill('SIGTERM');
            } catch {}
            killTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {}
            }, 5000);
          }, timeoutMs)
        : null;

    if (invocation.stdinText !== null && invocation.stdinText !== undefined) {
      child.stdin.write(invocation.stdinText);
    }
    child.stdin.end();

    let outputTail = '';
    const appendOutputTail = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      outputTail += text;
      if (outputTail.length > MAX_TELEMETRY_OUTPUT_TAIL_BYTES) {
        outputTail = outputTail.slice(outputTail.length - MAX_TELEMETRY_OUTPUT_TAIL_BYTES);
      }
    };

    child.stdout.on('data', (chunk) => {
      logStream.write(chunk);
      if (streamTo) streamTo.write(chunk);
      appendOutputTail(chunk);
    });

    child.stderr.on('data', (chunk) => {
      logStream.write(chunk);
      if (streamTo) streamTo.write(chunk);
      appendOutputTail(chunk);
    });

    child.on('error', (err) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      logStream.end(() => reject(err));
    });

    child.on('close', (code, signal) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      const durationMs = Date.now() - startedAt;
      const lowerTail = outputTail.toLowerCase();
      const matchedTurnCapPhrase = TURN_CAP_ALERT_PHRASES.find((phrase) => lowerTail.includes(phrase)) || null;
      const turnCapHit = Boolean(matchedTurnCapPhrase);
      const turnCapAlert = turnCapHit
        ? {
            harnessId,
            ...(Number.isInteger(maxTurns) ? { maxTurns } : {}),
            matchedPhrase: matchedTurnCapPhrase,
            message: `⚠ [TURN CAP ALERT] ${adapter.name} hit its turn cap${Number.isInteger(maxTurns) ? ` (maxTurns=${maxTurns})` : ''} — output may be incomplete; raise --max-turns or split into smaller shards.`,
          }
        : null;
      if (turnCapAlert) {
        logStream.write(`\n${turnCapAlert.message}\n`);
        if (streamTo) streamTo.write(`\n${turnCapAlert.message}\n`);
      }
      logStream.write(
        `\n\n# Finished: ${new Date().toISOString()} (duration=${durationMs}ms, exitCode=${code}, signal=${signal || 'none'}, timedOut=${timedOut}, turnCapHit=${turnCapHit})\n`
      );
      logStream.end(() => {
        const result = {
          harnessId,
          harnessName: adapter.name,
          binary: resolvedBinary,
          args: invocation.args,
          exitCode: typeof code === 'number' ? code : 1,
          signal: signal || null,
          timedOut,
          turnCapHit,
          ...(turnCapAlert ? { turnCapAlert } : {}),
          durationMs,
          promptFile,
          transcriptPath,
          lastMessagePath: fs.existsSync(lastMessagePath) ? lastMessagePath : null,
          ...(Array.isArray(invocation.activePersonas) ? { activePersonas: invocation.activePersonas } : {}),
          ...(Array.isArray(invocation.pluginDirs) ? { pluginDirs: invocation.pluginDirs } : {}),
          ...(invocation.envOverrides && typeof invocation.envOverrides === 'object'
            ? { envOverrides: { ...invocation.envOverrides } }
            : {}),
        };
        if (telemetryOpt) {
          try {
            result.telemetry = recordWaveRunTelemetry({
              telemetryDb,
              telemetry,
              execution: result,
              harnessId,
              model,
              cwd: resolvedCwd,
              env,
              outputTail,
            });
          } catch (err) {
            // Preserve the completed harness run result (artifacts/transcript/exitCode)
            // if post-run telemetry persistence encounters a transient error.
            result.telemetry = null;
            result.telemetryError = err instanceof Error ? err.message : String(err);
          }
        }
        resolve(result);
      });
    });
  }).finally(() => {
    cleanupInvocationPaths(invocation && invocation.cleanupPaths);
  });
}

const CANARY_MIN_WORKERS = 3;
const MAX_CANARY_OUTPUT_INSPECT_BYTES = MAX_TELEMETRY_OUTPUT_TAIL_BYTES; // 32 KiB (mirrors MAX_TELEMETRY_OUTPUT_TAIL_BYTES)

const CANARY_FAILURE_SIGNATURES = Object.freeze({
  auth: Object.freeze([
    '401 unauthorized',
    'http 401',
    'status 401',
    '403 forbidden',
    'http 403',
    'status 403',
    'unauthorized',
    'unauthenticated',
    'invalid api key',
    'invalid_api_key',
    'api key not valid',
    'api_key_invalid',
    'missing api key',
    'authentication failed',
    'authentication error',
    'auth failed',
    'not logged in',
    'login required',
    'please log in',
    'expired token',
    'token expired',
    'invalid_grant',
    'oauth error',
    'credential error',
    'permission denied',
  ]),
  proxy: Object.freeze([
    'econnrefused',
    'econnreset',
    'etimedout',
    'enotfound',
    'ehostunreach',
    'enetunreach',
    'epipe',
    'proxy error',
    'proxy connection',
    'tunneling socket could not be established',
    'http_proxy',
    'https_proxy',
    'err_tls',
    'unable to verify the first certificate',
    'self signed certificate',
    'self-signed certificate',
    'cert_has_expired',
    'fetch failed',
    'network error',
    'socket hang up',
    'connect timeout',
  ]),
  provider: Object.freeze([
    '402 payment required',
    'http 402',
    '429 too many requests',
    'http 429',
    'status 429',
    '502 bad gateway',
    'http 502',
    '503 service unavailable',
    'http 503',
    '504 gateway timeout',
    'http 504',
    'insufficient_quota',
    'quota exceeded',
    'billing hard limit',
    'payment required',
    'unknown model',
    'for spawn_agent',
    'unsupported model',
    'invalid model',
    'model is not available',
    'model not found',
    'model_not_found',
    'service unavailable',
    'overloaded_error',
    'api overloaded',
    'provider error',
    'rate limit exceeded',
    'rate_limit_error',
  ]),
  startup: Object.freeze([
    'enoent',
    'eacces',
    'eperm',
    'command not found',
    'not found on path',
    'unknown option',
    'unrecognized option',
    'unrecognized arguments',
    'invalid flag',
    'cannot find module',
    'failed to spawn',
    'spawn ',
  ]),
});

function normalizeCanaryHarnessKey(harness, provider = null) {
  const base = normalizeHarnessAlias(harness || 'unknown') || 'unknown';
  if (typeof provider === 'string' && provider.trim()) {
    const cleanProvider = provider.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    if (cleanProvider && cleanProvider !== base) {
      return `${base}:${cleanProvider}`;
    }
  }
  return base;
}

function createCanaryHarnessTracker(initialVerified = []) {
  const verified = new Set();
  if (Array.isArray(initialVerified) || initialVerified instanceof Set) {
    for (const item of initialVerified) {
      if (typeof item === 'string' && item.trim()) {
        verified.add(normalizeCanaryHarnessKey(item));
      }
    }
  }
  return {
    isVerified(harness, provider = null) {
      const key = normalizeCanaryHarnessKey(harness, provider);
      return verified.has(key) || verified.has(normalizeCanaryHarnessKey(harness));
    },
    markVerified(harness, provider = null) {
      const key = normalizeCanaryHarnessKey(harness, provider);
      verified.add(key);
      return key;
    },
    list() {
      return [...verified].sort();
    },
  };
}

function isHarnessMarkedVerified(verifiedHarnesses, harness, provider = null) {
  if (!verifiedHarnesses) return false;
  const fullKey = normalizeCanaryHarnessKey(harness, provider);
  const baseKey = normalizeCanaryHarnessKey(harness);
  if (typeof verifiedHarnesses.isVerified === 'function') {
    return Boolean(verifiedHarnesses.isVerified(harness, provider));
  }
  if (verifiedHarnesses instanceof Set) {
    return verifiedHarnesses.has(fullKey) || verifiedHarnesses.has(baseKey);
  }
  if (Array.isArray(verifiedHarnesses)) {
    return verifiedHarnesses.some((entry) => {
      if (typeof entry !== 'string') return false;
      const norm = normalizeCanaryHarnessKey(entry);
      return norm === fullKey || norm === baseKey;
    });
  }
  return false;
}

function markHarnessVerifiedInStore(verifiedHarnesses, harness, provider = null) {
  if (!verifiedHarnesses) return;
  const key = normalizeCanaryHarnessKey(harness, provider);
  if (typeof verifiedHarnesses.markVerified === 'function') {
    verifiedHarnesses.markVerified(harness, provider);
  } else if (verifiedHarnesses instanceof Set) {
    verifiedHarnesses.add(key);
  } else if (Array.isArray(verifiedHarnesses) && !verifiedHarnesses.includes(key)) {
    verifiedHarnesses.push(key);
  }
}

function sliceBoundedInspectText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw.length <= MAX_CANARY_OUTPUT_INSPECT_BYTES) return raw;
  const half = Math.floor(MAX_CANARY_OUTPUT_INSPECT_BYTES / 2);
  return `${raw.slice(0, half)}\n${raw.slice(raw.length - half)}`;
}

function classifyCanaryFailure(executionResult) {
  if (!executionResult) {
    return {
      failed: true,
      abortFanout: true,
      category: 'startup',
      reason: 'Canary returned empty execution result',
    };
  }
  const errObj =
    executionResult instanceof Error
      ? executionResult
      : executionResult.error instanceof Error
        ? executionResult.error
        : typeof executionResult.error === 'string' && executionResult.error.trim()
          ? new Error(executionResult.error)
          : null;

  const textParts = [];
  if (errObj) {
    if (errObj.code) textParts.push(String(errObj.code));
    if (errObj.message) textParts.push(String(errObj.message));
  }
  if (typeof executionResult.stderr === 'string') textParts.push(sliceBoundedInspectText(executionResult.stderr));
  if (typeof executionResult.outputTail === 'string') textParts.push(sliceBoundedInspectText(executionResult.outputTail));
  if (typeof executionResult.stdout === 'string') textParts.push(sliceBoundedInspectText(executionResult.stdout));
  if (typeof executionResult.errorMessage === 'string') textParts.push(sliceBoundedInspectText(executionResult.errorMessage));
  const combinedLower = textParts.join('\n').toLowerCase();

  const matchCategory = () => {
    for (const category of ['auth', 'proxy', 'provider', 'startup']) {
      for (const sig of CANARY_FAILURE_SIGNATURES[category]) {
        if (combinedLower.includes(sig)) {
          return { category, matched: sig };
        }
      }
    }
    return null;
  };

  if (errObj) {
    const matched = matchCategory();
    return {
      failed: true,
      abortFanout: true,
      category: matched ? matched.category : 'startup',
      reason: String(errObj.message || errObj.code || 'Canary startup error').slice(0, 200),
    };
  }

  const exitCode = executionResult.exitCode;
  const timedOut = Boolean(executionResult.timedOut);
  if (exitCode === 0 && !timedOut) {
    return { failed: false, abortFanout: false, category: null, reason: null };
  }

  const matched = matchCategory();
  if (matched) {
    return {
      failed: true,
      abortFanout: true,
      category: matched.category,
      reason: `Canary ${matched.category} failure (${matched.matched})`,
    };
  }

  if (exitCode === 126 || exitCode === 127) {
    return {
      failed: true,
      abortFanout: true,
      category: 'startup',
      reason: `Canary harness binary failed to execute (exitCode=${exitCode})`,
    };
  }

  const stdoutTrimmed = typeof executionResult.stdout === 'string' ? executionResult.stdout.trim() : '';
  const tailTrimmed = typeof executionResult.outputTail === 'string' ? executionResult.outputTail.trim() : '';
  if (timedOut && !stdoutTrimmed && !tailTrimmed) {
    return {
      failed: true,
      abortFanout: true,
      category: 'startup',
      reason: 'Canary timed out during startup before producing output',
    };
  }

  return {
    failed: true,
    abortFanout: false,
    category: 'task',
    reason: timedOut
      ? 'Canary timed out after harness startup'
      : `Canary worker exited with code ${String(exitCode)}`,
  };
}

function shouldRunCanaryPreflight({
  workerCount,
  harness = 'unknown',
  provider = null,
  verifiedHarnesses = null,
  noCanary = false,
  minWorkers = CANARY_MIN_WORKERS,
} = {}) {
  const effectiveMin = Number.isInteger(minWorkers) && minWorkers >= 1 ? minWorkers : CANARY_MIN_WORKERS;
  const count = Number.isInteger(workerCount) && workerCount >= 0 ? workerCount : 0;
  const harnessKey = normalizeCanaryHarnessKey(harness, provider);
  if (noCanary === true) {
    return { runCanary: false, reason: 'opt_out_no_canary', harnessKey };
  }
  if (count < effectiveMin) {
    return { runCanary: false, reason: 'below_threshold', harnessKey };
  }
  if (isHarnessMarkedVerified(verifiedHarnesses, harness, provider)) {
    return { runCanary: false, reason: 'already_verified', harnessKey };
  }
  return { runCanary: true, reason: 'unverified_harness_fanout', harnessKey };
}

function buildCanaryPreflightTelemetry({
  status,
  harness,
  elapsedMs = 0,
  avoidedSpawns = 0,
  failureCategory = null,
  reason = null,
  canaryHandle = null,
}) {
  const event = {
    event: 'canary_preflight',
    status: String(status || 'skipped'),
    harness: String(harness || 'unknown'),
    elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : 0,
    avoidedSpawns: Number.isInteger(avoidedSpawns) && avoidedSpawns >= 0 ? avoidedSpawns : 0,
  };
  if (failureCategory) event.failureCategory = String(failureCategory);
  if (reason) event.reason = String(reason).slice(0, 200);
  if (canaryHandle) event.canaryHandle = String(canaryHandle);
  return event;
}

async function runPoolBounded(items, concurrency, iteratee) {
  const limit = Math.max(1, Number.isInteger(concurrency) ? concurrency : 4);
  const results = new Array(items.length);
  let nextIdx = 0;

  async function workerLoop() {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await iteratee(items[idx], idx);
    }
  }

  const runners = [];
  const count = Math.min(limit, items.length);
  for (let i = 0; i < count; i += 1) {
    runners.push(workerLoop());
  }
  await Promise.all(runners);
  return results;
}

/**
 * Canary Pre-Flight wave fan-out orchestrator.
 *
 * Before fanning out `>= 3` workers on an unverified harness/provider, executes
 * 1 canary worker first. On auth/provider/proxy/startup failure, aborts the
 * remaining `N - 1` spawns and emits `canary_preflight` telemetry with
 * `avoidedSpawns = N - 1`. On pass, marks the harness verified, reuses the
 * canary worker's completed work without re-running it, and fans out only the
 * remaining `N - 1` workers.
 */
async function runWaveWithCanary(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid runWaveWithCanary options: expected an object');
  }
  const {
    workers,
    harness = 'unknown',
    provider = null,
    verifiedHarnesses = null,
    noCanary = false,
    minWorkers = CANARY_MIN_WORKERS,
    runWorker,
    onTelemetry = null,
    env: runnerEnv = process.env,
  } = options;

  const harnessKey = typeof harness === 'string' ? harness.trim().toLowerCase() : '';
  let concurrency = options.concurrency;
  if (concurrency === undefined || concurrency === null) {
    concurrency = 4;
    try {
      const { resolveEffectiveResourceLimits } = loadResourceLimits();
      const resolved = resolveEffectiveResourceLimits({
        env: runnerEnv,
        harness: typeof harness === 'string' ? harness : null,
      });
      if (resolved && resolved.enabled) {
        const harnessEntry = resolved.harnesses && resolved.harnesses[harnessKey];
        const autoConcurrency =
          (harnessEntry && Number.isInteger(harnessEntry.maxConcurrentAgents) && harnessEntry.maxConcurrentAgents) ||
          (resolved.agents && Number.isInteger(resolved.agents.maxConcurrentAgents) && resolved.agents.maxConcurrentAgents) ||
          4;
        concurrency = Math.max(1, autoConcurrency);
      }
    } catch {
      concurrency = 4;
    }
  } else {
    concurrency = Math.max(1, Math.floor(Number(concurrency) || 1));
  }

  // Always clamp Codex concurrency (automatic OR explicit) to active host thread budget
  if (harnessKey === 'codex') {
    try {
      const codexCfg =
        options.effectiveConfig ||
        resolveEffectiveCodexConfig({
          env: runnerEnv,
          home: options.home,
          cwd: options.cwd || null,
          trustedWorkspace: options.trustedWorkspace,
        });
      if (codexCfg && codexCfg.hostLimits && Number.isInteger(codexCfg.hostLimits.maxConcurrentThreads)) {
        concurrency = Math.max(1, Math.min(concurrency, codexCfg.hostLimits.maxConcurrentThreads));
      }
    } catch {
      // Non-fatal fallback
    }
  }

  if (!Array.isArray(workers)) {
    throw new TypeError('runWaveWithCanary requires workers array');
  }
  if (typeof runWorker !== 'function') {
    throw new TypeError('runWaveWithCanary requires a runWorker(worker, meta) function');
  }

  const emitTelemetry = (evt) => {
    if (typeof onTelemetry === 'function') {
      onTelemetry(evt);
    }
  };

  const decision = shouldRunCanaryPreflight({
    workerCount: workers.length,
    harness,
    provider,
    verifiedHarnesses,
    noCanary: Boolean(noCanary),
    minWorkers,
  });

  const invokeSafe = async (worker, meta) => {
    try {
      const result = await runWorker(worker, meta);
      return { worker, result, error: null, isCanary: Boolean(meta.isCanary) };
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      return {
        worker,
        result: { exitCode: 1, timedOut: false, error: errorObj, stderr: errorObj.message },
        error: errorObj,
        isCanary: Boolean(meta.isCanary),
      };
    }
  };

  // Optional bounded pre-wave launch check (config + capability + single safe fallback retry)
  let launchCheck = null;
  let selectedExecution = null;
  if (typeof options.launchProbe === 'function') {
    launchCheck = await runBoundedLaunchCheck({
      host: harness,
      env: runnerEnv,
      home: options.home,
      cwd: options.cwd,
      trustedWorkspace: options.trustedWorkspace,
      capabilities: options.capabilities,
      capabilitiesLoader: options.capabilitiesLoader,
      refreshCapabilities: options.refreshCapabilities,
      effectiveConfig: options.effectiveConfig,
      policy: options.launchPolicy,
      requestedModel: options.requestedModel,
      effort: options.effort,
      writes: options.writes,
      taskClass: options.taskClass,
      launchProbe: options.launchProbe,
      onPreserveCheckpoint: options.onPreserveCheckpoint,
      allowCostEscalation: options.allowCostEscalation,
    });
    if (!launchCheck.ok) {
      const telemetry = buildCanaryPreflightTelemetry({
        status: 'blocked_launch',
        harness: decision.harnessKey,
        elapsedMs: 0,
        avoidedSpawns: workers.length,
        failureCategory: 'provider',
        reason: launchCheck.blockedReason,
      });
      emitTelemetry(telemetry);
      return {
        aborted: true,
        blocked: true,
        waveState: 'blocked_launch',
        preserveCheckpoint: true,
        launchCheck,
        selectedExecution: null,
        canaryRan: false,
        canaryHandle: null,
        results: [],
        skippedWorkers: [...workers],
        canaryPreflight: telemetry,
      };
    }
    selectedExecution = {
      requestedModel: launchCheck.requestedModel,
      requestedEffort: launchCheck.requestedEffort,
      selectedModel: launchCheck.selectedModel,
      selectedEffort: launchCheck.selectedEffort,
      dispatchedModel: launchCheck.dispatchedModel,
      dispatchedEffort: launchCheck.dispatchedEffort,
      actualModel: launchCheck.actualModel,
      actualEffort: launchCheck.actualEffort,
      modelConfirmed: Boolean(launchCheck.modelConfirmed),
      effortConfirmed: Boolean(launchCheck.effortConfirmed),
      writes: Boolean(launchCheck.writes),
      sandboxMode: launchCheck.sandboxMode,
      fork_turns: launchCheck.fork_turns,
      hostRunId: launchCheck.hostRunId,
      fallbackAttempted: Boolean(launchCheck.fallbackAttempted),
      fallbackReason: launchCheck.fallbackReason,
    };
  }

  const dispatchMeta = selectedExecution
    ? {
        selectedModel: selectedExecution.selectedModel,
        selectedEffort: selectedExecution.selectedEffort,
        requestedModel: selectedExecution.requestedModel,
        requestedEffort: selectedExecution.requestedEffort,
        dispatchedModel: selectedExecution.dispatchedModel,
        dispatchedEffort: selectedExecution.dispatchedEffort,
        actualModel: selectedExecution.actualModel,
        actualEffort: selectedExecution.actualEffort,
        modelConfirmed: selectedExecution.modelConfirmed,
        effortConfirmed: selectedExecution.effortConfirmed,
        writes: selectedExecution.writes,
        sandboxMode: selectedExecution.sandboxMode,
        fork_turns: selectedExecution.fork_turns,
        fallbackAttempted: selectedExecution.fallbackAttempted,
        fallbackReason: selectedExecution.fallbackReason,
        selectedExecution,
        launchCheck,
      }
    : {};

  if (!decision.runCanary) {
    const telemetry = buildCanaryPreflightTelemetry({
      status: noCanary ? 'disabled' : 'skipped',
      harness: decision.harnessKey,
      elapsedMs: 0,
      avoidedSpawns: 0,
      reason: decision.reason,
    });
    emitTelemetry(telemetry);
    const results = await runPoolBounded(workers, concurrency, (w, idx) =>
      invokeSafe(w, { isCanary: false, index: idx, ...dispatchMeta })
    );
    return {
      aborted: false,
      canaryRan: false,
      canaryHandle: null,
      concurrency,
      ...(launchCheck ? { launchCheck, selectedExecution } : {}),
      results,
      skippedWorkers: [],
      canaryPreflight: telemetry,
    };
  }

  const canaryWorker = workers[0];
  const remainingWorkers = workers.slice(1);
  const canaryHandle =
    canaryWorker && typeof canaryWorker === 'object' && typeof canaryWorker.handle === 'string'
      ? canaryWorker.handle
      : typeof canaryWorker === 'string'
        ? canaryWorker
        : 'worker-0';

  const startedAt = Date.now();
  const canaryEntry = await invokeSafe(canaryWorker, { isCanary: true, index: 0, ...dispatchMeta });
  const elapsedMs = Math.max(0, Date.now() - startedAt);
  const classification = classifyCanaryFailure(canaryEntry.error || canaryEntry.result);
  canaryEntry.failure = classification;

  if (classification.abortFanout) {
    const telemetry = buildCanaryPreflightTelemetry({
      status: 'failed',
      harness: decision.harnessKey,
      elapsedMs,
      avoidedSpawns: remainingWorkers.length,
      failureCategory: classification.category,
      reason: classification.reason,
      canaryHandle,
    });
    emitTelemetry(telemetry);
    return {
      aborted: true,
      canaryRan: true,
      canaryHandle,
      concurrency,
      ...(launchCheck ? { launchCheck, selectedExecution } : {}),
      results: [canaryEntry],
      skippedWorkers: remainingWorkers,
      canaryPreflight: telemetry,
    };
  }

  markHarnessVerifiedInStore(verifiedHarnesses, harness, provider);
  const telemetry = buildCanaryPreflightTelemetry({
    status: 'passed',
    harness: decision.harnessKey,
    elapsedMs,
    avoidedSpawns: 0,
    canaryHandle,
  });
  emitTelemetry(telemetry);

  // Reuse canary worker's completed result; fan out ONLY remaining N-1 workers.
  const remainingResults = await runPoolBounded(remainingWorkers, concurrency, (w, idx) =>
    invokeSafe(w, { isCanary: false, index: idx + 1, ...dispatchMeta })
  );

  return {
    aborted: false,
    canaryRan: true,
    canaryHandle,
    concurrency,
    ...(launchCheck ? { launchCheck, selectedExecution } : {}),
    results: [canaryEntry, ...remainingResults],
    skippedWorkers: [],
    canaryPreflight: telemetry,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_SEC,
  MAX_TIMEOUT_SEC,
  CANARY_MIN_WORKERS,
  CANARY_FAILURE_SIGNATURES,
  HARNESS_PRIORITY,
  HARNESS_ADAPTERS,
  parseTeamOverride,
  sliceRequiresMcp,
  resolveClaudeScopedPlugins,
  normalizeHarnessAlias,
  normalizeCanaryHarnessKey,
  createCanaryHarnessTracker,
  classifyCanaryFailure,
  shouldRunCanaryPreflight,
  buildCanaryPreflightTelemetry,
  runWaveWithCanary,
  validateSafeOptionString,
  parseTimeoutSeconds,
  findBinaryOnPath,
  detectAvailableHarnesses,
  resolveHarnessSelection,
  resolveHarnessList,
  extractPromptBlock,
  buildE2ePrompt,
  formatSafeWindowsShim,
  createFlashmobCliShim,
  buildChildEnv,
  initSandboxGitRepo,
  collectSandboxArtifactChanges,
  inferModelFamily,
  extractTokenMetricsFromOutput,
  recordWaveRunTelemetry,
  cleanupInvocationPaths,
  invokeLocalHarness,
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
  inspectHostModelHealth,
  selectRoleExecutionPolicy,
  runBoundedLaunchCheck,
};
