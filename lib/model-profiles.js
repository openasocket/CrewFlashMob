'use strict';
/**
 * Zero-dependency Per-Model Performance Telemetry Store & Harness Profile Tuning
 * Engine for CrewFlashMob.
 *
 * Tracks per-model, per-version, per-task-type, and per-harness-topology metrics
 * (success rate, first-pass rate, retries, rejections, rubric score, VVUs,
 * wall-clock latency, tokens, and USD cost) in local SQLite
 * (`$CREW_CONFIG_DIR/telemetry/crew-hq.sqlite`, table `model_runs`, `0o600` mode)
 * with atomic JSON fallback (`model-runs.json`).
 *
 * Enables per-model/version harness customization (`$CREW_CONFIG_DIR/model-profiles.json`)
 * and evidence-backed tuning recommendations comparing `single-freehand` (lean),
 * `flashmob-lean`, and `flashmob-guided` across frontier, standard, and local models.
 *
 * Security & budget invariants:
 * - Zero external dependencies; zero LLM tokens; zero network I/O.
 * - Fail-closed symlink rejection via `lib/fs-safe.js`.
 * - O(N) linear string scanning (ReDoS-safe).
 * - Default `--json` outputs strictly capped at <= 8192 UTF-8 bytes.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  resolveCrewConfigDir,
  writeAtomicNoFollow,
} = require('./fs-safe');

const MODEL_PROFILES_SCHEMA = 'crew-flashmob.model-profiles.v1';
const MODEL_RUNS_SCHEMA = 'crew-flashmob.model-runs.v1';
const MAX_MODEL_OUTPUT_BYTES = 8192;
const MAX_PROFILES_BYTES = 256 * 1024;
const MAX_RUNS_JSON_BYTES = 16 * 1024 * 1024;
const MAX_CUSTOM_GUIDANCE_CHARS = 240;

const VALID_PROMPT_WEIGHTS = Object.freeze(['auto', 'lean', 'guided']);
const VALID_PROMPT_WEIGHT_SET = new Set(VALID_PROMPT_WEIGHTS);
const VALID_TOPOLOGIES = Object.freeze([
  'single-freehand',
  'solo-guided',
  'flashmob-lean',
  'flashmob-guided',
  'flashmob-audit',
]);
const VALID_TOPOLOGY_SET = new Set(VALID_TOPOLOGIES);
const VALID_BOARD_CEREMONIES = Object.freeze(['full', 'minimal', 'off']);
const VALID_BOARD_CEREMONY_SET = new Set(VALID_BOARD_CEREMONIES);
const VALID_MCP_MODES = Object.freeze(['off', 'minimal', 'default']);
const VALID_MCP_MODE_SET = new Set(VALID_MCP_MODES);
const VALID_EFFORTS = Object.freeze(['low', 'medium', 'high', 'max']);
const VALID_EFFORT_SET = new Set(VALID_EFFORTS);
const VALID_TASK_TYPES = Object.freeze([
  'single-slice-bugfix',
  'single-slice-feature',
  'multi-slice-feature',
  'security-audit',
  'refactor',
  'ux-polish',
  'research',
  'custom',
]);
const VALID_TASK_TYPE_SET = new Set(VALID_TASK_TYPES);

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;

let cachedNodeSqlite = undefined;
function getNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = require('node:sqlite');
    cachedNodeSqlite = mod && typeof mod.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

const BUILTIN_TIER_PROFILES = Object.freeze({
  frontier: Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    verifierRatio: 4,
    preferredVerifierProvider: 'cross-family',
    maxSlicesPerWave: 6,
    effort: null,
    customGuidance: '',
  }),
  standard: Object.freeze({
    promptWeight: 'guided',
    preferSingleBelowSlices: 2,
    boardCeremony: 'full',
    mcpTools: 'default',
    verifierRatio: 4,
    preferredVerifierProvider: 'cross-family',
    maxSlicesPerWave: 4,
    effort: null,
    customGuidance: '',
  }),
  local: Object.freeze({
    promptWeight: 'guided',
    preferSingleBelowSlices: 1,
    boardCeremony: 'full',
    mcpTools: 'off',
    verifierRatio: 2,
    preferredVerifierProvider: 'cross-family',
    maxSlicesPerWave: 2,
    effort: null,
    customGuidance: '',
  }),
});

const BUILTIN_FAMILY_PROFILES = Object.freeze({
  'claude-fable': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-opus': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-sonnet': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 2,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'gpt-5': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'gpt-6': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'off',
    preferredVerifierProvider: 'anthropic',
  }),
  'gemini-4': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'gemini-3': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'grok-4': Object.freeze({
    promptWeight: 'lean',
    preferSingleBelowSlices: 2,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
});

function sanitizeShort(raw, maxLen = 180) {
  const s = String(raw ?? '').trim();
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c <= 0x1f || c === 0x7f ? ' ' : s[i];
    if (out.length >= maxLen + 8) break;
  }
  const collapsed = out.split(/\s+/).filter(Boolean).join(' ');
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 3))}...`;
}

function splitTokensLower(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  const out = [];
  let cur = '';
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i];
    const isAlnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (isAlnum) {
      cur += ch;
    } else if (cur) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out;
}

function extractVersionFromModelId(lowerId) {
  const tokens = splitTokensLower(lowerId);
  const parts = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (/^\d{1,2}$/.test(t)) {
      parts.push(t);
      if (i + 1 < tokens.length && /^\d{1,2}$/.test(tokens[i + 1])) {
        parts.push(tokens[i + 1]);
      }
      break;
    }
  }
  return parts.length > 0 ? parts.join('.') : 'default';
}

/**
 * Deterministically parse any raw model string + optional harness into
 * `{ modelId, modelFamily, modelVersion, provider, tier }`.
 * Mirrors `crew-core::executive::resolve_prompt_weight_profile` tier heuristics.
 */
