'use strict';
/**
 * Zero-dependency, Zero-Token Local Telemetry, Multi-Harness Session Collector,
 * & Proof-First Crew HQ VVU/Wins Store for CrewFlashMob.
 *
 * Works 100% standalone — requires NEITHER NeckBeard NOR Crew Desktop.
 *
 * Architecture & Security Invariants:
 * - Zero LLM tokens: runs purely as local Node.js code invoked on-demand or via
 *   lightweight harness Stop/SessionEnd hooks (`crew-flashmob hook-ingest`).
 * - Incremental local SQLite cache (`$CREW_CONFIG_DIR/telemetry/crew-hq.sqlite`,
 *   `0o600` POSIX mode) via built-in `node:sqlite` with automatic atomic JSON
 *   cache fallback (`sessions-cache.json`) on runtimes without `node:sqlite`.
 * - Bounded, symlink-safe ingestion (`lib/fs-safe.js`, `lstatSync` fail-closed)
 *   of local session transcripts across Claude Code, Codex CLI, and Antigravity
 *   CLI, plus `.ai-audit/` VIBES provenance, `.crew/flashmob/<slug>/board.md` audits,
 *   and the canonical `crew.verifiable-wins.v1` ledger (`wins.jsonl`).
 * - Honest Verified Value Units (VVUs): strictly matches
 *   `crew-core::ledger::compute_verified_value` — unverified claims score `0.00 VV`,
 *   deduplication by `winId` prevents double-counting, and every counted Win
 *   requires a verifiable SHA-256 proof digest & concrete evidence.
 * - Privacy: emits ONLY sanitized project basenames — never leaks raw host/home
 *   paths, credentials, or secrets into exported telemetry, status caches, or HTML.
 * - Default `--json` outputs are strictly capped at `<= 8192` UTF-8 bytes.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OFFICIAL_HANDLES, parseBoard, slugOk } = require('./flashmob');
const { detectRuntimeHarness } = require('./harness');
const {
  auditBoard,
  isRejectionVerdictBody,
  normalizeAuditPlanInput,
  selectNormalizedPlanForBoard,
  parseRosterFromBoard,
} = require('./board-audit');
const {
  CREW_WINS_SCHEMA,
  EXECUTIVE_BUCKETS,
  PERSONA_SHORT_CODES,
  aggregateCrewReport,
} = require('./report-aggregate');
const {
  isSoloNoteBody,
  isFailedLaunchBody,
  parseExecutionLinesFromBody,
} = require('./execution-accounting');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  isEphemeralTempPath,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  getHomeDir,
  resolveCrewConfigDir,
} = require('./fs-safe');
const {
  VALID_FORGED_ARCHETYPES,
  VALID_FORGED_TOOLING_NEEDS,
  computeWorkspaceHash,
  buildLiveFlashmobRunId,
  buildLiveSessionRunId,
  inferWorkDomain,
  normalizeForgedDomainSlug,
  normalizeForgedAgentId,
  normalizeCoarseToolGapTag,
  parseModelIdentity,
  isFallbackModelId,
  recordModelRun,
  getModelRunById,
  listModelRuns,
  summarizeModelPerformance,
} = require('./model-profiles');
const { recordWaveEventsDeduplicated } = require('./wave-telemetry');
const {
  resolveCanonicalRepoRoot,
  extractLessonsFromBoard,
  recordLessons,
} = require('./lessons-store');
const { parseSparkLinesFromText } = require('./brainstorm');
const {
  registerProjectWorkspace,
  listRegisteredProjectsPublic,
  readProjectsStore,
  archiveCrewReport,
  listArchivedReportsForDashboard,
  findBoardPathsInProject,
} = require('./hq-reports');

const HQ_SCHEMA_VERSION = 'crew-flashmob.hq.v1';
const MAX_HQ_OUTPUT_BYTES = 8192;
const MAX_FORGED_EVENTS_FILE_BYTES = 4 * 1024 * 1024; // Mirrors MAX_LESSONS_FILE_BYTES / MAX_BOARD_FILE_BYTES (4 MiB)
const MAX_FORGED_EVENT_LINE_BYTES = 2048;
const MAX_FORGED_EVENTS_COUNT = 8000;
const FORGED_EVENTS_FILENAME = 'forged-agents-events.jsonl';
const VALID_FORGED_LIFECYCLE_EVENTS = Object.freeze([
  'forged',
  'edited',
  'kept_project',
  'kept_global',
  'reused',
  'evolved',
  'deleted',
  'nominated',
]);
const VALID_FORGED_LIFECYCLE_EVENT_SET = new Set(VALID_FORGED_LIFECYCLE_EVENTS);
const VALID_FORGED_ARCHETYPE_SET = new Set(VALID_FORGED_ARCHETYPES);
const VALID_FORGED_TOOLING_NEED_SET = new Set(VALID_FORGED_TOOLING_NEEDS);
const FORGED_RUN_HASH_RE = /^[0-9a-f]{16}$/;
const MAX_TRANSCRIPT_SCAN_FILES = 400;
const MAX_TRANSCRIPT_READ_BYTES = 8 * 1024 * 1024;
const MAX_WINS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SMALL_JSON_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_TURN_GAP_MS = 25 * 60 * 1000;
const MAX_RECENT_SESSIONS = 80;
const MAX_RECENT_WINS = 250;

const PERSONA_BUCKET_MAP = Object.freeze(
  Object.fromEntries(
    EXECUTIVE_BUCKETS.flatMap((b) => b.personas.map((p) => [p, b.id]))
  )
);

const ALL_CREW_PERSONAS = Object.freeze(
  Object.entries(OFFICIAL_HANDLES)
    .filter(([id]) => id !== 'coordinator')
    .map(([id, displayName]) => ({
      personaId: id,
      displayName,
      code: PERSONA_SHORT_CODES[id] || displayName.slice(0, 2).toUpperCase(),
      primaryBucket: PERSONA_BUCKET_MAP[id] || (id === 'headhoncho' ? 'product' : 'scalability'),
    }))
);

const PERSONA_MATCH_KEYS = Object.freeze(
  ALL_CREW_PERSONAS.map((p) => ({
    personaId: p.personaId,
    displayName: p.displayName,
    tokens: [
      `/${p.personaId}`,
      `@${p.personaId}`,
      `"${p.personaId}"`,
      `persona:${p.personaId}`,
      `crew-${p.personaId}`,
      p.displayName.toLowerCase(),
    ],
  }))
);

// Built-in USD per 1M tokens model rate table (matches industry public pricing)
const MODEL_RATES_PER_M = Object.freeze({
  'claude-opus-4-6': { in: 5.0, out: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-5': { in: 5.0, out: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4': { in: 15.0, out: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4-6': { in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4': { in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { in: 1.0, out: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  'claude-haiku-3-5': { in: 0.8, out: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  'gpt-5': { in: 2.5, out: 10.0, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-4o': { in: 2.5, out: 10.0, cacheRead: 1.25, cacheWrite: 2.5 },
  'o3': { in: 2.0, out: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  'o4-mini': { in: 1.1, out: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  'codex': { in: 2.5, out: 10.0, cacheRead: 0.25, cacheWrite: 2.5 },
  'gemini-2.5-pro': { in: 1.25, out: 10.0, cacheRead: 0.31, cacheWrite: 1.25 },
  'gemini-2.5-flash': { in: 0.15, out: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 },
  'gemini-4': { in: 1.25, out: 10.0, cacheRead: 0.31, cacheWrite: 1.25 },
  'grok-4': { in: 3.0, out: 15.0, cacheRead: 0.75, cacheWrite: 3.0 },
  default: { in: 2.0, out: 8.0, cacheRead: 0.2, cacheWrite: 2.0 },
});

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function safeNonNeg(n) {
  const num = Number(n);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function lexCompare(a, b) {
  const l = String(a ?? '');
  const r = String(b ?? '');
  if (l < r) return -1;
  if (l > r) return 1;
  return 0;
}

function sanitizeText(raw, maxLen = 180) {
  const s = String(raw ?? '').trim();
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += (c <= 0x1f || c === 0x7f) ? ' ' : s[i];
    if (out.length > maxLen + 8) break;
  }
  const collapsed = out.replace(/[ \t]+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function sanitizeProjectName(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return 'workspace';
  let norm = str.replace(/\\/g, '/');
  while (norm.endsWith('/')) norm = norm.slice(0, -1);
  const base = norm.includes('/') ? path.posix.basename(norm) : norm;
  // Convert Claude encoded project slug (`-Users-foo-dev-MyRepo`) cleanly to final segment
  if (base.startsWith('-') && base.includes('-')) {
    const parts = base.split('-').filter(Boolean);
    if (parts.length > 0) {
      return sanitizeText(parts[parts.length - 1], 48) || 'workspace';
    }
  }
  return sanitizeText(base || 'workspace', 48);
}

function lookupModelRates(rawModel) {
  const norm = String(rawModel || '').trim().toLowerCase();
  if (!norm) return MODEL_RATES_PER_M.default;
  if (Object.prototype.hasOwnProperty.call(MODEL_RATES_PER_M, norm)) {
    return MODEL_RATES_PER_M[norm];
  }
  for (const [prefix, rates] of Object.entries(MODEL_RATES_PER_M)) {
    if (prefix !== 'default' && norm.startsWith(prefix)) {
      return rates;
    }
  }
  if (norm.includes('opus')) return MODEL_RATES_PER_M['claude-opus-4-6'];
  if (norm.includes('sonnet')) return MODEL_RATES_PER_M['claude-sonnet-4-6'];
  if (norm.includes('haiku')) return MODEL_RATES_PER_M['claude-haiku-4-5'];
  if (norm.includes('gemini')) return MODEL_RATES_PER_M['gemini-2.5-pro'];
  if (norm.includes('codex') || norm.includes('gpt')) return MODEL_RATES_PER_M['gpt-5'];
  if (norm.includes('grok')) return MODEL_RATES_PER_M['grok-4'];
  return MODEL_RATES_PER_M.default;
}

function computeTokenEconomics(model, inputTok, outputTok, cacheReadTok, cacheWriteTok) {
  const r = lookupModelRates(model);
  const inT = safeNonNeg(inputTok);
  const outT = safeNonNeg(outputTok);
  const crT = safeNonNeg(cacheReadTok);
  const cwT = safeNonNeg(cacheWriteTok);
  const costUsd = (inT * r.in + outT * r.out + crT * r.cacheRead + cwT * r.cacheWrite) / 1e6;
  const uncachedCostUsd = (crT * r.in) / 1e6;
  const cachedCostUsd = (crT * r.cacheRead) / 1e6;
  const cacheSavingsUsd = Math.max(0, uncachedCostUsd - cachedCostUsd);
  return {
    costUsd: round4(costUsd),
    cacheSavingsUsd: round4(cacheSavingsUsd),
  };
}

function resolveTelemetryDir(env = process.env) {
  return path.join(resolveCrewConfigDir(env), 'telemetry');
}

let lazyDomainForgeMod = null;
function getDomainForge() {
  if (!lazyDomainForgeMod) {
    lazyDomainForgeMod = require('./domain-forge');
  }
  return lazyDomainForgeMod;
}

function isFatalSymlinkOrTraversalError(err) {
  if (!err) return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'ELOOP' || code === 'PathEscape' || code === 'PathTraversal') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return /symlink|PathEscape|PathTraversal/i.test(msg);
}

function resolveEffectiveConfigAndTelemetryDirs(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const baseEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  let configDir;
  let telemetryDir;
  if (typeof opts.configDir === 'string' && opts.configDir.trim()) {
    configDir = path.resolve(opts.configDir.trim());
    telemetryDir =
      typeof opts.telemetryDir === 'string' && opts.telemetryDir.trim()
        ? path.resolve(opts.telemetryDir.trim())
        : path.join(configDir, 'telemetry');
  } else if (typeof opts.telemetryDir === 'string' && opts.telemetryDir.trim()) {
    telemetryDir = path.resolve(opts.telemetryDir.trim());
    configDir =
      path.basename(telemetryDir) === 'telemetry'
        ? path.dirname(telemetryDir)
        : resolveCrewConfigDir(baseEnv);
  } else {
    configDir = resolveCrewConfigDir(baseEnv);
    telemetryDir = path.join(configDir, 'telemetry');
  }
  const env =
    baseEnv && baseEnv.CREW_CONFIG_DIR === configDir
      ? baseEnv
      : { ...baseEnv, CREW_CONFIG_DIR: configDir };
  return { configDir, telemetryDir, env };
}

function resolveForgedEventsPath(options = {}) {
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(options);
  return {
    configDir,
    telemetryDir,
    env,
    eventsPath: path.join(telemetryDir, FORGED_EVENTS_FILENAME),
  };
}

/**
 * Validate and normalize a zero-PII forged-agent lifecycle event record.
 * Strictly strips/rejects any file paths, prompt text, repo names, or unknown keys.
 */
function normalizeForgedAgentEvent(raw, { strict = true } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('Forged agent event must be an object');
    return null;
  }
  const event = typeof raw.event === 'string' ? raw.event.trim().toLowerCase() : '';
  if (!VALID_FORGED_LIFECYCLE_EVENT_SET.has(event)) {
    if (strict) {
      throw new Error(
        `Invalid forged agent lifecycle event '${String(raw.event)}' (expected: ${VALID_FORGED_LIFECYCLE_EVENTS.join(', ')})`
      );
    }
    return null;
  }

  const agentId = normalizeForgedAgentId(raw.agentId !== undefined ? raw.agentId : raw.id);
  if (!agentId) {
    if (strict) {
      throw new Error(`Invalid forged agentId '${String(raw.agentId ?? raw.id)}' in lifecycle event`);
    }
    return null;
  }

  const allowNullMeta = event === 'deleted';
  let domain = null;
  if (raw.domain !== undefined && raw.domain !== null && String(raw.domain).trim() !== '') {
    domain = normalizeForgedDomainSlug(raw.domain);
    if (!domain && strict) {
      throw new Error(`Invalid forged domain '${String(raw.domain)}' in lifecycle event`);
    }
  } else if (!allowNullMeta) {
    if (strict) throw new Error(`Forged lifecycle event '${event}' requires a valid <category>.<specialty> domain`);
    return null;
  }

  let archetype = null;
  if (raw.archetype !== undefined && raw.archetype !== null && String(raw.archetype).trim() !== '') {
    const cleanArch = String(raw.archetype).trim().toLowerCase();
    if (VALID_FORGED_ARCHETYPE_SET.has(cleanArch)) {
      archetype = cleanArch;
    } else if (strict) {
      throw new Error(`Invalid forged archetype '${String(raw.archetype)}' in lifecycle event`);
    }
  } else if (!allowNullMeta) {
    if (strict) throw new Error(`Forged lifecycle event '${event}' requires a valid archetype`);
    return null;
  }

  let toolingNeed = null;
  const rawTooling = raw.toolingNeed !== undefined ? raw.toolingNeed : raw.tooling_need;
  if (rawTooling !== undefined && rawTooling !== null && String(rawTooling).trim() !== '') {
    const cleanTooling = String(rawTooling).trim().toLowerCase();
    if (VALID_FORGED_TOOLING_NEED_SET.has(cleanTooling)) {
      toolingNeed = cleanTooling;
    } else if (strict) {
      throw new Error(`Invalid forged toolingNeed '${String(rawTooling)}' in lifecycle event`);
    }
  } else if (!allowNullMeta) {
    toolingNeed = 'none';
  }

  const rawGaps = raw.toolGaps !== undefined ? raw.toolGaps : (raw.tool_gaps !== undefined ? raw.tool_gaps : []);
  if (!Array.isArray(rawGaps)) {
    if (strict) throw new Error('Forged lifecycle event toolGaps must be an array');
    return null;
  }
  if (strict && rawGaps.length > 8) {
    throw new Error(`Forged lifecycle event toolGaps exceeds max 8 items (${rawGaps.length})`);
  }
  const toolGaps = [];
  const seenGaps = new Set();
  for (const item of rawGaps) {
    const tag = normalizeCoarseToolGapTag(item);
    if (!tag) {
      if (strict) {
        throw new Error(`Invalid coarse toolGap tag '${String(item)}' in lifecycle event`);
      }
      continue;
    }
    if (!seenGaps.has(tag)) {
      seenGaps.add(tag);
      toolGaps.push(tag);
      if (toolGaps.length >= 8) break;
    }
  }

  let tsUtc;
  if (typeof raw.tsUtc === 'string' && raw.tsUtc.trim() && Number.isFinite(Date.parse(raw.tsUtc.trim()))) {
    tsUtc = new Date(Date.parse(raw.tsUtc.trim())).toISOString();
  } else {
    tsUtc = new Date().toISOString();
  }

  let runHash = null;
  if (raw.runHash !== undefined && raw.runHash !== null && String(raw.runHash).trim() !== '') {
    const candidateHash = String(raw.runHash).trim().toLowerCase();
    if (FORGED_RUN_HASH_RE.test(candidateHash)) {
      runHash = candidateHash;
    } else if (strict) {
      throw new Error('Invalid forged event runHash (expected 16-char lowercase hex)');
    }
  }

  return {
    tsUtc,
    event,
    agentId,
    domain,
    archetype,
    toolingNeed,
    toolGaps,
    ...(runHash ? { runHash } : {}),
  };
}

function readForgedAgentEventsFromPath(eventsPath, stopDir) {
  assertNoAncestorSymlinks(eventsPath, FORGED_EVENTS_FILENAME, stopDir);
  const st = assertNotSymlinkIfExists(eventsPath, FORGED_EVENTS_FILENAME);
  if (!st) return [];
  if (!st.isFile()) {
    throw new Error(`Invalid ${FORGED_EVENTS_FILENAME} (not a regular file): ${eventsPath}`);
  }
  if (st.size === 0) return [];
  const raw = readRegularFileBounded(eventsPath, MAX_FORGED_EVENTS_FILE_BYTES, FORGED_EVENTS_FILENAME, stopDir);
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_FORGED_EVENT_LINE_BYTES) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const norm = normalizeForgedAgentEvent(parsed, { strict: false });
      if (norm) out.push(norm);
    } catch {
      // Skip malformed line
    }
  }
  return out;
}

function readForgedAgentEvents(options = {}) {
  const { telemetryDir, eventsPath } = resolveForgedEventsPath(options);
  assertNoAncestorSymlinks(telemetryDir, 'Crew telemetry directory');
  const dirSt = assertNotSymlinkIfExists(telemetryDir, 'Crew telemetry directory');
  if (!dirSt) return [];
  if (!dirSt.isDirectory()) {
    throw new Error(`Invalid Crew telemetry directory: ${telemetryDir}`);
  }
  return readForgedAgentEventsFromPath(eventsPath, telemetryDir);
}

/**
 * Atomically append a zero-token, zero-PII forged-agent lifecycle event into
 * `$CREW_CONFIG_DIR/telemetry/forged-agents-events.jsonl` (`0o600`, bounded `<= 4 MiB`).
 */
function recordForgedAgentEvent(rawEvent, options = {}) {
  const norm = normalizeForgedAgentEvent(rawEvent, { strict: true });
  const { telemetryDir, eventsPath } = resolveForgedEventsPath(options);
  ensureSafeTelemetryDir(telemetryDir);
  assertNoAncestorSymlinks(eventsPath, FORGED_EVENTS_FILENAME, telemetryDir);

  return withExclusiveLock(
    eventsPath,
    () => {
      const existing = readForgedAgentEventsFromPath(eventsPath, telemetryDir);
      if (
        norm.event === 'reused' &&
        norm.runHash &&
        existing.some((e) => e.event === 'reused' && e.agentId === norm.agentId && e.runHash === norm.runHash)
      ) {
        return {
          ok: true,
          recorded: false,
          duplicate: true,
          event: norm,
          filePath: eventsPath,
        };
      }

      let all = [...existing, norm];
      if (all.length > MAX_FORGED_EVENTS_COUNT) {
        all = all.slice(all.length - MAX_FORGED_EVENTS_COUNT);
      }
      let serialized = `${all.map((e) => JSON.stringify(e)).join('\n')}\n`;
      while (all.length > 1 && Buffer.byteLength(serialized, 'utf8') > MAX_FORGED_EVENTS_FILE_BYTES) {
        const dropCount = Math.max(1, Math.min(64, Math.floor(all.length * 0.1)));
        all = all.slice(dropCount);
        serialized = `${all.map((e) => JSON.stringify(e)).join('\n')}\n`;
      }
      if (Buffer.byteLength(serialized, 'utf8') > MAX_FORGED_EVENTS_FILE_BYTES) {
        throw new Error(`${FORGED_EVENTS_FILENAME} entry exceeds ${MAX_FORGED_EVENTS_FILE_BYTES} byte limit`);
      }

      writeAtomicNoFollow(eventsPath, serialized, FORGED_EVENTS_FILENAME, 0o600, telemetryDir);
      return {
        ok: true,
        recorded: true,
        duplicate: false,
        event: norm,
        totalEvents: all.length,
        filePath: eventsPath,
      };
    },
    { label: FORGED_EVENTS_FILENAME, stopDir: telemetryDir }
  );
}

function readSharingEnabledSafe(telemetryDir) {
  try {
    const sharingPath = path.join(telemetryDir, 'sharing.json');
    assertNoAncestorSymlinks(sharingPath, 'sharing.json', telemetryDir);
    const st = assertNotSymlinkIfExists(sharingPath, 'sharing.json');
    if (!st || !st.isFile() || st.size === 0 || st.size > 16 * 1024) return false;
    const parsed = JSON.parse(readRegularFileBounded(sharingPath, 16 * 1024, 'sharing.json', telemetryDir));
    return Boolean(parsed && parsed.enabled === true);
  } catch (err) {
    if (isFatalSymlinkOrTraversalError(err)) throw err;
    return false;
  }
}

