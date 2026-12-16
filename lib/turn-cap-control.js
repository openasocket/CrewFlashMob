'use strict';
/**
 * Zero-dependency Turn-Cap Prompt Timer, `default_quit` Policy, On-Disk Audit
 * Checkpointing, and Zero-Redo Audit Resume Engine for CrewFlashMob.
 *
 * - Persists user settings atomically in `$CREW_CONFIG_DIR/turn-cap.json`
 *   (0o600, symlink fail-closed) with `default_quit: true` by default.
 * - On turn-cap exhaustion, notifies the user and runs a bounded countdown
 *   prompt allowing the user to accept a raised cap, specify a custom cap,
 *   or stop & checkpoint. When the timer expires, obeys `default_quit`
 *   (default: stop and persist full context/data to disk).
 * - Persists audit plan + checkpoint state under `.crew/audit/<name>/` and
 *   resumes paused/timed-out audits via `buildAuditResumePlan` without
 *   redoing completed agents or re-reading already-covered files.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_AGENT_TURN_LIMITS } = require('./harness');
const { parseBoard, slugOk } = require('./flashmob');
const { parseCoverageFromBoard, scanAuditTargetFiles } = require('./audit-coverage');
const {
  buildAssignmentId,
  computeOutputRevisionDigest,
  isSoloNoteBody,
  isFailedLaunchBody,
  parseExecutionLinesFromBody,
  computeExecutionAccounting,
} = require('./execution-accounting');
const {
  TURN_CAP_HIT_FORMAT_TEMPLATE,
  parseTurnCapAlertsFromBoard,
} = require('./report-aggregate');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  resolveCrewConfigDir,
} = require('./fs-safe');
const {
  redactBoardText,
  redactGovernancePlanPaths,
} = require('./board-redaction');

const TURN_CAP_SCHEMA_VERSION = 1;
const CHECKPOINT_SCHEMA_VERSION = 1;
const DEFAULT_PROMPT_TIMEOUT_SECONDS = 60;
const MIN_PROMPT_TIMEOUT_SECONDS = 1;
const MAX_PROMPT_TIMEOUT_SECONDS = 600;
const DEFAULT_RAISE_STEP_TURNS = 30;
const MIN_RAISE_STEP_TURNS = 5;
const MAX_RAISE_STEP_TURNS = 100;
const MIN_MAX_CAP_TURNS = 20;
const MAX_MAX_CAP_TURNS = DEFAULT_AGENT_TURN_LIMITS.hardMax; // 500
const MAX_CONFIG_FILE_BYTES = 16 * 1024;
const MAX_PLAN_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CHECKPOINT_FILE_BYTES = 1024 * 1024;
const MAX_BOARD_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CLI_JSON_BYTES = 8192;

const DEFAULT_TURN_CAP_CONFIG = Object.freeze({
  schemaVersion: TURN_CAP_SCHEMA_VERSION,
  default_quit: true,
  promptTimeoutSeconds: DEFAULT_PROMPT_TIMEOUT_SECONDS,
  raiseStepTurns: DEFAULT_RAISE_STEP_TURNS,
  maxCapTurns: MAX_MAX_CAP_TURNS,
});

function hasDotDotSegment(rawPath) {
  return String(rawPath || '')
    .split(/[\\/]+/)
    .some((seg) => seg === '..');
}

function assertSafeRepoRelativePath(cwd, relOrAbsPath, label = 'path') {
  if (typeof relOrAbsPath !== 'string' || !relOrAbsPath.trim() || relOrAbsPath.includes('\0')) {
    throw new Error(`Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmed = relOrAbsPath.trim();
  if (hasDotDotSegment(trimmed)) {
    throw new Error(`Refusing path traversal ("..") in ${label}: ${trimmed}`);
  }
  const resolvedCwd = path.resolve(cwd);
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedCwd, trimmed);
  const rel = path.relative(resolvedCwd, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing ${label} outside workspace root: ${trimmed}`);
  }
  assertNoAncestorSymlinks(abs, label, resolvedCwd);
  assertNotSymlinkIfExists(abs, label);
  return { abs, rel: rel.replace(/\\/g, '/') };
}

function parseBoolOption(raw, label) {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  throw new Error(`Invalid ${label} "${raw}": expected true or false`);
}

function parseBoundedInt(raw, min, max, label) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Invalid ${label} "${raw}": expected integer between ${min} and ${max}`);
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${label} "${raw}": expected integer between ${min} and ${max}`);
  }
  return n;
}

function resolveTurnCapConfigPath(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  const cfgPath = path.join(cfgDir, 'turn-cap.json');
  assertNoAncestorSymlinks(cfgPath, 'turn-cap.json');
  assertNotSymlinkIfExists(cfgPath, 'turn-cap.json');
  return { cfgDir, cfgPath };
}

function normalizeTurnCapConfig(raw, env = process.env) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const cfg = {
    schemaVersion: TURN_CAP_SCHEMA_VERSION,
    default_quit: typeof obj.default_quit === 'boolean' ? obj.default_quit : DEFAULT_TURN_CAP_CONFIG.default_quit,
    promptTimeoutSeconds:
      Number.isInteger(obj.promptTimeoutSeconds) &&
      obj.promptTimeoutSeconds >= MIN_PROMPT_TIMEOUT_SECONDS &&
      obj.promptTimeoutSeconds <= MAX_PROMPT_TIMEOUT_SECONDS
        ? obj.promptTimeoutSeconds
        : DEFAULT_TURN_CAP_CONFIG.promptTimeoutSeconds,
    raiseStepTurns:
      Number.isInteger(obj.raiseStepTurns) &&
      obj.raiseStepTurns >= MIN_RAISE_STEP_TURNS &&
      obj.raiseStepTurns <= MAX_RAISE_STEP_TURNS
        ? obj.raiseStepTurns
        : DEFAULT_TURN_CAP_CONFIG.raiseStepTurns,
    maxCapTurns:
      Number.isInteger(obj.maxCapTurns) &&
      obj.maxCapTurns >= MIN_MAX_CAP_TURNS &&
      obj.maxCapTurns <= MAX_MAX_CAP_TURNS
        ? obj.maxCapTurns
        : DEFAULT_TURN_CAP_CONFIG.maxCapTurns,
  };

  if (env && typeof env === 'object') {
    if (env.CREW_TURN_CAP_DEFAULT_QUIT !== undefined && String(env.CREW_TURN_CAP_DEFAULT_QUIT).trim() !== '') {
      try {
        cfg.default_quit = parseBoolOption(env.CREW_TURN_CAP_DEFAULT_QUIT, 'CREW_TURN_CAP_DEFAULT_QUIT');
      } catch {
        // Ignore invalid env override and keep persisted/default setting
      }
    }
    if (env.CREW_TURN_CAP_TIMEOUT_SEC !== undefined && String(env.CREW_TURN_CAP_TIMEOUT_SEC).trim() !== '') {
      try {
        cfg.promptTimeoutSeconds = parseBoundedInt(
          env.CREW_TURN_CAP_TIMEOUT_SEC,
          MIN_PROMPT_TIMEOUT_SECONDS,
          MAX_PROMPT_TIMEOUT_SECONDS,
          'CREW_TURN_CAP_TIMEOUT_SEC'
        );
      } catch {
        // Ignore invalid env override
      }
    }
    if (env.CREW_TURN_CAP_RAISE_STEP !== undefined && String(env.CREW_TURN_CAP_RAISE_STEP).trim() !== '') {
      try {
        cfg.raiseStepTurns = parseBoundedInt(
          env.CREW_TURN_CAP_RAISE_STEP,
          MIN_RAISE_STEP_TURNS,
          MAX_RAISE_STEP_TURNS,
          'CREW_TURN_CAP_RAISE_STEP'
        );
      } catch {
        // Ignore invalid env override
      }
    }
  }

  return cfg;
}

function readTurnCapConfig(env = process.env) {
  const { cfgPath } = resolveTurnCapConfigPath(env);
  if (!fs.existsSync(cfgPath)) {
    return normalizeTurnCapConfig({}, env);
  }
  const raw = readRegularFileBounded(cfgPath, MAX_CONFIG_FILE_BYTES, 'turn-cap.json');
  let parsed = {};
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = {};
  }
  return normalizeTurnCapConfig(parsed, env);
}

function updateTurnCapConfig(updates = {}, env = process.env) {
  const { cfgDir, cfgPath } = resolveTurnCapConfigPath(env);
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  return withExclusiveLock(
    cfgPath,
    () => {
      const existing = fs.existsSync(cfgPath)
        ? (() => {
            try {
              return JSON.parse(readRegularFileBounded(cfgPath, MAX_CONFIG_FILE_BYTES, 'turn-cap.json'));
            } catch {
              return {};
            }
          })()
        : {};
      const next = normalizeTurnCapConfig(existing, {});
      if (updates.default_quit !== undefined) {
        next.default_quit = parseBoolOption(updates.default_quit, '--default-quit');
      }
      if (updates.promptTimeoutSeconds !== undefined) {
        next.promptTimeoutSeconds = parseBoundedInt(
          updates.promptTimeoutSeconds,
          MIN_PROMPT_TIMEOUT_SECONDS,
          MAX_PROMPT_TIMEOUT_SECONDS,
          '--timeout'
        );
      }
      if (updates.raiseStepTurns !== undefined) {
        next.raiseStepTurns = parseBoundedInt(
          updates.raiseStepTurns,
          MIN_RAISE_STEP_TURNS,
          MAX_RAISE_STEP_TURNS,
          '--raise-step'
        );
      }
      if (updates.maxCapTurns !== undefined) {
        next.maxCapTurns = parseBoundedInt(
          updates.maxCapTurns,
          MIN_MAX_CAP_TURNS,
          MAX_MAX_CAP_TURNS,
          '--max-cap'
        );
      }
      writeAtomicNoFollow(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'turn-cap.json', 0o600);
      return {
        config: normalizeTurnCapConfig(next, env),
        configPath: '$CREW_CONFIG_DIR/turn-cap.json',
      };
    },
    { label: 'turn-cap.json', stopDir: cfgDir }
  );
}

function computeSuggestedNextMaxTurns(currentLimit, config) {
  const cfg = config || DEFAULT_TURN_CAP_CONFIG;
  const baseLimit = Number.isInteger(currentLimit) && currentLimit >= 10
    ? currentLimit
    : DEFAULT_AGENT_TURN_LIMITS.audit;
  return Math.min(cfg.maxCapTurns, Math.max(baseLimit + cfg.raiseStepTurns, baseLimit + 1));
}

function parsePromptAnswer(rawAnswer, { currentLimit, suggestedMaxTurns, maxCapTurns }) {
  const trimmed = String(rawAnswer ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) return null;
  if (lower === 'y' || lower === 'yes' || lower === 'accept' || lower === 'raise' || lower === 'continue') {
    return {
      decision: 'raise',
      newMaxTurns: suggestedMaxTurns,
      timedOut: false,
      reason: 'user_accepted_raise',
    };
  }
  if (lower === 'n' || lower === 'no' || lower === 'q' || lower === 'quit' || lower === 'stop' || lower === 'exit') {
    return {
      decision: 'stop',
      newMaxTurns: null,
      timedOut: false,
      reason: 'user_stopped',
    };
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    if (num >= 10 && num <= maxCapTurns) {
      if (Number.isInteger(currentLimit) && num <= currentLimit) {
        return {
          invalid: true,
          error: `Custom cap ${num} must be greater than current limit ${currentLimit} (up to ${maxCapTurns}).`,
        };
      }
      return {
        decision: 'raise',
        newMaxTurns: num,
        timedOut: false,
        reason: 'user_custom_cap',
      };
    }
    return {
      invalid: true,
      error: `Custom cap ${num} is out of range (expected ${Math.max(10, (currentLimit || 0) + 1)}..${maxCapTurns}).`,
    };
  }
  return {
    invalid: true,
    error: `Unrecognized response "${trimmed}". Enter y (accept ${suggestedMaxTurns}), a number (${Math.max(10, (currentLimit || 0) + 1)}..${maxCapTurns}), or n/q (stop & checkpoint).`,
  };
}

/**
 * Timed user prompt when an agent hits its turn cap.
 *
 * - Displays an immediate turn-cap notification and countdown timer.
 * - Accepts `y`/`yes` (accept suggested raised cap), `<number>` (custom cap),
 *   or `n`/`q`/`stop` (stop and checkpoint to disk).
 * - When the timer expires (or input closes in non-interactive mode), applies
 *   `config.default_quit` (defaults to `true` => stop & checkpoint).
 */
