'use strict';
/**
 * Zero-dependency runtime & install-time harness / inference-provider detector
 * for CrewFlashMob (modeled on Crew's hooks/tooling.js: <1 ms, zero network,
 * pure env/fs checks, fail-closed validation).
 */

const { VALID_HOSTS } = require('./flashmob');

const CORE_BUNDLE_ITEMS = Object.freeze([
  'AGENTS.md',
  'README.md',
  'INSTALL.md',
  'SPEC.md',
  'LICENSE',
  'crew-persona.json',
  'package.json',
  'bin',
  'hooks',
  'lib',
  'skills',
]);

// Harness-tailored bundle allowlists so each harness receives ONLY its own
// manifests and never accumulates dead cross-harness configs.
const HARNESS_BUNDLE_ITEMS = Object.freeze({
  claude: Object.freeze([...CORE_BUNDLE_ITEMS, '.claude-plugin']),
  codex: Object.freeze([...CORE_BUNDLE_ITEMS, '.codex-plugin']),
  antigravity: Object.freeze([...CORE_BUNDLE_ITEMS, 'rules', 'plugin.json', 'gemini-extension.json']),
  grok: Object.freeze([...CORE_BUNDLE_ITEMS, 'plugin.json', '.grok-plugin']),
  gemini: Object.freeze([...CORE_BUNDLE_ITEMS, 'gemini-extension.json']),
  cursor: Object.freeze([...CORE_BUNDLE_ITEMS, '.cursor-plugin']),
  copilot: Object.freeze([...CORE_BUNDLE_ITEMS, '.github']),
  pi: Object.freeze(['skills']),
  opencode: Object.freeze(['skills']),
});

const DEFAULT_AGENT_TURN_LIMITS = Object.freeze({
  verifier: 35,
  worker: 50,
  audit: 60,
  auditLarge: 80,
  hardMax: 200,
});

const PROVIDER_BY_HOST = Object.freeze({
  antigravity: {
    provider: 'google',
    billingGuard: '1x-skills-only',
    writerSpawn: 'self',
    verifierSpawn: 'research',
    readOnlyTier: 'built-in research (1x)',
    turnLimits: DEFAULT_AGENT_TURN_LIMITS,
  },
  claude: {
    provider: 'anthropic',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'sonnet/haiku (verifier maxTurns=35, audit maxTurns=60-80)',
    turnLimits: DEFAULT_AGENT_TURN_LIMITS,
  },
  codex: {
    provider: 'openai',
    billingGuard: 'openai-yaml-no-implicit',
    writerSpawn: 'worker',
    verifierSpawn: 'explorer',
    readOnlyTier: 'lighter subagent model, low reasoning effort',
  },
  grok: {
    provider: 'xai',
    billingGuard: 'compat-isolated-bounded-subagents',
    writerSpawn: 'general-purpose',
    verifierSpawn: 'explore',
    readOnlyTier: 'explore/plan on grok-4.6 (max_depth=1)',
  },
  cursor: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  gemini: {
    provider: 'google',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  copilot: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  pi: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  opencode: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  crew: {
    provider: 'multi',
    billingGuard: 'crew-control-plane',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'orchestrator-selected checker tier',
  },
});

const ENV_PROBES = Object.freeze([
  { host: 'crew', vars: ['CREW_APP', 'CREW_ACTIVE_PERSONA'] },
  {
    host: 'antigravity',
    vars: [
      'ANTIGRAVITY_CLI',
      'AGY_SESSION_ID',
      'ANTIGRAVITY_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_AGENT',
      'AGY_CONFIG_DIR',
    ],
  },
  { host: 'claude', vars: ['CLAUDE_PLUGIN_ROOT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'] },
  { host: 'codex', vars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI'] },
  { host: 'grok', vars: ['GROK_SESSION_ID', 'GROK_HOOK_EVENT', 'GROK_WORKSPACE_ROOT', 'GROK_LEADER_SOCKET'] },
  { host: 'cursor', vars: ['CURSOR_PLUGIN_ROOT', 'CURSOR_AGENT', 'CURSOR_TRACE_ID'] },
  { host: 'gemini', vars: ['GEMINI_CLI', 'GEMINI_EXTENSION_DIR'] },
  { host: 'copilot', vars: ['COPILOT_CLI', 'GITHUB_COPILOT_CLI'] },
  { host: 'opencode', vars: ['OPENCODE', 'OPENCODE_SESSION_ID'] },
  { host: 'pi', vars: ['PI_CODING_AGENT', 'OMP_SESSION_ID'] },
]);

function hasNonEmptyEnv(env, name) {
  return env && env[name] !== undefined && String(env[name]).trim() !== '';
}

function normalizeHostOverride(raw, label = 'CREW_HARNESS') {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || val === 'auto') return null;
  if (!VALID_HOSTS.has(val)) {
    throw new Error(`Invalid ${label}: unsupported harness '${val}'`);
  }
  return val;
}

function describeProviderPolicy(host) {
  return PROVIDER_BY_HOST[host] || null;
}

function detectRuntimeHarness(env = process.env, explicitHost = null) {
  const safeEnv = env || process.env;

  if (explicitHost !== null && explicitHost !== undefined && String(explicitHost).trim() !== '') {
    const host = normalizeHostOverride(explicitHost, '--host');
    if (host) {
      return {
        host,
        source: 'explicit',
        ...(describeProviderPolicy(host) || {}),
      };
    }
  }

  if (hasNonEmptyEnv(safeEnv, 'CREW_HARNESS')) {
    const host = normalizeHostOverride(safeEnv.CREW_HARNESS, 'CREW_HARNESS');
    if (host) {
      return {
        host,
        source: 'env:CREW_HARNESS',
        ...(describeProviderPolicy(host) || {}),
      };
    }
  }

  for (const probe of ENV_PROBES) {
    for (const varName of probe.vars) {
      if (hasNonEmptyEnv(safeEnv, varName)) {
        return {
          host: probe.host,
          source: `env:${varName}`,
          ...(describeProviderPolicy(probe.host) || {}),
        };
      }
    }
  }

  return {
    host: null,
    source: 'undetected',
    provider: null,
    billingGuard: null,
    writerSpawn: null,
    verifierSpawn: null,
    readOnlyTier: null,
  };
}

function bundleItemsForHarness(harnessId) {
  return HARNESS_BUNDLE_ITEMS[harnessId] || CORE_BUNDLE_ITEMS;
}

function harnessUsesOpenAiYaml(harnessId) {
  return harnessId === 'codex';
}

module.exports = {
  CORE_BUNDLE_ITEMS,
  HARNESS_BUNDLE_ITEMS,
  DEFAULT_AGENT_TURN_LIMITS,
  PROVIDER_BY_HOST,
  normalizeHostOverride,
  describeProviderPolicy,
  detectRuntimeHarness,
  bundleItemsForHarness,
  harnessUsesOpenAiYaml,
};