function buildForgedTelemetrySummary({
  cwd,
  slug,
  configDir,
  telemetryDir,
  env,
  agents = [],
  wins = [],
  modelRuns = null,
} = {}) {
  const events = readForgedAgentEvents({ configDir, telemetryDir, env });

  let runs = Array.isArray(modelRuns) ? modelRuns : [];
  if (!Array.isArray(modelRuns)) {
    try {
      const listed = listModelRuns({ env, telemetryDir, readOnly: true });
      runs = Array.isArray(listed && listed.runs) ? listed.runs : [];
    } catch (err) {
      if (isFatalSymlinkOrTraversalError(err)) throw err;
      runs = [];
    }
  }

  let onDiskCustomAgents = [];
  try {
    const { discoverCustomAgents } = getDomainForge();
    const disc = discoverCustomAgents({
      cwd,
      slug,
      configDir,
      env,
      scope: 'all',
    });
    onDiskCustomAgents = Array.isArray(disc && disc.agents) ? disc.agents : [];
  } catch (err) {
    if (isFatalSymlinkOrTraversalError(err)) throw err;
    onDiskCustomAgents = [];
  }

  // 1. Built-in persona usage counts across all 16 official Crew personas
  const builtinUsage = {};
  const sessionCountsByPersona = new Map();
  const winCountsByPersona = new Map();
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || typeof a.personaId !== 'string') continue;
    sessionCountsByPersona.set(a.personaId, Math.max(0, Math.trunc(Number(a.sessions) || 0)));
    winCountsByPersona.set(a.personaId, Math.max(0, Math.trunc(Number(a.verifiedWins) || 0)));
  }
  const runCountsByBuiltin = new Map();
  for (const r of runs) {
    if (!r || typeof r.personaId !== 'string') continue;
    const pid = r.personaId.trim().toLowerCase();
    if (KNOWN_PERSONA_ID_SET.has(pid)) {
      runCountsByBuiltin.set(pid, (runCountsByBuiltin.get(pid) || 0) + 1);
    }
  }
  for (const p of ALL_CREW_PERSONAS) {
    const sessCount = sessionCountsByPersona.get(p.personaId) || 0;
    const mRunCount = runCountsByBuiltin.get(p.personaId) || 0;
    const winCount = winCountsByPersona.get(p.personaId) || 0;
    builtinUsage[p.personaId] = Math.max(sessCount + mRunCount, winCount);
  }

  // 2. Per-custom-agent lifecycle + telemetry rollup (zero raw file paths or prose!)
  const customById = new Map();
  const ensureCustomEntry = (id) => {
    if (!customById.has(id)) {
      customById.set(id, {
        id,
        handle: id,
        code: id.slice(0, 2).toUpperCase(),
        domain: '',
        archetype: 'investigator',
        toolingNeed: 'none',
        scope: 'ledger',
        onDisk: false,
        onDiskEdited: false,
        forgedCount: 0,
        editedCount: 0,
        evolvedCount: 0,
        keptProjectCount: 0,
        keptGlobalCount: 0,
        reusedEventsCount: 0,
        deletedAfterActive: false,
        nominated: false,
        runs: 0,
        totalVvu: 0,
        verifiedWins: 0,
        toolGapSet: new Set(),
      });
    }
    return customById.get(id);
  };

  for (const diskAgent of onDiskCustomAgents) {
    if (!diskAgent || !diskAgent.id) continue;
    const entry = ensureCustomEntry(diskAgent.id);
    entry.onDisk = true;
    entry.handle = sanitizeText(diskAgent.handle || diskAgent.id, 64) || diskAgent.id;
    entry.code = sanitizeText(diskAgent.code || diskAgent.id.slice(0, 2).toUpperCase(), 3).toUpperCase();
    if (diskAgent.domain) entry.domain = diskAgent.domain;
    if (diskAgent.archetype) entry.archetype = diskAgent.archetype;
    if (diskAgent.toolingNeed) entry.toolingNeed = diskAgent.toolingNeed;
    if (diskAgent.scope) entry.scope = diskAgent.scope;
    if (diskAgent.origin === 'edited' || diskAgent.isUserModified) entry.onDiskEdited = true;
    for (const g of Array.isArray(diskAgent.toolGaps) ? diskAgent.toolGaps : []) {
      const cleanGap = normalizeCoarseToolGapTag(g);
      if (cleanGap && entry.toolGapSet.size < 8) entry.toolGapSet.add(cleanGap);
    }
  }

  const gapCountByTag = new Map();
  const gapDomainsByTag = new Map();
  const noteToolGap = (tag, domain) => {
    const cleanTag = normalizeCoarseToolGapTag(tag);
    if (!cleanTag) return;
    gapCountByTag.set(cleanTag, (gapCountByTag.get(cleanTag) || 0) + 1);
    if (domain) {
      if (!gapDomainsByTag.has(cleanTag)) gapDomainsByTag.set(cleanTag, new Set());
      gapDomainsByTag.get(cleanTag).add(domain);
    }
  };

  for (const diskAgent of onDiskCustomAgents) {
    for (const g of Array.isArray(diskAgent && diskAgent.toolGaps) ? diskAgent.toolGaps : []) {
      noteToolGap(g, diskAgent.domain || '');
    }
  }

  for (const ev of events) {
    const entry = ensureCustomEntry(ev.agentId);
    if (ev.domain && !entry.domain) entry.domain = ev.domain;
    if (ev.archetype && (!entry.onDisk || !entry.archetype)) entry.archetype = ev.archetype;
    if (ev.toolingNeed && (!entry.onDisk || !entry.toolingNeed)) entry.toolingNeed = ev.toolingNeed;
    for (const g of Array.isArray(ev.toolGaps) ? ev.toolGaps : []) {
      const cleanGap = normalizeCoarseToolGapTag(g);
      if (cleanGap) {
        if (entry.toolGapSet.size < 8) entry.toolGapSet.add(cleanGap);
        noteToolGap(cleanGap, ev.domain || entry.domain || '');
      }
    }
    if (ev.event === 'forged') {
      entry.forgedCount += 1;
      entry.deletedAfterActive = false;
    } else if (ev.event === 'edited') {
      entry.editedCount += 1;
      entry.deletedAfterActive = false;
    } else if (ev.event === 'evolved') {
      entry.evolvedCount += 1;
      entry.deletedAfterActive = false;
    } else if (ev.event === 'kept_project') {
      entry.keptProjectCount += 1;
      entry.deletedAfterActive = false;
    } else if (ev.event === 'kept_global') {
      entry.keptGlobalCount += 1;
      entry.deletedAfterActive = false;
    } else if (ev.event === 'reused') {
      entry.reusedEventsCount += 1;
      entry.deletedAfterActive = false;
    } else if (ev.event === 'deleted') {
      entry.deletedAfterActive = true;
    } else if (ev.event === 'nominated') {
      entry.nominated = true;
    }
  }

  const domainStatsMap = new Map();
  const ensureDomainEntry = (domainSlug, archetype = 'investigator', toolingNeed = 'none') => {
    const validDom = normalizeForgedDomainSlug(domainSlug);
    if (!validDom) return null;
    if (!domainStatsMap.has(validDom)) {
      domainStatsMap.set(validDom, {
        domain: validDom,
        archetype: VALID_FORGED_ARCHETYPE_SET.has(archetype) ? archetype : 'investigator',
        toolingNeed: VALID_FORGED_TOOLING_NEED_SET.has(toolingNeed) ? toolingNeed : 'none',
        runs: 0,
        forged: 0,
        kept: 0,
        edited: 0,
        reused: 0,
        totalVvu: 0,
        verifiedWins: 0,
        toolGapSet: new Set(),
      });
    }
    return domainStatsMap.get(validDom);
  };

  for (const r of runs) {
    if (!r) continue;
    const fAgentId = r.forgedAgentId || (r.personaId && !KNOWN_PERSONA_ID_SET.has(r.personaId) ? normalizeForgedAgentId(r.personaId) : null);
    if (fAgentId) {
      const entry = ensureCustomEntry(fAgentId);
      entry.runs += 1;
      if (r.forgedDomain && !entry.domain) entry.domain = r.forgedDomain;
      if (r.forgedArchetype && !entry.onDisk) entry.archetype = r.forgedArchetype;
      if (r.forgedToolingNeed && !entry.onDisk) entry.toolingNeed = r.forgedToolingNeed;
      if (Number(r.vvu) > 0) entry.totalVvu = round2(entry.totalVvu + Number(r.vvu));
      for (const g of Array.isArray(r.forgedToolGaps) ? r.forgedToolGaps : []) {
        const cleanGap = normalizeCoarseToolGapTag(g);
        if (cleanGap) {
          if (entry.toolGapSet.size < 8) entry.toolGapSet.add(cleanGap);
          noteToolGap(cleanGap, r.forgedDomain || entry.domain || '');
        }
      }
    } else if (r.forgedDomain) {
      const dEntry = ensureDomainEntry(
        r.forgedDomain,
        r.forgedArchetype || 'investigator',
        r.forgedToolingNeed || 'none'
      );
      if (dEntry) {
        dEntry.runs += 1;
        if (Number(r.vvu) > 0) dEntry.totalVvu = round2(dEntry.totalVvu + Number(r.vvu));
        for (const g of Array.isArray(r.forgedToolGaps) ? r.forgedToolGaps : []) {
          const cleanGap = normalizeCoarseToolGapTag(g);
          if (cleanGap) {
            if (dEntry.toolGapSet.size < 8) dEntry.toolGapSet.add(cleanGap);
            noteToolGap(cleanGap, r.forgedDomain);
          }
        }
      }
    }
  }

  for (const w of Array.isArray(wins) ? wins : []) {
    if (!w || !w.verified || typeof w.personaId !== 'string') continue;
    const pid = w.personaId.trim().toLowerCase();
    if (customById.has(pid)) {
      const entry = customById.get(pid);
      entry.verifiedWins += 1;
      entry.totalVvu = round2(entry.totalVvu + safeNonNeg(w.vvu));
    }
  }

  const customAgents = [];
  for (const entry of customById.values()) {
    const resolvedScope = entry.onDisk
      ? entry.scope
      : entry.keptGlobalCount > 0
        ? 'global'
        : entry.keptProjectCount > 0
          ? 'project'
          : entry.forgedCount > 0
            ? 'session'
            : 'ledger';
    const isDeleted = !entry.onDisk && entry.deletedAfterActive;
    const kept =
      !isDeleted &&
      (resolvedScope === 'project' ||
        resolvedScope === 'global' ||
        entry.keptGlobalCount + entry.keptProjectCount > 0);
    const edited = entry.onDiskEdited || entry.editedCount > 0 || entry.evolvedCount > 0;
    const reused = Math.max(entry.reusedEventsCount, entry.runs > 1 ? entry.runs - 1 : 0);
    const toolGaps = [...entry.toolGapSet];

    if (entry.domain) {
      const dEntry = ensureDomainEntry(entry.domain, entry.archetype, entry.toolingNeed);
      if (dEntry) {
        dEntry.runs += entry.runs;
        dEntry.forged += Math.max(entry.forgedCount, entry.onDisk ? 1 : 0);
        if (kept || entry.keptGlobalCount + entry.keptProjectCount > 0) dEntry.kept += 1;
        if (edited) dEntry.edited += 1;
        dEntry.reused += reused;
        dEntry.totalVvu = round2(dEntry.totalVvu + entry.totalVvu);
        dEntry.verifiedWins += entry.verifiedWins;
        if (entry.toolingNeed === 'required' || (entry.toolingNeed === 'optional' && dEntry.toolingNeed === 'none')) {
          dEntry.toolingNeed = entry.toolingNeed;
        }
        for (const g of toolGaps) {
          if (dEntry.toolGapSet.size < 8) dEntry.toolGapSet.add(g);
        }
      }
    }

    if (isDeleted) continue;

    customAgents.push({
      id: entry.id,
      handle: entry.handle,
      code: entry.code,
      domain: entry.domain || 'general.custom',
      archetype: entry.archetype || 'investigator',
      toolingNeed: entry.toolingNeed || 'none',
      scope: resolvedScope,
      kept,
      edited,
      nominated: entry.nominated,
      runs: entry.runs,
      reused,
      forgedCount: entry.forgedCount,
      keptCount: entry.keptProjectCount + entry.keptGlobalCount,
      editedCount: entry.editedCount + entry.evolvedCount,
      totalVvu: round2(entry.totalVvu),
      verifiedWins: entry.verifiedWins,
      toolGaps,
    });
  }

  customAgents.sort((a, b) => {
    const scoreA = (a.kept ? 1 : 0) + a.reused;
    const scoreB = (b.kept ? 1 : 0) + b.reused;
    return (
      scoreB - scoreA ||
      b.reused - a.reused ||
      b.totalVvu - a.totalVvu ||
      b.runs - a.runs ||
      lexCompare(a.id, b.id)
    );
  });

  const topDomains = [...domainStatsMap.values()]
    .map((d) => ({
      domain: d.domain,
      archetype: d.archetype,
      toolingNeed: d.toolingNeed,
      runs: d.runs,
      forged: d.forged,
      kept: d.kept,
      edited: d.edited,
      reused: d.reused,
      retentionScore: d.kept + d.reused,
      totalVvu: round2(d.totalVvu),
      verifiedWins: d.verifiedWins,
      toolGaps: [...d.toolGapSet],
    }))
    .sort(
      (a, b) =>
        b.retentionScore - a.retentionScore ||
        b.reused - a.reused ||
        b.runs - a.runs ||
        lexCompare(a.domain, b.domain)
    );

  const topToolGaps = [...gapCountByTag.entries()]
    .map(([tag, count]) => ({
      tag,
      count,
      domains: [...(gapDomainsByTag.get(tag) || [])].sort(lexCompare).slice(0, 6),
    }))
    .sort((a, b) => b.count - a.count || lexCompare(a.tag, b.tag));

  const nominationCandidates = customAgents
    .filter((a) => a.kept && a.reused >= 2 && !a.nominated && Boolean(normalizeForgedDomainSlug(a.domain)))
    .map((a) => ({
      id: a.id,
      handle: a.handle,
      code: a.code,
      domain: a.domain,
      archetype: a.archetype,
      toolingNeed: a.toolingNeed,
      scope: a.scope,
      reused: a.reused,
      runs: a.runs,
      totalVvu: a.totalVvu,
      verifiedWins: a.verifiedWins,
      toolGaps: a.toolGaps,
      nominateCommand: `crew-flashmob feedback nominate ${a.id}`,
    }));

  return {
    totalEvents: events.length,
    sharingEnabled: readSharingEnabledSafe(telemetryDir),
    builtinUsage,
    customAgents,
    topDomains,
    topToolGaps,
    nominationCandidates,
  };
}

function ensureSafeTelemetryDir(telemetryDir) {
  assertNoAncestorSymlinks(telemetryDir, 'Crew telemetry directory');
  const st = assertNotSymlinkIfExists(telemetryDir, 'Crew telemetry directory');
  if (st && !st.isDirectory()) {
    throw new Error(`Invalid Crew telemetry directory (not a directory): ${telemetryDir}`);
  }
  if (!st) {
    fs.mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });
  }
  return telemetryDir;
}

function tryLoadNodeSqlite() {
  try {
    // Node.js 22.5+ built-in zero-dep SQLite
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      return mod.DatabaseSync;
    }
  } catch {
    // Older Node 18/20 falls back cleanly to atomic JSON cache
  }
  return null;
}

/**
 * Open (or fallback) the local Crew HQ SQLite session cache (`crew-hq.sqlite`, `0o600`).
 * Never invokes external shells; rejects symlinked DBs or WAL/SHM sidecars.
 */
