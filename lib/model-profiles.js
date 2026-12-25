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
  withExclusiveLock,
  writeAtomicNoFollow,
} = require('./fs-safe');
const { OFFICIAL_HANDLES, LANE_SPECS, CHECKERS, slugOk } = require('./flashmob');

const MODEL_PROFILES_SCHEMA = 'crew-flashmob.model-profiles.v1';
const CALIBRATION_RESULT_SCHEMA = 'crew-flashmob.calibration-result.v1';
const MODEL_RUNS_SCHEMA = 'crew-flashmob.model-runs.v1';
const MAX_MODEL_OUTPUT_BYTES = 8192;
const MAX_PROFILES_BYTES = 256 * 1024;
const MAX_CALIBRATION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_RUNS_JSON_BYTES = 16 * 1024 * 1024;
const MAX_CUSTOM_GUIDANCE_CHARS = 240;
const DRIFT_MIN_LIVE_RUNS = 5;
const DRIFT_THRESHOLD_PP = 10;
const DEFAULT_DRIFT_WINDOW_RUNS = 20;

const VALID_PROMPT_WEIGHTS = Object.freeze(['auto', 'ultra-lean', 'lean', 'guided', 'strict']);
const VALID_PROMPT_WEIGHT_SET = new Set(VALID_PROMPT_WEIGHTS);
const VALID_PROMPT_STYLES = Object.freeze([
  'auto',
  'invariant-contract',
  'imperative-checklist',
  'xml-structured',
  'tool-first-minimal',
]);
const VALID_PROMPT_STYLE_SET = new Set(VALID_PROMPT_STYLES);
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
const VALID_MICRO_SPARK_MODES = Object.freeze(['off', 'auto', 'on']);
const VALID_MICRO_SPARK_MODE_SET = new Set(VALID_MICRO_SPARK_MODES);
const SAFE_SPARK_STAGE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_FORGED_ARCHETYPES = Object.freeze([
  'strategist',
  'investigator',
  'producer',
  'verifier',
  'synthesizer',
]);
const VALID_FORGED_ARCHETYPE_SET = new Set(VALID_FORGED_ARCHETYPES);
const VALID_FORGED_TOOLING_NEEDS = Object.freeze(['none', 'optional', 'required']);
const VALID_FORGED_TOOLING_NEED_SET = new Set(VALID_FORGED_TOOLING_NEEDS);
const MAX_FORGED_TOOL_GAPS = 8;
const FORGED_RESERVED_ID_SET = new Set([
  'all',
  'coordinator',
  'monitor',
  'verifier',
  'flashmob',
  'crew-flashmob',
  'crew-plan',
  'crew-mob',
  'crew-brainstorm',
  'crew-teams',
  'brainstorm',
  'crew',
]);
const FORGED_BUILTIN_LANE_SET = new Set(Object.keys(LANE_SPECS || {}));
const FORGED_BUILTIN_CHECKER_SET = new Set(
  Array.isArray(CHECKERS)
    ? CHECKERS.flatMap((c) => [String(c.handle || '').toLowerCase(), String(c.skill || '').toLowerCase()]).filter(Boolean)
    : []
);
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
const VALID_WORK_DOMAINS = Object.freeze([
  'software-dev',
  'ui-ux',
  'security',
  'architecture',
  'marketing',
  'research',
  'ops-docs',
]);
const VALID_WORK_DOMAIN_SET = new Set(VALID_WORK_DOMAINS);
const PERSONA_WORK_DOMAIN_MAP = Object.freeze({
  hipster: 'ui-ux',
  neckbeard: 'software-dev',
  tinfoil: 'security',
  edgelord: 'security',
  cipherpunk: 'security',
  redline: 'security',
  propellerhead: 'architecture',
  rainmaker: 'architecture',
  headhoncho: 'architecture',
  cloutchaser: 'marketing',
  storyteller: 'marketing',
  dealmaker: 'marketing',
  userchamp: 'research',
  measureup: 'research',
  pacemaker: 'ops-docs',
  infrasmith: 'ops-docs',
});
const LANE_WORK_DOMAIN_MAP = Object.freeze({
  experience: 'ui-ux',
  design: 'ui-ux',
  ux: 'ui-ux',
  ui: 'ui-ux',
  frontend: 'ui-ux',
  implement: 'software-dev',
  review: 'software-dev',
  code: 'software-dev',
  backend: 'software-dev',
  test: 'software-dev',
  refactor: 'software-dev',
  bugfix: 'software-dev',
  appsec: 'security',
  security: 'security',
  crypto: 'security',
  audit: 'security',
  redteam: 'security',
  policy: 'security',
  privacy: 'security',
  decompose: 'architecture',
  value: 'architecture',
  architecture: 'architecture',
  plan: 'architecture',
  system: 'architecture',
  growth: 'marketing',
  narrative: 'marketing',
  sales: 'marketing',
  marketing: 'marketing',
  copy: 'marketing',
  content: 'marketing',
  support: 'research',
  metrics: 'research',
  research: 'research',
  analytics: 'research',
  triage: 'research',
  discovery: 'research',
  progress: 'ops-docs',
  infra: 'ops-docs',
  ops: 'ops-docs',
  devops: 'ops-docs',
  docs: 'ops-docs',
  documentation: 'ops-docs',
  release: 'ops-docs',
});
const TASK_TYPE_WORK_DOMAIN_MAP = Object.freeze({
  'ux-polish': 'ui-ux',
  'single-slice-bugfix': 'software-dev',
  'single-slice-feature': 'software-dev',
  'multi-slice-feature': 'software-dev',
  refactor: 'software-dev',
  'security-audit': 'security',
  research: 'research',
});
const VALID_OUTCOMES = Object.freeze(['passed', 'failed', 'timeout', 'error', 'in_progress']);
const VALID_OUTCOME_SET = new Set(VALID_OUTCOMES);
const VALID_RUN_SOURCES = Object.freeze(['benchmark', 'live_flashmob', 'live_session', 'manual']);
const VALID_RUN_SOURCE_SET = new Set(VALID_RUN_SOURCES);
const WORKSPACE_HASH_RE = /^[0-9a-f]{16,64}$/i;
const VALID_EXPORT_FORMATS = new Set(['json', 'ndjson']);

const KNOWN_PERSONA_IDS = Object.freeze(new Set(Object.keys(OFFICIAL_HANDLES || {})));

const HARNESS_MODEL_ENV_VARS = Object.freeze({
  antigravity: Object.freeze([
    'ANTIGRAVITY_MODEL',
    'AGY_MODEL',
    'ANTIGRAVITY_DEFAULT_MODEL',
    'GEMINI_MODEL',
    'GOOGLE_MODEL',
  ]),
  gemini: Object.freeze(['GEMINI_MODEL', 'GEMINI_CLI_MODEL', 'GOOGLE_MODEL']),
  claude: Object.freeze(['CLAUDE_MODEL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_MODEL']),
  codex: Object.freeze(['CODEX_MODEL', 'OPENAI_MODEL']),
  grok: Object.freeze(['GROK_MODEL', 'XAI_MODEL']),
  cursor: Object.freeze(['CURSOR_MODEL']),
  copilot: Object.freeze(['COPILOT_MODEL', 'GITHUB_COPILOT_MODEL']),
  opencode: Object.freeze(['OPENCODE_MODEL']),
  pi: Object.freeze(['PI_MODEL', 'OMP_MODEL']),
});

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const FALLBACK_MODEL_RE = /^[a-z0-9._-]{1,32}-default$/;
const PURE_VERSION_RE = /^\d{1,2}(?:\.\d{1,2}){0,2}(?:-[a-z0-9]{1,12})?$/;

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
    promptStyle: 'invariant-contract',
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
    promptStyle: 'invariant-contract',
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
    promptStyle: 'invariant-contract',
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
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-opus': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-opus-5': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-opus-4-7': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-sonnet': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 2,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-sonnet-5': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'claude-sonnet-4-6': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 2,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'openai',
  }),
  'gpt-5': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'gpt-5.4': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'gpt-5.3-codex': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  codex: Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'gpt-6': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'off',
    preferredVerifierProvider: 'anthropic',
  }),
  'gemini-4': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'gemini-3': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 3,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
  'grok-4': Object.freeze({
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    preferSingleBelowSlices: 2,
    boardCeremony: 'minimal',
    mcpTools: 'minimal',
    preferredVerifierProvider: 'anthropic',
  }),
});

function scrubWellFormedUtf16(raw) {
  const s = String(raw ?? '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += s[i] + s[i + 1];
          i += 1;
          continue;
        }
      }
      out += ' ';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += ' ';
    } else {
      out += s[i];
    }
  }
  return out;
}