function parseModelIdentity(rawModel, harness = '') {
  const cleanedHarness = String(harness || '').trim().toLowerCase();
  const raw = String(rawModel || '').trim().toLowerCase();
  const effectiveId = raw && raw !== 'auto' && raw !== 'default' && raw !== 'inherit'
    ? raw.slice(0, 64)
    : (cleanedHarness ? `${cleanedHarness}-default` : 'unknown');

  const tokens = splitTokensLower(effectiveId);
  const has = (t) => tokens.includes(t);

  // Provider detection
  let provider = 'unknown';
  if (has('ollama') || has('mlx') || has('vllm') || has('llama') || has('qwen') || has('mistral') || has('deepseek') || has('local')) {
    provider = 'local';
  } else if (has('claude') || has('anthropic') || has('opus') || has('sonnet') || has('haiku')) {
    provider = 'anthropic';
  } else if (has('gpt') || has('openai') || has('codex') || has('o1') || has('o3') || has('o4') || has('astra')) {
    provider = 'openai';
  } else if (has('gemini') || has('google') || has('antigravity') || has('carbon') || has('neon') || has('gemma')) {
    provider = 'google';
  } else if (has('grok') || has('xai')) {
    provider = 'xai';
  } else if (cleanedHarness === 'claude') {
    provider = 'anthropic';
  } else if (cleanedHarness === 'codex') {
    provider = 'openai';
  } else if (cleanedHarness === 'antigravity' || cleanedHarness === 'gemini') {
    provider = 'google';
  } else if (cleanedHarness === 'grok') {
    provider = 'xai';
  }

  // Family & version detection
  const modelVersion = extractVersionFromModelId(effectiveId);
  let modelFamily = effectiveId;
  if (provider === 'anthropic') {
    if (has('fable')) modelFamily = 'claude-fable';
    else if (has('opus')) modelFamily = 'claude-opus';
    else if (has('sonnet')) modelFamily = 'claude-sonnet';
    else if (has('haiku')) modelFamily = 'claude-haiku';
    else modelFamily = 'claude';
  } else if (provider === 'openai') {
    if (has('gpt') && has('6') || has('astra')) modelFamily = 'gpt-6';
    else if (has('gpt') && has('5')) modelFamily = 'gpt-5';
    else if (has('gpt') && has('4o')) modelFamily = 'gpt-4o';
    else if (has('codex')) modelFamily = 'codex';
    else if (has('o4')) modelFamily = 'o4';
    else if (has('o3')) modelFamily = 'o3';
    else modelFamily = 'openai';
  } else if (provider === 'google') {
    if (has('gemini') && (has('4') || has('neon') || has('carbon'))) modelFamily = 'gemini-4';
    else if (has('gemini') && has('3')) modelFamily = 'gemini-3';
    else if (has('gemini') && has('flash')) modelFamily = 'gemini-2.5-flash';
    else if (has('gemini') && has('pro')) modelFamily = 'gemini-2.5-pro';
    else if (has('antigravity')) modelFamily = 'gemini-4';
    else modelFamily = 'gemini';
  } else if (provider === 'xai') {
    modelFamily = has('4') ? 'grok-4' : 'grok';
  } else if (provider === 'local') {
    modelFamily = 'local';
  }

  // Tier classification (matches crew-core::executive FH-PROMPT-02)
  let tier = 'standard';
  if (provider === 'local') {
    tier = 'local';
  } else if (has('haiku') || has('flash') || has('mini') || has('nano') || has('lite') || has('small')) {
    tier = 'standard';
  } else if (
    has('fable') ||
    has('opus') ||
    (has('sonnet') && (has('4') || has('5'))) ||
    (has('gpt') && (has('5') || has('6'))) ||
    has('astra') ||
    has('o3') ||
    has('o4') ||
    has('codex') ||
    (has('gemini') && (has('3') || has('4') || has('pro') || has('neon') || has('carbon'))) ||
    (has('grok') && has('4')) ||
    cleanedHarness === 'claude' ||
    cleanedHarness === 'codex' ||
    cleanedHarness === 'antigravity'
  ) {
    tier = 'frontier';
  }

  return {
    modelId: effectiveId,
    modelFamily,
    modelVersion,
    provider,
    tier,
  };
}

function resolveStopDir(targetPath, env = process.env) {
  const home = getHomeDir(env);
  if (!home) return path.dirname(path.resolve(targetPath));
  const resolvedHome = path.resolve(home);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedHome || resolvedTarget.startsWith(`${resolvedHome}${path.sep}`)) {
    return resolvedHome;
  }
  return path.dirname(resolvedTarget);
}

function resolveProfilesPath(env = process.env, crewConfigDir = null) {
  const cfgDir = crewConfigDir ? path.resolve(crewConfigDir) : resolveCrewConfigDir(env);
  return {
    configDir: cfgDir,
    profilesPath: path.join(cfgDir, 'model-profiles.json'),
  };
}