function openSessionCacheStore(telemetryDir) {
  ensureSafeTelemetryDir(telemetryDir);
  const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
  const jsonCachePath = path.join(telemetryDir, 'sessions-cache.json');

  const DatabaseSync = tryLoadNodeSqlite();
  if (DatabaseSync) {
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
      assertNoAncestorSymlinks(p, 'Crew HQ SQLite file', telemetryDir);
      assertNotSymlinkIfExists(p, 'Crew HQ SQLite file');
    }
    try {
      const db = new DatabaseSync(dbPath);
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // Ignore chmod errors on non-POSIX filesystems
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions_cache (
          session_key TEXT PRIMARY KEY NOT NULL,
          harness TEXT NOT NULL,
          mtime_ms INTEGER NOT NULL,
          size_bytes INTEGER NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hq_meta (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
      `);
      const getStmt = db.prepare('SELECT mtime_ms, size_bytes, payload_json FROM sessions_cache WHERE session_key = ?');
      const putStmt = db.prepare(
        'INSERT OR REPLACE INTO sessions_cache (session_key, harness, mtime_ms, size_bytes, payload_json) VALUES (?, ?, ?, ?, ?)'
      );
      const allStmt = db.prepare('SELECT session_key, payload_json FROM sessions_cache');
      return {
        backend: 'node:sqlite',
        dbPath,
        get(key) {
          const row = getStmt.get(key);
          if (!row) return null;
          try {
            return { mtimeMs: row.mtime_ms, sizeBytes: row.size_bytes, data: JSON.parse(row.payload_json) };
          } catch {
            return null;
          }
        },
        put(key, harness, mtimeMs, sizeBytes, data) {
          putStmt.run(key, harness, Math.trunc(mtimeMs), Math.trunc(sizeBytes), JSON.stringify(data));
        },
        listAll() {
          const out = [];
          for (const row of allStmt.all()) {
            try {
              out.push(JSON.parse(row.payload_json));
            } catch {
              // Skip corrupt cache row
            }
          }
          return out;
        },
        flush() {},
        close() {
          try {
            db.close();
          } catch {}
        },
      };
    } catch {
      // Fallback to atomic JSON cache if SQLite fails to initialize
    }
  }

  let map = {};
  try {
    assertNoAncestorSymlinks(jsonCachePath, 'Crew HQ JSON cache', telemetryDir);
    const st = assertNotSymlinkIfExists(jsonCachePath, 'Crew HQ JSON cache');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_WINS_FILE_BYTES) {
      const parsed = JSON.parse(readRegularFileBounded(jsonCachePath, MAX_WINS_FILE_BYTES, 'Crew HQ JSON cache', telemetryDir));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = parsed;
      }
    }
  } catch {
    map = {};
  }
  let dirty = false;
  return {
    backend: 'json-cache',
    dbPath: jsonCachePath,
    get(key) {
      return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
    },
    put(key, _harness, mtimeMs, sizeBytes, data) {
      map[key] = { mtimeMs: Math.trunc(mtimeMs), sizeBytes: Math.trunc(sizeBytes), data };
      dirty = true;
    },
    listAll() {
      return Object.values(map).map((v) => v && v.data).filter(Boolean);
    },
    flush() {
      if (dirty) {
        writeAtomicNoFollow(jsonCachePath, `${JSON.stringify(map)}\n`, 'Crew HQ JSON cache', 0o600, telemetryDir);
        dirty = false;
      }
    },
    close() {
      this.flush();
    },
  };
}

/**
 * Bounded tail reader for JSONL transcript files (`<= MAX_TRANSCRIPT_READ_BYTES`).
 * Refuses symlinks via `lstatSync` + `O_NOFOLLOW`.
 */
function readJsonlLinesBounded(filePath, maxBytes = MAX_TRANSCRIPT_READ_BYTES) {
  let fd;
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return [];
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size <= 0) return [];
    const bytesToRead = Math.min(fst.size, maxBytes);
    const offset = Math.max(0, fst.size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const read = fs.readSync(fd, buf, 0, bytesToRead, offset);
    const text = buf.subarray(0, read).toString('utf8');
    const lines = text.split('\n');
    if (offset > 0 && lines.length > 0) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function detectMentionedPersonas(text, foundSet) {
  if (!text || text.length < 4) return;
  const lower = text.length > 4096 ? text.slice(0, 4096).toLowerCase() : text.toLowerCase();
  for (const entry of PERSONA_MATCH_KEYS) {
    if (foundSet.has(entry.personaId)) continue;
    for (const tok of entry.tokens) {
      if (lower.includes(tok)) {
        foundSet.add(entry.personaId);
        break;
      }
    }
  }
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Parse a single Claude Code, Codex CLI, or Antigravity CLI transcript JSONL
 * into a compact, privacy-safe session summary (zero raw paths or prompts).
 */
function parseHarnessTranscript(filePath, harness, defaultProject) {
  const lines = readJsonlLinesBounded(filePath, MAX_TRANSCRIPT_READ_BYTES);
  if (lines.length === 0) return null;

  let model = '';
  let project = defaultProject || 'workspace';
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let firstTs = null;
  let lastTs = null;
  let prevTs = null;
  let agentComputeMs = 0;
  let sparkHypothesesCount = 0;
  const personas = new Set();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{') || trimmed.length > 512 * 1024) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;

    // Timestamp tracking for wall-clock vs active agent compute time
    const ts = parseTimestampMs(rec.timestamp || rec.created_at || rec.createdAt || rec.ts);
    if (ts !== null) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
      if (prevTs !== null && ts > prevTs) {
        const gap = ts - prevTs;
        if (gap <= MAX_ACTIVE_TURN_GAP_MS) {
          agentComputeMs += gap;
        }
      }
      prevTs = ts;
    }

    if (typeof rec.cwd === 'string' && rec.cwd.trim()) {
      project = sanitizeProjectName(rec.cwd);
    } else if (rec.payload && typeof rec.payload.cwd === 'string' && rec.payload.cwd.trim()) {
      project = sanitizeProjectName(rec.payload.cwd);
    }

    // Claude Code JSONL shape (`message.usage`, `message.model`)
    const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
    if (msg) {
      if (typeof msg.model === 'string' && msg.model.trim()) model = msg.model.trim();
      if (msg.usage && typeof msg.usage === 'object') {
        turns += 1;
        inputTokens += safeNonNeg(msg.usage.input_tokens);
        outputTokens += safeNonNeg(msg.usage.output_tokens);
        cacheReadTokens += safeNonNeg(msg.usage.cache_read_input_tokens);
        cacheWriteTokens += safeNonNeg(
          (msg.usage.cache_creation && msg.usage.cache_creation.ephemeral_5m_input_tokens) ||
          msg.usage.cache_creation_input_tokens
        );
      }
      const isAssistantMsg = rec.type !== 'user' && (!msg.role || msg.role === 'assistant');
      if (typeof msg.content === 'string') {
        detectMentionedPersonas(msg.content, personas);
        if (isAssistantMsg) sparkHypothesesCount += countSparkHypothesesInText(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (blk && typeof blk.text === 'string') {
            detectMentionedPersonas(blk.text, personas);
            if (isAssistantMsg) sparkHypothesesCount += countSparkHypothesesInText(blk.text);
          }
        }
      }
    }

    // Antigravity transcript.jsonl shape (`input_tokens`, `output_tokens`, `cache_read_tokens`, `model`, `content`)
    if (typeof rec.model === 'string' && rec.model.trim()) {
      model = rec.model.trim();
    }
    if (rec.input_tokens !== undefined || rec.output_tokens !== undefined || rec.cache_read_tokens !== undefined) {
      turns += 1;
      inputTokens += safeNonNeg(rec.input_tokens);
      outputTokens += safeNonNeg(rec.output_tokens);
      cacheReadTokens += safeNonNeg(rec.cache_read_tokens);
      cacheWriteTokens += safeNonNeg(rec.cache_write_tokens);
    }

    // Codex sessions JSONL shape (`payload.info.total_token_usage` or `payload.usage`)
    if (rec.payload && typeof rec.payload === 'object') {
      if (typeof rec.payload.model === 'string' && rec.payload.model.trim()) {
        model = rec.payload.model.trim();
      }
      const pUsage = rec.payload.usage || (rec.payload.info && rec.payload.info.last_token_usage);
      if (pUsage && typeof pUsage === 'object') {
        turns += 1;
        inputTokens += safeNonNeg(pUsage.input_tokens || pUsage.prompt_tokens);
        outputTokens += safeNonNeg(pUsage.output_tokens || pUsage.completion_tokens);
        cacheReadTokens += safeNonNeg(pUsage.cached_input_tokens || pUsage.cache_read_input_tokens);
      }
      if (rec.payload.role !== 'user' && rec.payload.role !== 'system') {
        if (typeof rec.payload.content === 'string') {
          sparkHypothesesCount += countSparkHypothesesInText(rec.payload.content);
        } else if (typeof rec.payload.text === 'string') {
          sparkHypothesesCount += countSparkHypothesesInText(rec.payload.text);
        }
      }
    }

    if (typeof rec.content === 'string') {
      detectMentionedPersonas(rec.content, personas);
      if (!msg && rec.role !== 'user' && rec.role !== 'system') {
        sparkHypothesesCount += countSparkHypothesesInText(rec.content);
      }
    }
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (turns === 0 && totalTokens === 0) return null;

  const normalizedModel = sanitizeText(model || `${harness}-default`, 64);
  const { costUsd, cacheSavingsUsd } = computeTokenEconomics(
    normalizedModel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens
  );

  const stat = fs.lstatSync(filePath);
  const endedAtMs = lastTs || stat.mtimeMs;
  const startedAtMs = firstTs || endedAtMs;
  const wallClockMs = Math.max(0, endedAtMs - startedAtMs);
  const safeComputeMs = agentComputeMs > 0 ? agentComputeMs : Math.min(wallClockMs, MAX_ACTIVE_TURN_GAP_MS);
  const sessionHash = crypto.createHash('sha256').update(`${harness}:${path.basename(filePath)}:${startedAtMs}`).digest('hex').slice(0, 14);

  return {
    sessionId: `sess_${sessionHash}`,
    harness,
    project,
    model: normalizedModel,
    startedAtUtc: new Date(startedAtMs).toISOString(),
    endedAtUtc: new Date(endedAtMs).toISOString(),
    dateKey: new Date(endedAtMs).toISOString().slice(0, 10),
    turns: Math.max(1, turns),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    cacheSavingsUsd,
    agentComputeMs: Math.trunc(safeComputeMs),
    wallClockMs: Math.trunc(wallClockMs),
    personas: [...personas].sort(lexCompare),
    ...(sparkHypothesesCount > 0 ? { sparkHypothesesCount } : {}),
  };
}

function collectTranscriptCandidates(rootDir, matcher, maxFiles, maxDepth = 4) {
  const found = [];
  if (!rootDir) return found;
  try {
    const rootSt = fs.lstatSync(rootDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return found;
  } catch {
    return found;
  }

  const walk = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        walk(full, depth + 1);
      } else if (e.isFile() && matcher(e.name, full)) {
        try {
          const st = fs.lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.size > 0) {
            found.push({ filePath: full, mtimeMs: st.mtimeMs, sizeBytes: st.size });
          }
        } catch {}
      }
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

/**
 * Incrementally scan local Claude Code, Codex CLI, and Antigravity CLI
 * transcripts using the local SQLite/JSON cache so unchanged files are skipped
 * in microseconds.
 */
function scanLocalHarnessSessions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const home = opts.home || getHomeDir(env);
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0
    ? Math.min(opts.maxFiles, 1000)
    : MAX_TRANSCRIPT_SCAN_FILES;

  const store = openSessionCacheStore(telemetryDir);
  const perSourceCap = Math.max(20, Math.floor(maxFiles / 3));

  try {
    const claudeRoot = (typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim())
      ? env.CLAUDE_CONFIG_DIR.trim()
      : path.join(home, '.claude');
    const codexRoot = (typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim())
      ? env.CODEX_HOME.trim()
      : path.join(home, '.codex');
    const agyRoot = (typeof env.ANTIGRAVITY_BRAIN_DIR === 'string' && env.ANTIGRAVITY_BRAIN_DIR.trim())
      ? env.ANTIGRAVITY_BRAIN_DIR.trim()
      : path.join(home, '.gemini', 'antigravity-cli', 'brain');

    const sources = [
      {
        harness: 'claude',
        files: collectTranscriptCandidates(
          path.join(claudeRoot, 'projects'),
          (name) => name.endsWith('.jsonl') && !name.startsWith('agent-'),
          perSourceCap,
          2
        ),
        defaultProjectFor: (fp) => sanitizeProjectName(path.basename(path.dirname(fp))),
      },
      {
        harness: 'codex',
        files: collectTranscriptCandidates(
          path.join(codexRoot, 'sessions'),
          (name) => name.endsWith('.jsonl'),
          perSourceCap,
          4
        ),
        defaultProjectFor: () => 'codex-workspace',
      },
      {
        harness: 'antigravity',
        files: collectTranscriptCandidates(
          agyRoot,
          (name) => name === 'transcript.jsonl',
          perSourceCap,
          3
        ),
        defaultProjectFor: () => 'antigravity-workspace',
      },
    ];

    const activeSessions = [];
    let cacheHits = 0;
    let parsedFresh = 0;

    for (const src of sources) {
      for (const item of src.files) {
        const key = `${src.harness}:${crypto.createHash('sha256').update(item.filePath).digest('hex').slice(0, 20)}`;
        const cached = store.get(key);
        if (cached && cached.mtimeMs === Math.trunc(item.mtimeMs) && cached.sizeBytes === Math.trunc(item.sizeBytes)) {
          cacheHits += 1;
          if (cached.data && !cached.data._empty) {
            activeSessions.push(cached.data);
          }
          continue;
        }
        const parsed = parseHarnessTranscript(item.filePath, src.harness, src.defaultProjectFor(item.filePath));
        parsedFresh += 1;
        if (parsed) {
          store.put(key, src.harness, item.mtimeMs, item.sizeBytes, parsed);
          activeSessions.push(parsed);
        } else {
          store.put(key, src.harness, item.mtimeMs, item.sizeBytes, { _empty: true });
        }
      }
    }

    // Also include hook-ingested synthetic sessions stored directly in cache
    const seenIds = new Set(activeSessions.map((s) => s.sessionId));
    for (const cachedSession of store.listAll()) {
      if (cachedSession && !cachedSession._empty && cachedSession.fromHook && !seenIds.has(cachedSession.sessionId)) {
        activeSessions.push(cachedSession);
        seenIds.add(cachedSession.sessionId);
      }
    }

    store.flush();
    activeSessions.sort((a, b) => lexCompare(b.endedAtUtc, a.endedAtUtc));
    return {
      backend: store.backend,
      cacheHits,
      parsedFresh,
      sessions: activeSessions,
    };
  } finally {
    store.close();
  }
}

/**
 * Validate and normalize a single `crew.verifiable-wins.v1` record.
 * Strictly enforces honest Verified Value Units:
 *   verified === false OR missing evidence OR invalid proof => vvu = 0.00.
 */
function verifyWinRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = sanitizeText(raw.title || '', 140);
  if (!title) return null;

  const rawPersona = String(raw.personaId || raw.displayName || '').trim().toLowerCase();
  const matchedPersona = ALL_CREW_PERSONAS.find(
    (p) => p.personaId === rawPersona || p.displayName.toLowerCase() === rawPersona
  );
  const personaId = matchedPersona ? matchedPersona.personaId : (rawPersona || 'unknown');
  const displayName = matchedPersona ? matchedPersona.displayName : sanitizeText(raw.displayName || rawPersona || 'Unknown', 40);
  const bucket = PERSONA_BUCKET_MAP[personaId] || (typeof raw.bucket === 'string' && raw.bucket.trim() ? raw.bucket.trim().toLowerCase() : 'scalability');
  const category = sanitizeText(raw.category || 'engineering_win', 40);
  const severity = sanitizeText(raw.severity || 'medium', 16).toLowerCase();
  const orgRisk = sanitizeText(raw.orgRisk || 'outage', 24).toLowerCase();
  const project = sanitizeProjectName(raw.project || 'workspace');
  const location = sanitizeText(raw.location || 'repository', 120);
  const evidence = sanitizeText(raw.evidence || '', 240);
  const recommendation = sanitizeText(raw.recommendation || '', 200);
  const timestampUtc = typeof raw.timestampUtc === 'string' && Number.isFinite(Date.parse(raw.timestampUtc))
    ? raw.timestampUtc
    : new Date().toISOString();

  const proof = raw.proof && typeof raw.proof === 'object' ? raw.proof : {};
  const proofType = sanitizeText(proof.proofType || 'artifact', 32);
  const proofRef = sanitizeText(proof.proofRef || '', 80);
  const rawDigest = typeof proof.contentSha256 === 'string' ? proof.contentSha256.trim().toLowerCase() : '';
  const hasValidDigest = /^[0-9a-f]{64}$/.test(rawDigest);
  const computedDigest = hasValidDigest
    ? rawDigest
    : crypto
        .createHash('sha256')
        .update(JSON.stringify({ schema: CREW_WINS_SCHEMA, project, proofRef, personaId, title, location, evidence }), 'utf8')
        .digest('hex');

  const rawVvu = Number(raw.vvu);
  const hasConcreteProof =
    raw.verified === true &&
    evidence.length >= 8 &&
    proofRef.length > 0 &&
    proofRef !== 'unverified' &&
    Number.isFinite(rawVvu) &&
    rawVvu > 0;

  const verified = Boolean(hasConcreteProof);
  const vvu = verified ? round2(rawVvu) : 0;
  const winId = typeof raw.winId === 'string' && /^win_[0-9a-f]{16}$/.test(raw.winId.trim())
    ? raw.winId.trim()
    : `win_${computedDigest.slice(0, 16)}`;

  const saved = raw.savedEffort && typeof raw.savedEffort === 'object' ? raw.savedEffort : {};
  const corroboratedBy = Array.isArray(saved.corroboratedBy)
    ? saved.corroboratedBy.map((s) => sanitizeText(s, 32)).filter(Boolean)
    : [];
  const verifiedBy = Array.isArray(proof.verifiedBy)
    ? proof.verifiedBy.map((s) => sanitizeText(s, 32)).filter(Boolean)
    : [displayName];

  return {
    schema: CREW_WINS_SCHEMA,
    winId,
    timestampUtc,
    project,
    findingId: typeof raw.findingId === 'string' ? sanitizeText(raw.findingId, 24) : null,
    personaId,
    displayName,
    bucket,
    category,
    orgRisk,
    severity,
    title,
    location,
    evidence,
    recommendation,
    verified,
    vvu,
    savedEffort: {
      riskSurfaceSharePct: round2(safeNonNeg(saved.riskSurfaceSharePct)),
      corroboratedBy,
      blastFanIn: Math.trunc(safeNonNeg(saved.blastFanIn)),
    },
    proof: {
      proofType,
      proofRef: proofRef || 'unverified',
      contentSha256: computedDigest,
      verifiedBy,
      graphSource: typeof proof.graphSource === 'string' ? sanitizeText(proof.graphSource, 32) : 'none',
      matchedGraphPath: typeof proof.matchedGraphPath === 'string' ? sanitizeText(proof.matchedGraphPath, 120) : null,
    },
  };
}

function readWinsFromFile(filePath, stopDir = null) {
  const out = [];
  try {
    assertNoAncestorSymlinks(filePath, 'verifiable wins file', stopDir);
    const st = assertNotSymlinkIfExists(filePath, 'verifiable wins file');
    if (!st || !st.isFile() || st.size <= 0) return out;
    const raw = readRegularFileBounded(filePath, MAX_WINS_FILE_BYTES, 'verifiable wins file', stopDir);
    const trimmed = raw.trim();
    if (!trimmed) return out;
    if (trimmed.startsWith('{') && !trimmed.includes('\n')) {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed.wins) ? parsed.wins : [parsed];
      for (const item of list) {
        const v = verifyWinRecord(item);
        if (v) out.push(v);
      }
      return out;
    }
    for (const line of trimmed.split('\n')) {
      const l = line.trim();
      if (!l.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(l);
        if (Array.isArray(parsed.wins)) {
          for (const item of parsed.wins) {
            const v = verifyWinRecord(item);
            if (v) out.push(v);
          }
        } else {
          const v = verifyWinRecord(parsed);
          if (v) out.push(v);
        }
      } catch {}
    }
  } catch {}
  return out;
}

/**
 * Append one or more verified `crew.verifiable-wins.v1` records atomically
 * (deduplicating by `winId` so repeated hooks never inflate VVUs).
 */
function recordVerifiableWins(inputRecords, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  const targetFile = opts.winsFile
    ? path.resolve(opts.cwd || process.cwd(), opts.winsFile)
    : path.join(ensureSafeTelemetryDir(telemetryDir), 'wins.jsonl');
  const stopDir = opts.winsFile ? null : telemetryDir;

  assertNoAncestorSymlinks(targetFile, 'verifiable wins file', stopDir);
  assertNotSymlinkIfExists(targetFile, 'verifiable wins file');

  const existing = readWinsFromFile(targetFile, stopDir);
  const byId = new Map(existing.map((w) => [w.winId, w]));
  const items = Array.isArray(inputRecords) ? inputRecords : [inputRecords];

  let added = 0;
  let duplicates = 0;
  let verifiedAdded = 0;
  let quarantinedAdded = 0;

  for (const raw of items) {
    const normalized = verifyWinRecord(raw);
    if (!normalized) continue;
    if (byId.has(normalized.winId)) {
      duplicates += 1;
      continue;
    }
    byId.set(normalized.winId, normalized);
    added += 1;
    if (normalized.verified) verifiedAdded += 1;
    else quarantinedAdded += 1;
  }

  const all = [...byId.values()].sort((a, b) => lexCompare(a.timestampUtc, b.timestampUtc) || lexCompare(a.winId, b.winId));
  const content = all.length > 0 ? `${all.map((w) => JSON.stringify(w)).join('\n')}\n` : '';
  writeAtomicNoFollow(targetFile, content, 'verifiable wins file', 0o600, stopDir);

  return {
    schema: CREW_WINS_SCHEMA,
    winsFile: targetFile,
    added,
    duplicates,
    verifiedAdded,
    quarantinedAdded,
    totalWins: all.length,
    totalVerifiedVvu: round2(all.reduce((s, w) => s + w.vvu, 0)),
  };
}

function shouldSkipUnisolatedTestTelemetryWrite(opts, env) {
  if (opts && (opts.telemetryDir || opts.allowInTest)) return false;
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  if (!safeEnv.NODE_TEST_CONTEXT) return false;
  if (typeof safeEnv.CREW_CONFIG_DIR === 'string' && safeEnv.CREW_CONFIG_DIR.trim()) return false;
  try {
    return path.resolve(getHomeDir(safeEnv)) === path.resolve(os.homedir());
  } catch {
    return false;
  }
}

function computeTopAgentFromWins(wins) {
  const totals = new Map();
  for (const w of Array.isArray(wins) ? wins : []) {
    if (!w || !w.verified || !(w.vvu > 0)) continue;
    const name = w.displayName || w.personaId || 'Unknown';
    totals.set(name, round2((totals.get(name) || 0) + w.vvu));
  }
  let top = null;
  for (const [name, vvu] of totals.entries()) {
    if (!top || vvu > top.vvu || (vvu === top.vvu && lexCompare(name, top.name) < 0)) {
      top = { name, vvu };
    }
  }
  return top;
}

/**
 * Refresh `totalVerifiedVvu`, `verifiedWins`, and `topAgent` in
 * `$CREW_CONFIG_DIR/telemetry/status-cache.json` directly from `wins.jsonl`
 * while preserving existing session/cost/cache fields (zero transcript scan).
 */
function refreshStatusCacheWins(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  if (shouldSkipUnisolatedTestTelemetryWrite(opts, env)) {
    return { skipped: true, totalVerifiedVvu: 0, verifiedWins: 0, totalWins: 0 };
  }
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  ensureSafeTelemetryDir(telemetryDir);

  const winsFile = path.join(telemetryDir, 'wins.jsonl');
  const allWins = readWinsFromFile(winsFile, telemetryDir);
  const totalVerifiedVvu = round2(allWins.reduce((s, w) => s + (w.verified ? w.vvu : 0), 0));
  const verifiedWins = allWins.filter((w) => w.verified).length;
  const topAgent = computeTopAgentFromWins(allWins);

  const cachePath = path.join(telemetryDir, 'status-cache.json');
  let prev = null;
  try {
    assertNoAncestorSymlinks(cachePath, 'Crew status cache', telemetryDir);
    const st = assertNotSymlinkIfExists(cachePath, 'Crew status cache');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_SMALL_JSON_BYTES) {
      const parsed = JSON.parse(readRegularFileBounded(cachePath, MAX_SMALL_JSON_BYTES, 'Crew status cache', telemetryDir));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        prev = parsed;
      }
    }
  } catch {
    prev = null;
  }

  const installedAgents = prev && Number.isFinite(Number(prev.installedAgents))
    ? Number(prev.installedAgents)
    : [...detectInstalledPersonaHarnesses(env).values()].filter((h) => h.length > 0).length;

  const payload = {
    ...(prev || {}),
    schema: 'crew-flashmob.status-cache.v1',
    updatedAtUtc: new Date().toISOString(),
    installedAgents,
    sessions: prev && Number.isFinite(Number(prev.sessions)) ? Number(prev.sessions) : 0,
    turns: prev && Number.isFinite(Number(prev.turns)) ? Number(prev.turns) : 0,
    costUsd: prev && Number.isFinite(Number(prev.costUsd)) ? round2(Number(prev.costUsd)) : 0,
    cacheSavingsUsd: prev && Number.isFinite(Number(prev.cacheSavingsUsd)) ? round2(Number(prev.cacheSavingsUsd)) : 0,
    cacheHitPct: prev && Number.isFinite(Number(prev.cacheHitPct)) ? round2(Number(prev.cacheHitPct)) : 0,
    totalVerifiedVvu,
    verifiedWins,
    ...(topAgent ? { topAgent } : {}),
    ...(opts.lastEvent ? { lastEvent: sanitizeText(opts.lastEvent, 32) } : {}),
  };

  writeAtomicNoFollow(
    cachePath,
    `${JSON.stringify(payload)}\n`,
    'Crew status cache',
    0o600,
    telemetryDir
  );

  return {
    skipped: false,
    cachePath,
    totalVerifiedVvu,
    verifiedWins,
    totalWins: allWins.length,
  };
}

/**
 * Persist verified wins into `$CREW_CONFIG_DIR/telemetry/wins.jsonl`
 * (deduplicated by `winId`, symlink-safe) and immediately refresh
 * `status-cache.json` so Claude Band and CLI status bars show live VVUs.
 */
function syncVerifiedWinsToGlobalTelemetry(inputRecords, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  if (shouldSkipUnisolatedTestTelemetryWrite(opts, env)) {
    return {
      schema: CREW_WINS_SCHEMA,
      skipped: true,
      added: 0,
      duplicates: 0,
      verifiedAdded: 0,
      quarantinedAdded: 0,
      totalWins: 0,
      totalVerifiedVvu: 0,
      verifiedWins: 0,
      statusCacheUpdated: false,
    };
  }
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  const items = Array.isArray(inputRecords) ? inputRecords : (inputRecords ? [inputRecords] : []);
  let recRes = {
    schema: CREW_WINS_SCHEMA,
    winsFile: path.join(telemetryDir, 'wins.jsonl'),
    added: 0,
    duplicates: 0,
    verifiedAdded: 0,
    quarantinedAdded: 0,
    totalWins: 0,
    totalVerifiedVvu: 0,
  };
  if (items.length > 0) {
    recRes = recordVerifiableWins(items, { telemetryDir, env, cwd: opts.cwd });
  }
  const cacheRes = refreshStatusCacheWins({ telemetryDir, env, lastEvent: opts.lastEvent });
  return {
    ...recRes,
    skipped: false,
    totalVerifiedVvu: cacheRes.totalVerifiedVvu,
    verifiedWins: cacheRes.verifiedWins,
    statusCacheUpdated: !cacheRes.skipped,
  };
}

/**
 * Read optional VIBES `.ai-audit/` summary in the target workspace (zero
 * dependency on NeckBeard; strictly symlink-safe and bounded).
 */
function readWorkspaceVibesSummary(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const auditDir = path.join(resolvedCwd, '.ai-audit');
  try {
    assertNoAncestorSymlinks(auditDir, 'VIBES .ai-audit dir', resolvedCwd);
    const st = assertNotSymlinkIfExists(auditDir, 'VIBES .ai-audit dir');
    if (!st || !st.isDirectory()) return { present: false };

    let manifestEntries = 0;
    const manifestPath = path.join(auditDir, 'manifest.json');
    const mSt = assertNotSymlinkIfExists(manifestPath, 'VIBES manifest.json');
    if (mSt && mSt.isFile() && mSt.size > 0 && mSt.size <= MAX_SMALL_JSON_BYTES) {
      const m = JSON.parse(readRegularFileBounded(manifestPath, MAX_SMALL_JSON_BYTES, 'VIBES manifest.json', auditDir));
      if (m && m.entries && typeof m.entries === 'object') {
        manifestEntries = Object.keys(m.entries).length;
      }
    }

    let annotations = 0;
    let verifiedAnnotations = 0;
    let incidents = 0;
    let maxPrismRisk = 0;
    const annPath = path.join(auditDir, 'annotations.jsonl');
    const aSt = assertNotSymlinkIfExists(annPath, 'VIBES annotations.jsonl');
    if (aSt && aSt.isFile() && aSt.size > 0) {
      for (const line of readJsonlLinesBounded(annPath, MAX_SMALL_JSON_BYTES)) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const rec = JSON.parse(t);
          annotations += 1;
          if (rec.verified === true || rec.assurance_level === 'high' || rec.assurance_level === 'verified') {
            verifiedAnnotations += 1;
          }
          if (rec.type === 'incident' || rec.incident_id) incidents += 1;
          const rScore = Number(rec.risk_score);
          if (Number.isFinite(rScore) && rScore > maxPrismRisk) maxPrismRisk = rScore;
        } catch {}
      }
    }

    return {
      present: true,
      project: sanitizeProjectName(resolvedCwd),
      manifestEntries,
      annotations,
      verifiedAnnotations,
      incidents,
      maxPrismRisk: round2(maxPrismRisk),
    };
  } catch {
    return { present: false };
  }
}

/**
 * Discover and aggregate any local `.crew/flashmob/<slug>/board.md` boards
 * in `cwd` to extract their verifiable wins + latest executive audit report.
 */
function discoverWorkspaceAuditBoards(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const root = path.join(resolvedCwd, '.crew', 'flashmob');
  const boardPaths = [];
  try {
    assertNoAncestorSymlinks(root, 'flashmob boards dir', resolvedCwd);
    const st = assertNotSymlinkIfExists(root, 'flashmob boards dir');
    if (!st || !st.isDirectory()) return { boardPaths: [], latestReport: null, wins: [] };
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isSymbolicLink() || !e.isDirectory()) continue;
      const bp = path.join(root, e.name, 'board.md');
      const bSt = assertNotSymlinkIfExists(bp, 'board.md');
      if (bSt && bSt.isFile() && bSt.size > 0) {
        boardPaths.push(bp);
      }
    }
  } catch {
    return { boardPaths: [], latestReport: null, wins: [] };
  }

  if (boardPaths.length === 0) {
    return { boardPaths: [], latestReport: null, wins: [] };
  }

  try {
    const latestReport = aggregateCrewReport({
      boards: boardPaths,
      cwd: resolvedCwd,
      target: sanitizeProjectName(resolvedCwd),
    });
    const findingWins = latestReport.verifiableWins && Array.isArray(latestReport.verifiableWins.wins)
      ? latestReport.verifiableWins.wins
      : [];
    const winsById = new Map();
    for (const w of findingWins) {
      const v = verifyWinRecord(w);
      if (v && !winsById.has(v.winId)) winsById.set(v.winId, v);
    }
    for (const bp of boardPaths) {
      try {
        const boardText = readRegularFileBounded(bp, MAX_BOARD_READ_BYTES, 'board.md', resolvedCwd);
        const slugDir = path.dirname(bp);
        const slug = path.basename(slugDir);
        let plan = null;
        const planPath = path.join(slugDir, 'plan.json');
        const pSt = assertNotSymlinkIfExists(planPath, 'plan.json');
        if (pSt && pSt.isFile() && pSt.size > 0 && pSt.size <= MAX_PLAN_READ_BYTES) {
          try {
            plan = JSON.parse(readRegularFileBounded(planPath, MAX_PLAN_READ_BYTES, 'plan.json', resolvedCwd));
          } catch {
            plan = null;
          }
        }
        const extracted = extractVerifiedWinsFromBoard({
          boardText,
          boardPath: bp,
          plan,
          flashmobSlug: slug,
          cwd: resolvedCwd,
          project: sanitizeProjectName(resolvedCwd),
          skipFindingAggregation: true,
        });
        for (const w of extracted.deliveryWins) {
          if (w && !winsById.has(w.winId)) winsById.set(w.winId, w);
        }
      } catch {
        // Fail-open per board
      }
    }
    return { boardPaths, latestReport, wins: [...winsById.values()] };
  } catch {
    return { boardPaths, latestReport: null, wins: [] };
  }
}

function detectInstalledPersonaHarnesses(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const home = getHomeDir(safeEnv);
  const claudeRoot = (typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' && safeEnv.CLAUDE_CONFIG_DIR.trim())
    ? safeEnv.CLAUDE_CONFIG_DIR.trim()
    : path.join(home, '.claude');
  const codexRoot = (typeof safeEnv.CODEX_HOME === 'string' && safeEnv.CODEX_HOME.trim())
    ? safeEnv.CODEX_HOME.trim()
    : path.join(home, '.codex');
  const agyRoot = path.join(home, '.gemini', 'config', 'plugins');
  const cursorRoot = path.join(home, '.cursor', 'plugins');
  const regDir = path.join(resolveCrewConfigDir(safeEnv), 'registry', 'personas');

  const result = new Map();
  for (const p of ALL_CREW_PERSONAS) {
    const h = [];
    if (fs.existsSync(path.join(claudeRoot, 'plugins', 'cache', p.personaId)) || fs.existsSync(path.join(claudeRoot, 'plugins', 'marketplaces', p.personaId))) h.push('claude');
    if (fs.existsSync(path.join(codexRoot, 'plugins', 'cache', p.personaId))) h.push('codex');
    if (fs.existsSync(path.join(agyRoot, p.personaId))) h.push('antigravity');
    if (fs.existsSync(path.join(cursorRoot, p.personaId))) h.push('cursor');
    if (fs.existsSync(path.join(regDir, `${p.personaId}.json`))) h.push('registry');
    result.set(p.personaId, h);
  }
  return result;
}

/**
 * Collect the complete Crew HQ snapshot: multi-harness sessions (spend, tokens,
 * prompt-cache savings, velocity), all-16 Crew persona HQ cards (VVUs +
 * provable wins), VIBES summary, and latest executive risk surface report.
 */
function collectCrewHqSnapshot(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);
  const cwd = path.resolve(opts.cwd || process.cwd());
  ensureSafeTelemetryDir(telemetryDir);

  const scanRes = opts.skipTranscriptScan
    ? { backend: 'skipped', cacheHits: 0, parsedFresh: 0, sessions: Array.isArray(opts.sessions) ? opts.sessions : [] }
    : scanLocalHarnessSessions({ env, home: opts.home, telemetryDir, maxFiles: opts.maxFiles });

  const sessions = Array.isArray(opts.sessions) ? opts.sessions : scanRes.sessions;

  // Register current project workspace locally (rootPath stays in projects.json; never exported to HTML/JSON)
  if (!opts.skipProjectRegister) {
    try {
      registerProjectWorkspace(cwd, { telemetryDir, env });
    } catch {
      // Non-fatal
    }
    // Discover real non-temp project roots from Claude Code's ~/.claude/projects/ directory
    if (!opts.skipTranscriptScan) {
      try {
        const homeDir = opts.home || getHomeDir(env);
        const claudeRoot = (typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim())
          ? env.CLAUDE_CONFIG_DIR.trim()
          : path.join(homeDir, '.claude');
        const projRoot = path.join(claudeRoot, 'projects');
        const pst = assertNotSymlinkIfExists(projRoot, 'claude projects');
        if (pst && pst.isDirectory()) {
          const dirs = fs.readdirSync(projRoot, { withFileTypes: true }).slice(0, 60);
          for (const d of dirs) {
            if (d.isSymbolicLink() || !d.isDirectory()) continue;
            if (d.name.includes('var-folders') || d.name.includes('-tmp-') || d.name.includes('cfm-bench')) continue;
            const dPath = path.join(projRoot, d.name);
            try {
              const firstJsonl = fs.readdirSync(dPath).find((f) => f.endsWith('.jsonl') && !f.startsWith('agent-'));
              if (!firstJsonl) continue;
              const fp = path.join(dPath, firstJsonl);
              const fd = fs.openSync(fp, 'r');
              const buf = Buffer.allocUnsafe(8192);
              const n = fs.readSync(fd, buf, 0, buf.length, 0);
              fs.closeSync(fd);
              const head = buf.subarray(0, n).toString('utf8');
              for (const line of head.split(/\r?\n/)) {
                const t = line.trim();
                if (!t.startsWith('{')) continue;
                try {
                  const rec = JSON.parse(t);
                  if (typeof rec.cwd === 'string' && rec.cwd.trim() && path.isAbsolute(rec.cwd)) {
                    const resolvedProj = path.resolve(rec.cwd);
                    if (
                      !resolvedProj.startsWith('/tmp') &&
                      !resolvedProj.startsWith('/private/tmp') &&
                      !resolvedProj.startsWith('/var/folders') &&
                      !resolvedProj.startsWith('/private/var/folders')
                    ) {
                      registerProjectWorkspace(resolvedProj, { telemetryDir, env, harness: 'claude' });
                    }
                    break;
                  }
                } catch {
                  // skip truncated line
                }
              }
            } catch {
              // ignore unreadable project dir
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }

  // Gather verifiable wins from global wins.jsonl, repo .crew/wins.jsonl, and local flashmob boards
  const globalWinsFile = path.join(telemetryDir, 'wins.jsonl');
  const repoWinsFile = path.join(cwd, '.crew', 'wins.jsonl');
  const boardDiscovery = discoverWorkspaceAuditBoards(cwd);
  const vibes = readWorkspaceVibesSummary(cwd);

  if (boardDiscovery.latestReport) {
    try {
      archiveCrewReport(boardDiscovery.latestReport, {
        telemetryDir,
        env,
        cwd,
        source: 'audit-boards',
        boardCount: boardDiscovery.boardPaths.length,
      });
    } catch {
      // Non-fatal
    }
  }

  const siblingBoardWins = [];

  // Also refresh reports for up to 32 most-recently-seen existing registered projects that have local flashmob boards
  if (!opts.skipProjectRegister) {
    try {
      const regStore = readProjectsStore(telemetryDir);
      const isTempProjPath = (rp) =>
        rp.startsWith('/tmp') ||
        rp.startsWith('/private/tmp') ||
        rp.startsWith('/var/folders') ||
        rp.startsWith('/private/var/folders') ||
        rp.includes('cfm-bench');
      const regList = Object.values(regStore.projects || {})
        .filter((proj) => {
          if (!proj || typeof proj.rootPath !== 'string' || !proj.rootPath.trim()) return false;
          const rp = path.resolve(proj.rootPath);
          if (rp === cwd) return false;
          try {
            const st = fs.lstatSync(rp);
            return !st.isSymbolicLink() && st.isDirectory();
          } catch {
            return false;
          }
        })
        .sort((a, b) => {
          const tempA = isTempProjPath(path.resolve(a.rootPath)) ? 1 : 0;
          const tempB = isTempProjPath(path.resolve(b.rootPath)) ? 1 : 0;
          if (tempA !== tempB) return tempA - tempB;
          const tsA = String(a.lastSeenUtc || a.updatedAtUtc || '');
          const tsB = String(b.lastSeenUtc || b.updatedAtUtc || '');
          return lexCompare(tsB, tsA) || lexCompare(String(a.rootPath || ''), String(b.rootPath || ''));
        })
        .slice(0, 32);
      for (const proj of regList) {
        try {
          const st = fs.lstatSync(proj.rootPath);
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          const bPaths = findBoardPathsInProject(proj.rootPath);
          if (bPaths.length > 0) {
            const rpt = aggregateCrewReport({
              boards: bPaths,
              cwd: proj.rootPath,
              target: proj.project,
              env,
            });
            archiveCrewReport(rpt, {
              telemetryDir,
              env,
              cwd: proj.rootPath,
              project: proj.project,
              projectId: proj.projectId,
              source: 'audit-boards',
              boardCount: bPaths.length,
            });
            if (rpt.verifiableWins && Array.isArray(rpt.verifiableWins.wins) && rpt.verifiableWins.wins.length > 0) {
              siblingBoardWins.push(...rpt.verifiableWins.wins);
            }
            for (const bp of bPaths) {
              try {
                const bText = readRegularFileBounded(bp, MAX_BOARD_READ_BYTES, 'board.md', proj.rootPath);
                const slugDir = path.dirname(bp);
                const slug = path.basename(slugDir);
                let sibPlan = null;
                const sibPlanPath = path.join(slugDir, 'plan.json');
                const pSt = assertNotSymlinkIfExists(sibPlanPath, 'plan.json');
                if (pSt && pSt.isFile() && pSt.size > 0 && pSt.size <= MAX_PLAN_READ_BYTES) {
                  try {
                    sibPlan = JSON.parse(readRegularFileBounded(sibPlanPath, MAX_PLAN_READ_BYTES, 'plan.json', proj.rootPath));
                  } catch {
                    sibPlan = null;
                  }
                }
                const extracted = extractVerifiedWinsFromBoard({
                  boardText: bText,
                  boardPath: bp,
                  plan: sibPlan,
                  flashmobSlug: slug,
                  cwd: proj.rootPath,
                  project: proj.project || sanitizeProjectName(proj.rootPath),
                  env,
                  skipFindingAggregation: true,
                });
                if (extracted.deliveryWins.length > 0) {
                  siblingBoardWins.push(...extracted.deliveryWins);
                }
              } catch {
                // Fail-open per sibling board
              }
            }
          }
        } catch {
          // Ignore unreachable or symlinked sibling project
        }
      }
    } catch {
      // Non-fatal
    }
  }

  const discoveredBoardWins = [...boardDiscovery.wins, ...siblingBoardWins];
  const verifiedDiscoveredWins = discoveredBoardWins.filter((w) => {
    const v = verifyWinRecord(w);
    return Boolean(v && v.verified);
  });
  if (verifiedDiscoveredWins.length > 0) {
    try {
      recordVerifiableWins(verifiedDiscoveredWins, { telemetryDir, env, cwd });
    } catch {
      // Non-fatal: never break dashboard snapshot if wins ledger write fails
    }
  }

  const winsById = new Map();
  const ingestWinList = (list) => {
    for (const w of list) {
      const v = verifyWinRecord(w);
      if (!v) continue;
      if (!winsById.has(v.winId)) {
        winsById.set(v.winId, v);
      }
    }
  };
  ingestWinList(readWinsFromFile(globalWinsFile, telemetryDir));
  ingestWinList(readWinsFromFile(repoWinsFile, cwd));
  ingestWinList(discoveredBoardWins);
  if (Array.isArray(opts.extraWins)) ingestWinList(opts.extraWins);

  const allWins = [...winsById.values()].sort(
    (a, b) => lexCompare(b.timestampUtc, a.timestampUtc) || b.vvu - a.vvu || lexCompare(a.winId, b.winId)
  );

  // Portfolio totals
  let totalCostUsd = 0;
  let totalCacheSavingsUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalTurns = 0;
  let totalAgentComputeMs = 0;
  let totalWallClockMs = 0;

  const byHarness = new Map();
  const byWorkspace = new Map();
  const byModel = new Map();
  const byDay = new Map();

  // Per-agent map seeded with all 16 official Crew personas
  const installedHarnessesMap = detectInstalledPersonaHarnesses(env);
  const agentMap = new Map();
  for (const p of ALL_CREW_PERSONAS) {
    const harnesses = installedHarnessesMap.get(p.personaId) || [];
    agentMap.set(p.personaId, {
      personaId: p.personaId,
      displayName: p.displayName,
      code: p.code,
      primaryBucket: p.primaryBucket,
      installed: harnesses.length > 0,
      installedHarnesses: harnesses,
      sessions: 0,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0,
      cacheSavingsUsd: 0,
      agentComputeMs: 0,
      totalVvu: 0,
      verifiedWins: 0,
      unverifiedCount: 0,
      corroboratedSaves: 0,
      categories: {},
      projects: new Set(),
      wins: [],
    });
  }

  for (const s of sessions) {
    const cost = safeNonNeg(s.costUsd);
    const saved = safeNonNeg(s.cacheSavingsUsd);
    const inT = safeNonNeg(s.inputTokens);
    const outT = safeNonNeg(s.outputTokens);
    const crT = safeNonNeg(s.cacheReadTokens);
    const cwT = safeNonNeg(s.cacheWriteTokens);
    const turns = Math.max(1, Math.trunc(safeNonNeg(s.turns)));
    const compMs = safeNonNeg(s.agentComputeMs);
    const wallMs = safeNonNeg(s.wallClockMs);

    totalCostUsd += cost;
    totalCacheSavingsUsd += saved;
    totalInputTokens += inT;
    totalOutputTokens += outT;
    totalCacheReadTokens += crT;
    totalCacheWriteTokens += cwT;
    totalTurns += turns;
    totalAgentComputeMs += compMs;
    totalWallClockMs += wallMs;

    // Harness rollup
    const hKey = s.harness || 'unknown';
    if (!byHarness.has(hKey)) {
      byHarness.set(hKey, { harness: hKey, sessions: 0, turns: 0, tokens: 0, costUsd: 0, cacheSavingsUsd: 0, agentComputeMs: 0 });
    }
    const hRow = byHarness.get(hKey);
    hRow.sessions += 1;
    hRow.turns += turns;
    hRow.tokens += inT + outT + crT + cwT;
    hRow.costUsd += cost;
    hRow.cacheSavingsUsd += saved;
    hRow.agentComputeMs += compMs;

    // Workspace rollup
    const wKey = s.project || 'workspace';
    if (!byWorkspace.has(wKey)) {
      byWorkspace.set(wKey, {
        project: wKey,
        sessions: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        agentComputeMs: 0,
        wallClockMs: 0,
        verifiedVvu: 0,
        verifiedWins: 0,
      });
    }
    const wRow = byWorkspace.get(wKey);
    wRow.sessions += 1;
    wRow.turns += turns;
    wRow.inputTokens += inT;
    wRow.outputTokens += outT;
    wRow.cacheReadTokens += crT;
    wRow.costUsd += cost;
    wRow.cacheSavingsUsd += saved;
    wRow.agentComputeMs += compMs;
    wRow.wallClockMs += wallMs;

    // Model rollup
    const mKey = s.model || 'unknown';
    if (!byModel.has(mKey)) {
      byModel.set(mKey, { model: mKey, sessions: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, cacheSavingsUsd: 0 });
    }
    const mRow = byModel.get(mKey);
    mRow.sessions += 1;
    mRow.turns += turns;
    mRow.inputTokens += inT;
    mRow.outputTokens += outT;
    mRow.cacheReadTokens += crT;
    mRow.costUsd += cost;
    mRow.cacheSavingsUsd += saved;

    // Daily rollup
    const dKey = s.dateKey || new Date().toISOString().slice(0, 10);
    if (!byDay.has(dKey)) {
      byDay.set(dKey, { date: dKey, sessions: 0, turns: 0, costUsd: 0, cacheSavingsUsd: 0, verifiedVvu: 0 });
    }
    const dRow = byDay.get(dKey);
    dRow.sessions += 1;
    dRow.turns += turns;
    dRow.costUsd += cost;
    dRow.cacheSavingsUsd += saved;

    // Per-agent session attribution (split evenly if multiple personas active in one session so spend never double-counts)
    const activeP = Array.isArray(s.personas) ? s.personas.filter((id) => agentMap.has(id)) : [];
    if (activeP.length > 0) {
      const share = 1 / activeP.length;
      for (const pid of activeP) {
        const a = agentMap.get(pid);
        a.sessions += 1;
        a.turns += Math.max(1, Math.round(turns * share));
        a.inputTokens += Math.round(inT * share);
        a.outputTokens += Math.round(outT * share);
        a.cacheReadTokens += Math.round(crT * share);
        a.costUsd += cost * share;
        a.cacheSavingsUsd += saved * share;
        a.agentComputeMs += compMs * share;
        a.projects.add(wKey);
      }
    }
  }

  // Attribute Verifiable Wins & Honest VVUs across Crew HQ personas, workspaces, and days
  let totalVerifiedVvuCents = 0;
  let verifiedWinsCount = 0;
  let unverifiedWinsCount = 0;

  for (const w of allWins) {
    const vvuCents = w.verified ? Math.round(w.vvu * 100) : 0;
    if (w.verified) {
      verifiedWinsCount += 1;
      totalVerifiedVvuCents += vvuCents;
    } else {
      unverifiedWinsCount += 1;
    }

    if (!agentMap.has(w.personaId)) {
      agentMap.set(w.personaId, {
        personaId: w.personaId,
        displayName: w.displayName,
        code: w.displayName.slice(0, 2).toUpperCase(),
        primaryBucket: w.bucket || 'scalability',
        installed: false,
        installedHarnesses: [],
        sessions: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        agentComputeMs: 0,
        totalVvu: 0,
        verifiedWins: 0,
        unverifiedCount: 0,
        corroboratedSaves: 0,
        categories: {},
        projects: new Set(),
        wins: [],
      });
    }
    const a = agentMap.get(w.personaId);
    if (w.verified) {
      a.totalVvu = round2(a.totalVvu + w.vvu);
      a.verifiedWins += 1;
      if (w.savedEffort && w.savedEffort.corroboratedBy && w.savedEffort.corroboratedBy.length > 0) {
        a.corroboratedSaves += 1;
      }
      a.categories[w.category] = (a.categories[w.category] || 0) + 1;
    } else {
      a.unverifiedCount += 1;
    }
    a.projects.add(w.project);
    if (a.wins.length < 30) a.wins.push(w);

    // Roll into workspace & day
    if (!byWorkspace.has(w.project)) {
      byWorkspace.set(w.project, {
        project: w.project,
        sessions: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        agentComputeMs: 0,
        wallClockMs: 0,
        verifiedVvu: 0,
        verifiedWins: 0,
      });
    }
    const ws = byWorkspace.get(w.project);
    if (w.verified) {
      ws.verifiedVvu = round2(ws.verifiedVvu + w.vvu);
      ws.verifiedWins += 1;
    }

    const dKey = String(w.timestampUtc || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
    if (!byDay.has(dKey)) {
      byDay.set(dKey, { date: dKey, sessions: 0, turns: 0, costUsd: 0, cacheSavingsUsd: 0, verifiedVvu: 0 });
    }
    if (w.verified) {
      byDay.get(dKey).verifiedVvu = round2(byDay.get(dKey).verifiedVvu + w.vvu);
    }
  }

  const totalVerifiedVvu = round2(totalVerifiedVvuCents / 100);
  const totalTokens = totalInputTokens + totalOutputTokens + totalCacheReadTokens + totalCacheWriteTokens;
  const cacheDenominator = totalInputTokens + totalCacheReadTokens;
  const cacheHitPct = cacheDenominator > 0 ? round2((totalCacheReadTokens / cacheDenominator) * 100) : 0;
  const computeHours = totalAgentComputeMs / 3600000;
  const deliveryPaceVvPerHr = computeHours > 0 && totalVerifiedVvu > 0 ? round2(totalVerifiedVvu / computeHours) : 0;
  const yieldVvPer1mTokens = totalTokens > 0 && totalVerifiedVvu > 0 ? round2((totalVerifiedVvu / totalTokens) * 1e6) : 0;
  const costPerVvuUsd = totalVerifiedVvu > 0 && totalCostUsd > 0 ? round4(totalCostUsd / totalVerifiedVvu) : 0;

  const agents = [...agentMap.values()]
    .map((a) => {
      const aTokens = a.inputTokens + a.outputTokens + a.cacheReadTokens;
      const aHours = a.agentComputeMs / 3600000;
      return {
        personaId: a.personaId,
        displayName: a.displayName,
        code: a.code,
        primaryBucket: a.primaryBucket,
        installed: a.installed,
        installedHarnesses: a.installedHarnesses,
        sessions: a.sessions,
        turns: a.turns,
        totalTokens: aTokens,
        costUsd: round4(a.costUsd),
        cacheSavingsUsd: round4(a.cacheSavingsUsd),
        agentComputeMs: Math.trunc(a.agentComputeMs),
        totalVvu: round2(a.totalVvu),
        verifiedWins: a.verifiedWins,
        unverifiedCount: a.unverifiedCount,
        corroboratedSaves: a.corroboratedSaves,
        vvPerHour: aHours > 0 && a.totalVvu > 0 ? round2(a.totalVvu / aHours) : 0,
        vvPer1mTokens: aTokens > 0 && a.totalVvu > 0 ? round2((a.totalVvu / aTokens) * 1e6) : 0,
        categories: a.categories,
        projects: [...a.projects].sort(lexCompare).slice(0, 12),
        wins: a.wins,
      };
    })
    .sort((a, b) => {
      if (b.totalVvu !== a.totalVvu) return b.totalVvu - a.totalVvu;
      if (b.verifiedWins !== a.verifiedWins) return b.verifiedWins - a.verifiedWins;
      if (b.sessions !== a.sessions) return b.sessions - a.sessions;
      return lexCompare(a.displayName, b.displayName);
    });

  const registeredProjects = listRegisteredProjectsPublic(telemetryDir);
  const archivedReports = listArchivedReportsForDashboard(telemetryDir, 40);
  const regByName = new Map(registeredProjects.map((p) => [p.project, p]));
  const reportCountByProject = new Map();
  const latestReportByProject = new Map();
  for (const rpt of archivedReports) {
    reportCountByProject.set(rpt.project, (reportCountByProject.get(rpt.project) || 0) + 1);
    if (!latestReportByProject.has(rpt.project)) latestReportByProject.set(rpt.project, rpt);
  }

  // Ensure every registered project Crew has run in appears in workspaces even with 0 transcript sessions
  for (const p of registeredProjects) {
    if (!byWorkspace.has(p.project)) {
      byWorkspace.set(p.project, {
        project: p.project,
        sessions: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        agentComputeMs: 0,
        wallClockMs: 0,
        verifiedVvu: 0,
        verifiedWins: 0,
      });
    }
  }

  const workspaces = [...byWorkspace.values()]
    .map((w) => {
      const denom = w.inputTokens + w.cacheReadTokens;
      const reg = regByName.get(w.project) || null;
      const latestRpt = latestReportByProject.get(w.project) || null;
      return {
        ...w,
        projectId: reg ? reg.projectId : null,
        canReanalyze: reg ? Boolean(reg.canReanalyze) : false,
        activeBoards: reg ? Number(reg.activeBoards || 0) : 0,
        engagedCodes: reg && Array.isArray(reg.engagedCodes) ? reg.engagedCodes : [],
        vibesPresent: reg ? Boolean(reg.vibesPresent) : false,
        reportCount: reportCountByProject.get(w.project) || (reg ? reg.reportCount : 0),
        latestReportId: latestRpt ? latestRpt.reportId : (reg ? reg.latestReportId : null),
        latestGrade: latestRpt ? latestRpt.riskGrade : (reg ? reg.latestGrade : null),
        latestRiskScore: latestRpt ? latestRpt.overallRiskScore : (reg ? reg.latestRiskScore : null),
        lastSeenUtc: reg ? reg.lastSeenUtc : null,
        totalTokens: w.inputTokens + w.outputTokens + w.cacheReadTokens,
        cacheHitPct: denom > 0 ? round2((w.cacheReadTokens / denom) * 100) : 0,
        costUsd: round4(w.costUsd),
        cacheSavingsUsd: round4(w.cacheSavingsUsd),
        costSharePct: totalCostUsd > 0 ? round2((w.costUsd / totalCostUsd) * 100) : 0,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.verifiedVvu - a.verifiedVvu || b.reportCount - a.reportCount || lexCompare(a.project, b.project));

  const models = [...byModel.values()]
    .map((m) => {
      const denom = m.inputTokens + m.cacheReadTokens;
      return {
        ...m,
        cacheHitPct: denom > 0 ? round2((m.cacheReadTokens / denom) * 100) : 0,
        costUsd: round4(m.costUsd),
        cacheSavingsUsd: round4(m.cacheSavingsUsd),
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || lexCompare(a.model, b.model));

  const harnesses = [...byHarness.values()]
    .map((h) => ({
      ...h,
      costUsd: round4(h.costUsd),
      cacheSavingsUsd: round4(h.cacheSavingsUsd),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.sessions - a.sessions || lexCompare(a.harness, b.harness));

  const daily = [...byDay.values()]
    .map((d) => ({
      ...d,
      costUsd: round4(d.costUsd),
      cacheSavingsUsd: round4(d.cacheSavingsUsd),
      verifiedVvu: round2(d.verifiedVvu),
    }))
    .sort((a, b) => lexCompare(a.date, b.date))
    .slice(-30);

  let modelPerformance = { totalRuns: 0, modelsTracked: 0, byModel: [], byWorkDomain: [], byTaskType: [], matrix: [], recommendations: [] };
  try {
    modelPerformance = summarizeModelPerformance({ env, telemetryDir, unbounded: true });
  } catch {
    // Keep snapshot resilient when model_runs is absent
  }

  let forgedSummary = {
    totalEvents: 0,
    sharingEnabled: false,
    builtinUsage: Object.fromEntries(ALL_CREW_PERSONAS.map((p) => [p.personaId, 0])),
    customAgents: [],
    topDomains: [],
    topToolGaps: [],
    nominationCandidates: [],
  };
  try {
    forgedSummary = buildForgedTelemetrySummary({
      cwd,
      slug: opts.slug,
      configDir,
      telemetryDir,
      env,
      agents,
      wins: allWins,
    });
  } catch (err) {
    if (isFatalSymlinkOrTraversalError(err)) throw err;
  }

  const snapshot = {
    schema: HQ_SCHEMA_VERSION,
    generatedAtUtc: new Date().toISOString(),
    cacheBackend: scanRes.backend,
    installedAgentCount: agents.filter((a) => a.installed).length,
    portfolio: {
      sessions: sessions.length,
      turns: totalTurns,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheWriteTokens: totalCacheWriteTokens,
      totalTokens,
      cacheHitPct,
      costUsd: round4(totalCostUsd),
      cacheSavingsUsd: round4(totalCacheSavingsUsd),
      agentComputeMs: Math.trunc(totalAgentComputeMs),
      wallClockMs: Math.trunc(totalWallClockMs),
      totalVerifiedVvu,
      verifiedWins: verifiedWinsCount,
      unverifiedWins: unverifiedWinsCount,
      deliveryPaceVvPerHr,
      yieldVvPer1mTokens,
      costPerVvuUsd,
    },
    harnesses,
    workspaces,
    projects: registeredProjects,
    reports: archivedReports,
    models,
    modelPerformance,
    forgedSummary,
    daily,
    agents,
    wins: allWins.slice(0, MAX_RECENT_WINS),
    recentSessions: sessions.slice(0, MAX_RECENT_SESSIONS),
    vibes,
    latestAuditReport: boardDiscovery.latestReport,
  };

  // Update lightweight instant status-cache.json (< 2 KiB) for zero-token CLI status bars
  writeStatusCacheFromSnapshot(snapshot, telemetryDir);

  return snapshot;
}

function writeStatusCacheFromSnapshot(snapshot, telemetryDir) {
  try {
    ensureSafeTelemetryDir(telemetryDir);
    const cachePath = path.join(telemetryDir, 'status-cache.json');
    const p = snapshot.portfolio || {};
    const topAgent = (snapshot.agents || []).find((a) => a.totalVvu > 0) || null;
    const payload = {
      schema: 'crew-flashmob.status-cache.v1',
      updatedAtUtc: snapshot.generatedAtUtc || new Date().toISOString(),
      installedAgents: snapshot.installedAgentCount || 0,
      sessions: p.sessions || 0,
      turns: p.turns || 0,
      costUsd: round2(p.costUsd || 0),
      cacheSavingsUsd: round2(p.cacheSavingsUsd || 0),
      cacheHitPct: round2(p.cacheHitPct || 0),
      totalVerifiedVvu: round2(p.totalVerifiedVvu || 0),
      verifiedWins: p.verifiedWins || 0,
      topAgent: topAgent ? { name: topAgent.displayName, vvu: topAgent.totalVvu } : null,
      vibesActive: Boolean(snapshot.vibes && snapshot.vibes.present),
      readinessGrade: snapshot.latestAuditReport ? snapshot.latestAuditReport.riskGrade : null,
    };
    writeAtomicNoFollow(cachePath, `${JSON.stringify(payload)}\n`, 'Crew status cache', 0o600, telemetryDir);
  } catch {
    // Non-fatal: never break telemetry collection on status-cache write issues
  }
}

const MAX_BOARD_READ_BYTES = 4 * 1024 * 1024;
const MAX_PLAN_READ_BYTES = 1024 * 1024;
const MAX_ACTIVE_FLASHMOBS_PER_HOOK = 24;
const MAX_BACKFILL_BOARDS = 256;
const ACTIVE_SESSION_CLOCK_SKEW_MS = 5 * 60 * 1000;
const FALLBACK_ACTIVE_BOARD_WINDOW_MS = 2 * 60 * 60 * 1000;

const APPROVAL_BRACKET_TOKENS = new Set([
  'APPROVED',
  'APPROVE',
  'PASS',
  'PASSED',
  'LGTM',
  'VERIFIED',
  'ACK',
  'GO',
  'READY',
  'OK',
]);

const APPROVAL_LINE_TOKENS = new Set([
  'APPROVED',
  'APPROVE',
  'PASSED',
  'PASS',
  'LGTM',
  'VERIFIED',
  'ACK',
]);

const KNOWN_PERSONA_ID_SET = new Set(Object.keys(OFFICIAL_HANDLES || {}).filter((k) => k !== 'coordinator'));
const DISPLAY_NAME_TO_PERSONA = new Map(
  Object.entries(OFFICIAL_HANDLES || {})
    .filter(([k]) => k !== 'coordinator')
    .map(([k, v]) => [String(v).toLowerCase(), k])
);

function extractFirstLineLinear(body, maxChars = 200) {
  let start = 0;
  const len = body.length;
  while (start < len) {
    const code = body.charCodeAt(start);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
    start += 1;
  }
  if (start >= len) return '';
  let end = start;
  const limit = Math.min(len, start + maxChars);
  while (end < limit) {
    const code = body.charCodeAt(end);
    if (code === 0x0a || code === 0x0d) break;
    end += 1;
  }
  return body.slice(start, end).trim();
}

function splitUpperAlnumTokens(line) {
  const out = [];
  let cur = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const code = ch.charCodeAt(0);
    const isAlnum =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39);
    if (isAlnum) {
      cur += ch.toUpperCase();
    } else if (cur) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Deterministic O(N) approval verdict detector (mirroring `isRejectionVerdictBody`).
 * Returns false whenever `isRejectionVerdictBody(body)` is true.
 */
function isApprovalVerdictBody(body) {
  if (typeof body !== 'string' || !body.trim()) return false;
  if (isRejectionVerdictBody(body)) return false;

  let line = extractFirstLineLinear(body, 200);
  if (!line) return false;

  // Strip optional Markdown heading prefix (`# ` .. `###### `)
  if (line.charCodeAt(0) === 0x23) {
    let hashes = 0;
    while (hashes < line.length && hashes < 6 && line.charCodeAt(hashes) === 0x23) hashes += 1;
    if (hashes < line.length && (line[hashes] === ' ' || line[hashes] === '\t')) {
      line = line.slice(hashes).trimStart();
    }
  }

  let idx = 0;
  while (idx < line.length && idx < 3 && (line[idx] === '*' || line[idx] === '`')) idx += 1;
  const rest = line.slice(idx);
  if (!rest) return false;

  if (rest[0] === '[') {
    const closeIdx = rest.indexOf(']');
    if (closeIdx > 1 && closeIdx <= 32) {
      const inner = rest.slice(1, closeIdx).trim().toUpperCase().replace(/[\s_-]+/g, '-');
      if (APPROVAL_BRACKET_TOKENS.has(inner)) return true;
    }
  }

  const tokens = splitUpperAlnumTokens(rest);
  if (tokens.length === 0) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    // Guard against negated approval phrasing such as "NOT APPROVED" / "NOT PASS"
    if (i > 0 && (tokens[i - 1] === 'NOT' || tokens[i - 1] === 'NO' || tokens[i - 1] === 'UNAPPROVED')) {
      continue;
    }
    if (APPROVAL_LINE_TOKENS.has(tok)) return true;
  }
  return false;
}

function classifyExplicitVerdictLine(rawLine) {
  let line = String(rawLine || '').trim();
  if (!line || line.length > 260) return null;
  // Strip markdown bullets / emphasis prefixes linearly
  while (line.startsWith('-') || line.startsWith('*') || line.startsWith('>')) {
    line = line.slice(1).trimStart();
  }
  while (line.startsWith('#')) {
    line = line.slice(1).trimStart();
  }
  const cleanLine = line.replaceAll('**', '').replaceAll('`', '').trim();
  const upper = cleanLine.toUpperCase();

  // Explicit labeled verdict lines: "Verdict: PASS", "Status: APPROVED", "Result: FAIL", etc.
  for (const label of ['VERDICT:', 'STATUS:', 'RESULT:', 'REVIEW:', 'OUTCOME:']) {
    if (upper.startsWith(label)) {
      const val = cleanLine.slice(label.length).trim();
      if (!val) return null;
      const tokens = splitUpperAlnumTokens(val);
      const rejectTokens = new Set(['FAIL', 'FAILED', 'REJECT', 'REJECTED', 'BLOCK', 'BLOCKED', 'PUSHBACK', 'NACK', 'NO-GO', 'NEEDS', 'CHANGES']);
      for (let i = 0; i < Math.min(tokens.length, 4); i += 1) {
        if (rejectTokens.has(tokens[i])) return 'reject';
        if (tokens[i] === 'NOT' && i + 1 < tokens.length && APPROVAL_LINE_TOKENS.has(tokens[i + 1])) return 'reject';
      }
      for (let i = 0; i < Math.min(tokens.length, 4); i += 1) {
        if (i > 0 && (tokens[i - 1] === 'NOT' || tokens[i - 1] === 'NO')) continue;
        if (APPROVAL_LINE_TOKENS.has(tokens[i])) return 'pass';
      }
      return null;
    }
  }

  // Standalone bracketed verdict tags anywhere on a bounded line
  if (cleanLine[0] === '[') {
    const closeIdx = cleanLine.indexOf(']');
    if (closeIdx > 1 && closeIdx <= 32) {
      const inner = cleanLine.slice(1, closeIdx).trim().toUpperCase().replace(/[\s_-]+/g, '-');
      if (['PUSHBACK', 'REJECT', 'REJECTED', 'FAIL', 'FAILED', 'CHANGES-REQUESTED', 'BLOCK', 'BLOCKED', 'NACK', 'NO-GO'].includes(inner)) {
        return 'reject';
      }
      if (APPROVAL_BRACKET_TOKENS.has(inner)) {
        return 'pass';
      }
    }
  }
  return null;
}

function classifyVerdictPostBody(body) {
  if (typeof body !== 'string' || !body.trim()) return null;
  if (isRejectionVerdictBody(body)) return 'reject';

  // Multi-line bounded scan (first 25 + last 10 non-empty lines) for explicit Verdict:/Status:/[PASS]/[REJECTED] lines.
  // Scan BEFORE accepting first-line approval so self-contradictory posts
  // (e.g. "Verdict: PASS on linting\nVerdict: FAIL on auth") always fail closed as 'reject'.
  const nonEmpty = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const t = rawLine.trim();
    if (t) nonEmpty.push(t);
  }
  const inspect = nonEmpty.length <= 35
    ? nonEmpty
    : [...nonEmpty.slice(0, 25), ...nonEmpty.slice(-10)];

  let sawPass = false;
  for (const line of inspect) {
    const v = classifyExplicitVerdictLine(line);
    if (v === 'reject') return 'reject';
    if (v === 'pass') sawPass = true;
  }
  if (isApprovalVerdictBody(body)) return 'pass';
  return sawPass ? 'pass' : null;
}

function normalizeSlugLinear(raw, fallback = 'slice') {
  const s = sanitizeText(raw || '', 48).toLowerCase();
  let out = '';
  let prevDash = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    const isAlnum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (isAlnum) {
      out += s[i];
      prevDash = false;
    } else if (out.length > 0 && !prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return slugOk(out) ? out : fallback;
}

function inferPersonaIdFromFreeText(raw, fallback = 'neckbeard') {
  const lower = sanitizeText(raw || '', 64).toLowerCase();
  if (!lower) return fallback;
  for (const pid of KNOWN_PERSONA_ID_SET) {
    if (lower === pid || lower.startsWith(`${pid}-`) || lower.includes(pid)) {
      return pid;
    }
  }
  for (const [disp, pid] of DISPLAY_NAME_TO_PERSONA.entries()) {
    if (lower.includes(disp)) return pid;
  }
  return fallback;
}

/**
 * Fallback deterministic extractor for:
 * (A) XML boards whose `plan.json`/Post #1 Roster is absent or uses informal/general-purpose handles.
 * (B) Hand-written Markdown wave boards (e.g. `W4-W12` sections/tables with Builder, Verifier, Rounds, Verdict).
 * Strictly forbids self-approval (verifier handle must differ from worker/slice handle).
 */
function extractFallbackMembersAndVerdicts(boardText, parsedBoard, flashmobSlug) {
  const workers = [];
  const verifiers = [];
  const workerMap = new Map();
  const verifierMap = new Map();
  const workerPostCount = new Map();
  const sliceVerdicts = new Map();

  // Case A: Parsed XML board with posts, but missing or incomplete roster/verifiers
  if (parsedBoard && Array.isArray(parsedBoard.posts) && parsedBoard.posts.length > 1) {
    for (const post of parsedBoard.posts) {
      if (!post || post.number <= 1 || !post.from || post.from === 'coordinator') continue;
      const verdict = classifyVerdictPostBody(post.body);
      const isTargetSlice = Boolean(post.to && post.to !== 'all' && post.to !== 'coordinator' && post.to !== post.from);
      if (verdict && isTargetSlice) {
        const checkerHandle = normalizeSlugLinear(post.from, 'verifier');
        const sliceHandle = normalizeSlugLinear(post.to, 'slice');
        if (checkerHandle === sliceHandle) continue;
        if (!verifierMap.has(checkerHandle)) {
          const vObj = {
            handle: checkerHandle,
            kind: 'verifier',
            personaId: inferPersonaIdFromFreeText(post.from, 'edgelord'),
            role: 'review',
            checks: [],
            owns: [],
          };
          verifierMap.set(checkerHandle, vObj);
          verifiers.push(vObj);
        }
        const vObj = verifierMap.get(checkerHandle);
        if (!vObj.checks.includes(sliceHandle)) vObj.checks.push(sliceHandle);

        if (!workerMap.has(sliceHandle)) {
          const wObj = {
            handle: sliceHandle,
            kind: 'worker',
            personaId: inferPersonaIdFromFreeText(sliceHandle, 'neckbeard'),
            role: 'implement',
            owns: [],
          };
          workerMap.set(sliceHandle, wObj);
          workers.push(wObj);
        }
        if ((workerPostCount.get(sliceHandle) || 0) === 0) {
          workerPostCount.set(sliceHandle, 1);
        }

        if (!sliceVerdicts.has(sliceHandle)) sliceVerdicts.set(sliceHandle, []);
        const list = sliceVerdicts.get(sliceHandle);
        const priorRejects = list.filter((x) => x.verdict === 'reject').length;
        list.push({
          waveNumber: list.length + 1,
          verdict,
          checkerHandle,
          postNumber: post.number,
          retryCount: priorRejects,
          body: String(post.body || '').trim(),
        });
      } else if (!verdict && post.from !== 'coordinator') {
        const handle = normalizeSlugLinear(post.from, 'slice');
        if (!workerMap.has(handle) && !verifierMap.has(handle)) {
          const wObj = {
            handle,
            kind: 'worker',
            personaId: inferPersonaIdFromFreeText(`${post.from} ${String(post.body || '').slice(0, 120)}`, 'neckbeard'),
            role: 'implement',
            owns: [],
          };
          workerMap.set(handle, wObj);
          workers.push(wObj);
        }
        workerPostCount.set(handle, (workerPostCount.get(handle) || 0) + 1);
      }
    }
    return { workers, verifiers, workerPostCount, sliceVerdicts, usedFallback: sliceVerdicts.size > 0 };
  }

  // Case B: Hand-written Markdown wave boards (sections or pipe tables)
  if (typeof boardText !== 'string' || !boardText.trim()) {
    return { workers, verifiers, workerPostCount, sliceVerdicts, usedFallback: false };
  }

  const recordSliceFromMd = ({ sliceRaw, builderRaw, verifierRaw, verdictRaw, roundsRaw, filesCount, evidenceLine, lineNum }) => {
    const verdict = classifyVerdictPostBody(verdictRaw) || classifyExplicitVerdictLine(`Verdict: ${verdictRaw}`);
    if (!verdict) return;
    const sliceHandle = normalizeSlugLinear(sliceRaw, `${flashmobSlug}-s${workers.length + 1}`);
    const checkerHandle = normalizeSlugLinear(verifierRaw, '');
    if (!checkerHandle || checkerHandle === sliceHandle) return; // Require independent verifier (no self-approval)

    const builderPersona = inferPersonaIdFromFreeText(builderRaw || sliceRaw, 'neckbeard');
    const verifierPersona = inferPersonaIdFromFreeText(verifierRaw, 'edgelord');
    if (builderRaw && normalizeSlugLinear(builderRaw, '') === checkerHandle && builderPersona === verifierPersona) {
      // Allow same persona family if checker handle explicitly differs from sliceHandle, but reject identical raw handles
      if (String(builderRaw).trim().toLowerCase() === String(verifierRaw).trim().toLowerCase()) return;
    }

    if (!workerMap.has(sliceHandle)) {
      const owns = [];
      const fc = Number.isInteger(filesCount) && filesCount > 0 ? Math.min(filesCount, 50) : 0;
      for (let i = 0; i < fc; i += 1) owns.push(`slice-${sliceHandle}/file-${i + 1}`);
      const wObj = {
        handle: sliceHandle,
        kind: 'worker',
        personaId: builderPersona,
        role: builderPersona === 'hipster' ? 'experience' : 'implement',
        owns,
      };
      workerMap.set(sliceHandle, wObj);
      workers.push(wObj);
    }
    workerPostCount.set(sliceHandle, (workerPostCount.get(sliceHandle) || 0) + 1);

    if (!verifierMap.has(checkerHandle)) {
      const vObj = {
        handle: checkerHandle,
        kind: 'verifier',
        personaId: verifierPersona,
        role: 'review',
        checks: [],
        owns: [],
      };
      verifierMap.set(checkerHandle, vObj);
      verifiers.push(vObj);
    }
    const vObj = verifierMap.get(checkerHandle);
    if (!vObj.checks.includes(sliceHandle)) vObj.checks.push(sliceHandle);

    const roundsNum = /^\d+$/.test(String(roundsRaw || '').trim())
      ? Math.max(1, Math.min(Number.parseInt(String(roundsRaw).trim(), 10), 10))
      : 1;
    if (!sliceVerdicts.has(sliceHandle)) sliceVerdicts.set(sliceHandle, []);
    const list = sliceVerdicts.get(sliceHandle);
    // Emit prior rejection rounds when rounds > 1 and final verdict is pass
    if (verdict === 'pass' && roundsNum > 1 && list.length === 0) {
      for (let r = 1; r < roundsNum; r += 1) {
        list.push({
          waveNumber: r,
          verdict: 'reject',
          checkerHandle,
          postNumber: lineNum || r,
          retryCount: r - 1,
          body: sanitizeText(`Round ${r} pushback before ${verdictRaw}: ${evidenceLine || sliceRaw}`, 200),
        });
      }
    }
    const priorRejects = list.filter((x) => x.verdict === 'reject').length;
    list.push({
      waveNumber: list.length + 1,
      verdict,
      checkerHandle,
      postNumber: lineNum || list.length + 1,
      retryCount: priorRejects,
      body: sanitizeText(evidenceLine || `${verdictRaw} (${sliceHandle} verified by ${checkerHandle})`, 240),
    });
  };

  const lines = boardText.split(/\r?\n/);
  // Pass B1: Markdown tables with Slice | Builder | Verifier | Rounds | Verdict columns
  let tableCols = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) {
      tableCols = null;
      continue;
    }
    const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
    if (cells.length < 3) continue;
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    const lowerCells = cells.map((c) => c.toLowerCase());
    if (!tableCols && lowerCells.some((c) => c.includes('slice') || c.includes('task')) && lowerCells.some((c) => c.includes('verdict') || c.includes('status'))) {
      tableCols = {
        slice: lowerCells.findIndex((c) => c.includes('slice') || c.includes('task') || c.includes('id')),
        builder: lowerCells.findIndex((c) => c.includes('builder') || c.includes('worker') || c.includes('owner') || c.includes('persona')),
        verifier: lowerCells.findIndex((c) => c.includes('verifier') || c.includes('reviewer') || c.includes('checker')),
        rounds: lowerCells.findIndex((c) => c.includes('round') || c.includes('retr')),
        verdict: lowerCells.findIndex((c) => c.includes('verdict') || c.includes('status') || c.includes('result')),
        files: lowerCells.findIndex((c) => c.includes('file')),
      };
      continue;
    }
    if (tableCols && tableCols.slice >= 0 && tableCols.verdict >= 0 && tableCols.verifier >= 0) {
      const sliceRaw = cells[tableCols.slice] || '';
      const builderRaw = tableCols.builder >= 0 ? (cells[tableCols.builder] || '') : '';
      const verifierRaw = cells[tableCols.verifier] || '';
      const roundsRaw = tableCols.rounds >= 0 ? (cells[tableCols.rounds] || '') : '';
      const verdictRaw = cells[tableCols.verdict] || '';
      const filesRaw = tableCols.files >= 0 ? (cells[tableCols.files] || '') : '';
      const filesCount = /^\d+$/.test(filesRaw) ? Number.parseInt(filesRaw, 10) : 0;
      if (sliceRaw && verifierRaw && verdictRaw) {
        recordSliceFromMd({
          sliceRaw,
          builderRaw,
          verifierRaw,
          verdictRaw,
          roundsRaw,
          filesCount,
          evidenceLine: `Table verdict ${verdictRaw} for ${sliceRaw} (builder=${builderRaw || 'worker'}, verifier=${verifierRaw})`,
          lineNum: i + 1,
        });
      }
    }
  }

  // Pass B2: Heading-delimited slice blocks (`## W4-S1` / `### slice-name` with Builder:, Verifier:, Verdict:)
  let cur = null;
  const flushSection = () => {
    if (!cur) return;
    if (cur.slice && cur.verifier && cur.verdict) {
      recordSliceFromMd({
        sliceRaw: cur.slice,
        builderRaw: cur.builder,
        verifierRaw: cur.verifier,
        verdictRaw: cur.verdict,
        roundsRaw: cur.rounds,
        filesCount: cur.filesCount,
        evidenceLine: cur.evidence || `Verdict ${cur.verdict} on ${cur.slice} by ${cur.verifier}`,
        lineNum: cur.lineNum,
      });
    }
    cur = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('##')) {
      flushSection();
      const heading = trimmed.replace(/^#+\s*/, '').replaceAll('**', '').trim();
      if (heading) {
        const token = heading.split(/[\s—:]+/)[0] || heading;
        cur = { slice: token, builder: '', verifier: '', verdict: '', rounds: '', filesCount: 0, evidence: '', lineNum: i + 1 };
      }
      continue;
    }
    if (!cur || !trimmed) continue;
    let clean = trimmed;
    while (clean.startsWith('-') || clean.startsWith('*')) clean = clean.slice(1).trimStart();
    clean = clean.replaceAll('**', '').replaceAll('`', '').trim();
    const colon = clean.indexOf(':');
    if (colon <= 0 || colon > 24) continue;
    const key = clean.slice(0, colon).trim().toLowerCase();
    const val = clean.slice(colon + 1).trim();
    if (!val) continue;
    if (key === 'slice' || key === 'slice id') cur.slice = val.split(/\s+/)[0];
    else if (key === 'builder' || key === 'worker' || key === 'owner') cur.builder = val;
    else if (key === 'verifier' || key === 'reviewer' || key === 'checker') cur.verifier = val;
    else if (key === 'rounds' || key === 'round' || key === 'retries') cur.rounds = val;
    else if (key === 'verdict' || key === 'status' || key === 'result') {
      cur.verdict = val;
      cur.evidence = clean;
    } else if (key === 'files' || key === 'owns') {
      cur.filesCount = val.split(',').map((s) => s.trim()).filter(Boolean).length;
    }
  }
  flushSection();

  return { workers, verifiers, workerPostCount, sliceVerdicts, usedFallback: sliceVerdicts.size > 0 };
}