async function promptTurnCapDecision(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const config = opts.config ? normalizeTurnCapConfig(opts.config, {}) : readTurnCapConfig(env);
  const handle = String(opts.handle || 'agent').trim();
  const currentLimit = Number.isInteger(opts.currentLimit) && opts.currentLimit >= 10
    ? opts.currentLimit
    : DEFAULT_AGENT_TURN_LIMITS.audit;
  const currentTurns = Number.isInteger(opts.currentTurns) && opts.currentTurns >= 0
    ? opts.currentTurns
    : currentLimit;
  const remaining = typeof opts.remaining === 'string' && opts.remaining.trim()
    ? opts.remaining.trim()
    : null;
  const suggestedMaxTurns =
    Number.isInteger(opts.suggestedMaxTurns) &&
    opts.suggestedMaxTurns > currentLimit &&
    opts.suggestedMaxTurns <= config.maxCapTurns
      ? opts.suggestedMaxTurns
      : computeSuggestedNextMaxTurns(currentLimit, config);
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : config.promptTimeoutSeconds * 1000;
  const timeoutSecDisplay =
    timeoutMs >= 1000 ? `${Math.ceil(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
  const output = opts.output !== undefined ? opts.output : process.stderr;
  const input = opts.input !== undefined ? opts.input : process.stdin;

  const writeOut = (text) => {
    if (output && typeof output.write === 'function') {
      output.write(text);
    }
  };

  const applyTimeoutPolicy = (timedOut) => {
    if (config.default_quit) {
      return {
        decision: 'stop',
        newMaxTurns: null,
        timedOut,
        default_quit: true,
        currentLimit,
        suggestedMaxTurns,
        reason: timedOut ? 'timeout_default_quit' : 'noninteractive_default_quit',
      };
    }
    return {
      decision: 'raise',
      newMaxTurns: suggestedMaxTurns,
      timedOut,
      default_quit: false,
      currentLimit,
      suggestedMaxTurns,
      reason: timedOut ? 'timeout_auto_raise' : 'noninteractive_auto_raise',
    };
  };

  if (opts.answer !== undefined && opts.answer !== null && String(opts.answer).trim() !== '') {
    const parsed = parsePromptAnswer(opts.answer, {
      currentLimit,
      suggestedMaxTurns,
      maxCapTurns: config.maxCapTurns,
    });
    if (parsed && !parsed.invalid) {
      return {
        ...parsed,
        default_quit: config.default_quit,
        currentLimit,
        suggestedMaxTurns,
      };
    }
    throw new Error((parsed && parsed.error) || `Invalid --answer "${opts.answer}"`);
  }

  const timeoutActionLabel = config.default_quit
    ? `auto-stop & checkpoint in ${timeoutSecDisplay} (default_quit=true)`
    : `auto-raise to ${suggestedMaxTurns} in ${timeoutSecDisplay} (default_quit=false)`;
  writeOut(
    `\n⚠ TURN CAP ALERT: @${handle} reached ${currentTurns}/${currentLimit} turns` +
      `${remaining ? ` (remaining: ${remaining})` : ''}.\n` +
      `  Options: [y] accept raised cap (${suggestedMaxTurns}) | [<number>] set custom cap (${Math.min(currentLimit + 1, config.maxCapTurns)}..${config.maxCapTurns}) | [n/q] stop & checkpoint\n` +
      `  Timer: ${timeoutActionLabel}\n` +
      `> `
  );

  const isEnvFlagTruthy = (raw) => {
    if (raw === undefined || raw === null) return false;
    const s = String(raw).trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  };
  const envNonInteractive = Boolean(
    env &&
      typeof env === 'object' &&
      (isEnvFlagTruthy(env.CREW_AUTORUN) || isEnvFlagTruthy(env.CREW_NON_INTERACTIVE))
  );
  const isPipedProcessStdin = input === process.stdin && !process.stdin.isTTY;

  if (
    opts.nonInteractive === true ||
    envNonInteractive ||
    isPipedProcessStdin ||
    !input ||
    typeof input.on !== 'function' ||
    input.readableEnded
  ) {
    const res = applyTimeoutPolicy(false);
    const modeLabel = isEnvFlagTruthy(env && env.CREW_AUTORUN)
      ? 'Unattended autorun mode (CREW_AUTORUN=1)'
      : isPipedProcessStdin
        ? 'Non-TTY stdin detected'
        : 'Non-interactive mode';
    writeOut(`\n[turn-cap] ${modeLabel} -> ${res.decision === 'stop' ? 'stopping & checkpointing (default_quit=true)' : `auto-raising cap to ${res.newMaxTurns}`}.\n`);
    return res;
  }

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      if (typeof input.pause === 'function') {
        try {
          input.pause();
        } catch {
          // Ignore stream pause errors
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      const res = applyTimeoutPolicy(true);
      writeOut(
        `\n[turn-cap] Prompt timer expired (${timeoutSecDisplay}) -> ` +
          `${res.decision === 'stop' ? 'stopping & checkpointing audit (default_quit=true)' : `auto-raising turn cap to ${res.newMaxTurns} (default_quit=false)`}.\n`
      );
      finish(res);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      // Keep event loop alive during interactive prompt unless explicitly unref'd
    }

    const processLine = (line) => {
      const parsed = parsePromptAnswer(line, {
        currentLimit,
        suggestedMaxTurns,
        maxCapTurns: config.maxCapTurns,
      });
      if (!parsed) {
        writeOut(`> `);
        return;
      }
      if (parsed.invalid) {
        writeOut(`${parsed.error}\n> `);
        return;
      }
      finish({
        ...parsed,
        default_quit: config.default_quit,
        currentLimit,
        suggestedMaxTurns,
      });
    };

    const onData = (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1 && !settled) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        processLine(line);
        nl = buffer.indexOf('\n');
      }
    };

    const onEnd = () => {
      if (buffer.trim()) {
        processLine(buffer.replace(/\r$/, ''));
      }
      if (!settled) {
        const res = applyTimeoutPolicy(false);
        writeOut(`\n[turn-cap] Input closed -> ${res.decision === 'stop' ? 'stopping & checkpointing (default_quit=true)' : `auto-raising cap to ${res.newMaxTurns}`}.\n`);
        finish(res);
      }
    };

    const onError = () => {
      finish(applyTimeoutPolicy(false));
    };

    if (typeof input.resume === 'function') {
      input.resume();
    }
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
  });
}

function resolveAuditDiskPaths(cwd, auditName) {
  const cleanName = String(auditName || '').trim().toLowerCase();
  if (!slugOk(cleanName)) {
    throw new Error(`Invalid audit name '${auditName}': must be a lowercase slug`);
  }
  const resolvedCwd = path.resolve(cwd);
  const auditDir = assertSafeRepoRelativePath(resolvedCwd, `.crew/audit/${cleanName}`, 'audit directory');
  const planPath = assertSafeRepoRelativePath(resolvedCwd, `.crew/audit/${cleanName}/plan.json`, 'audit plan file');
  const checkpointPath = assertSafeRepoRelativePath(
    resolvedCwd,
    `.crew/audit/${cleanName}/checkpoint.json`,
    'audit checkpoint file'
  );
  const dossierCachePath = assertSafeRepoRelativePath(
    resolvedCwd,
    `.crew/audit/${cleanName}/dossiers/index.json`,
    'audit dossier cache'
  );
  return {
    resolvedCwd,
    name: cleanName,
    auditDir,
    planPath,
    checkpointPath,
    dossierCachePath,
  };
}

function extractWaveMembers(wave) {
  if (!wave || typeof wave !== 'object') return [];
  const raw = Array.isArray(wave.members) && wave.members.length > 0
    ? wave.members
    : wave.plan && Array.isArray(wave.plan.members)
      ? wave.plan.members
      : [];
  return raw.filter((m) => m && m.kind !== 'monitor');
}

function mergeCoveredIntervals(intervalList) {
  const valid = (Array.isArray(intervalList) ? intervalList : [])
    .filter((iv) => iv && Number.isInteger(iv.start) && Number.isInteger(iv.end) && iv.start >= 1 && iv.end >= iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const iv of valid) {
    if (merged.length === 0 || iv.start > merged[merged.length - 1].end + 1) {
      merged.push({ start: iv.start, end: iv.end });
    } else if (iv.end > merged[merged.length - 1].end) {
      merged[merged.length - 1].end = iv.end;
    }
  }
  return merged;
}

function extractCoverageEntryRangeSpec(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.isFullFile === true) return 'all';
  if (
    Number.isInteger(entry.lineStart) &&
    Number.isInteger(entry.lineEnd) &&
    entry.lineStart >= 1 &&
    entry.lineEnd >= entry.lineStart
  ) {
    return `${entry.lineStart}-${entry.lineEnd}`;
  }
  const raw =
    typeof entry.lines === 'string' && entry.lines.trim()
      ? entry.lines.trim()
      : typeof entry.linesSpec === 'string' && entry.linesSpec.trim()
        ? entry.linesSpec.trim()
        : '';
  return raw || null;
}

function isFileRecordFullyCovered(rec, expectedLines = null) {
  if (!rec) return false;
  if (rec.all === true) return true;
  if (Number.isInteger(expectedLines) && expectedLines >= 1 && Array.isArray(rec.intervals) && rec.intervals.length > 0) {
    return rec.intervals.some((iv) => iv.start <= 1 && iv.end >= expectedLines);
  }
  return false;
}

function isTargetCoveredByMap(targetSpec, coveredMap, resolvedCwd = null, excludedFiles = null) {
  const raw = String(targetSpec || '').trim();
  if (!raw) return false;
  const colonIdx = raw.lastIndexOf(':');
  let filePath = raw;
  let rangeStart = null;
  let rangeEnd = null;
  if (colonIdx > 0) {
    const suffix = raw.slice(colonIdx + 1);
    const m = /^(\d+)-(\d+)$/.exec(suffix);
    if (m) {
      filePath = raw.slice(0, colonIdx);
      rangeStart = Number(m[1]);
      rangeEnd = Number(m[2]);
    }
  }
  const norm = filePath.replace(/^\.\/+/, '').replace(/\\/g, '/');
  if (excludedFiles && excludedFiles.has(norm)) return true;
  const rec = coveredMap.get(norm);
  if (!rec) return false;
  if (rec.all === true) return true;
  if (rangeStart !== null && rangeEnd !== null) {
    return rec.intervals.some((iv) => iv.start <= rangeStart && iv.end >= rangeEnd);
  }
  if (resolvedCwd && Array.isArray(rec.intervals) && rec.intervals.length > 0) {
    try {
      const abs = path.resolve(resolvedCwd, norm);
      if (abs.startsWith(`${resolvedCwd}${path.sep}`) && fs.existsSync(abs)) {
        const st = fs.lstatSync(abs);
        if (st.isFile() && !st.isSymbolicLink() && st.size <= 4 * 1024 * 1024) {
          const text = fs.readFileSync(abs, 'utf8');
          const totalLines = text.length === 0 ? 1 : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
          return isFileRecordFullyCovered(rec, totalLines);
        }
      }
    } catch {
      // Fail closed on unreadable files
    }
  }
  return false;
}

function stripTrailingSlashes(raw) {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

function resolveDirectoryTargetInventory(dirSpec, resolvedCwd, { dirScanCache = null, auditArtifactRels = null } = {}) {
  const norm = stripTrailingSlashes(String(dirSpec || '').trim().replace(/^\.\/+/, '').replace(/\\/g, '/')) || '.';
  const cacheKey = norm;
  let scan = dirScanCache ? dirScanCache.get(cacheKey) : null;
  if (!scan) {
    try {
      const targetAbs = norm === '.' ? resolvedCwd : path.resolve(resolvedCwd, norm);
      if (norm !== '.' && targetAbs !== resolvedCwd && !targetAbs.startsWith(`${resolvedCwd}${path.sep}`)) {
        return { ok: false, reason: 'path_outside_workspace', files: [] };
      }
      if (!fs.existsSync(targetAbs)) {
        return { ok: false, reason: 'missing_directory', files: [] };
      }
      const st = fs.lstatSync(targetAbs);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: 'not_regular_directory', files: [] };
      }
      scan = scanAuditTargetFiles(resolvedCwd, [norm]);
      if (dirScanCache) dirScanCache.set(cacheKey, scan);
    } catch {
      return { ok: false, reason: 'scan_failed', files: [] };
    }
  }
  if (!scan || scan.truncated === true) {
    return { ok: false, reason: 'truncated_or_ambiguous_inventory', files: [] };
  }
  const prefix = norm === '.' ? '' : `${norm}/`;
  const scopedFiles = (Array.isArray(scan.files) ? scan.files : []).filter((f) => {
    if (!f || typeof f.relPath !== 'string' || !f.relPath) return false;
    if (norm !== '.' && f.relPath !== norm && !f.relPath.startsWith(prefix)) return false;
    if (auditArtifactRels && auditArtifactRels.has(f.relPath)) return false;
    return true;
  });
  return { ok: true, files: scopedFiles };
}

function evaluateWorkerOwnsCoverage(member, coveredMap, resolvedCwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const excludedFiles = opts.excludedFiles instanceof Set ? opts.excludedFiles : new Set();
  const auditArtifactRels = opts.auditArtifactRels instanceof Set ? opts.auditArtifactRels : new Set();
  const dirScanCache = opts.dirScanCache instanceof Map ? opts.dirScanCache : new Map();

  const rawTargets =
    Array.isArray(member && member.shardTargets) && member.shardTargets.length > 0
      ? member.shardTargets
      : Array.isArray(member && member.coverageScope) && member.coverageScope.length > 0
        ? member.coverageScope
        : Array.isArray(member && member.owns)
          ? member.owns
          : [];
  const owns = rawTargets.filter((s) => typeof s === 'string' && s.trim());
  if (owns.length === 0) {
    return { satisfied: true, uncoveredTargets: [], ambiguous: false };
  }

  const uncoveredTargets = [];
  let ambiguous = false;

  for (const spec of owns) {
    const raw = spec.trim();
    if (raw.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
      ambiguous = true;
      uncoveredTargets.push(raw);
      continue;
    }
    const colonIdx = raw.lastIndexOf(':');
    const hasRange = colonIdx > 0 && /^\d+-\d+$/.test(raw.slice(colonIdx + 1));
    const filePart = stripTrailingSlashes(
      (hasRange ? raw.slice(0, colonIdx) : raw)
        .replace(/^\.\/+/, '')
        .replace(/\\/g, '/')
    );

    let isDirTarget = !filePart || filePart === '.';
    if (!isDirTarget) {
      try {
        const abs = path.resolve(resolvedCwd, filePart);
        if (abs !== resolvedCwd && !abs.startsWith(`${resolvedCwd}${path.sep}`)) {
          ambiguous = true;
          uncoveredTargets.push(raw);
          continue;
        }
        if (fs.existsSync(abs)) {
          const st = fs.lstatSync(abs);
          if (st.isSymbolicLink()) {
            ambiguous = true;
            uncoveredTargets.push(raw);
            continue;
          }
          isDirTarget = st.isDirectory();
        }
      } catch {
        ambiguous = true;
        uncoveredTargets.push(raw);
        continue;
      }
    }

    if (isDirTarget) {
      if (hasRange) {
        ambiguous = true;
        uncoveredTargets.push(raw);
        continue;
      }
      const inv = resolveDirectoryTargetInventory(filePart || '.', resolvedCwd, {
        dirScanCache,
        auditArtifactRels,
      });
      if (!inv.ok) {
        ambiguous = true;
        uncoveredTargets.push(raw);
        continue;
      }
      const eligible = inv.files.filter((f) => !excludedFiles.has(f.relPath));
      if (inv.files.length === 0) {
        // Directory has zero eligible files on disk -> ambiguous/empty scope stays pending
        ambiguous = true;
        uncoveredTargets.push(raw);
        continue;
      }
      for (const f of eligible) {
        const rec = coveredMap ? coveredMap.get(f.relPath) : null;
        if (!isFileRecordFullyCovered(rec, Math.max(1, Number(f.lines) || 1))) {
          uncoveredTargets.push(f.relPath);
        }
      }
      continue;
    }

    if (!isTargetCoveredByMap(raw, coveredMap || new Map(), resolvedCwd, excludedFiles)) {
      uncoveredTargets.push(raw);
    }
  }

  return {
    satisfied: !ambiguous && uncoveredTargets.length === 0,
    uncoveredTargets: [...new Set(uncoveredTargets)],
    ambiguous,
  };
}

function isWorkerOwnsCoverageSatisfied(member, coveredMap, resolvedCwd, options = {}) {
  return evaluateWorkerOwnsCoverage(member, coveredMap, resolvedCwd, options).satisfied;
}

function computePlanScopeDigest(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const waves = Array.isArray(plan.waves)
    ? plan.waves
    : plan.stage1 && Array.isArray(plan.stage1.waves)
      ? plan.stage1.waves
      : [];
  const canonical = {
    name: plan.name || null,
    architecture: plan.architecture || null,
    target: plan.target || null,
    waves: waves.map((w, idx) => ({
      stage: w && w.stage !== undefined ? w.stage : 0,
      wave: w && w.wave !== undefined ? w.wave : idx + 1,
      flashmob: (w && w.flashmob) || null,
      boardPath: (w && w.boardPath) || null,
      members: extractWaveMembers(w).map((m) => ({
        assignmentId: m.assignmentId || null,
        handle: m.handle || null,
        kind: m.kind || 'worker',
        checks: Array.isArray(m.checks) ? [...m.checks].sort() : [],
        owns: Array.isArray(m.owns) ? [...m.owns].sort() : [],
        ...(Array.isArray(m.coverageScope) && m.coverageScope.length > 0
          ? { coverageScope: [...m.coverageScope].sort() }
          : {}),
      })),
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 16);
}

function getEffectivePlanWaves(plan) {
  if (!plan || typeof plan !== 'object') return [];
  if (Array.isArray(plan.waves) && plan.waves.length > 0) return plan.waves;
  if (plan.stage1 && Array.isArray(plan.stage1.waves) && plan.stage1.waves.length > 0) {
    return plan.stage1.waves;
  }
  return [];
}

function inspectAuditDiskProgress({ cwd, plan, boardPaths = [], planPath = null, checkpointPath = null }) {
  const resolvedCwd = path.resolve(cwd);
  const waves = getEffectivePlanWaves(plan);
  const auditId = (plan && (plan.auditId || plan.name)) || 'audit';
  const planRevision = (plan && (plan.planRevision || plan.planVersion)) || 'r1';
  const planDigest = computePlanScopeDigest(plan);
  const candidateBoardRels = [];
  const seenBoards = new Set();
  const pushBoardRel = (bp) => {
    if (typeof bp !== 'string' || !bp.trim()) return;
    const safe = assertSafeRepoRelativePath(resolvedCwd, bp.trim(), 'audit board file');
    if (!seenBoards.has(safe.rel)) {
      seenBoards.add(safe.rel);
      candidateBoardRels.push(safe);
    }
  };
  for (const w of waves) {
    if (w && w.boardPath) pushBoardRel(w.boardPath);
  }
  for (const bp of Array.isArray(boardPaths) ? boardPaths : []) {
    pushBoardRel(bp);
  }

  // Board-scoped indices (NEVER collapse cross-wave handles globally!)
  const boardDataByRel = new Map();
  const boardRelsByFlashmob = new Map();
  const turnCapByHandle = new Map(); // Legacy convenience map (last-seen)
  const coveredByHandle = new Map(); // Legacy convenience map
  const globalCovered = new Map(); // file -> { all, intervals }
  const globalExcluded = new Set();
  const existingBoards = [];
  const parsedBoardsForAccounting = [];
  const allTurnCapHits = [];
  let totalFindingsOnDisk = 0;
  let anyStructuredExecutionReceiptOnDisk = false;
  const dirScanCache = new Map();

  // Audit metadata/board artifacts on disk (excluded when scanning `.` for eligible target files)
  const auditArtifactRels = new Set(candidateBoardRels.map((b) => b.rel));
  for (const candidateRel of [
    planPath,
    checkpointPath,
    plan && typeof plan.planPath === 'string' ? plan.planPath : null,
    plan && typeof plan.checkpointPath === 'string' ? plan.checkpointPath : null,
  ]) {
    if (typeof candidateRel === 'string' && candidateRel.trim()) {
      try {
        auditArtifactRels.add(assertSafeRepoRelativePath(resolvedCwd, candidateRel.trim(), 'audit artifact').rel);
      } catch {
        // Ignore invalid optional path
      }
    }
  }

  // Explicit plan-level exclusions (honored alongside board `mode=excluded` records)
  const planExcludedFiles = new Set();
  const rawPlanExclusions = [
    ...(Array.isArray(plan && plan.excludedFiles) ? plan.excludedFiles : []),
    ...(Array.isArray(plan && plan.exclusions) ? plan.exclusions : []),
  ];
  for (const ex of rawPlanExclusions) {
    if (typeof ex === 'string' && ex.trim()) {
      planExcludedFiles.add(ex.trim().replace(/^\.\/+/, '').replace(/\\/g, '/'));
    }
  }

  const recordCoverage = (map, file, linesSpec) => {
    const norm = String(file || '').trim().replace(/^\.\/+/, '').replace(/\\/g, '/');
    if (!norm || !linesSpec) return;
    const rawSpec = String(linesSpec).trim().toLowerCase();
    if (!rawSpec) return;
    let rec = map.get(norm);
    const ensureRec = () => {
      if (!rec) {
        rec = { all: false, intervals: [] };
        map.set(norm, rec);
      }
      return rec;
    };
    if (rawSpec === 'all') {
      ensureRec().all = true;
      return;
    }
    const parts = rawSpec.split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const mRange = /^(\d+)-(\d+)$/.exec(part);
      if (mRange) {
        const start = Number(mRange[1]);
        const end = Number(mRange[2]);
        if (start >= 1 && end >= start) {
          const r = ensureRec();
          r.intervals.push({ start, end });
          r.intervals = mergeCoveredIntervals(r.intervals);
        }
        continue;
      }
      const mSingle = /^(\d+)$/.exec(part);
      if (mSingle) {
        const lineNum = Number(mSingle[1]);
        if (lineNum >= 1) {
          const r = ensureRec();
          r.intervals.push({ start: lineNum, end: lineNum });
          r.intervals = mergeCoveredIntervals(r.intervals);
        }
      }
    }
  };

  for (const bInfo of candidateBoardRels) {
    if (!fs.existsSync(bInfo.abs)) continue;
    const rawBoard = readRegularFileBounded(bInfo.abs, MAX_BOARD_FILE_BYTES, bInfo.rel, resolvedCwd);
    existingBoards.push(bInfo.rel);

    let parsed;
    try {
      parsed = parseBoard(rawBoard);
    } catch {
      continue;
    }
    parsedBoardsForAccounting.push(parsed);

    const boardPostsByHandle = new Map();
    const boardTurnCapByHandle = new Map();
    const boardCoveredByHandle = new Map();
    const boardExcludedByHandle = new Map();

    const alerts = parseTurnCapAlertsFromBoard(rawBoard, bInfo.rel);
    for (const alert of alerts) {
      allTurnCapHits.push(alert);
      const prevBoard = boardTurnCapByHandle.get(alert.handle);
      if (!prevBoard || (alert.postNumber || 0) >= (prevBoard.postNumber || 0)) {
        boardTurnCapByHandle.set(alert.handle, alert);
      }
      const prev = turnCapByHandle.get(alert.handle);
      if (!prev || (alert.postNumber || 0) >= (prev.postNumber || 0)) {
        turnCapByHandle.set(alert.handle, alert);
      }
    }

    const covEntries = parseCoverageFromBoard(rawBoard, { cwd: resolvedCwd });
    for (const entry of covEntries) {
      const normFile = String((entry && entry.file) || '').trim().replace(/^\.\/+/, '').replace(/\\/g, '/');
      if (!normFile) continue;
      if (entry.mode === 'excluded') {
        globalExcluded.add(normFile);
        if (entry.handle) {
          if (!boardExcludedByHandle.has(entry.handle)) boardExcludedByHandle.set(entry.handle, new Set());
          boardExcludedByHandle.get(entry.handle).add(normFile);
        }
        continue;
      }
      if (entry.mode !== 'full') continue;
      const rangeSpec = extractCoverageEntryRangeSpec(entry);
      if (!rangeSpec) continue;
      recordCoverage(globalCovered, normFile, rangeSpec);
      if (entry.handle) {
        if (!boardCoveredByHandle.has(entry.handle)) boardCoveredByHandle.set(entry.handle, new Map());
        recordCoverage(boardCoveredByHandle.get(entry.handle), normFile, rangeSpec);
        if (!coveredByHandle.has(entry.handle)) coveredByHandle.set(entry.handle, new Map());
        recordCoverage(coveredByHandle.get(entry.handle), normFile, rangeSpec);
      }
    }

    for (const post of parsed.posts || []) {
      if (!post || post.number <= 1 || post.from === 'coordinator') continue;
      const body = String(post.body || '');
      const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const hasFinding = lines.some((l) => /^FINDING\s*\|/i.test(l));
      const hasNoFindings = lines.some((l) => /\bNO_FINDINGS\b/i.test(l));
      const hasBaseline = lines.some((l) => /^BASELINE_CHECK\s*\|/i.test(l));
      const hasDossier = lines.some((l) => /^DOSSIER\s*\|/i.test(l));
      const hasVerify = lines.some((l) => /^VERIFY_FINDING\s*\|/i.test(l));
      const hasAffirmativeVerdict =
        lines.some((l) => /\b(APPROVED|PASS|PASSED|LGTM|VERIFIED|ACCEPT|ACCEPTED)\b/i.test(l)) &&
        !lines.some((l) => /\b(REJECT|REJECTED|CHANGES_REQUESTED|NEEDS_CHANGES|BLOCKED|FAIL|FAILED)\b/i.test(l));
      const hasRejectVerdict = lines.some((l) =>
        /\b(REJECT|REJECTED|CHANGES_REQUESTED|NEEDS_CHANGES|BLOCKED|FAIL|FAILED)\b/i.test(l)
      );
      const hasTurnCap = lines.some((l) => l.startsWith('TURN_CAP_HIT'));
      const soloNote = isSoloNoteBody(body);
      const failedLaunch = isFailedLaunchBody(body);
      const outputDigest = computeOutputRevisionDigest(body);
      const execLines = parseExecutionLinesFromBody(body, {
        flashmob: parsed.flashmob,
        boardPath: bInfo.rel,
        from: post.from,
        postNumber: post.number,
      });
      if (execLines.length > 0) {
        anyStructuredExecutionReceiptOnDisk = true;
      }
      const hasIndependentCompletion =
        !soloNote &&
        !failedLaunch &&
        (execLines.length === 0
          ? hasFinding || hasNoFindings || hasBaseline || hasDossier || hasVerify || hasAffirmativeVerdict
          : execLines.some((r) => r.status === 'completed' && r.independent && Boolean(r.hostRunId)));
      if (hasFinding) {
        totalFindingsOnDisk += lines.filter((l) => /^FINDING\s*\|/i.test(l)).length;
      }
      const primaryExec =
        execLines.find((r) => r.status === 'completed' && r.independent && Boolean(r.hostRunId)) ||
        execLines[0] ||
        null;
      const list = boardPostsByHandle.get(post.from) || [];
      list.push({
        boardPath: bInfo.rel,
        flashmob: parsed.flashmob || null,
        postNumber: post.number,
        hasSubstantiveOutput: hasIndependentCompletion,
        hasAffirmativeVerdict,
        hasRejectVerdict,
        hasTurnCap,
        soloNote,
        failedLaunch,
        outputDigest: (primaryExec && primaryExec.outputDigest) || outputDigest,
        verifiedOutputDigest: (primaryExec && primaryExec.verifiedOutputDigest) || null,
        assignmentId: (primaryExec && primaryExec.assignmentId) || null,
        hostRunId: (primaryExec && primaryExec.hostRunId) || null,
        verdict: (primaryExec && primaryExec.verdict) || null,
        verifierFor: (primaryExec && primaryExec.verifierFor) || null,
        execLines,
      });
      boardPostsByHandle.set(post.from, list);
    }

    boardDataByRel.set(bInfo.rel, {
      rel: bInfo.rel,
      flashmob: parsed.flashmob || null,
      postsByHandle: boardPostsByHandle,
      turnCapByHandle: boardTurnCapByHandle,
      coveredByHandle: boardCoveredByHandle,
      excludedByHandle: boardExcludedByHandle,
    });
    if (parsed.flashmob) {
      const relList = boardRelsByFlashmob.get(parsed.flashmob) || [];
      relList.push(bInfo.rel);
      boardRelsByFlashmob.set(parsed.flashmob, relList);
    }
  }

  const resolveBoardDataForWave = (wave) => {
    if (wave && typeof wave.boardPath === 'string' && wave.boardPath.trim()) {
      const normRel = assertSafeRepoRelativePath(resolvedCwd, wave.boardPath.trim(), 'audit board file').rel;
      return { boardData: boardDataByRel.get(normRel) || null, ambiguous: false, boardRel: normRel };
    }
    if (wave && typeof wave.flashmob === 'string' && wave.flashmob.trim()) {
      const matchedRels = boardRelsByFlashmob.get(wave.flashmob.trim()) || [];
      if (matchedRels.length === 1) {
        return { boardData: boardDataByRel.get(matchedRels[0]) || null, ambiguous: false, boardRel: matchedRels[0] };
      }
      if (matchedRels.length > 1) {
        return { boardData: null, ambiguous: true, boardRel: null };
      }
    }
    return { boardData: null, ambiguous: false, boardRel: null };
  };

  const completedAssignments = [];
  const partialAssignments = [];
  const pendingAssignments = [];
  const invalidatedVerifications = [];
  const turnCapByAssignmentId = new Map();
  const coveredByAssignmentId = new Map();
  const excludedByAssignmentId = new Map();
  const assignmentStateById = new Map();
  const soloNoteHandles = [];
  const failedLaunchHandles = [];

  const isStrictExecutionPlan = Boolean(
    (plan && String(plan.host || '').trim().toLowerCase() === 'codex') ||
    (plan && String(plan.architecture || '').trim().toLowerCase() === 'funnel') ||
    (plan && plan.requireExecutionReceipts === true) ||
    anyStructuredExecutionReceiptOnDisk
  );

  for (let waveIdx = 0; waveIdx < waves.length; waveIdx += 1) {
    const wave = waves[waveIdx];
    const waveNum = wave && wave.wave !== undefined ? wave.wave : waveIdx + 1;
    const stageNum = wave && wave.stage !== undefined ? wave.stage : 0;
    const { boardData, ambiguous, boardRel } = resolveBoardDataForWave(wave);
    const waveMembers = extractWaveMembers(wave);

    // Pass 1: evaluate workers on THIS wave's board first so verifiers can check worker completion & revision digests
    const workerStateByHandle = new Map();
    const orderedMembers = [
      ...waveMembers.filter((m) => m.kind !== 'verifier'),
      ...waveMembers.filter((m) => m.kind === 'verifier'),
    ];

    for (const member of orderedMembers) {
      const handle = member.handle;
      const kind = member.kind === 'verifier' ? 'verifier' : 'worker';
      const assignmentId = buildAssignmentId({
        assignmentId: member.assignmentId || null,
        auditId,
        planRevision,
        stage: stageNum,
        wave: waveNum,
        flashmob: (wave && wave.flashmob) || null,
        boardPath: boardRel || (wave && wave.boardPath) || null,
        handle,
        kind,
      });

      const rawPosts = !ambiguous && boardData ? (boardData.postsByHandle.get(handle) || []) : [];
      // Filter out posts explicitly bound to a DIFFERENT assignmentId
      const posts = rawPosts.filter((p) => {
        const list = Array.isArray(p.execLines) ? p.execLines : [];
        if (list.length > 0) {
          return list.some((e) => !e.assignmentId || e.assignmentId === assignmentId);
        }
        return !p.assignmentId || p.assignmentId === assignmentId;
      });
      const capHit = !ambiguous && boardData ? (boardData.turnCapByHandle.get(handle) || null) : null;
      const coveredMap = !ambiguous && boardData ? (boardData.coveredByHandle.get(handle) || new Map()) : new Map();
      const memberExcluded = new Set(planExcludedFiles);
      if (!ambiguous && boardData && boardData.excludedByHandle) {
        const handleEx = boardData.excludedByHandle.get(handle);
        if (handleEx) {
          for (const f of handleEx) memberExcluded.add(f);
        }
      }

      if (capHit) turnCapByAssignmentId.set(assignmentId, capHit);
      coveredByAssignmentId.set(assignmentId, coveredMap);
      excludedByAssignmentId.set(assignmentId, memberExcluded);

      const substantivePosts = posts.filter((p) => p.hasSubstantiveOutput && !p.hasTurnCap);
      const latestSubstantive = substantivePosts.length > 0 ? substantivePosts[substantivePosts.length - 1] : null;
      const hasSubstantiveAfterCap = capHit
        ? substantivePosts.some((p) => p.postNumber > (capHit.postNumber || 0))
        : false;
      const hasOnlySoloNote = posts.length > 0 && posts.every((p) => p.soloNote) && substantivePosts.length === 0;
      const hasFailedLaunch = posts.some((p) => p.failedLaunch) && substantivePosts.length === 0;

      if (hasOnlySoloNote && !soloNoteHandles.includes(handle)) {
        soloNoteHandles.push(handle);
      }
      if (hasFailedLaunch && !failedLaunchHandles.includes(handle)) {
        failedLaunchHandles.push(handle);
      }

      // Collect all non-mismatched EXECUTION receipts on this member's posts
      const matchingExecs = [];
      const memberHostRunIds = new Set();
      for (const p of posts) {
        for (const e of Array.isArray(p.execLines) ? p.execLines : []) {
          if (e.assignmentId && e.assignmentId !== assignmentId) continue;
          if (e.hostRunId) memberHostRunIds.add(e.hostRunId);
          matchingExecs.push({
            ...e,
            postNumber: p.postNumber,
            postOutputDigest: p.outputDigest || null,
            postHasTurnCap: p.hasTurnCap,
            postSoloNote: p.soloNote,
            postFailedLaunch: p.failedLaunch,
            postHasAffirmativeVerdict: p.hasAffirmativeVerdict,
            postHasRejectVerdict: p.hasRejectVerdict,
          });
        }
      }

      let status = 'pending';
      let invalidationReason = null;
      let effectiveLatestPost = latestSubstantive;

      if (ambiguous) {
        status = 'pending';
      } else if (capHit && !hasSubstantiveAfterCap) {
        status = 'partial';
      } else if (kind === 'verifier') {
        const checkedTargets = Array.isArray(member.checks) ? member.checks : [];
        if (matchingExecs.length > 0) {
          const hasPerTargetExecs = matchingExecs.some((e) => Boolean(e.verifierFor));
          if (checkedTargets.length > 0) {
            let allTargetsValid = true;
            let activeInvalidationReason = null;
            let newestValidPostNumber = null;
            let newestValidHostRunId = null;

            for (const targetHandle of checkedTargets) {
              const wState = workerStateByHandle.get(targetHandle);
              if (wState && wState.status !== 'completed') {
                allTargetsValid = false;
                activeInvalidationReason = `checked_worker_not_completed:${targetHandle}`;
                break;
              }
              const targetExecs = hasPerTargetExecs
                ? matchingExecs.filter((e) => e.verifierFor === targetHandle)
                : matchingExecs.filter((e) => !e.verifierFor);

              let validExec = null;
              let lastFailureReason = null;
              for (const e of targetExecs) {
                if (e.postHasTurnCap || e.postSoloNote || e.postFailedLaunch) continue;
                if (capHit && e.postNumber <= (capHit.postNumber || 0)) continue;
                if (e.status !== 'completed' || !e.independent || !e.hostRunId) {
                  lastFailureReason = `verifier_receipt_not_completed:${targetHandle}`;
                  continue;
                }
                const affirmative = hasPerTargetExecs
                  ? e.verdict === 'pass'
                  : e.verdict !== 'reject' && e.postHasAffirmativeVerdict && !e.postHasRejectVerdict;
                if (!affirmative) {
                  lastFailureReason =
                    e.verdict === 'reject' || e.postHasRejectVerdict
                      ? `verifier_rejected:${targetHandle}`
                      : `verifier_verdict_missing:${targetHandle}`;
                  continue;
                }
                if (wState && wState.hostRunIds && wState.hostRunIds.has(e.hostRunId)) {
                  lastFailureReason = `self_verification_same_run_id:${targetHandle}`;
                  continue;
                }
                if (
                  wState &&
                  Number.isInteger(wState.latestPostNumber) &&
                  Number.isInteger(e.postNumber) &&
                  wState.latestPostNumber > e.postNumber
                ) {
                  lastFailureReason = `worker_output_revised_after_approval:${targetHandle}`;
                  continue;
                }
                if (
                  e.verifiedOutputDigest &&
                  wState &&
                  wState.outputDigest &&
                  e.verifiedOutputDigest !== wState.outputDigest
                ) {
                  lastFailureReason = `worker_output_digest_mismatch:${targetHandle}`;
                  continue;
                }
                validExec = e;
              }

              if (!validExec) {
                allTargetsValid = false;
                activeInvalidationReason = lastFailureReason || `missing_target_receipt:${targetHandle}`;
                break;
              }
              if (newestValidPostNumber === null || validExec.postNumber >= newestValidPostNumber) {
                newestValidPostNumber = validExec.postNumber;
                newestValidHostRunId = validExec.hostRunId;
              }
            }

            if (allTargetsValid) {
              status = 'completed';
              if (newestValidPostNumber !== null) {
                effectiveLatestPost =
                  posts.find((p) => p.postNumber === newestValidPostNumber) || latestSubstantive;
              }
              if (newestValidHostRunId) {
                memberHostRunIds.add(newestValidHostRunId);
              }
            } else {
              status = 'pending';
              invalidationReason = activeInvalidationReason;
              if (
                activeInvalidationReason &&
                (activeInvalidationReason.startsWith('worker_output_') ||
                  activeInvalidationReason.startsWith('self_verification_') ||
                  activeInvalidationReason.startsWith('checked_worker_') ||
                  activeInvalidationReason.startsWith('verifier_rejected:'))
              ) {
                invalidatedVerifications.push({
                  assignmentId,
                  handle,
                  wave: waveNum,
                  stage: stageNum,
                  boardPath: boardRel || (wave && wave.boardPath) || null,
                  reason: activeInvalidationReason,
                });
              }
            }
          } else {
            const validGeneric = matchingExecs.find(
              (e) =>
                !e.postHasTurnCap &&
                !e.postSoloNote &&
                !e.postFailedLaunch &&
                e.status === 'completed' &&
                e.independent &&
                Boolean(e.hostRunId) &&
                e.verdict !== 'reject' &&
                !e.postHasRejectVerdict
            );
            status = validGeneric ? 'completed' : 'pending';
          }
        } else if (!isStrictExecutionPlan && latestSubstantive) {
          // Legacy non-strict board without EXECUTION receipts
          let invalidated = false;
          if (latestSubstantive.hasRejectVerdict) {
            invalidated = true;
            invalidationReason = 'verifier_rejected';
          } else {
            for (const targetHandle of checkedTargets) {
              const wState = workerStateByHandle.get(targetHandle);
              if (!wState) continue;
              if (wState.status !== 'completed') {
                invalidated = true;
                invalidationReason = `checked_worker_not_completed:${targetHandle}`;
                break;
              }
              if (
                Number.isInteger(wState.latestPostNumber) &&
                Number.isInteger(latestSubstantive.postNumber) &&
                wState.latestPostNumber > latestSubstantive.postNumber
              ) {
                invalidated = true;
                invalidationReason = `worker_output_revised_after_approval:${targetHandle}`;
                break;
              }
            }
          }
          if (invalidated) {
            status = 'pending';
            invalidatedVerifications.push({
              assignmentId,
              handle,
              wave: waveNum,
              stage: stageNum,
              boardPath: boardRel || (wave && wave.boardPath) || null,
              reason: invalidationReason,
            });
          } else {
            status = 'completed';
          }
        }
      } else {
        // Worker member
        if (isStrictExecutionPlan) {
          const validWorkerExecs = matchingExecs.filter(
            (e) =>
              !e.postHasTurnCap &&
              !e.postSoloNote &&
              !e.postFailedLaunch &&
              (!capHit || e.postNumber > (capHit.postNumber || 0)) &&
              e.status === 'completed' &&
              e.independent === true &&
              Boolean(e.hostRunId)
          );
          const coverageCheck = evaluateWorkerOwnsCoverage(member, coveredMap, resolvedCwd, {
            excludedFiles: memberExcluded,
            auditArtifactRels,
            dirScanCache,
          });
          if (validWorkerExecs.length > 0 && coverageCheck.satisfied) {
            const latestExec = validWorkerExecs[validWorkerExecs.length - 1];
            effectiveLatestPost =
              posts.find((p) => p.postNumber === latestExec.postNumber) || latestSubstantive;
            status = 'completed';
          } else {
            status = 'pending';
          }
        } else if (latestSubstantive) {
          status = 'completed';
        }
      }

      const assignmentEntry = {
        assignmentId,
        auditId,
        planRevision,
        stage: stageNum,
        wave: waveNum,
        flashmob: (wave && wave.flashmob) || null,
        boardPath: boardRel || (wave && wave.boardPath) || null,
        handle,
        kind,
        status,
        hostRunId: (effectiveLatestPost && effectiveLatestPost.hostRunId) || null,
        hostRunIds: memberHostRunIds,
        outputDigest: (effectiveLatestPost && effectiveLatestPost.outputDigest) || null,
        latestPostNumber: (effectiveLatestPost && effectiveLatestPost.postNumber) || null,
        ...(invalidationReason ? { invalidationReason } : {}),
      };

      assignmentStateById.set(assignmentId, assignmentEntry);
      if (kind !== 'verifier') {
        workerStateByHandle.set(handle, assignmentEntry);
      }

      if (status === 'partial') {
        partialAssignments.push(assignmentEntry);
      } else if (status === 'completed') {
        completedAssignments.push(assignmentEntry);
      } else {
        pendingAssignments.push(assignmentEntry);
      }
    }
  }

  // Backward-compatible handle lists: a handle with ANY pending/partial assignment
  // across waves stays in pendingHandles/partialHandles and is NOT falsely marked fully completed.
  const partialHandleSet = new Set(partialAssignments.map((a) => a.handle));
  const pendingHandleSet = new Set(pendingAssignments.map((a) => a.handle));
  const completedHandles = [...new Set(completedAssignments.map((a) => a.handle))].filter(
    (h) => !partialHandleSet.has(h) && !pendingHandleSet.has(h)
  );
  const partialHandles = [...partialHandleSet];
  const pendingHandles = [...pendingHandleSet];

  const executionAccounting = computeExecutionAccounting({
    plan,
    boards: parsedBoardsForAccounting,
  });

  const coveredFilesSummary = [];
  for (const [file, rec] of [...globalCovered.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    coveredFilesSummary.push({
      file,
      lines: rec.all ? 'all' : rec.intervals.map((iv) => `${iv.start}-${iv.end}`).join(','),
    });
  }

  return {
    auditId,
    planRevision,
    planDigest,
    existingBoards,
    allBoardPaths: candidateBoardRels.map((b) => b.rel),
    completedAssignments,
    partialAssignments,
    pendingAssignments,
    completedAssignmentIds: completedAssignments.map((a) => a.assignmentId),
    partialAssignmentIds: partialAssignments.map((a) => a.assignmentId),
    pendingAssignmentIds: pendingAssignments.map((a) => a.assignmentId),
    invalidatedVerifications,
    assignmentStateById,
    turnCapByAssignmentId,
    coveredByAssignmentId,
    excludedByAssignmentId,
    auditArtifactRels,
    dirScanCache,
    globalExcluded,
    completedHandles,
    partialHandles,
    pendingHandles,
    soloNoteHandles,
    failedLaunchHandles,
    executionAccounting,
    turnCapByHandle,
    allTurnCapHits,
    coveredByHandle,
    globalCovered,
    coveredFilesSummary,
    totalFindingsOnDisk,
  };
}

/**
 * Atomically persist the full audit plan (`plan.json`), seed any missing wave
 * boards on disk (never overwriting existing boards), and initialize
 * `.crew/audit/<name>/checkpoint.json` so the audit is resumable at any point.
 */
function persistAuditPlanArtifacts(cwd, auditPlan, options = {}) {
  if (!auditPlan || typeof auditPlan !== 'object' || !auditPlan.name) {
    throw new Error('Invalid auditPlan: missing audit name');
  }
  const paths = resolveAuditDiskPaths(cwd, auditPlan.name);
  fs.mkdirSync(paths.auditDir.abs, { recursive: true, mode: 0o700 });

  const redactOpts = { cwd: paths.resolvedCwd, env: options.env || process.env };
  const sanitizedPlan = redactGovernancePlanPaths(auditPlan, redactOpts);
  const sanitizedPlanJson = JSON.stringify(sanitizedPlan, null, 2);
  writeAtomicNoFollow(paths.planPath.abs, `${sanitizedPlanJson}\n`, 'audit plan.json', 0o600);

  const seededBoards = [];
  for (const wave of Array.isArray(sanitizedPlan.waves) ? sanitizedPlan.waves : []) {
    if (!wave || !wave.boardPath) continue;
    const safeBoard = assertSafeRepoRelativePath(paths.resolvedCwd, wave.boardPath, 'wave board');
    if (!fs.existsSync(safeBoard.abs) && wave.plan && typeof wave.plan.board === 'string' && wave.plan.board.trim()) {
      fs.mkdirSync(path.dirname(safeBoard.abs), { recursive: true });
      writeAtomicNoFollow(safeBoard.abs, redactBoardText(wave.plan.board, redactOpts), safeBoard.rel, 0o600);
      seededBoards.push(safeBoard.rel);
    }
  }

  const checkpoint = saveAuditCheckpoint({
    cwd: paths.resolvedCwd,
    name: paths.name,
    plan: auditPlan,
    status: options.status || 'planned',
    pauseReason: options.pauseReason || null,
    defaultQuitApplied: Boolean(options.defaultQuitApplied),
    env: options.env || process.env,
  });

  return {
    planPath: paths.planPath.rel,
    checkpointPath: paths.checkpointPath.rel,
    seededBoards,
    checkpoint,
  };
}

function saveAuditCheckpoint(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const config = readTurnCapConfig(env);
  const paths = resolveAuditDiskPaths(opts.cwd || process.cwd(), opts.name || (opts.plan && opts.plan.name));

  let plan = opts.plan || null;
  if (!plan && opts.planPath) {
    const safeExplicit = assertSafeRepoRelativePath(paths.resolvedCwd, opts.planPath, 'plan file');
    plan = JSON.parse(readRegularFileBounded(safeExplicit.abs, MAX_PLAN_FILE_BYTES, safeExplicit.rel, paths.resolvedCwd));
  }
  if (!plan && fs.existsSync(paths.planPath.abs)) {
    plan = JSON.parse(readRegularFileBounded(paths.planPath.abs, MAX_PLAN_FILE_BYTES, paths.planPath.rel, paths.resolvedCwd));
  }
  if (!plan) {
    throw new Error(`No audit plan found for '${paths.name}'. Pass --plan <plan.json> or run audit-plan --write-artifacts first.`);
  }

  fs.mkdirSync(paths.auditDir.abs, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(paths.planPath.abs) || opts.plan) {
    const sanitized = JSON.stringify(
      redactGovernancePlanPaths(plan, { cwd: paths.resolvedCwd, env }),
      null,
      2
    );
    writeAtomicNoFollow(paths.planPath.abs, `${sanitized}\n`, 'audit plan.json', 0o600);
  }

  const progress = inspectAuditDiskProgress({
    cwd: paths.resolvedCwd,
    plan,
    boardPaths: opts.boardPaths || [],
    planPath: opts.planPath || paths.planPath.rel,
    checkpointPath: paths.checkpointPath || paths.checkpointPath.rel,
  });

  const maxHitLimit = progress.allTurnCapHits.reduce(
    (acc, h) => Math.max(acc, Number.isInteger(h.limit) ? h.limit : 0),
    Number.isInteger(opts.currentLimit) ? opts.currentLimit : Number(plan.recommendedMaxTurns || DEFAULT_AGENT_TURN_LIMITS.audit)
  );
  const nextMaxTurns =
    Number.isInteger(opts.nextMaxTurns) && opts.nextMaxTurns >= 10 && opts.nextMaxTurns <= config.maxCapTurns
      ? opts.nextMaxTurns
      : computeSuggestedNextMaxTurns(maxHitLimit, config);

  const remainingCount = progress.partialAssignments.length + progress.pendingAssignments.length;
  const effectiveStatus = opts.status || (remainingCount === 0 ? 'completed' : 'paused_turn_cap');
  const dossierCachePresent = fs.existsSync(paths.dossierCachePath.abs);

  const checkpoint = {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    name: paths.name,
    auditId: progress.auditId,
    planRevision: progress.planRevision,
    planDigest: progress.planDigest,
    architecture: plan.architecture || (plan.mode === 'funnel-3-stage-read-only-audit' ? 'funnel' : 'flat'),
    status: effectiveStatus,
    updatedAtUtc: new Date().toISOString(),
    pauseReason: opts.pauseReason || (progress.allTurnCapHits.length > 0 ? 'turn_cap_hit' : null),
    default_quit: config.default_quit,
    defaultQuitApplied: Boolean(opts.defaultQuitApplied),
    planPath: paths.planPath.rel,
    checkpointPath: paths.checkpointPath.rel,
    boardPaths: progress.allBoardPaths,
    existingBoardPaths: progress.existingBoards,
    dossierCachePath: dossierCachePresent ? paths.dossierCachePath.rel : null,
    totalFindingsOnDisk: progress.totalFindingsOnDisk,
    completedAssignmentIds: progress.completedAssignmentIds,
    partialAssignmentIds: progress.partialAssignmentIds,
    pendingAssignmentIds: progress.pendingAssignmentIds,
    ...(progress.invalidatedVerifications.length > 0
      ? { invalidatedVerifications: progress.invalidatedVerifications }
      : {}),
    completedHandles: progress.completedHandles,
    partialHandles: progress.partialHandles,
    pendingHandles: progress.pendingHandles,
    ...(progress.soloNoteHandles.length > 0 ? { soloNoteHandles: progress.soloNoteHandles } : {}),
    ...(progress.failedLaunchHandles.length > 0 ? { failedLaunchHandles: progress.failedLaunchHandles } : {}),
    executionAccounting: {
      plannedRoles: progress.executionAccounting.plannedRoles,
      launchedWorkers: progress.executionAccounting.launchedWorkers,
      completedWorkers: progress.executionAccounting.completedWorkers,
      failedLaunches: progress.executionAccounting.failedLaunches,
      soloNotes: progress.executionAccounting.soloNotes,
      independentVerdicts: progress.executionAccounting.independentVerdicts,
    },
    ...(opts.launchCheck ? { launchCheck: opts.launchCheck } : {}),
    coveredFiles: progress.coveredFilesSummary,
    turnCapHits: progress.allTurnCapHits.map((h) => ({
      handle: h.handle,
      boardPath: h.boardPath || null,
      postNumber: h.postNumber || null,
      turns: h.turns ?? null,
      limit: h.limit ?? null,
      remaining: h.remaining || null,
      message: h.message || null,
    })),
    nextMaxTurns,
    resumeCommand: `crew-flashmob audit-resume --name ${paths.name} --max-turns ${nextMaxTurns} --json`,
  };

  writeAtomicNoFollow(paths.checkpointPath.abs, `${JSON.stringify(checkpoint, null, 2)}\n`, 'audit checkpoint.json', 0o600);
  return checkpoint;
}

function loadAuditCheckpoint(cwd, auditName) {
  const paths = resolveAuditDiskPaths(cwd, auditName);
  if (!fs.existsSync(paths.checkpointPath.abs)) {
    return null;
  }
  const raw = readRegularFileBounded(
    paths.checkpointPath.abs,
    MAX_CHECKPOINT_FILE_BYTES,
    paths.checkpointPath.rel,
    paths.resolvedCwd
  );
  return JSON.parse(raw);
}

/**
 * Build a zero-redo resume plan from on-disk `plan.json`, `checkpoint.json`,
 * and existing wave `board.md` files.
 *
 * - Skips agents that already completed without hitting a turn cap.
 * - Converts turn-cap-interrupted agents into continuation slices listing
 *   already-covered files (DO NOT re-read) and remaining uncovered targets.
 * - Preserves unstarted waves/agents with the raised `maxTurns` budget.
 * - Guarantees top-level `wave.members` on every returned wave.
 */
function buildAuditResumePlan(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const config = readTurnCapConfig(env);
  const resolvedCwd = path.resolve(opts.cwd || process.cwd());

  let plan = opts.plan || null;
  let auditName = opts.name ? String(opts.name).trim().toLowerCase() : null;
  let checkpoint = null;

  if (auditName) {
    checkpoint = loadAuditCheckpoint(resolvedCwd, auditName);
  }
  if (!plan && opts.planPath) {
    const safeExplicit = assertSafeRepoRelativePath(resolvedCwd, opts.planPath, 'plan file');
    plan = JSON.parse(readRegularFileBounded(safeExplicit.abs, MAX_PLAN_FILE_BYTES, safeExplicit.rel, resolvedCwd));
    if (!auditName && plan && plan.name) {
      auditName = String(plan.name).trim().toLowerCase();
      checkpoint = checkpoint || loadAuditCheckpoint(resolvedCwd, auditName);
    }
  }
  if (!plan && auditName) {
    const paths = resolveAuditDiskPaths(resolvedCwd, auditName);
    if (fs.existsSync(paths.planPath.abs)) {
      plan = JSON.parse(readRegularFileBounded(paths.planPath.abs, MAX_PLAN_FILE_BYTES, paths.planPath.rel, resolvedCwd));
    }
  }
  if (!plan || !auditName) {
    throw new Error('Cannot resume audit: no saved plan.json found on disk. Pass --name <slug> (from a saved audit) or --plan <plan.json>.');
  }

  const paths = resolveAuditDiskPaths(resolvedCwd, auditName);
  const progress = inspectAuditDiskProgress({
    cwd: resolvedCwd,
    plan,
    boardPaths: opts.boardPaths || (checkpoint && checkpoint.boardPaths) || [],
    planPath: opts.planPath || (checkpoint && checkpoint.planPath) || paths.planPath.rel,
    checkpointPath: (checkpoint && checkpoint.checkpointPath) || paths.checkpointPath.rel,
  });

  const completedAssignmentSet = new Set(progress.completedAssignmentIds);
  const partialAssignmentSet = new Set(progress.partialAssignmentIds);

  const baselineLimit = progress.allTurnCapHits.reduce(
    (acc, h) => Math.max(acc, Number.isInteger(h.limit) ? h.limit : 0),
    Number.isInteger(checkpoint && checkpoint.nextMaxTurns)
      ? checkpoint.nextMaxTurns - config.raiseStepTurns
      : Number(plan.recommendedMaxTurns || DEFAULT_AGENT_TURN_LIMITS.audit)
  );
  const resumedMaxTurns =
    Number.isInteger(opts.maxTurns) && opts.maxTurns >= 10 && opts.maxTurns <= config.maxCapTurns
      ? opts.maxTurns
      : Number.isInteger(checkpoint && checkpoint.nextMaxTurns) && checkpoint.nextMaxTurns > baselineLimit
        ? checkpoint.nextMaxTurns
        : computeSuggestedNextMaxTurns(baselineLimit, config);

  const resumeWaves = [];
  const skippedCompletedMembers = [];
  let remainingAgentCount = 0;

  const planWaves = getEffectivePlanWaves(plan);
  for (let waveIdx = 0; waveIdx < planWaves.length; waveIdx += 1) {
    const wave = planWaves[waveIdx];
    const waveNum = wave && wave.wave !== undefined ? wave.wave : waveIdx + 1;
    const stageNum = wave && wave.stage !== undefined ? wave.stage : 0;
    const normalizedWaveBoardPath =
      wave && typeof wave.boardPath === 'string' && wave.boardPath.trim()
        ? assertSafeRepoRelativePath(resolvedCwd, wave.boardPath.trim(), 'audit board file').rel
        : null;
    const allMembers = extractWaveMembers(wave);
    const waveResumeMembers = [];

    for (const member of allMembers) {
      const assignmentId = buildAssignmentId({
        assignmentId: member.assignmentId || null,
        auditId: progress.auditId,
        planRevision: progress.planRevision,
        stage: stageNum,
        wave: waveNum,
        flashmob: (wave && wave.flashmob) || null,
        boardPath: normalizedWaveBoardPath,
        handle: member.handle,
        kind: member.kind === 'verifier' ? 'verifier' : 'worker',
      });

      if (completedAssignmentSet.has(assignmentId)) {
        skippedCompletedMembers.push({
          assignmentId,
          handle: member.handle,
          wave: waveNum,
          stage: stageNum,
          boardPath: wave.boardPath,
          reason: 'already_completed_on_disk',
        });
        continue;
      }

      const isPartial = partialAssignmentSet.has(assignmentId);
      const capHit = progress.turnCapByAssignmentId.get(assignmentId) || null;
      const agentCoveredMap = progress.coveredByAssignmentId.get(assignmentId) || new Map();
      const agentExcludedSet = progress.excludedByAssignmentId.get(assignmentId) || new Set();
      const assignmentState = progress.assignmentStateById.get(assignmentId) || null;

      const alreadyCoveredList = [];
      for (const [file, rec] of [...agentCoveredMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        alreadyCoveredList.push(`${file}:${rec.all ? 'all' : rec.intervals.map((iv) => `${iv.start}-${iv.end}`).join(',')}`);
      }

      const uncoveredEval = evaluateWorkerOwnsCoverage(member, agentCoveredMap, resolvedCwd, {
        excludedFiles: agentExcludedSet,
        auditArtifactRels: progress.auditArtifactRels,
        dirScanCache: progress.dirScanCache,
      });
      const uncoveredTargets = uncoveredEval.uncoveredTargets;
      const explicitRemaining = capHit && capHit.remaining
        ? capHit.remaining.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const mergedRemaining = [...new Set([...explicitRemaining, ...uncoveredTargets])];

      const memberNextTurns = Math.min(
        config.maxCapTurns,
        Math.max(
          resumedMaxTurns,
          Number.isInteger(capHit && capHit.limit) ? capHit.limit + config.raiseStepTurns : 0,
          Number.isInteger(member.recommendedMaxTurns) ? member.recommendedMaxTurns : DEFAULT_AGENT_TURN_LIMITS.audit
        )
      );

      const resumeReason =
        assignmentState && assignmentState.invalidationReason
          ? `re-verifying after invalidated approval (${assignmentState.invalidationReason})`
          : isPartial
            ? 'resuming after turn-cap pause'
            : 'starting pending slice from checkpoint';

      const continuationLines = [
        `RESUME CONTINUATION (${resumeReason}):`,
        `Immutable assignment ID: ${assignmentId}`,
        `Existing board on disk: ${wave.boardPath} (append ONLY new posts/findings/coverage — NEVER overwrite or re-post prior findings).`,
        alreadyCoveredList.length > 0
          ? `Already covered on disk (DO NOT re-read): ${alreadyCoveredList.slice(0, 24).join(', ')}${alreadyCoveredList.length > 24 ? ` (+${alreadyCoveredList.length - 24} more)` : ''}`
          : 'Already covered on disk: none yet for this assignment.',
        mergedRemaining.length > 0
          ? `Remaining uncovered targets to inspect: ${mergedRemaining.slice(0, 24).join(', ')}${mergedRemaining.length > 24 ? ` (+${mergedRemaining.length - 24} more)` : ''}`
          : 'Remaining uncovered targets: complete any unfinished checks for your assigned scope.',
        `Turn budget (raised): recommendedMaxTurns=${memberNextTurns} (if you approach/hit this cap again, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`,
      ];

      const clonedMember = {
        ...member,
        assignmentId,
        resumeState:
          assignmentState && assignmentState.invalidationReason
            ? 'reverify_after_worker_revision'
            : isPartial
              ? 'continuation_after_turn_cap'
              : 'not_started',
        ...(assignmentState && assignmentState.invalidationReason
          ? { invalidationReason: assignmentState.invalidationReason }
          : {}),
        recommendedMaxTurns: memberNextTurns,
        alreadyCoveredTargets: alreadyCoveredList,
        remainingTargets: mergedRemaining,
        brief: `${String(member.brief || '').trimEnd()}\n\n${continuationLines.join('\n')}\n`,
      };
      waveResumeMembers.push(clonedMember);
      remainingAgentCount += 1;
    }

    if (waveResumeMembers.length > 0) {
      const waveMaxTurns = waveResumeMembers.reduce(
        (acc, m) => Math.max(acc, Number(m.recommendedMaxTurns || resumedMaxTurns)),
        resumedMaxTurns
      );
      resumeWaves.push({
        ...(wave.stage !== undefined ? { stage: wave.stage } : {}),
        wave: waveNum,
        flashmob: wave.flashmob,
        boardPath: wave.boardPath,
        sliceCount: waveResumeMembers.length,
        recommendedMaxTurns: waveMaxTurns,
        members: waveResumeMembers,
        ...(wave.dispatchSchedule ? { dispatchSchedule: wave.dispatchSchedule } : {}),
        ...(wave.activePersonas ? { activePersonas: [...wave.activePersonas] } : {}),
        ...(wave.pluginDirs ? { pluginDirs: [...wave.pluginDirs] } : {}),
        ...(wave.plan ? { plan: { ...wave.plan, members: waveResumeMembers } } : {}),
      });
    }
  }

  const updatedCheckpoint = saveAuditCheckpoint({
    cwd: resolvedCwd,
    name: auditName,
    plan,
    boardPaths: progress.allBoardPaths,
    status: remainingAgentCount === 0 ? 'completed' : 'resumed',
    pauseReason: remainingAgentCount === 0 ? null : 'resumed_by_user',
    defaultQuitApplied: false,
    nextMaxTurns: resumedMaxTurns,
    env,
  });

  const allBoards = progress.allBoardPaths;
  return {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    mode: 'audit-resume',
    name: auditName,
    auditId: progress.auditId,
    planRevision: progress.planRevision,
    planDigest: progress.planDigest,
    architecture: updatedCheckpoint.architecture,
    status: remainingAgentCount === 0 ? 'completed' : 'ready_to_resume',
    planPath: paths.planPath.rel,
    checkpointPath: paths.checkpointPath.rel,
    dossierCachePath: updatedCheckpoint.dossierCachePath,
    recommendedMaxTurns: resumedMaxTurns,
    default_quit: config.default_quit,
    completedCount: skippedCompletedMembers.length,
    remainingAgentCount,
    ...(progress.invalidatedVerifications.length > 0
      ? { invalidatedVerifications: progress.invalidatedVerifications }
      : {}),
    totalFindingsPreservedOnDisk: progress.totalFindingsOnDisk,
    alreadyCoveredFileCount: progress.coveredFilesSummary.length,
    alreadyCoveredFiles: progress.coveredFilesSummary,
    skippedCompletedMembers,
    boardPaths: allBoards,
    waves: resumeWaves,
    reportCommand: `crew-flashmob report --boards ${allBoards.join(',')} --plan ${paths.planPath.rel} --checkpoint ${paths.checkpointPath.rel} --out audit-report.md --html audit-report.html --assets-dir audit-charts`,
  };
}

function capTurnCapJsonOutput(payload, maxBytes = MAX_CLI_JSON_BYTES) {
  const full = JSON.stringify(payload);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return payload;
  }
  const compact = {
    ...payload,
    ...(Array.isArray(payload.alreadyCoveredFiles)
      ? {
          alreadyCoveredFiles: payload.alreadyCoveredFiles.slice(0, 12),
          alreadyCoveredFilesTruncated: payload.alreadyCoveredFiles.length > 12,
        }
      : {}),
    ...(Array.isArray(payload.waves)
      ? {
          waves: payload.waves.map((w) => ({
            ...(w.stage !== undefined ? { stage: w.stage } : {}),
            wave: w.wave,
            flashmob: w.flashmob,
            boardPath: w.boardPath,
            sliceCount: w.sliceCount,
            recommendedMaxTurns: w.recommendedMaxTurns,
            members: (w.members || []).map((m) => ({
              handle: m.handle,
              kind: m.kind,
              personaId: m.personaId,
              skill: m.skill,
              ...(m.skillPath ? { skillPath: m.skillPath } : {}),
              resumeState: m.resumeState,
              recommendedMaxTurns: m.recommendedMaxTurns,
              alreadyCoveredCount: (m.alreadyCoveredTargets || []).length,
              remainingTargets: (m.remainingTargets || []).slice(0, 8),
            })),
          })),
        }
      : {}),
    outputCapped: true,
  };
  if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= maxBytes) {
    return compact;
  }
  return {
    schemaVersion: payload.schemaVersion || CHECKPOINT_SCHEMA_VERSION,
    mode: payload.mode || 'audit-resume',
    name: payload.name,
    status: payload.status,
    planPath: payload.planPath,
    checkpointPath: payload.checkpointPath,
    recommendedMaxTurns: payload.recommendedMaxTurns,
    completedCount: payload.completedCount,
    remainingAgentCount: payload.remainingAgentCount,
    boardPaths: (payload.boardPaths || []).slice(0, 8),
    waves: (compact.waves || []).slice(0, 4).map((w) => ({
      wave: w.wave,
      flashmob: w.flashmob,
      boardPath: w.boardPath,
      sliceCount: w.sliceCount,
      recommendedMaxTurns: w.recommendedMaxTurns,
      members: [],
      membersTruncated: (w.members || []).length > 0,
    })),
    outputCapped: true,
  };
}

const DEFAULT_REPAIR_WAVE_BUDGET = Object.freeze({
  maxTurns: DEFAULT_AGENT_TURN_LIMITS.verifier, // 40 (mirrors harness.js verifier tier baseline)
  maxUsd: 5.0,
  maxWallSec: 600, // 600s (mirrors agent-runner.js DEFAULT_TIMEOUT_MS)
});

const MAX_REPAIR_WAVE_BUDGET = Object.freeze({
  maxTurns: MAX_MAX_CAP_TURNS,
  maxUsd: 1000,
  maxWallSec: 86400,
});

function sanitizeRepairTargetId(raw, label = 'targetId') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected non-empty string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || trimmed.includes('\0') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label} '${String(raw).slice(0, 64)}': must be 1..64 printable characters`);
  }
  return trimmed;
}