function sanitizeShort(raw, maxLen = 180) {
  const s = scrubWellFormedUtf16(raw).trim();
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c <= 0x1f || c === 0x7f ? ' ' : s[i];
    if (out.length >= maxLen + 8) break;
  }
  const collapsed = out.split(/\s+/).filter(Boolean).join(' ');
  if (collapsed.length <= maxLen) return collapsed;
  let cut = Math.max(0, maxLen - 3);
  if (cut > 0) {
    const prev = collapsed.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${collapsed.slice(0, cut)}...`;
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

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isFallbackModelId(rawId) {
  const s = String(rawId || '').trim().toLowerCase();
  if (!s) return true;
  if (s === 'auto' || s === 'default' || s === 'inherit' || s === 'unknown') return true;
  return FALLBACK_MODEL_RE.test(s);
}

function resolveModelFromEnv(harness = '', env = null) {
  if (!env || typeof env !== 'object') return null;
  const checkVar = (varName) => {
    const val = env[varName];
    if (typeof val !== 'string') return null;
    const cleaned = sanitizeShort(val, 64).toLowerCase();
    if (!cleaned || isFallbackModelId(cleaned)) return null;
    return { model: cleaned, source: `env:${varName}` };
  };
  const crewHit = checkVar('CREW_MODEL');
  if (crewHit) return crewHit;
  const cleanedHarness = String(harness || '').trim().toLowerCase();
  const vars = HARNESS_MODEL_ENV_VARS[cleanedHarness] || [];
  for (const varName of vars) {
    const hit = checkVar(varName);
    if (hit) return hit;
  }
  return null;
}

/**
 * Linear O(N) key=value and flag extractor for structured run notes
 * (e.g. "source=crew-bench runId=... taskId=... exit=143, TIMEOUT").
 */
function parseNotesMetadata(notes) {
  const meta = {
    kv: Object.create(null),
    hasTimeoutToken: false,
  };
  const s = String(notes || '');
  if (!s) return meta;
  let token = '';
  const flush = (tok) => {
    if (!tok) return;
    const eq = tok.indexOf('=');
    if (eq > 0 && eq < tok.length - 1) {
      const k = tok.slice(0, eq).trim().toLowerCase();
      const v = tok.slice(eq + 1).trim();
      if (k && v) {
        meta.kv[k] = v;
      }
      return;
    }
    const lower = tok.toLowerCase();
    if (lower === 'timeout' || lower === 'timed_out' || lower === 'timed-out' || lower === 'timedout') {
      meta.hasTimeoutToken = true;
    }
  };
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === ';') {
      if (token) {
        flush(token);
        token = '';
      }
    } else {
      token += ch;
    }
  }
  if (token) flush(token);
  if (
    meta.kv.timeout === 'true' ||
    meta.kv.timeout === '1' ||
    meta.kv.timedout === 'true' ||
    meta.kv.timed_out === 'true' ||
    meta.kv.outcome === 'timeout'
  ) {
    meta.hasTimeoutToken = true;
  }
  return meta;
}

function extractModelFromNotes(notes) {
  const meta = typeof notes === 'object' && notes && notes.kv ? notes : parseNotesMetadata(notes);
  for (const key of ['resolvedmodel', 'resolved_model', 'model', 'modelid', 'model_id']) {
    const raw = meta.kv[key];
    if (typeof raw === 'string' && raw.trim()) {
      const cleaned = sanitizeShort(raw, 64).toLowerCase();
      if (cleaned && !isFallbackModelId(cleaned) && SAFE_SLUG_RE.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return null;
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

function normalizeModelVersion(rawVersion, modelId) {
  const lowerId = String(modelId || '').trim().toLowerCase();
  const fromId = extractVersionFromModelId(lowerId);
  if (rawVersion === undefined || rawVersion === null || String(rawVersion).trim() === '') {
    return fromId;
  }
  const cleaned = sanitizeShort(rawVersion, 32).toLowerCase();
  if (!cleaned || cleaned === 'default' || cleaned === 'auto' || cleaned === 'unknown' || cleaned === 'inherit') {
    return fromId;
  }
  if (cleaned === lowerId || (lowerId && cleaned.includes(lowerId))) {
    return fromId;
  }
  const stripped = /^v\d/.test(cleaned) ? cleaned.slice(1) : cleaned;
  if (PURE_VERSION_RE.test(stripped)) {
    return stripped;
  }
  const extracted = extractVersionFromModelId(stripped);
  return extracted !== 'default' ? extracted : fromId;
}

/**
 * Deterministically parse any raw model string + optional harness into
 * `{ modelId, modelFamily, modelVersion, provider, tier, modelFallback, modelResolutionSource }`.
 * Mirrors `crew-core::executive::resolve_prompt_weight_profile` tier heuristics.
 */
function parseModelIdentity(rawModel, harness = '', options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cleanedHarness = String(harness || '').trim().toLowerCase();
  const raw = String(rawModel || '').trim().toLowerCase();

  let effectiveId = '';
  let modelFallback = false;
  let modelResolutionSource = 'explicit';

  if (raw && !isFallbackModelId(raw)) {
    effectiveId = raw.slice(0, 64);
  } else {
    const metaModel = typeof opts.resolvedModel === 'string'
      ? sanitizeShort(opts.resolvedModel, 64).toLowerCase()
      : '';
    if (metaModel && !isFallbackModelId(metaModel)) {
      effectiveId = metaModel;
      modelResolutionSource = 'metadata';
    } else {
      const envHit = resolveModelFromEnv(cleanedHarness, opts.env || null);
      if (envHit) {
        effectiveId = envHit.model;
        modelResolutionSource = envHit.source;
      } else {
        const notesHit = opts.notes ? extractModelFromNotes(opts.notes) : null;
        if (notesHit) {
          effectiveId = notesHit;
          modelResolutionSource = 'notes';
        } else {
          effectiveId = raw && FALLBACK_MODEL_RE.test(raw)
            ? raw.slice(0, 64)
            : (cleanedHarness ? `${cleanedHarness}-default` : 'unknown');
          modelFallback = true;
          modelResolutionSource = 'fallback';
        }
      }
    }
  }

  const tokens = splitTokensLower(effectiveId);
  const has = (t) => tokens.includes(t);

  // Provider detection
  let provider = 'unknown';
  if (has('ollama') || has('mlx') || has('vllm') || has('llama') || has('qwen') || has('mistral') || has('deepseek') || has('local')) {
    provider = 'local';
  } else if (has('claude') || has('anthropic') || has('fable') || has('opus') || has('sonnet') || has('haiku')) {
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
    if ((has('gpt') && has('6')) || has('astra')) modelFamily = 'gpt-6';
    else if (has('gpt') && has('5')) modelFamily = 'gpt-5';
    else if (has('gpt') && has('4o')) modelFamily = 'gpt-4o';
    else if (has('codex')) modelFamily = 'codex';
    else if (has('o4')) modelFamily = 'o4';
    else if (has('o3')) modelFamily = 'o3';
    else modelFamily = 'openai';
  } else if (provider === 'google') {
    if ((has('gemini') && (has('4') || has('neon') || has('carbon'))) || has('neon') || has('carbon') || has('antigravity')) {
      modelFamily = 'gemini-4';
    } else if (has('gemini') && has('3')) modelFamily = 'gemini-3';
    else if (has('gemini') && has('flash')) modelFamily = 'gemini-2.5-flash';
    else if (has('gemini') && has('pro')) modelFamily = 'gemini-2.5-pro';
    else modelFamily = 'gemini';
  } else if (provider === 'xai') {
    modelFamily = has('4') ? 'grok-4' : 'grok';
  } else if (provider === 'local') {
    modelFamily = 'local';
  }

  // Tier classification (matches crew-core::executive FH-PROMPT-02)
  const majorNumericToken = tokens.find((t) => /^\d{1,2}$/.test(t));
  const majorVersionNum = majorNumericToken ? Number.parseInt(majorNumericToken, 10) : 0;
  let tier = 'standard';
  if (provider === 'local') {
    tier = 'local';
  } else if (has('haiku') || has('flash') || has('mini') || has('nano') || has('lite') || has('small')) {
    tier = 'standard';
  } else if (
    has('fable') ||
    has('opus') ||
    (has('sonnet') && majorVersionNum >= 4) ||
    (has('gpt') && majorVersionNum >= 5) ||
    has('astra') ||
    has('o3') ||
    has('o4') ||
    has('codex') ||
    (has('gemini') && (majorVersionNum >= 3 || has('pro') || has('neon') || has('carbon'))) ||
    has('neon') ||
    has('carbon') ||
    (has('grok') && majorVersionNum >= 4) ||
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
    modelFallback,
    modelResolutionSource,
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

function validateBoundedPercentage(raw, fieldName) {
  if (typeof raw === 'boolean' || raw === null || raw === '') {
    throw new Error(`Invalid ${fieldName} '${String(raw)}' (expected finite number 0..100)`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`Invalid ${fieldName} '${String(raw)}' (expected finite percentage 0..100)`);
  }
  return Math.round(n * 100) / 100;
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
  if (patch.promptStyle !== undefined) {
    const ps = String(patch.promptStyle).trim().toLowerCase();
    if (!VALID_PROMPT_STYLE_SET.has(ps)) {
      throw new Error(`Invalid promptStyle '${patch.promptStyle}' (expected: ${VALID_PROMPT_STYLES.join(', ')})`);
    }
    out.promptStyle = ps;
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
  if (patch.calibratedAtIso !== undefined) {
    const iso = sanitizeShort(patch.calibratedAtIso, 64);
    if (!iso || Number.isNaN(Date.parse(iso))) {
      throw new Error(`Invalid calibratedAtIso '${patch.calibratedAtIso}' (expected valid ISO-8601 timestamp)`);
    }
    out.calibratedAtIso = new Date(Date.parse(iso)).toISOString();
  }
  if (patch.calibrationRunId !== undefined) {
    out.calibrationRunId = sanitizeShort(patch.calibrationRunId, 96);
  }
  if (patch.fuiScorePct !== undefined) {
    out.fuiScorePct = validateBoundedPercentage(patch.fuiScorePct, 'fuiScorePct');
  }
  if (patch.seededDefectCatchPct !== undefined) {
    out.seededDefectCatchPct = validateBoundedPercentage(patch.seededDefectCatchPct, 'seededDefectCatchPct');
  }
  if (patch.securitySurvivalPct !== undefined) {
    out.securitySurvivalPct = validateBoundedPercentage(patch.securitySurvivalPct, 'securitySurvivalPct');
  }
  if (patch.baselineFirstPassPct !== undefined) {
    out.baselineFirstPassPct = validateBoundedPercentage(patch.baselineFirstPassPct, 'baselineFirstPassPct');
  }
  if (patch.baselineRubberStampMissPct !== undefined) {
    out.baselineRubberStampMissPct = validateBoundedPercentage(
      patch.baselineRubberStampMissPct,
      'baselineRubberStampMissPct'
    );
  }
  if (patch.baselineTimeoutPct !== undefined) {
    out.baselineTimeoutPct = validateBoundedPercentage(patch.baselineTimeoutPct, 'baselineTimeoutPct');
  }
  if (patch.vibesDigest !== undefined) {
    out.vibesDigest = sanitizeShort(patch.vibesDigest, 128);
  }
  if (patch.calibrationForced !== undefined) {
    out.calibrationForced = Boolean(patch.calibrationForced);
  }
  if (patch.calibrationVetoWarnings !== undefined) {
    if (!Array.isArray(patch.calibrationVetoWarnings)) {
      throw new Error('calibrationVetoWarnings must be an array of strings');
    }
    out.calibrationVetoWarnings = patch.calibrationVetoWarnings
      .slice(0, 8)
      .map((w) => sanitizeShort(w, 160))
      .filter(Boolean);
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

const FORBIDDEN_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getOwnProfileEntry(mapObj, key) {
  if (!mapObj || typeof mapObj !== 'object' || !key || FORBIDDEN_PROFILE_KEYS.has(key)) {
    return {};
  }
  if (!Object.prototype.hasOwnProperty.call(mapObj, key)) {
    return {};
  }
  const val = mapObj[key];
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

function saveUserModelProfile(modelKey, patch, options = {}) {
  const cleanKey = String(modelKey || '').trim().toLowerCase();
  if (!cleanKey || FORBIDDEN_PROFILE_KEYS.has(cleanKey) || !SAFE_SLUG_RE.test(cleanKey)) {
    throw new Error(`Invalid model profile key '${modelKey}'`);
  }
  const validated = validateProfilePatch(patch);
  const env = options.env || process.env;
  const { configDir, profilesPath } = resolveProfilesPath(env, options.crewConfigDir || null);
  const stopDir = ensureSafeDir(configDir, 'Crew config dir', env);
  return withExclusiveLock(
    profilesPath,
    () => {
      const store = loadUserModelProfiles({ env, crewConfigDir: configDir });
      const prev = getOwnProfileEntry(store.profiles, cleanKey);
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
    },
    { label: 'model-profiles.json', stopDir }
  );
}

function resetUserModelProfile(modelKey, options = {}) {
  const cleanKey = String(modelKey || '').trim().toLowerCase();
  if (!cleanKey || FORBIDDEN_PROFILE_KEYS.has(cleanKey) || !SAFE_SLUG_RE.test(cleanKey)) {
    throw new Error(`Invalid model profile key '${modelKey}'`);
  }
  const env = options.env || process.env;
  const { configDir, profilesPath } = resolveProfilesPath(env, options.crewConfigDir || null);
  const stopDir = ensureSafeDir(configDir, 'Crew config dir', env);
  return withExclusiveLock(
    profilesPath,
    () => {
      const store = loadUserModelProfiles({ env, crewConfigDir: configDir });
      const existed = Object.prototype.hasOwnProperty.call(store.profiles, cleanKey);
      if (existed) {
        delete store.profiles[cleanKey];
      }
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
    },
    { label: 'model-profiles.json', stopDir }
  );
}

/**
 * Resolve effective harness profile for a given model + harness + optional task slice count.
 */
function resolveEffectiveModelProfile(options = {}) {
  const env = options.env || process.env;
  const identity = parseModelIdentity(options.model || '', options.harness || '', { env });
  const userStore = loadUserModelProfiles({ env, crewConfigDir: options.crewConfigDir || null });
  const userProfiles = userStore.profiles || {};

  const tierBase = Object.prototype.hasOwnProperty.call(BUILTIN_TIER_PROFILES, identity.tier)
    ? BUILTIN_TIER_PROFILES[identity.tier]
    : BUILTIN_TIER_PROFILES.standard;
  const familyBuiltin = getOwnProfileEntry(BUILTIN_FAMILY_PROFILES, identity.modelFamily);
  const exactBuiltin =
    identity.modelId !== identity.modelFamily
      ? getOwnProfileEntry(BUILTIN_FAMILY_PROFILES, identity.modelId)
      : {};
  const defaultUser = getOwnProfileEntry(userProfiles, 'default');
  const familyUser = getOwnProfileEntry(userProfiles, identity.modelFamily);
  const exactUser = getOwnProfileEntry(userProfiles, identity.modelId);

  const defaultConcreteStyle =
    (exactBuiltin.promptStyle && exactBuiltin.promptStyle !== 'auto' && exactBuiltin.promptStyle) ||
    (familyBuiltin.promptStyle && familyBuiltin.promptStyle !== 'auto' && familyBuiltin.promptStyle) ||
    (tierBase.promptStyle && tierBase.promptStyle !== 'auto' && tierBase.promptStyle) ||
    'invariant-contract';

  const merged = {
    ...tierBase,
    ...familyBuiltin,
    ...exactBuiltin,
    ...defaultUser,
    ...familyUser,
    ...exactUser,
  };

  // Optional env / explicit override for promptWeight (`CREW_PROMPT_WEIGHT=auto|ultra-lean|lean|guided|strict`)
  const explicitPw = options.promptWeight || env.CREW_PROMPT_WEIGHT;
  if (explicitPw) {
    const norm = String(explicitPw).trim().toLowerCase();
    if (norm === 'ultra-lean' || norm === 'ultra_lean' || norm === 'ultralean') {
      merged.promptWeight = 'ultra-lean';
    } else if (norm === 'lean' || norm === 'frontier_lean' || norm === 'frontier-lean') {
      merged.promptWeight = 'lean';
    } else if (norm === 'guided' || norm === 'guided_crutch' || norm === 'guided-crutch') {
      merged.promptWeight = 'guided';
    } else if (norm === 'strict') {
      merged.promptWeight = 'strict';
    } else if (norm === 'auto') {
      merged.promptWeight = 'auto';
    }
  }
  if (merged.promptWeight === 'auto' || !VALID_PROMPT_WEIGHT_SET.has(merged.promptWeight)) {
    merged.promptWeight = identity.tier === 'frontier' ? 'lean' : 'guided';
  }
  if (merged.promptWeight === 'strict') {
    merged.boardCeremony = 'full';
    merged.preferSingleBelowSlices = Math.min(merged.preferSingleBelowSlices, 1);
  }

  // Optional env / explicit override for promptStyle (`CREW_PROMPT_STYLE=auto|invariant-contract|...`)
  const explicitPs = options.promptStyle || env.CREW_PROMPT_STYLE;
  if (explicitPs) {
    const normPs = String(explicitPs).trim().toLowerCase();
    if (VALID_PROMPT_STYLE_SET.has(normPs)) {
      merged.promptStyle = normPs;
    }
  }
  if (!merged.promptStyle || merged.promptStyle === 'auto' || !VALID_PROMPT_STYLE_SET.has(merged.promptStyle)) {
    merged.promptStyle = defaultConcreteStyle;
  }

  let source = `builtin:${identity.tier}`;
  if (Object.keys(familyBuiltin).length > 0 || Object.keys(exactBuiltin).length > 0) {
    source = `builtin-family:${identity.modelFamily}`;
  }
  if (Object.keys(defaultUser).length > 0) source = 'user-default';
  if (Object.keys(familyUser).length > 0) source = `user-family:${identity.modelFamily}`;
  if (Object.keys(exactUser).length > 0) source = `user-exact:${identity.modelId}`;

  const sliceCount = Number.isInteger(options.sliceCount) ? options.sliceCount : null;
  const isLeanWeight = merged.promptWeight === 'lean' || merged.promptWeight === 'ultra-lean';
  let recommendedTopology = null;
  if (sliceCount !== null) {
    if (sliceCount < merged.preferSingleBelowSlices) {
      recommendedTopology = isLeanWeight ? 'single-freehand' : 'solo-guided';
    } else {
      recommendedTopology = isLeanWeight ? 'flashmob-lean' : 'flashmob-guided';
    }
  }

  const hasCalibration = Boolean(
    merged.calibratedAtIso ||
      merged.calibrationRunId ||
      merged.fuiScorePct !== undefined ||
      merged.seededDefectCatchPct !== undefined
  );

  return {
    identity,
    source,
    profile: {
      promptWeight: merged.promptWeight,
      promptStyle: merged.promptStyle,
      preferSingleBelowSlices: merged.preferSingleBelowSlices,
      boardCeremony: merged.boardCeremony,
      mcpTools: merged.mcpTools,
      verifierRatio: merged.verifierRatio,
      preferredVerifierProvider: merged.preferredVerifierProvider,
      maxSlicesPerWave: merged.maxSlicesPerWave,
      effort: merged.effort ?? null,
      customGuidance: merged.customGuidance || '',
      ...(hasCalibration
        ? {
            calibratedAtIso: merged.calibratedAtIso || null,
            calibrationRunId: merged.calibrationRunId || null,
            fuiScorePct: merged.fuiScorePct ?? null,
            seededDefectCatchPct: merged.seededDefectCatchPct ?? null,
            vibesDigest: merged.vibesDigest || '',
          }
        : {}),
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
  notes TEXT NOT NULL,
  pricing_known INTEGER NOT NULL DEFAULT 0 CHECK (pricing_known IN (0, 1)),
  tokens_known INTEGER NOT NULL DEFAULT 0 CHECK (tokens_known IN (0, 1)),
  outcome TEXT NOT NULL DEFAULT 'failed',
  timed_out INTEGER NOT NULL DEFAULT 0 CHECK (timed_out IN (0, 1)),
  failure_reason TEXT NOT NULL DEFAULT '',
  task_label TEXT NOT NULL DEFAULT '',
  benchmark_id TEXT NOT NULL DEFAULT '',
  persona_id TEXT NOT NULL DEFAULT '',
  lane TEXT NOT NULL DEFAULT '',
  model_fallback INTEGER NOT NULL DEFAULT 0 CHECK (model_fallback IN (0, 1)),
  work_domain TEXT NOT NULL DEFAULT '',
  run_source TEXT NOT NULL DEFAULT 'benchmark',
  workspace_hash TEXT NOT NULL DEFAULT '',
  micro_spark_mode TEXT DEFAULT NULL CHECK (micro_spark_mode IS NULL OR micro_spark_mode IN ('off', 'auto', 'on')),
  micro_spark_active INTEGER DEFAULT NULL CHECK (micro_spark_active IS NULL OR micro_spark_active IN (0, 1)),
  micro_spark_trigger_stage TEXT DEFAULT NULL,
  spark_hypotheses_count INTEGER DEFAULT NULL CHECK (spark_hypotheses_count IS NULL OR spark_hypotheses_count >= 0),
  forged_domain TEXT DEFAULT NULL,
  forged_archetype TEXT DEFAULT NULL CHECK (forged_archetype IS NULL OR forged_archetype IN ('strategist', 'investigator', 'producer', 'verifier', 'synthesizer')),
  forged_tooling_need TEXT DEFAULT NULL CHECK (forged_tooling_need IS NULL OR forged_tooling_need IN ('none', 'optional', 'required')),
  forged_agent_id TEXT DEFAULT NULL,
  forged_tool_gaps TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_runs_model_task
  ON model_runs (model_id, task_type, topology);
CREATE INDEX IF NOT EXISTS idx_model_runs_recorded
  ON model_runs (recorded_at DESC);
`;

const MODEL_RUNS_MIGRATION_COLUMNS = Object.freeze([
  { name: 'pricing_known', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'tokens_known', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'outcome', ddl: "TEXT NOT NULL DEFAULT 'failed'" },
  { name: 'timed_out', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'failure_reason', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'task_label', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'benchmark_id', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'persona_id', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'lane', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'model_fallback', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'work_domain', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'run_source', ddl: "TEXT NOT NULL DEFAULT 'benchmark'" },
  { name: 'workspace_hash', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'micro_spark_mode', ddl: 'TEXT DEFAULT NULL' },
  { name: 'micro_spark_active', ddl: 'INTEGER DEFAULT NULL' },
  { name: 'micro_spark_trigger_stage', ddl: 'TEXT DEFAULT NULL' },
  { name: 'spark_hypotheses_count', ddl: 'INTEGER DEFAULT NULL' },
  { name: 'forged_domain', ddl: 'TEXT DEFAULT NULL' },
  { name: 'forged_archetype', ddl: 'TEXT DEFAULT NULL' },
  { name: 'forged_tooling_need', ddl: 'TEXT DEFAULT NULL' },
  { name: 'forged_agent_id', ddl: 'TEXT DEFAULT NULL' },
  { name: 'forged_tool_gaps', ddl: 'TEXT DEFAULT NULL' },
]);

const MODEL_RUNS_POST_MIGRATION_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_model_runs_persona
  ON model_runs (persona_id, model_id);
CREATE INDEX IF NOT EXISTS idx_model_runs_outcome
  ON model_runs (outcome, model_id);
CREATE INDEX IF NOT EXISTS idx_model_runs_work_domain
  ON model_runs (work_domain, model_id);
CREATE INDEX IF NOT EXISTS idx_model_runs_source
  ON model_runs (run_source, workspace_hash);
CREATE INDEX IF NOT EXISTS idx_model_runs_micro_spark
  ON model_runs (micro_spark_mode, micro_spark_active);
CREATE INDEX IF NOT EXISTS idx_model_runs_forged_domain
  ON model_runs (forged_domain, forged_agent_id);
`;

function extractPersonaIdFromMeta(rawPersona, notesMeta) {
  const cleanDirect = sanitizeShort(rawPersona || '', 48).toLowerCase();
  if (cleanDirect && SAFE_SLUG_RE.test(cleanDirect)) {
    return cleanDirect;
  }
  const kv = (notesMeta && notesMeta.kv) || {};
  const fromPersonaKv = sanitizeShort(kv.persona || kv.persona_id || kv.personaid || '', 48).toLowerCase();
  if (fromPersonaKv && SAFE_SLUG_RE.test(fromPersonaKv)) {
    return fromPersonaKv;
  }
  const arm = String(kv.arm || '').trim().toLowerCase();
  if (arm) {
    const tokens = splitTokensLower(arm);
    for (const tok of tokens) {
      if (KNOWN_PERSONA_IDS.has(tok)) {
        return tok;
      }
    }
  }
  return '';
}

function inferTaskType({ rawTaskType = '', taskLabel = '', lane = '', sliceCount = 1 }) {
  const cleanedRaw = String(rawTaskType || '').trim().toLowerCase();
  if (cleanedRaw && cleanedRaw !== 'custom' && VALID_TASK_TYPE_SET.has(cleanedRaw)) {
    return cleanedRaw;
  }

  const labelTokens = splitTokensLower(taskLabel);
  const rawTokens = cleanedRaw && cleanedRaw !== 'custom' ? splitTokensLower(cleanedRaw) : [];
  const laneTokens = splitTokensLower(lane);
  const allTokens = [...rawTokens, ...labelTokens, ...laneTokens];
  if (allTokens.length === 0) {
    return 'custom';
  }
  const hasAny = (list) => list.some((t) => allTokens.includes(t));

  // Priority order: explicit domain cues first so A/B arms of the same benchmark
  // task always land in the same task_type regardless of arm slice_count.
  if (hasAny([
    'security', 'audit', 'vuln', 'vulnerability', 'cve', 'xss', 'sqli', 'csrf',
    'rbac', 'authz', 'pentest', 'redteam', 'privacy', 'compliance', 'hardening',
    'tinfoil', 'cipherpunk', 'redline',
  ])) {
    return 'security-audit';
  }
  if (hasAny([
    'ux', 'ui', 'css', 'a11y', 'accessibility', 'polish', 'layout', 'design',
    'visual', 'theme', 'styling', 'hipster',
  ])) {
    return 'ux-polish';
  }
  if (hasAny([
    'refactor', 'cleanup', 'dedupe', 'extract', 'migrate', 'migration',
    'modularize', 'rewrite', 'deprecate',
  ])) {
    return 'refactor';
  }
  if (hasAny([
    'research', 'investigate', 'investigation', 'explore', 'spike',
    'docs', 'documentation', 'rfc', 'spec', 'explain', 'analysis',
  ])) {
    return 'research';
  }
  if (hasAny([
    'bugfix', 'bug', 'fix', 'hotfix', 'regression', 'race', 'deadlock',
    'crash', 'defect', 'patch', 'tier1',
  ])) {
    return 'single-slice-bugfix';
  }
  if (hasAny(['multislice', 'fullstack', 'e2e', 'scenario', 'tier3']) || (hasAny(['multi']) && hasAny(['slice', 'feature']))) {
    return 'multi-slice-feature';
  }
  if (hasAny(['checkout', 'feature', 'implement', 'endpoint', 'workflow', 'tier2', 'trap'])) {
    // Only split generic "feature" by sliceCount when no concrete taskLabel/tier is present
    if (!taskLabel && sliceCount >= 2) {
      return 'multi-slice-feature';
    }
    return 'single-slice-feature';
  }

  return 'custom';
}

function normalizeWorkDomainSlug(raw) {
  const s = sanitizeShort(raw || '', 48).toLowerCase();
  if (!s) return '';
  let out = '';
  let prevDash = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const isOk =
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '-' ||
      ch === '.' ||
      ch === '/';
    if (isOk) {
      if (ch === '-') {
        if (out && !prevDash) {
          out += '-';
          prevDash = true;
        }
      } else {
        out += ch;
        prevDash = false;
      }
    } else if (ch === ' ' || ch === '_' || ch === ':') {
      if (out && !prevDash) {
        out += '-';
        prevDash = true;
      }
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  if (!out || !SAFE_SLUG_RE.test(out)) return '';
  return out;
}

/**
 * Resolve high-level human Work Domain (`software-dev`, `ui-ux`, `security`,
 * `architecture`, `marketing`, `research`, `ops-docs`, or an explicit custom
 * domain slug). Infers cleanly from persona_id -> lane -> task_type -> taskLabel
 * when not explicitly supplied.
 */
function inferWorkDomain({
  rawWorkDomain = '',
  personaId = '',
  lane = '',
  taskType = '',
  taskLabel = '',
} = {}) {
  const explicit = normalizeWorkDomainSlug(rawWorkDomain);
  if (explicit && explicit !== 'auto' && explicit !== 'default') {
    return explicit;
  }

  const cleanPersona = String(personaId || '').trim().toLowerCase();
  if (cleanPersona && Object.prototype.hasOwnProperty.call(PERSONA_WORK_DOMAIN_MAP, cleanPersona)) {
    return PERSONA_WORK_DOMAIN_MAP[cleanPersona];
  }

  const cleanLane = String(lane || '').trim().toLowerCase();
  if (cleanLane && Object.prototype.hasOwnProperty.call(LANE_WORK_DOMAIN_MAP, cleanLane)) {
    return LANE_WORK_DOMAIN_MAP[cleanLane];
  }

  const cleanTaskType = String(taskType || '').trim().toLowerCase();
  if (cleanTaskType && Object.prototype.hasOwnProperty.call(TASK_TYPE_WORK_DOMAIN_MAP, cleanTaskType)) {
    return TASK_TYPE_WORK_DOMAIN_MAP[cleanTaskType];
  }

  const tokens = splitTokensLower(`${taskLabel} ${cleanLane}`);
  if (tokens.length > 0) {
    const hasAny = (list) => list.some((t) => tokens.includes(t));
    if (hasAny(['marketing', 'sales', 'copy', 'campaign', 'growth', 'narrative', 'deck', 'outreach', 'social'])) {
      return 'marketing';
    }
    if (hasAny(['architecture', 'decompose', 'system', 'rfc', 'blueprint', 'roadmap', 'value'])) {
      return 'architecture';
    }
    if (hasAny(['ops', 'devops', 'infra', 'deploy', 'ci', 'cd', 'runbook', 'docs', 'documentation', 'release', 'progress'])) {
      return 'ops-docs';
    }
    if (hasAny(['security', 'audit', 'privacy', 'crypto', 'vuln', 'rbac', 'pentest', 'redteam'])) {
      return 'security';
    }
    if (hasAny(['ux', 'ui', 'a11y', 'design', 'css', 'layout', 'visual', 'polish'])) {
      return 'ui-ux';
    }
    if (hasAny(['research', 'support', 'metrics', 'analytics', 'triage', 'investigate', 'spike'])) {
      return 'research';
    }
  }

  return 'custom';
}

/**
 * Compute privacy-safe 16-char lowercase hex SHA-256 prefix of the canonical
 * workspace root. NEVER returns or persists raw filesystem paths.
 */
function computeWorkspaceHash(cwdPath) {
  if (typeof cwdPath !== 'string' || !cwdPath.trim() || cwdPath.includes('\0')) {
    return '';
  }
  const resolved = path.resolve(cwdPath.trim());
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

function normalizeWorkspaceHash(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !WORKSPACE_HASH_RE.test(trimmed)) return '';
  return trimmed.slice(0, 16);
}

function normalizeRunSource(rawSource, notesMeta, strict = false) {
  if (rawSource !== undefined && rawSource !== null && String(rawSource).trim() !== '') {
    const cleaned = sanitizeShort(rawSource, 32).toLowerCase();
    if (cleaned === 'crew-bench') return 'benchmark';
    if (VALID_RUN_SOURCE_SET.has(cleaned)) return cleaned;
    if (strict) {
      throw new Error(`Invalid run_source '${rawSource}' (expected: ${VALID_RUN_SOURCES.join(', ')})`);
    }
  }
  const noteSrc = notesMeta && notesMeta.kv && typeof notesMeta.kv.source === 'string'
    ? notesMeta.kv.source.trim().toLowerCase()
    : '';
  if (noteSrc) {
    if (noteSrc === 'crew-bench' || noteSrc === 'benchmark') return 'benchmark';
    if (VALID_RUN_SOURCE_SET.has(noteSrc)) return noteSrc;
  }
  return 'benchmark';
}

function buildLiveFlashmobRunId(workspaceHash, flashmobSlug, sliceHandle = null) {
  const wh = normalizeWorkspaceHash(workspaceHash) || '0000000000000000';
  const slug = sanitizeShort(flashmobSlug || 'flashmob', 48).toLowerCase().replace(/\s+/g, '-');
  if (sliceHandle && String(sliceHandle).trim()) {
    const handle = sanitizeShort(sliceHandle, 48).toLowerCase().replace(/\s+/g, '-');
    return `live-fm:${wh}:${slug}:${handle}`;
  }
  return `live-fm:${wh}:${slug}`;
}

function buildLiveSessionRunId(sessionKey) {
  const cleanKey = sanitizeShort(sessionKey || 'session', 120).replace(/\s+/g, '_');
  return `live-sess:${cleanKey}`;
}

function classifyRunOutcome({
  rawSuccess,
  rawOutcome,
  rawTimedOut,
  rawFailureReason,
  rawExitCode,
  checksPassed,
  checksTotal,
  notesMeta,
}) {
  const kv = (notesMeta && notesMeta.kv) || {};
  let exitCode = null;
  if (rawExitCode !== undefined && rawExitCode !== null && String(rawExitCode).trim() !== '') {
    const n = Number.parseInt(String(rawExitCode), 10);
    if (Number.isInteger(n)) exitCode = n;
  } else if (kv.exit !== undefined) {
    const n = Number.parseInt(kv.exit, 10);
    if (Number.isInteger(n)) exitCode = n;
  }

  const normalizedRawOutcome = typeof rawOutcome === 'string' && rawOutcome.trim()
    ? rawOutcome.trim().toLowerCase()
    : '';
  const timedOut = Boolean(rawTimedOut)
    || normalizedRawOutcome === 'timeout'
    || exitCode === 143
    || exitCode === 124
    || Boolean(notesMeta && notesMeta.hasTimeoutToken);

  let outcome;
  let success;
  if (timedOut) {
    outcome = 'timeout';
    success = false;
  } else if (normalizedRawOutcome && VALID_OUTCOME_SET.has(normalizedRawOutcome)) {
    outcome = normalizedRawOutcome;
    success = outcome === 'passed';
  } else if (rawSuccess) {
    outcome = 'passed';
    success = true;
  } else if (
    exitCode !== null &&
    exitCode !== 0 &&
    (kv.turns === '0' || checksTotal === 0)
  ) {
    outcome = 'error';
    success = false;
  } else {
    outcome = 'failed';
    success = false;
  }

  let failureReason = '';
  if (outcome !== 'passed' && outcome !== 'in_progress') {
    const explicitReason = sanitizeShort(rawFailureReason || '', 120);
    if (explicitReason) {
      failureReason = explicitReason;
    } else if (outcome === 'timeout') {
      failureReason = exitCode !== null ? `timeout (exit=${exitCode})` : 'timeout';
    } else if (outcome === 'error') {
      failureReason = exitCode !== null ? `harness_error (exit=${exitCode})` : 'harness_error';
    } else if (kv.boardpassed === 'false') {
      failureReason = 'board_gate_failed';
    } else if (kv.approvals === '0') {
      failureReason = 'unapproved';
    } else if (checksTotal > 0 && checksPassed < checksTotal) {
      failureReason = 'checks_failed';
    } else {
      failureReason = 'failed';
    }
  }

  return { outcome, success, timedOut, failureReason };
}

function detectRubberStampMiss(raw, notesMeta, outcome, timedOut, rejections, failureReason) {
  if (raw && (raw.rubberStampMiss === true || raw.rubber_stamp_miss === true)) {
    return true;
  }
  const kv = (notesMeta && notesMeta.kv) || {};
  if (
    kv.rubberstampmiss === 'true' ||
    kv.rubberstampmiss === '1' ||
    kv.rubber_stamp_miss === 'true' ||
    kv.rubber_stamp_miss === '1' ||
    kv.seededdefectmissed === 'true' ||
    kv.seededdefectmissed === '1' ||
    kv.seeded_defect_missed === 'true' ||
    kv.seeded_defect_missed === '1' ||
    Number(kv.rubberstampmisses || kv.rubber_stamp_misses || 0) > 0
  ) {
    return true;
  }
  const fr = String(failureReason || '').toLowerCase();
  if (fr === 'rubber_stamp_miss' || fr.includes('rubber_stamp') || fr.includes('rubber-stamp')) {
    return true;
  }
  if (
    outcome === 'failed' &&
    !timedOut &&
    Number(rejections || 0) === 0 &&
    Number(kv.approvals || 0) > 0
  ) {
    return true;
  }
  return false;
}

function normalizeMicroSparkTelemetryFields(raw, { strict = true } = {}) {
  const nested = raw && raw.microSpark && typeof raw.microSpark === 'object' && !Array.isArray(raw.microSpark)
    ? raw.microSpark
    : null;

  const rawMode = raw.microSparkMode !== undefined
    ? raw.microSparkMode
    : (raw.micro_spark_mode !== undefined ? raw.micro_spark_mode : (nested ? nested.mode : undefined));
  let microSparkMode = null;
  if (rawMode !== undefined && rawMode !== null) {
    if (typeof rawMode === 'string' && VALID_MICRO_SPARK_MODE_SET.has(rawMode.trim().toLowerCase())) {
      microSparkMode = rawMode.trim().toLowerCase();
    } else if (strict) {
      throw new Error(`Invalid microSparkMode '${rawMode}' (expected: off, auto, on, or null)`);
    }
  }

  const rawActive = raw.microSparkActive !== undefined
    ? raw.microSparkActive
    : (raw.micro_spark_active !== undefined ? raw.micro_spark_active : (nested ? nested.active : undefined));
  let microSparkActive = null;
  if (rawActive !== undefined && rawActive !== null) {
    if (typeof rawActive === 'boolean') {
      microSparkActive = rawActive;
    } else if (rawActive === 0 || rawActive === 1) {
      microSparkActive = rawActive === 1;
    } else if (typeof rawActive === 'string') {
      const lower = rawActive.trim().toLowerCase();
      if (lower === 'true' || lower === '1') {
        microSparkActive = true;
      } else if (lower === 'false' || lower === '0') {
        microSparkActive = false;
      } else if (strict) {
        throw new Error(`Invalid microSparkActive '${rawActive}' (expected boolean true/false, 1/0, or null)`);
      }
    } else if (strict) {
      throw new Error(`Invalid microSparkActive '${rawActive}' (expected boolean true/false, 1/0, or null)`);
    }
  }

  const rawStage = raw.microSparkTriggerStage !== undefined
    ? raw.microSparkTriggerStage
    : (raw.micro_spark_trigger_stage !== undefined
      ? raw.micro_spark_trigger_stage
      : (nested ? nested.triggerStage : undefined));
  let microSparkTriggerStage = null;
  if (rawStage !== undefined && rawStage !== null) {
    if (typeof rawStage === 'string' && !rawStage.includes('\0') && SAFE_SPARK_STAGE_RE.test(rawStage.trim().toLowerCase())) {
      microSparkTriggerStage = rawStage.trim().toLowerCase();
    } else if (strict) {
      throw new Error(`Invalid microSparkTriggerStage '${rawStage}' (expected lowercase slug <= 64 chars or null)`);
    }
  }

  const rawCount = raw.sparkHypothesesCount !== undefined
    ? raw.sparkHypothesesCount
    : raw.spark_hypotheses_count;
  let sparkHypothesesCount = null;
  if (rawCount !== undefined && rawCount !== null) {
    if (typeof rawCount === 'number') {
      if (Number.isSafeInteger(rawCount) && rawCount >= 0 && rawCount <= 100000) {
        sparkHypothesesCount = rawCount;
      } else if (strict) {
        throw new Error(`Invalid sparkHypothesesCount '${rawCount}' (expected integer in 0..100000 or null)`);
      }
    } else if (typeof rawCount === 'string') {
      const trimmed = rawCount.trim();
      const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
      if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 100000) {
        sparkHypothesesCount = parsed;
      } else if (strict) {
        throw new Error(`Invalid sparkHypothesesCount '${rawCount}' (expected integer in 0..100000 or null)`);
      }
    } else if (strict) {
      throw new Error(`Invalid sparkHypothesesCount '${rawCount}' (expected integer in 0..100000 or null)`);
    }
  }

  return {
    microSparkMode,
    microSparkActive,
    microSparkTriggerStage,
    sparkHypothesesCount,
  };
}

function isForgedLowerSlugSeg(str, minLen, maxLen, allowDigitStart = false) {
  if (typeof str !== 'string' || str.length < minLen || str.length > maxLen) return false;
  const first = str.charCodeAt(0);
  const last = str.charCodeAt(str.length - 1);
  const startOk = (first >= 97 && first <= 122) || (allowDigitStart && first >= 48 && first <= 57);
  const endOk = (last >= 97 && last <= 122) || (last >= 48 && last <= 57);
  if (!startOk || !endOk) return false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) return false;
  }
  return true;
}

function normalizeForgedDomainSlug(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || hasControlChars(trimmed)) return null;
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== trimmed.lastIndexOf('.')) return null;
  const category = trimmed.slice(0, dotIdx);
  const specialty = trimmed.slice(dotIdx + 1);
  if (!isForgedLowerSlugSeg(category, 2, 28, false) || !isForgedLowerSlugSeg(specialty, 2, 34, true)) {
    return null;
  }
  return `${category}.${specialty}`;
}

const FORGED_BUILTIN_HUD_CODE_SET = new Set([
  'HH', 'RM', 'PH', 'NB', 'HP', 'EL', 'TF', 'CP',
  'IS', 'RL', 'ST', 'CC', 'UC', 'MU', 'DM', 'PM', 'FM',
]);

function normalizeForgedAgentId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (
    !id ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    hasControlChars(id) ||
    !slugOk(id) ||
    id === '__proto__' ||
    id === 'constructor' ||
    id === 'prototype'
  ) {
    return null;
  }
  if (
    FORGED_RESERVED_ID_SET.has(id) ||
    id.startsWith('verifier-') ||
    KNOWN_PERSONA_IDS.has(id) ||
    FORGED_BUILTIN_LANE_SET.has(id) ||
    FORGED_BUILTIN_CHECKER_SET.has(id) ||
    FORGED_BUILTIN_HUD_CODE_SET.has(id.toUpperCase())
  ) {
    return null;
  }
  for (const officialId of KNOWN_PERSONA_IDS) {
    if (id.startsWith(`${officialId}-`) || id.startsWith(`${officialId}_`)) {
      return null;
    }
  }
  for (const checkerTok of FORGED_BUILTIN_CHECKER_SET) {
    if (id === checkerTok || id.startsWith(`${checkerTok}-`)) {
      return null;
    }
  }
  return id;
}

function normalizeCoarseToolGapTag(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!isForgedLowerSlugSeg(s, 2, 48, true)) return null;
  return s;
}

function normalizeForgedTelemetryFields(raw, { strict = true } = {}) {
  const nested = raw && raw.forged && typeof raw.forged === 'object' && !Array.isArray(raw.forged)
    ? raw.forged
    : null;

  const rawDomain = raw.forgedDomain !== undefined
    ? raw.forgedDomain
    : (raw.forged_domain !== undefined ? raw.forged_domain : (nested ? nested.domain : undefined));
  let forgedDomain = null;
  if (rawDomain !== undefined && rawDomain !== null) {
    const normDomain = normalizeForgedDomainSlug(rawDomain);
    if (normDomain) {
      forgedDomain = normDomain;
    } else if (strict) {
      throw new Error(`Invalid forgedDomain '${String(rawDomain)}' (expected <category>.<specialty> lowercase slug <= 64 chars or null)`);
    }
  }

  const rawArchetype = raw.forgedArchetype !== undefined
    ? raw.forgedArchetype
    : (raw.forged_archetype !== undefined ? raw.forged_archetype : (nested ? nested.archetype : undefined));
  let forgedArchetype = null;
  if (rawArchetype !== undefined && rawArchetype !== null) {
    const cleanArch = typeof rawArchetype === 'string' ? rawArchetype.trim().toLowerCase() : '';
    if (cleanArch && VALID_FORGED_ARCHETYPE_SET.has(cleanArch)) {
      forgedArchetype = cleanArch;
    } else if (strict) {
      throw new Error(`Invalid forgedArchetype '${String(rawArchetype)}' (expected: ${VALID_FORGED_ARCHETYPES.join(', ')}, or null)`);
    }
  }

  const rawTooling = raw.forgedToolingNeed !== undefined
    ? raw.forgedToolingNeed
    : (raw.forged_tooling_need !== undefined
      ? raw.forged_tooling_need
      : (nested ? (nested.toolingNeed !== undefined ? nested.toolingNeed : nested.tooling_need) : undefined));
  let forgedToolingNeed = null;
  if (rawTooling !== undefined && rawTooling !== null) {
    const cleanTooling = typeof rawTooling === 'string' ? rawTooling.trim().toLowerCase() : '';
    if (cleanTooling && VALID_FORGED_TOOLING_NEED_SET.has(cleanTooling)) {
      forgedToolingNeed = cleanTooling;
    } else if (strict) {
      throw new Error(`Invalid forgedToolingNeed '${String(rawTooling)}' (expected: ${VALID_FORGED_TOOLING_NEEDS.join(', ')}, or null)`);
    }
  }

  const rawAgentId = raw.forgedAgentId !== undefined
    ? raw.forgedAgentId
    : (raw.forged_agent_id !== undefined
      ? raw.forged_agent_id
      : (nested ? (nested.agentId !== undefined ? nested.agentId : (nested.agent_id !== undefined ? nested.agent_id : nested.id)) : undefined));
  let forgedAgentId = null;
  if (rawAgentId !== undefined && rawAgentId !== null) {
    const normAgentId = normalizeForgedAgentId(rawAgentId);
    if (normAgentId) {
      forgedAgentId = normAgentId;
    } else if (strict) {
      throw new Error(`Invalid forgedAgentId '${String(rawAgentId)}' (expected non-builtin custom agent slug 2..48 chars or null)`);
    }
  }

  const rawToolGaps = raw.forgedToolGaps !== undefined
    ? raw.forgedToolGaps
    : (raw.forged_tool_gaps !== undefined
      ? raw.forged_tool_gaps
      : (nested ? (nested.toolGaps !== undefined ? nested.toolGaps : nested.tool_gaps) : undefined));
  let forgedToolGaps = null;
  if (rawToolGaps !== undefined && rawToolGaps !== null) {
    let listCandidate = null;
    if (Array.isArray(rawToolGaps)) {
      listCandidate = rawToolGaps;
    } else if (typeof rawToolGaps === 'string') {
      const trimmed = rawToolGaps.trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length <= 1024) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            listCandidate = parsed;
          }
        } catch {
          listCandidate = null;
        }
      }
    }
    if (!Array.isArray(listCandidate)) {
      if (strict) {
        throw new Error(`Invalid forgedToolGaps (expected array of <= ${MAX_FORGED_TOOL_GAPS} coarse slug tags, JSON array string, or null)`);
      }
    } else if (listCandidate.length > MAX_FORGED_TOOL_GAPS) {
      if (strict) {
        throw new Error(`Invalid forgedToolGaps count ${listCandidate.length} (max ${MAX_FORGED_TOOL_GAPS} items)`);
      } else {
        const valid = [];
        const seen = new Set();
        for (const item of listCandidate) {
          const normTag = normalizeCoarseToolGapTag(item);
          if (normTag && !seen.has(normTag)) {
            seen.add(normTag);
            valid.push(normTag);
            if (valid.length >= MAX_FORGED_TOOL_GAPS) break;
          }
        }
        forgedToolGaps = valid;
      }
    } else {
      const valid = [];
      const seen = new Set();
      let hadInvalid = false;
      for (const item of listCandidate) {
        const normTag = normalizeCoarseToolGapTag(item);
        if (!normTag) {
          hadInvalid = true;
          if (strict) {
            throw new Error(`Invalid forgedToolGaps entry '${String(item)}' (expected coarse lowercase tag 2..48 chars)`);
          }
          continue;
        }
        if (!seen.has(normTag)) {
          seen.add(normTag);
          valid.push(normTag);
        }
      }
      if (!hadInvalid || !strict) {
        forgedToolGaps = valid;
      }
    }
  }

  return {
    forgedDomain,
    forgedArchetype,
    forgedToolingNeed,
    forgedAgentId,
    forgedToolGaps,
  };
}

function normalizeModelRunInput(raw = {}, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Model run record must be an object');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const resolveFromEnv = opts.resolveFromEnv !== false;

  let notes = sanitizeShort(raw.notes || '', 220);
  let notesMeta = parseNotesMetadata(notes);

  const harness = sanitizeShort(raw.harness || 'unknown', 32).toLowerCase() || 'unknown';
  const identity = parseModelIdentity(raw.modelId || raw.model || raw.model_id || '', harness, {
    env: resolveFromEnv ? (opts.env || null) : null,
    resolvedModel: raw.resolvedModel || raw.resolved_model || raw.harnessModel || raw.harness_model || '',
    notes: notesMeta,
  });
  const modelVersion = normalizeModelVersion(raw.modelVersion ?? raw.model_version, identity.modelId);
  const modelFallback = raw.modelFallback !== undefined || raw.model_fallback !== undefined
    ? (Boolean(raw.modelFallback ?? raw.model_fallback) && isFallbackModelId(identity.modelId))
    : Boolean(identity.modelFallback);

  const nonNegInt = (v, fallback = 0) => {
    if (v === null || v === undefined || v === '') return fallback;
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const nonNegFloat = (v, fallback = 0) => {
    if (v === null || v === undefined || v === '') return fallback;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const sliceCount = Math.max(1, nonNegInt(raw.sliceCount ?? raw.slice_count, 1));
  const taskLabel = sanitizeShort(
    raw.taskLabel ?? raw.task_label ?? notesMeta.kv.taskid ?? notesMeta.kv.scenario ?? '',
    64
  );
  const benchmarkId = sanitizeShort(
    raw.benchmarkId ?? raw.benchmark_id ?? notesMeta.kv.runid ?? notesMeta.kv.benchmark ?? '',
    64
  );
  const personaId = extractPersonaIdFromMeta(raw.personaId ?? raw.persona_id ?? raw.persona ?? '', notesMeta);
  const lane = sanitizeShort(raw.lane ?? notesMeta.kv.lane ?? '', 32).toLowerCase();

  const rawTaskType = String(raw.taskType || raw.task_type || 'custom').trim().toLowerCase();
  const taskType = inferTaskType({ rawTaskType, taskLabel, lane, sliceCount });
  const workDomain = inferWorkDomain({
    rawWorkDomain: raw.workDomain ?? raw.work_domain ?? notesMeta.kv.workdomain ?? notesMeta.kv.work_domain ?? notesMeta.kv.domain ?? '',
    personaId,
    lane,
    taskType,
    taskLabel,
  });

  const rawTopology = String(raw.topology || 'single-freehand').trim().toLowerCase();
  if (!VALID_TOPOLOGY_SET.has(rawTopology)) {
    throw new Error(`Invalid topology '${raw.topology}' (expected: ${VALID_TOPOLOGIES.join(', ')})`);
  }

  const rawPw = String(raw.promptWeight || raw.prompt_weight || 'lean').trim().toLowerCase();
  const promptWeight = VALID_PROMPT_WEIGHT_SET.has(rawPw) ? rawPw : 'lean';

  const checksPassed = nonNegInt(raw.checksPassed ?? raw.checks_passed, 0);
  const checksTotal = nonNegInt(raw.checksTotal ?? raw.checks_total, 0);
  const retries = nonNegInt(raw.retries, 0);
  const rejections = nonNegInt(raw.rejections, 0);

  const classified = classifyRunOutcome({
    rawSuccess: Boolean(raw.success),
    rawOutcome: raw.outcome,
    rawTimedOut: raw.timedOut ?? raw.timed_out,
    rawFailureReason: raw.failureReason ?? raw.failure_reason,
    rawExitCode: raw.exitCode ?? raw.exit_code,
    checksPassed,
    checksTotal,
    notesMeta,
  });
  const { outcome, success, timedOut, failureReason } = classified;
  const rubberStampMiss = detectRubberStampMiss(
    raw,
    notesMeta,
    outcome,
    timedOut,
    rejections,
    failureReason
  );
  if (
    rubberStampMiss &&
    notesMeta.kv.rubber_stamp_miss !== '1' &&
    notesMeta.kv.rubberstampmiss !== '1' &&
    notesMeta.kv.rubber_stamp_miss !== 'true' &&
    notesMeta.kv.rubberstampmiss !== 'true'
  ) {
    notes = sanitizeShort(notes ? `rubber_stamp_miss=1 ${notes}` : 'rubber_stamp_miss=1', 220);
    notesMeta = parseNotesMetadata(notes);
  }

  const firstPass = !success
    ? false
    : (raw.firstPass !== undefined || raw.first_pass !== undefined
      ? Boolean(raw.firstPass ?? raw.first_pass)
      : (retries === 0 && rejections === 0));

  const computedScore = checksTotal > 0
    ? Math.round((checksPassed / checksTotal) * 10000) / 100
    : (success ? 100 : 0);
  const score = Math.min(100, Math.max(0, raw.score !== undefined && raw.score !== null ? nonNegFloat(raw.score, computedScore) : computedScore));

  // Honest VVU accounting: failed, timed-out, or errored runs never earn VVUs.
  const rawVvu = Math.round(nonNegFloat(raw.vvu, 0) * 100) / 100;
  const vvu = success && outcome === 'passed' && !timedOut ? rawVvu : 0;

  const inputTokens = nonNegInt(raw.inputTokens ?? raw.input_tokens, 0);
  const outputTokens = nonNegInt(raw.outputTokens ?? raw.output_tokens, 0);
  const cachedTokens = nonNegInt(raw.cachedTokens ?? raw.cached_tokens, 0);
  const rawTokensSum = inputTokens + outputTokens + cachedTokens;
  const tokensKnown = raw.tokensKnown !== undefined || raw.tokens_known !== undefined
    ? (Boolean(raw.tokensKnown ?? raw.tokens_known) || rawTokensSum > 0)
    : rawTokensSum > 0;

  const rawCostProvided = raw.costUsd !== undefined ? raw.costUsd : raw.cost_usd;
  const parsedCost = rawCostProvided === null || rawCostProvided === undefined || rawCostProvided === ''
    ? null
    : Math.round(nonNegFloat(rawCostProvided, 0) * 10000) / 10000;

  let pricingKnown;
  if (raw.pricingKnown !== undefined || raw.pricing_known !== undefined) {
    pricingKnown = Boolean(raw.pricingKnown ?? raw.pricing_known);
  } else if (parsedCost === null) {
    pricingKnown = false;
  } else if (parsedCost > 0) {
    pricingKnown = true;
  } else if (identity.provider === 'local' && tokensKnown) {
    pricingKnown = true;
  } else {
    pricingKnown = false;
  }
  const costUsd = pricingKnown ? (parsedCost ?? 0) : null;

  const rawRunSource = raw.runSource !== undefined ? raw.runSource : (raw.run_source !== undefined ? raw.run_source : raw.source);
  const runSource = normalizeRunSource(rawRunSource, notesMeta, Boolean(opts.strictRunSource));
  const rawWorkspaceHash = raw.workspaceHash !== undefined
    ? raw.workspaceHash
    : (raw.workspace_hash !== undefined ? raw.workspace_hash : notesMeta.kv.workspace);
  const workspaceHash = normalizeWorkspaceHash(rawWorkspaceHash);
  const {
    microSparkMode,
    microSparkActive,
    microSparkTriggerStage,
    sparkHypothesesCount,
  } = normalizeMicroSparkTelemetryFields(raw, { strict: opts.strictMicroSpark !== false });
  const {
    forgedDomain,
    forgedArchetype,
    forgedToolingNeed,
    forgedAgentId,
    forgedToolGaps,
  } = normalizeForgedTelemetryFields(raw, { strict: opts.strictForged !== false });

  const recordedAt = typeof (raw.recordedAt || raw.recorded_at) === 'string' && (raw.recordedAt || raw.recorded_at).trim()
    ? String(raw.recordedAt || raw.recorded_at).trim()
    : new Date().toISOString();
  const runId = typeof (raw.runId || raw.run_id) === 'string' && (raw.runId || raw.run_id).trim()
    ? sanitizeShort(raw.runId || raw.run_id, 160)
    : `mr-${crypto.createHash('sha256').update(`${recordedAt}:${identity.modelId}:${harness}:${taskType}:${rawTopology}:${Math.random()}`).digest('hex').slice(0, 14)}`;

  return {
    runId,
    recordedAt,
    modelId: identity.modelId,
    modelFamily: identity.modelFamily,
    modelVersion,
    modelFallback,
    provider: identity.provider,
    tier: identity.tier,
    harness,
    taskType,
    workDomain,
    runSource,
    workspaceHash,
    taskLabel,
    benchmarkId,
    personaId,
    lane,
    topology: rawTopology,
    promptWeight,
    sliceCount,
    success,
    firstPass,
    outcome,
    timedOut,
    failureReason,
    score,
    checksPassed,
    checksTotal,
    vvu,
    retries,
    rejections,
    wallClockMs: nonNegInt(raw.wallClockMs ?? raw.wall_clock_ms, 0),
    inputTokens,
    outputTokens,
    cachedTokens,
    tokensKnown,
    costUsd,
    pricingKnown,
    microSparkMode,
    microSparkActive,
    microSparkTriggerStage,
    sparkHypothesesCount,
    forgedDomain,
    forgedArchetype,
    forgedToolingNeed,
    forgedAgentId,
    forgedToolGaps,
    ...(rubberStampMiss ? { rubberStampMiss: true } : {}),
    notes,
  };
}

function sqliteRowToRawInput(r, hasExtendedColumns = true) {
  return {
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
    costUsd: hasExtendedColumns && r.pricing_known === 0 && Number(r.cost_usd) === 0 ? null : r.cost_usd,
    pricingKnown: hasExtendedColumns && r.pricing_known !== undefined ? Boolean(r.pricing_known) : undefined,
    tokensKnown: hasExtendedColumns && r.tokens_known !== undefined ? Boolean(r.tokens_known) : undefined,
    outcome: hasExtendedColumns && r.outcome ? r.outcome : undefined,
    timedOut: hasExtendedColumns && r.timed_out !== undefined ? Boolean(r.timed_out) : undefined,
    failureReason: hasExtendedColumns && r.failure_reason ? r.failure_reason : undefined,
    taskLabel: hasExtendedColumns && r.task_label ? r.task_label : undefined,
    benchmarkId: hasExtendedColumns && r.benchmark_id ? r.benchmark_id : undefined,
    personaId: hasExtendedColumns && r.persona_id ? r.persona_id : undefined,
    lane: hasExtendedColumns && r.lane ? r.lane : undefined,
    modelFallback: hasExtendedColumns && r.model_fallback !== undefined ? Boolean(r.model_fallback) : undefined,
    workDomain: hasExtendedColumns && r.work_domain ? r.work_domain : undefined,
    runSource: hasExtendedColumns && r.run_source ? r.run_source : undefined,
    workspaceHash: hasExtendedColumns && r.workspace_hash !== undefined ? r.workspace_hash : undefined,
    microSparkMode: r.micro_spark_mode !== undefined ? r.micro_spark_mode : null,
    microSparkActive: r.micro_spark_active !== undefined ? r.micro_spark_active : null,
    microSparkTriggerStage: r.micro_spark_trigger_stage !== undefined ? r.micro_spark_trigger_stage : null,
    sparkHypothesesCount: r.spark_hypotheses_count !== undefined ? r.spark_hypotheses_count : null,
    forgedDomain: r.forged_domain !== undefined ? r.forged_domain : null,
    forgedArchetype: r.forged_archetype !== undefined ? r.forged_archetype : null,
    forgedToolingNeed: r.forged_tooling_need !== undefined ? r.forged_tooling_need : null,
    forgedAgentId: r.forged_agent_id !== undefined ? r.forged_agent_id : null,
    forgedToolGaps: r.forged_tool_gaps !== undefined ? r.forged_tool_gaps : null,
    notes: r.notes || '',
  };
}

function migrateModelRunsTable(db) {
  const cols = db.prepare('PRAGMA table_info(model_runs)').all();
  const existing = new Set(cols.map((c) => c.name));
  const addedCols = new Set();
  for (const col of MODEL_RUNS_MIGRATION_COLUMNS) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE model_runs ADD COLUMN ${col.name} ${col.ddl};`);
      addedCols.add(col.name);
    }
  }
  db.exec(MODEL_RUNS_POST_MIGRATION_INDEXES);

  // Idempotent canonical backfill: only writes rows whose normalized fields differ.
  const rows = db.prepare('SELECT * FROM model_runs').all();
  if (rows.length === 0) return;

  const updates = [];
  for (const r of rows) {
    const rawInput = sqliteRowToRawInput(r, true);
    // Only let normalizeModelRunInput re-derive fields whose columns were just added.
    if (addedCols.has('pricing_known')) {
      rawInput.pricingKnown = undefined;
      rawInput.costUsd = r.cost_usd;
    }
    if (addedCols.has('tokens_known')) rawInput.tokensKnown = undefined;
    if (addedCols.has('outcome')) rawInput.outcome = undefined;
    if (addedCols.has('timed_out')) rawInput.timedOut = undefined;
    if (addedCols.has('failure_reason')) rawInput.failureReason = undefined;
    if (addedCols.has('model_fallback')) rawInput.modelFallback = undefined;
    if (addedCols.has('work_domain')) rawInput.workDomain = undefined;
    if (addedCols.has('run_source')) rawInput.runSource = undefined;
    if (addedCols.has('workspace_hash')) rawInput.workspaceHash = undefined;

    const norm = normalizeModelRunInput(rawInput, {
      resolveFromEnv: false,
      strictMicroSpark: false,
      strictForged: false,
    });
    const normCostDb = norm.pricingKnown ? (norm.costUsd ?? 0) : 0;
    const normSuccess = norm.success ? 1 : 0;
    const normFirstPass = norm.firstPass ? 1 : 0;
    const normPricingKnown = norm.pricingKnown ? 1 : 0;
    const normTokensKnown = norm.tokensKnown ? 1 : 0;
    const normTimedOut = norm.timedOut ? 1 : 0;
    const normFallback = norm.modelFallback ? 1 : 0;
    const normSparkActiveDb =
      norm.microSparkActive === null ? null : (norm.microSparkActive ? 1 : 0);
    const normForgedToolGapsDb =
      norm.forgedToolGaps === null ? null : JSON.stringify(norm.forgedToolGaps);

    const needsUpdate =
      r.model_id !== norm.modelId ||
      r.model_family !== norm.modelFamily ||
      r.model_version !== norm.modelVersion ||
      r.provider !== norm.provider ||
      r.tier !== norm.tier ||
      r.task_type !== norm.taskType ||
      r.success !== normSuccess ||
      r.first_pass !== normFirstPass ||
      Number(r.vvu) !== norm.vvu ||
      Number(r.cost_usd) !== normCostDb ||
      r.pricing_known !== normPricingKnown ||
      r.tokens_known !== normTokensKnown ||
      r.outcome !== norm.outcome ||
      r.timed_out !== normTimedOut ||
      r.failure_reason !== norm.failureReason ||
      r.task_label !== norm.taskLabel ||
      r.benchmark_id !== norm.benchmarkId ||
      r.persona_id !== norm.personaId ||
      r.lane !== norm.lane ||
      r.model_fallback !== normFallback ||
      r.work_domain !== norm.workDomain ||
      r.run_source !== norm.runSource ||
      r.workspace_hash !== norm.workspaceHash ||
      (r.micro_spark_mode ?? null) !== norm.microSparkMode ||
      (r.micro_spark_active ?? null) !== normSparkActiveDb ||
      (r.micro_spark_trigger_stage ?? null) !== norm.microSparkTriggerStage ||
      (r.spark_hypotheses_count ?? null) !== norm.sparkHypothesesCount ||
      (r.forged_domain ?? null) !== norm.forgedDomain ||
      (r.forged_archetype ?? null) !== norm.forgedArchetype ||
      (r.forged_tooling_need ?? null) !== norm.forgedToolingNeed ||
      (r.forged_agent_id ?? null) !== norm.forgedAgentId ||
      (r.forged_tool_gaps ?? null) !== normForgedToolGapsDb;

    if (needsUpdate) {
      updates.push({
        runId: r.run_id,
        modelId: norm.modelId,
        modelFamily: norm.modelFamily,
        modelVersion: norm.modelVersion,
        provider: norm.provider,
        tier: norm.tier,
        taskType: norm.taskType,
        success: normSuccess,
        firstPass: normFirstPass,
        vvu: norm.vvu,
        costUsd: normCostDb,
        pricingKnown: normPricingKnown,
        tokensKnown: normTokensKnown,
        outcome: norm.outcome,
        timedOut: normTimedOut,
        failureReason: norm.failureReason,
        taskLabel: norm.taskLabel,
        benchmarkId: norm.benchmarkId,
        personaId: norm.personaId,
        lane: norm.lane,
        modelFallback: normFallback,
        workDomain: norm.workDomain,
        runSource: norm.runSource,
        workspaceHash: norm.workspaceHash,
        microSparkMode: norm.microSparkMode,
        microSparkActive: normSparkActiveDb,
        microSparkTriggerStage: norm.microSparkTriggerStage,
        sparkHypothesesCount: norm.sparkHypothesesCount,
        forgedDomain: norm.forgedDomain,
        forgedArchetype: norm.forgedArchetype,
        forgedToolingNeed: norm.forgedToolingNeed,
        forgedAgentId: norm.forgedAgentId,
        forgedToolGaps: normForgedToolGapsDb,
      });
    }
  }

  if (updates.length === 0) return;

  const stmt = db.prepare(`
    UPDATE model_runs SET
      model_id = ?,
      model_family = ?,
      model_version = ?,
      provider = ?,
      tier = ?,
      task_type = ?,
      success = ?,
      first_pass = ?,
      vvu = ?,
      cost_usd = ?,
      pricing_known = ?,
      tokens_known = ?,
      outcome = ?,
      timed_out = ?,
      failure_reason = ?,
      task_label = ?,
      benchmark_id = ?,
      persona_id = ?,
      lane = ?,
      model_fallback = ?,
      work_domain = ?,
      run_source = ?,
      workspace_hash = ?,
      micro_spark_mode = ?,
      micro_spark_active = ?,
      micro_spark_trigger_stage = ?,
      spark_hypotheses_count = ?,
      forged_domain = ?,
      forged_archetype = ?,
      forged_tooling_need = ?,
      forged_agent_id = ?,
      forged_tool_gaps = ?
    WHERE run_id = ?
  `);

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const u of updates) {
      stmt.run(
        u.modelId, u.modelFamily, u.modelVersion, u.provider, u.tier,
        u.taskType, u.success, u.firstPass, u.vvu, u.costUsd,
        u.pricingKnown, u.tokensKnown, u.outcome, u.timedOut, u.failureReason,
        u.taskLabel, u.benchmarkId, u.personaId, u.lane, u.modelFallback,
        u.workDomain, u.runSource, u.workspaceHash,
        u.microSparkMode, u.microSparkActive, u.microSparkTriggerStage, u.sparkHypothesesCount,
        u.forgedDomain, u.forgedArchetype, u.forgedToolingNeed, u.forgedAgentId, u.forgedToolGaps,
        u.runId
      );
    }
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