function extractForgedBriefMarkersLinear(briefText, fallbackHandle = '') {
  const s = typeof briefText === 'string' ? briefText : '';
  if (!s) return null;
  let agentId = null;
  let domain = null;
  let archetype = null;
  let toolingNeed = null;

  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('<persona_prompt ') && line.includes('domain="')) {
      const readXmlAttr = (attrName) => {
        const prefix = `${attrName}="`;
        const idx = line.indexOf(prefix);
        if (idx === -1) return '';
        const valStart = idx + prefix.length;
        const valEnd = line.indexOf('"', valStart);
        return valEnd > valStart ? line.slice(valStart, valEnd) : '';
      };
      const xmlId = normalizeForgedAgentId(readXmlAttr('id'));
      const xmlDom = normalizeForgedDomainSlug(readXmlAttr('domain'));
      const xmlArch = readXmlAttr('archetype').trim().toLowerCase();
      const xmlTool = (readXmlAttr('tooling') || readXmlAttr('tooling_need')).trim().toLowerCase();
      if (xmlId) agentId = xmlId;
      if (xmlDom) domain = xmlDom;
      if (VALID_FORGED_ARCHETYPE_SET.has(xmlArch)) archetype = xmlArch;
      if (VALID_FORGED_TOOLING_NEED_SET.has(xmlTool)) toolingNeed = xmlTool;
      continue;
    }

    if (line.startsWith('DOMAIN CONTRACT ')) {
      const lb = line.indexOf('[');
      const rb = lb > 0 ? line.indexOf(']', lb + 1) : -1;
      if (rb > lb + 1) {
        const candId = normalizeForgedAgentId(line.slice(lb + 1, rb));
        if (candId) agentId = candId;
      }
      for (const seg of line.split('|')) {
        const clean = seg.trim();
        const domCand = normalizeForgedDomainSlug(clean.replace(/^domain=/i, ''));
        if (domCand) domain = domCand;
        for (const tok of clean.split(/\s+/)) {
          const lowTok = tok.toLowerCase();
          if (VALID_FORGED_ARCHETYPE_SET.has(lowTok)) archetype = lowTok;
          if (lowTok.startsWith('tooling=')) {
            const tv = lowTok.slice('tooling='.length);
            if (VALID_FORGED_TOOLING_NEED_SET.has(tv)) toolingNeed = tv;
          }
        }
      }
      continue;
    }

    if (line.startsWith('CHECKLIST: ')) {
      const openP = line.indexOf('(');
      const closeP = openP >= 0 ? line.indexOf(')', openP + 1) : -1;
      if (openP >= 0 && closeP > openP + 3) {
        const parts = line.slice(openP + 1, closeP).split(',').map((x) => x.trim());
        for (const p of parts) {
          const low = p.toLowerCase();
          const domCand = normalizeForgedDomainSlug(low.replace(/^domain=/, ''));
          if (domCand) {
            domain = domCand;
            continue;
          }
          if (VALID_FORGED_ARCHETYPE_SET.has(low.replace(/^archetype=/, ''))) {
            archetype = low.replace(/^archetype=/, '');
            continue;
          }
          if (low.startsWith('tooling=') || low.startsWith('tooling_need=')) {
            const tv = low.slice(low.indexOf('=') + 1);
            if (VALID_FORGED_TOOLING_NEED_SET.has(tv)) toolingNeed = tv;
            continue;
          }
          if (!agentId) {
            const idCand = normalizeForgedAgentId(low);
            if (idCand) agentId = idCand;
          }
        }
      }
      continue;
    }

    if (line.startsWith('[') && line.includes(' domain=') && line.includes(' archetype=')) {
      const slashIdx = line.indexOf('/');
      const spaceIdx = slashIdx > 1 ? line.indexOf(' ', slashIdx + 1) : -1;
      if (slashIdx > 1 && spaceIdx > slashIdx + 1) {
        const idCand = normalizeForgedAgentId(line.slice(slashIdx + 1, spaceIdx));
        if (idCand) agentId = idCand;
      }
      for (const tok of line.replace(/^\[|\]$/g, '').split(/\s+/)) {
        const eq = tok.indexOf('=');
        if (eq <= 0) continue;
        const k = tok.slice(0, eq).toLowerCase();
        const v = tok.slice(eq + 1).toLowerCase();
        if (k === 'domain') {
          const d = normalizeForgedDomainSlug(v);
          if (d) domain = d;
        } else if (k === 'archetype' && VALID_FORGED_ARCHETYPE_SET.has(v)) {
          archetype = v;
        } else if ((k === 'tooling' || k === 'tooling_need') && VALID_FORGED_TOOLING_NEED_SET.has(v)) {
          toolingNeed = v;
        }
      }
      continue;
    }

    if (line.startsWith('# ') && line.includes('(') && line.includes('·')) {
      const openP = line.indexOf('(');
      const closeP = line.lastIndexOf(')');
      if (openP > 1 && closeP > openP + 4) {
        const innerParts = line.slice(openP + 1, closeP).split('·').map((x) => x.trim());
        if (innerParts.length >= 2) {
          const domCand = normalizeForgedDomainSlug(innerParts[0]);
          const archCand = innerParts[1].split(/[\s,]+/)[0].toLowerCase();
          if (domCand) domain = domCand;
          if (VALID_FORGED_ARCHETYPE_SET.has(archCand)) archetype = archCand;
        }
      }
      const toolIdx = line.indexOf('tooling_need=');
      if (toolIdx >= 0) {
        const rest = line.slice(toolIdx + 'tooling_need='.length).split(/[\s,)]+/)[0].toLowerCase();
        if (VALID_FORGED_TOOLING_NEED_SET.has(rest)) toolingNeed = rest;
      }
    }
  }

  if (!domain) return null;
  const resolvedId = agentId || normalizeForgedAgentId(fallbackHandle);
  if (!resolvedId) return null;
  return {
    agentId: resolvedId,
    domain,
    archetype: archetype || 'investigator',
    toolingNeed: toolingNeed || 'none',
    toolGaps: [],
  };
}

