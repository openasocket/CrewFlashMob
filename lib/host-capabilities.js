'use strict';
/**
 * Zero-dependency Host Capabilities, Effective Config Resolution, Stale-Model
 * Detection, Role-to-Model/Effort Selection, and Bounded Pre-Wave Launch Check
 * for CrewFlashMob.
 *
 * Design invariants:
 * - Zero external dependencies; zero network I/O; fail-closed symlink safety
 *   via `lib/fs-safe.js`.
 * - Preserves valid user choices; NEVER hardcodes unavailable model defaults
 *   and NEVER silently edits user-wide config files.
 * - Workspace overrides (e.g., `<cwd>/.codex/config.toml`) apply ONLY when the
 *   workspace is explicitly trusted in effective user config.
 * - Separates persona, write permission (`writes` / `sandboxMode`), model, and
 *   reasoning effort; read-only work (audit, decomposition, verification) can
 *   require high reasoning effort and capable models.
 * - Enforces verifier independence: equal-or-greater capability tier/effort,
 *   never self-review, cross-provider preference with honest same-provider
 *   limitation recording.
 * - Bounded launch check: detects unknown/unavailable models, refreshes
 *   capabilities once, retries at most once with an authorized suitable
 *   alternative that does NOT silently escalate cost, widen permissions, or
 *   drop required capability; otherwise marks the wave `blocked_launch` and
 *   preserves the checkpoint.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
} = require('./fs-safe');

const MAX_HOST_CONFIG_BYTES = 1024 * 1024; // 1 MiB (mirrors Crew codex-config cap)
const MAX_MODELS_CACHE_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_CODEX_MAX_CONCURRENT_THREADS = 4;
const DEFAULT_CODEX_MAX_DEPTH = 1;

const TASK_CLASSES = Object.freeze({
  mechanical: Object.freeze({
    id: 'mechanical',
    tierRank: 1,
    defaultEffort: 'low',
    requiresVision: false,
    description: 'Inventory, counts, and mechanical checks',
  }),
  bounded: Object.freeze({
    id: 'bounded',
    tierRank: 2,
    defaultEffort: 'medium',
    requiresVision: false,
    description: 'Bounded module review, normal coding, and tests',
  }),
  reasoning: Object.freeze({
    id: 'reasoning',
    tierRank: 3,
    defaultEffort: 'high',
    exceptionEffort: 'xhigh',
    requiresVision: false,
    description: 'Decomposition, cross-module reasoning, conflicting evidence, and final adjudication',
  }),
  visual: Object.freeze({
    id: 'visual',
    tierRank: 2,
    defaultEffort: 'medium',
    requiresVision: true,
    description: 'Visual or UI inspection',
  }),
});

const EFFORT_RANK = Object.freeze({
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
  persistent: 7,
});

const UNKNOWN_MODEL_ERROR_PATTERNS = Object.freeze([
  'unknown model',
  'model_not_found',
  'model not found',
  'for spawn_agent',
  'unsupported model',
  'invalid model',
  'model is not available',
  'not authorized for model',
  'does not exist or you do not have access',
]);

const UNSUPPORTED_EFFORT_ERROR_PATTERNS = Object.freeze([
  'unsupported reasoning effort',
  'invalid reasoning effort',
  'unknown reasoning effort',
  'unsupported effort',
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function resolveEnvDir(env, key, fallback) {
  const raw = env && typeof env[key] === 'string' ? env[key].trim() : '';
  if (!raw || raw.includes('\0')) return path.resolve(fallback);
  return path.resolve(raw);
}

function stripTomlInlineComment(value) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function parseTomlScalar(rawVal) {
  const cleaned = stripTomlInlineComment(String(rawVal || '').trim());
  if (!cleaned) return '';
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (/^-?\d+$/.test(cleaned)) {
    const n = Number.parseInt(cleaned, 10);
    if (Number.isSafeInteger(n)) return n;
  }
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    const quote = cleaned[0];
    const inner = cleaned.slice(1, -1);
    if (quote === '"') {
      return inner.replace(/\\(["\\])/g, '$1');
    }
    return inner;
  }
  return cleaned;
}

function parseSectionHeaderName(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return null;
  const closeIdx = trimmed.lastIndexOf(']');
  if (closeIdx <= 1) return null;
  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing && !trailing.startsWith('#')) return null;
  return trimmed.slice(1, closeIdx).trim();
}

/**
 * Lightweight, zero-dependency, ReDoS-safe TOML subset parser tailored for
 * Codex `config.toml` top-level keys, `[agents]`, `[profiles.*]`, and
 * `[projects."..."]`.
 */
function parseCodexToml(text) {
  const topLevel = Object.create(null);
  const agents = Object.create(null);
  const profiles = Object.create(null);
  const projects = Object.create(null);
  const sections = Object.create(null);

  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let currentSection = '';

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[[')) {
      currentSection = '__array_table__';
      continue;
    }
    const header = parseSectionHeaderName(trimmed);
    if (header !== null) {
      currentSection = header;
      if (!sections[currentSection]) sections[currentSection] = Object.create(null);
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim();
    const key = parseTomlScalar(rawKey);
    if (typeof key !== 'string' || !key) continue;
    const val = parseTomlScalar(trimmed.slice(eqIdx + 1));

    if (!currentSection) {
      topLevel[key] = val;
      continue;
    }
    if (currentSection === '__array_table__') continue;
    sections[currentSection][key] = val;

    if (currentSection === 'agents') {
      agents[key] = val;
      continue;
    }

    if (currentSection.startsWith('profiles.')) {
      const profileName = String(parseTomlScalar(currentSection.slice('profiles.'.length))).trim();
      if (profileName) {
        if (!profiles[profileName]) profiles[profileName] = Object.create(null);
        profiles[profileName][key] = val;
      }
      continue;
    }

    if (currentSection.startsWith('projects.')) {
      const projectPath = String(parseTomlScalar(currentSection.slice('projects.'.length))).trim();
      if (projectPath) {
        if (!projects[projectPath]) projects[projectPath] = Object.create(null);
        projects[projectPath][key] = val;
      }
    }
  }

  return { topLevel, agents, profiles, projects, sections };
}

function readOptionalConfigFile(filePath, label, stopDir = null, maxBytes = MAX_HOST_CONFIG_BYTES) {
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const st = assertNotSymlinkIfExists(filePath, label);
  if (!st) return { exists: false, text: '' };
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  }
  const text = readRegularFileBounded(filePath, maxBytes, label, stopDir);
  return { exists: true, text };
}