function resolveRunsStoragePaths(env = process.env, telemetryDir = null) {
  const dir = telemetryDir
    ? path.resolve(telemetryDir)
    : path.join(resolveCrewConfigDir(env), 'telemetry');
  return {
    telemetryDir: dir,
    sqlitePath: path.join(dir, 'crew-hq.sqlite'),
    jsonPath: path.join(dir, 'model-runs.json'),
  };
}

function ensureSafeDir(dirPath, label, env = process.env) {
  const stopDir = resolveStopDir(dirPath, env);
  assertNoAncestorSymlinks(dirPath, label, stopDir);
  const st = assertNotSymlinkIfExists(dirPath, label);
  if (st && !st.isDirectory()) {
    throw new Error(`${label} must be a directory`);
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(dirPath, label, stopDir);
  return stopDir;
}

function validateProfilePatch(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Model profile override must be a JSON object');
  }
  const out = {};
  if (patch.promptWeight !== undefined) {
    const pw = String(patch.promptWeight).trim().toLowerCase();
    if (!VALID_PROMPT_WEIGHT_SET.has(pw)) {
      throw new Error(`Invalid promptWeight '${patch.promptWeight}' (expected: ${VALID_PROMPT_WEIGHTS.join(', ')})`);
    }
    out.promptWeight = pw;
  }
  if (patch.preferSingleBelowSlices !== undefined) {
    const n = Number(patch.preferSingleBelowSlices);
    if (!Number.isInteger(n) || n < 0 || n > 12) {
      throw new Error(`Invalid preferSingleBelowSlices '${patch.preferSingleBelowSlices}' (expected integer 0..12)`);
    }
    out.preferSingleBelowSlices = n;
  }
  if (patch.boardCeremony !== undefined) {
    const bc = String(patch.boardCeremony).trim().toLowerCase();
    if (!VALID_BOARD_CEREMONY_SET.has(bc)) {
      throw new Error(`Invalid boardCeremony '${patch.boardCeremony}' (expected: ${VALID_BOARD_CEREMONIES.join(', ')})`);
    }
    out.boardCeremony = bc;
  }
  if (patch.mcpTools !== undefined) {
    const m = String(patch.mcpTools).trim().toLowerCase();
    if (!VALID_MCP_MODE_SET.has(m)) {
      throw new Error(`Invalid mcpTools '${patch.mcpTools}' (expected: ${VALID_MCP_MODES.join(', ')})`);
    }
    out.mcpTools = m;
  }
  if (patch.verifierRatio !== undefined) {
    const n = Number(patch.verifierRatio);
    if (!Number.isInteger(n) || n < 1 || n > 8) {
      throw new Error(`Invalid verifierRatio '${patch.verifierRatio}' (expected integer 1..8)`);
    }
    out.verifierRatio = n;
  }
  if (patch.preferredVerifierProvider !== undefined) {
    const p = String(patch.preferredVerifierProvider).trim().toLowerCase();
    if (!['anthropic', 'openai', 'google', 'xai', 'cross-family'].includes(p)) {
      throw new Error(`Invalid preferredVerifierProvider '${patch.preferredVerifierProvider}'`);
    }
    out.preferredVerifierProvider = p;
  }
  if (patch.maxSlicesPerWave !== undefined) {
    const n = Number(patch.maxSlicesPerWave);
    if (!Number.isInteger(n) || n < 1 || n > 16) {
      throw new Error(`Invalid maxSlicesPerWave '${patch.maxSlicesPerWave}' (expected integer 1..16)`);
    }
    out.maxSlicesPerWave = n;
  }
  if (patch.effort !== undefined) {
    if (patch.effort === null || patch.effort === '') {
      out.effort = null;
    } else {
      const e = String(patch.effort).trim().toLowerCase();
      if (!VALID_EFFORT_SET.has(e)) {
        throw new Error(`Invalid effort '${patch.effort}' (expected: ${VALID_EFFORTS.join(', ')})`);
      }
      out.effort = e;
    }
  }
  if (patch.customGuidance !== undefined) {
    out.customGuidance = sanitizeShort(patch.customGuidance, MAX_CUSTOM_GUIDANCE_CHARS);
  }
  return out;
}

function loadUserModelProfiles(options = {}) {
  const env = options.env || process.env;
  const { configDir, profilesPath } = resolveProfilesPath(env, options.crewConfigDir || null);
  const stopDir = resolveStopDir(configDir, env);
  assertNoAncestorSymlinks(profilesPath, 'model-profiles.json', stopDir);
  const st = assertNotSymlinkIfExists(profilesPath, 'model-profiles.json');
  if (!st || !st.isFile()) {
    return { schema: MODEL_PROFILES_SCHEMA, updatedAt: null, profiles: {} };
  }
  const raw = readRegularFileBounded(profilesPath, MAX_PROFILES_BYTES, 'model-profiles.json', stopDir);
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { schema: MODEL_PROFILES_SCHEMA, updatedAt: null, profiles: {} };
  }
  return {
    schema: MODEL_PROFILES_SCHEMA,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    profiles: parsed.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)
      ? parsed.profiles
      : {},
  };
}