function indexForgedBoardAgents({
  plan = null,
  parsedBoard = null,
  cwd = process.cwd(),
  flashmobSlug = '',
  configDir = null,
  env = process.env,
} = {}) {
  const byHandle = new Map();
  const byAgentId = new Map();

  let discoveredAgents = [];
  try {
    const { discoverCustomAgents } = getDomainForge();
    const disc = discoverCustomAgents({
      cwd,
      slug: slugOk(flashmobSlug) ? flashmobSlug : undefined,
      configDir,
      env,
      scope: 'all',
    });
    discoveredAgents = Array.isArray(disc && disc.agents) ? disc.agents : [];
  } catch (err) {
    if (isFatalSymlinkOrTraversalError(err)) throw err;
    discoveredAgents = [];
  }

  for (const a of discoveredAgents) {
    if (!a || !a.id || !a.domain) continue;
    const meta = {
      agentId: a.id,
      handle: a.handle || a.id,
      domain: a.domain,
      archetype: VALID_FORGED_ARCHETYPE_SET.has(a.archetype) ? a.archetype : 'investigator',
      toolingNeed: VALID_FORGED_TOOLING_NEED_SET.has(a.toolingNeed) ? a.toolingNeed : 'none',
      toolGaps: Array.isArray(a.toolGaps)
        ? a.toolGaps.map((g) => normalizeCoarseToolGapTag(g)).filter(Boolean).slice(0, 8)
        : [],
    };
    byAgentId.set(a.id.toLowerCase(), meta);
  }

  const registerHandleMeta = (rawHandle, rawMeta) => {
    if (typeof rawHandle !== 'string' || !rawHandle.trim() || !rawMeta) return;
    const key = rawHandle.trim().toLowerCase();
    const diskMatch = rawMeta.agentId ? byAgentId.get(String(rawMeta.agentId).toLowerCase()) : null;
    const mergedGaps = [];
    const seenG = new Set();
    for (const g of [...(rawMeta.toolGaps || []), ...((diskMatch && diskMatch.toolGaps) || [])]) {
      const clean = normalizeCoarseToolGapTag(g);
      if (clean && !seenG.has(clean) && mergedGaps.length < 8) {
        seenG.add(clean);
        mergedGaps.push(clean);
      }
    }
    const domain = normalizeForgedDomainSlug(rawMeta.domain || (diskMatch && diskMatch.domain));
    const agentId = normalizeForgedAgentId(rawMeta.agentId || (diskMatch && diskMatch.agentId) || key);
    if (!domain || !agentId) return;
    const archetypeRaw = String(rawMeta.archetype || (diskMatch && diskMatch.archetype) || 'investigator').toLowerCase();
    const toolingRaw = String(rawMeta.toolingNeed || (diskMatch && diskMatch.toolingNeed) || 'none').toLowerCase();
    byHandle.set(key, {
      agentId,
      handle: (diskMatch && diskMatch.handle) || rawMeta.handle || rawHandle.trim(),
      domain,
      archetype: VALID_FORGED_ARCHETYPE_SET.has(archetypeRaw) ? archetypeRaw : 'investigator',
      toolingNeed: VALID_FORGED_TOOLING_NEED_SET.has(toolingRaw) ? toolingRaw : 'none',
      toolGaps: mergedGaps,
    });
  };

  // 1. Raw plan members (single-wave or multi-wave)
  const rawPlanMembers = [];
  if (plan && typeof plan === 'object' && !Array.isArray(plan)) {
    if (Array.isArray(plan.members)) rawPlanMembers.push(...plan.members);
    if (Array.isArray(plan.waves)) {
      for (const w of plan.waves) {
        if (w && w.plan && Array.isArray(w.plan.members)) {
          rawPlanMembers.push(...w.plan.members);
        }
      }
    }
    if (Array.isArray(plan.slices)) {
      for (const s of plan.slices) {
        if (s && s.persona && typeof s.persona === 'object' && s.persona.domain) {
          registerHandleMeta(s.id || s.persona.id, {
            agentId: s.persona.id || s.id,
            handle: s.persona.name || s.persona.handle || s.id,
            domain: s.persona.domain,
            archetype: s.persona.archetype,
            toolingNeed: s.persona.toolingNeed || s.persona.tooling_need,
            toolGaps: s.persona.toolGaps || s.persona.tool_gaps || [],
          });
        }
      }
    }
  }
  for (const m of rawPlanMembers) {
    if (!m || typeof m !== 'object' || !m.handle) continue;
    const diskByPid = m.personaId ? byAgentId.get(String(m.personaId).toLowerCase()) : null;
    const diskByHandle = byAgentId.get(String(m.handle).toLowerCase());
    if (m.forged || m.domain || diskByPid || diskByHandle) {
      registerHandleMeta(m.handle, {
        agentId: m.personaId || (diskByPid && diskByPid.agentId) || (diskByHandle && diskByHandle.agentId) || m.handle,
        handle: m.displayName || m.handle,
        domain: m.domain || (diskByPid && diskByPid.domain) || (diskByHandle && diskByHandle.domain),
        archetype: m.archetype || (diskByPid && diskByPid.archetype) || (diskByHandle && diskByHandle.archetype),
        toolingNeed: m.toolingNeed || (diskByPid && diskByPid.toolingNeed) || (diskByHandle && diskByHandle.toolingNeed),
        toolGaps: m.toolGaps || [],
      });
    }
    if (typeof m.brief === 'string' && !byHandle.has(String(m.handle).toLowerCase())) {
      const fromBrief = extractForgedBriefMarkersLinear(m.brief, m.personaId || m.handle);
      if (fromBrief) registerHandleMeta(m.handle, fromBrief);
    }
  }

  // 2. Coordinator brief posts and board sender/recipient handles matching discovered custom agents
  const posts = parsedBoard && Array.isArray(parsedBoard.posts) ? parsedBoard.posts : [];
  for (const p of posts) {
    if (!p) continue;
    if (p.from === 'coordinator' && p.to && p.to !== 'all' && !byHandle.has(String(p.to).toLowerCase())) {
      const fromPostBrief = extractForgedBriefMarkersLinear(p.body, p.to);
      if (fromPostBrief) {
        registerHandleMeta(p.to, fromPostBrief);
      } else if (byAgentId.has(String(p.to).toLowerCase())) {
        registerHandleMeta(p.to, byAgentId.get(String(p.to).toLowerCase()));
      }
    }
    for (const h of [p.from, p.to]) {
      if (!h || h === 'coordinator' || h === 'all' || h === 'monitor') continue;
      const lowerH = String(h).toLowerCase();
      if (!byHandle.has(lowerH) && byAgentId.has(lowerH)) {
        registerHandleMeta(lowerH, byAgentId.get(lowerH));
      }
    }
  }

  return byHandle;
}