function normalizePathForTrustComparison(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  let resolved = path.resolve(p.trim());
  if (resolved.length > 1 && resolved.endsWith(path.sep)) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWorkspaceTrustedInCodexConfig(parsedUserConfig, cwd) {
  if (!cwd || !parsedUserConfig || !parsedUserConfig.projects) return false;
  const targetNorm = normalizePathForTrustComparison(cwd);
  if (!targetNorm) return false;
  for (const [projPath, entry] of Object.entries(parsedUserConfig.projects)) {
    if (!entry || String(entry.trust_level || '').trim().toLowerCase() !== 'trusted') continue;
    const projNorm = normalizePathForTrustComparison(projPath);
    if (!projNorm) continue;
    if (targetNorm === projNorm || targetNorm.startsWith(`${projNorm}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve effective Codex configuration across user config (`$CODEX_HOME/config.toml`)
 * and optional workspace override (`<cwd>/.codex/config.toml`, applied ONLY when
 * the workspace is trusted in user config or `trustedWorkspace: true`).
 */
function resolveEffectiveCodexConfig(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const home = typeof opts.home === 'string' && opts.home.trim() ? path.resolve(opts.home.trim()) : getHomeDir(env);
  const codexRoot = resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex'));
  const userConfigPath = path.join(codexRoot, 'config.toml');
  const stopDir = codexRoot.startsWith(`${home}${path.sep}`) || codexRoot === home ? home : path.dirname(codexRoot);

  const userRaw = readOptionalConfigFile(userConfigPath, 'Codex user config.toml', stopDir);
  const userParsed = parseCodexToml(userRaw.text);

  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : null;
  let workspaceConfigPath = null;
  let workspaceConfigExists = false;
  let workspaceTrusted = false;
  let workspaceOverrideApplied = false;
  let workspaceOverrideIgnoredReason = null;
  let workspaceParsed = null;

  if (cwd) {
    workspaceTrusted =
      opts.trustedWorkspace === true || isWorkspaceTrustedInCodexConfig(userParsed, cwd);
    workspaceConfigPath = path.join(cwd, '.codex', 'config.toml');
    const wsRaw = readOptionalConfigFile(workspaceConfigPath, 'Codex workspace config.toml', cwd);
    workspaceConfigExists = wsRaw.exists;
    if (wsRaw.exists) {
      if (workspaceTrusted) {
        workspaceParsed = parseCodexToml(wsRaw.text);
        workspaceOverrideApplied = true;
      } else {
        workspaceOverrideIgnoredReason = 'project_not_trusted';
      }
    }
  }

  const mergeLayer = (base, override) => {
    const out = { ...base };
    if (override && typeof override === 'object') {
      for (const [k, v] of Object.entries(override)) {
        if (v !== undefined && v !== '') out[k] = v;
      }
    }
    return out;
  };

  const effectiveTop = mergeLayer(userParsed.topLevel, workspaceParsed && workspaceParsed.topLevel);
  const effectiveAgents = mergeLayer(userParsed.agents, workspaceParsed && workspaceParsed.agents);
  const effectiveProfiles = Object.create(null);
  for (const [name, p] of Object.entries(userParsed.profiles)) {
    effectiveProfiles[name] = { ...p };
  }
  if (workspaceParsed && workspaceParsed.profiles) {
    for (const [name, p] of Object.entries(workspaceParsed.profiles)) {
      effectiveProfiles[name] = mergeLayer(effectiveProfiles[name] || {}, p);
    }
  }

  // Env overrides (only when explicitly set)
  const envModel =
    (typeof env.CODEX_MODEL === 'string' && env.CODEX_MODEL.trim()) ||
    (typeof env.OPENAI_MODEL === 'string' && env.OPENAI_MODEL.trim()) ||
    null;

  const rawMaxThreads =
    effectiveAgents.max_concurrent_threads_per_session ??
    effectiveAgents.max_threads ??
    DEFAULT_CODEX_MAX_CONCURRENT_THREADS;
  const maxConcurrentThreads =
    Number.isInteger(Number(rawMaxThreads)) && Number(rawMaxThreads) >= 1
      ? Math.min(32, Number(rawMaxThreads))
      : DEFAULT_CODEX_MAX_CONCURRENT_THREADS;

  const rawMaxDepth = effectiveAgents.max_depth ?? DEFAULT_CODEX_MAX_DEPTH;
  const maxDepth =
    Number.isInteger(Number(rawMaxDepth)) && Number(rawMaxDepth) >= 1
      ? Math.min(8, Number(rawMaxDepth))
      : DEFAULT_CODEX_MAX_DEPTH;

  const configuredModels = [];
  if (typeof effectiveTop.model === 'string' && effectiveTop.model.trim()) {
    configuredModels.push({
      keyPath: 'model',
      model: effectiveTop.model.trim(),
      effort: typeof effectiveTop.model_reasoning_effort === 'string' ? effectiveTop.model_reasoning_effort.trim() : null,
      source: workspaceOverrideApplied && workspaceParsed.topLevel.model ? 'workspace' : 'user',
    });
  }
  if (typeof effectiveAgents.default_subagent_model === 'string' && effectiveAgents.default_subagent_model.trim()) {
    configuredModels.push({
      keyPath: 'agents.default_subagent_model',
      model: effectiveAgents.default_subagent_model.trim(),
      effort: typeof effectiveAgents.default_subagent_reasoning_effort === 'string'
        ? effectiveAgents.default_subagent_reasoning_effort.trim()
        : null,
      source: workspaceOverrideApplied && workspaceParsed.agents.default_subagent_model ? 'workspace' : 'user',
    });
  }
  for (const [profileName, prof] of Object.entries(effectiveProfiles)) {
    if (prof && typeof prof.model === 'string' && prof.model.trim()) {
      configuredModels.push({
        keyPath: `profiles.${profileName}.model`,
        model: prof.model.trim(),
        effort: typeof prof.model_reasoning_effort === 'string' ? prof.model_reasoning_effort.trim() : null,
        source:
          workspaceOverrideApplied &&
          workspaceParsed.profiles[profileName] &&
          workspaceParsed.profiles[profileName].model
            ? 'workspace'
            : 'user',
      });
    }
  }

  return {
    host: 'codex',
    codexRoot,
    userConfigPath,
    userConfigExists: userRaw.exists,
    workspaceConfigPath,
    workspaceConfigExists,
    workspaceTrusted,
    workspaceOverrideApplied,
    workspaceOverrideIgnoredReason,
    model: envModel || (typeof effectiveTop.model === 'string' ? effectiveTop.model.trim() : null),
    modelSource: envModel
      ? 'env'
      : workspaceOverrideApplied && workspaceParsed.topLevel.model
        ? 'workspace'
        : effectiveTop.model
          ? 'user'
          : 'none',
    reasoningEffort:
      typeof effectiveTop.model_reasoning_effort === 'string' && effectiveTop.model_reasoning_effort.trim()
        ? effectiveTop.model_reasoning_effort.trim()
        : null,
    agentsEnabled: effectiveAgents.enabled !== false,
    defaultSubagentModel:
      typeof effectiveAgents.default_subagent_model === 'string' && effectiveAgents.default_subagent_model.trim()
        ? effectiveAgents.default_subagent_model.trim()
        : null,
    profiles: effectiveProfiles,
    configuredModels,
    hostLimits: {
      maxConcurrentThreads,
      maxDepth,
    },
  };
}

function normalizeModelCatalogEntry(raw, defaultProvider = 'openai') {
  if (!raw || typeof raw !== 'object') return null;
  const slug = String(raw.slug || raw.id || raw.model || '').trim();
  if (!slug) return null;

  const rawEfforts = Array.isArray(raw.supported_reasoning_levels)
    ? raw.supported_reasoning_levels.map((r) => (typeof r === 'string' ? r : r && r.effort)).filter(Boolean)
    : Array.isArray(raw.supportedEfforts)
      ? raw.supportedEfforts.filter(Boolean)
      : [];
  const supportedEfforts = [...new Set(rawEfforts.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const defaultEffort = String(raw.default_reasoning_level || raw.defaultEffort || 'medium').trim().toLowerCase();
  const visibility = String(raw.visibility || 'list').trim().toLowerCase();
  const inputModalities = Array.isArray(raw.input_modalities)
    ? raw.input_modalities.map((m) => String(m).trim().toLowerCase())
    : Array.isArray(raw.inputModalities)
      ? raw.inputModalities.map((m) => String(m).trim().toLowerCase())
      : ['text'];
  const visionCapable = Boolean(raw.visionCapable) || inputModalities.includes('image');
  const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 100;
  const provider = String(raw.provider || inferProviderFromModelSlug(slug) || defaultProvider).trim().toLowerCase();
  const tierInfo = classifyModelCapabilityTier(slug, {
    supportedEfforts,
    visionCapable,
    tierHint: raw.capabilityTier || raw.tier || null,
  });

  return {
    slug,
    displayName: String(raw.display_name || raw.displayName || slug).trim(),
    provider,
    visibility,
    authorized: raw.authorized !== false,
    supportedEfforts,
    defaultEffort,
    inputModalities,
    visionCapable,
    priority,
    capabilityTier: tierInfo.tier,
    tierRank: tierInfo.tierRank,
    costRank: tierInfo.costRank,
    versionScore: parseModelVersionScore(slug),
  };
}

function inferProviderFromModelSlug(slug) {
  const lower = String(slug || '').trim().toLowerCase();
  if (!lower) return 'unknown';
  if (/^(?:gpt|o1|o3|o4|codex|openai)/.test(lower)) return 'openai';
  if (/^(?:claude|anthropic)/.test(lower)) return 'anthropic';
  if (/^(?:gemini|google)/.test(lower)) return 'google';
  if (/^(?:grok|xai)/.test(lower)) return 'xai';
  return 'unknown';
}

function parseModelVersionScore(slug) {
  const lower = String(slug || '').trim().toLowerCase();
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(lower);
  if (!m) return 0;
  const major = Number.parseInt(m[1] || '0', 10) || 0;
  const minor = Number.parseInt(m[2] || '0', 10) || 0;
  const patch = Number.parseInt(m[3] || '0', 10) || 0;
  return major * 10000 + minor * 100 + patch;
}

function classifyModelCapabilityTier(slug, { supportedEfforts = [], visionCapable = false, tierHint = null } = {}) {
  const hint = typeof tierHint === 'string' ? tierHint.trim().toLowerCase() : '';
  if (hint === 'mechanical' || hint === 'fast') return { tier: 'mechanical', tierRank: 1, costRank: 1 };
  if (hint === 'bounded' || hint === 'standard') return { tier: 'bounded', tierRank: 2, costRank: 2 };
  if (hint === 'visual' || hint === 'vision') return { tier: 'visual', tierRank: 2, costRank: 2 };
  if (hint === 'reasoning' || hint === 'frontier') return { tier: 'reasoning', tierRank: 3, costRank: 3 };

  const lower = String(slug || '').trim().toLowerCase();
  // Fast / lightweight / mechanical tier markers
  if (
    lower.includes('luna') ||
    lower.includes('mini') ||
    lower.includes('nano') ||
    lower.includes('haiku') ||
    lower.includes('flash') ||
    lower.includes('lite')
  ) {
    return { tier: 'mechanical', tierRank: 1, costRank: 1 };
  }
  // Visual / multimodal specialized tier markers
  if (lower.includes('terra') || lower.includes('vision')) {
    return { tier: 'visual', tierRank: 2, costRank: 2 };
  }
  // High-reasoning / frontier tier markers
  if (
    lower.includes('astra') ||
    lower.includes('opus') ||
    lower.includes('fable') ||
    lower.includes('pro') ||
    lower.includes('ultra') ||
    lower.includes('neon') ||
    supportedEfforts.includes('persistent')
  ) {
    return { tier: 'reasoning', tierRank: 3, costRank: 3 };
  }
  // Standard / bounded coding & review tier markers
  if (lower.includes('sol') || lower.includes('sonnet') || lower.includes('codex')) {
    return { tier: 'bounded', tierRank: 2, costRank: 2 };
  }
  return { tier: visionCapable ? 'bounded' : 'bounded', tierRank: 2, costRank: 2 };
}

/**
 * Discover host-supported models and efforts from local host cache (e.g.
 * `$CODEX_HOME/models_cache.json`) or an injected `capabilitiesLoader`.
 * Zero network I/O by default.
 */
function discoverHostCapabilities(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const host = String(opts.host || 'codex').trim().toLowerCase();
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const home = typeof opts.home === 'string' && opts.home.trim() ? path.resolve(opts.home.trim()) : getHomeDir(env);

  if (typeof opts.capabilitiesLoader === 'function') {
    const loaded = opts.capabilitiesLoader({ host, env, home, cwd: opts.cwd || null, refresh: Boolean(opts.refresh) });
    const rawModels = Array.isArray(loaded && loaded.models) ? loaded.models : Array.isArray(loaded) ? loaded : [];
    const models = rawModels.map((m) => normalizeModelCatalogEntry(m, host === 'codex' ? 'openai' : 'unknown')).filter(Boolean);
    return {
      host,
      available: models.length > 0,
      source: (loaded && loaded.source) || 'injected_loader',
      fetchedAt: (loaded && loaded.fetchedAt) || new Date().toISOString(),
      models,
      visibleModels: models.filter((m) => m.visibility !== 'hide' && m.authorized),
      allModelSlugs: models.map((m) => m.slug),
      hostLimits: (loaded && loaded.hostLimits) || {
        maxConcurrentThreads: DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
        maxDepth: DEFAULT_CODEX_MAX_DEPTH,
      },
    };
  }

  if (host === 'codex') {
    const codexRoot = resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex'));
    const stopDir = codexRoot.startsWith(`${home}${path.sep}`) || codexRoot === home ? home : path.dirname(codexRoot);
    const cachePath = path.join(codexRoot, 'models_cache.json');
    const effCfg = resolveEffectiveCodexConfig({ env, home, cwd: opts.cwd, trustedWorkspace: opts.trustedWorkspace });

    const cacheRaw = readOptionalConfigFile(cachePath, 'Codex models_cache.json', stopDir, MAX_MODELS_CACHE_BYTES);
    if (!cacheRaw.exists) {
      return {
        host: 'codex',
        available: false,
        source: 'missing_models_cache',
        cachePath,
        fetchedAt: null,
        models: [],
        visibleModels: [],
        allModelSlugs: [],
        hostLimits: effCfg.hostLimits,
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(cacheRaw.text);
    } catch (err) {
      return {
        host: 'codex',
        available: false,
        source: 'corrupt_models_cache',
        error: err.message,
        cachePath,
        fetchedAt: null,
        models: [],
        visibleModels: [],
        allModelSlugs: [],
        hostLimits: effCfg.hostLimits,
      };
    }

    const rawModels = Array.isArray(parsed && parsed.models) ? parsed.models : [];
    const models = rawModels.map((m) => normalizeModelCatalogEntry(m, 'openai')).filter(Boolean);
    return {
      host: 'codex',
      available: models.length > 0,
      source: 'codex_models_cache',
      cachePath,
      fetchedAt: (parsed && parsed.fetched_at) || null,
      clientVersion: (parsed && parsed.client_version) || null,
      models,
      visibleModels: models.filter((m) => m.visibility !== 'hide' && m.authorized),
      allModelSlugs: models.map((m) => m.slug),
      hostLimits: effCfg.hostLimits,
    };
  }

  return {
    host,
    available: false,
    source: 'unimplemented_host_catalog',
    fetchedAt: null,
    models: [],
    visibleModels: [],
    allModelSlugs: [],
    hostLimits: { maxConcurrentThreads: 4, maxDepth: 1 },
  };
}

function findModelInCapabilities(capabilities, slug) {
  if (!capabilities || !Array.isArray(capabilities.models) || !slug) return null;
  const target = String(slug).trim().toLowerCase();
  return capabilities.models.find((m) => m && m.slug.toLowerCase() === target) || null;
}

function rankCandidatesForTask(models, taskClassId) {
  const spec = TASK_CLASSES[taskClassId] || TASK_CLASSES.bounded;
  const eligible = (Array.isArray(models) ? models : []).filter((m) => {
    if (!m || m.authorized === false) return false;
    if (m.visibility === 'hide') return false;
    if (spec.requiresVision && !m.visionCapable) return false;
    return true;
  });

  // Sort: exact tier match first, then highest versionScore, then lowest priority number, then lex
  return [...eligible].sort((a, b) => {
    const aExact = a.capabilityTier === taskClassId ? 0 : 1;
    const bExact = b.capabilityTier === taskClassId ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;

    // For reasoning/bounded/visual, prefer equal or higher capability tier before falling back lower
    const aMeetsFloor = a.tierRank >= spec.tierRank ? 0 : 1;
    const bMeetsFloor = b.tierRank >= spec.tierRank ? 0 : 1;
    if (aMeetsFloor !== bMeetsFloor) return aMeetsFloor - bMeetsFloor;

    // Closest tier rank to requested (avoid unnecessary cost jump)
    const aDist = Math.abs(a.tierRank - spec.tierRank);
    const bDist = Math.abs(b.tierRank - spec.tierRank);
    if (aDist !== bDist) return aDist - bDist;

    if (b.versionScore !== a.versionScore) return b.versionScore - a.versionScore;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return lexCompare(a.slug, b.slug);
  });
}

function clampEffortToModel(desiredEffort, modelEntry) {
  const desired = String(desiredEffort || 'medium').trim().toLowerCase();
  if (!modelEntry || !Array.isArray(modelEntry.supportedEfforts) || modelEntry.supportedEfforts.length === 0) {
    return desired;
  }
  if (modelEntry.supportedEfforts.includes(desired)) return desired;
  const desiredRank = EFFORT_RANK[desired] ?? 2;
  // Choose closest supported effort without exceeding requested cost unless no lower/equal exists
  const sorted = [...modelEntry.supportedEfforts].sort((a, b) => {
    const ra = EFFORT_RANK[a] ?? 2;
    const rb = EFFORT_RANK[b] ?? 2;
    return Math.abs(ra - desiredRank) - Math.abs(rb - desiredRank) || ra - rb;
  });
  return sorted[0] || modelEntry.defaultEffort || 'medium';
}

/**
 * Inspect effective Codex config against discovered host capabilities and
 * report stale/unavailable models or invalid reasoning efforts WITHOUT mutating
 * user config.
 */
function inspectHostModelHealth(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const host = String(opts.host || 'codex').trim().toLowerCase();
  if (host !== 'codex') {
    return {
      host,
      ok: true,
      catalogAvailable: false,
      staleModels: [],
      invalidEfforts: [],
      warnings: [],
      effectiveConfig: null,
      hostLimits: { maxConcurrentThreads: 4, maxDepth: 1 },
    };
  }

  const effectiveConfig =
    opts.effectiveConfig ||
    resolveEffectiveCodexConfig({
      env: opts.env,
      home: opts.home,
      cwd: opts.cwd,
      trustedWorkspace: opts.trustedWorkspace,
    });
  const capabilities =
    opts.capabilities ||
    discoverHostCapabilities({
      host: 'codex',
      env: opts.env,
      home: opts.home,
      cwd: opts.cwd,
      trustedWorkspace: opts.trustedWorkspace,
      capabilitiesLoader: opts.capabilitiesLoader,
    });

  const staleModels = [];
  const invalidEfforts = [];
  const warnings = [];

  if (effectiveConfig.workspaceConfigExists && !effectiveConfig.workspaceOverrideApplied) {
    warnings.push({
      code: 'CODEX_WORKSPACE_OVERRIDE_UNTRUSTED',
      severity: 'warn',
      location: effectiveConfig.workspaceConfigPath,
      message: 'Workspace .codex/config.toml exists but is ignored because this project is not marked trusted in user config.toml.',
    });
  }

  if (capabilities.available) {
    for (const item of effectiveConfig.configuredModels) {
      const match = findModelInCapabilities(capabilities, item.model);
      if (!match || match.authorized === false) {
        const taskClass = item.keyPath === 'agents.default_subagent_model' ? 'bounded' : 'reasoning';
        const suggestions = rankCandidatesForTask(capabilities.visibleModels, taskClass)
          .slice(0, 3)
          .map((m) => m.slug);
        staleModels.push({
          keyPath: item.keyPath,
          model: item.model,
          source: item.source,
          reason: !match ? 'unknown_model_not_in_host_catalog' : 'model_not_authorized',
          suggestedAlternatives: suggestions,
        });
        warnings.push({
          code: 'CODEX_STALE_MODEL_CONFIG',
          severity: 'warn',
          location: item.keyPath,
          message: `Configured Codex ${item.keyPath}="${item.model}" is not in the active host model catalog (${capabilities.visibleModels.length} listed).${suggestions.length > 0 ? ` Available options: ${suggestions.join(', ')}.` : ''}`,
        });
      } else if (
        item.effort &&
        match.supportedEfforts.length > 0 &&
        !match.supportedEfforts.includes(item.effort.toLowerCase())
      ) {
        invalidEfforts.push({
          keyPath: item.keyPath,
          model: item.model,
          effort: item.effort,
          supportedEfforts: [...match.supportedEfforts],
        });
        warnings.push({
          code: 'CODEX_INVALID_REASONING_EFFORT',
          severity: 'warn',
          location: item.keyPath,
          message: `Configured effort "${item.effort}" for ${item.model} is not in supported efforts (${match.supportedEfforts.join(', ')}).`,
        });
      }
    }
  }

  if (!capabilities.available) {
    if (effectiveConfig.configuredModels.length > 0) {
      warnings.push({
        code: 'CODEX_CATALOG_UNAVAILABLE',
        severity: 'warn',
        location: capabilities.cachePath || effectiveConfig.userConfigPath,
        message: `Codex host model catalog is unavailable (${capabilities.source || 'missing_models_cache'}); ${effectiveConfig.configuredModels.length} configured model setting(s) could not be verified.`,
      });
    }
    return {
      host: 'codex',
      ok: null,
      status: 'unknown',
      catalogAvailable: false,
      catalogSource: capabilities.source,
      visibleModelCount: 0,
      staleModels: [],
      invalidEfforts: [],
      warnings,
      effectiveConfig,
      hostLimits: effectiveConfig.hostLimits,
    };
  }

  const healthy = staleModels.length === 0 && invalidEfforts.length === 0;
  return {
    host: 'codex',
    ok: healthy,
    status: healthy ? 'ok' : 'unhealthy',
    catalogAvailable: true,
    catalogSource: capabilities.source,
    visibleModelCount: capabilities.visibleModels.length,
    staleModels,
    invalidEfforts,
    warnings,
    effectiveConfig,
    hostLimits: effectiveConfig.hostLimits,
  };
}

function inferTaskClassForRole({ personaId = '', role = '', kind = 'worker', hasWebUi = false, highComplexity = false } = {}) {
  const p = String(personaId || '').trim().toLowerCase();
  const r = String(role || '').trim().toLowerCase();
  const k = String(kind || 'worker').trim().toLowerCase();

  if (p === 'hipster' && hasWebUi) return 'visual';
  if (
    k === 'verifier' ||
    r === 'decompose' ||
    r === 'audit' ||
    r === 'redteam' ||
    r === 'security' ||
    r === 'appsec' ||
    r === 'crypto' ||
    r === 'adjudicate' ||
    p === 'propellerhead' ||
    p === 'edgelord' ||
    p === 'tinfoil' ||
    p === 'cipherpunk' ||
    p === 'headhoncho' ||
    highComplexity
  ) {
    return 'reasoning';
  }
  if (r === 'inventory' || r === 'count' || r === 'mechanical' || r === 'lint' || r === 'format') {
    return 'mechanical';
  }
  return 'bounded';
}

/**
 * Separate persona, write permission, model, and effort, returning structured
 * requested choices, alternatives, reasons, and Codex `fork_turns="none"`
 * dispatch guidance.
 */
function selectRoleExecutionPolicy(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const host = String(opts.host || 'codex').trim().toLowerCase();
  const personaId = String(opts.personaId || 'worker').trim().toLowerCase();
  const role = String(opts.role || 'implement').trim().toLowerCase();
  const kind = String(opts.kind || 'worker').trim().toLowerCase();
  const writes = Boolean(opts.writes);
  const sandboxMode = writes ? 'workspace-write' : 'read-only';
  const taskClass =
    (typeof opts.taskClass === 'string' && TASK_CLASSES[opts.taskClass.trim().toLowerCase()]
      ? opts.taskClass.trim().toLowerCase()
      : null) ||
    inferTaskClassForRole({
      personaId,
      role,
      kind,
      hasWebUi: Boolean(opts.hasWebUi),
      highComplexity: Boolean(opts.highComplexity),
    });
  const taskSpec = TASK_CLASSES[taskClass] || TASK_CLASSES.bounded;

  const capabilities = opts.capabilities || null;
  const effectiveConfig = opts.effectiveConfig || null;
  const visibleModels =
    capabilities && Array.isArray(capabilities.visibleModels) ? capabilities.visibleModels : [];

  // Verifier floor: must be >= worker capability tier & effort
  const workerPolicy = opts.workerPolicy || null;
  const minTierRank =
    kind === 'verifier' && workerPolicy && Number.isInteger(workerPolicy.tierRank)
      ? Math.max(taskSpec.tierRank, workerPolicy.tierRank)
      : taskSpec.tierRank;
  const desiredEffortRaw =
    (typeof opts.effort === 'string' && opts.effort.trim().toLowerCase()) ||
    (opts.difficultException && taskSpec.exceptionEffort) ||
    taskSpec.defaultEffort;
  const workerEffortRank =
    kind === 'verifier' && workerPolicy && workerPolicy.requested && workerPolicy.requested.effort
      ? (EFFORT_RANK[String(workerPolicy.requested.effort).toLowerCase()] ?? 2)
      : 0;
  let desiredEffort = desiredEffortRaw;
  if (kind === 'verifier' && (EFFORT_RANK[desiredEffort] ?? 2) < workerEffortRank) {
    desiredEffort = workerPolicy.requested.effort;
  }

  const ranked = rankCandidatesForTask(visibleModels, taskClass).filter((m) => m.tierRank >= minTierRank);
  const userExplicitModel =
    (typeof opts.requestedModel === 'string' && opts.requestedModel.trim()) ||
    (effectiveConfig && effectiveConfig.model && !isStaleModel(effectiveConfig.model, capabilities)
      ? null // prefer task-appropriate tier unless caller pinned a model
      : null);

  let chosenEntry = null;
  if (userExplicitModel) {
    chosenEntry = findModelInCapabilities(capabilities, userExplicitModel) || {
      slug: userExplicitModel,
      provider: inferProviderFromModelSlug(userExplicitModel),
      supportedEfforts: [],
      defaultEffort: desiredEffort,
      visionCapable: taskSpec.requiresVision,
      capabilityTier: taskClass,
      tierRank: minTierRank,
      costRank: minTierRank,
    };
  } else if (ranked.length > 0) {
    // Prefer cross-provider for verifier when available and authorized
    if (kind === 'verifier' && workerPolicy && workerPolicy.requested && workerPolicy.requested.provider) {
      const workerProvider = workerPolicy.requested.provider;
      const crossProv = ranked.find(
        (m) => m.provider && m.provider !== 'unknown' && m.provider !== workerProvider
      );
      chosenEntry = crossProv || ranked[0];
    } else {
      chosenEntry = ranked[0];
    }
  } else if (effectiveConfig && effectiveConfig.model && (!capabilities || !capabilities.available)) {
    // Respect valid user model when catalog isn't present on disk
    chosenEntry = {
      slug: effectiveConfig.model,
      provider: inferProviderFromModelSlug(effectiveConfig.model),
      supportedEfforts: [],
      defaultEffort: effectiveConfig.reasoningEffort || desiredEffort,
      visionCapable: taskSpec.requiresVision,
      capabilityTier: taskClass,
      tierRank: minTierRank,
      costRank: minTierRank,
    };
  }

  const requestedModel = chosenEntry ? chosenEntry.slug : null;
  const requestedEffort = chosenEntry ? clampEffortToModel(desiredEffort, chosenEntry) : desiredEffort;
  const requestedProvider = chosenEntry
    ? chosenEntry.provider
    : host === 'codex'
      ? 'openai'
      : host === 'claude'
        ? 'anthropic'
        : host === 'antigravity' || host === 'gemini'
          ? 'google'
          : host === 'grok'
            ? 'xai'
            : 'unknown';

  const alternatives = ranked
    .filter((m) => m.slug !== requestedModel)
    .slice(0, 3)
    .map((m) => ({
      model: m.slug,
      effort: clampEffortToModel(requestedEffort, m),
      provider: m.provider,
      capabilityTier: m.capabilityTier,
      tierRank: m.tierRank,
      costRank: m.costRank,
      visionCapable: m.visionCapable,
      reason: `Authorized ${m.capabilityTier} alternative from host catalog`,
    }));

  // Verifier independence check
  let providerIndependence = null;
  let sameProviderLimitation = null;
  if (kind === 'verifier') {
    const workerProvider =
      (workerPolicy && workerPolicy.requested && workerPolicy.requested.provider) || requestedProvider;
    if (workerProvider && requestedProvider && workerProvider !== 'unknown' && requestedProvider !== 'unknown' && workerProvider !== requestedProvider) {
      providerIndependence = 'cross_provider';
    } else {
      providerIndependence = 'same_provider';
      sameProviderLimitation = `Verifier (${requestedModel || host}) shares provider "${requestedProvider}" with worker; no authorized independent provider was available on this host.`;
    }
  }

  const hostLimits =
    (effectiveConfig && effectiveConfig.hostLimits) ||
    (capabilities && capabilities.hostLimits) || {
      maxConcurrentThreads: DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
      maxDepth: DEFAULT_CODEX_MAX_DEPTH,
    };

  const reasonParts = [
    `${taskSpec.description} (${taskClass})`,
    `writes=${writes ? 'true' : 'false'} (${sandboxMode})`,
  ];
  if (kind === 'verifier') {
    reasonParts.push('independent verifier with >= worker capability');
  }
  if (!writes && taskClass === 'reasoning') {
    reasonParts.push('read-only deep reasoning (not downgraded to low-effort explorer)');
  }

  return {
    host,
    personaId,
    role,
    kind,
    writes,
    sandboxMode,
    taskClass,
    tierRank: chosenEntry ? chosenEntry.tierRank : minTierRank,
    costRank: chosenEntry ? chosenEntry.costRank : minTierRank,
    requiresVision: taskSpec.requiresVision,
    requested: {
      model: requestedModel,
      effort: requestedEffort,
      provider: requestedProvider,
    },
    alternatives,
    reason: reasonParts.join('; '),
    ...(host === 'codex'
      ? {
          codexDispatch: {
            fork_turns: 'none',
            explicitModel: Boolean(requestedModel),
            includePersonaBrief: true,
            includeScope: true,
            includeAcceptanceCriteria: true,
            coordinatorOwnsDispatch: true,
            maxConcurrentThreads: hostLimits.maxConcurrentThreads,
            maxDepth: hostLimits.maxDepth,
          },
        }
      : {}),
    hostLimits,
    ...(kind === 'verifier'
      ? {
          verifierRules: {
            mustNotReviewOwnWork: true,
            minCapabilityTierRank: minTierRank,
            providerIndependence,
            sameProviderLimitation,
          },
        }
      : {}),
  };
}

function isStaleModel(modelSlug, capabilities) {
  if (!modelSlug || !capabilities || !capabilities.available) return false;
  const found = findModelInCapabilities(capabilities, modelSlug);
  return !found || found.authorized === false;
}

function classifyLaunchError(errorOrResult) {
  if (!errorOrResult) return { failed: false, kind: null, reason: null, unknownModel: false };
  const parts = [];
  if (errorOrResult instanceof Error) {
    parts.push(errorOrResult.message || '');
  } else if (typeof errorOrResult === 'object') {
    if (errorOrResult.error instanceof Error) parts.push(errorOrResult.error.message || '');
    else if (typeof errorOrResult.error === 'string') parts.push(errorOrResult.error);
    if (typeof errorOrResult.stderr === 'string') parts.push(errorOrResult.stderr);
    if (typeof errorOrResult.stdout === 'string') parts.push(errorOrResult.stdout);
    if (typeof errorOrResult.message === 'string') parts.push(errorOrResult.message);
    if (typeof errorOrResult.reason === 'string') parts.push(errorOrResult.reason);
  } else if (typeof errorOrResult === 'string') {
    parts.push(errorOrResult);
  }
  const combined = parts.join('\n');
  const lower = combined.toLowerCase();

  const exitCode =
    typeof errorOrResult === 'object' && errorOrResult !== null && typeof errorOrResult.exitCode === 'number'
      ? errorOrResult.exitCode
      : null;
  const okFlag =
    typeof errorOrResult === 'object' && errorOrResult !== null && typeof errorOrResult.ok === 'boolean'
      ? errorOrResult.ok
      : null;

  for (const pat of UNKNOWN_MODEL_ERROR_PATTERNS) {
    if (lower.includes(pat)) {
      return {
        failed: true,
        unknownModel: true,
        unsupportedEffort: false,
        kind: 'unknown_model',
        matched: pat,
        reason: combined.trim().slice(0, 240) || `Unknown model (${pat})`,
      };
    }
  }
  for (const pat of UNSUPPORTED_EFFORT_ERROR_PATTERNS) {
    if (lower.includes(pat)) {
      return {
        failed: true,
        unknownModel: false,
        unsupportedEffort: true,
        kind: 'unsupported_effort',
        matched: pat,
        reason: combined.trim().slice(0, 240) || `Unsupported effort (${pat})`,
      };
    }
  }

  if (okFlag === true || (exitCode === 0 && okFlag !== false)) {
    return { failed: false, unknownModel: false, unsupportedEffort: false, kind: null, reason: null };
  }
  if (okFlag === false || (exitCode !== null && exitCode !== 0) || errorOrResult instanceof Error) {
    return {
      failed: true,
      unknownModel: false,
      unsupportedEffort: false,
      kind: 'launch_error',
      reason: combined.trim().slice(0, 240) || `Launch check failed (exitCode=${String(exitCode)})`,
    };
  }
  return { failed: false, unknownModel: false, unsupportedEffort: false, kind: null, reason: null };
}

/**
 * Guardrail preventing silent cost escalation, permission widening, or
 * capability downgrade when picking a single fallback alternative.
 */
function isSafeFallbackAlternative(requestedPolicy, candidateModel, options = {}) {
  if (!requestedPolicy || !candidateModel) return false;
  if (candidateModel.authorized === false || candidateModel.visibility === 'hide') return false;

  const allowCostEscalation = Boolean(options.allowCostEscalation);
  const reqCostRank = Number.isInteger(requestedPolicy.costRank) ? requestedPolicy.costRank : 2;
  const candCostRank = Number.isInteger(candidateModel.costRank) ? candidateModel.costRank : 2;
  if (!allowCostEscalation && candCostRank > reqCostRank) {
    return false;
  }

  const reqTierRank = Number.isInteger(requestedPolicy.tierRank) ? requestedPolicy.tierRank : 1;
  const candTierRank = Number.isInteger(candidateModel.tierRank) ? candidateModel.tierRank : 1;
  if (candTierRank < reqTierRank) {
    return false;
  }

  if (requestedPolicy.requiresVision && !candidateModel.visionCapable) {
    return false;
  }

  // Never widen write permissions on fallback
  if (
    candidateModel.writes !== undefined &&
    requestedPolicy.writes === false &&
    candidateModel.writes === true
  ) {
    return false;
  }

  return true;
}

/**
 * Bounded pre-wave launch check with single capability refresh & authorized
 * fallback retry.
 *
 * Behavior:
 * 1. Resolves effective config & capabilities (and flags stale defaults).
 * 2. Runs one bounded launch probe (`launchProbe({ model, effort, writes, sandboxMode, fork_turns, attempt })`).
 * 3. If the probe fails with an unknown/unavailable model error:
 *    - Calls `refreshCapabilities()` once.
 *    - Picks ONE authorized, suitable alternative passing `isSafeFallbackAlternative`
 *      (no silent cost escalation, permission widening, or capability downgrade).
 *    - Retries `launchProbe` at most ONCE.
 * 4. If no safe alternative works (or retry fails), returns
 *    `{ ok: false, waveState: 'blocked_launch', preserveCheckpoint: true, ... }`
 *    and invokes `onPreserveCheckpoint` if supplied.
 */
async function runBoundedLaunchCheck(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const host = String(opts.host || 'codex').trim().toLowerCase();
  const launchProbe = opts.launchProbe;
  if (typeof launchProbe !== 'function') {
    throw new TypeError('runBoundedLaunchCheck requires a launchProbe(req) function');
  }

  const effectiveConfig =
    opts.effectiveConfig ||
    (host === 'codex'
      ? resolveEffectiveCodexConfig({
          env: opts.env,
          home: opts.home,
          cwd: opts.cwd,
          trustedWorkspace: opts.trustedWorkspace,
        })
      : null);

  let capabilities =
    opts.capabilities ||
    discoverHostCapabilities({
      host,
      env: opts.env,
      home: opts.home,
      cwd: opts.cwd,
      trustedWorkspace: opts.trustedWorkspace,
      capabilitiesLoader: opts.capabilitiesLoader,
    });

  const policy =
    opts.policy ||
    selectRoleExecutionPolicy({
      host,
      personaId: opts.personaId || 'propellerhead',
      role: opts.role || 'audit',
      kind: opts.kind || 'worker',
      writes: Boolean(opts.writes),
      taskClass: opts.taskClass,
      requestedModel:
        opts.requestedModel ||
        (effectiveConfig && effectiveConfig.defaultSubagentModel) ||
        (effectiveConfig && effectiveConfig.model) ||
        null,
      effort: opts.effort || (effectiveConfig && effectiveConfig.reasoningEffort) || null,
      capabilities,
      effectiveConfig,
      hasWebUi: Boolean(opts.hasWebUi),
    });

  const requestedModel = policy.requested.model;
  const requestedEffort = policy.requested.effort;
  const writes = Boolean(policy.writes);
  const sandboxMode = policy.sandboxMode;
  const forkTurns = host === 'codex' ? 'none' : null;
  const attempts = [];

  const runProbeAttempt = async (model, effort, attemptIndex, fallbackReason = null) => {
    const req = {
      host,
      model,
      effort,
      writes,
      sandboxMode,
      ...(host === 'codex' ? { fork_turns: 'none' } : {}),
      attempt: attemptIndex,
      fallbackReason,
    };
    try {
      const res = await launchProbe(req);
      const cls = classifyLaunchError(res);
      const confirmedModelRaw = res && (res.actualModel ?? res.confirmedModel ?? res.model);
      const confirmedEffortRaw = res && (res.actualEffort ?? res.confirmedEffort ?? res.effort);
      const confirmedModel =
        typeof confirmedModelRaw === 'string' && confirmedModelRaw.trim()
          ? confirmedModelRaw.trim()
          : null;
      const confirmedEffort =
        typeof confirmedEffortRaw === 'string' && confirmedEffortRaw.trim()
          ? confirmedEffortRaw.trim().toLowerCase()
          : null;
      attempts.push({
        attempt: attemptIndex,
        requestedModel,
        requestedEffort,
        selectedModel: model,
        selectedEffort: effort,
        dispatchedModel: model,
        dispatchedEffort: effort,
        actualModel: confirmedModel,
        actualEffort: confirmedEffort,
        modelConfirmed: Boolean(confirmedModel),
        effortConfirmed: Boolean(confirmedEffort),
        model,
        effort,
        writes,
        sandboxMode,
        fork_turns: forkTurns,
        ok: !cls.failed,
        hostRunId: (res && (res.hostRunId || res.runId || res.threadId)) || null,
        errorKind: cls.kind,
        errorReason: cls.reason,
        fallbackReason,
      });
      return { res, cls };
    } catch (err) {
      const cls = classifyLaunchError(err);
      attempts.push({
        attempt: attemptIndex,
        requestedModel,
        requestedEffort,
        selectedModel: model,
        selectedEffort: effort,
        dispatchedModel: model,
        dispatchedEffort: effort,
        actualModel: null,
        actualEffort: null,
        modelConfirmed: false,
        effortConfirmed: false,
        model,
        effort,
        writes,
        sandboxMode,
        fork_turns: forkTurns,
        ok: false,
        hostRunId: null,
        errorKind: cls.kind || 'launch_error',
        errorReason: cls.reason || (err && err.message) || String(err),
        fallbackReason,
      });
      return { res: null, cls };
    }
  };

  // Attempt 1: requested model & effort
  const first = await runProbeAttempt(requestedModel, requestedEffort, 1, null);
  if (!first.cls.failed) {
    const a1 = attempts[0];
    return {
      ok: true,
      waveState: 'ready',
      preserveCheckpoint: false,
      host,
      requestedModel,
      requestedEffort,
      selectedModel: requestedModel,
      selectedEffort: requestedEffort,
      dispatchedModel: requestedModel,
      dispatchedEffort: requestedEffort,
      actualModel: a1.actualModel,
      actualEffort: a1.actualEffort,
      modelConfirmed: a1.modelConfirmed,
      effortConfirmed: a1.effortConfirmed,
      writes,
      sandboxMode,
      fork_turns: forkTurns,
      hostRunId: a1.hostRunId,
      fallbackAttempted: false,
      fallbackReason: null,
      capabilitiesRefreshed: false,
      hostLimits: policy.hostLimits,
      attempts,
    };
  }

  // Only refresh & retry ONCE on unknown_model (or unsupported_effort)
  let capabilitiesRefreshed = false;
  let fallbackCandidate = null;
  let fallbackRejectedReasons = [];

  if (first.cls.unknownModel) {
    if (typeof opts.refreshCapabilities === 'function') {
      const refreshedRaw = await opts.refreshCapabilities({ host, env: opts.env, home: opts.home, cwd: opts.cwd });
      const rawModels = Array.isArray(refreshedRaw && refreshedRaw.models)
        ? refreshedRaw.models
        : Array.isArray(refreshedRaw)
          ? refreshedRaw
          : [];
      const normalized = rawModels
        .map((m) => normalizeModelCatalogEntry(m, host === 'codex' ? 'openai' : 'unknown'))
        .filter(Boolean);
      capabilities = {
        ...capabilities,
        available: normalized.length > 0,
        source: (refreshedRaw && refreshedRaw.source) || 'refreshed_capabilities',
        models: normalized,
        visibleModels: normalized.filter((m) => m.visibility !== 'hide' && m.authorized),
        allModelSlugs: normalized.map((m) => m.slug),
      };
      capabilitiesRefreshed = true;
    } else {
      capabilities = discoverHostCapabilities({
        host,
        env: opts.env,
        home: opts.home,
        cwd: opts.cwd,
        trustedWorkspace: opts.trustedWorkspace,
        capabilitiesLoader: opts.capabilitiesLoader,
        refresh: true,
      });
      capabilitiesRefreshed = true;
    }

    const candidates = rankCandidatesForTask(capabilities.visibleModels, policy.taskClass).filter(
      (m) => m.slug !== requestedModel
    );
    for (const cand of candidates) {
      if (isSafeFallbackAlternative(policy, cand, { allowCostEscalation: opts.allowCostEscalation })) {
        fallbackCandidate = cand;
        break;
      }
      fallbackRejectedReasons.push(
        `${cand.slug}: rejected (tier=${cand.capabilityTier}/rank=${cand.tierRank}, costRank=${cand.costRank}, vision=${cand.visionCapable})`
      );
    }

    if (fallbackCandidate) {
      const fallbackEffort = clampEffortToModel(requestedEffort, fallbackCandidate);
      const fallbackReason = `unknown_model_fallback:${requestedModel || 'default'}->${fallbackCandidate.slug}`;
      const second = await runProbeAttempt(fallbackCandidate.slug, fallbackEffort, 2, fallbackReason);
      if (!second.cls.failed) {
        const a2 = attempts[1];
        return {
          ok: true,
          waveState: 'ready',
          preserveCheckpoint: false,
          host,
          requestedModel,
          requestedEffort,
          selectedModel: fallbackCandidate.slug,
          selectedEffort: fallbackEffort,
          dispatchedModel: fallbackCandidate.slug,
          dispatchedEffort: fallbackEffort,
          actualModel: a2.actualModel,
          actualEffort: a2.actualEffort,
          modelConfirmed: a2.modelConfirmed,
          effortConfirmed: a2.effortConfirmed,
          writes,
          sandboxMode,
          fork_turns: forkTurns,
          hostRunId: a2.hostRunId,
          fallbackAttempted: true,
          fallbackReason,
          capabilitiesRefreshed,
          hostLimits: policy.hostLimits,
          attempts,
        };
      }
    }
  }

  // No safe alternative worked -> mark wave blocked and preserve checkpoint!
  const lastAttempt = attempts[attempts.length - 1] || {};
  const blockedReason = fallbackCandidate
    ? `Fallback model ${fallbackCandidate.slug} also failed launch check: ${lastAttempt.errorReason || 'unknown error'}`
    : first.cls.unknownModel
      ? `Unknown model "${requestedModel || 'default'}" and no authorized safe alternative matched without silently changing cost, permission, or required capability`
      : lastAttempt.errorReason || 'Bounded pre-wave launch check failed';

  let checkpointPreserved = false;
  if (typeof opts.onPreserveCheckpoint === 'function') {
    await opts.onPreserveCheckpoint({
      status: 'blocked_launch',
      pauseReason: 'launch_check_failed',
      blockedReason,
      requestedModel,
      requestedEffort,
      attempts,
    });
    checkpointPreserved = true;
  }

  return {
    ok: false,
    waveState: 'blocked_launch',
    preserveCheckpoint: true,
    checkpointPreserved,
    host,
    requestedModel,
    requestedEffort,
    selectedModel: fallbackCandidate ? fallbackCandidate.slug : requestedModel,
    selectedEffort: fallbackCandidate ? clampEffortToModel(requestedEffort, fallbackCandidate) : requestedEffort,
    dispatchedModel: lastAttempt.dispatchedModel || null,
    dispatchedEffort: lastAttempt.dispatchedEffort || null,
    actualModel: null,
    actualEffort: null,
    modelConfirmed: false,
    effortConfirmed: false,
    writes,
    sandboxMode,
    fork_turns: forkTurns,
    hostRunId: null,
    fallbackAttempted: Boolean(fallbackCandidate),
    fallbackReason: fallbackCandidate ? `unknown_model_fallback_failed:${fallbackCandidate.slug}` : 'no_safe_authorized_alternative',
    fallbackRejectedReasons,
    capabilitiesRefreshed,
    blockedReason,
    hostLimits: policy.hostLimits,
    attempts,
  };
}

function chunkIntoHostBatches(handles, maxConcurrent) {
  const cap = Math.max(1, Number.isInteger(maxConcurrent) ? maxConcurrent : DEFAULT_CODEX_MAX_CONCURRENT_THREADS);
  const batches = [];
  for (let i = 0; i < handles.length; i += cap) {
    batches.push(handles.slice(i, i + cap));
  }
  return batches;
}

/**
 * Attach separated `executionPolicy` (persona, write permission, model, effort,
 * alternatives, reasons, Codex `fork_turns="none"`, verifier independence) onto
 * every worker/verifier member of a plan, plus a host-limit-bounded
 * `dispatchSchedule` (`maxConcurrentThreads`, `maxDepth`, `coordinatorOwnsDispatch`,
 * `workerBatches`, `verifierBatches`).
 */
function enrichPlanWithExecutionPolicy(plan, options = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.members)) return plan;
  const host = String(plan.host || options.host || 'codex').trim().toLowerCase();
  const capabilities = options.capabilities || null;
  const effectiveConfig = options.effectiveConfig || null;
  const hasWebUi = Boolean(options.hasWebUi);

  const workerPoliciesByHandle = new Map();
  const workers = plan.members.filter((m) => m && m.kind === 'worker');
  const verifiers = plan.members.filter((m) => m && m.kind === 'verifier');

  for (const w of workers) {
    const policy = selectRoleExecutionPolicy({
      host,
      personaId: w.basisPersona || w.personaId,
      role: w.role,
      kind: 'worker',
      writes: Boolean(w.writes),
      hasWebUi,
      capabilities,
      effectiveConfig,
    });
    w.executionPolicy = policy;
    workerPoliciesByHandle.set(w.handle, policy);
  }

  for (const v of verifiers) {
    const checkedHandles = Array.isArray(v.checks) ? v.checks : [];
    let strongestWorkerPolicy = null;
    for (const h of checkedHandles) {
      const wp = workerPoliciesByHandle.get(h);
      if (!wp) continue;
      if (
        !strongestWorkerPolicy ||
        (wp.tierRank || 0) > (strongestWorkerPolicy.tierRank || 0) ||
        ((EFFORT_RANK[wp.requested && wp.requested.effort] || 0) >
          (EFFORT_RANK[strongestWorkerPolicy.requested && strongestWorkerPolicy.requested.effort] || 0))
      ) {
        strongestWorkerPolicy = wp;
      }
    }
    const policy = selectRoleExecutionPolicy({
      host,
      personaId: v.basisPersona || v.personaId,
      role: v.role,
      kind: 'verifier',
      writes: false,
      hasWebUi,
      capabilities,
      effectiveConfig,
      workerPolicy: strongestWorkerPolicy,
    });
    v.executionPolicy = policy;
  }

  const hostLimits =
    (effectiveConfig && effectiveConfig.hostLimits) ||
    (capabilities && capabilities.hostLimits) || {
      maxConcurrentThreads: DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
      maxDepth: DEFAULT_CODEX_MAX_DEPTH,
    };

  plan.dispatchSchedule = {
    host,
    coordinatorOwnsDispatch: true,
    coordinatorOwnsVerification: true,
    maxConcurrentThreads: hostLimits.maxConcurrentThreads,
    maxDepth: hostLimits.maxDepth,
    ...(host === 'codex' ? { fork_turns: 'none' } : {}),
    workerBatches: chunkIntoHostBatches(
      workers.map((w) => w.handle),
      hostLimits.maxConcurrentThreads
    ),
    verifierBatches: chunkIntoHostBatches(
      verifiers.map((v) => v.handle),
      hostLimits.maxConcurrentThreads
    ),
  };

  return plan;
}

module.exports = {
  MAX_HOST_CONFIG_BYTES,
  MAX_MODELS_CACHE_BYTES,
  DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
  DEFAULT_CODEX_MAX_DEPTH,
  TASK_CLASSES,
  EFFORT_RANK,
  UNKNOWN_MODEL_ERROR_PATTERNS,
  parseCodexToml,
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
  inspectHostModelHealth,
  inferTaskClassForRole,
  selectRoleExecutionPolicy,
  classifyLaunchError,
  isSafeFallbackAlternative,
  runBoundedLaunchCheck,
  enrichPlanWithExecutionPolicy,
};
