'use strict';
/**
 * Zero-Dependency Privacy-First Community Demand Telemetry & Voluntary Domain
 * Nomination Engine (`lib/community-feedback.js`).
 *
 * Implements `docs/DOMAIN-FORGE-CONTRACT.md` §6–§7:
 *   1. Opt-in sharing config (`$CREW_CONFIG_DIR/telemetry/sharing.json`,
 *      `schema: "crew.telemetry-sharing.v1"`, `0o600`, default `enabled: false`).
 *   2. Hard egress blocks (`isTelemetrySharingBlocked`) honoring `enabled !== true`,
 *      `DO_NOT_TRACK=1`, `CREW_TELEMETRY_SHARE=0`, `CREW_NO_NETWORK=1`, and `--enclave`.
 *   3. Strict allowlist anonymized community rollup (`buildAnonymizedCommunitySignal` +
 *      `serializeAllowlistedCommunitySignal`, `schema: "crew.community-signal.v1"`,
 *      hard cap `<= 2048 B`, target `< 1024 B`, zero file paths, zero prompts, zero prose).
 *   4. Bounded HTTPS POST sender (`sendCommunitySignal`, `5000 ms` timeout, `lastSentUtc`).
 *   5. Local voluntary domain nomination builder (`buildDomainNomination`), operable when
 *      sharing is `OFF`, omitting persona prose by default and redacting paths, repo names,
 *      emails, secrets, and numeric financial literals when `includeTemplate: true`.
 *
 * Pure Node.js >= 18 stdlib only. Strictly O(N) linear scanning (ReDoS-safe).
 */

const fs = require('node:fs');
const path = require('node:path');

const { OFFICIAL_HANDLES } = require('./flashmob');
const { detectRuntimeHarness } = require('./harness');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  scrubWorkstationHomePath,
  withExclusiveLock,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  MAX_FORGE_OUTPUT_BYTES,
  VALID_ARCHETYPES,
  VALID_TOOLING_NEEDS,
  resolveCustomAgent,
  validateDomainSlug,
} = require('./domain-forge');
const {
  listModelRuns,
  normalizeCoarseToolGapTag,
  normalizeForgedAgentId,
} = require('./model-profiles');
const {
  ALL_CREW_PERSONAS,
  buildForgedTelemetrySummary,
  ensureSafeTelemetryDir,
  readForgedAgentEvents,
  readWinsFromFile,
  recordForgedAgentEvent,
  resolveEffectiveConfigAndTelemetryDirs,
} = require('./hq-telemetry');
const { resolveCanonicalRepoRoot } = require('./lessons-store');

const TELEMETRY_SHARING_SCHEMA = 'crew.telemetry-sharing.v1';
const COMMUNITY_SIGNAL_SCHEMA = 'crew.community-signal.v1';
const DOMAIN_NOMINATION_SCHEMA = 'crew.domain-nomination.v1';

const DEFAULT_COMMUNITY_SIGNAL_ENDPOINT = 'https://thecrewis.here/api/crew-signal';
const DEFAULT_NOMINATION_ISSUES_URL = 'https://github.com/openasocket/CrewFlashMob/issues/new';

// Axis A caps (docs/LIMITS-AND-CAPS.md)
const MAX_COMMUNITY_SIGNAL_BYTES = 2048;
const TARGET_COMMUNITY_SIGNAL_BYTES = 1024;

// Axis B caps (docs/LIMITS-AND-CAPS.md — mirrors MAX_CONFIG_FILE_BYTES)
const MAX_SHARING_CONFIG_BYTES = 16 * 1024;

const DEFAULT_SIGNAL_PERIOD_DAYS = 30;
const MIN_SIGNAL_PERIOD_DAYS = 1;
const MAX_SIGNAL_PERIOD_DAYS = 365;
const SEND_SIGNAL_TIMEOUT_MS = 5000;

const SHARING_CONFIG_FILENAME = 'sharing.json';

const OFFICIAL_PERSONA_IDS = Object.freeze(
  Object.keys(OFFICIAL_HANDLES).filter((k) => k !== 'coordinator')
);
const OFFICIAL_PERSONA_ID_SET = new Set(OFFICIAL_PERSONA_IDS);
const VALID_ARCHETYPE_SET = new Set(VALID_ARCHETYPES);
const VALID_TOOLING_NEED_SET = new Set(VALID_TOOLING_NEEDS);

const ALLOWED_SIGNAL_HOSTS = Object.freeze(
  new Set([
    'antigravity',
    'claude',
    'codex',
    'grok',
    'gemini',
    'cursor',
    'copilot',
    'opencode',
    'pi',
    'crew',
    'unknown',
  ])
);

const ALLOWED_SIGNAL_TOP_KEYS = Object.freeze(
  new Set(['schema', 'version', 'host', 'periodDays', 'builtinUsage', 'forgedDomains'])
);

const ALLOWED_FORGED_DOMAIN_KEYS = Object.freeze(
  new Set(['domain', 'archetype', 'toolingNeed', 'runs', 'kept', 'edited', 'reused', 'toolGaps'])
);

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const FORBIDDEN_SECRET_TAG_PREFIXES = Object.freeze([
  'sk-',
  'rk-',
  'pk-',
  'ghp-',
  'gho-',
  'ghu-',
  'ghs-',
  'ghr-',
  'github-pat-',
  'xoxb-',
  'xoxp-',
  'xoxa-',
  'xoxr-',
  'akia',
  'asia',
  'aiza',
  'bearer-',
  'token-',
  'secret-',
  'apikey-',
  'api-key-',
  'password-',
  'eyjh',
]);

const GENERIC_REPO_STOPWORDS = new Set([
  'app',
  'bin',
  'cli',
  'code',
  'core',
  'crew',
  'data',
  'dev',
  'doc',
  'docs',
  'git',
  'home',
  'lib',
  'main',
  'node',
  'opt',
  'pkg',
  'repo',
  'root',
  'run',
  'src',
  'srv',
  'test',
  'tests',
  'tmp',
  'usr',
  'var',
  'web',
  'work',
  'workspace',
]);

const SEMVER_SAFE_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?$/;