function resolveMemberPersonaId(member) {
  if (!member || typeof member !== 'object') return '';
  for (const cand of [member.basisPersona, member.personaId, member.persona, member.skill]) {
    const clean = String(cand || '').trim().toLowerCase();
    if (clean && KNOWN_PERSONA_ID_SET.has(clean)) return clean;
  }
  if (typeof member.displayName === 'string' && member.displayName.trim()) {
    const hit = DISPLAY_NAME_TO_PERSONA.get(member.displayName.trim().toLowerCase());
    if (hit) return hit;
  }
  if (typeof member.handle === 'string' && member.handle.trim()) {
    const lowerHandle = member.handle.trim().toLowerCase();
    if (KNOWN_PERSONA_ID_SET.has(lowerHandle)) return lowerHandle;
    const prefix = lowerHandle.split('-')[0];
    if (KNOWN_PERSONA_ID_SET.has(prefix)) return prefix;
  }
  return '';
}

function bodyMentionsHandle(body, handle) {
  if (typeof body !== 'string' || !body || typeof handle !== 'string' || !handle) return false;
  const hay = body.toLowerCase();
  const needle = handle.toLowerCase();
  let pos = hay.indexOf(needle);
  while (pos !== -1) {
    const before = pos === 0 ? ' ' : hay[pos - 1];
    const after = pos + needle.length >= hay.length ? ' ' : hay[pos + needle.length];
    const isWord = (c) => (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-' || c === '_';
    if (!isWord(before) && !isWord(after)) return true;
    pos = hay.indexOf(needle, pos + needle.length);
  }
  return false;
}

/**
 * Extract per-slice/board model_runs payloads and deduplicated verifier wave_events
 * from a FlashMob board (`board.md`) and/or `plan.json` with zero LLM tokens.
 */
function countSparkHypothesesInText(rawText) {
  if (typeof rawText !== 'string' || !/spark_hypothesis/i.test(rawText)) {
    return 0;
  }
  const candidateLines = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    let trimmed = rawLine.trim();
    if (!trimmed) continue;
    if ((trimmed.startsWith('- ') || trimmed.startsWith('* ')) && trimmed.length > 2) {
      trimmed = trimmed.slice(2).trim();
    }
    if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length > 2) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    if (!trimmed.toUpperCase().startsWith('SPARK_HYPOTHESIS')) continue;
    const lowerTrimmed = trimmed.toLowerCase();
    // Exclude coordinator brief format templates (`id=SPK-##` / `<module/contract>` / `target=...`)
    if (
      lowerTrimmed.includes('id=spk-##') ||
      lowerTrimmed.includes('<module/contract>') ||
      lowerTrimmed.includes('target=...')
    ) {
      continue;
    }
    candidateLines.push(trimmed);
  }
  if (candidateLines.length === 0) return 0;
  return parseSparkLinesFromText(candidateLines.join('\n')).hypotheses.length;
}

function resolveTelemetrySparkMetadata({
  opts = {},
  normalizedPlan = null,
  plan = null,
  parsedBoard = null,
  boardText = '',
  workerHandle = null,
  verifierByHandle = null,
  extraHypothesesCount = 0,
  env = process.env,
}) {
  const candidates = [
    opts && opts.microSpark,
    normalizedPlan && normalizedPlan.microSpark,
    plan && plan.microSpark,
    plan && plan.stage2 && plan.stage2.microSpark,
    plan && plan.stage2Preview && plan.stage2Preview.microSpark,
  ].filter((c) => c && typeof c === 'object' && !Array.isArray(c));
  const explicitObj = candidates[0] || null;

  const rawMode =
    opts.microSparkMode !== undefined
      ? opts.microSparkMode
      : opts.micro_spark_mode !== undefined
        ? opts.micro_spark_mode
        : explicitObj
          ? explicitObj.mode
          : undefined;
  let microSparkMode =
    typeof rawMode === 'string' && ['off', 'auto', 'on'].includes(rawMode.trim().toLowerCase())
      ? rawMode.trim().toLowerCase()
      : null;

  const rawActive =
    opts.microSparkActive !== undefined
      ? opts.microSparkActive
      : opts.micro_spark_active !== undefined
        ? opts.micro_spark_active
        : explicitObj
          ? explicitObj.active
          : undefined;
  let microSparkActive = null;
  if (typeof rawActive === 'boolean') {
    microSparkActive = rawActive;
  } else if (rawActive === 0 || rawActive === 1) {
    microSparkActive = rawActive === 1;
  } else if (typeof rawActive === 'string') {
    const s = rawActive.trim().toLowerCase();
    if (s === 'true' || s === '1') microSparkActive = true;
    else if (s === 'false' || s === '0') microSparkActive = false;
  }

  const rawStage =
    opts.microSparkTriggerStage !== undefined
      ? opts.microSparkTriggerStage
      : opts.micro_spark_trigger_stage !== undefined
        ? opts.micro_spark_trigger_stage
        : explicitObj
          ? explicitObj.triggerStage
          : undefined;
  const microSparkTriggerStage =
    typeof rawStage === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawStage.trim().toLowerCase())
      ? rawStage.trim().toLowerCase()
      : null;

  let parsedHypCount = 0;
  let hasInjectedDirective = false;
  const lowerWorker = workerHandle ? String(workerHandle).trim().toLowerCase() : null;

  if (parsedBoard && Array.isArray(parsedBoard.posts) && parsedBoard.posts.length > 0) {
    for (const post of parsedBoard.posts) {
      if (!post || typeof post.body !== 'string') continue;
      const fromLower = String(post.from || '').trim().toLowerCase();
      const toLower = String(post.to || '').trim().toLowerCase();
      if (post.number <= 1 || fromLower === 'coordinator') {
        if (
          post.body.includes('Micro-Spark (') &&
          (!lowerWorker || toLower === lowerWorker || toLower === 'all')
        ) {
          hasInjectedDirective = true;
        }
        continue;
      }
      if (lowerWorker) {
        let attributed =
          fromLower === lowerWorker ||
          toLower === lowerWorker ||
          toLower === 'all';
        if (!attributed && toLower === 'coordinator') {
          const vMember = verifierByHandle && verifierByHandle.get(post.from || fromLower);
          const vChecksWorker = Boolean(
            vMember &&
            Array.isArray(vMember.checks) &&
            vMember.checks.some((c) => String(c || '').trim().toLowerCase() === lowerWorker)
          );
          attributed =
            vChecksWorker ||
            bodyMentionsHandle(post.body, lowerWorker) ||
            fromLower.endsWith('-spark');
        }
        if (!attributed) continue;
      }
      parsedHypCount += countSparkHypothesesInText(post.body);
    }
  } else if (typeof boardText === 'string' && boardText) {
    parsedHypCount = countSparkHypothesesInText(boardText);
  }
  if (Number.isInteger(extraHypothesesCount) && extraHypothesesCount > parsedHypCount) {
    parsedHypCount = extraHypothesesCount;
  }

  if (!hasInjectedDirective && normalizedPlan && Array.isArray(normalizedPlan.members)) {
    for (const m of normalizedPlan.members) {
      if (!m || typeof m.brief !== 'string') continue;
      if (lowerWorker && String(m.handle || '').trim().toLowerCase() !== lowerWorker) continue;
      if (m.brief.includes('Micro-Spark (')) {
        hasInjectedDirective = true;
        break;
      }
    }
  }

  const rawEnvSpark =
    env && typeof env.CREW_MICROSPARK === 'string' ? env.CREW_MICROSPARK.trim().toLowerCase() : '';
  if (microSparkMode === null && rawEnvSpark) {
    if (rawEnvSpark === '0' || rawEnvSpark === 'off' || rawEnvSpark === 'false') {
      microSparkMode = 'off';
    } else if (rawEnvSpark === '1' || rawEnvSpark === 'on' || rawEnvSpark === 'true') {
      microSparkMode = 'on';
    } else if (rawEnvSpark === 'auto') {
      microSparkMode = 'auto';
    }
  }

  let inferredSparkMode = false;
  if (microSparkActive === null) {
    if (hasInjectedDirective || parsedHypCount > 0) {
      microSparkActive = true;
      if (microSparkMode === null) {
        microSparkMode = 'auto';
        inferredSparkMode = true;
      }
    } else if (microSparkMode === 'off') {
      microSparkActive = false;
    }
  }

  const explicitHypCount =
    opts.sparkHypothesesCount !== undefined ? opts.sparkHypothesesCount : opts.spark_hypotheses_count;
  let sparkHypothesesCount = null;
  if (Number.isSafeInteger(explicitHypCount) && explicitHypCount >= 0) {
    sparkHypothesesCount = explicitHypCount;
  } else if (parsedHypCount > 0 || microSparkActive !== null || microSparkMode !== null) {
    sparkHypothesesCount = parsedHypCount;
  }

  return {
    microSparkMode,
    microSparkActive,
    microSparkTriggerStage,
    sparkHypothesesCount,
    ...(inferredSparkMode ? { _inferredSparkMode: true } : {}),
  };
}

function extractBoardLiveTelemetry(options = {}) {
  const {
    boardText = null,
    plan = null,
    flashmobSlug: explicitSlug = '',
    auditReport: precomputedAudit = null,
    session = null,
    harness: explicitHarness = '',
    modelId: explicitModelId = '',
    cwd = process.cwd(),
    settleMode = 'hook',
    env = process.env,
  } = options;

  let parsedBoard = null;
  if (typeof boardText === 'string' && boardText.trim()) {
    try {
      parsedBoard = parseBoard(boardText);
    } catch {
      parsedBoard = null;
    }
  }

  let planBundle = null;
  if (plan && typeof plan === 'object' && !Array.isArray(plan)) {
    try {
      planBundle = normalizeAuditPlanInput(plan);
    } catch {
      planBundle = null;
    }
  }

  const rawSlug =
    (parsedBoard && parsedBoard.flashmob) ||
    explicitSlug ||
    (plan && typeof plan.name === 'string' ? plan.name : '') ||
    '';
  const normalizedRawSlug = sanitizeText(rawSlug || 'flashmob', 48)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  let slugStart = 0;
  let slugEnd = normalizedRawSlug.length;
  while (slugStart < slugEnd && normalizedRawSlug.charCodeAt(slugStart) === 45) slugStart += 1;
  while (slugEnd > slugStart && normalizedRawSlug.charCodeAt(slugEnd - 1) === 45) slugEnd -= 1;
  const flashmobSlug = slugOk(String(rawSlug).trim().toLowerCase())
    ? String(rawSlug).trim().toLowerCase()
    : normalizedRawSlug.slice(slugStart, slugEnd) || 'flashmob';

  const normalizedPlan = planBundle ? selectNormalizedPlanForBoard(planBundle, flashmobSlug) : null;
  let members = [];
  if (normalizedPlan && Array.isArray(normalizedPlan.members)) {
    members = normalizedPlan.members;
  } else if (parsedBoard) {
    const extracted = parseRosterFromBoard(parsedBoard);
    if (extracted && Array.isArray(extracted.members)) {
      members = extracted.members;
    }
  }

  let audit = precomputedAudit;
  if (!audit && typeof boardText === 'string' && boardText.trim()) {
    try {
      audit = auditBoard({ boardText, plan: plan || undefined });
    } catch {
      audit = null;
    }
  }

  let workers = members.filter((m) => m.kind === 'worker');
  let verifiers = members.filter((m) => m.kind === 'verifier');
  const workerByHandle = new Map(workers.map((w) => [w.handle, w]));
  const verifierByHandle = new Map(verifiers.map((v) => [v.handle, v]));

  const workerPostCount = new Map();
  let sliceVerdicts = new Map();
  const posts = parsedBoard && Array.isArray(parsedBoard.posts) ? parsedBoard.posts : [];

  for (const post of posts) {
    if (workerByHandle.has(post.from)) {
      workerPostCount.set(post.from, (workerPostCount.get(post.from) || 0) + 1);
      continue;
    }
    if (verifierByHandle.has(post.from)) {
      const verdict = classifyVerdictPostBody(post.body);
      if (!verdict) continue;
      const vMember = verifierByHandle.get(post.from);
      let targets = [];
      if (workerByHandle.has(post.to)) {
        targets = [post.to];
      } else if (post.to === 'coordinator' || post.to === 'all') {
        const candidates = Array.isArray(vMember.checks) && vMember.checks.length > 0
          ? vMember.checks.filter((h) => workerByHandle.has(h))
          : [...workerByHandle.keys()];
        const mentioned = candidates.filter((h) => bodyMentionsHandle(post.body, h));
        if (mentioned.length > 0) {
          targets = mentioned;
        } else {
          const postedAlready = candidates.filter((h) => (workerPostCount.get(h) || 0) > 0);
          targets = postedAlready.length > 0 ? postedAlready : (candidates.length === 1 ? candidates : []);
        }
      }

      for (const sliceHandle of targets) {
        if (!sliceVerdicts.has(sliceHandle)) sliceVerdicts.set(sliceHandle, []);
        const list = sliceVerdicts.get(sliceHandle);
        const priorRejects = list.filter((x) => x.verdict === 'reject').length;
        list.push({
          waveNumber: list.length + 1,
          verdict,
          checkerHandle: post.from,
          postNumber: post.number,
          retryCount: priorRejects,
        });
      }
    }
  }

  // Fallback extraction when plan.json/Roster is absent, non-standard verifier handles were used,
  // or the coordinator used a Markdown wave board (e.g. W4-W12) instead of XML markers.
  let usedFallbackExtraction = false;
  if (sliceVerdicts.size === 0 && typeof boardText === 'string' && boardText.trim()) {
    const fb = extractFallbackMembersAndVerdicts(boardText, parsedBoard, flashmobSlug);
    if (fb.usedFallback && fb.workers.length > 0 && fb.sliceVerdicts.size > 0) {
      workers = fb.workers;
      verifiers = fb.verifiers;
      sliceVerdicts = fb.sliceVerdicts;
      usedFallbackExtraction = true;
    }
  }

  const workspaceHash = computeWorkspaceHash(cwd);
  let detectedHost = '';
  if (!explicitHarness && !(session && session.harness) && !(plan && plan.host)) {
    try {
      const detected = detectRuntimeHarness(env);
      if (detected && typeof detected.host === 'string' && detected.host.trim()) {
        detectedHost = detected.host.trim();
      }
    } catch {
      // Non-fatal fallback
    }
  }
  const harness = sanitizeText(
    explicitHarness || (session && session.harness) || (plan && plan.host) || detectedHost || 'unknown',
    32
  ).toLowerCase() || 'unknown';
  const rawModel = explicitModelId || (session && session.model) || '';
  const modelIdentity = parseModelIdentity(rawModel, harness, { env });

  const hasSession = Boolean(session && typeof session === 'object');
  const sessIn = hasSession ? safeNonNeg(session.inputTokens) : 0;
  const sessOut = hasSession ? safeNonNeg(session.outputTokens) : 0;
  const sessCached = hasSession ? safeNonNeg(session.cacheReadTokens) + safeNonNeg(session.cacheWriteTokens) : 0;
  const sessTokensKnown = hasSession && (sessIn + sessOut + sessCached) > 0;
  const sessCost = hasSession ? safeNonNeg(session.costUsd) : 0;
  const sessPricingKnown = hasSession && (sessCost > 0 || (modelIdentity.provider === 'local' && sessTokensKnown));
  const sessWallMs = hasSession ? Math.trunc(safeNonNeg(session.wallClockMs || session.agentComputeMs)) : 0;
  const recordedAt = (hasSession && typeof session.endedAtUtc === 'string' && session.endedAtUtc)
    ? session.endedAtUtc
    : new Date().toISOString();

  const gates = (audit && audit.gates) || { disjointOwnership: false, verified1to4: false, idempotentBoard: false };
  const allThreeGatesPassed = Boolean(
    audit &&
    audit.readyToLand &&
    gates.disjointOwnership &&
    gates.verified1to4 &&
    gates.idempotentBoard
  );
  const gatesPassedCount =
    (gates.disjointOwnership ? 1 : 0) +
    (gates.verified1to4 ? 1 : 0) +
    (gates.idempotentBoard ? 1 : 0);
  const hasBoardHardFailure = Boolean(
    !usedFallbackExtraction &&
    audit &&
    (
      Boolean(audit.boardError) ||
      (Array.isArray(audit.unknownSenders) && audit.unknownSenders.length > 0) ||
      (Array.isArray(audit.reviewRoundsExceeded) && audit.reviewRoundsExceeded.length > 0)
    )
  );

  // Build deduplicable verifier wave_events
  const waveEvents = [];
  const sliceCountForSplit = Math.max(1, workers.length);
  const shareIn = Math.round(sessIn / sliceCountForSplit);
  const shareOut = Math.round(sessOut / sliceCountForSplit);
  const shareCached = Math.round(sessCached / sliceCountForSplit);
  const shareCost = sessPricingKnown ? round4(sessCost / sliceCountForSplit) : 0;
  const shareWallMs = Math.round(sessWallMs / sliceCountForSplit);

  if (slugOk(flashmobSlug)) {
    for (const worker of workers) {
      if (!slugOk(worker.handle)) continue;
      const verdicts = sliceVerdicts.get(worker.handle) || [];
      if (verdicts.length === 0) continue;
      const personaId = resolveMemberPersonaId(worker) || 'worker';
      const lane = slugOk(String(worker.role || '').toLowerCase()) ? String(worker.role).toLowerCase() : 'implement';
      const filesOwnedCount = Array.isArray(worker.owns) ? worker.owns.length : 0;
      const evCount = verdicts.length;
      for (const v of verdicts) {
        waveEvents.push({
          recorded_at: recordedAt,
          flashmob_slug: flashmobSlug,
          wave_number: v.waveNumber,
          slice_id: worker.handle,
          persona_id: slugOk(personaId) ? personaId : 'worker',
          lane,
          checker_handle: slugOk(v.checkerHandle) ? v.checkerHandle : null,
          worker_model_family: modelIdentity.modelFamily || 'unknown',
          checker_model_family: null,
          latency_ms: Math.round(shareWallMs / evCount),
          retry_count: v.retryCount,
          checker_verdict: v.verdict,
          input_tokens: Math.round(shareIn / evCount),
          output_tokens: Math.round(shareOut / evCount),
          cached_tokens: Math.round(shareCached / evCount),
          estimated_cost_usd: round4(shareCost / evCount),
          files_owned_count: filesOwnedCount,
        });
      }
    }
  }

  // Build deterministic model_runs records (per-slice when >1 worker, board-level when <=1 worker)
  const forgedByHandle = indexForgedBoardAgents({
    plan,
    parsedBoard,
    cwd,
    flashmobSlug,
    configDir: options.configDir,
    env,
  });

  const modelRuns = [];
  const totalApprovals = [...sliceVerdicts.values()].reduce(
    (acc, list) => acc + list.filter((v) => v.verdict === 'pass').length,
    0
  );
  const totalRejections = [...sliceVerdicts.values()].reduce(
    (acc, list) => acc + list.filter((v) => v.verdict === 'reject').length,
    0
  );
  const hasAnyUnresolvedRejection = [...sliceVerdicts.values()].some(
    (list) => list.length > 0 && list[list.length - 1].verdict === 'reject'
  );

  const determineOutcome = ({ sliceHandle = null, approvals = 0, latestVerdict = null, rejections = 0 }) => {
    const exceededRounds = Boolean(
      audit &&
      Array.isArray(audit.reviewRoundsExceeded) &&
      (sliceHandle
        ? audit.reviewRoundsExceeded.some((r) => r.slice === sliceHandle)
        : audit.reviewRoundsExceeded.length > 0)
    );
    const hasExplicitApproval = verifiers.length > 0
      ? approvals > 0 && latestVerdict === 'pass'
      : (approvals > 0 || settleMode === 'audit');

    if ((allThreeGatesPassed && (hasExplicitApproval || settleMode === 'audit')) || (usedFallbackExtraction && hasExplicitApproval)) {
      return {
        outcome: 'passed',
        success: true,
        firstPass: rejections === 0,
        failureReason: '',
        checksPassed: 3,
        checksTotal: 3,
      };
    }
    if (latestVerdict === 'reject' || exceededRounds || hasBoardHardFailure) {
      return {
        outcome: 'failed',
        success: false,
        firstPass: false,
        failureReason: exceededRounds
          ? 'review_rounds_exceeded'
          : (latestVerdict === 'reject' ? 'rejected' : 'board_gate_failed'),
        checksPassed: gatesPassedCount,
        checksTotal: 3,
      };
    }
    if (settleMode === 'audit') {
      const unverified = Boolean(
        audit &&
        Array.isArray(audit.unverifiedSlices) &&
        (sliceHandle ? audit.unverifiedSlices.includes(sliceHandle) : audit.unverifiedSlices.length > 0)
      );
      return {
        outcome: 'failed',
        success: false,
        firstPass: false,
        failureReason: unverified ? 'unapproved' : 'board_gate_failed',
        checksPassed: gatesPassedCount,
        checksTotal: 3,
      };
    }
    return {
      outcome: 'in_progress',
      success: false,
      firstPass: false,
      failureReason: '',
      checksPassed: gatesPassedCount,
      checksTotal: 3,
    };
  };

  const baseTopology = workers.length > 1 ? 'flashmob-lean' : 'solo-guided';

  // Inspect board posts for solo-reviewer notes & explicit execution provenance
  // so telemetry NEVER infers independent worker executions from handles alone.
  const boardPostsByFrom = new Map();
  for (const p of (parsedBoard && Array.isArray(parsedBoard.posts) ? parsedBoard.posts : [])) {
    if (!p || p.number <= 1 || !p.from || p.from === 'coordinator') continue;
    const h = String(p.from).trim().toLowerCase();
    if (!boardPostsByFrom.has(h)) boardPostsByFrom.set(h, []);
    boardPostsByFrom.get(h).push(p);
  }
  const hasAnySoloNoteOnBoard = [...boardPostsByFrom.values()].some((list) =>
    list.some((p) => isSoloNoteBody(String(p.body || '')))
  );
  const hasAnyExplicitExecutionLine = [...boardPostsByFrom.values()].some((list) =>
    list.some((p) => parseExecutionLinesFromBody(String(p.body || '')).length > 0)
  );
  let soloNotesSkipped = 0;
  let unlaunchedWorkersSkipped = 0;

  if (workers.length > 1) {
    for (const worker of workers) {
      const workerKey = String(worker.handle || '').trim().toLowerCase();
      const workerPosts = boardPostsByFrom.get(workerKey) || [];
      const execLines = workerPosts.flatMap((p) =>
        parseExecutionLinesFromBody(String(p.body || ''), {
          flashmob: flashmobSlug,
          from: workerKey,
          postNumber: p.number,
        })
      );
      const isSoloOnly =
        workerPosts.length > 0 &&
        workerPosts.every((p) => isSoloNoteBody(String(p.body || ''))) &&
        !execLines.some((r) => r.hostRunId && r.independent);
      const isFailedLaunchOnly =
        execLines.length > 0 &&
        execLines.every((r) => r.status === 'failed_launch' || r.status === 'blocked_launch');
      const hasIndependentLaunch = execLines.some(
        (r) => r.hostRunId && r.independent && (r.status === 'launched' || r.status === 'completed' || r.status === 'turn_cap_hit')
      );

      if (isSoloOnly) {
        soloNotesSkipped += 1;
        continue;
      }
      if (isFailedLaunchOnly) {
        unlaunchedWorkersSkipped += 1;
        continue;
      }
      if ((hasAnySoloNoteOnBoard || hasAnyExplicitExecutionLine) && !hasIndependentLaunch) {
        unlaunchedWorkersSkipped += 1;
        continue;
      }

      const verdicts = sliceVerdicts.get(worker.handle) || [];
      const rejections = verdicts.filter((v) => v.verdict === 'reject').length;
      const approvals = verdicts.filter((v) => v.verdict === 'pass').length;
      const latestVerdict = verdicts.length > 0 ? verdicts[verdicts.length - 1].verdict : null;
      const status = determineOutcome({
        sliceHandle: worker.handle,
        approvals,
        latestVerdict,
        rejections,
      });
      const forgedWorkerMeta = forgedByHandle.get(workerKey) || null;
      const personaId = resolveMemberPersonaId(worker) || (forgedWorkerMeta ? forgedWorkerMeta.agentId : '');
      const lane = sanitizeText(worker.role || '', 32).toLowerCase();
      const workDomain = inferWorkDomain({
        rawWorkDomain: forgedWorkerMeta ? forgedWorkerMeta.domain : '',
        personaId,
        lane,
        taskLabel: flashmobSlug,
      });
      const primaryExec = execLines.find((r) => r.hostRunId && r.independent) || null;
      const effectiveModelId =
        (primaryExec && (primaryExec.actualModel || primaryExec.requestedModel)) || modelIdentity.modelId;
      const runId = buildLiveFlashmobRunId(workspaceHash, flashmobSlug, worker.handle);
      const extraMeta = primaryExec
        ? ` hostRunId=${primaryExec.hostRunId}${primaryExec.requestedModel ? ` requestedModel=${primaryExec.requestedModel}` : ''}${primaryExec.actualModel ? ` actualModel=${primaryExec.actualModel}` : ''}${primaryExec.actualEffort || primaryExec.requestedEffort ? ` effort=${primaryExec.actualEffort || primaryExec.requestedEffort}` : ''}${primaryExec.fallbackReason ? ` fallback=${primaryExec.fallbackReason}` : ''}`
        : '';
      const notes = `source=live_flashmob flashmob=${flashmobSlug} slice=${worker.handle} workspace=${workspaceHash}${extraMeta}`;

      const sparkTelemetry = resolveTelemetrySparkMetadata({
        opts: options,
        normalizedPlan,
        plan,
        parsedBoard,
        boardText,
        workerHandle: worker.handle,
        verifierByHandle,
        env,
      });

      modelRuns.push({
        runId,
        recordedAt,
        modelId: effectiveModelId,
        harness,
        topology: baseTopology,
        promptWeight: 'lean',
        sliceCount: workers.length,
        taskLabel: flashmobSlug,
        personaId,
        lane,
        workDomain,
        runSource: 'live_flashmob',
        workspaceHash,
        outcome: status.outcome,
        success: status.success,
        firstPass: status.firstPass,
        failureReason: status.failureReason,
        checksPassed: status.checksPassed,
        checksTotal: status.checksTotal,
        vvu: 0,
        retries: rejections,
        rejections,
        wallClockMs: shareWallMs,
        inputTokens: shareIn,
        outputTokens: shareOut,
        cachedTokens: shareCached,
        tokensKnown: sessTokensKnown,
        costUsd: sessPricingKnown ? shareCost : null,
        pricingKnown: sessPricingKnown,
        ...sparkTelemetry,
        ...(forgedWorkerMeta
          ? {
              forgedDomain: forgedWorkerMeta.domain,
              forgedArchetype: forgedWorkerMeta.archetype,
              forgedToolingNeed: forgedWorkerMeta.toolingNeed,
              forgedAgentId: forgedWorkerMeta.agentId,
              forgedToolGaps: forgedWorkerMeta.toolGaps,
            }
          : {}),
        notes,
      });
    }
  } else {
    const singleWorker = workers[0] || null;
    const singleKey = singleWorker ? String(singleWorker.handle || '').trim().toLowerCase() : '';
    const singlePosts = singleKey ? (boardPostsByFrom.get(singleKey) || []) : [];
    const singleSoloOnly =
      singlePosts.length > 0 &&
      singlePosts.every((p) => isSoloNoteBody(String(p.body || ''))) &&
      !singlePosts.some((p) => parseExecutionLinesFromBody(String(p.body || '')).some((r) => r.hostRunId && r.independent));
    if (singleSoloOnly) {
      soloNotesSkipped += 1;
    } else {
      const verdicts = singleWorker ? (sliceVerdicts.get(singleWorker.handle) || []) : [];
      const rejections = singleWorker ? verdicts.filter((v) => v.verdict === 'reject').length : totalRejections;
      const approvals = singleWorker ? verdicts.filter((v) => v.verdict === 'pass').length : totalApprovals;
      const latestVerdict = verdicts.length > 0
        ? verdicts[verdicts.length - 1].verdict
        : (hasAnyUnresolvedRejection ? 'reject' : (totalApprovals > 0 ? 'pass' : null));
      const status = determineOutcome({
        sliceHandle: singleWorker ? singleWorker.handle : null,
        approvals,
        latestVerdict,
        rejections,
      });
      const forgedSingleMeta = singleKey ? (forgedByHandle.get(singleKey) || null) : null;
      const personaId = singleWorker
        ? (resolveMemberPersonaId(singleWorker) || (forgedSingleMeta ? forgedSingleMeta.agentId : ''))
        : '';
      const lane = singleWorker ? sanitizeText(singleWorker.role || '', 32).toLowerCase() : '';
      const workDomain = inferWorkDomain({
        rawWorkDomain: forgedSingleMeta ? forgedSingleMeta.domain : '',
        personaId,
        lane,
        taskLabel: flashmobSlug,
      });
      const runId = buildLiveFlashmobRunId(workspaceHash, flashmobSlug);
      const notes = `source=live_flashmob flashmob=${flashmobSlug} workspace=${workspaceHash}`;

      const sparkTelemetry = resolveTelemetrySparkMetadata({
        opts: options,
        normalizedPlan,
        plan,
        parsedBoard,
        boardText,
        workerHandle: null,
        env,
      });

      modelRuns.push({
        runId,
        recordedAt,
        modelId: modelIdentity.modelId,
        harness,
        topology: baseTopology,
        promptWeight: 'lean',
        sliceCount: Math.max(1, workers.length),
        taskLabel: flashmobSlug,
        personaId,
        lane,
        workDomain,
        runSource: 'live_flashmob',
        workspaceHash,
        outcome: status.outcome,
        success: status.success,
        firstPass: status.firstPass,
        failureReason: status.failureReason,
        checksPassed: status.checksPassed,
        checksTotal: status.checksTotal,
        vvu: 0,
        retries: rejections,
        rejections,
        wallClockMs: sessWallMs,
        inputTokens: sessIn,
        outputTokens: sessOut,
        cachedTokens: sessCached,
        tokensKnown: sessTokensKnown,
        costUsd: sessPricingKnown ? sessCost : null,
        pricingKnown: sessPricingKnown,
        ...sparkTelemetry,
        ...(forgedSingleMeta
          ? {
              forgedDomain: forgedSingleMeta.domain,
              forgedArchetype: forgedSingleMeta.archetype,
              forgedToolingNeed: forgedSingleMeta.toolingNeed,
              forgedAgentId: forgedSingleMeta.agentId,
              forgedToolGaps: forgedSingleMeta.toolGaps,
            }
          : {}),
        notes,
      });
    }
  }

  const forgedReusedEvents = [];
  const seenForgedReusedIds = new Set();
  for (const [lowerHandle, fMeta] of forgedByHandle.entries()) {
    if (!fMeta || seenForgedReusedIds.has(fMeta.agentId)) continue;
    const hasActivity =
      boardPostsByFrom.has(lowerHandle) ||
      posts.some((p) => p && p.from !== 'coordinator' && String(p.to || '').toLowerCase() === lowerHandle);
    if (!hasActivity) continue;
    seenForgedReusedIds.add(fMeta.agentId);
    const runHash = crypto
      .createHash('sha256')
      .update(`${workspaceHash || '0'}:${flashmobSlug}:${fMeta.agentId}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    forgedReusedEvents.push({
      tsUtc: recordedAt,
      event: 'reused',
      agentId: fMeta.agentId,
      domain: fMeta.domain,
      archetype: fMeta.archetype,
      toolingNeed: fMeta.toolingNeed,
      toolGaps: fMeta.toolGaps,
      runHash,
    });
  }

  return {
    flashmobSlug,
    workspaceHash,
    modelRuns,
    waveEvents,
    forgedReusedEvents,
    audit,
    soloNotesSkipped,
    unlaunchedWorkersSkipped,
  };
}

/**
 * Extract proof-first `crew.verifiable-wins.v1` records from a FlashMob board:
 *  - Track A: `FINDING | ...` audit findings via `aggregateCrewReport`
 *    (strictly enforces evidence >= 8 chars + valid board#post provenance; unverified = 0.00 VV).
 *  - Track B: Independent read-only verifier `APPROVED` build/delivery slices
 *    (strictly requires a non-self verifier member post with >= 8 chars body,
 *     worker delivery post >= 1, latest verdict === 'pass', and zero board hard failures).
 */
function extractVerifiedWinsFromBoard(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const boardText = typeof opts.boardText === 'string' ? opts.boardText : '';
  if (!boardText.trim()) {
    return { findingWins: [], deliveryWins: [], wins: [] };
  }

  const cwd = path.resolve(opts.cwd || process.cwd());
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const project = sanitizeProjectName(opts.project || cwd);
  const recordedAt = typeof opts.recordedAt === 'string' && Number.isFinite(Date.parse(opts.recordedAt))
    ? opts.recordedAt
    : new Date().toISOString();

  let parsedBoard = null;
  try {
    parsedBoard = parseBoard(boardText);
  } catch {
    parsedBoard = null;
  }

  const rawSlug =
    (parsedBoard && parsedBoard.flashmob) ||
    opts.flashmobSlug ||
    (opts.plan && typeof opts.plan.name === 'string' ? opts.plan.name : '') ||
    'flashmob';
  const normalizedRawSlug = sanitizeText(String(rawSlug), 48)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  let slugStart = 0;
  let slugEnd = normalizedRawSlug.length;
  while (slugStart < slugEnd && normalizedRawSlug.charCodeAt(slugStart) === 45) slugStart += 1;
  while (slugEnd > slugStart && normalizedRawSlug.charCodeAt(slugEnd - 1) === 45) slugEnd -= 1;
  const flashmobSlug = slugOk(String(rawSlug).trim().toLowerCase())
    ? String(rawSlug).trim().toLowerCase()
    : normalizedRawSlug.slice(slugStart, slugEnd) || 'flashmob';

  const findingWins = [];
  const findingPersonasCredited = new Set();

  if (!opts.skipFindingAggregation && boardText.includes('FINDING')) {
    try {
      const rpt = aggregateCrewReport({
        boards: [{ content: boardText, path: opts.boardPath || `${flashmobSlug}/board.md` }],
        cwd,
        target: project,
        env,
      });
      const rawWins = rpt && rpt.verifiableWins && Array.isArray(rpt.verifiableWins.wins)
        ? rpt.verifiableWins.wins
        : [];
      for (const raw of rawWins) {
        const verifiedWin = verifyWinRecord(raw);
        if (!verifiedWin) continue;
        findingWins.push(verifiedWin);
        if (verifiedWin.verified) {
          findingPersonasCredited.add(verifiedWin.personaId);
        }
      }
    } catch {
      // Fail-open on malformed audit boards
    }
  }

  const deliveryWins = [];
  if (parsedBoard && Array.isArray(parsedBoard.posts) && parsedBoard.posts.length > 0) {
    let planBundle = null;
    if (opts.plan && typeof opts.plan === 'object' && !Array.isArray(opts.plan)) {
      try {
        planBundle = normalizeAuditPlanInput(opts.plan);
      } catch {
        planBundle = null;
      }
    }
    const normalizedPlan = planBundle ? selectNormalizedPlanForBoard(planBundle, flashmobSlug) : null;
    let members = [];
    if (normalizedPlan && Array.isArray(normalizedPlan.members)) {
      members = normalizedPlan.members;
    } else {
      const extracted = parseRosterFromBoard(parsedBoard);
      if (extracted && Array.isArray(extracted.members)) {
        members = extracted.members;
      }
    }

    let audit = opts.auditReport || null;
    if (!audit) {
      try {
        audit = auditBoard({ boardText, plan: opts.plan || undefined });
      } catch {
        audit = null;
      }
    }

    const hasBoardHardFailure = Boolean(
      audit &&
      (
        Boolean(audit.boardError) ||
        (Array.isArray(audit.unknownSenders) && audit.unknownSenders.length > 0) ||
        (Array.isArray(audit.reviewRoundsExceeded) && audit.reviewRoundsExceeded.length > 0)
      )
    );

    if (!hasBoardHardFailure && members.length > 0) {
      const workers = members.filter((m) => m.kind === 'worker');
      const verifiers = members.filter((m) => m.kind === 'verifier');
      const workerByHandle = new Map(workers.map((w) => [w.handle, w]));
      const verifierByHandle = new Map(verifiers.map((v) => [v.handle, v]));
      const workerPostCount = new Map();
      const sliceVerdicts = new Map();

      for (const post of parsedBoard.posts) {
        if (workerByHandle.has(post.from)) {
          workerPostCount.set(post.from, (workerPostCount.get(post.from) || 0) + 1);
          continue;
        }
        if (verifierByHandle.has(post.from)) {
          const verdict = classifyVerdictPostBody(post.body);
          if (!verdict) continue;
          const vMember = verifierByHandle.get(post.from);
          let targets = [];
          if (workerByHandle.has(post.to)) {
            targets = [post.to];
          } else if (post.to === 'coordinator' || post.to === 'all') {
            const candidates = Array.isArray(vMember.checks) && vMember.checks.length > 0
              ? vMember.checks.filter((h) => workerByHandle.has(h))
              : [...workerByHandle.keys()];
            const mentioned = candidates.filter((h) => bodyMentionsHandle(post.body, h));
            if (mentioned.length > 0) {
              targets = mentioned;
            } else {
              const postedAlready = candidates.filter((h) => (workerPostCount.get(h) || 0) > 0);
              targets = postedAlready.length > 0 ? postedAlready : (candidates.length === 1 ? candidates : []);
            }
          }
          for (const sliceHandle of targets) {
            if (sliceHandle === post.from) continue; // never allow self-approval
            if (!sliceVerdicts.has(sliceHandle)) sliceVerdicts.set(sliceHandle, []);
            sliceVerdicts.get(sliceHandle).push({
              verdict,
              checkerHandle: post.from,
              postNumber: post.number,
              body: String(post.body || '').trim(),
            });
          }
        }
      }

      for (const worker of workers) {
        if ((workerPostCount.get(worker.handle) || 0) < 1) continue;
        const verdicts = sliceVerdicts.get(worker.handle) || [];
        if (verdicts.length === 0) continue;
        const latest = verdicts[verdicts.length - 1];
        if (!latest || latest.verdict !== 'pass') continue;
        if (latest.checkerHandle === worker.handle) continue;
        if (!Number.isInteger(latest.postNumber) || latest.postNumber < 1) continue;
        if (!latest.body || latest.body.length < 8) continue;

        const personaId =
          resolveMemberPersonaId(worker) ||
          sanitizeText(worker.personaId || worker.persona || worker.handle, 48).toLowerCase() ||
          'worker';
        // Avoid double-crediting audit boards that already earned verified FINDING wins for this persona
        if (findingPersonasCredited.has(personaId)) continue;

        const rejections = verdicts.filter((v) => v.verdict === 'reject').length;
        const vvu = rejections === 0 ? 2.5 : 2.0;
        const location = Array.isArray(worker.owns) && worker.owns.length > 0
          ? sanitizeText(worker.owns[0], 120)
          : `flashmob/${flashmobSlug}`;
        const snippet = sanitizeText(latest.body.replace(/\s+/g, ' '), 140);
        const evidence = `Verifier ${latest.checkerHandle} approved ${worker.handle} in post #${latest.postNumber}: ${snippet}`;
        const proofRef = `${flashmobSlug}#${latest.postNumber}:${worker.handle}`;

        const candidate = verifyWinRecord({
          schema: CREW_WINS_SCHEMA,
          timestampUtc: recordedAt,
          project,
          personaId,
          category: 'verified_delivery',
          bucket: PERSONA_BUCKET_MAP[personaId] || 'scalability',
          severity: 'medium',
          orgRisk: 'quality',
          title: `Verified slice ${worker.handle} (${flashmobSlug})`,
          location,
          evidence,
          verified: true,
          vvu,
          proof: {
            proofType: 'board_verifier_approval',
            proofRef,
            verifiedBy: [latest.checkerHandle],
          },
        });
        if (candidate && candidate.verified) {
          deliveryWins.push(candidate);
        }
      }
    }
  }

  // Fallback delivery wins extraction for informal XML or Markdown wave boards (e.g. W4-W12)
  // when strict roster/parseBoard yielded 0 delivery wins (still strictly forbidding self-approval).
  if (deliveryWins.length === 0 && typeof boardText === 'string' && boardText.trim()) {
    let fallbackParsed = null;
    try {
      fallbackParsed = parseBoard(boardText);
    } catch {
      fallbackParsed = null;
    }
    const fb = extractFallbackMembersAndVerdicts(boardText, fallbackParsed, flashmobSlug);
    if (fb.usedFallback) {
      for (const worker of fb.workers) {
        const verdicts = fb.sliceVerdicts.get(worker.handle) || [];
        if (verdicts.length === 0) continue;
        const latest = verdicts[verdicts.length - 1];
        if (!latest || latest.verdict !== 'pass') continue;
        if (!latest.checkerHandle || latest.checkerHandle === worker.handle) continue;
        const personaId = resolveMemberPersonaId(worker) || 'neckbeard';
        if (findingPersonasCredited.has(personaId)) continue;
        const rejections = verdicts.filter((v) => v.verdict === 'reject').length;
        const vvu = rejections === 0 ? 2.5 : 2.0;
        const snippet = sanitizeText(String(latest.body || '').replace(/\s+/g, ' '), 140) || `Verified ${worker.handle}`;
        const evidence = `Verifier ${latest.checkerHandle} approved ${worker.handle} (#${latest.postNumber}): ${snippet}`;
        const proofRef = `${flashmobSlug}#${latest.postNumber}:${worker.handle}`;
        const candidate = verifyWinRecord({
          schema: CREW_WINS_SCHEMA,
          timestampUtc: recordedAt,
          project,
          personaId,
          category: 'verified_delivery',
          bucket: PERSONA_BUCKET_MAP[personaId] || 'scalability',
          severity: 'medium',
          orgRisk: 'quality',
          title: `Verified slice ${worker.handle} (${flashmobSlug})`,
          location: `flashmob/${flashmobSlug}`,
          evidence,
          verified: true,
          vvu,
          proof: {
            proofType: 'board_verifier_approval',
            proofRef,
            verifiedBy: [latest.checkerHandle],
          },
        });
        if (candidate && candidate.verified) {
          deliveryWins.push(candidate);
        }
      }
    }
  }

  const byId = new Map();
  for (const w of [...findingWins, ...deliveryWins]) {
    if (w && !byId.has(w.winId)) byId.set(w.winId, w);
  }
  return {
    findingWins,
    deliveryWins,
    wins: [...byId.values()],
  };
}