/**
 * Validate portable `RepairWaveBudget { maxTurns, maxUsd, maxWallSec, targetIds[] }`.
 * Rejects NaN, Infinity, <= 0, non-numeric caps, non-integer `maxTurns`, and
 * malformed `targetIds` fail-closed.
 */
function validateRepairWaveBudget(budget) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new Error('Invalid RepairWaveBudget: expected a plain object { maxTurns, maxUsd, maxWallSec, targetIds }');
  }
  const { maxTurns, maxUsd, maxWallSec, targetIds } = budget;

  if (
    typeof maxTurns !== 'number' ||
    !Number.isFinite(maxTurns) ||
    !Number.isInteger(maxTurns) ||
    maxTurns <= 0 ||
    maxTurns > MAX_REPAIR_WAVE_BUDGET.maxTurns
  ) {
    throw new Error(
      `Invalid RepairWaveBudget.maxTurns (${String(maxTurns)}): expected finite positive integer <= ${MAX_REPAIR_WAVE_BUDGET.maxTurns}`
    );
  }
  if (
    typeof maxUsd !== 'number' ||
    !Number.isFinite(maxUsd) ||
    maxUsd <= 0 ||
    maxUsd > MAX_REPAIR_WAVE_BUDGET.maxUsd
  ) {
    throw new Error(
      `Invalid RepairWaveBudget.maxUsd (${String(maxUsd)}): expected finite positive number <= ${MAX_REPAIR_WAVE_BUDGET.maxUsd}`
    );
  }
  if (
    typeof maxWallSec !== 'number' ||
    !Number.isFinite(maxWallSec) ||
    maxWallSec <= 0 ||
    maxWallSec > MAX_REPAIR_WAVE_BUDGET.maxWallSec
  ) {
    throw new Error(
      `Invalid RepairWaveBudget.maxWallSec (${String(maxWallSec)}): expected finite positive number <= ${MAX_REPAIR_WAVE_BUDGET.maxWallSec}`
    );
  }
  if (!Array.isArray(targetIds)) {
    throw new Error('Invalid RepairWaveBudget.targetIds: expected an array of target ID strings');
  }
  const normalizedTargets = [];
  const seen = new Set();
  for (let i = 0; i < targetIds.length; i += 1) {
    const clean = sanitizeRepairTargetId(targetIds[i], `RepairWaveBudget.targetIds[${i}]`);
    if (!seen.has(clean)) {
      seen.add(clean);
      normalizedTargets.push(clean);
    }
  }
  normalizedTargets.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    maxTurns,
    maxUsd: Math.round(maxUsd * 10000) / 10000,
    maxWallSec: Math.round(maxWallSec * 1000) / 1000,
    targetIds: normalizedTargets,
  };
}