class CommunityFeedbackError extends Error {
  constructor(code, message, details = {}) {
    const strMsg = String(message || '');
    super(strMsg.startsWith(`[${code}]`) ? strMsg : `[${code}] ${strMsg}`);
    this.name = 'CommunityFeedbackError';
    this.code = code;
    this.details = details;
    if (details && typeof details.blocked === 'boolean') {
      this.blocked = details.blocked;
    }
    if (details && details.reason !== undefined) {
      this.reason = details.reason;
    }
  }
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function readPackageVersionSafe() {
  try {
    const rootDir = path.resolve(__dirname, '..');
    const pkgPath = path.join(rootDir, 'package.json');
    assertNoAncestorSymlinks(pkgPath, 'package.json', rootDir);
    const raw = readRegularFileBounded(pkgPath, 65536, 'package.json', rootDir);
    const parsed = JSON.parse(raw);
    const ver = typeof parsed.version === 'string' ? parsed.version.trim() : '';
    return SEMVER_SAFE_RE.test(ver) ? ver : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function validateSignalEndpointUrl(rawEndpoint) {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) {
    throw new CommunityFeedbackError('InvalidEndpoint', 'Community signal endpoint must be a non-empty URL string');
  }
  const trimmed = rawEndpoint.trim();
  if (trimmed.length > 256 || hasControlChars(trimmed)) {
    throw new CommunityFeedbackError('InvalidEndpoint', 'Community signal endpoint exceeds length or contains control chars');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CommunityFeedbackError('InvalidEndpoint', `Invalid community signal endpoint URL: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new CommunityFeedbackError('InvalidEndpoint', 'Community signal endpoint URL must not embed credentials');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || parsed.hostname === '::1');
  if (!isHttps && !isLoopbackHttp) {
    throw new CommunityFeedbackError(
      'InsecureEndpoint',
      'Community signal endpoint must use https:// (or loopback http://127.0.0.1 for local testing)'
    );
  }
  return parsed.toString();
}

function buildDefaultSharingConfig() {
  return {
    schema: TELEMETRY_SHARING_SCHEMA,
    enabled: false,
    endpoint: DEFAULT_COMMUNITY_SIGNAL_ENDPOINT,
    lastSentUtc: null,
  };
}

function resolveTelemetrySharingPath(options = {}) {
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(options);
  const sharingPath = path.join(telemetryDir, SHARING_CONFIG_FILENAME);
  return {
    configDir,
    telemetryDir,
    env,
    sharingPath,
  };
}

function normalizeSharingConfigObject(raw, { strictEndpoint = false } = {}) {
  const base = buildDefaultSharingConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  for (const k of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) {
      throw new CommunityFeedbackError('ForbiddenConfigKey', `Forbidden prototype key '${k}' in sharing.json`);
    }
  }
  if (raw.schema !== undefined && raw.schema !== TELEMETRY_SHARING_SCHEMA) {
    throw new CommunityFeedbackError(
      'InvalidSharingSchema',
      `Expected sharing.json schema '${TELEMETRY_SHARING_SCHEMA}', got '${String(raw.schema)}'`
    );
  }
  const enabled = raw.enabled === true;
  let endpoint = DEFAULT_COMMUNITY_SIGNAL_ENDPOINT;
  if (raw.endpoint !== undefined && raw.endpoint !== null && String(raw.endpoint).trim() !== '') {
    if (strictEndpoint) {
      endpoint = validateSignalEndpointUrl(String(raw.endpoint));
    } else {
      try {
        endpoint = validateSignalEndpointUrl(String(raw.endpoint));
      } catch {
        endpoint = DEFAULT_COMMUNITY_SIGNAL_ENDPOINT;
      }
    }
  }
  let lastSentUtc = null;
  if (typeof raw.lastSentUtc === 'string' && raw.lastSentUtc.trim()) {
    const ms = Date.parse(raw.lastSentUtc.trim());
    if (Number.isFinite(ms)) {
      lastSentUtc = new Date(ms).toISOString();
    }
  }
  return {
    schema: TELEMETRY_SHARING_SCHEMA,
    enabled,
    endpoint,
    lastSentUtc,
  };
}

/**
 * Read `$CREW_CONFIG_DIR/telemetry/sharing.json` without mutating disk.
 * Defaults strictly to `{ enabled: false, ... }` when absent; fails closed on symlinks.
 */
function readTelemetrySharingConfig(options = {}) {
  const { telemetryDir, sharingPath } = resolveTelemetrySharingPath(options);
  assertNoAncestorSymlinks(telemetryDir, 'Crew telemetry directory');
  const dirSt = assertNotSymlinkIfExists(telemetryDir, 'Crew telemetry directory');
  if (!dirSt) {
    return buildDefaultSharingConfig();
  }
  if (!dirSt.isDirectory()) {
    throw new CommunityFeedbackError('InvalidTelemetryDir', `Telemetry path is not a directory: ${telemetryDir}`);
  }
  assertNoAncestorSymlinks(sharingPath, SHARING_CONFIG_FILENAME, telemetryDir);
  const st = assertNotSymlinkIfExists(sharingPath, SHARING_CONFIG_FILENAME);
  if (!st) {
    return buildDefaultSharingConfig();
  }
  if (!st.isFile()) {
    throw new CommunityFeedbackError('InvalidSharingConfig', `sharing.json is not a regular file: ${sharingPath}`);
  }
  const raw = readRegularFileBounded(sharingPath, MAX_SHARING_CONFIG_BYTES, SHARING_CONFIG_FILENAME, telemetryDir);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CommunityFeedbackError('MalformedSharingConfig', `Invalid JSON in sharing.json: ${err.message}`);
  }
  return normalizeSharingConfigObject(parsed, { strictEndpoint: false });
}

/**
 * Atomically update `$CREW_CONFIG_DIR/telemetry/sharing.json` (`0o600`, exclusive lock).
 */
function writeTelemetrySharingConfig(patch = {}, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new CommunityFeedbackError('InvalidSharingPatch', 'Sharing config patch must be an object');
  }
  for (const k of Object.getOwnPropertyNames(patch)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) {
      throw new CommunityFeedbackError('ForbiddenConfigKey', `Forbidden prototype key '${k}'`);
    }
  }
  const { telemetryDir, sharingPath } = resolveTelemetrySharingPath(options);
  ensureSafeTelemetryDir(telemetryDir);
  assertNoAncestorSymlinks(sharingPath, SHARING_CONFIG_FILENAME, telemetryDir);

  return withExclusiveLock(
    sharingPath,
    () => {
      let current = buildDefaultSharingConfig();
      const existingSt = assertNotSymlinkIfExists(sharingPath, SHARING_CONFIG_FILENAME);
      if (existingSt) {
        if (!existingSt.isFile()) {
          throw new CommunityFeedbackError('InvalidSharingConfig', `sharing.json is not a regular file: ${sharingPath}`);
        }
        const raw = readRegularFileBounded(sharingPath, MAX_SHARING_CONFIG_BYTES, SHARING_CONFIG_FILENAME, telemetryDir);
        try {
          current = normalizeSharingConfigObject(JSON.parse(raw), { strictEndpoint: false });
        } catch {
          current = buildDefaultSharingConfig();
        }
      }

      const merged = normalizeSharingConfigObject(
        {
          schema: TELEMETRY_SHARING_SCHEMA,
          enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
          endpoint: patch.endpoint !== undefined ? patch.endpoint : current.endpoint,
          lastSentUtc: patch.lastSentUtc !== undefined ? patch.lastSentUtc : current.lastSentUtc,
        },
        { strictEndpoint: patch.endpoint !== undefined }
      );

      const serialized = `${JSON.stringify(merged, null, 2)}\n`;
      if (Buffer.byteLength(serialized, 'utf8') > MAX_SHARING_CONFIG_BYTES) {
        throw new CommunityFeedbackError('SharingConfigTooLarge', 'sharing.json exceeds 16 KiB limit');
      }
      writeAtomicNoFollow(sharingPath, serialized, SHARING_CONFIG_FILENAME, 0o600, telemetryDir);
      return merged;
    },
    { label: SHARING_CONFIG_FILENAME, stopDir: telemetryDir }
  );
}

function setTelemetrySharingEnabled(enabled, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return writeTelemetrySharingConfig(
    {
      enabled: Boolean(enabled),
      ...(opts.endpoint !== undefined ? { endpoint: opts.endpoint } : {}),
    },
    opts
  );
}

function isEnvFlagTruthy(rawVal) {
  if (rawVal === undefined || rawVal === null) return false;
  const s = String(rawVal).trim().toLowerCase();
  if (!s || s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return true;
}

function isEnvFlagExplicitlyDisabled(rawVal) {
  if (rawVal === undefined || rawVal === null) return false;
  const s = String(rawVal).trim().toLowerCase();
  return s === '0' || s === 'false' || s === 'off' || s === 'no' || s === 'disabled';
}

/**
 * Evaluate all privacy and enclave hard blocks for outbound community telemetry:
 *   1. `enclave: true` / `CREW_ENCLAVE=1` / `CREW_NO_NETWORK=1`
 *   2. `DO_NOT_TRACK=1` (or any truthy non-"0" value)
 *   3. `CREW_TELEMETRY_SHARE=0` ("false" / "off" / "no" / "disabled")
 *   4. `sharing.json` `enabled !== true` (default `OFF`)
 */
function isTelemetrySharingBlocked(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);

  if (opts.enclave === true || isEnvFlagTruthy(env.CREW_ENCLAVE) || isEnvFlagTruthy(env.CREW_NO_NETWORK)) {
    return { blocked: true, reason: 'enclave_mode' };
  }
  if (isEnvFlagTruthy(env.DO_NOT_TRACK)) {
    return { blocked: true, reason: 'do_not_track' };
  }
  if (isEnvFlagExplicitlyDisabled(env.CREW_TELEMETRY_SHARE)) {
    return { blocked: true, reason: 'env_disabled' };
  }
  const config =
    opts.config && typeof opts.config === 'object'
      ? normalizeSharingConfigObject(opts.config)
      : readTelemetrySharingConfig({ configDir, telemetryDir, env });
  if (config.enabled !== true) {
    return { blocked: true, reason: 'opt_in_disabled' };
  }
  return { blocked: false, reason: null };
}

function isSafeCoarseSignalTag(rawTag) {
  const clean = normalizeCoarseToolGapTag(rawTag);
  if (!clean) return null;
  for (const prefix of FORBIDDEN_SECRET_TAG_PREFIXES) {
    if (clean.startsWith(prefix)) return null;
  }
  // Reject high-entropy hex/token-like strings (>= 20 hex chars without hyphens)
  if (clean.length >= 20 && !clean.includes('-')) {
    let hexCount = 0;
    for (let i = 0; i < clean.length; i += 1) {
      const c = clean.charCodeAt(i);
      if ((c >= 48 && c <= 57) || (c >= 97 && c <= 102)) hexCount += 1;
    }
    if (hexCount === clean.length) return null;
  }
  return clean;
}

function normalizePeriodDays(rawPeriodDays) {
  if (rawPeriodDays === undefined || rawPeriodDays === null) {
    return DEFAULT_SIGNAL_PERIOD_DAYS;
  }
  if (typeof rawPeriodDays === 'boolean' || (typeof rawPeriodDays === 'string' && !/^\d+$/.test(rawPeriodDays.trim()))) {
    throw new CommunityFeedbackError(
      'InvalidPeriodDays',
      `Invalid periodDays '${String(rawPeriodDays)}': expected integer ${MIN_SIGNAL_PERIOD_DAYS}..${MAX_SIGNAL_PERIOD_DAYS}`
    );
  }
  const num = Number(rawPeriodDays);
  if (!Number.isInteger(num) || num < MIN_SIGNAL_PERIOD_DAYS || num > MAX_SIGNAL_PERIOD_DAYS) {
    throw new CommunityFeedbackError(
      'InvalidPeriodDays',
      `Invalid periodDays '${String(rawPeriodDays)}': expected integer ${MIN_SIGNAL_PERIOD_DAYS}..${MAX_SIGNAL_PERIOD_DAYS}`
    );
  }
  return num;
}

function resolveCanonicalSignalHost(explicitHost, env) {
  if (typeof explicitHost === 'string' && explicitHost.trim()) {
    const clean = explicitHost.trim().toLowerCase();
    return ALLOWED_SIGNAL_HOSTS.has(clean) ? clean : 'unknown';
  }
  try {
    const detected = detectRuntimeHarness(env);
    const host = detected && typeof detected.host === 'string' ? detected.host.trim().toLowerCase() : '';
    return ALLOWED_SIGNAL_HOSTS.has(host) ? host : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Strict allowlist validator & serializer for `crew.community-signal.v1`.
 * Shared identically by `telemetry share preview`, `/api/community-signal-preview`,
 * and `telemetry share send` so zero unverified fields, paths, emails, tokens, or prose
 * can ever cross the boundary.
 */
function serializeAllowlistedCommunitySignal(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new CommunityFeedbackError('InvalidSignalPayload', 'Community signal payload must be an object');
  }
  for (const key of Object.getOwnPropertyNames(rawPayload)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_SIGNAL_TOP_KEYS.has(key)) {
      throw new CommunityFeedbackError('DisallowedSignalKey', `Disallowed top-level community signal key '${key}'`);
    }
  }
  if (rawPayload.schema !== COMMUNITY_SIGNAL_SCHEMA) {
    throw new CommunityFeedbackError(
      'InvalidSignalSchema',
      `Expected schema '${COMMUNITY_SIGNAL_SCHEMA}', got '${String(rawPayload.schema)}'`
    );
  }
  const version = typeof rawPayload.version === 'string' ? rawPayload.version.trim() : '';
  if (!SEMVER_SAFE_RE.test(version)) {
    throw new CommunityFeedbackError('InvalidSignalVersion', `Invalid semver version '${String(rawPayload.version)}'`);
  }
  const host = typeof rawPayload.host === 'string' ? rawPayload.host.trim().toLowerCase() : '';
  if (!ALLOWED_SIGNAL_HOSTS.has(host)) {
    throw new CommunityFeedbackError('InvalidSignalHost', `Disallowed host '${String(rawPayload.host)}'`);
  }
  const periodDays = normalizePeriodDays(rawPayload.periodDays);

  if (!rawPayload.builtinUsage || typeof rawPayload.builtinUsage !== 'object' || Array.isArray(rawPayload.builtinUsage)) {
    throw new CommunityFeedbackError('InvalidBuiltinUsage', 'builtinUsage must be a plain object');
  }
  for (const key of Object.getOwnPropertyNames(rawPayload.builtinUsage)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || !OFFICIAL_PERSONA_ID_SET.has(key)) {
      throw new CommunityFeedbackError('DisallowedBuiltinPersonaKey', `Disallowed builtinUsage key '${key}'`);
    }
  }
  const builtinUsage = {};
  for (const pid of OFFICIAL_PERSONA_IDS) {
    const val = rawPayload.builtinUsage[pid] !== undefined ? rawPayload.builtinUsage[pid] : 0;
    if (!Number.isInteger(val) || val < 0) {
      throw new CommunityFeedbackError('InvalidBuiltinCount', `builtinUsage.${pid} must be a non-negative integer`);
    }
    builtinUsage[pid] = val;
  }

  if (!Array.isArray(rawPayload.forgedDomains)) {
    throw new CommunityFeedbackError('InvalidForgedDomains', 'forgedDomains must be an array');
  }
  const forgedDomains = [];
  for (let i = 0; i < rawPayload.forgedDomains.length; i += 1) {
    const item = rawPayload.forgedDomains[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new CommunityFeedbackError('InvalidForgedDomainEntry', `forgedDomains[${i}] must be an object`);
    }
    for (const key of Object.getOwnPropertyNames(item)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_FORGED_DOMAIN_KEYS.has(key)) {
        throw new CommunityFeedbackError(
          'DisallowedForgedDomainKey',
          `Disallowed key '${key}' in forgedDomains[${i}]`
        );
      }
    }
    const domCheck = validateDomainSlug(item.domain);
    if (!domCheck.ok) {
      throw new CommunityFeedbackError('InvalidForgedDomainSlug', `forgedDomains[${i}]: ${domCheck.error}`);
    }
    for (const prefix of FORBIDDEN_SECRET_TAG_PREFIXES) {
      if (domCheck.category.startsWith(prefix) || domCheck.specialty.startsWith(prefix)) {
        throw new CommunityFeedbackError('SecretPatternRejected', `forgedDomains[${i}] domain matched forbidden token prefix`);
      }
    }
    const archetype = typeof item.archetype === 'string' ? item.archetype.trim().toLowerCase() : '';
    if (!VALID_ARCHETYPE_SET.has(archetype)) {
      throw new CommunityFeedbackError('InvalidForgedArchetype', `forgedDomains[${i}] invalid archetype '${String(item.archetype)}'`);
    }
    const toolingNeed = typeof item.toolingNeed === 'string' ? item.toolingNeed.trim().toLowerCase() : '';
    if (!VALID_TOOLING_NEED_SET.has(toolingNeed)) {
      throw new CommunityFeedbackError('InvalidForgedToolingNeed', `forgedDomains[${i}] invalid toolingNeed '${String(item.toolingNeed)}'`);
    }
    for (const countKey of ['runs', 'kept', 'edited', 'reused']) {
      if (!Number.isInteger(item[countKey]) || item[countKey] < 0) {
        throw new CommunityFeedbackError(
          'InvalidForgedCount',
          `forgedDomains[${i}].${countKey} must be a non-negative integer`
        );
      }
    }
    if (!Array.isArray(item.toolGaps) || item.toolGaps.length > 8) {
      throw new CommunityFeedbackError('InvalidForgedToolGaps', `forgedDomains[${i}].toolGaps must be an array of <= 8 tags`);
    }
    const toolGaps = [];
    const seenGaps = new Set();
    for (let g = 0; g < item.toolGaps.length; g += 1) {
      if (typeof item.toolGaps[g] !== 'string') {
        throw new CommunityFeedbackError('InvalidForgedToolGap', `forgedDomains[${i}].toolGaps[${g}] must be a string`);
      }
      const rawGapStr = item.toolGaps[g].trim();
      const safeTag = isSafeCoarseSignalTag(rawGapStr);
      if (!safeTag || safeTag !== rawGapStr) {
        throw new CommunityFeedbackError(
          'InvalidForgedToolGap',
          `forgedDomains[${i}].toolGaps[${g}] ('${String(item.toolGaps[g])}') failed strict lowercase slug/secret check`
        );
      }
      if (!seenGaps.has(safeTag)) {
        seenGaps.add(safeTag);
        toolGaps.push(safeTag);
      }
    }

    forgedDomains.push({
      domain: domCheck.value,
      archetype,
      toolingNeed,
      runs: item.runs,
      kept: item.kept,
      edited: item.edited,
      reused: item.reused,
      toolGaps,
    });
  }

  const normalized = {
    schema: COMMUNITY_SIGNAL_SCHEMA,
    version,
    host,
    periodDays,
    builtinUsage,
    forgedDomains,
  };

  const json = JSON.stringify(normalized);
  const byteLength = Buffer.byteLength(json, 'utf8');
  if (byteLength > MAX_COMMUNITY_SIGNAL_BYTES) {
    throw new CommunityFeedbackError(
      'CommunitySignalTooLarge',
      `Serialized community signal (${byteLength} B) exceeds MAX_COMMUNITY_SIGNAL_BYTES (${MAX_COMMUNITY_SIGNAL_BYTES} B)`
    );
  }
  // Structural zero-PII assertions: no path separators, no '@', no whitespace spaces, no control chars
  if (json.includes('/') || json.includes('\\') || json.includes('@') || json.includes(' ') || hasControlChars(json)) {
    throw new CommunityFeedbackError(
      'SignalPrivacyViolation',
      'Serialized community signal contained a forbidden path separator, @ character, whitespace prose, or control byte'
    );
  }

  return {
    signal: normalized,
    json,
    byteLength,
  };
}

let cachedReadOnlySqlite = undefined;
function getReadOnlySqlite() {
  if (cachedReadOnlySqlite !== undefined) return cachedReadOnlySqlite;
  try {
    const mod = require('node:sqlite');
    cachedReadOnlySqlite = mod && typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedReadOnlySqlite = null;
  }
  return cachedReadOnlySqlite;
}

function readCachedSessionsInWindowSafe(telemetryDir, cutoffMs) {
  try {
    assertNoAncestorSymlinks(telemetryDir, 'Crew telemetry directory');
    const dirSt = assertNotSymlinkIfExists(telemetryDir, 'Crew telemetry directory');
    if (!dirSt || !dirSt.isDirectory()) return [];

    const collected = [];
    const seenSessionIds = new Set();
    const addIfInWindow = (s) => {
      if (!s || typeof s !== 'object' || Array.isArray(s) || s._empty) return;
      const ts = typeof s.endedAtUtc === 'string' ? Date.parse(s.endedAtUtc) : NaN;
      if (Number.isFinite(ts) && ts < cutoffMs) return;
      const sid = typeof s.sessionId === 'string' && s.sessionId.trim() ? s.sessionId.trim() : null;
      if (sid && seenSessionIds.has(sid)) return;
      if (sid) seenSessionIds.add(sid);
      collected.push(s);
    };

    const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
      assertNoAncestorSymlinks(p, 'Crew HQ SQLite file', telemetryDir);
      assertNotSymlinkIfExists(p, 'Crew HQ SQLite file');
    }
    const dbSt = assertNotSymlinkIfExists(dbPath, 'crew-hq.sqlite');
    const DatabaseSync = getReadOnlySqlite();
    if (dbSt && dbSt.isFile() && dbSt.size > 0 && DatabaseSync) {
      let db = null;
      try {
        db = new DatabaseSync(dbPath, { open: true, readOnly: true });
        const tableRow = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions_cache'")
          .get();
        if (tableRow) {
          const rows = db.prepare('SELECT payload_json FROM sessions_cache').all();
          for (const row of rows) {
            try {
              addIfInWindow(JSON.parse(row.payload_json));
            } catch {
              // Skip malformed row
            }
          }
        }
      } catch {
        // Fall through cleanly to read-only JSON cache check
      } finally {
        if (db) {
          try {
            db.close();
          } catch {}
        }
      }
    }

    const jsonPath = path.join(telemetryDir, 'sessions-cache.json');
    assertNoAncestorSymlinks(jsonPath, 'sessions-cache.json', telemetryDir);
    const jsonSt = assertNotSymlinkIfExists(jsonPath, 'sessions-cache.json');
    if (jsonSt && jsonSt.isFile() && jsonSt.size > 0 && jsonSt.size <= 16 * 1024 * 1024) {
      try {
        const parsed = JSON.parse(
          readRegularFileBounded(jsonPath, 16 * 1024 * 1024, 'sessions-cache.json', telemetryDir)
        );
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const val of Object.values(parsed)) {
            addIfInWindow(val && typeof val === 'object' && val.data ? val.data : val);
          }
        }
      } catch {
        // Ignore malformed JSON cache
      }
    }

    return collected;
  } catch (err) {
    if (err && (err.code === 'ELOOP' || /symlink|PathEscape|PathTraversal/i.test(`${String(err.code || '')} ${String(err.message || '')}`))) {
      throw err;
    }
    return [];
  }
}

/**
 * Build a strictly allowlisted, zero-PII `crew.community-signal.v1` rollup
 * (`<= 2048 B`, target `< 1024 B`) exclusively from `$CREW_CONFIG_DIR/telemetry/`.
 */
function buildAnonymizedCommunitySignal(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const periodDays = normalizePeriodDays(opts.periodDays);
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const cutoffMs = nowMs - periodDays * 24 * 60 * 60 * 1000;

  const version = readPackageVersionSafe();
  const host = resolveCanonicalSignalHost(opts.host, env);

  const builtinUsage = {};
  for (const pid of OFFICIAL_PERSONA_IDS) {
    builtinUsage[pid] = 0;
  }

  // 1. Cached session persona mentions within periodDays (from telemetryDir only — zero home-dir crawl)
  const cachedSessions = readCachedSessionsInWindowSafe(telemetryDir, cutoffMs);
  const sessionCounts = new Map();
  for (const s of cachedSessions) {
    if (!Array.isArray(s.personas)) continue;
    for (const rawPid of s.personas) {
      const pid = String(rawPid || '').trim().toLowerCase();
      if (OFFICIAL_PERSONA_ID_SET.has(pid)) {
        sessionCounts.set(pid, (sessionCounts.get(pid) || 0) + 1);
      }
    }
  }

  // 2. Model runs within periodDays
  let runs = [];
  try {
    const listed = listModelRuns({ env, telemetryDir, readOnly: true });
    runs = (listed && Array.isArray(listed.runs) ? listed.runs : []).filter((r) => {
      const ts = typeof r.recordedAt === 'string' ? Date.parse(r.recordedAt) : NaN;
      return !Number.isFinite(ts) || ts >= cutoffMs;
    });
  } catch (err) {
    if (err && /symlink/i.test(String(err.message || ''))) throw err;
    runs = [];
  }

  const runCounts = new Map();
  for (const r of runs) {
    const pid = typeof r.personaId === 'string' ? r.personaId.trim().toLowerCase() : '';
    if (OFFICIAL_PERSONA_ID_SET.has(pid)) {
      runCounts.set(pid, (runCounts.get(pid) || 0) + 1);
    }
  }

  // 3. Verified wins within periodDays (fallback signal when sessions/model_runs are 0)
  let wins = [];
  try {
    const winsPath = path.join(telemetryDir, 'wins.jsonl');
    const dirSt = assertNotSymlinkIfExists(telemetryDir, 'Crew telemetry directory');
    if (dirSt && dirSt.isDirectory()) {
      assertNoAncestorSymlinks(winsPath, 'wins.jsonl', telemetryDir);
      const winsSt = assertNotSymlinkIfExists(winsPath, 'wins.jsonl');
      if (winsSt && winsSt.isFile()) {
        wins = readWinsFromFile(winsPath, telemetryDir).filter((w) => {
          if (!w || !w.verified) return false;
          const ts = typeof w.timestampUtc === 'string' ? Date.parse(w.timestampUtc) : NaN;
          return !Number.isFinite(ts) || ts >= cutoffMs;
        });
      }
    }
  } catch (err) {
    if (err && (err.code === 'ELOOP' || /symlink|PathEscape|PathTraversal/i.test(`${String(err.code || '')} ${String(err.message || '')}`))) {
      throw err;
    }
    wins = [];
  }
  const winCounts = new Map();
  for (const w of wins) {
    const pid = typeof w.personaId === 'string' ? w.personaId.trim().toLowerCase() : '';
    if (OFFICIAL_PERSONA_ID_SET.has(pid)) {
      winCounts.set(pid, (winCounts.get(pid) || 0) + 1);
    }
  }

  for (const pid of OFFICIAL_PERSONA_IDS) {
    builtinUsage[pid] = Math.max(
      (sessionCounts.get(pid) || 0) + (runCounts.get(pid) || 0),
      winCounts.get(pid) || 0
    );
  }

  // 4. Forged-agent lifecycle events & model_runs aggregated by (domain, archetype)
  const events = readForgedAgentEvents({ configDir, telemetryDir, env }).filter((ev) => {
    const ts = typeof ev.tsUtc === 'string' ? Date.parse(ev.tsUtc) : NaN;
    return !Number.isFinite(ts) || ts >= cutoffMs;
  });

  const groupMap = new Map();
  const agentMetaById = new Map();

  const ensureGroup = (rawDomain, rawArchetype, rawToolingNeed) => {
    const domCheck = validateDomainSlug(rawDomain);
    if (!domCheck.ok) return null;
    for (const prefix of FORBIDDEN_SECRET_TAG_PREFIXES) {
      if (domCheck.category.startsWith(prefix) || domCheck.specialty.startsWith(prefix)) {
        return null;
      }
    }
    const archetype =
      typeof rawArchetype === 'string' && VALID_ARCHETYPE_SET.has(rawArchetype.trim().toLowerCase())
        ? rawArchetype.trim().toLowerCase()
        : 'investigator';
    const toolingNeed =
      typeof rawToolingNeed === 'string' && VALID_TOOLING_NEED_SET.has(rawToolingNeed.trim().toLowerCase())
        ? rawToolingNeed.trim().toLowerCase()
        : 'none';
    const key = `${domCheck.value}|${archetype}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        domain: domCheck.value,
        archetype,
        toolingNeed,
        runs: 0,
        keptAgents: new Set(),
        keptCountFallback: 0,
        editedAgents: new Set(),
        editedCountFallback: 0,
        reused: 0,
        toolGapSet: new Set(),
      });
    } else {
      const existing = groupMap.get(key);
      if (toolingNeed === 'required' || (toolingNeed === 'optional' && existing.toolingNeed === 'none')) {
        existing.toolingNeed = toolingNeed;
      }
    }
    return groupMap.get(key);
  };