function saveUserModelProfile(modelKey, patch, options = {}) {
  const cleanKey = String(modelKey || '').trim().toLowerCase();
  if (!cleanKey || !SAFE_SLUG_RE.test(cleanKey)) {
    throw new Error(`Invalid model profile key '${modelKey}'`);
  }
  const validated = validateProfilePatch(patch);
  const env = options.env || process.env;
  const { configDir, profilesPath } = resolveProfilesPath(env, options.crewConfigDir || null);
  const stopDir = ensureSafeDir(configDir, 'Crew config dir', env);
  const store = loadUserModelProfiles({ env, crewConfigDir: configDir });
  const prev = store.profiles[cleanKey] && typeof store.profiles[cleanKey] === 'object'
    ? store.profiles[cleanKey]
    : {};
  store.profiles[cleanKey] = {
    ...prev,
    ...validated,
    updatedAt: new Date().toISOString(),
  };
  store.updatedAt = new Date().toISOString();
  writeAtomicNoFollow(
    profilesPath,
    `${JSON.stringify(store, null, 2)}\n`,
    'model-profiles.json',
    0o600,
    stopDir
  );
  return {
    ok: true,
    key: cleanKey,
    profile: store.profiles[cleanKey],
    path: '$CREW_CONFIG_DIR/model-profiles.json',
  };
}

function resetUserModelProfile(modelKey, options = {}) {
  const cleanKey = String(modelKey || '').trim().toLowerCase();
  if (!cleanKey || !SAFE_SLUG_RE.test(cleanKey)) {
    throw new Error(`Invalid model profile key '${modelKey}'`);
  }
  const env = options.env || process.env;
  const { configDir, profilesPath } = resolveProfilesPath(env, options.crewConfigDir || null);
  const stopDir = ensureSafeDir(configDir, 'Crew config dir', env);
  const store = loadUserModelProfiles({ env, crewConfigDir: configDir });
  const existed = Object.prototype.hasOwnProperty.call(store.profiles, cleanKey);
  delete store.profiles[cleanKey];
  store.updatedAt = new Date().toISOString();
  writeAtomicNoFollow(
    profilesPath,
    `${JSON.stringify(store, null, 2)}\n`,
    'model-profiles.json',
    0o600,
    stopDir
  );
  return {
    ok: true,
    key: cleanKey,
    removed: existed,
    path: '$CREW_CONFIG_DIR/model-profiles.json',
  };
}

/**
 * Resolve effective harness profile for a given model + harness + optional task slice count.
 */
function resolveEffectiveModelProfile(options = {}) {
  const env = options.env || process.env;
  const identity = parseModelIdentity(options.model || env.CREW_MODEL || '', options.harness || '');
  const userStore = loadUserModelProfiles({ env, crewConfigDir: options.crewConfigDir || null });
  const userProfiles = userStore.profiles || {};

  const tierBase = BUILTIN_TIER_PROFILES[identity.tier] || BUILTIN_TIER_PROFILES.standard;
  const familyBuiltin = BUILTIN_FAMILY_PROFILES[identity.modelFamily] || {};
  const familyUser = userProfiles[identity.modelFamily] || {};
  const exactUser = userProfiles[identity.modelId] || {};

  const merged = {
    ...tierBase,
    ...familyBuiltin,
    ...familyUser,
    ...exactUser,
  };

  // Optional env / explicit override for promptWeight (`CREW_PROMPT_WEIGHT=auto|lean|guided`)
  const explicitPw = options.promptWeight || env.CREW_PROMPT_WEIGHT;
  if (explicitPw) {
    const norm = String(explicitPw).trim().toLowerCase();
    if (norm === 'lean' || norm === 'frontier_lean' || norm === 'frontier-lean') {
      merged.promptWeight = 'lean';
    } else if (norm === 'guided' || norm === 'guided_crutch' || norm === 'guided-crutch') {
      merged.promptWeight = 'guided';
    }
  }
  if (merged.promptWeight === 'auto') {
    merged.promptWeight = identity.tier === 'frontier' ? 'lean' : 'guided';
  }

  let source = `builtin:${identity.tier}`;
  if (Object.keys(familyBuiltin).length > 0) source = `builtin-family:${identity.modelFamily}`;
  if (Object.keys(familyUser).length > 0) source = `user-family:${identity.modelFamily}`;
  if (Object.keys(exactUser).length > 0) source = `user-exact:${identity.modelId}`;

  const sliceCount = Number.isInteger(options.sliceCount) ? options.sliceCount : null;
  let recommendedTopology = null;
  if (sliceCount !== null) {
    if (sliceCount < merged.preferSingleBelowSlices) {
      recommendedTopology = merged.promptWeight === 'lean' ? 'single-freehand' : 'solo-guided';
    } else {
      recommendedTopology = merged.promptWeight === 'lean' ? 'flashmob-lean' : 'flashmob-guided';
    }
  }

  return {
    identity,
    source,
    profile: {
      promptWeight: merged.promptWeight,
      preferSingleBelowSlices: merged.preferSingleBelowSlices,
      boardCeremony: merged.boardCeremony,
      mcpTools: merged.mcpTools,
      verifierRatio: merged.verifierRatio,
      preferredVerifierProvider: merged.preferredVerifierProvider,
      maxSlicesPerWave: merged.maxSlicesPerWave,
      effort: merged.effort ?? null,
      customGuidance: merged.customGuidance || '',
    },
    recommendedTopology,
  };
}

// ============================================================================
// Persistent Model Runs Store (SQLite `model_runs` + Atomic JSON Fallback)
// ============================================================================