/**
 * Scope a validated `RepairWaveBudget` strictly to open disputes, unconfirmed
 * High/Critical claims, or failed checks — never re-dispatching passing slices.
 */
function scopeRepairWaveTargets({
  budget,
  openDisputes = [],
  unconfirmedHighCritical = [],
  failedChecks = [],
  passingSlices = [],
} = {}) {
  const validated = validateRepairWaveBudget(budget);
  const passingSet = new Set();
  for (const p of Array.isArray(passingSlices) ? passingSlices : []) {
    if (typeof p === 'string' && p.trim()) passingSet.add(p.trim());
  }

  const eligibleSet = new Set();
  for (const list of [openDisputes, unconfirmedHighCritical, failedChecks]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        const id = item.trim();
        if (!passingSet.has(id)) {
          eligibleSet.add(id);
        }
      }
    }
  }

  const excludedPassingSlices = [];
  const ignoredIneligibleTargets = [];
  let scopedTargets;

  if (validated.targetIds.length > 0) {
    scopedTargets = [];
    for (const tid of validated.targetIds) {
      if (passingSet.has(tid)) {
        excludedPassingSlices.push(tid);
      } else if (eligibleSet.has(tid)) {
        scopedTargets.push(tid);
      } else {
        ignoredIneligibleTargets.push(tid);
      }
    }
  } else {
    scopedTargets = [...eligibleSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  return {
    maxTurns: validated.maxTurns,
    maxUsd: validated.maxUsd,
    maxWallSec: validated.maxWallSec,
    targetIds: scopedTargets,
    eligibleTargets: [...eligibleSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    excludedPassingSlices,
    ignoredIneligibleTargets,
  };
}

function checkRepairBudgetExhausted(budget, usage = {}) {
  const validated = validateRepairWaveBudget(budget);
  const safeUsage = usage && typeof usage === 'object' ? usage : {};
  const turnsUsed = safeUsage.turnsUsed === undefined ? 0 : safeUsage.turnsUsed;
  const usdUsed = safeUsage.usdUsed === undefined ? 0 : safeUsage.usdUsed;
  const wallSecUsed = safeUsage.wallSecUsed === undefined ? 0 : safeUsage.wallSecUsed;

  for (const [k, v] of [
    ['turnsUsed', turnsUsed],
    ['usdUsed', usdUsed],
    ['wallSecUsed', wallSecUsed],
  ]) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid repair usage.${k} (${String(v)}): expected finite number >= 0`);
    }
  }

  const reasons = [];
  if (turnsUsed >= validated.maxTurns) reasons.push(`maxTurns (${turnsUsed}/${validated.maxTurns})`);
  if (usdUsed >= validated.maxUsd) reasons.push(`maxUsd (${usdUsed}/${validated.maxUsd})`);
  if (wallSecUsed >= validated.maxWallSec) reasons.push(`maxWallSec (${wallSecUsed}/${validated.maxWallSec})`);

  return {
    exhausted: reasons.length > 0,
    reasons,
    remaining: {
      turns: Math.max(0, validated.maxTurns - turnsUsed),
      usd: Math.max(0, Math.round((validated.maxUsd - usdUsed) * 10000) / 10000),
      wallSec: Math.max(0, Math.round((validated.maxWallSec - wallSecUsed) * 1000) / 1000),
    },
  };
}

module.exports = {
  TURN_CAP_SCHEMA_VERSION,
  CHECKPOINT_SCHEMA_VERSION,
  DEFAULT_PROMPT_TIMEOUT_SECONDS,
  DEFAULT_RAISE_STEP_TURNS,
  DEFAULT_TURN_CAP_CONFIG,
  DEFAULT_REPAIR_WAVE_BUDGET,
  MAX_REPAIR_WAVE_BUDGET,
  MAX_CLI_JSON_BYTES,
  resolveTurnCapConfigPath,
  normalizeTurnCapConfig,
  readTurnCapConfig,
  updateTurnCapConfig,
  computeSuggestedNextMaxTurns,
  parsePromptAnswer,
  promptTurnCapDecision,
  validateRepairWaveBudget,
  scopeRepairWaveTargets,
  checkRepairBudgetExhausted,
  resolveAuditDiskPaths,
  inspectAuditDiskProgress,
  persistAuditPlanArtifacts,
  saveAuditCheckpoint,
  loadAuditCheckpoint,
  buildAuditResumePlan,
  capTurnCapJsonOutput,
};