  for (const ev of events) {
    if (ev.domain && ev.archetype) {
      agentMetaById.set(ev.agentId, {
        domain: ev.domain,
        archetype: ev.archetype,
        toolingNeed: ev.toolingNeed || 'none',
      });
    }
    const resolvedMeta = (ev.domain && ev.archetype)
      ? { domain: ev.domain, archetype: ev.archetype, toolingNeed: ev.toolingNeed }
      : agentMetaById.get(ev.agentId);
    if (!resolvedMeta) continue;

    const grp = ensureGroup(resolvedMeta.domain, resolvedMeta.archetype, resolvedMeta.toolingNeed);
    if (!grp) continue;

    if (ev.event === 'kept_project' || ev.event === 'kept_global') {
      grp.keptAgents.add(ev.agentId);
    } else if (ev.event === 'edited' || ev.event === 'evolved') {
      grp.editedAgents.add(ev.agentId);
    } else if (ev.event === 'reused') {
      grp.reused += 1;
    }

    for (const rawGap of Array.isArray(ev.toolGaps) ? ev.toolGaps : []) {
      const safeTag = isSafeCoarseSignalTag(rawGap);
      if (safeTag && grp.toolGapSet.size < 8) {
        grp.toolGapSet.add(safeTag);
      }
    }
  }