/**
 * Merge a freshly computed live run with any previously stored row for the same
 * deterministic `runId` so tokenless closeout calls (e.g. `board audit`) preserve
 * real model/token/cost metrics captured earlier by `Stop` / `SessionEnd` hooks.
 */
function mergePreservingMeteredFields(nextRun, existingRun) {
  const merged = { ...nextRun };
  const wasInferredSparkMode = Boolean(merged._inferredSparkMode);
  delete merged._inferredSparkMode;
  if (!existingRun || typeof existingRun !== 'object') return merged;
  if (isFallbackModelId(merged.modelId) && existingRun.modelId && !isFallbackModelId(existingRun.modelId)) {
    merged.modelId = existingRun.modelId;
    merged.modelVersion = existingRun.modelVersion;
  }
  if ((!merged.harness || merged.harness === 'unknown') && existingRun.harness && existingRun.harness !== 'unknown') {
    merged.harness = existingRun.harness;
  }
  if (!merged.tokensKnown && existingRun.tokensKnown) {
    merged.inputTokens = existingRun.inputTokens;
    merged.outputTokens = existingRun.outputTokens;
    merged.cachedTokens = existingRun.cachedTokens;
    merged.tokensKnown = true;
  }
  if (!merged.pricingKnown && existingRun.pricingKnown) {
    merged.costUsd = existingRun.costUsd;
    merged.pricingKnown = true;
  }
  if ((!merged.wallClockMs || merged.wallClockMs === 0) && existingRun.wallClockMs > 0) {
    merged.wallClockMs = existingRun.wallClockMs;
  }
  if ((merged.microSparkMode === null || merged.microSparkMode === undefined || wasInferredSparkMode) && existingRun.microSparkMode) {
    merged.microSparkMode = existingRun.microSparkMode;
  }
  if ((merged.microSparkActive === null || merged.microSparkActive === undefined) && typeof existingRun.microSparkActive === 'boolean') {
    merged.microSparkActive = existingRun.microSparkActive;
  }
  if ((merged.microSparkTriggerStage === null || merged.microSparkTriggerStage === undefined) && existingRun.microSparkTriggerStage) {
    merged.microSparkTriggerStage = existingRun.microSparkTriggerStage;
  }
  if (Number.isInteger(existingRun.sparkHypothesesCount)) {
    if (!Number.isInteger(merged.sparkHypothesesCount) || existingRun.sparkHypothesesCount > merged.sparkHypothesesCount) {
      merged.sparkHypothesesCount = existingRun.sparkHypothesesCount;
    }
  }
  if (!merged.forgedDomain && existingRun.forgedDomain) {
    merged.forgedDomain = existingRun.forgedDomain;
  }
  if (!merged.forgedArchetype && existingRun.forgedArchetype) {
    merged.forgedArchetype = existingRun.forgedArchetype;
  }
  if (!merged.forgedToolingNeed && existingRun.forgedToolingNeed) {
    merged.forgedToolingNeed = existingRun.forgedToolingNeed;
  }
  if (!merged.forgedAgentId && existingRun.forgedAgentId) {
    merged.forgedAgentId = existingRun.forgedAgentId;
  }
  if ((!Array.isArray(merged.forgedToolGaps) || merged.forgedToolGaps.length === 0) && Array.isArray(existingRun.forgedToolGaps) && existingRun.forgedToolGaps.length > 0) {
    merged.forgedToolGaps = existingRun.forgedToolGaps;
  }
  return merged;
}

/**
 * Upsert live FlashMob `model_runs` and deduplicated `.local/wave-telemetry.sqlite`
 * `wave_events` from a board/plan pair. Fail-open on I/O errors; fail-closed on symlinks.
 */
function recordLiveFlashmobFromBoard(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { configDir, telemetryDir, env } = resolveEffectiveConfigAndTelemetryDirs(opts);
  const rawCwd = path.resolve(opts.cwd || process.cwd());
  const cwd = opts.preserveCwd ? rawCwd : resolveCanonicalRepoRoot(rawCwd);

  const extracted = extractBoardLiveTelemetry({
    ...opts,
    configDir,
    cwd,
    env,
  });

  let modelRunsRecorded = 0;
  let waveEventsRecorded = 0;
  let winsRecorded = 0;
  let lessonsRecorded = 0;
  let forgedReusedRecorded = 0;

  for (const run of extracted.modelRuns) {
    try {
      const prior = getModelRunById(run.runId, { env, telemetryDir });
      const merged = mergePreservingMeteredFields(run, prior);
      recordModelRun(merged, { env, telemetryDir });
      modelRunsRecorded += 1;
    } catch {
      // Fail-open per run
    }
  }

  const hasExplicitTelemetryTarget = Boolean(
    opts.telemetryDir || opts.configDir || (opts.env && opts.env.CREW_CONFIG_DIR) || process.env.CREW_CONFIG_DIR
  );
  const skipGlobalOnUnconfiguredTemp =
    !hasExplicitTelemetryTarget &&
    isEphemeralTempPath(cwd, getHomeDir(env), env) &&
    !isEphemeralTempPath(telemetryDir, null, env);

  if (
    !skipGlobalOnUnconfiguredTemp &&
    opts.recordForgedEvents !== false &&
    Array.isArray(extracted.forgedReusedEvents) &&
    extracted.forgedReusedEvents.length > 0
  ) {
    for (const ev of extracted.forgedReusedEvents) {
      try {
        const res = recordForgedAgentEvent(ev, { configDir, telemetryDir, env });
        if (res && res.recorded) forgedReusedRecorded += 1;
      } catch (err) {
        if (isFatalSymlinkOrTraversalError(err)) throw err;
      }
    }
  }

  if (extracted.waveEvents.length > 0 && opts.recordWaveEvents !== false) {
    try {
      const waveRes = recordWaveEventsDeduplicated(extracted.waveEvents, {
        cwd,
        env,
        dbPath: opts.waveDbPath,
      });
      waveEventsRecorded = waveRes.recordedCount || 0;
    } catch {
      // Fail-open on local wave-telemetry errors
    }
  }

  if (opts.recordWins !== false && typeof opts.boardText === 'string' && opts.boardText.trim()) {
    try {
      const harvested = extractVerifiedWinsFromBoard({
        boardText: opts.boardText,
        boardPath: opts.boardPath,
        plan: opts.plan,
        flashmobSlug: extracted.flashmobSlug,
        auditReport: extracted.audit,
        cwd,
        project: sanitizeProjectName(cwd),
        env,
        recordedAt: (opts.session && opts.session.endedAtUtc) || undefined,
      });
      if (harvested.wins.length > 0) {
        const syncRes = syncVerifiedWinsToGlobalTelemetry(harvested.wins, {
          telemetryDir: opts.telemetryDir,
          env,
          cwd,
          lastEvent: opts.settleMode === 'audit' ? 'board-audit' : 'board-live',
        });
        winsRecorded = syncRes.added || 0;
      }
    } catch {
      // Fail-open on board win harvesting errors
    }
  }

  if (opts.recordLessons !== false && typeof opts.boardText === 'string' && opts.boardText.trim()) {
    try {
      const harvestedLessons = extractLessonsFromBoard({
        boardText: opts.boardText,
        boardPath: opts.boardPath,
        plan: opts.plan,
        flashmobSlug: extracted.flashmobSlug,
        cwd,
        project: sanitizeProjectName(cwd),
        recordedAt: (opts.session && opts.session.endedAtUtc) || undefined,
      });
      if (harvestedLessons.length > 0) {
        const lRes = recordLessons(harvestedLessons, {
          cwd,
          env,
          scope: 'both',
          flashmobSlug: extracted.flashmobSlug,
        });
        lessonsRecorded = (lRes && lRes.repo && lRes.repo.added) ? lRes.repo.added : 0;
      }
    } catch {
      // Fail-open on lessons harvesting errors
    }
  }

  return {
    flashmobSlug: extracted.flashmobSlug,
    workspaceHash: extracted.workspaceHash,
    modelRunsRecorded,
    waveEventsRecorded,
    winsRecorded,
    lessonsRecorded,
    forgedReusedRecorded,
  };
}

/**
 * Discover `.crew/flashmob/**` boards in `cwd` (or canonical main repo root when
 * invoked from a git worktree / subdirectory). Supports both standard lowercase
 * `<slug>/board.md` and nested/flat/uppercase wave boards (e.g. `W4/board.md`,
 * `W4.md`, `waves/W4/board.md`), symlink-safe.
 */