const MODEL_RUNS_DDL = `
CREATE TABLE IF NOT EXISTS model_runs (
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
  slice_count INTEGER NOT NULL CHECK (slice_count >= 1),
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  first_pass INTEGER NOT NULL CHECK (first_pass IN (0, 1)),
  score REAL NOT NULL CHECK (score >= 0.0 AND score <= 100.0),
  checks_passed INTEGER NOT NULL CHECK (checks_passed >= 0),
  checks_total INTEGER NOT NULL CHECK (checks_total >= 0),
  vvu REAL NOT NULL CHECK (vvu >= 0.0),
  retries INTEGER NOT NULL CHECK (retries >= 0),
  rejections INTEGER NOT NULL CHECK (rejections >= 0),
  wall_clock_ms INTEGER NOT NULL CHECK (wall_clock_ms >= 0),
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  cached_tokens INTEGER NOT NULL CHECK (cached_tokens >= 0),
  cost_usd REAL NOT NULL CHECK (cost_usd >= 0.0),
  notes TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_runs_model_task
  ON model_runs (model_id, task_type, topology);
CREATE INDEX IF NOT EXISTS idx_model_runs_recorded
  ON model_runs (recorded_at DESC);
`;

function openRunsSqlite(sqlitePath, env) {
  const sqlite = getNodeSqlite();
  if (!sqlite) return null;
  const dir = path.dirname(sqlitePath);
  const stopDir = ensureSafeDir(dir, 'telemetry dir', env);
  assertNoAncestorSymlinks(sqlitePath, 'crew-hq.sqlite', stopDir);
  assertNotSymlinkIfExists(sqlitePath, 'crew-hq.sqlite');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assertNotSymlinkIfExists(`${sqlitePath}${suffix}`, `crew-hq.sqlite${suffix}`);
  }
  const db = new sqlite.DatabaseSync(sqlitePath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(MODEL_RUNS_DDL);
  try {
    if (process.platform !== 'win32') fs.chmodSync(sqlitePath, 0o600);
  } catch {
    // ignore
  }
  return db;
}

function normalizeModelRunInput(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Model run record must be an object');
  }
  const harness = sanitizeShort(raw.harness || 'unknown', 32).toLowerCase() || 'unknown';
  const identity = parseModelIdentity(raw.modelId || raw.model || raw.model_id || '', harness);
  const modelVersion = raw.modelVersion || raw.model_version
    ? sanitizeShort(raw.modelVersion || raw.model_version, 32)
    : identity.modelVersion;

  const rawTaskType = String(raw.taskType || raw.task_type || 'custom').trim().toLowerCase();
  const taskType = VALID_TASK_TYPE_SET.has(rawTaskType) ? rawTaskType : 'custom';

  const rawTopology = String(raw.topology || 'single-freehand').trim().toLowerCase();
  if (!VALID_TOPOLOGY_SET.has(rawTopology)) {
    throw new Error(`Invalid topology '${raw.topology}' (expected: ${VALID_TOPOLOGIES.join(', ')})`);
  }

  const rawPw = String(raw.promptWeight || raw.prompt_weight || 'lean').trim().toLowerCase();
  const promptWeight = VALID_PROMPT_WEIGHT_SET.has(rawPw) ? rawPw : 'lean';

  const nonNegInt = (v, fallback = 0) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const nonNegFloat = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const checksPassed = nonNegInt(raw.checksPassed ?? raw.checks_passed, 0);
  const checksTotal = nonNegInt(raw.checksTotal ?? raw.checks_total, 0);
  const retries = nonNegInt(raw.retries, 0);
  const rejections = nonNegInt(raw.rejections, 0);
  const success = Boolean(raw.success);
  const firstPass = raw.firstPass !== undefined || raw.first_pass !== undefined
    ? Boolean(raw.firstPass ?? raw.first_pass)
    : (success && retries === 0 && rejections === 0);
  const computedScore = checksTotal > 0
    ? Math.round((checksPassed / checksTotal) * 10000) / 100
    : (success ? 100 : 0);
  const score = Math.min(100, Math.max(0, raw.score !== undefined ? nonNegFloat(raw.score, computedScore) : computedScore));
  const recordedAt = typeof (raw.recordedAt || raw.recorded_at) === 'string' && (raw.recordedAt || raw.recorded_at).trim()
    ? String(raw.recordedAt || raw.recorded_at).trim()
    : new Date().toISOString();
  const runId = typeof (raw.runId || raw.run_id) === 'string' && (raw.runId || raw.run_id).trim()
    ? sanitizeShort(raw.runId || raw.run_id, 64)
    : `mr-${crypto.createHash('sha256').update(`${recordedAt}:${identity.modelId}:${harness}:${taskType}:${rawTopology}:${Math.random()}`).digest('hex').slice(0, 14)}`;

  return {
    runId,
    recordedAt,
    modelId: identity.modelId,
    modelFamily: identity.modelFamily,
    modelVersion,
    provider: identity.provider,
    tier: identity.tier,
    harness,
    taskType,
    topology: rawTopology,
    promptWeight,
    sliceCount: Math.max(1, nonNegInt(raw.sliceCount ?? raw.slice_count, 1)),
    success,
    firstPass,
    score,
    checksPassed,
    checksTotal,
    vvu: Math.round(nonNegFloat(raw.vvu, 0) * 100) / 100,
    retries,
    rejections,
    wallClockMs: nonNegInt(raw.wallClockMs ?? raw.wall_clock_ms, 0),
    inputTokens: nonNegInt(raw.inputTokens ?? raw.input_tokens, 0),
    outputTokens: nonNegInt(raw.outputTokens ?? raw.output_tokens, 0),
    cachedTokens: nonNegInt(raw.cachedTokens ?? raw.cached_tokens, 0),
    costUsd: Math.round(nonNegFloat(raw.costUsd ?? raw.cost_usd, 0) * 10000) / 10000,
    notes: sanitizeShort(raw.notes || '', 220),
  };
}