  for (const r of runs) {
    if (!r || !r.forgedDomain) continue;
    const grp = ensureGroup(
      r.forgedDomain,
      r.forgedArchetype || 'investigator',
      r.forgedToolingNeed || 'none'
    );
    if (!grp) continue;
    grp.runs += 1;
    for (const rawGap of Array.isArray(r.forgedToolGaps) ? r.forgedToolGaps : []) {
      const safeTag = isSafeCoarseSignalTag(rawGap);
      if (safeTag && grp.toolGapSet.size < 8) {
        grp.toolGapSet.add(safeTag);
      }
    }
  }

  const allForgedDomains = [...groupMap.values()]
    .map((g) => ({
      domain: g.domain,
      archetype: g.archetype,
      toolingNeed: g.toolingNeed,
      runs: g.runs,
      kept: g.keptAgents.size + g.keptCountFallback,
      edited: g.editedAgents.size + g.editedCountFallback,
      reused: g.reused,
      toolGaps: [...g.toolGapSet].slice(0, 8),
    }))
    .sort((a, b) => {
      const retA = a.kept + a.reused;
      const retB = b.kept + b.reused;
      return (
        retB - retA ||
        b.reused - a.reused ||
        b.runs - a.runs ||
        (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0) ||
        (a.archetype < b.archetype ? -1 : a.archetype > b.archetype ? 1 : 0)
      );
    });

  // Fit comfortably within TARGET_COMMUNITY_SIGNAL_BYTES (< 1024 B) when > 6 domains,
  // and unconditionally <= MAX_COMMUNITY_SIGNAL_BYTES - 1 (2047 B) so CLI `--json` + '\n' <= 2048 B.
  const hardSignalJsonBudget = MAX_COMMUNITY_SIGNAL_BYTES - 1;
  let candidateDomains = allForgedDomains.slice(0, 16);
  const makeCandidate = (domList) => ({
    schema: COMMUNITY_SIGNAL_SCHEMA,
    version,
    host,
    periodDays,
    builtinUsage,
    forgedDomains: domList,
  });

  while (
    candidateDomains.length > 4 &&
    Buffer.byteLength(JSON.stringify(makeCandidate(candidateDomains)), 'utf8') > TARGET_COMMUNITY_SIGNAL_BYTES
  ) {
    candidateDomains = candidateDomains.slice(0, candidateDomains.length - 1);
  }
  while (
    candidateDomains.length > 0 &&
    Buffer.byteLength(JSON.stringify(makeCandidate(candidateDomains)), 'utf8') > hardSignalJsonBudget
  ) {
    candidateDomains = candidateDomains.slice(0, candidateDomains.length - 1);
  }

  return serializeAllowlistedCommunitySignal(makeCandidate(candidateDomains)).signal;
}