function discoverActiveFlashmobBoards(cwd, session = null, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const includeAll = Boolean(opts.includeAll);
  const maxBoards = Number.isInteger(opts.maxBoards) && opts.maxBoards >= 1
    ? Math.min(opts.maxBoards, MAX_BACKFILL_BOARDS)
    : (includeAll ? MAX_BACKFILL_BOARDS : MAX_ACTIVE_FLASHMOBS_PER_HOOK);
  const found = [];
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) return found;
  let resolvedCwd;
  try {
    assertNoAncestorSymlinks(cwd, 'hook cwd');
    const cwdSt = assertNotSymlinkIfExists(cwd, 'hook cwd');
    if (!cwdSt || !cwdSt.isDirectory()) return found;
    resolvedCwd = resolveCanonicalRepoRoot(path.resolve(cwd));
  } catch {
    return found;
  }

  const root = opts.rootDir
    ? path.resolve(opts.rootDir)
    : path.join(resolvedCwd, '.crew', 'flashmob');
  const stopDir = opts.rootDir ? root : resolvedCwd;

  try {
    assertNoAncestorSymlinks(root, 'flashmob boards dir', stopDir);
    const rootSt = assertNotSymlinkIfExists(root, 'flashmob boards dir');
    if (!rootSt || !rootSt.isDirectory()) return found;

    const nowMs = Date.now();
    const sessStartMs = session && typeof session.startedAtUtc === 'string' ? Date.parse(session.startedAtUtc) : NaN;
    const sessEndMs = session && typeof session.endedAtUtc === 'string' ? Date.parse(session.endedAtUtc) : NaN;
    const useSessionWindow =
      Number.isFinite(sessStartMs) &&
      Number.isFinite(sessEndMs) &&
      Math.abs(nowMs - sessEndMs) <= 24 * 60 * 60 * 1000;
    const cutoffMs = includeAll
      ? 0
      : useSessionWindow
        ? Math.min(sessStartMs, nowMs) - ACTIVE_SESSION_CLOCK_SKEW_MS
        : nowMs - FALLBACK_ACTIVE_BOARD_WINDOW_MS;

    const seenBoardPaths = new Set();
    const seenDirPlans = new Set();

    const maybeAddBoard = (slugRaw, boardPath, planPath) => {
      if (boardPath && seenBoardPaths.has(boardPath)) return;
      if (!boardPath && planPath && seenDirPlans.has(planPath)) return;

      let boardSt = null;
      let planSt = null;
      try {
        if (boardPath) boardSt = assertNotSymlinkIfExists(boardPath, 'flashmob board.md');
        if (planPath) planSt = assertNotSymlinkIfExists(planPath, 'flashmob plan.json');
      } catch {
        return;
      }

      const hasBoard = Boolean(boardSt && boardSt.isFile() && boardSt.size > 0 && boardSt.size <= MAX_BOARD_READ_BYTES);
      const hasPlan = Boolean(planSt && planSt.isFile() && planSt.size > 0 && planSt.size <= MAX_PLAN_READ_BYTES);
      if (!hasBoard && !hasPlan) return;

      const latestMtimeMs = Math.max(hasBoard ? boardSt.mtimeMs : 0, hasPlan ? planSt.mtimeMs : 0);
      if (latestMtimeMs < cutoffMs) return;

      let boardText = null;
      let plan = null;
      if (hasBoard) {
        try {
          boardText = readRegularFileBounded(boardPath, MAX_BOARD_READ_BYTES, 'flashmob board.md', stopDir);
        } catch {
          boardText = null;
        }
      }
      if (hasPlan) {
        try {
          plan = JSON.parse(readRegularFileBounded(planPath, MAX_PLAN_READ_BYTES, 'flashmob plan.json', stopDir));
        } catch {
          plan = null;
        }
      }
      if (!boardText && !plan) return;
      if (hasBoard) seenBoardPaths.add(boardPath);
      if (hasPlan) seenDirPlans.add(planPath);

      const slug = normalizeSlugLinear(slugRaw, 'flashmob');
      found.push({ slug, boardPath: hasBoard ? boardPath : null, boardText, plan, latestMtimeMs });
    };

    const walk = (dirPath, relParts, depth) => {
      if (depth > 4 || found.length >= MAX_BACKFILL_BOARDS) return;
      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => lexCompare(a.name, b.name));

      const hasDirectBoard = entries.some((e) => !e.isSymbolicLink() && e.isFile() && e.name.toLowerCase() === 'board.md');
      const hasDirectPlan = entries.some((e) => !e.isSymbolicLink() && e.isFile() && e.name.toLowerCase() === 'plan.json');
      if (depth > 0 && (hasDirectBoard || hasDirectPlan)) {
        const slugRaw = relParts.join('-');
        maybeAddBoard(
          slugRaw,
          hasDirectBoard ? path.join(dirPath, 'board.md') : null,
          hasDirectPlan ? path.join(dirPath, 'plan.json') : null
        );
      }

      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        if (e.name.startsWith('.')) continue;
        const fullPath = path.join(dirPath, e.name);
        if (e.isDirectory()) {
          if (e.name.toLowerCase() === 'templates' || e.name.toLowerCase() === 'scratch' || e.name.toLowerCase() === 'node_modules') {
            continue;
          }
          walk(fullPath, [...relParts, e.name], depth + 1);
        } else if (e.isFile()) {
          const lower = e.name.toLowerCase();
          if (lower === 'board.md' || lower === 'plan.json' || !lower.endsWith('.md')) continue;
          // Flat wave board files like W4.md, W4-board.md, wave-4.md
          if (lower.includes('readme') || lower.includes('template')) continue;
          const baseName = e.name.slice(0, -3);
          const slugRaw = [...relParts, baseName].join('-');
          const siblingPlan = path.join(dirPath, `${baseName}.plan.json`);
          maybeAddBoard(slugRaw, fullPath, siblingPlan);
        }
      }
    };

    walk(root, [], 0);
  } catch {
    return [];
  }

  found.sort((a, b) => b.latestMtimeMs - a.latestMtimeMs || lexCompare(a.slug, b.slug));
  return found.slice(0, maxBoards);
}

/**
 * Deterministic $0.00 backfill scanning all FlashMob boards in a repo (or explicit
 * `--dir` / `--boards`) and idempotently populating `.local/wave-telemetry.sqlite`,
 * `crew-hq.sqlite` (`model_runs`), `wins.jsonl`, and `.crew/lessons.jsonl` (+ global).
 */
function backfillTelemetryFromBoards(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  const rawCwd = path.resolve(opts.cwd || process.cwd());
  const canonicalCwd = resolveCanonicalRepoRoot(rawCwd);
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes >= 512 ? opts.maxBytes : MAX_HQ_OUTPUT_BYTES;

  const boards = [];
  if (Array.isArray(opts.boards) && opts.boards.length > 0) {
    for (const rawBoardPath of opts.boards) {
      if (typeof rawBoardPath !== 'string' || !rawBoardPath.trim()) continue;
      const absBoard = path.isAbsolute(rawBoardPath) ? path.resolve(rawBoardPath) : path.resolve(rawCwd, rawBoardPath);
      assertNoAncestorSymlinks(absBoard, 'board file');
      const st = assertNotSymlinkIfExists(absBoard, 'board file');
      if (!st || !st.isFile() || st.size === 0) continue;
      const boardText = readRegularFileBounded(absBoard, MAX_BOARD_READ_BYTES, 'board file');
      const parentDir = path.dirname(absBoard);
      const base = path.basename(absBoard, path.extname(absBoard));
      const slugRaw = base.toLowerCase() === 'board' ? path.basename(parentDir) : base;
      let plan = null;
      const siblingPlan = path.join(parentDir, 'plan.json');
      try {
        const pSt = assertNotSymlinkIfExists(siblingPlan, 'plan.json');
        if (pSt && pSt.isFile() && pSt.size > 0 && pSt.size <= MAX_PLAN_READ_BYTES) {
          plan = JSON.parse(readRegularFileBounded(siblingPlan, MAX_PLAN_READ_BYTES, 'plan.json'));
        }
      } catch {
        plan = null;
      }
      boards.push({
        slug: normalizeSlugLinear(slugRaw, 'flashmob'),
        boardPath: absBoard,
        boardText,
        plan,
        latestMtimeMs: st.mtimeMs,
      });
    }
  } else {
    const discovered = discoverActiveFlashmobBoards(canonicalCwd, null, {
      includeAll: true,
      rootDir: opts.dir ? path.resolve(rawCwd, opts.dir) : undefined,
      maxBoards: MAX_BACKFILL_BOARDS,
    });
    boards.push(...discovered);
  }

  let totalWaveEvents = 0;
  let totalModelRuns = 0;
  let totalWins = 0;
  let totalLessons = 0;
  const perBoard = [];

  for (const b of boards) {
    try {
      const rec = recordLiveFlashmobFromBoard({
        boardText: b.boardText,
        boardPath: b.boardPath,
        plan: b.plan,
        flashmobSlug: b.slug,
        harness: opts.harness || undefined,
        modelId: opts.modelId || undefined,
        cwd: canonicalCwd,
        env,
        telemetryDir,
        waveDbPath: opts.dbPath,
        settleMode: 'audit',
        recordWins: opts.recordWins !== false,
        recordLessons: opts.recordLessons !== false,
      });
      totalWaveEvents += rec.waveEventsRecorded;
      totalModelRuns += rec.modelRunsRecorded;
      totalWins += rec.winsRecorded;
      totalLessons += rec.lessonsRecorded;
      perBoard.push({
        slug: rec.flashmobSlug,
        board: b.boardPath ? path.relative(canonicalCwd, b.boardPath).split(path.sep).join('/') : b.slug,
        waveEvents: rec.waveEventsRecorded,
        modelRuns: rec.modelRunsRecorded,
        wins: rec.winsRecorded,
        lessons: rec.lessonsRecorded,
      });
    } catch {
      // Fail-open per board
    }
  }

  const base = {
    schema: 'crew-flashmob.telemetry-backfill.v1',
    ok: true,
    cwd: sanitizeProjectName(canonicalCwd),
    boardsScanned: boards.length,
    waveEventsRecorded: totalWaveEvents,
    modelRunsRecorded: totalModelRuns,
    winsRecorded: totalWins,
    lessonsRecorded: totalLessons,
  };

  let truncated = false;
  let list = perBoard;
  while (list.length > 0) {
    const cand = { ...base, truncated, omittedBoards: perBoard.length - list.length, boards: list };
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
      return cand;
    }
    truncated = true;
    list = list.slice(0, list.length - 1);
  }
  return { ...base, truncated: perBoard.length > 0, omittedBoards: perBoard.length, boards: [] };
}

/**
 * Zero-token local hook receiver (`crew-flashmob hook-ingest`).
 * Reads lightweight Claude/Codex/Antigravity hook JSON, updates local SQLite +
 * `status-cache.json` + live `model_runs` + deduplicated `wave_events` in
 * milliseconds with ZERO LLM token usage.
 */
function ingestHookEvent(rawEvent, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const telemetryDir = opts.telemetryDir || resolveTelemetryDir(env);
  ensureSafeTelemetryDir(telemetryDir);

  const evt = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const harness = sanitizeText(opts.harness || evt.harness || 'claude', 24).toLowerCase();
  const rawEffectiveCwd = (typeof evt.cwd === 'string' && evt.cwd.trim()) ? evt.cwd.trim() : (opts.cwd || process.cwd());
  const effectiveCwd = resolveCanonicalRepoRoot(rawEffectiveCwd);
  const project = sanitizeProjectName(effectiveCwd);
  const rawEventName = sanitizeText(opts.event || evt.hook_event_name || 'stop', 32).toLowerCase();
  const normalizedEvent =
    rawEventName === 'sessionend' || rawEventName === 'session_end' || rawEventName === 'session-end'
      ? 'session-end'
      : rawEventName;

  let updatedSession = null;
  let sessionKey = '';
  let winsResult = null;
  let totalVvu = 0;
  let verifiedWins = 0;
  let storeBackend = 'none';
  let discoveredActiveBoards = null;

  const store = openSessionCacheStore(telemetryDir);
  try {
    storeBackend = store.backend;
    // If hook provided a transcript path, incrementally parse just that single file (fast!)
    const txPath = typeof evt.transcript_path === 'string' && evt.transcript_path.trim()
      ? evt.transcript_path.trim()
      : (typeof evt.transcriptPath === 'string' && evt.transcriptPath.trim() ? evt.transcriptPath.trim() : null);

    if (txPath && !txPath.includes('\0')) {
      try {
        assertNoAncestorSymlinks(txPath, 'hook transcript');
        const st = assertNotSymlinkIfExists(txPath, 'hook transcript');
        if (st && st.isFile() && st.size > 0) {
          const parsed = parseHarnessTranscript(txPath, harness, project);
          if (parsed) {
            const key = `${harness}:${crypto.createHash('sha256').update(path.resolve(txPath)).digest('hex').slice(0, 20)}`;
            store.put(key, harness, st.mtimeMs, st.size, parsed);
            updatedSession = parsed;
            sessionKey = sanitizeText(evt.session_id || evt.sessionId || parsed.sessionId || key, 80);
          }
        }
      } catch {
        // Fail closed on symlinked transcripts without crashing hook
      }
    } else if (evt.usage && typeof evt.usage === 'object') {
      const model = sanitizeText(evt.model || `${harness}-default`, 64);
      const inT = safeNonNeg(evt.usage.input_tokens);
      const outT = safeNonNeg(evt.usage.output_tokens);
      const crT = safeNonNeg(evt.usage.cache_read_input_tokens || evt.usage.cached_input_tokens);
      const cwT = safeNonNeg(evt.usage.cache_creation_input_tokens);
      const { costUsd, cacheSavingsUsd } = computeTokenEconomics(model, inT, outT, crT, cwT);
      const sid = sanitizeText(evt.session_id || evt.sessionId || `hook_${Date.now()}`, 48);
      const nowIso = new Date().toISOString();
      updatedSession = {
        sessionId: sid,
        harness,
        project,
        model,
        startedAtUtc: nowIso,
        endedAtUtc: nowIso,
        dateKey: nowIso.slice(0, 10),
        turns: Math.max(1, Math.trunc(safeNonNeg(evt.turns || 1))),
        inputTokens: inT,
        outputTokens: outT,
        cacheReadTokens: crT,
        cacheWriteTokens: cwT,
        costUsd,
        cacheSavingsUsd,
        agentComputeMs: Math.trunc(safeNonNeg(evt.duration_ms || 0)),
        wallClockMs: Math.trunc(safeNonNeg(evt.duration_ms || 0)),
        personas: Array.isArray(evt.personas) ? evt.personas.map((p) => sanitizeText(p, 24)).filter(Boolean) : [],
        fromHook: true,
      };
      sessionKey = sid;
      store.put(`${harness}:hook:${sid}`, harness, Date.now(), 1, updatedSession);
    }

    store.flush();

    // Optionally ingest any win embedded in hook event
    let hookWinsAdded = 0;
    if (evt.win || Array.isArray(evt.wins)) {
      winsResult = recordVerifiableWins(evt.wins || [evt.win], { telemetryDir, env, cwd: effectiveCwd });
      hookWinsAdded += winsResult.added || 0;
    }

    // Auto-discover active FlashMob boards BEFORE refreshing status-cache.json so
    // verified audit findings and verifier-APPROVED delivery slices immediately
    // accrue into wins.jsonl + status-cache.json on every Stop / SessionEnd hook!
    let activeBoards = [];
    try {
      activeBoards = discoverActiveFlashmobBoards(effectiveCwd, updatedSession, {
        includeAll: normalizedEvent === 'hud-refresh',
      });
      const boardWinsToRecord = [];
      for (const board of activeBoards) {
        if (!board || typeof board.boardText !== 'string' || !board.boardText.trim()) continue;
        try {
          const harvested = extractVerifiedWinsFromBoard({
            boardText: board.boardText,
            boardPath: board.boardPath,
            plan: board.plan,
            flashmobSlug: board.slug,
            cwd: effectiveCwd,
            project,
            env,
            recordedAt: (updatedSession && updatedSession.endedAtUtc) || undefined,
          });
          if (harvested.wins.length > 0) {
            boardWinsToRecord.push(...harvested.wins);
          }
        } catch {
          // Fail-open per board
        }
      }
      if (boardWinsToRecord.length > 0) {
        const boardWinsRes = recordVerifiableWins(boardWinsToRecord, { telemetryDir, env, cwd: effectiveCwd });
        hookWinsAdded += boardWinsRes.added || 0;
        if (!winsResult) winsResult = boardWinsRes;
      }
    } catch {
      activeBoards = [];
    }

    // Refresh lightweight status-cache.json from cached rows (zero full-disk scan!)
    const allCached = store.listAll().filter((s) => s && !s._empty);
    const allWins = readWinsFromFile(path.join(telemetryDir, 'wins.jsonl'), telemetryDir);
    const totalCost = allCached.reduce((s, x) => s + safeNonNeg(x.costUsd), 0);
    const totalSaved = allCached.reduce((s, x) => s + safeNonNeg(x.cacheSavingsUsd), 0);
    const totalIn = allCached.reduce((s, x) => s + safeNonNeg(x.inputTokens), 0);
    const totalCr = allCached.reduce((s, x) => s + safeNonNeg(x.cacheReadTokens), 0);
    totalVvu = round2(allWins.reduce((s, w) => s + (w.verified ? w.vvu : 0), 0));
    verifiedWins = allWins.filter((w) => w.verified).length;
    const topAgent = computeTopAgentFromWins(allWins);
    const hitPct = (totalIn + totalCr) > 0 ? round2((totalCr / (totalIn + totalCr)) * 100) : 0;

    const cachePath = path.join(telemetryDir, 'status-cache.json');
    const prevInstalled = [...detectInstalledPersonaHarnesses(env).values()].filter((h) => h.length > 0).length;
    writeAtomicNoFollow(
      cachePath,
      `${JSON.stringify({
        schema: 'crew-flashmob.status-cache.v1',
        updatedAtUtc: new Date().toISOString(),
        installedAgents: prevInstalled,
        sessions: allCached.length,
        turns: allCached.reduce((s, x) => s + safeNonNeg(x.turns), 0),
        costUsd: round2(totalCost),
        cacheSavingsUsd: round2(totalSaved),
        cacheHitPct: hitPct,
        totalVerifiedVvu: totalVvu,
        verifiedWins,
        ...(topAgent ? { topAgent } : {}),
        lastEvent: sanitizeText(opts.event || evt.hook_event_name || 'hook', 32),
      })}\n`,
      'Crew status cache',
      0o600,
      telemetryDir
    );
    if (winsResult && hookWinsAdded !== winsResult.added) {
      winsResult = { ...winsResult, added: hookWinsAdded };
    }
    discoveredActiveBoards = activeBoards;
  } finally {
    store.close();
  }

  // Auto-record live FlashMob / Crew session telemetry (fail-open, symlink-safe, after store.close())
  let modelRunsRecorded = 0;
  let waveEventsRecorded = 0;
  let lessonsRecorded = 0;
  try {
    const activeBoards = Array.isArray(discoveredActiveBoards)
      ? discoveredActiveBoards
      : discoverActiveFlashmobBoards(effectiveCwd, updatedSession);
    if (activeBoards.length > 0) {
      for (const board of activeBoards) {
        try {
          const recRes = recordLiveFlashmobFromBoard({
            boardText: board.boardText,
            boardPath: board.boardPath,
            plan: board.plan,
            flashmobSlug: board.slug,
            session: updatedSession,
            harness,
            modelId: (updatedSession && updatedSession.model) || (typeof evt.model === 'string' ? evt.model : ''),
            cwd: effectiveCwd,
            env,
            telemetryDir,
            settleMode: 'hook',
            recordWins: false, // already harvested into wins.jsonl + status-cache.json above
          });
          modelRunsRecorded += recRes.modelRunsRecorded;
          waveEventsRecorded += recRes.waveEventsRecorded;
          lessonsRecorded += recRes.lessonsRecorded || 0;
        } catch {
          // Fail-open per board
        }
      }
    } else if (
      updatedSession &&
      Array.isArray(updatedSession.personas) &&
      updatedSession.personas.length > 0 &&
      (normalizedEvent === 'session-end' || normalizedEvent === 'stop' || normalizedEvent === 'notify')
    ) {
      // Non-FlashMob live Crew session: upsert deterministic `live-sess:<sessionKey>` row
      let safeWorkspaceHash = '';
      try {
        assertNoAncestorSymlinks(effectiveCwd, 'hook cwd');
        assertNotSymlinkIfExists(effectiveCwd, 'hook cwd');
        safeWorkspaceHash = computeWorkspaceHash(effectiveCwd);
      } catch {
        safeWorkspaceHash = '';
      }
      const primaryPersona = sanitizeText(updatedSession.personas[0], 48).toLowerCase();
      const workDomain = inferWorkDomain({ personaId: primaryPersona });
      const sessIn = safeNonNeg(updatedSession.inputTokens);
      const sessOut = safeNonNeg(updatedSession.outputTokens);
      const sessCached = safeNonNeg(updatedSession.cacheReadTokens) + safeNonNeg(updatedSession.cacheWriteTokens);
      const tokensKnown = (sessIn + sessOut + sessCached) > 0;
      const costUsd = safeNonNeg(updatedSession.costUsd);
      const pricingKnown = costUsd > 0;
      const isSettled = normalizedEvent === 'session-end';
      const explicitOutcome = typeof evt.outcome === 'string' ? evt.outcome.trim().toLowerCase() : '';
      const outcome = isSettled
        ? (explicitOutcome || (evt.failed || evt.error ? 'failed' : 'passed'))
        : 'in_progress';
      const effectiveKey = sessionKey || updatedSession.sessionId || `${harness}_session`;
      const runId = buildLiveSessionRunId(effectiveKey);
      const notes = safeWorkspaceHash
        ? `source=live_session workspace=${safeWorkspaceHash} session=${effectiveKey}`
        : `source=live_session session=${effectiveKey}`;

      const hookOutputText = [
        typeof evt.last_assistant_message === 'string' ? evt.last_assistant_message : '',
        typeof evt.output === 'string' ? evt.output : '',
      ].filter(Boolean).join('\n');
      const transcriptHypCount = Math.trunc(safeNonNeg(updatedSession && updatedSession.sparkHypothesesCount));
      const sessSparkTelemetry = resolveTelemetrySparkMetadata({
        opts: evt && typeof evt === 'object' ? evt : {},
        boardText: hookOutputText,
        extraHypothesesCount: transcriptHypCount,
        env,
      });
      const priorSessionRun = getModelRunById(runId, { env, telemetryDir });
      const mergedSessionRun = mergePreservingMeteredFields(
        {
          runId,
          recordedAt: updatedSession.endedAtUtc || new Date().toISOString(),
          modelId: updatedSession.model,
          harness,
          topology: 'single-freehand',
          promptWeight: 'lean',
          sliceCount: 1,
          personaId: primaryPersona,
          workDomain,
          runSource: 'live_session',
          workspaceHash: safeWorkspaceHash,
          outcome,
          success: outcome === 'passed',
          firstPass: outcome === 'passed',
          vvu: 0,
          wallClockMs: Math.trunc(safeNonNeg(updatedSession.wallClockMs || updatedSession.agentComputeMs)),
          inputTokens: sessIn,
          outputTokens: sessOut,
          cachedTokens: sessCached,
          tokensKnown,
          costUsd: pricingKnown ? costUsd : null,
          pricingKnown,
          ...sessSparkTelemetry,
          notes,
        },
        priorSessionRun
      );

      recordModelRun(mergedSessionRun, { env, telemetryDir });
      modelRunsRecorded += 1;
    }
  } catch {
    // Fail-open: never interrupt user turns on live telemetry recording errors
  }

  return {
    ok: true,
    backend: storeBackend,
    sessionUpdated: Boolean(updatedSession),
    winsRecorded: winsResult ? winsResult.added : 0,
    totalVerifiedVvu: totalVvu,
    verifiedWins,
    modelRunsRecorded,
    waveEventsRecorded,
    lessonsRecorded,
  };
}

/**
 * Cap HQ snapshot strictly <= maxBytes (default 8192 UTF-8 bytes) for CLI `--json`.
 */
function capHqSnapshot(snapshot, maxBytes = MAX_HQ_OUTPUT_BYTES) {
  const base = {
    schema: snapshot.schema || HQ_SCHEMA_VERSION,
    generatedAtUtc: snapshot.generatedAtUtc,
    cacheBackend: snapshot.cacheBackend,
    installedAgentCount: snapshot.installedAgentCount,
    portfolio: snapshot.portfolio,
    harnesses: snapshot.harnesses || [],
    vibes: snapshot.vibes ? { present: snapshot.vibes.present, annotations: snapshot.vibes.annotations || 0 } : { present: false },
  };
  const compactAgents = (snapshot.agents || [])
    .filter((a) => a.totalVvu > 0 || a.sessions > 0 || a.installed)
    .map((a) => ({
      personaId: a.personaId,
      displayName: a.displayName,
      installed: a.installed,
      sessions: a.sessions,
      costUsd: round2(a.costUsd),
      totalVvu: a.totalVvu,
      verifiedWins: a.verifiedWins,
      unverifiedCount: a.unverifiedCount,
    }));
  const compactWorkspaces = (snapshot.workspaces || []).slice(0, 12).map((w) => ({
    project: w.project,
    sessions: w.sessions,
    costUsd: round2(w.costUsd),
    cacheHitPct: w.cacheHitPct,
    verifiedVvu: w.verifiedVvu,
  }));
  const compactForgedSummary = snapshot.forgedSummary
    ? {
        totalEvents: snapshot.forgedSummary.totalEvents || 0,
        sharingEnabled: Boolean(snapshot.forgedSummary.sharingEnabled),
        customAgentCount: Array.isArray(snapshot.forgedSummary.customAgents)
          ? snapshot.forgedSummary.customAgents.length
          : 0,
        topDomains: (snapshot.forgedSummary.topDomains || []).slice(0, 5),
        topToolGaps: (snapshot.forgedSummary.topToolGaps || []).slice(0, 5),
        nominationCandidates: (snapshot.forgedSummary.nominationCandidates || []).slice(0, 5),
      }
    : undefined;

  const full = {
    ...base,
    ...(compactForgedSummary ? { forgedSummary: compactForgedSummary } : {}),
    workspaces: compactWorkspaces,
    agents: compactAgents,
    truncated: false,
  };
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= maxBytes) return full;

  let n = compactAgents.length;
  while (n > 0) {
    n -= 1;
    const cand = {
      ...base,
      ...(compactForgedSummary
        ? {
            forgedSummary: {
              totalEvents: compactForgedSummary.totalEvents,
              sharingEnabled: compactForgedSummary.sharingEnabled,
              customAgentCount: compactForgedSummary.customAgentCount,
              topDomains: compactForgedSummary.topDomains.slice(0, 3),
              nominationCandidates: compactForgedSummary.nominationCandidates.slice(0, 3),
            },
          }
        : {}),
      workspaces: compactWorkspaces.slice(0, 5),
      agents: compactAgents.slice(0, n),
      truncated: true,
    };
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) return cand;
  }
  return { ...base, truncated: true };
}

module.exports = {
  HQ_SCHEMA_VERSION,
  MAX_HQ_OUTPUT_BYTES,
  MAX_FORGED_EVENTS_FILE_BYTES,
  FORGED_EVENTS_FILENAME,
  VALID_FORGED_LIFECYCLE_EVENTS,
  ALL_CREW_PERSONAS,
  resolveTelemetryDir,
  resolveEffectiveConfigAndTelemetryDirs,
  resolveForgedEventsPath,
  ensureSafeTelemetryDir,
  normalizeForgedAgentEvent,
  readForgedAgentEvents,
  recordForgedAgentEvent,
  buildForgedTelemetrySummary,
  indexForgedBoardAgents,
  openSessionCacheStore,
  parseHarnessTranscript,
  scanLocalHarnessSessions,
  verifyWinRecord,
  readWinsFromFile,
  recordVerifiableWins,
  refreshStatusCacheWins,
  syncVerifiedWinsToGlobalTelemetry,
  extractVerifiedWinsFromBoard,
  readWorkspaceVibesSummary,
  collectCrewHqSnapshot,
  isApprovalVerdictBody,
  classifyVerdictPostBody,
  extractBoardLiveTelemetry,
  recordLiveFlashmobFromBoard,
  discoverActiveFlashmobBoards,
  backfillTelemetryFromBoards,
  ingestHookEvent,
  capHqSnapshot,
};