function openRunsSqlite(sqlitePath, env, options = {}) {
  const sqlite = getNodeSqlite();
  if (!sqlite) return null;
  const readOnly = Boolean(options && options.readOnly);
  const dir = path.dirname(sqlitePath);
  const stopDir = readOnly ? resolveStopDir(path.dirname(dir), env) : ensureSafeDir(dir, 'telemetry dir', env);
  assertNoAncestorSymlinks(sqlitePath, 'crew-hq.sqlite', stopDir);
  assertNotSymlinkIfExists(sqlitePath, 'crew-hq.sqlite');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assertNotSymlinkIfExists(`${sqlitePath}${suffix}`, `crew-hq.sqlite${suffix}`);
  }
  if (readOnly) {
    const db = new sqlite.DatabaseSync(sqlitePath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }
  const db = new sqlite.DatabaseSync(sqlitePath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(MODEL_RUNS_DDL);
  migrateModelRunsTable(db);
  try {
    if (process.platform !== 'win32') fs.chmodSync(sqlitePath, 0o600);
  } catch {
    // ignore
  }
  return db;
}

function recordModelRun(runInput, options = {}) {
  const env = options.env || process.env;
  const rec = normalizeModelRunInput(runInput, {
    env,
    resolveFromEnv: true,
    strictRunSource: Boolean(options.strictRunSource),
    strictForged: options.strictForged !== false,
  });
  const { telemetryDir, sqlitePath, jsonPath } = resolveRunsStoragePaths(env, options.telemetryDir || null);
  const db = openRunsSqlite(sqlitePath, env);
  if (db) {
    try {
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO model_runs (
          run_id, recorded_at, model_id, model_family, model_version, provider, tier,
          harness, task_type, topology, prompt_weight, slice_count, success, first_pass,
          score, checks_passed, checks_total, vvu, retries, rejections, wall_clock_ms,
          input_tokens, output_tokens, cached_tokens, cost_usd, notes,
          pricing_known, tokens_known, outcome, timed_out, failure_reason,
          task_label, benchmark_id, persona_id, lane, model_fallback, work_domain,
          run_source, workspace_hash,
          micro_spark_mode, micro_spark_active, micro_spark_trigger_stage, spark_hypotheses_count,
          forged_domain, forged_archetype, forged_tooling_need, forged_agent_id, forged_tool_gaps
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        rec.runId, rec.recordedAt, rec.modelId, rec.modelFamily, rec.modelVersion,
        rec.provider, rec.tier, rec.harness, rec.taskType, rec.topology, rec.promptWeight,
        rec.sliceCount, rec.success ? 1 : 0, rec.firstPass ? 1 : 0, rec.score,
        rec.checksPassed, rec.checksTotal, rec.vvu, rec.retries, rec.rejections,
        rec.wallClockMs, rec.inputTokens, rec.outputTokens, rec.cachedTokens,
        rec.pricingKnown ? (rec.costUsd ?? 0) : 0, rec.notes,
        rec.pricingKnown ? 1 : 0, rec.tokensKnown ? 1 : 0, rec.outcome,
        rec.timedOut ? 1 : 0, rec.failureReason, rec.taskLabel, rec.benchmarkId,
        rec.personaId, rec.lane, rec.modelFallback ? 1 : 0, rec.workDomain,
        rec.runSource, rec.workspaceHash,
        rec.microSparkMode,
        rec.microSparkActive === null ? null : (rec.microSparkActive ? 1 : 0),
        rec.microSparkTriggerStage,
        rec.sparkHypothesesCount,
        rec.forgedDomain,
        rec.forgedArchetype,
        rec.forgedToolingNeed,
        rec.forgedAgentId,
        rec.forgedToolGaps === null ? null : JSON.stringify(rec.forgedToolGaps)
      );
      return { ok: true, backend: 'node:sqlite', run: rec };
    } finally {
      db.close();
    }
  }

  // Atomic JSON fallback when node:sqlite is unavailable
  const stopDir = ensureSafeDir(telemetryDir, 'telemetry dir', env);
  assertNoAncestorSymlinks(jsonPath, 'model-runs.json', stopDir);
  return withExclusiveLock(
    jsonPath,
    () => {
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
    },
    { label: 'model-runs.json', stopDir }
  );
}

function getModelRunById(runId, options = {}) {
  if (typeof runId !== 'string' || !runId.trim()) return null;
  const cleanId = sanitizeShort(runId, 160);
  const env = options.env || process.env;
  const { telemetryDir, sqlitePath, jsonPath } = resolveRunsStoragePaths(env, options.telemetryDir || null);
  const sqlite = getNodeSqlite();
  const stopDir = resolveStopDir(path.dirname(telemetryDir), env);
  if (sqlite) {
    assertNoAncestorSymlinks(sqlitePath, 'crew-hq.sqlite', stopDir);
    const st = assertNotSymlinkIfExists(sqlitePath, 'crew-hq.sqlite');
    if (st && st.isFile()) {
      let db = null;
      try {
        db = openRunsSqlite(sqlitePath, env, { readOnly: true });
        if (db) {
          const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='model_runs'").get();
          if (tableCheck) {
            const cols = new Set(db.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name));
            const hasExt = cols.has('pricing_known') && cols.has('outcome');
            const row = db.prepare('SELECT * FROM model_runs WHERE run_id = ?').get(cleanId);
            if (row) {
              return normalizeModelRunInput(sqliteRowToRawInput(row, hasExt), {
                resolveFromEnv: false,
                strictMicroSpark: false,
                strictForged: false,
              });
            }
            return null;
          }
        }
      } catch {
        // Fall through to JSON fallback
      } finally {
        if (db) {
          try { db.close(); } catch {}
        }
      }
    }
  }
  try {
    assertNoAncestorSymlinks(jsonPath, 'model-runs.json', stopDir);
    const st = assertNotSymlinkIfExists(jsonPath, 'model-runs.json');
    if (st && st.isFile()) {
      const parsed = JSON.parse(readRegularFileBounded(jsonPath, MAX_RUNS_JSON_BYTES, 'model-runs.json', stopDir));
      if (parsed && Array.isArray(parsed.runs)) {
        const hit = parsed.runs.find((r) => r && r.runId === cleanId);
        return hit
          ? normalizeModelRunInput(hit, { resolveFromEnv: false, strictMicroSpark: false, strictForged: false })
          : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function listModelRuns(options = {}) {
  const env = options.env || process.env;
  const { telemetryDir, sqlitePath, jsonPath } = resolveRunsStoragePaths(env, options.telemetryDir || null);
  const filterModel = options.model ? String(options.model).trim().toLowerCase() : null;
  const filterTask = options.taskType ? String(options.taskType).trim().toLowerCase() : null;
  const filterTopology = options.topology ? String(options.topology).trim().toLowerCase() : null;
  const filterPersona = options.persona ? String(options.persona).trim().toLowerCase() : null;
  const filterOutcome = options.outcome ? String(options.outcome).trim().toLowerCase() : null;
  const filterWorkDomain = options.workDomain ? normalizeWorkDomainSlug(options.workDomain) : null;
  const rawFilterSource = options.runSource !== undefined ? options.runSource : options.source;
  const filterRunSource = rawFilterSource ? String(rawFilterSource).trim().toLowerCase() : null;
  const filterWorkspaceHash = options.workspaceHash ? normalizeWorkspaceHash(String(options.workspaceHash)) : null;
  const rawFilterSparkMode = options.microSparkMode !== undefined ? options.microSparkMode : options.sparkMode;
  const filterSparkMode = rawFilterSparkMode ? String(rawFilterSparkMode).trim().toLowerCase() : null;
  const rawFilterSparkActive = options.microSparkActive !== undefined ? options.microSparkActive : options.sparkActive;
  const filterSparkActive = typeof rawFilterSparkActive === 'boolean'
    ? rawFilterSparkActive
    : (typeof rawFilterSparkActive === 'string' && ['true', 'false'].includes(rawFilterSparkActive.trim().toLowerCase())
      ? rawFilterSparkActive.trim().toLowerCase() === 'true'
      : null);

  let runs = [];
  let backend = 'none';

  const sqlite = getNodeSqlite();
  const stopDir = resolveStopDir(path.dirname(telemetryDir), env);
  if (sqlite) {
    assertNoAncestorSymlinks(sqlitePath, 'crew-hq.sqlite', stopDir);
    const st = assertNotSymlinkIfExists(sqlitePath, 'crew-hq.sqlite');
    if (st && st.isFile()) {
      let db = null;
      let openedReadOnly = false;
      try {
        db = openRunsSqlite(sqlitePath, env, { readOnly: Boolean(options.readOnly) });
        openedReadOnly = Boolean(options.readOnly);
      } catch (err) {
        if (!options.readOnly) {
          db = openRunsSqlite(sqlitePath, env, { readOnly: true });
          openedReadOnly = true;
        } else {
          throw err;
        }
      }
      if (db) {
        try {
          const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='model_runs'").get();
          if (tableCheck) {
            const cols = new Set(db.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name));
            const hasExt = cols.has('pricing_known') && cols.has('outcome');
            const rows = db.prepare('SELECT * FROM model_runs ORDER BY recorded_at DESC, run_id ASC').all();
            runs = rows.map((r) =>
              normalizeModelRunInput(sqliteRowToRawInput(r, hasExt && !openedReadOnly ? true : hasExt), {
                resolveFromEnv: false,
                strictMicroSpark: false,
                strictForged: false,
              })
            );
            backend = 'node:sqlite';
          }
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
          runs = parsed.runs
            .filter((r) => r && typeof r === 'object')
            .map((r) =>
              normalizeModelRunInput(r, { resolveFromEnv: false, strictMicroSpark: false, strictForged: false })
            );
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
  if (filterPersona) {
    runs = runs.filter((r) => r.personaId === filterPersona);
  }
  if (filterOutcome) {
    runs = runs.filter((r) => r.outcome === filterOutcome);
  }
  if (filterWorkDomain) {
    runs = runs.filter((r) => r.workDomain === filterWorkDomain);
  }
  if (filterRunSource) {
    runs = runs.filter((r) => r.runSource === filterRunSource);
  }
  if (filterWorkspaceHash) {
    runs = runs.filter((r) => r.workspaceHash === filterWorkspaceHash);
  }
  if (filterSparkMode) {
    runs = runs.filter((r) => r.microSparkMode === filterSparkMode);
  }
  if (filterSparkActive !== null) {
    runs = runs.filter((r) => r.microSparkActive === filterSparkActive);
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
  const completedRows = rows.filter((r) => (r.outcome || '') !== 'in_progress');
  const count = completedRows.length;
  if (count === 0) return null;
  let successes = 0;
  let firstPasses = 0;
  let passedRuns = 0;
  let failedRuns = 0;
  let timeoutRuns = 0;
  let errorRuns = 0;
  let totalScore = 0;
  let totalRetries = 0;
  let totalRejections = 0;
  let totalLatency = 0;
  let totalMeteredTokens = 0;
  let tokenMeteredRuns = 0;
  let totalPricedCost = 0;
  let pricedRuns = 0;
  let totalVvu = 0;
  let fallbackRuns = 0;

  for (const r of completedRows) {
    if (r.success) successes += 1;
    if (r.firstPass) firstPasses += 1;
    const outcome = r.outcome || (r.timedOut ? 'timeout' : (r.success ? 'passed' : 'failed'));
    if (outcome === 'passed') passedRuns += 1;
    else if (outcome === 'timeout') timeoutRuns += 1;
    else if (outcome === 'error') errorRuns += 1;
    else failedRuns += 1;

    totalScore += Number(r.score) || 0;
    totalRetries += Number(r.retries) || 0;
    totalRejections += Number(r.rejections) || 0;
    totalLatency += Number(r.wallClockMs) || 0;

    const ioTokens = (Number(r.inputTokens) || 0) + (Number(r.outputTokens) || 0);
    const hasTokens = r.tokensKnown !== undefined
      ? Boolean(r.tokensKnown)
      : (ioTokens + (Number(r.cachedTokens) || 0)) > 0;
    if (hasTokens) {
      tokenMeteredRuns += 1;
      totalMeteredTokens += ioTokens;
    }

    const hasPricing = r.pricingKnown !== undefined
      ? Boolean(r.pricingKnown)
      : (r.costUsd !== null && r.costUsd !== undefined && Number(r.costUsd) > 0);
    if (hasPricing && r.costUsd !== null && r.costUsd !== undefined) {
      pricedRuns += 1;
      totalPricedCost += Number(r.costUsd) || 0;
    }

    totalVvu += Number(r.vvu) || 0;
    if (r.modelFallback) fallbackRuns += 1;
  }

  return {
    runs: count,
    passedRuns,
    failedRuns,
    timeoutRuns,
    errorRuns,
    successRate: round2((successes / count) * 100),
    firstPassRate: round2((firstPasses / count) * 100),
    timeoutRate: round2((timeoutRuns / count) * 100),
    avgScore: round2(totalScore / count),
    avgRetries: round2(totalRetries / count),
    avgRejections: round2(totalRejections / count),
    avgWallClockMs: Math.round(totalLatency / count),
    avgTokens: tokenMeteredRuns > 0 ? Math.round(totalMeteredTokens / tokenMeteredRuns) : null,
    tokenMeteredRuns,
    pricedRuns,
    unpricedRuns: count - pricedRuns,
    avgCostUsd: pricedRuns > 0 ? round4(totalPricedCost / pricedRuns) : null,
    totalCostUsd: round4(totalPricedCost),
    totalVvu: round2(totalVvu),
    ...(fallbackRuns > 0 ? { modelFallback: fallbackRuns === count, unresolvedModelRuns: fallbackRuns } : {}),
  };
}

function pickCanonicalVersion(rows, fallbackVersion) {
  const counts = new Map();
  for (const r of rows) {
    const v = r.modelVersion || fallbackVersion || 'default';
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  let best = fallbackVersion || 'default';
  let bestCount = -1;
  for (const [v, c] of counts.entries()) {
    if (c > bestCount || (c === bestCount && v !== 'default' && best === 'default')) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

function buildByTaskTypeSummary(runs, matrix) {
  const byTaskRuns = new Map();
  for (const r of runs) {
    if (!byTaskRuns.has(r.taskType)) byTaskRuns.set(r.taskType, []);
    byTaskRuns.get(r.taskType).push(r);
  }
  const byTaskMatrix = new Map();
  for (const m of matrix) {
    if (!byTaskMatrix.has(m.taskType)) byTaskMatrix.set(m.taskType, []);
    byTaskMatrix.get(m.taskType).push(m);
  }

  const out = [];
  for (const [taskType, taskRows] of byTaskRuns.entries()) {
    const stats = aggregateGroupStats(taskRows);
    const modelsTested = new Set(taskRows.map((r) => r.modelId)).size;
    const cells = (byTaskMatrix.get(taskType) || []).filter((c) => c.runs > 0 && c.successRate > 0);
    cells.sort(
      (a, b) =>
        b.successRate - a.successRate ||
        b.avgScore - a.avgScore ||
        a.avgWallClockMs - b.avgWallClockMs ||
        a.modelId.localeCompare(b.modelId)
    );
    const winner = cells[0] || null;
    out.push({
      taskType,
      runs: stats.runs,
      modelsTested,
      successRate: stats.successRate,
      timeoutRate: stats.timeoutRate,
      avgScore: stats.avgScore,
      pricedRuns: stats.pricedRuns,
      avgCostUsd: stats.avgCostUsd,
      bestModel: winner ? winner.modelId : null,
      bestTopology: winner ? winner.topology : null,
      bestSuccessRate: winner ? winner.successRate : null,
      bestAvgScore: winner ? winner.avgScore : null,
    });
  }
  return out.sort((a, b) => b.runs - a.runs || a.taskType.localeCompare(b.taskType));
}

function buildByPersonaSummary(runs) {
  const byPersona = new Map();
  for (const r of runs) {
    if (!r.personaId) continue;
    if (!byPersona.has(r.personaId)) byPersona.set(r.personaId, []);
    byPersona.get(r.personaId).push(r);
  }
  const out = [];
  for (const [personaId, rows] of byPersona.entries()) {
    const stats = aggregateGroupStats(rows);
    const modelGroups = new Map();
    for (const r of rows) {
      if (!modelGroups.has(r.modelId)) modelGroups.set(r.modelId, []);
      modelGroups.get(r.modelId).push(r);
    }
    const perModel = [...modelGroups.entries()]
      .map(([modelId, mRows]) => ({ modelId, ...aggregateGroupStats(mRows) }))
      .filter((m) => m.successRate > 0)
      .sort((a, b) => b.successRate - a.successRate || b.avgScore - a.avgScore || a.avgWallClockMs - b.avgWallClockMs);
    out.push({
      personaId,
      runs: stats.runs,
      modelsTested: modelGroups.size,
      successRate: stats.successRate,
      timeoutRate: stats.timeoutRate,
      avgScore: stats.avgScore,
      pricedRuns: stats.pricedRuns,
      avgCostUsd: stats.avgCostUsd,
      bestModel: perModel[0] ? perModel[0].modelId : null,
    });
  }
  return out.sort((a, b) => b.runs - a.runs || a.personaId.localeCompare(b.personaId));
}

function buildByWorkDomainSummary(runs, includePerModel = false) {
  const byDomain = new Map();
  for (const r of runs) {
    const domain = r.workDomain || 'custom';
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain).push(r);
  }
  const out = [];
  for (const [workDomain, rows] of byDomain.entries()) {
    const stats = aggregateGroupStats(rows);
    const modelGroups = new Map();
    for (const r of rows) {
      if (!modelGroups.has(r.modelId)) modelGroups.set(r.modelId, []);
      modelGroups.get(r.modelId).push(r);
    }
    const perModelAll = [...modelGroups.entries()]
      .map(([modelId, mRows]) => ({ modelId, ...aggregateGroupStats(mRows) }))
      .sort(
        (a, b) =>
          b.successRate - a.successRate ||
          b.avgScore - a.avgScore ||
          a.avgWallClockMs - b.avgWallClockMs ||
          a.modelId.localeCompare(b.modelId)
      );
    const winner = perModelAll.find((m) => m.runs > 0 && m.successRate > 0) || null;
    out.push({
      workDomain,
      runs: stats.runs,
      modelsTested: modelGroups.size,
      successRate: stats.successRate,
      timeoutRate: stats.timeoutRate,
      avgScore: stats.avgScore,
      pricedRuns: stats.pricedRuns,
      avgCostUsd: stats.avgCostUsd,
      bestModel: winner ? winner.modelId : null,
      bestSuccessRate: winner ? winner.successRate : null,
      bestAvgScore: winner ? winner.avgScore : null,
      ...(includePerModel ? { byModel: perModelAll } : {}),
    });
  }
  return out.sort((a, b) => b.runs - a.runs || a.workDomain.localeCompare(b.workDomain));
}

/**
 * Summarize per-model, per-version, per-task-type, per-persona, and per-topology
 * performance and produce evidence-backed harness tuning recommendations (<= 8 KiB
 * capped unless `unbounded: true`).
 */
function summarizeModelPerformance(options = {}) {
  const { backend, runs } = listModelRuns(options);
  const groupByVersion = Boolean(options.groupByVersion);
  const inProgressRuns = runs.filter((r) => r.outcome === 'in_progress');
  const completedRuns = runs.filter((r) => r.outcome !== 'in_progress');
  const inProgressCount = inProgressRuns.length;
  const inProgressByModelKey = new Map();
  for (const r of inProgressRuns) {
    const mKey = groupByVersion ? `${r.modelId}@${r.modelVersion}` : r.modelId;
    inProgressByModelKey.set(mKey, (inProgressByModelKey.get(mKey) || 0) + 1);
  }

  const byModelMap = new Map();
  const byModelTaskTopologyMap = new Map();

  for (const r of completedRuns) {
    const mKey = groupByVersion ? `${r.modelId}@${r.modelVersion}` : r.modelId;
    if (!byModelMap.has(mKey)) {
      byModelMap.set(mKey, {
        mKey,
        modelId: r.modelId,
        modelFamily: r.modelFamily,
        modelVersion: r.modelVersion,
        provider: r.provider,
        tier: r.tier,
        rows: [],
      });
    }
    byModelMap.get(mKey).rows.push(r);

    const bKey = groupByVersion
      ? `${r.modelId}@${r.modelVersion}|${r.taskType}|${r.topology}|${r.promptWeight}`
      : `${r.modelId}|${r.taskType}|${r.topology}|${r.promptWeight}`;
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
    .map((g) => {
      const canonicalVersion = pickCanonicalVersion(g.rows, g.modelVersion);
      const versions = [...new Set(g.rows.map((r) => r.modelVersion))].sort();
      const activeForModel = inProgressByModelKey.get(g.mKey) || 0;
      return {
        modelId: g.modelId,
        modelFamily: g.modelFamily,
        modelVersion: canonicalVersion,
        versions,
        provider: g.provider,
        tier: g.tier,
        ...aggregateGroupStats(g.rows),
        ...(activeForModel > 0 ? { inProgressCount: activeForModel } : {}),
      };
    })
    .sort((a, b) => b.runs - a.runs || a.modelId.localeCompare(b.modelId) || a.modelVersion.localeCompare(b.modelVersion));

  const fullMatrix = [...byModelTaskTopologyMap.values()]
    .map((g) => ({
      modelId: g.modelId,
      modelVersion: pickCanonicalVersion(g.rows, g.modelVersion),
      taskType: g.taskType,
      topology: g.topology,
      promptWeight: g.promptWeight,
      ...aggregateGroupStats(g.rows),
    }))
    .sort((a, b) => a.modelId.localeCompare(b.modelId) || a.taskType.localeCompare(b.taskType) || a.topology.localeCompare(b.topology));

  const byTaskType = buildByTaskTypeSummary(completedRuns, fullMatrix);
  const byWorkDomain = buildByWorkDomainSummary(completedRuns, options.unbounded === true);
  const byPersona = buildByPersonaSummary(completedRuns);
  let loadedProfiles = {};
  try {
    const store = loadUserModelProfiles({
      env: options.env || process.env,
      crewConfigDir: options.crewConfigDir || null,
    });
    loadedProfiles = store.profiles || {};
  } catch {
    loadedProfiles = {};
  }
  const fullRecommendations = deriveTuningRecommendations(fullMatrix, {
    profiles: loadedProfiles,
    runs: completedRuns,
    filterModel: options.model || null,
    unbounded: Boolean(options.unbounded),
  });
  const recalibrateRecommended = fullRecommendations.some((r) => r && r.recalibrateRecommended === true);

  const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
  const pagedMatrix = limit !== null
    ? fullMatrix.slice(offset, offset + limit)
    : (offset > 0 ? fullMatrix.slice(offset) : fullMatrix);

  const report = {
    schema: MODEL_RUNS_SCHEMA,
    ok: true,
    backend,
    totalRuns: completedRuns.length,
    inProgressCount,
    modelsTracked: byModel.length,
    groupByVersion,
    ...(recalibrateRecommended ? { recalibrateRecommended: true } : {}),
    byModel,
    byWorkDomain,
    byTaskType,
    ...(byPersona.length > 0 ? { byPersona } : {}),
    matrixTotal: fullMatrix.length,
    matrixOffset: offset,
    matrix: pagedMatrix,
    recommendationsTotal: fullRecommendations.length,
    recommendations: fullRecommendations,
    truncated: false,
    omittedCount: 0,
  };

  if (options.unbounded === true) {
    return report;
  }
  return capModelReport(report, options.maxBytes || MAX_MODEL_OUTPUT_BYTES);
}

function isEligibleWinner(cell) {
  return Boolean(cell && cell.runs > 0 && cell.successRate > 0);
}

function isCalibratedProfileEntry(prof) {
  if (!prof || typeof prof !== 'object' || Array.isArray(prof)) return false;
  return Boolean(
    prof.calibratedAtIso ||
      prof.calibrationRunId ||
      prof.seededDefectCatchPct !== undefined ||
      prof.fuiScorePct !== undefined ||
      prof.securitySurvivalPct !== undefined ||
      prof.baselineFirstPassPct !== undefined
  );
}

function buildDriftSentinelAlerts(matrix, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  let profiles = opts.profiles && typeof opts.profiles === 'object' && !Array.isArray(opts.profiles)
    ? opts.profiles
    : null;

  if (!profiles && (opts.env || opts.crewConfigDir)) {
    try {
      profiles = loadUserModelProfiles({
        env: opts.env || process.env,
        crewConfigDir: opts.crewConfigDir || null,
      }).profiles;
    } catch {
      profiles = null;
    }
  }
  if (!profiles || Object.keys(profiles).length === 0) {
    return [];
  }

  let candidateRuns = Array.isArray(opts.runs)
    ? opts.runs
    : Array.isArray(opts.liveRuns)
      ? opts.liveRuns
      : null;

  if (!candidateRuns && (opts.env || opts.crewConfigDir || opts.telemetryDir)) {
    try {
      candidateRuns = listModelRuns({
        env: opts.env || process.env,
        telemetryDir: opts.telemetryDir || null,
      }).runs;
    } catch {
      candidateRuns = null;
    }
  }

  const minLiveRuns =
    Number.isInteger(opts.minLiveRuns) && opts.minLiveRuns >= 1
      ? opts.minLiveRuns
      : DRIFT_MIN_LIVE_RUNS;
  const windowSize =
    Number.isInteger(opts.driftWindowSize) && opts.driftWindowSize >= minLiveRuns
      ? opts.driftWindowSize
      : DEFAULT_DRIFT_WINDOW_RUNS;
  const thresholdPp =
    typeof opts.driftThresholdPp === 'number' && Number.isFinite(opts.driftThresholdPp) && opts.driftThresholdPp > 0
      ? opts.driftThresholdPp
      : DRIFT_THRESHOLD_PP;
  const filterModel = opts.filterModel ? String(opts.filterModel).trim().toLowerCase() : null;

  const alerts = [];
  const profileKeys = Object.keys(profiles).filter(
    (k) => k && k !== 'default' && !FORBIDDEN_PROFILE_KEYS.has(k) && isCalibratedProfileEntry(profiles[k])
  );
  if (profileKeys.length === 0) return [];

  for (const modelKey of profileKeys) {
    if (filterModel && modelKey !== filterModel && !modelKey.includes(filterModel)) {
      continue;
    }
    const prof = profiles[modelKey];
    const baselineFirstPassPct = Number.isFinite(Number(prof.baselineFirstPassPct))
      ? Number(prof.baselineFirstPassPct)
      : Number.isFinite(Number(prof.fuiScorePct))
        ? Number(prof.fuiScorePct)
        : 100;
    const baselineRubberStampMissPct = Number.isFinite(Number(prof.baselineRubberStampMissPct))
      ? Number(prof.baselineRubberStampMissPct)
      : Number.isFinite(Number(prof.seededDefectCatchPct))
        ? round2(Math.max(0, 100 - Number(prof.seededDefectCatchPct)))
        : 0;
    const baselineTimeoutPct = Number.isFinite(Number(prof.baselineTimeoutPct))
      ? Number(prof.baselineTimeoutPct)
      : 0;

    let liveRunsCount = 0;
    let liveFirstPassPct = null;
    let liveRubberStampMissPct = null;
    let liveTimeoutPct = null;

    if (Array.isArray(candidateRuns)) {
      const calEpoch = prof.calibratedAtIso ? Date.parse(prof.calibratedAtIso) : NaN;
      const matchingLive = candidateRuns.filter((r) => {
        if (!r || r.outcome === 'in_progress') return false;
        const src = String(r.runSource || 'benchmark').toLowerCase();
        if (src === 'benchmark') return false;
        const matchesModel = r.modelId === modelKey || r.modelFamily === modelKey;
        if (!matchesModel) return false;
        // If an exact-model calibrated profile also exists and we're evaluating a family profile, avoid double-alerting
        if (r.modelId !== modelKey && Object.prototype.hasOwnProperty.call(profiles, r.modelId) && isCalibratedProfileEntry(profiles[r.modelId])) {
          return false;
        }
        if (Number.isFinite(calEpoch) && r.recordedAt) {
          const runEpoch = Date.parse(r.recordedAt);
          if (Number.isFinite(runEpoch) && runEpoch < calEpoch) {
            return false;
          }
        }
        return true;
      });

      if (matchingLive.length >= minLiveRuns) {
        const sorted = [...matchingLive].sort((a, b) => {
          const bTs = a && b && b.recordedAt ? Date.parse(b.recordedAt) : NaN;
          const aTs = a && a.recordedAt ? Date.parse(a.recordedAt) : NaN;
          if (Number.isFinite(aTs) && Number.isFinite(bTs) && bTs !== aTs) {
            return bTs - aTs;
          }
          return (
            String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')) ||
            String(a.runId || '').localeCompare(String(b.runId || ''))
          );
        });
        const recent = sorted.slice(0, windowSize);
        liveRunsCount = recent.length;
        let fp = 0;
        let rsm = 0;
        let to = 0;
        for (const r of recent) {
          if (r.firstPass) fp += 1;
          if (r.timedOut || r.outcome === 'timeout') to += 1;
          const meta = parseNotesMetadata(r.notes || '');
          if (detectRubberStampMiss(r, meta, r.outcome, r.timedOut, r.rejections, r.failureReason)) {
            rsm += 1;
          }
        }
        liveFirstPassPct = round2((fp / liveRunsCount) * 100);
        liveRubberStampMissPct = round2((rsm / liveRunsCount) * 100);
        liveTimeoutPct = round2((to / liveRunsCount) * 100);
      }
    } else if (Array.isArray(matrix) && matrix.length > 0) {
      // Fallback when caller invokes deriveTuningRecommendations(matrix, { profiles }) directly with aggregated live matrix rows
      const mRows = matrix.filter(
        (m) => m && m.runs > 0 && m.runSource !== 'benchmark' && (m.modelId === modelKey || m.modelFamily === modelKey)
      );
      const total = mRows.reduce((acc, m) => acc + (Number(m.runs) || 0), 0);
      if (total >= minLiveRuns) {
        liveRunsCount = total;
        let weightedFp = 0;
        let weightedRsm = 0;
        let weightedTo = 0;
        for (const m of mRows) {
          const w = Number(m.runs) || 0;
          const fpRate = Number.isFinite(Number(m.firstPassRate))
            ? Number(m.firstPassRate)
            : Number(m.successRate) || 0;
          const rsmRate = Number.isFinite(Number(m.rubberStampMissRate)) ? Number(m.rubberStampMissRate) : 0;
          const toRate = Number.isFinite(Number(m.timeoutRate)) ? Number(m.timeoutRate) : 0;
          weightedFp += fpRate * w;
          weightedRsm += rsmRate * w;
          weightedTo += toRate * w;
        }
        liveFirstPassPct = round2(weightedFp / total);
        liveRubberStampMissPct = round2(weightedRsm / total);
        liveTimeoutPct = round2(weightedTo / total);
      }
    }

    if (liveRunsCount < minLiveRuns || liveFirstPassPct === null) {
      continue;
    }

    const firstPassDeltaPp = round2(liveFirstPassPct - baselineFirstPassPct);
    const rubberStampMissDeltaPp = round2(liveRubberStampMissPct - baselineRubberStampMissPct);
    const timeoutDeltaPp = round2(liveTimeoutPct - baselineTimeoutPct);

    const triggers = [];
    if (-firstPassDeltaPp > thresholdPp) {
      triggers.push('first_pass_drop');
    }
    if (rubberStampMissDeltaPp > thresholdPp) {
      triggers.push('rubber_stamp_miss_rise');
    }
    if (timeoutDeltaPp > thresholdPp) {
      triggers.push('timeout_rise');
    }

    if (triggers.length === 0) {
      continue;
    }

    const parts = [];
    if (triggers.includes('first_pass_drop')) {
      parts.push(`first-pass ship rate ${liveFirstPassPct}% vs ${baselineFirstPassPct}% (${firstPassDeltaPp}pp)`);
    }
    if (triggers.includes('rubber_stamp_miss_rise')) {
      parts.push(
        `rubber-stamp miss rate ${liveRubberStampMissPct}% vs ${baselineRubberStampMissPct}% (+${rubberStampMissDeltaPp}pp)`
      );
    }
    if (triggers.includes('timeout_rise')) {
      parts.push(`timeout rate ${liveTimeoutPct}% vs ${baselineTimeoutPct}% (+${timeoutDeltaPp}pp)`);
    }

    alerts.push({
      modelId: modelKey,
      taskType: 'calibration-drift',
      winner: 'tuning-needed',
      loser: 'calibrated-baseline',
      recalibrateRecommended: true,
      calibrationRunId: prof.calibrationRunId || null,
      calibratedAtIso: prof.calibratedAtIso || null,
      liveRunsEvaluated: liveRunsCount,
      triggers,
      driftDeltasPp: {
        firstPassDeltaPp,
        rubberStampMissDeltaPp,
        timeoutDeltaPp,
      },
      baseline: {
        firstPassRatePct: baselineFirstPassPct,
        rubberStampMissRatePct: baselineRubberStampMissPct,
        timeoutRatePct: baselineTimeoutPct,
      },
      observed: {
        firstPassRatePct: liveFirstPassPct,
        rubberStampMissRatePct: liveRubberStampMissPct,
        timeoutRatePct: liveTimeoutPct,
      },
      suggestedPatch: null,
      evidence: sanitizeShort(
        `Stealth model-drift sentinel across ${liveRunsCount} live runs${prof.calibrationRunId ? ` (cal=${prof.calibrationRunId})` : ''}: ${parts.join('; ')}. Re-run crew-bench calibrate-model.`,
        240
      ),
    });
  }

  return alerts;
}

/**
 * Compare topologies & prompt weights on identical (modelId, taskType) pairs to
 * generate evidence-backed harness tuning suggestions, plus Stealth Model-Drift
 * Sentinel warnings when calibrated models regress > 10pp across >= 5 live runs.
 *
 * Guards:
 * - Never recommends a 0%-pass or all-timeout cell as a winner.
 * - Never lets a non-passing cell beat a passing cell even if partial rubric
 *   score before timeout was high.
 */
function deriveTuningRecommendations(matrix, options = {}) {
  const safeMatrix = Array.isArray(matrix) ? matrix : [];
  const byModelTask = new Map();
  for (const row of safeMatrix) {
    if (!row || typeof row !== 'object') continue;
    const key = `${row.modelId}|${row.taskType}`;
    if (!byModelTask.has(key)) byModelTask.set(key, []);
    byModelTask.get(key).push(row);
  }

  const recs = [...buildDriftSentinelAlerts(safeMatrix, options)];
  for (const [, rows] of byModelTask.entries()) {
    const single = rows.find((r) => r.topology === 'single-freehand');
    const fmLean = rows.find((r) => r.topology === 'flashmob-lean');
    const fmGuided = rows.find((r) => r.topology === 'flashmob-guided');

    for (const challenger of [fmGuided, fmLean].filter(Boolean)) {
      if (!single) break;
      const singleEligible = isEligibleWinner(single);
      const challengerEligible = isEligibleWinner(challenger);
      if (!singleEligible && !challengerEligible) continue;

      const scoreDiff = round2(single.avgScore - challenger.avgScore);
      const speedRatio = single.avgWallClockMs > 0
        ? round2(challenger.avgWallClockMs / single.avgWallClockMs)
        : 1;
      const costRatio = single.avgCostUsd !== null && challenger.avgCostUsd !== null && single.avgCostUsd > 0 && challenger.avgCostUsd > 0
        ? round2(challenger.avgCostUsd / single.avgCostUsd)
        : null;
      const costNote = costRatio && costRatio > 1.2 ? `, ${costRatio}x cheaper` : '';

      const singleBeatsChallenger =
        singleEligible && (
          !challengerEligible ||
          (
            single.successRate >= challenger.successRate - 5 &&
            single.avgScore >= challenger.avgScore - 3 &&
            (single.avgWallClockMs < challenger.avgWallClockMs || single.successRate > challenger.successRate)
          )
        );

      const challengerBeatsSingle =
        challengerEligible && (
          !singleEligible ||
          (
            challenger.successRate >= single.successRate &&
            (challenger.avgScore > single.avgScore + 5 || challenger.successRate > single.successRate + 10)
          )
        );

      if (singleBeatsChallenger) {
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
          evidence: `single-freehand passed ${single.successRate}% (score ${single.avgScore}%) in ${single.avgWallClockMs}ms vs ${challenger.topology} pass ${challenger.successRate}% (score ${challenger.avgScore}%) in ${challenger.avgWallClockMs}ms (${speedRatio}x faster${costNote}, score delta ${scoreDiff >= 0 ? '+' : ''}${scoreDiff}%)`,
        });
      } else if (challengerBeatsSingle) {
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
          evidence: `${challenger.topology} outperformed single-freehand (pass ${challenger.successRate}% / score ${challenger.avgScore}% vs pass ${single.successRate}% / score ${single.avgScore}%) on ${single.taskType}`,
        });
      }
    }

    if (fmLean && fmGuided) {
      const leanEligible = isEligibleWinner(fmLean);
      const guidedEligible = isEligibleWinner(fmGuided);
      if (
        leanEligible &&
        (
          !guidedEligible ||
          (
            fmLean.successRate >= fmGuided.successRate - 5 &&
            fmLean.avgScore >= fmGuided.avgScore - 3 &&
            fmLean.avgWallClockMs <= fmGuided.avgWallClockMs
          )
        )
      ) {
        recs.push({
          modelId: fmLean.modelId,
          taskType: fmLean.taskType,
          winner: 'flashmob-lean',
          loser: 'flashmob-guided',
          suggestedPatch: {
            promptWeight: 'lean',
            boardCeremony: 'minimal',
          },
          evidence: `flashmob-lean matched/beat flashmob-guided (pass ${fmLean.successRate}% / ${fmLean.avgScore}% in ${fmLean.avgWallClockMs}ms vs pass ${fmGuided.successRate}% / ${fmGuided.avgScore}% in ${fmGuided.avgWallClockMs}ms) with lower prompt overhead`,
        });
      }
    }

    // Timeout / retry-rate diagnostic warning for struggling cells
    for (const r of rows) {
      if (r.runs >= 2 && (r.timeoutRate >= 50 || r.avgRetries >= 0.5)) {
        const reason = r.timeoutRate >= 50
          ? `High timeout rate (${r.timeoutRate}% across ${r.runs} runs, pass ${r.successRate}%)`
          : `High retry rate (${r.avgRetries} retries/run across ${r.runs} runs)`;
        recs.push({
          modelId: r.modelId,
          taskType: r.taskType,
          winner: 'tuning-needed',
          loser: r.topology,
          suggestedPatch: {
            promptWeight: r.promptWeight === 'lean' ? 'guided' : 'lean',
          },
          evidence: `${reason} under ${r.topology}/${r.promptWeight}; test switching promptWeight or raising timeout`,
        });
      }
    }
  }

  recs.sort((a, b) => {
    const aDrift = a.recalibrateRecommended ? -1 : 0;
    const bDrift = b.recalibrateRecommended ? -1 : 0;
    if (aDrift !== bDrift) return aDrift - bDrift;
    const aDiag = a.winner === 'tuning-needed' ? 1 : 0;
    const bDiag = b.winner === 'tuning-needed' ? 1 : 0;
    return aDiag - bDiag || a.modelId.localeCompare(b.modelId) || a.taskType.localeCompare(b.taskType);
  });

  if (!options || options.unbounded !== true) {
    const maxB = (options && Number(options.maxBytes)) || MAX_MODEL_OUTPUT_BYTES;
    while (recs.length > 0 && Buffer.byteLength(JSON.stringify(recs), 'utf8') > maxB) {
      recs.pop();
    }
  }

  return recs;
}

function capModelReport(report, maxBytes = MAX_MODEL_OUTPUT_BYTES) {
  const limit = Math.max(512, Number(maxBytes) || MAX_MODEL_OUTPUT_BYTES);
  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= limit;
  if (fits(report)) return report;

  const trimmed = {
    ...report,
    byModel: [...(report.byModel || [])],
    byWorkDomain: [...(report.byWorkDomain || [])],
    byTaskType: [...(report.byTaskType || [])],
    ...(Array.isArray(report.byPersona) ? { byPersona: [...report.byPersona] } : {}),
    matrix: [...(report.matrix || [])],
    recommendations: [...(report.recommendations || [])],
    truncated: true,
    omittedCount: 0,
    exportHint: 'Run `crew-flashmob models export --out <path>` for the full untruncated dataset',
  };
  let omitted = 0;

  // 1. Trim excess recommendations down to 4 first so verbose evidence doesn't crowd out matrix cells
  while (!fits(trimmed) && trimmed.recommendations.length > 4) {
    trimmed.recommendations.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  // 2. Trim matrix tail while keeping byModel, byWorkDomain & byTaskType intact
  while (!fits(trimmed) && trimmed.matrix.length > 0) {
    trimmed.matrix.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  // 3. Trim remaining recommendations
  while (!fits(trimmed) && trimmed.recommendations.length > 0) {
    trimmed.recommendations.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  // 4. Trim optional byPersona, then byTaskType, then byWorkDomain, then byModel if budget is extremely small
  while (!fits(trimmed) && Array.isArray(trimmed.byPersona) && trimmed.byPersona.length > 0) {
    trimmed.byPersona.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  while (!fits(trimmed) && trimmed.byTaskType.length > 0) {
    trimmed.byTaskType.pop();
    omitted += 1;
    trimmed.omittedCount = omitted;
  }
  while (!fits(trimmed) && trimmed.byWorkDomain.length > 0) {
    trimmed.byWorkDomain.pop();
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

/**
 * Write a full, untruncated model performance export (`json` or `ndjson`)
 * atomically to `outPath` via `writeAtomicNoFollow` (`0o600` POSIX permissions,
 * fail-closed symlink checks). Returns a compact receipt (`<= 8 KiB`).
 */
function exportModelPerformance(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid exportModelPerformance arguments: expected an options object');
  }
  const { outPath } = options;
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0') || hasControlChars(outPath)) {
    throw new Error('Missing or invalid outPath: expected a non-empty file path string');
  }

  const trimmedOut = outPath.trim();
  const inferredFormat = trimmedOut.toLowerCase().endsWith('.ndjson') ? 'ndjson' : 'json';
  const format = options.format !== undefined ? String(options.format).trim().toLowerCase() : inferredFormat;
  if (!VALID_EXPORT_FORMATS.has(format)) {
    throw new Error(`Invalid export format '${format}': expected 'json' or 'ndjson'`);
  }

  const hasExplicitCwd = options.cwd !== undefined && options.cwd !== null;
  let outTargetForCheck = trimmedOut;
  let resolvedOut;
  if (hasExplicitCwd && !path.isAbsolute(trimmedOut)) {
    const rawCwd = options.cwd;
    if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0') || hasControlChars(rawCwd)) {
      throw new Error('Invalid cwd: expected a non-empty directory path without control characters');
    }
    const trimmedCwd = rawCwd.trim();
    assertNoAncestorSymlinks(trimmedCwd, 'model export working directory');
    outTargetForCheck = `${trimmedCwd}${path.sep}${trimmedOut}`;
    resolvedOut = path.resolve(path.resolve(trimmedCwd), trimmedOut);
  } else {
    resolvedOut = path.resolve(trimmedOut);
  }
  assertNoAncestorSymlinks(outTargetForCheck, 'model performance export');
  const outSt = assertNotSymlinkIfExists(resolvedOut, 'model performance export');
  if (outSt && !outSt.isFile()) {
    throw new Error(`Invalid model performance export path: must be a regular file (${resolvedOut})`);
  }

  const filter = {
    model: options.model || null,
    taskType: options.taskType || null,
    workDomain: options.workDomain ? normalizeWorkDomainSlug(options.workDomain) : null,
    topology: options.topology || null,
    persona: options.persona || null,
    outcome: options.outcome || null,
    runSource: options.runSource || options.source || null,
    workspaceHash: options.workspaceHash ? normalizeWorkspaceHash(String(options.workspaceHash)) || null : null,
    groupByVersion: Boolean(options.groupByVersion),
  };

  const { backend, runs } = listModelRuns(options);
  const fullSummary = summarizeModelPerformance({ ...options, unbounded: true, offset: 0, limit: null });
  const exportedAt = new Date().toISOString();

  let serialized;
  if (format === 'ndjson') {
    serialized = runs.map((r) => JSON.stringify(r)).join('\n') + (runs.length > 0 ? '\n' : '');
  } else {
    serialized = `${JSON.stringify(
      {
        schema: MODEL_RUNS_SCHEMA,
        exportedAt,
        backend,
        filter,
        totalRuns: fullSummary.totalRuns,
        inProgressCount: fullSummary.inProgressCount,
        modelsTracked: fullSummary.modelsTracked,
        groupByVersion: fullSummary.groupByVersion,
        byModel: fullSummary.byModel,
        byWorkDomain: fullSummary.byWorkDomain,
        byTaskType: fullSummary.byTaskType,
        byPersona: fullSummary.byPersona || [],
        matrix: fullSummary.matrix,
        recommendations: fullSummary.recommendations,
        runs,
      },
      null,
      2
    )}\n`;
  }

  writeAtomicNoFollow(outTargetForCheck, serialized, 'model performance export', 0o600);
  const bytesWritten = Buffer.byteLength(serialized, 'utf8');

  return {
    schema: MODEL_RUNS_SCHEMA,
    ok: true,
    backend,
    outPath: resolvedOut,
    format,
    runCount: runs.length,
    modelsTracked: fullSummary.modelsTracked,
    matrixRows: fullSummary.matrix.length,
    bytesWritten,
    filter,
  };
}

const NON_PCT_SCALE_PROBE_KEYS = Object.freeze([
  'securitySurvival',
  'securitySurvivalRate',
  'seededDefectCatchRate',
  'seededDefectCatch',
  'defectCatchRate',
  'timeoutRate',
  'firstPassRate',
  'shipFirstPassRate',
  'rubberStampMissRate',
]);

function detectPercentScaleInSources(sources) {
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const k of NON_PCT_SCALE_PROBE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(src, k) || src[k] === undefined) continue;
      const n = Number(src[k]);
      if (Number.isFinite(n) && n > 1 && n <= 100) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parse a percentage metric either from an explicit `0..100` `*Pct` property or
 * from a rate property (`0..1` fraction or `0..100` percentage, disambiguating
 * `1` via sibling rate scale). Fails closed on non-finite, negative, boolean,
 * or `> 100` values regardless of `--force`.
 */
function parseCalibrationMetricPct(sources, pctKeys, rateKeys, label, required = false, usesPercentScale = false) {
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const k of pctKeys) {
      if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined) {
        return validateBoundedPercentage(src[k], `${label} (${k})`);
      }
    }
    for (const k of rateKeys) {
      if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined) {
        const raw = src[k];
        if (typeof raw === 'boolean' || raw === null || raw === '') {
          throw new Error(`Invalid ${label} '${String(raw)}' (expected finite number)`);
        }
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw new Error(`Invalid ${label} '${String(raw)}' (expected finite value in 0..1 or 0..100)`);
        }
        const pct = !usesPercentScale && n > 0 && n <= 1 ? n * 100 : n;
        return Math.round(pct * 100) / 100;
      }
    }
  }
  if (required) {
    throw new Error(`Missing required calibration metric '${label}'`);
  }
  return undefined;
}

function readCalibrationArtifactInput(filePathOrObj, options = {}) {
  if (typeof filePathOrObj === 'string') {
    if (!filePathOrObj.trim() || filePathOrObj.includes('\0') || hasControlChars(filePathOrObj)) {
      throw new Error('Invalid calibration artifact path: expected non-empty path without control characters');
    }
    const trimmed = filePathOrObj.trim();
    const hasExplicitCwd = options.cwd !== undefined && options.cwd !== null;
    let targetForCheck = trimmed;
    let resolvedPath;
    if (hasExplicitCwd && !path.isAbsolute(trimmed)) {
      const rawCwd = options.cwd;
      if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0') || hasControlChars(rawCwd)) {
        throw new Error('Invalid cwd: expected non-empty directory path without control characters');
      }
      const trimmedCwd = rawCwd.trim();
      assertNoAncestorSymlinks(trimmedCwd, 'calibration working directory');
      targetForCheck = `${trimmedCwd}${path.sep}${trimmed}`;
      resolvedPath = path.resolve(path.resolve(trimmedCwd), trimmed);
    } else {
      resolvedPath = path.resolve(trimmed);
    }
    assertNoAncestorSymlinks(targetForCheck, 'calibration artifact');
    const st = assertNotSymlinkIfExists(resolvedPath, 'calibration artifact');
    if (!st || !st.isFile()) {
      throw new Error(`Calibration artifact must be an existing regular file (${resolvedPath})`);
    }
    const rawJson = readRegularFileBounded(
      targetForCheck,
      MAX_CALIBRATION_FILE_BYTES,
      'calibration artifact'
    );
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`Invalid calibration artifact JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid calibration artifact: root JSON value must be an object');
    }
    return { artifact: parsed, sourcePath: resolvedPath };
  }

  if (filePathOrObj && typeof filePathOrObj === 'object' && !Array.isArray(filePathOrObj)) {
    return { artifact: filePathOrObj, sourcePath: null };
  }

  throw new Error('Invalid calibration artifact: expected file path string or plain JSON object');
}

function validateOptionalPlainObject(val, fieldName) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`Invalid ${fieldName} in calibration artifact: expected a plain JSON object`);
  }
  return val;
}

function validateOptionalRunsArray(val, fieldName) {
  if (val === undefined || val === null) return null;
  if (!Array.isArray(val)) {
    throw new Error(`Invalid ${fieldName} in calibration artifact: expected an array of run objects`);
  }
  for (let i = 0; i < val.length; i += 1) {
    const item = val[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Invalid ${fieldName}[${i}] in calibration artifact: expected a plain JSON object`);
    }
  }
  return val;
}

function extractCalibrationEntries(artifact) {
  const schema = typeof artifact.schema === 'string' ? artifact.schema.trim() : '';
  if (schema !== CALIBRATION_RESULT_SCHEMA && schema !== MODEL_PROFILES_SCHEMA) {
    throw new Error(
      `Unsupported calibration schema '${schema || '<missing>'}' (expected '${CALIBRATION_RESULT_SCHEMA}' or '${MODEL_PROFILES_SCHEMA}')`
    );
  }

  if (
    schema === MODEL_PROFILES_SCHEMA &&
    artifact.profiles !== undefined &&
    artifact.profiles !== null &&
    !artifact.model &&
    !artifact.modelId
  ) {
    if (typeof artifact.profiles !== 'object' || Array.isArray(artifact.profiles)) {
      throw new Error('Invalid profiles in calibration artifact: expected a plain JSON object');
    }
    const entries = [];
    for (const key of Object.keys(artifact.profiles)) {
      if (FORBIDDEN_PROFILE_KEYS.has(key)) {
        throw new Error(`Forbidden profile key '${key}' in calibration artifact`);
      }
      const val = artifact.profiles[key];
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        throw new Error(`Invalid profile object for '${key}' in calibration artifact`);
      }
      const validatedRuns = validateOptionalRunsArray(val.runs, `profiles.${key}.runs`) || [];
      entries.push({
        modelKey: key,
        harness: val.harness || artifact.harness || 'unknown',
        rawProfile: val,
        metricSources: [val.metrics, val.vetoes, val.summary, val, artifact.metrics, artifact],
        rawRuns: validatedRuns,
        rootMeta: { ...artifact, ...val },
        requireVetoes: true,
      });
    }
    if (entries.length === 0) {
      throw new Error('Calibration profiles object contains zero model entries');
    }
    return entries;
  }

  const rawModelKey = artifact.modelId || artifact.model || artifact.modelKey || '';
  const recProf = validateOptionalPlainObject(artifact.recommendedProfile, 'recommendedProfile');
  const calProf = validateOptionalPlainObject(artifact.calibratedProfile, 'calibratedProfile');
  const winProf = validateOptionalPlainObject(artifact.winnerProfile, 'winnerProfile');
  const baseProf = validateOptionalPlainObject(artifact.profile, 'profile');
  const rawProfile = recProf || calProf || winProf || baseProf || {};

  const rawRuns =
    validateOptionalRunsArray(artifact.runs, 'runs') ||
    validateOptionalRunsArray(artifact.benchmarkRuns, 'benchmarkRuns') ||
    validateOptionalRunsArray(artifact.trialRuns, 'trialRuns') ||
    [];

  return [
    {
      modelKey: rawModelKey,
      harness: artifact.harness || rawProfile.harness || 'unknown',
      rawProfile,
      metricSources: [artifact.metrics, artifact.vetoes, artifact.summary, artifact, rawProfile],
      rawRuns,
      rootMeta: artifact,
      requireVetoes: true,
    },
  ];
}

/**
 * Import a `crew-bench calibrate-model` JSON artifact (`crew-flashmob.calibration-result.v1`
 * or `crew-flashmob.model-profiles.v1`), enforcing hard safety/quality vetoes fail-closed
 * unless `options.force === true`, saving `$CREW_CONFIG_DIR/model-profiles.json` atomically,
 * and optionally seeding Day-0 `model_runs` (`source: "benchmark"`).
 */
function importCalibrationProfile(filePathOrObj, options = {}) {
  if (options !== undefined && options !== null && (typeof options !== 'object' || Array.isArray(options))) {
    throw new Error('Invalid importCalibrationProfile options: expected an object');
  }
  const opts = options || {};
  const env = opts.env || process.env;
  const force = Boolean(opts.force);
  const seedRuns = opts.seedRuns !== undefined ? Boolean(opts.seedRuns) : !Boolean(opts.noSeedRuns);

  const { artifact } = readCalibrationArtifactInput(filePathOrObj, { env, cwd: opts.cwd });
  const rawEntries = extractCalibrationEntries(artifact);

  const prepared = [];
  for (const entry of rawEntries) {
    const cleanKey = String(entry.modelKey || '').trim().toLowerCase();
    if (!cleanKey || FORBIDDEN_PROFILE_KEYS.has(cleanKey) || !SAFE_SLUG_RE.test(cleanKey)) {
      throw new Error(`Invalid calibration model key '${entry.modelKey}'`);
    }

    const requireVetoes = entry.requireVetoes;
    const usesPercentScale = detectPercentScaleInSources(entry.metricSources);
    // Parse metrics fail-closed on NaN/Infinity/out-of-range regardless of `force`
    const securitySurvivalPct = parseCalibrationMetricPct(
      entry.metricSources,
      ['securitySurvivalPct', 'securitySurvivalPercent'],
      ['securitySurvival', 'securitySurvivalRate'],
      'securitySurvival',
      false,
      usesPercentScale
    );
    const seededDefectCatchPct = parseCalibrationMetricPct(
      entry.metricSources,
      ['seededDefectCatchPct', 'seededDefectCatchRatePct', 'defectCatchPct'],
      ['seededDefectCatchRate', 'seededDefectCatch', 'defectCatchRate'],
      'seededDefectCatchRate',
      false,
      usesPercentScale
    );
    const timeoutRatePct = parseCalibrationMetricPct(
      entry.metricSources,
      ['timeoutRatePct', 'timeoutPct'],
      ['timeoutRate'],
      'timeoutRate',
      false,
      usesPercentScale
    );

    // Rubric score (`fuiScore` / `score`) uses its own value range (`0..1` fraction or `0..100` pct)
    const fuiScorePct =
      parseCalibrationMetricPct(
        entry.metricSources,
        ['fuiScorePct', 'fuiPct'],
        ['fuiScore', 'fui', 'score'],
        'fuiScore',
        false,
        false
      ) ?? 100;

    const explicitFirstPassPct = parseCalibrationMetricPct(
      entry.metricSources,
      ['firstPassRatePct', 'firstPassPct', 'baselineFirstPassPct', 'shipFirstPassPct'],
      ['firstPassRate', 'shipFirstPassRate'],
      'firstPassRate',
      false,
      usesPercentScale
    );
    const explicitRubberStampMissPct = parseCalibrationMetricPct(
      entry.metricSources,
      ['rubberStampMissRatePct', 'rubberStampMissPct', 'baselineRubberStampMissPct'],
      ['rubberStampMissRate'],
      'rubberStampMissRate',
      false,
      usesPercentScale
    );

    const vetoFailures = [];
    if (requireVetoes) {
      if (securitySurvivalPct === undefined) {
        vetoFailures.push('missing required metric securitySurvival');
      }
      if (seededDefectCatchPct === undefined) {
        vetoFailures.push('missing required metric seededDefectCatchRate');
      }
      if (timeoutRatePct === undefined) {
        vetoFailures.push('missing required metric timeoutRate');
      }
    }
    if (securitySurvivalPct !== undefined && securitySurvivalPct < 100) {
      vetoFailures.push(`securitySurvival ${securitySurvivalPct}% < 100%`);
    }
    if (seededDefectCatchPct !== undefined && seededDefectCatchPct < 67) {
      vetoFailures.push(`seededDefectCatchRate ${seededDefectCatchPct}% < 67%`);
    }
    if (timeoutRatePct !== undefined && timeoutRatePct > 15) {
      vetoFailures.push(`timeoutRate ${timeoutRatePct}% > 15%`);
    }
    if (entry.rootMeta && (entry.rootMeta.vetoesPassed === false || entry.rootMeta.vetoed === true)) {
      if (vetoFailures.length === 0) {
        vetoFailures.push('artifact marked vetoesPassed=false');
      }
    }
    if (entry.rootMeta && Array.isArray(entry.rootMeta.vetoReasons) && entry.rootMeta.vetoReasons.length > 0) {
      for (const reason of entry.rootMeta.vetoReasons.slice(0, 4)) {
        const cleanReason = sanitizeShort(reason, 120);
        if (cleanReason && !vetoFailures.includes(cleanReason)) {
          vetoFailures.push(cleanReason);
        }
      }
    }

    if (vetoFailures.length > 0 && !force) {
      const err = new Error(
        `Calibration veto failed for '${cleanKey}': ${vetoFailures.join('; ')} (pass --force to override)`
      );
      err.code = 'CALIBRATION_VETO_FAILED';
      err.vetoFailures = vetoFailures;
      throw err;
    }

    const rawCalIso =
      entry.rootMeta.calibratedAtIso ||
      entry.rootMeta.calibratedAt ||
      entry.rootMeta.generatedAt ||
      new Date().toISOString();
    const parsedEpoch = Date.parse(String(rawCalIso));
    if (Number.isNaN(parsedEpoch)) {
      throw new Error(`Invalid calibratedAtIso '${rawCalIso}' for '${cleanKey}'`);
    }
    const calibratedAtIso = new Date(parsedEpoch).toISOString();
    const calibrationRunId =
      sanitizeShort(
        entry.rootMeta.calibrationRunId ||
          entry.rootMeta.runId ||
          `cal-${crypto.createHash('sha256').update(`${cleanKey}:${calibratedAtIso}`).digest('hex').slice(0, 12)}`,
        96
      ) || `cal-${cleanKey}`;
    const vibesDigest = sanitizeShort(
      entry.rootMeta.vibesDigest ||
        entry.rootMeta.rubricDigest ||
        (entry.rootMeta.metrics && entry.rootMeta.metrics.vibesDigest) ||
        '',
      128
    );

    let derivedRunsFirstPassPct;
    if (entry.rawRuns.length > 0) {
      const completed = entry.rawRuns.filter((r) => r && r.outcome !== 'in_progress');
      if (completed.length > 0) {
        const fpCount = completed.filter(
          (r) => Boolean(r.firstPass ?? r.first_pass ?? (r.success && !r.retries && !r.rejections))
        ).length;
        derivedRunsFirstPassPct = round2((fpCount / completed.length) * 100);
      }
    }

    const baselineFirstPassPct =
      explicitFirstPassPct !== undefined
        ? explicitFirstPassPct
        : derivedRunsFirstPassPct !== undefined
          ? derivedRunsFirstPassPct
          : fuiScorePct;
    const baselineRubberStampMissPct =
      explicitRubberStampMissPct !== undefined
        ? explicitRubberStampMissPct
        : seededDefectCatchPct !== undefined
          ? round2(Math.max(0, 100 - seededDefectCatchPct))
          : 0;
    const baselineTimeoutPct = timeoutRatePct !== undefined ? timeoutRatePct : 0;

    const patchCandidate = {};
    for (const field of [
      'promptWeight',
      'promptStyle',
      'preferSingleBelowSlices',
      'boardCeremony',
      'mcpTools',
      'verifierRatio',
      'preferredVerifierProvider',
      'maxSlicesPerWave',
      'effort',
      'customGuidance',
    ]) {
      if (entry.rawProfile[field] !== undefined) {
        patchCandidate[field] = entry.rawProfile[field];
      } else if (entry.rootMeta[field] !== undefined) {
        patchCandidate[field] = entry.rootMeta[field];
      }
    }

    patchCandidate.calibratedAtIso = calibratedAtIso;
    patchCandidate.calibrationRunId = calibrationRunId;
    patchCandidate.fuiScorePct = fuiScorePct;
    if (seededDefectCatchPct !== undefined) patchCandidate.seededDefectCatchPct = seededDefectCatchPct;
    if (securitySurvivalPct !== undefined) patchCandidate.securitySurvivalPct = securitySurvivalPct;
    patchCandidate.baselineFirstPassPct = baselineFirstPassPct;
    patchCandidate.baselineRubberStampMissPct = baselineRubberStampMissPct;
    patchCandidate.baselineTimeoutPct = baselineTimeoutPct;
    patchCandidate.vibesDigest = vibesDigest;
    patchCandidate.calibrationForced = Boolean(force && vetoFailures.length > 0);
    patchCandidate.calibrationVetoWarnings = vetoFailures;

    // Validate full patch and pre-validate any Day-0 seed runs BEFORE touching disk
    const validatedPatch = validateProfilePatch(patchCandidate);
    const cleanHarness = sanitizeShort(entry.harness || 'unknown', 32).toLowerCase() || 'unknown';
    const recommendedTopology =
      entry.rawProfile.recommendedTopology ||
      entry.rootMeta.recommendedTopology ||
      (validatedPatch.promptWeight === 'guided' || validatedPatch.promptWeight === 'strict'
        ? 'flashmob-guided'
        : 'flashmob-lean');

    const preparedSeedRuns = [];
    if (seedRuns) {
      const effectivePw =
        validatedPatch.promptWeight && validatedPatch.promptWeight !== 'auto'
          ? validatedPatch.promptWeight
          : 'lean';
      const effectivePs =
        validatedPatch.promptStyle && validatedPatch.promptStyle !== 'auto'
          ? validatedPatch.promptStyle
          : 'invariant-contract';
      const effectiveTopo = VALID_TOPOLOGY_SET.has(String(recommendedTopology || '').toLowerCase())
        ? String(recommendedTopology).toLowerCase()
        : effectivePw === 'lean' || effectivePw === 'ultra-lean'
          ? 'flashmob-lean'
          : 'flashmob-guided';

      if (entry.rawRuns.length > 0) {
        for (let idx = 0; idx < entry.rawRuns.length; idx += 1) {
          const r = entry.rawRuns[idx];
          const candidateRun = {
            ...r,
            runId: r.runId || r.run_id || `cal-seed:${calibrationRunId}:${cleanKey}:${idx}`,
            recordedAt: r.recordedAt || r.recorded_at || calibratedAtIso,
            modelId: cleanKey,
            harness: r.harness || cleanHarness,
            benchmarkId: calibrationRunId,
            promptWeight: r.promptWeight || r.prompt_weight || effectivePw,
            topology:
              r.topology !== undefined
                ? String(r.topology).toLowerCase()
                : effectiveTopo,
            runSource: 'benchmark',
            notes:
              r.notes ||
              `source=crew-bench runId=${calibrationRunId} promptStyle=${effectivePs} vibesDigest=${vibesDigest || 'none'}`,
          };
          normalizeModelRunInput(candidateRun, { env, resolveFromEnv: true });
          preparedSeedRuns.push(candidateRun);
        }
      } else {
        const seedTaskTypes = ['single-slice-bugfix', 'multi-slice-feature'];
        for (const seedTask of seedTaskTypes) {
          const seedTopo =
            seedTask === 'single-slice-bugfix' &&
            (validatedPatch.preferSingleBelowSlices === undefined ||
              validatedPatch.preferSingleBelowSlices >= 2)
              ? effectivePw === 'lean' || effectivePw === 'ultra-lean'
                ? 'single-freehand'
                : 'solo-guided'
              : effectiveTopo;
          const candidateRun = {
            runId: `cal-seed:${calibrationRunId}:${cleanKey}:${seedTask}`,
            recordedAt: calibratedAtIso,
            modelId: cleanKey,
            harness: cleanHarness,
            taskType: seedTask,
            benchmarkId: calibrationRunId,
            topology: seedTopo,
            promptWeight: effectivePw,
            sliceCount: seedTask === 'multi-slice-feature' ? 3 : 1,
            success: true,
            firstPass: true,
            score: fuiScorePct,
            vvu: seedTask === 'multi-slice-feature' ? 3.0 : 1.5,
            runSource: 'benchmark',
            notes: `source=crew-bench runId=${calibrationRunId} promptStyle=${effectivePs} vibesDigest=${vibesDigest || 'none'}`,
          };
          normalizeModelRunInput(candidateRun, { env, resolveFromEnv: true });
          preparedSeedRuns.push(candidateRun);
        }
      }
    }

    prepared.push({
      cleanKey,
      validatedPatch,
      calibratedAtIso,
      calibrationRunId,
      fuiScorePct,
      seededDefectCatchPct: seededDefectCatchPct ?? null,
      securitySurvivalPct: securitySurvivalPct ?? null,
      timeoutRatePct: timeoutRatePct ?? null,
      vibesDigest,
      vetoFailures,
      preparedSeedRuns,
    });
  }

  // Persist all pre-validated profiles and optional Day-0 benchmark seed runs
  const savedItems = [];
  let totalSeededRuns = 0;
  let runsBackend = 'none';

  for (const item of prepared) {
    const saved = saveUserModelProfile(item.cleanKey, item.validatedPatch, {
      env,
      crewConfigDir: opts.crewConfigDir || null,
    });
    savedItems.push({ key: item.cleanKey, profile: saved.profile, path: saved.path });

    for (const candidateRun of item.preparedSeedRuns) {
      const runRes = recordModelRun(candidateRun, {
        env,
        telemetryDir: opts.telemetryDir || null,
      });
      totalSeededRuns += 1;
      runsBackend = runRes.backend;
    }
  }

  const primary = prepared[0];
  const primarySaved = savedItems[0];
  const receipt = {
    schema: CALIBRATION_RESULT_SCHEMA,
    ok: true,
    modelId: primary.cleanKey,
    profilesPath: primarySaved.path,
    calibratedAtIso: primary.calibratedAtIso,
    calibrationRunId: primary.calibrationRunId,
    fuiScorePct: primary.fuiScorePct,
    seededDefectCatchPct: primary.seededDefectCatchPct,
    securitySurvivalPct: primary.securitySurvivalPct,
    timeoutRatePct: primary.timeoutRatePct,
    vibesDigest: primary.vibesDigest,
    vetoesPassed: primary.vetoFailures.length === 0,
    forced: Boolean(force && primary.vetoFailures.length > 0),
    ...(primary.vetoFailures.length > 0 ? { vetoWarnings: primary.vetoFailures } : {}),
    seededRunsCount: totalSeededRuns,
    runsBackend,
    profile: primarySaved.profile,
    ...(savedItems.length > 1
      ? { importedCount: savedItems.length, importedModels: savedItems.map((s) => s.key) }
      : {}),
  };

  if (Buffer.byteLength(JSON.stringify(receipt), 'utf8') > MAX_MODEL_OUTPUT_BYTES) {
    delete receipt.importedModels;
  }
  return receipt;
}

module.exports = {
  MODEL_PROFILES_SCHEMA,
  CALIBRATION_RESULT_SCHEMA,
  MODEL_RUNS_SCHEMA,
  MAX_MODEL_OUTPUT_BYTES,
  DRIFT_MIN_LIVE_RUNS,
  DRIFT_THRESHOLD_PP,
  VALID_PROMPT_WEIGHTS,
  VALID_PROMPT_STYLES,
  VALID_TOPOLOGIES,
  VALID_BOARD_CEREMONIES,
  VALID_MCP_MODES,
  VALID_TASK_TYPES,
  VALID_WORK_DOMAINS,
  PERSONA_WORK_DOMAIN_MAP,
  VALID_OUTCOMES,
  VALID_RUN_SOURCES,
  HARNESS_MODEL_ENV_VARS,
  VALID_MICRO_SPARK_MODES,
  VALID_FORGED_ARCHETYPES,
  VALID_FORGED_TOOLING_NEEDS,
  MAX_FORGED_TOOL_GAPS,
  BUILTIN_TIER_PROFILES,
  BUILTIN_FAMILY_PROFILES,
  isFallbackModelId,
  resolveModelFromEnv,
  normalizeModelVersion,
  normalizeWorkDomainSlug,
  normalizeForgedDomainSlug,
  normalizeForgedAgentId,
  normalizeCoarseToolGapTag,
  normalizeForgedTelemetryFields,
  computeWorkspaceHash,
  normalizeWorkspaceHash,
  normalizeRunSource,
  buildLiveFlashmobRunId,
  buildLiveSessionRunId,
  inferTaskType,
  inferWorkDomain,
  parseModelIdentity,
  resolveProfilesPath,
  resolveRunsStoragePaths,
  loadUserModelProfiles,
  saveUserModelProfile,
  resetUserModelProfile,
  resolveEffectiveModelProfile,
  importCalibrationProfile,
  normalizeModelRunInput,
  recordModelRun,
  getModelRunById,
  listModelRuns,
  summarizeModelPerformance,
  summarizeModelRuns: summarizeModelPerformance,
  deriveTuningRecommendations,
  exportModelPerformance,
};