/**
 * Send the anonymized `crew.community-signal.v1` rollup over HTTPS POST (`5000 ms` timeout).
 * Refuses fail-closed unless `dryRun: true` OR sharing is explicitly enabled and unblocked.
 */
async function sendCommunitySignal(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);
  const dryRun = Boolean(opts.dryRun);
  const sharingConfig = readTelemetrySharingConfig({ configDir, telemetryDir, env });
  const block = isTelemetrySharingBlocked({
    configDir,
    telemetryDir,
    env,
    enclave: Boolean(opts.enclave),
    config: sharingConfig,
  });

  const targetEndpoint =
    opts.endpoint !== undefined && opts.endpoint !== null && String(opts.endpoint).trim() !== ''
      ? validateSignalEndpointUrl(String(opts.endpoint))
      : validateSignalEndpointUrl(sharingConfig.endpoint || DEFAULT_COMMUNITY_SIGNAL_ENDPOINT);

  const rawSignal = buildAnonymizedCommunitySignal({
    periodDays: opts.periodDays,
    configDir,
    telemetryDir,
    env,
    host: opts.host,
  });
  const serialized = serializeAllowlistedCommunitySignal(rawSignal);

  if (dryRun) {
    return capFeedbackOutput({
      ok: true,
      schema: COMMUNITY_SIGNAL_SCHEMA,
      dryRun: true,
      sent: false,
      blocked: block.blocked,
      blockReason: block.reason,
      endpoint: targetEndpoint,
      byteLength: serialized.byteLength,
      signal: serialized.signal,
    });
  }

  if (block.blocked) {
    throw new CommunityFeedbackError(
      'TelemetrySharingBlocked',
      `Community signal sharing is blocked (${block.reason}). Run 'crew-flashmob telemetry share on' to opt in.`,
      { blocked: true, reason: block.reason }
    );
  }

  const fetchFn = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new CommunityFeedbackError('FetchUnavailable', 'No fetch implementation available for sendCommunitySignal');
  }

  const timeoutMs =
    Number.isInteger(opts.timeoutMs) && opts.timeoutMs >= 100 && opts.timeoutMs <= 30000
      ? opts.timeoutMs
      : SEND_SIGNAL_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  let response;
  try {
    response = await fetchFn(targetEndpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'user-agent': `crew-flashmob/${serialized.signal.version}`,
      },
      body: serialized.json,
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort = Boolean(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || ''))));
    throw new CommunityFeedbackError(
      isAbort ? 'SignalTimeout' : 'SignalNetworkError',
      isAbort
        ? `Community signal POST timed out after ${timeoutMs}ms`
        : `Community signal POST failed: ${err && err.message ? err.message : String(err)}`
    );
  } finally {
    clearTimeout(timer);
  }

  if (response && response.redirected === true) {
    throw new CommunityFeedbackError(
      'SignalRedirectBlocked',
      'Community signal endpoint attempted an HTTP redirect, which is forbidden'
    );
  }

  const status = response && typeof response.status === 'number' ? response.status : 0;
  if (status >= 300 && status < 400) {
    throw new CommunityFeedbackError(
      'SignalRedirectBlocked',
      `Community signal endpoint returned redirect HTTP ${status}, which is forbidden`,
      { status }
    );
  }
  const isOk = Boolean(response && (response.ok === true || (status >= 200 && status < 300)));
  if (!isOk) {
    throw new CommunityFeedbackError(
      'SignalEndpointError',
      `Community signal endpoint returned HTTP ${status || 'error'}`,
      { status }
    );
  }

  const sentAtUtc = new Date().toISOString();
  writeTelemetrySharingConfig({ lastSentUtc: sentAtUtc }, { configDir, telemetryDir, env });

  return capFeedbackOutput({
    ok: true,
    schema: COMMUNITY_SIGNAL_SCHEMA,
    dryRun: false,
    sent: true,
    status: status || 200,
    endpoint: targetEndpoint,
    sentAtUtc,
    byteLength: serialized.byteLength,
    forgedDomainsCount: serialized.signal.forgedDomains.length,
    signal: serialized.signal,
  });
}

function isEmailChar(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 46 ||
    code === 95 ||
    code === 45 ||
    code === 43
  );
}

function scrubEmailsLinear(input) {
  if (!input || !input.includes('@')) return input;
  let out = '';
  let cursor = 0;
  while (cursor < input.length) {
    const atIdx = input.indexOf('@', cursor);
    if (atIdx === -1) {
      out += input.slice(cursor);
      break;
    }
    let left = atIdx;
    while (left > cursor && isEmailChar(input.charCodeAt(left - 1))) {
      left -= 1;
    }
    let right = atIdx + 1;
    let sawDot = false;
    while (right < input.length && isEmailChar(input.charCodeAt(right))) {
      if (input.charCodeAt(right) === 46) sawDot = true;
      right += 1;
    }
    while (right > atIdx + 1 && input.charCodeAt(right - 1) === 46) {
      right -= 1;
    }
    const localLen = atIdx - left;
    const domainPart = input.slice(atIdx + 1, right);
    if (localLen >= 1 && domainPart.length >= 3 && sawDot && !domainPart.startsWith('.')) {
      out += input.slice(cursor, left) + '<REDACTED_EMAIL>';
      cursor = right;
    } else {
      out += input.slice(cursor, atIdx + 1);
      cursor = atIdx + 1;
    }
  }
  return out;
}

function isUnixPathBodyChar(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 46 ||
    code === 95 ||
    code === 45 ||
    code === 43 ||
    code === 47 ||
    code === 126 ||
    code === 37
  );
}

function isWinPathBodyChar(code) {
  return isUnixPathBodyChar(code) || code === 92;
}

function isPathStartBoundary(prevCode) {
  return (
    prevCode <= 32 ||
    prevCode === 34 || // "
    prevCode === 39 || // '
    prevCode === 96 || // `
    prevCode === 40 || // (
    prevCode === 91 || // [
    prevCode === 123 || // {
    prevCode === 60 || // <
    prevCode === 61 || // =
    prevCode === 44 || // ,
    prevCode === 59 || // ;
    prevCode === 58 || // :
    prevCode === 124 // |
  );
}

function trimTrailingPathPunct(str, start, end, minEnd) {
  let cur = end;
  while (cur > minEnd && (str[cur - 1] === '.' || str[cur - 1] === '-' || str[cur - 1] === '_')) {
    if (str[cur - 1] === '.') cur -= 1;
    else break;
  }
  return Math.max(start, cur);
}