function recordModelRun(runInput, options = {}) {
  const env = options.env || process.env;
  const rec = normalizeModelRunInput(runInput);
  const { telemetryDir, sqlitePath, jsonPath } = resolveRunsStoragePaths(env, options.telemetryDir || null);
  const db = openRunsSqlite(sqlitePath, env);
  if (db) {
    try {
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO model_runs (
          run_id, recorded_at, model_id, model_family, model_version, provider, tier,
          harness, task_type, topology, prompt_weight, slice_count, success, first_pass,
          score, checks_passed, checks_total, vvu, retries, rejections, wall_clock_ms,
          input_tokens, output_tokens, cached_tokens, cost_usd, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        rec.runId, rec.recordedAt, rec.modelId, rec.modelFamily, rec.modelVersion,
        rec.provider, rec.tier, rec.harness, rec.taskType, rec.topology, rec.promptWeight,
        rec.sliceCount, rec.success ? 1 : 0, rec.firstPass ? 1 : 0, rec.score,
        rec.checksPassed, rec.checksTotal, rec.vvu, rec.retries, rec.rejections,
        rec.wallClockMs, rec.inputTokens, rec.outputTokens, rec.cachedTokens,
        rec.costUsd, rec.notes
      );
      return { ok: true, backend: 'node:sqlite', run: rec };
    } finally {
      db.close();
    }
  }

  // Atomic JSON fallback when node:sqlite is unavailable
  const stopDir = ensureSafeDir(telemetryDir, 'telemetry dir', env);
  assertNoAncestorSymlinks(jsonPath, 'model-runs.json', stopDir);
  const st = assertNotSymlinkIfExists(jsonPath, 'model-runs.json');
  let runs = [];
  if (st && st.isFile()) {
    try {
      const parsed = JSON.parse(readRegularFileBounded(jsonPath, MAX_RUNS_JSON_BYTES, 'model-runs.json', stopDir));
      if (parsed && Array.isArray(parsed.runs)) runs = parsed.runs;
    } catch {
      runs = [];
    }
  }
  const idx = runs.findIndex((r) => r && r.runId === rec.runId);
  if (idx >= 0) runs[idx] = rec;
  else runs.push(rec);
  writeAtomicNoFollow(
    jsonPath,
    `${JSON.stringify({ schema: MODEL_RUNS_SCHEMA, runs }, null, 2)}\n`,
    'model-runs.json',
    0o600,
    stopDir
  );
  return { ok: true, backend: 'json', run: rec };
}