function scrubFilesystemPathsLinear(input) {
  if (!input) return '';
  let out = '';
  let i = 0;
  while (i < input.length) {
    const c = input.charCodeAt(i);
    const prevCode = i > 0 ? input.charCodeAt(i - 1) : 32;
    const atBoundary = isPathStartBoundary(prevCode);

    // 1. file:/... or file://... URI
    if (
      atBoundary &&
      (c === 102 || c === 70) &&
      input.slice(i, i + 6).toLowerCase() === 'file:/'
    ) {
      let end = i + 6;
      while (end < input.length && (isWinPathBodyChar(input.charCodeAt(end)) || input.charCodeAt(end) === 58)) {
        end += 1;
      }
      end = trimTrailingPathPunct(input, i, end, i + 6);
      out += '<REDACTED_PATH>';
      i = end;
      continue;
    }

    // 2. Windows drive path (e.g. C:\dir\file or C:/dir/file) or UNC path (\\server\share)
    if (
      atBoundary &&
      (((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) &&
        i + 2 < input.length &&
        input.charCodeAt(i + 1) === 58 &&
        (input.charCodeAt(i + 2) === 92 || input.charCodeAt(i + 2) === 47))
    ) {
      let end = i + 3;
      while (end < input.length && isWinPathBodyChar(input.charCodeAt(end))) end += 1;
      end = trimTrailingPathPunct(input, i, end, i + 3);
      out += '<REDACTED_PATH>';
      i = end;
      continue;
    }

    if (atBoundary && c === 92 && i + 1 < input.length && input.charCodeAt(i + 1) === 92) {
      let end = i + 2;
      while (end < input.length && isWinPathBodyChar(input.charCodeAt(end))) end += 1;
      end = trimTrailingPathPunct(input, i, end, i + 2);
      out += '<REDACTED_PATH>';
      i = end;
      continue;
    }

    // 3. Home-relative path (~/... or ~\...)
    if (
      atBoundary &&
      c === 126 &&
      i + 1 < input.length &&
      (input.charCodeAt(i + 1) === 47 || input.charCodeAt(i + 1) === 92)
    ) {
      let end = i + 2;
      while (end < input.length && isWinPathBodyChar(input.charCodeAt(end))) end += 1;
      end = trimTrailingPathPunct(input, i, end, i + 2);
      out += '<REDACTED_PATH>';
      i = end;
      continue;
    }

    // 4. Relative ./, ../, or dot-directory (.crew/..., .local/..., .config/..., .maestro/...)
    if (atBoundary && c === 46 && i + 1 < input.length) {
      const n1 = input.charCodeAt(i + 1);
      if (n1 === 47 || n1 === 92) {
        let end = i + 2;
        while (end < input.length && isWinPathBodyChar(input.charCodeAt(end))) end += 1;
        end = trimTrailingPathPunct(input, i, end, i + 2);
        out += '<REDACTED_PATH>';
        i = end;
        continue;
      }
      if (
        n1 === 46 &&
        i + 2 < input.length &&
        (input.charCodeAt(i + 2) === 47 || input.charCodeAt(i + 2) === 92)
      ) {
        let end = i + 3;
        while (end < input.length && isWinPathBodyChar(input.charCodeAt(end))) end += 1;
        end = trimTrailingPathPunct(input, i, end, i + 3);
        out += '<REDACTED_PATH>';
        i = end;
        continue;
      }
      // Dot-directory prefix: .<alnum_-]{1,32}/<rest>
      let dotSegEnd = i + 1;
      while (dotSegEnd < input.length && dotSegEnd - (i + 1) <= 32) {
        const dc = input.charCodeAt(dotSegEnd);
        const isIdent =
          (dc >= 65 && dc <= 90) ||
          (dc >= 97 && dc <= 122) ||
          (dc >= 48 && dc <= 57) ||
          dc === 95 ||
          dc === 45;
        if (!isIdent) break;
        dotSegEnd += 1;
      }
      if (
        dotSegEnd > i + 1 &&
        dotSegEnd + 1 < input.length &&
        (input.charCodeAt(dotSegEnd) === 47 || input.charCodeAt(dotSegEnd) === 92) &&
        isWinPathBodyChar(input.charCodeAt(dotSegEnd + 1))
      ) {
        let end = dotSegEnd + 1;
        while (end < input.length && isWinPathBodyChar(input.charCodeAt(end))) end += 1;
        end = trimTrailingPathPunct(input, i, end, dotSegEnd + 1);
        out += '<REDACTED_PATH>';
        i = end;
        continue;
      }
    }

    // 5. Absolute POSIX path (/seg1/seg2... or /file.ext) — preserves GAAP/IFRS & https://...
    if (atBoundary && prevCode !== 47 && c === 47 && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      const nextIsSeg =
        (next >= 65 && next <= 90) ||
        (next >= 97 && next <= 122) ||
        (next >= 48 && next <= 57) ||
        next === 46 ||
        next === 95;
      if (nextIsSeg) {
        let end = i + 1;
        let slashCount = 1;
        let hasFileExt = false;
        while (end < input.length && isUnixPathBodyChar(input.charCodeAt(end))) {
          if (input.charCodeAt(end) === 47) slashCount += 1;
          if (input.charCodeAt(end) === 46) hasFileExt = true;
          end += 1;
        }
        end = trimTrailingPathPunct(input, i, end, i + 2);
        if (slashCount >= 2 || hasFileExt) {
          out += '<REDACTED_PATH>';
          i = end;
          continue;
        }
      }
    }

    out += input[i];
    i += 1;
  }
  return out;
}

function redactValueTokenPreservingWrap(rawWord) {
  let lead = '';
  let trail = '';
  let core = String(rawWord || '');
  while (core.length > 0 && '"\'`([<'.includes(core[0])) {
    lead += core[0];
    core = core.slice(1);
  }
  while (core.length > 0 && '"\'`)]>.,;:'.includes(core[core.length - 1])) {
    trail = core[core.length - 1] + trail;
    core = core.slice(0, -1);
  }
  return `${lead}<REDACTED_SECRET>${trail}`;
}

function scrubSecretsAndTokensLinear(input) {
  if (!input) return '';
  const tokenStartRe =
    /^(?:(?:sk|rk|pk)_(?:live|test|proj)_[A-Za-z0-9_-]{8,}|(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?)$/;
  const kvSecretKeyRe =
    /^(?:api[_-]?key|apikey|secret|secret[_-]?key|token|password|passwd|pwd|auth[_-]?token|access[_-]?key|access[_-]?token|client[_-]?secret|private[_-]?key)$/i;

  const words = input.split(/(\s+)/);
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!w || /^\s+$/.test(w)) continue;

    // Strip wrapping punctuation EXCEPT ':' and '=' first so trailing `api_key:` / `password=` are preserved
    let lead = '';
    let trail = '';
    let core = w;
    while (core.length > 0 && '"\'`([<'.includes(core[0])) {
      lead += core[0];
      core = core.slice(1);
    }
    while (core.length > 0 && '"\'`)]>.,;'.includes(core[core.length - 1])) {
      trail = core[core.length - 1] + trail;
      core = core.slice(0, -1);
    }

    if (!core) continue;

    // 1. Spaced `key: <value>` or `key= <value>`
    if ((core.endsWith(':') || core.endsWith('=')) && core.length > 1) {
      const keyCandidate = core.slice(0, -1);
      if (kvSecretKeyRe.test(keyCandidate) && i + 2 < words.length && words[i + 2].trim().length > 0) {
        words[i + 2] = redactValueTokenPreservingWrap(words[i + 2]);
        i += 2;
        continue;
      }
      trail = core[core.length - 1] + trail;
      core = keyCandidate;
      if (!core) continue;
    }

    // 2. Spaced `key : <value>`, `key = <value>`, or `key :<value>` / `key =<value>`
    if (kvSecretKeyRe.test(core) && i + 2 < words.length) {
      const nextTok = words[i + 2];
      if ((nextTok === '=' || nextTok === ':') && i + 4 < words.length && words[i + 4].trim().length > 0) {
        words[i + 4] = redactValueTokenPreservingWrap(words[i + 4]);
        i += 4;
        continue;
      }
      if ((nextTok.startsWith('=') || nextTok.startsWith(':')) && nextTok.length > 1) {
        words[i + 2] = `${nextTok[0]}${redactValueTokenPreservingWrap(nextTok.slice(1))}`;
        i += 2;
        continue;
      }
    }

    // 3. Bearer <token>
    if (/^bearer$/i.test(core) && i + 2 < words.length && words[i + 2].trim().length >= 6) {
      words[i + 2] = redactValueTokenPreservingWrap(words[i + 2]);
      i += 2;
      continue;
    }

    // 4. Inline `key=value` or `key:value`
    const eqIdx = core.indexOf('=');
    const colonIdx = core.indexOf(':');
    const sepIdx = eqIdx > 0 ? eqIdx : colonIdx;
    if (sepIdx > 0) {
      const k = core.slice(0, sepIdx);
      const v = core.slice(sepIdx + 1);
      if (kvSecretKeyRe.test(k) && v.length > 0) {
        words[i] = `${lead}${k}${core[sepIdx]}<REDACTED_SECRET>${trail}`;
        continue;
      }
      if (tokenStartRe.test(v)) {
        words[i] = `${lead}${k}${core[sepIdx]}<REDACTED_SECRET>${trail}`;
        continue;
      }
    }

    // 5. Known token/API-key prefix or high-entropy >= 32-char mixed secret literal
    if (tokenStartRe.test(core)) {
      words[i] = `${lead}<REDACTED_SECRET>${trail}`;
      continue;
    }
    if (core.length >= 32 && /^[A-Za-z0-9+/_=-]+$/.test(core) && /\d/.test(core) && /[A-Za-z]/.test(core)) {
      words[i] = `${lead}<REDACTED_SECRET>${trail}`;
    }
  }
  return words.join('');
}

function scrubFinancialLiteralsLinear(input) {
  if (!input) return '';
  // 1. Explicit currency symbols ($, €, £, ¥) followed by optional spaces and digits
  let out = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '$' || ch === '€' || ch === '£' || ch === '¥') {
      let digitStart = i + 1;
      let spaces = 0;
      while (digitStart < input.length && spaces < 4 && (input[digitStart] === ' ' || input[digitStart] === '\t')) {
        digitStart += 1;
        spaces += 1;
      }
      if (digitStart < input.length && input.charCodeAt(digitStart) >= 48 && input.charCodeAt(digitStart) <= 57) {
        let end = digitStart;
        while (end < input.length) {
          const c = input.charCodeAt(end);
          if ((c >= 48 && c <= 57) || c === 44 || c === 46) {
            end += 1;
          } else {
            break;
          }
        }
        const tail2 = input.slice(end, end + 2).toLowerCase();
        const tail1 = input.slice(end, end + 1).toLowerCase();
        if (tail2 === 'bn' || tail2 === 'mn' || tail2 === 'mm') end += 2;
        else if (tail1 === 'k' || tail1 === 'm' || tail1 === 'b' || tail1 === 't') end += 1;
        while (end > digitStart + 1 && (input[end - 1] === '.' || input[end - 1] === ',')) end -= 1;
        out += '<REDACTED_AMOUNT>';
        i = end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  // 2. ISO currency codes (USD, EUR, GBP, JPY, CAD, AUD, CHF), comma-grouped numbers,
  //    decimal numbers (9.95, 2.5M, 4520.50), magnitude numbers (250k, 10M, 5bn), and >= 5-digit integers
  const tokens = out.split(/(\s+)/);
  const currencyCodes = new Set(['usd', 'eur', 'gbp', 'jpy', 'cad', 'aud', 'chf']);
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (!tok || /^\s+$/.test(tok)) continue;
    const cleanLower = tok.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').toLowerCase();
    if (currencyCodes.has(cleanLower) && t + 2 < tokens.length) {
      const nextCore = tokens[t + 2].replace(/^[^0-9]+|[^0-9A-Za-z.,]+$/g, '');
      if (/^\d[\d,.]*(?:[kmbt]|bn|mn|mm)?$/i.test(nextCore)) {
        tokens[t] = '<REDACTED_AMOUNT>';
        tokens[t + 1] = '';
        tokens[t + 2] = '';
        continue;
      }
    }

    let lead = '';
    let trail = '';
    let core = tok;
    while (core.length > 0 && '"\'`(['.includes(core[0])) {
      lead += core[0];
      core = core.slice(1);
    }
    while (core.length > 0 && '"\'`)].,;:'.includes(core[core.length - 1])) {
      trail = core[core.length - 1] + trail;
      core = core.slice(0, -1);
    }
    if (!core) continue;

    const isCommaNumber = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:[kmbt]|bn|mn|mm)?$/i.test(core);
    const isDecimalAmount = /^\d+\.\d{1,4}(?:[kmbt]|bn|mn|mm)?$/i.test(core);
    const isMagnitudeAmount = /^\d+(?:\.\d+)?(?:[kmbt]|bn|mn|mm)$/i.test(core);
    const isLargeNumericLiteral = /^\d{5,}$/.test(core);
    if (isCommaNumber || isDecimalAmount || isMagnitudeAmount || isLargeNumericLiteral) {
      tokens[t] = `${lead}<REDACTED_AMOUNT>${trail}`;
      if (t + 2 < tokens.length) {
        const trailingCurrency = tokens[t + 2].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').toLowerCase();
        if (currencyCodes.has(trailingCurrency)) {
          tokens[t + 1] = '';
          tokens[t + 2] = '';
        }
      }
    }
  }
  return tokens.join('');
}

function replaceCaseInsensitiveLinear(text, needle, replacement) {
  if (!text || !needle || needle.length < 3) return text;
  const lowerHay = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const idx = lowerHay.indexOf(lowerNeedle, cursor);
    if (idx === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, idx) + replacement;
    cursor = idx + needle.length;
  }
  return out;
}

/**
 * Redact workstation home paths, filesystem paths, repo names, emails, secrets/tokens,
 * and numeric financial literals from custom persona prose in strictly O(N) time.
 */
function redactSensitiveTemplateProse(rawText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  let out = String(rawText ?? '');
  if (!out) return '';

  // Scrub file:// URIs and explicit filesystem paths before home-path replacement so
  // `file:///<home>/doc.xlsx` becomes `<REDACTED_PATH>` directly instead of `file://~/...`
  out = scrubEmailsLinear(out);
  out = scrubSecretsAndTokensLinear(out);
  out = scrubFilesystemPathsLinear(out);
  out = scrubWorkstationHomePath(out, env, {
    workspaceRoot: opts.cwd || null,
    scrubTmpDir: true,
  });
  out = scrubFilesystemPathsLinear(out);
  out = scrubFinancialLiteralsLinear(out);

  if (typeof opts.cwd === 'string' && opts.cwd.trim()) {
    const resolvedCwd = path.resolve(opts.cwd.trim());
    let canonicalRoot = resolvedCwd;
    try {
      canonicalRoot = resolveCanonicalRepoRoot(resolvedCwd);
    } catch {
      canonicalRoot = resolvedCwd;
    }
    const candidateNames = new Set();
    const addCandidate = (name) => {
      if (typeof name === 'string' && name.length >= 3 && !GENERIC_REPO_STOPWORDS.has(name.toLowerCase())) {
        candidateNames.add(name);
      }
    };
    addCandidate(path.basename(canonicalRoot));
    addCandidate(path.basename(resolvedCwd));
    // Walk ancestors from resolvedCwd up to canonicalRoot (or 1 parent level if basename was a generic stopword like 'src')
    let cur = resolvedCwd;
    for (let depth = 0; depth < 6; depth += 1) {
      const base = path.basename(cur);
      if (cur === canonicalRoot) {
        addCandidate(base);
        break;
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      if (GENERIC_REPO_STOPWORDS.has(base.toLowerCase()) || cur.startsWith(`${canonicalRoot}${path.sep}`)) {
        addCandidate(path.basename(parent));
      }
      cur = parent;
    }
    for (const repoName of [...candidateNames].sort((a, b) => b.length - a.length)) {
      out = replaceCaseInsensitiveLinear(out, repoName, '<REDACTED_REPO>');
    }
  }
  return out;
}

function buildRedactedAgentTemplateMarkdown(agent, options = {}) {
  const redactLine = (line) => redactSensitiveTemplateProse(line, options);
  const safeGaps = Array.isArray(agent.toolGaps)
    ? agent.toolGaps.map((g) => isSafeCoarseSignalTag(g)).filter(Boolean).slice(0, 8)
    : [];
  const frameworks = Array.isArray(agent.frameworks) && agent.frameworks.length > 0
    ? agent.frameworks.map(redactLine)
    : [`Anchor analysis in ${agent.domain} governing standards and verifiable evidence.`];
  const invariants = Array.isArray(agent.invariants) && agent.invariants.length > 0
    ? agent.invariants.map(redactLine)
    : [`Enforce ${agent.domain} boundary invariants before presenting conclusions.`];
  const antiPatterns = Array.isArray(agent.antiPatterns) && agent.antiPatterns.length > 0
    ? agent.antiPatterns.map(redactLine)
    : [`Never substitute unverified assertions for ${agent.domain} domain methodology.`];
  const toolingStrategy = Array.isArray(agent.toolingStrategy) && agent.toolingStrategy.length > 0
    ? agent.toolingStrategy.map(redactLine)
    : [`Operate with tooling_need=${agent.toolingNeed}.`];
  const lens = redactLine(agent.microsparkLens || `Which ${agent.domain} invariant breaks first?`).replace(/"/g, "'");

  return [
    '---',
    'schema: crew.agent.v1',
    `id: ${redactLine(agent.id)}`,
    `handle: ${redactLine(agent.handle || agent.id)}`,
    `code: ${agent.code || 'DX'}`,
    `domain: ${agent.domain}`,
    `archetype: ${agent.archetype}`,
    `priority: ${agent.priority}`,
    `writes_allowed: ${Boolean(agent.writesAllowed)}`,
    `verified_by: ${agent.writesAllowed ? redactLine(agent.verifiedBy || 'edgelord-redteam') : 'none'}`,
    `tooling_need: ${agent.toolingNeed}`,
    `tool_gaps: [${safeGaps.join(', ')}]`,
    'disable-model-invocation: true',
    `microspark_lens: "${lens}"`,
    '---',
    '',
    `# ${redactLine(agent.handle || agent.id)} (${agent.domain} · ${agent.archetype})`,
    '',
    '## Domain Anchor & Frameworks',
    ...frameworks.map((item) => `- ${item}`),
    '',
    '## Hard Invariants',
    ...invariants.map((item) => `- ${item}`),
    '',
    '## Domain Anti-Patterns',
    ...antiPatterns.map((item) => `- ${item}`),
    '',
    '## Tooling & Fallback Strategy',
    ...toolingStrategy.map((item) => `- ${item}`),
  ].join('\n');
}

function scrubLoneSurrogatesLinear(raw) {
  const s = String(raw ?? '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i += 1;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += s[i];
    }
  }
  return out;
}

function sliceUtf8Safe(text, maxBytes) {
  const s = scrubLoneSurrogatesLinear(text);
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = s.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return s.slice(0, lo);
}

function capFeedbackOutput(payload, maxBytes = MAX_FORGE_OUTPUT_BYTES) {
  const budget = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_FORGE_OUTPUT_BYTES;
  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= budget;
  if (fits(payload)) {
    return payload;
  }
  if (Array.isArray(payload.nominationCandidates)) {
    let items = [...payload.nominationCandidates];
    const total = items.length;
    while (items.length > 0) {
      const cand = {
        ...payload,
        nominationCandidates: items,
        truncated: true,
        omittedCount: total - items.length,
      };
      if (fits(cand)) return cand;
      items = items.slice(0, items.length - 1);
    }
    let domLimit = Array.isArray(payload.topDomains) ? Math.min(payload.topDomains.length, 3) : 0;
    let gapLimit = Array.isArray(payload.topToolGaps) ? Math.min(payload.topToolGaps.length, 3) : 0;
    while (domLimit > 0 || gapLimit > 0) {
      const cand = {
        ...payload,
        nominationCandidates: [],
        topDomains: Array.isArray(payload.topDomains) ? payload.topDomains.slice(0, domLimit) : [],
        topToolGaps: Array.isArray(payload.topToolGaps) ? payload.topToolGaps.slice(0, gapLimit) : [],
        truncated: true,
        omittedCount: total,
      };
      if (fits(cand)) return cand;
      if (gapLimit >= domLimit && gapLimit > 0) gapLimit -= 1;
      else if (domLimit > 0) domLimit -= 1;
    }
    const slimStatus = {
      ok: Boolean(payload.ok !== false),
      schema: String(payload.schema || DOMAIN_NOMINATION_SCHEMA),
      ...(payload.sharing
        ? {
            sharing: {
              enabled: Boolean(payload.sharing.enabled),
              blocked: Boolean(payload.sharing.blocked),
              blockReason: payload.sharing.blockReason || null,
            },
          }
        : {}),
      customAgentCount: Number(payload.customAgentCount || 0),
      nominationCandidates: [],
      topDomains: [],
      topToolGaps: [],
      truncated: true,
      omittedCount: total,
    };
    if (fits(slimStatus)) return slimStatus;
  }
  if (typeof payload.markdown === 'string') {
    const hasTemplate = payload.redactedTemplate !== undefined;
    let urlLimit = Math.min(1600, Math.max(64, Math.floor(budget * 0.35)));
    let gaps = Array.isArray(payload.toolGaps) ? [...payload.toolGaps] : undefined;

    const buildNomShell = (uLim, gList) => ({
      ok: Boolean(payload.ok !== false),
      schema: String(payload.schema || DOMAIN_NOMINATION_SCHEMA),
      agentId: payload.agentId,
      domain: payload.domain,
      archetype: payload.archetype,
      toolingNeed: payload.toolingNeed,
      ...(gList !== undefined ? { toolGaps: gList } : {}),
      ...(payload.reused !== undefined ? { reused: payload.reused } : {}),
      ...(payload.runs !== undefined ? { runs: payload.runs } : {}),
      ...(payload.kept !== undefined ? { kept: Boolean(payload.kept) } : {}),
      includeTemplate: Boolean(payload.includeTemplate),
      sharingEnabled: Boolean(payload.sharingEnabled),
      ...(payload.issueTitle ? { issueTitle: sliceUtf8Safe(payload.issueTitle, 96) } : {}),
      issueUrl: sliceUtf8Safe(payload.issueUrl || DEFAULT_NOMINATION_ISSUES_URL, uLim),
      markdown: '',
      ...(hasTemplate ? { redactedTemplate: '' } : {}),
      truncated: true,
    });

    let base = buildNomShell(urlLimit, gaps);
    while (Buffer.byteLength(JSON.stringify(base), 'utf8') > budget - 24 && (urlLimit > 64 || (gaps && gaps.length > 0))) {
      if (urlLimit > 64) {
        urlLimit = Math.max(64, Math.floor(urlLimit * 0.6));
      } else if (gaps && gaps.length > 0) {
        gaps = [];
      }
      base = buildNomShell(urlLimit, gaps);
    }

    const shellBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
    let mdBudget = Math.max(0, budget - shellBytes - 16);
    if (hasTemplate) {
      mdBudget = Math.floor(mdBudget / 2);
    }
    let cand = {
      ...base,
      markdown: sliceUtf8Safe(payload.markdown, mdBudget),
      ...(hasTemplate ? { redactedTemplate: sliceUtf8Safe(payload.redactedTemplate, mdBudget) } : {}),
    };
    while (!fits(cand) && mdBudget > 0) {
      mdBudget = mdBudget <= 12 ? 0 : Math.floor(mdBudget * 0.75);
      cand = {
        ...base,
        markdown: sliceUtf8Safe(payload.markdown, mdBudget),
        ...(hasTemplate ? { redactedTemplate: sliceUtf8Safe(payload.redactedTemplate, mdBudget) } : {}),
      };
    }
    if (fits(cand)) return cand;
  }
  return {
    ok: Boolean(payload && payload.ok !== false),
    schema: sliceUtf8Safe(String((payload && payload.schema) || COMMUNITY_SIGNAL_SCHEMA), 64),
    truncated: true,
  };
}

/**
 * Build a scrubbed GitHub Issue/Discussion Markdown draft + pre-filled URL to
 * nominate a high-retention forged domain expert for official Crew persona consideration.
 *
 * Works locally with zero network egress even when telemetry sharing is `OFF`.
 * Custom persona prose is omitted by default unless `includeTemplate === true`.
 */
function buildDomainNomination(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawId = typeof opts.agentId === 'string' ? opts.agentId.trim() : '';
  if (!rawId) {
    throw new CommunityFeedbackError('MissingAgentId', 'buildDomainNomination requires a non-empty agentId');
  }
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : process.cwd();
  const includeTemplate = opts.includeTemplate === true;

  let agent = resolveCustomAgent(rawId, {
    cwd,
    slug: opts.slug,
    configDir,
    env,
    scope: 'all',
  });

  const summary = buildForgedTelemetrySummary({
    cwd,
    slug: opts.slug,
    configDir,
    telemetryDir,
    env,
    agents: ALL_CREW_PERSONAS.map((p) => ({ personaId: p.personaId, sessions: 0, verifiedWins: 0 })),
  });

  const cleanLookup = normalizeForgedAgentId(rawId) || rawId.toLowerCase();
  const summaryEntry = summary.customAgents.find(
    (a) => a.id === cleanLookup || a.handle.toLowerCase() === cleanLookup
  );

  if (!agent && summaryEntry) {
    agent = {
      id: summaryEntry.id,
      handle: summaryEntry.handle,
      code: summaryEntry.code,
      domain: summaryEntry.domain,
      archetype: summaryEntry.archetype,
      priority: 40,
      writesAllowed: summaryEntry.archetype !== 'verifier',
      verifiedBy: summaryEntry.archetype === 'verifier' ? 'none' : 'edgelord-redteam',
      toolingNeed: summaryEntry.toolingNeed,
      toolGaps: summaryEntry.toolGaps,
      frameworks: [],
      invariants: [],
      antiPatterns: [],
      toolingStrategy: [],
      microsparkLens: '',
    };
  }

  if (!agent) {
    throw new CommunityFeedbackError('AgentNotFound', `Custom/forged agent '${rawId}' not found`);
  }

  const domCheck = validateDomainSlug(agent.domain);
  if (!domCheck.ok) {
    throw new CommunityFeedbackError('InvalidAgentDomain', domCheck.error);
  }

  const mergedGaps = [];
  const seenGaps = new Set();
  for (const g of [
    ...(Array.isArray(agent.toolGaps) ? agent.toolGaps : []),
    ...((summaryEntry && Array.isArray(summaryEntry.toolGaps) ? summaryEntry.toolGaps : [])),
  ]) {
    const safeTag = isSafeCoarseSignalTag(g);
    if (safeTag && !seenGaps.has(safeTag) && mergedGaps.length < 8) {
      seenGaps.add(safeTag);
      mergedGaps.push(safeTag);
    }
  }

  const reused = summaryEntry ? summaryEntry.reused : 0;
  const runs = summaryEntry ? summaryEntry.runs : 0;
  const kept = summaryEntry ? summaryEntry.kept : (agent.scope === 'project' || agent.scope === 'global');
  const sharingConfig = readTelemetrySharingConfig({ configDir, telemetryDir, env });
  const version = readPackageVersionSafe();

  let redactedTemplate = null;
  if (includeTemplate) {
    redactedTemplate = buildRedactedAgentTemplateMarkdown(
      { ...agent, domain: domCheck.value, toolGaps: mergedGaps },
      { cwd, configDir, env }
    );
  }

  const gapText = mergedGaps.length > 0 ? mergedGaps.map((g) => `\`${g}\``).join(', ') : '_none observed_';
  const mdLines = [
    `## Crew Domain Expert Nomination: \`${domCheck.value}\` (\`${agent.archetype}\`)`,
    '',
    `- **Domain:** \`${domCheck.value}\``,
    `- **Archetype:** \`${agent.archetype}\``,
    `- **Tooling Need:** \`${agent.toolingNeed}\``,
    `- **Observed Tool Gaps:** ${gapText}`,
    `- **Local Reuse Count:** \`${reused}\` (runs: \`${runs}\`, kept: \`${Boolean(kept)}\`)`,
    `- **CrewFlashMob Version:** \`v${version}\``,
  ];

  if (includeTemplate && redactedTemplate) {
    mdLines.push(
      '',
      '### Redacted Persona Skeleton (`--include-template` opt-in)',
      '',
      '```markdown',
      redactedTemplate,
      '```'
    );
  } else {
    mdLines.push(
      '',
      '_Custom persona prose omitted by default for privacy (pass `--include-template` to attach a redacted skeleton)._'
    );
  }

  const markdown = mdLines.join('\n');
  const issueTitle = `[Domain Nomination] ${domCheck.value} (${agent.archetype})`;
  const urlBody = sliceUtf8Safe(markdown, 2400);
  const params = new URLSearchParams({
    labels: 'domain-nomination',
    title: issueTitle,
    body: urlBody,
  });
  const issueUrl = `${DEFAULT_NOMINATION_ISSUES_URL}?${params.toString()}`;

  if (opts.recordNomination === true) {
    recordForgedAgentEvent(
      {
        event: 'nominated',
        agentId: agent.id,
        domain: domCheck.value,
        archetype: agent.archetype,
        toolingNeed: agent.toolingNeed,
        toolGaps: mergedGaps,
      },
      { configDir, telemetryDir, env }
    );
  }

  return capFeedbackOutput({
    ok: true,
    schema: DOMAIN_NOMINATION_SCHEMA,
    agentId: agent.id,
    domain: domCheck.value,
    archetype: agent.archetype,
    toolingNeed: agent.toolingNeed,
    toolGaps: mergedGaps,
    reused,
    runs,
    kept: Boolean(kept),
    includeTemplate,
    sharingEnabled: sharingConfig.enabled,
    issueTitle,
    issueUrl,
    markdown,
    ...(includeTemplate && redactedTemplate ? { redactedTemplate } : {}),
  });
}

function getFeedbackStatus(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : process.cwd();
  const sharingConfig = readTelemetrySharingConfig({ configDir, telemetryDir, env });
  const block = isTelemetrySharingBlocked({
    configDir,
    telemetryDir,
    env,
    enclave: Boolean(opts.enclave),
    config: sharingConfig,
  });
  const summary = buildForgedTelemetrySummary({
    cwd,
    slug: opts.slug,
    configDir,
    telemetryDir,
    env,
    agents: ALL_CREW_PERSONAS.map((p) => ({ personaId: p.personaId, sessions: 0, verifiedWins: 0 })),
  });

  return capFeedbackOutput({
    ok: true,
    schema: DOMAIN_NOMINATION_SCHEMA,
    sharing: {
      enabled: sharingConfig.enabled,
      blocked: block.blocked,
      blockReason: block.reason,
      endpoint: sharingConfig.endpoint,
      lastSentUtc: sharingConfig.lastSentUtc,
    },
    customAgentCount: summary.customAgents.length,
    nominationCandidates: summary.nominationCandidates,
    topDomains: summary.topDomains.slice(0, 8),
    topToolGaps: summary.topToolGaps.slice(0, 8),
  });
}

module.exports = {
  TELEMETRY_SHARING_SCHEMA,
  COMMUNITY_SIGNAL_SCHEMA,
  DOMAIN_NOMINATION_SCHEMA,
  DEFAULT_COMMUNITY_SIGNAL_ENDPOINT,
  DEFAULT_NOMINATION_ISSUES_URL,
  MAX_FORGE_OUTPUT_BYTES,
  MAX_COMMUNITY_SIGNAL_BYTES,
  TARGET_COMMUNITY_SIGNAL_BYTES,
  MAX_SHARING_CONFIG_BYTES,
  DEFAULT_SIGNAL_PERIOD_DAYS,
  SEND_SIGNAL_TIMEOUT_MS,
  CommunityFeedbackError,
  validateSignalEndpointUrl,
  resolveTelemetrySharingPath,
  readTelemetrySharingConfig,
  writeTelemetrySharingConfig,
  setTelemetrySharingEnabled,
  isTelemetrySharingBlocked,
  serializeAllowlistedCommunitySignal,
  buildAnonymizedCommunitySignal,
  sendCommunitySignal,
  redactSensitiveTemplateProse,
  buildDomainNomination,
  getFeedbackStatus,
  capFeedbackOutput,
};