function listModelRuns(options = {}) {
  const env = options.env || process.env;
  const { sqlitePath, jsonPath } = resolveRunsStoragePaths(env, options.telemetryDir || null);
  const filterModel = options.model ? String(options.model).trim().toLowerCase() : null;
  const filterTask = options.taskType ? String(options.taskType).trim().toLowerCase() : null;
  const filterTopology = options.topology ? String(options.topology).trim().toLowerCase() : null;

  let runs = [];
  let backend = 'none';

  const sqlite = getNodeSqlite();
  const stopDir = resolveStopDir(sqlitePath, env);
  if (sqlite) {
    assertNoAncestorSymlinks(sqlitePath, 'crew-hq.sqlite', stopDir);
    const st = assertNotSymlinkIfExists(sqlitePath, 'crew-hq.sqlite');
    if (st && st.isFile()) {
      const db = openRunsSqlite(sqlitePath, env);
      if (db) {
        try {
          const rows = db.prepare('SELECT * FROM model_runs ORDER BY recorded_at DESC, run_id ASC').all();
          runs = rows.map((r) => ({
            runId: r.run_id,
            recordedAt: r.recorded_at,
            modelId: r.model_id,
            modelFamily: r.model_family,
            modelVersion: r.model_version,
            provider: r.provider,
            tier: r.tier,
            harness: r.harness,
            taskType: r.task_type,
            topology: r.topology,
            promptWeight: r.prompt_weight,
            sliceCount: r.slice_count,
            success: Boolean(r.success),
            firstPass: Boolean(r.first_pass),
            score: r.score,
            checksPassed: r.checks_passed,
            checksTotal: r.checks_total,
            vvu: r.vvu,
            retries: r.retries,
            rejections: r.rejections,
            wallClockMs: r.wall_clock_ms,
            inputTokens: r.input_tokens,
            outputTokens: r.output_tokens,
            cachedTokens: r.cached_tokens,
            costUsd: r.cost_usd,
            notes: r.notes,
          }));
          backend = 'node:sqlite';
        } finally {
          db.close();
        }
      }
    }
  }

  if (runs.length === 0) {
    assertNoAncestorSymlinks(jsonPath, 'model-runs.json', stopDir);
    const st = assertNotSymlinkIfExists(jsonPath, 'model-runs.json');
    if (st && st.isFile()) {
      try {
        const parsed = JSON.parse(readRegularFileBounded(jsonPath, MAX_RUNS_JSON_BYTES, 'model-runs.json', stopDir));
        if (parsed && Array.isArray(parsed.runs)) {
          runs = parsed.runs;
          backend = 'json';
        }
      } catch {
        runs = [];
      }
    }
  }

  if (filterModel) {
    runs = runs.filter(
      (r) => r.modelId === filterModel || r.modelFamily === filterModel || r.modelId.includes(filterModel)
    );
  }
  if (filterTask) {
    runs = runs.filter((r) => r.taskType === filterTask);
  }
  if (filterTopology) {
    runs = runs.filter((r) => r.topology === filterTopology);
  }
  return { backend, runs };
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function aggregateGroupStats(rows) {
  const count = rows.length;
  if (count === 0) return null;
  let successes = 0;
  let firstPasses = 0;
  let totalScore = 0;
  let totalRetries = 0;
  let totalRejections = 0;
  let totalLatency = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let totalVvu = 0;
  for (const r of rows) {
    if (r.success) successes += 1;
    if (r.firstPass) firstPasses += 1;
    totalScore += Number(r.score) || 0;
    totalRetries += Number(r.retries) || 0;
    totalRejections += Number(r.rejections) || 0;
    totalLatency += Number(r.wallClockMs) || 0;
    totalTokens += (Number(r.inputTokens) || 0) + (Number(r.outputTokens) || 0);
    totalCost += Number(r.costUsd) || 0;
    totalVvu += Number(r.vvu) || 0;
  }
  return {
    runs: count,
    successRate: round2((successes / count) * 100),
    firstPassRate: round2((firstPasses / count) * 100),
    avgScore: round2(totalScore / count),
    avgRetries: round2(totalRetries / count),
    avgRejections: round2(totalRejections / count),
    avgWallClockMs: Math.round(totalLatency / count),
    avgTokens: Math.round(totalTokens / count),
    avgCostUsd: round4(totalCost / count),
    totalCostUsd: round4(totalCost),
    totalVvu: round2(totalVvu),
  };
}

/**
 * Summarize per-model, per-version, per-task-type, and per-topology performance
 * and produce evidence-backed harness tuning recommendations (<= 8 KiB capped).
 */
function summarizeModelPerformance(options = {}) {
  const { backend, runs } = listModelRuns(options);
  const byModelMap = new Map();
  const byModelTaskTopologyMap = new Map();

  for (const r of runs) {
    const mKey = `${r.modelId}@${r.modelVersion}`;
    if (!byModelMap.has(mKey)) {
      byModelMap.set(mKey, {
        modelId: r.modelId,
        modelFamily: r.modelFamily,
        modelVersion: r.modelVersion,
        provider: r.provider,
        tier: r.tier,
        rows: [],
      });
    }
    byModelMap.get(mKey).rows.push(r);

    const bKey = `${r.modelId}|${r.taskType}|${r.topology}|${r.promptWeight}`;
    if (!byModelTaskTopologyMap.has(bKey)) {
      byModelTaskTopologyMap.set(bKey, {
        modelId: r.modelId,
        modelFamily: r.modelFamily,
        modelVersion: r.modelVersion,
        taskType: r.taskType,
        topology: r.topology,
        promptWeight: r.promptWeight,
        rows: [],
      });
    }
    byModelTaskTopologyMap.get(bKey).rows.push(r);
  }

  const byModel = [...byModelMap.values()]
    .map((g) => ({
      modelId: g.modelId,
      modelFamily: g.modelFamily,
      modelVersion: g.modelVersion,
      provider: g.provider,
      tier: g.tier,
      ...aggregateGroupStats(g.rows),
    }))
    .sort((a, b) => b.runs - a.runs || a.modelId.localeCompare(b.modelId));

  const matrix = [...byModelTaskTopologyMap.values()]
    .map((g) => ({
      modelId: g.modelId,
      modelVersion: g.modelVersion,
      taskType: g.taskType,
      topology: g.topology,
      promptWeight: g.promptWeight,
      ...aggregateGroupStats(g.rows),
    }))
    .sort((a, b) => a.modelId.localeCompare(b.modelId) || a.taskType.localeCompare(b.taskType) || a.topology.localeCompare(b.topology));

  const recommendations = deriveTuningRecommendations(matrix);

  const report = {
    schema: MODEL_RUNS_SCHEMA,
    ok: true,
    backend,
    totalRuns: runs.length,
    modelsTracked: byModel.length,
    byModel,
    matrix,
    recommendations,
    truncated: false,
    omittedCount: 0,
  };

  return capModelReport(report, options.maxBytes || MAX_MODEL_OUTPUT_BYTES);
}

/**
 * Compare topologies & prompt weights on identical (modelId, taskType) pairs to
 * generate evidence-backed harness tuning suggestions.
 */
function deriveTuningRecommendations(matrix) {
  const byModelTask = new Map();
  for (const row of matrix) {
    const key = `${row.modelId}|${row.taskType}`;
    if (!byModelTask.has(key)) byModelTask.set(key, []);
    byModelTask.get(key).push(row);
  }

  const recs = [];
  for (const [, rows] of byModelTask.entries()) {
    const single = rows.find((r) => r.topology === 'single-freehand');
    const fmLean = rows.find((r) => r.topology === 'flashmob-lean');
    const fmGuided = rows.find((r) => r.topology === 'flashmob-guided');

    for (const challenger of [fmGuided, fmLean].filter(Boolean)) {
      if (!single) break;
      const scoreDiff = round2(single.avgScore - challenger.avgScore);
      const speedRatio = single.avgWallClockMs > 0
        ? round2(challenger.avgWallClockMs / single.avgWallClockMs)
        : 1;
      const costRatio = single.avgCostUsd > 0 && challenger.avgCostUsd > 0
        ? round2(challenger.avgCostUsd / single.avgCostUsd)
        : null;
      const costNote = costRatio && costRatio > 1.2 ? `, ${costRatio}x cheaper` : '';
      if (
        single.avgScore >= challenger.avgScore - 3 &&
        (single.avgWallClockMs < challenger.avgWallClockMs || single.successRate > challenger.successRate)
      ) {
        recs.push({
          modelId: single.modelId,
          taskType: single.taskType,
          winner: 'single-freehand',
          loser: challenger.topology,
          suggestedPatch: {
            promptWeight: 'lean',
            preferSingleBelowSlices: single.taskType.startsWith('single-slice') ? 3 : 4,
            boardCeremony: 'minimal',
          },
          evidence: `single-freehand scored ${single.avgScore}% (pass ${single.successRate}%) in ${single.avgWallClockMs}ms vs ${challenger.topology} ${challenger.avgScore}% (pass ${challenger.successRate}%) in ${challenger.avgWallClockMs}ms (${speedRatio}x faster${costNote}, score delta ${scoreDiff >= 0 ? '+' : ''}${scoreDiff}%)`,
        });
      } else if (challenger.avgScore > single.avgScore + 5) {
        recs.push({
          modelId: single.modelId,
          taskType: single.taskType,
          winner: challenger.topology,
          loser: 'single-freehand',
          suggestedPatch: {
            promptWeight: challenger.promptWeight,
            preferSingleBelowSlices: 2,
            boardCeremony: challenger.topology === 'flashmob-lean' ? 'minimal' : 'full',
          },
          evidence: `${challenger.topology} outperformed single-freehand by +${round2(challenger.avgScore - single.avgScore)}% (${challenger.avgScore}% vs ${single.avgScore}%) on ${single.taskType}`,
        });
      }
    }

    if (fmLean && fmGuided) {
      if (fmLean.avgScore >= fmGuided.avgScore - 3 && fmLean.avgWallClockMs <= fmGuided.avgWallClockMs) {
        recs.push({
          modelId: fmLean.modelId,
          taskType: fmLean.taskType,
          winner: 'flashmob-lean',
          loser: 'flashmob-guided',
          suggestedPatch: {
            promptWeight: 'lean',
            boardCeremony: 'minimal',
          },
          evidence: `flashmob-lean matched/beat flashmob-guided (${fmLean.avgScore}% in ${fmLean.avgWallClockMs}ms vs ${fmGuided.avgScore}% in ${fmGuided.avgWallClockMs}ms) with lower prompt overhead`,
        });
      }
    }

    // Retry-rate warning for any model/topology exceeding 25% retries
    for (const r of rows) {
      if (r.runs >= 2 && r.avgRetries >= 0.5) {
        recs.push({
          modelId: r.modelId,
          taskType: r.taskType,
          winner: 'tuning-needed',
          loser: r.topology,
          suggestedPatch: {
            promptWeight: r.promptWeight === 'lean' ? 'guided' : 'lean',
          },
          evidence: `High retry rate (${r.avgRetries} retries/run across ${r.runs} runs) under ${r.topology}/${r.promptWeight}; test switching promptWeight`,
        });
      }
    }
  }

  return recs;
}

function capModelReport(report, maxBytes = MAX_MODEL_OUTPUT_BYTES) {
  const limit = Math.max(512, Number(maxBytes) || MAX_MODEL_OUTPUT_BYTES);
  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= limit;
  if (fits(report)) return report;

  const trimmed = { ...report, matrix: [...report.matrix], recommendations: [...report.recommendations], truncated: true };
  let omitted = 0;
  while (!fits(trimmed) && trimmed.matrix.length > 0) {
    trimmed.matrix.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  while (!fits(trimmed) && trimmed.recommendations.length > 0) {
    trimmed.recommendations.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  while (!fits(trimmed) && trimmed.byModel.length > 0) {
    trimmed.byModel.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  return trimmed;
}

module.exports = {
  MODEL_PROFILES_SCHEMA,
  MODEL_RUNS_SCHEMA,
  MAX_MODEL_OUTPUT_BYTES,
  VALID_PROMPT_WEIGHTS,
  VALID_TOPOLOGIES,
  VALID_BOARD_CEREMONIES,
  VALID_MCP_MODES,
  VALID_TASK_TYPES,
  BUILTIN_TIER_PROFILES,
  BUILTIN_FAMILY_PROFILES,
  parseModelIdentity,
  resolveProfilesPath,
  resolveRunsStoragePaths,
  loadUserModelProfiles,
  saveUserModelProfile,
  resetUserModelProfile,
  resolveEffectiveModelProfile,
  recordModelRun,
  listModelRuns,
  summarizeModelPerformance,
  deriveTuningRecommendations,
};
