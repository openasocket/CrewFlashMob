'use strict';
/**
 * Zero-dependency Deterministic Wave State Machine (`lib/wave-driver.js`)
 * for CrewFlashMob.
 *
 * Eliminates LLM coordinator board polling, full-file `board.md` re-reading,
 * and manual transcription of subagent outputs by providing:
 * 1. `ingestWorkerOutput`: Exclusive-locked, symlink-safe, idempotent SHA-256
 *    content-digest deduplicated atomic post persistence (`0o600`, `<= 1 KiB`).
 * 2. `computeWaveNextAction`: Sub-5ms deterministic wave lifecycle evaluator
 *    emitting exact state transitions (`dispatch_workers` -> `wait_workers` ->
 *    `dispatch_verifiers` -> `resolve_pushbacks` -> `ready_to_land` /
 *    `blocked_max_rounds` / `board_error`) and a single structured
 *    `recommendedAction` strictly capped at `<= 2 KiB` (`<= 8 KiB` CLI ceiling).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  FlashmobError,
  formatGitTrailer,
  parseBoard,
  validateBoardPostInput,
  appendBoardPost,
  slugOk,
} = require('./flashmob');
const {
  DEFAULT_MAX_REVIEW_ROUNDS,
  MAX_ALLOWED_REVIEW_ROUNDS,
  VERIFIER_GROUP_LIMIT,
  isRejectionVerdictBody,
  normalizeAuditPlanInput,
  selectNormalizedPlanForBoard,
  checkDisjointWriterOwnership,
  parseRosterFromBoard,
  countReviewRoundsForSlice,
  detectTurnCapAlertsInPosts,
} = require('./board-audit');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
} = require('./fs-safe');
const {
  REDACTION_TOKENS,
  isValidLuhnPan,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
} = require('./board-redaction');
const {
  CANARY_MIN_WORKERS,
  buildCanaryPreflightTelemetry,
  normalizeCanaryHarnessKey,
} = require('./agent-runner');
const {
  parseClaimsLedger,
  summarizeParsedClaims,
  summarizeClaimsLedger,
} = require('./claim-ledger');
const {
  DEFAULT_REPAIR_WAVE_BUDGET,
  validateRepairWaveBudget,
  scopeRepairWaveTargets,
} = require('./turn-cap-control');
const {
  formatExecutionLine,
  isFailedLaunchBody,
} = require('./execution-accounting');

const WAVE_DRIVER_SCHEMA_VERSION = 1;
const MAX_WAVE_INGEST_OUTPUT_BYTES = 1024;
const MAX_WAVE_NEXT_OUTPUT_BYTES = 2048;
const MAX_WAVE_CLI_OUTPUT_BYTES = 8192;
const MAX_BOARD_FILE_BYTES = 512 * 1024;
const MAX_POST_BODY_BYTES = 64 * 1024;
const CEILING_POST_BODY_BYTES = 256 * 1024;
const MAX_HANDLE_LENGTH = 64;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 200;
const MAX_TRAILER_LENGTH = 512;
const MAX_SUMMARY_LENGTH = 200;
const MAX_COMMAND_LENGTH = 240;

const WAVE_STATES = Object.freeze([
  'dispatch_workers',
  'wait_workers',
  'dispatch_verifiers',
  'resolve_pushbacks',
  'dispatch_repair',
  'ready_to_land',
  'blocked_launch',
  'blocked_max_rounds',
  'board_error',
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sanitizeBoundedString(raw, maxLen) {
  let out = '';
  const str = String(raw ?? '').trim();
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : str[i];
    if (out.length > maxLen) break;
  }
  if (out.length <= maxLen) return out;
  return `${out.slice(0, maxLen - 3)}...`;
}

function hasDotDotSegment(rawPath) {
  const segments = String(rawPath).split(/[\\/]+/);
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === '..') return true;
  }
  return false;
}

/**
 * Validate `boardPath` (and optional `cwd`) fail-closed against null bytes,
 * `..` path traversal segments, escape outside `cwd`, and ancestor/leaf symlinks.
 */
function resolveSafeBoardPath(boardPath, cwd, label = 'board file') {
  if (typeof boardPath !== 'string' || !boardPath.trim() || boardPath.includes('\0')) {
    throw new FlashmobError('BadPath', `Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmedBoard = boardPath.trim();
  if (hasDotDotSegment(trimmedBoard)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in ${label}: ${trimmedBoard}`);
  }

  let resolvedCwd = null;
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
      throw new FlashmobError('BadPath', 'Invalid cwd: expected non-empty directory path without null bytes');
    }
    const trimmedCwd = cwd.trim();
    if (hasDotDotSegment(trimmedCwd)) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in working directory: ${trimmedCwd}`);
    }
    assertNoAncestorSymlinks(trimmedCwd, 'working directory');
    resolvedCwd = path.resolve(trimmedCwd);
    const cwdStat = assertNotSymlinkIfExists(resolvedCwd, 'working directory');
    if (!cwdStat || !cwdStat.isDirectory()) {
      throw new FlashmobError('BadPath', `Invalid working directory: ${trimmedCwd} must exist and be a directory`);
    }
  }

  const resolvedTarget =
    resolvedCwd && !path.isAbsolute(trimmedBoard)
      ? path.resolve(resolvedCwd, trimmedBoard)
      : path.resolve(trimmedBoard);

  if (resolvedCwd) {
    const rel = path.relative(resolvedCwd, resolvedTarget);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError(
        'PathTraversal',
        `Refusing ${label} outside working directory (${resolvedCwd}): ${trimmedBoard}`
      );
    }
  }

  assertNoAncestorSymlinks(resolvedTarget, label, resolvedCwd);

  let displayPath = resolvedCwd
    ? path.relative(resolvedCwd, resolvedTarget).split(path.sep).join('/')
    : resolvedTarget;
  if (Buffer.byteLength(displayPath, 'utf8') > 512) {
    displayPath = path.basename(resolvedTarget);
  }

  return {
    resolvedTarget,
    stopDir: resolvedCwd,
    displayPath,
  };
}

function validateMaxReviewRounds(raw) {
  if (raw === undefined) return DEFAULT_MAX_REVIEW_ROUNDS;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_ALLOWED_REVIEW_ROUNDS
  ) {
    throw new Error(
      `Invalid maxReviewRounds: expected integer between 0 and ${MAX_ALLOWED_REVIEW_ROUNDS} (got ${String(raw)})`
    );
  }
  return raw;
}

function validateWaveMaxBytes(raw, defaultBytes = MAX_WAVE_NEXT_OUTPUT_BYTES) {
  if (raw === undefined) return defaultBytes;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 512 ||
    raw > MAX_WAVE_CLI_OUTPUT_BYTES
  ) {
    throw new Error(
      `Invalid maxBytes: expected integer between 512 and ${MAX_WAVE_CLI_OUTPUT_BYTES} (got ${String(raw)})`
    );
  }
  return raw;
}

/**
 * Compute deterministic SHA-256 content digest for `(flashmob, from, to, normalizedBody)`.
 */
function computePostDigest(flashmob, from, to, normalizedBody) {
  return crypto
    .createHash('sha256')
    .update(`${flashmob}\0${from}\0${to}\0${normalizedBody}`, 'utf8')
    .digest('hex');
}

function inferWaveSlugHintFromPath(resolvedTarget) {
  const parentName = path.basename(path.dirname(resolvedTarget));
  return slugOk(parentName) ? parentName : null;
}

function findSeededBoardTextFromRawPlan(rawPlan, flashmobName) {
  if (!rawPlan || typeof rawPlan !== 'object') return null;
  if (typeof rawPlan.board === 'string' && rawPlan.board.trim()) {
    try {
      const parsed = parseBoard(rawPlan.board);
      if (parsed.flashmob === flashmobName) {
        return rawPlan.board;
      }
    } catch {
      return null;
    }
  }
  if (Array.isArray(rawPlan.waves)) {
    for (const wave of rawPlan.waves) {
      if (wave && wave.plan && typeof wave.plan.board === 'string' && wave.plan.board.trim()) {
        try {
          const parsed = parseBoard(wave.plan.board);
          if (parsed.flashmob === flashmobName) {
            return wave.plan.board;
          }
        } catch {
          // Ignore non-matching wave board
        }
      }
    }
  }
  return null;
}

function inferWorkspaceRootFromBoardTarget(resolvedTarget, stopDir) {
  if (stopDir) return stopDir;
  const slugDir = path.dirname(resolvedTarget);
  const fmDir = path.dirname(slugDir);
  const crewDir = path.dirname(fmDir);
  if (path.basename(fmDir) === 'flashmob' && path.basename(crewDir) === '.crew') {
    return path.dirname(crewDir);
  }
  return null;
}

function synthesizeInitialBoardFromPlan(flashmobName, normalizedPlan, rawPlan, redactOpts) {
  const preSeeded = findSeededBoardTextFromRawPlan(rawPlan, flashmobName);
  if (preSeeded) return redactBoardText(preSeeded, redactOpts);

  const rosterTokens = normalizedPlan.members.map((m) => {
    const role = typeof m.role === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(m.role) ? m.role : m.kind;
    return ` @${m.handle} ${role}`;
  });
  const rosterLine = `Roster:${rosterTokens.join('')}`;
  return appendBoardPost('', flashmobName, 1, 'coordinator', 'all', rosterLine);
}

/**
 * Directly persist a worker, verifier, or coordinator post onto `board.md` under
 * an exclusive lock (`0o600`), computing `nextPostNumber` deterministically and
 * suppressing duplicate retries via SHA-256 content digest.
 *
 * Returns `{ appended, postNumber, boardPath, digest }` strictly `<= 1 KiB`.
 */
function ingestWorkerOutput(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid ingestWorkerOutput arguments: expected an options object');
  }

  const {
    boardPath,
    plan,
    from,
    to,
    body,
    cwd,
    maxBoardBytes = MAX_BOARD_FILE_BYTES,
    maxBodyBytes = MAX_POST_BODY_BYTES,
    lockTimeoutMs,
    executionMeta = null,
  } = options;

  if (!Number.isInteger(maxBoardBytes) || maxBoardBytes < 1024 || maxBoardBytes > 4 * 1024 * 1024) {
    throw new Error(`Invalid maxBoardBytes: ${String(maxBoardBytes)}`);
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 64 || maxBodyBytes > CEILING_POST_BODY_BYTES) {
    throw new Error(`Invalid maxBodyBytes: ${String(maxBodyBytes)}`);
  }

  const { resolvedTarget, stopDir, displayPath } = resolveSafeBoardPath(boardPath, cwd, 'board file');

  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new FlashmobError('InvalidPlan', 'ingestWorkerOutput requires a validated flashmob plan object');
  }
  const planBundle = normalizeAuditPlanInput(plan);
  const slugHint = inferWaveSlugHintFromPath(resolvedTarget);
  const initialPlan = selectNormalizedPlanForBoard(planBundle, slugHint);
  if (!initialPlan || !Array.isArray(initialPlan.members) || initialPlan.members.length === 0) {
    throw new FlashmobError('InvalidPlan', 'Flashmob plan has no declared members');
  }

  if (typeof from !== 'string' || !slugOk(from) || from === 'all') {
    throw new FlashmobError('BadHandle', `Invalid sender handle '${String(from ?? '')}': expected lowercase slug`);
  }
  if (typeof body !== 'string' || body.includes('\0')) {
    throw new FlashmobError('PostShape', 'Board post body must be a UTF-8 string without null bytes');
  }
  const rawBodyBytes = Buffer.byteLength(body, 'utf8');
  if (rawBodyBytes > maxBodyBytes) {
    throw new FlashmobError(
      'OversizedBody',
      `Board post body (${rawBodyBytes} bytes) exceeds ${maxBodyBytes} byte limit`
    );
  }

  // Pre-lock regular-file & size check if board already exists on disk.
  const preStat = assertNotSymlinkIfExists(resolvedTarget, 'board file');
  if (preStat) {
    if (!preStat.isFile()) {
      throw new FlashmobError('BadPath', `Invalid board file: must be a regular file (${boardPath})`);
    }
    if (preStat.size > maxBoardBytes) {
      throw new FlashmobError(
        'OversizedBoard',
        `Board file size (${preStat.size} bytes) exceeds ${maxBoardBytes} byte limit`
      );
    }
  }

  const lockOpts = { label: 'board file', stopDir };
  if (lockTimeoutMs !== undefined) {
    lockOpts.timeoutMs = lockTimeoutMs;
  }

  return withExclusiveLock(
    resolvedTarget,
    () => {
      const existingStat = assertNoAncestorSymlinks(resolvedTarget, 'board file', stopDir);
      let baseBoardText;
      let parsed;

      const redactOpts = {
        cwd: inferWorkspaceRootFromBoardTarget(resolvedTarget, stopDir),
        env: options.env || process.env,
      };

      if (existingStat) {
        if (!existingStat.isFile()) {
          throw new FlashmobError('BadPath', `Invalid board file: must be a regular file (${boardPath})`);
        }
        baseBoardText = readRegularFileBounded(resolvedTarget, maxBoardBytes, 'board file', stopDir);
        // Fail closed on empty or malformed existing board files (HalfOpenBoard / PostShape / PostGap).
        parsed = parseBoard(baseBoardText);
      } else {
        const seedFlashmob = initialPlan.name || slugHint;
        if (!seedFlashmob || !slugOk(seedFlashmob)) {
          throw new FlashmobError('BadName', 'Flashmob plan must declare a valid lowercase slug name');
        }
        baseBoardText = synthesizeInitialBoardFromPlan(seedFlashmob, initialPlan, plan, redactOpts);
        parsed = parseBoard(baseBoardText);
      }

      const activePlan = selectNormalizedPlanForBoard(planBundle, parsed.flashmob);
      if (activePlan && activePlan.name && activePlan.name !== parsed.flashmob) {
        throw new FlashmobError(
          'BoardFlashmob',
          `Board flashmob '${parsed.flashmob}' does not match plan name '${activePlan.name}'`
        );
      }

      const members = activePlan ? activePlan.members : initialPlan.members;
      const memberByHandle = new Map();
      const allowedHandles = new Set(['coordinator']);
      for (const m of members) {
        memberByHandle.set(m.handle, m);
        allowedHandles.add(m.handle);
      }

      if (!allowedHandles.has(from)) {
        throw new FlashmobError(
          'SpoofedHandle',
          `Sender handle '${from}' is not declared in flashmob plan '${parsed.flashmob}'`
        );
      }

      const senderMember = memberByHandle.get(from) || null;
      let effectiveTo;
      if (to === undefined || to === null || to === '') {
        if (senderMember && senderMember.kind === 'verifier' && senderMember.checks.length === 1) {
          effectiveTo = senderMember.checks[0];
        } else {
          effectiveTo = 'coordinator';
        }
      } else {
        if (typeof to !== 'string' || !(to === 'all' || slugOk(to))) {
          throw new FlashmobError('BadHandle', `Invalid recipient handle '${String(to)}'`);
        }
        if (to !== 'all' && !allowedHandles.has(to)) {
          throw new FlashmobError(
            'SpoofedHandle',
            `Recipient handle '${to}' is not declared in flashmob plan '${parsed.flashmob}'`
          );
        }
        effectiveTo = to;
      }

      const enrichedBody =
        executionMeta && typeof executionMeta === 'object'
          ? `${String(body || '').trimEnd()}\n${formatExecutionLine({ handle: from, ...executionMeta })}\n`
          : body;
      const scrubbedInputBody = redactGovernanceText(enrichedBody, redactOpts);
      const normalizedBody = validateBoardPostInput(parsed.flashmob, 1, from, effectiveTo, scrubbedInputBody);
      const digest = computePostDigest(parsed.flashmob, from, effectiveTo, normalizedBody);

      // Verifiers assigned to `from` when `from` is a worker (so a verifier review turn opens a fresh round).
      const verifiersCheckingSender = new Set();
      if (senderMember && senderMember.kind === 'worker') {
        for (const m of members) {
          if (m.kind === 'verifier' && Array.isArray(m.checks) && m.checks.includes(from)) {
            verifiersCheckingSender.add(m.handle);
          }
        }
      }

      // Idempotent SHA-256 deduplication across immediate and interleaved concurrent retries.
      for (let i = parsed.posts.length - 1; i >= 0; i -= 1) {
        const p = parsed.posts[i];
        if (p.from === from && p.to === effectiveTo) {
          const priorDigest = computePostDigest(parsed.flashmob, p.from, p.to, p.body);
          if (priorDigest === digest) {
            if (!existingStat) {
              writeAtomicNoFollow(resolvedTarget, baseBoardText, 'board file', 0o600, stopDir);
            }
            return capIngestResult({
              appended: false,
              postNumber: p.number,
              boardPath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
              digest,
            });
          }
          break;
        }
        if (effectiveTo !== 'all' && effectiveTo !== 'coordinator' && p.from === effectiveTo) {
          break;
        }
        if (
          verifiersCheckingSender.has(p.from) &&
          (p.to === from || p.to === 'coordinator' || p.to === 'all')
        ) {
          break;
        }
      }

      const nextPostNumber =
        parsed.posts.length > 0 ? parsed.posts[parsed.posts.length - 1].number + 1 : 1;
      const updatedBoard = appendBoardPost(
        baseBoardText,
        parsed.flashmob,
        nextPostNumber,
        from,
        effectiveTo,
        normalizedBody
      );
      const updatedBytes = Buffer.byteLength(updatedBoard, 'utf8');
      if (updatedBytes > maxBoardBytes) {
        throw new FlashmobError(
          'OversizedBoard',
          `Updated board content (${updatedBytes} bytes) exceeds ${maxBoardBytes} byte limit`
        );
      }

      writeAtomicNoFollow(resolvedTarget, updatedBoard, 'board file', 0o600, stopDir);

      return capIngestResult({
        appended: true,
        postNumber: nextPostNumber,
        boardPath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
        digest,
      });
    },
    lockOpts
  );
}

function capIngestResult(result) {
  let outPath = String(result.boardPath || '');
  let candidate = {
    appended: Boolean(result.appended),
    postNumber: result.postNumber,
    boardPath: outPath,
    digest: result.digest,
  };
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_WAVE_INGEST_OUTPUT_BYTES) {
    return candidate;
  }
  outPath = path.basename(outPath);
  candidate = {
    appended: Boolean(result.appended),
    postNumber: result.postNumber,
    boardPath: sanitizeBoundedString(outPath, 256),
    digest: result.digest,
  };
  return candidate;
}

function comparePushbacks(a, b) {
  if (a.postNumber !== b.postNumber) return a.postNumber - b.postNumber;
  const cmp = lexCompare(a.slice, b.slice);
  if (cmp !== 0) return cmp;
  return lexCompare(a.verifier, b.verifier);
}

function compareRoundsExceeded(a, b) {
  let cmp = lexCompare(a.slice, b.slice);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.verifier, b.verifier);
  if (cmp !== 0) return cmp;
  return b.rounds - a.rounds;
}

function normalizePushbackItem(item) {
  return {
    slice: sanitizeBoundedString(item && item.slice, MAX_HANDLE_LENGTH),
    verifier: sanitizeBoundedString(item && item.verifier, MAX_HANDLE_LENGTH),
    postNumber: Number.isInteger(item && item.postNumber) && item.postNumber > 0 ? item.postNumber : 0,
    round: Number.isInteger(item && item.round) && item.round >= 0 ? item.round : 1,
  };
}

function normalizeExceededItem(item) {
  return {
    slice: sanitizeBoundedString(item && item.slice, MAX_HANDLE_LENGTH),
    verifier: sanitizeBoundedString(item && item.verifier, MAX_HANDLE_LENGTH),
    rounds: Number.isInteger(item && item.rounds) && item.rounds >= 0 ? item.rounds : 0,
    maxReviewRounds:
      Number.isInteger(item && item.maxReviewRounds) && item.maxReviewRounds >= 0
        ? item.maxReviewRounds
        : DEFAULT_MAX_REVIEW_ROUNDS,
  };
}

/**
 * Deterministically sort and prune wave state-machine arrays so that
 * `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes` (default `<= 2048` B).
 */
function capWaveNextReport(report, maxBytes = MAX_WAVE_NEXT_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Invalid wave next report: expected an object');
  }
  const effectiveMaxBytes = validateWaveMaxBytes(maxBytes, MAX_WAVE_NEXT_OUTPUT_BYTES);

  const missingWorkers = (Array.isArray(report.missingWorkers) ? report.missingWorkers : [])
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH))
    .sort(lexCompare);
  const readyForVerification = (
    Array.isArray(report.readyForVerification) ? report.readyForVerification : []
  )
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH))
    .sort(lexCompare);
  const missingVerifiers = (Array.isArray(report.missingVerifiers) ? report.missingVerifiers : [])
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH))
    .sort(lexCompare);
  const openPushbacks = (Array.isArray(report.openPushbacks) ? report.openPushbacks : [])
    .map(normalizePushbackItem)
    .sort(comparePushbacks);
  const reviewRoundsExceeded = (
    Array.isArray(report.reviewRoundsExceeded) ? report.reviewRoundsExceeded : []
  )
    .map(normalizeExceededItem)
    .sort(compareRoundsExceeded);

  const rawAction = report.recommendedAction && typeof report.recommendedAction === 'object'
    ? report.recommendedAction
    : {};
  const actionTargets = (Array.isArray(rawAction.targets) ? rawAction.targets : [])
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH));
  const actionKind = sanitizeBoundedString(rawAction.kind || 'inspect', MAX_HANDLE_LENGTH);
  const actionSummary = sanitizeBoundedString(rawAction.summary || '', MAX_SUMMARY_LENGTH);
  const actionCommand = sanitizeBoundedString(rawAction.command || '', MAX_COMMAND_LENGTH);

  const recommendedGitTrailer =
    typeof report.recommendedGitTrailer === 'string' && report.recommendedGitTrailer.trim()
      ? sanitizeBoundedString(report.recommendedGitTrailer, MAX_TRAILER_LENGTH)
      : null;

  const boardError =
    report.boardError && typeof report.boardError === 'object'
      ? {
          code: sanitizeBoundedString(report.boardError.code || 'BoardError', MAX_ERROR_CODE_LENGTH),
          message: sanitizeBoundedString(report.boardError.message || 'Invalid board', MAX_ERROR_MESSAGE_LENGTH),
        }
      : null;

  const state = WAVE_STATES.includes(report.state) ? report.state : 'board_error';
  const base = {
    schemaVersion: WAVE_DRIVER_SCHEMA_VERSION,
    flashmob:
      typeof report.flashmob === 'string' && report.flashmob.trim()
        ? sanitizeBoundedString(report.flashmob, MAX_HANDLE_LENGTH)
        : null,
    state,
    postCount: Number.isInteger(report.postCount) && report.postCount >= 0 ? report.postCount : 0,
    readyToLand: state === 'ready_to_land' && Boolean(report.readyToLand),
    maxReviewRounds:
      Number.isInteger(report.maxReviewRounds) && report.maxReviewRounds >= 0
        ? report.maxReviewRounds
        : DEFAULT_MAX_REVIEW_ROUNDS,
    gates: {
      disjointOwnership: Boolean(report.gates && report.gates.disjointOwnership),
      verified1to4: Boolean(report.gates && report.gates.verified1to4),
      idempotentBoard: Boolean(report.gates && report.gates.idempotentBoard),
    },
  };

  const buildCandidate = (
    mw,
    rfv,
    mv,
    opb,
    rre,
    targets,
    includeTrailer,
    truncated,
    omittedCount,
    includeExtras = true
  ) => {
    const obj = {
      ...base,
      missingWorkers: mw,
      readyForVerification: rfv,
      missingVerifiers: mv,
      openPushbacks: opb,
      gates: base.gates,
      recommendedAction: {
        kind: actionKind,
        targets,
        summary: actionSummary,
        command: actionCommand,
        ...(includeExtras && rawAction.microSpark ? { microSpark: rawAction.microSpark } : {}),
      },
      truncated,
      omittedCount,
    };
    if (rre.length > 0) {
      obj.reviewRoundsExceeded = rre;
    }
    if (includeExtras && report.canaryPreflight && typeof report.canaryPreflight === 'object') {
      obj.canaryPreflight = report.canaryPreflight;
    }
    if (includeExtras && report.repairWave && typeof report.repairWave === 'object') {
      obj.repairWave = report.repairWave;
    }
    if (includeExtras && report.preVerifierGate && typeof report.preVerifierGate === 'object') {
      obj.preVerifierGate = report.preVerifierGate;
    }
    if (
      includeExtras &&
      Array.isArray(report.unconfirmedHighCritical) &&
      report.unconfirmedHighCritical.length > 0
    ) {
      obj.unconfirmedHighCritical = report.unconfirmedHighCritical.slice(0, 16);
    }
    if (
      includeExtras &&
      Array.isArray(report.openDisputes) &&
      report.openDisputes.length > 0
    ) {
      obj.openDisputes = report.openDisputes.slice(0, 16);
    }
    if (Array.isArray(report.turnCapAlerts) && report.turnCapAlerts.length > 0 && !truncated) {
      obj.turnCapAlerts = report.turnCapAlerts.slice(0, 6);
      if (report.turnCapPolicy && typeof report.turnCapPolicy === 'object') {
        obj.turnCapPolicy = report.turnCapPolicy;
      }
    }
    if (includeTrailer && recommendedGitTrailer) {
      obj.recommendedGitTrailer = recommendedGitTrailer;
    }
    if (boardError) {
      obj.boardError = boardError;
    }
    return obj;
  };

  const lists = [
    openPushbacks,
    missingWorkers,
    readyForVerification,
    missingVerifiers,
    reviewRoundsExceeded,
    actionTargets,
  ];
  const totalItems = lists.reduce((acc, l) => acc + l.length, 0);

  const fullCandidate = buildCandidate(
    missingWorkers,
    readyForVerification,
    missingVerifiers,
    openPushbacks,
    reviewRoundsExceeded,
    actionTargets,
    true,
    false,
    0
  );
  if (Buffer.byteLength(JSON.stringify(fullCandidate), 'utf8') <= effectiveMaxBytes) {
    return fullCandidate;
  }

  let includeTrailer = true;
  let includeExtras = true;
  let emptyEnvelope = buildCandidate([], [], [], [], [], [], includeTrailer, totalItems > 0, totalItems, includeExtras);
  if (Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8') > effectiveMaxBytes) {
    includeTrailer = false;
    emptyEnvelope = buildCandidate([], [], [], [], [], [], false, totalItems > 0, totalItems, includeExtras);
  }
  if (Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8') > effectiveMaxBytes) {
    includeExtras = false;
    emptyEnvelope = buildCandidate([], [], [], [], [], [], false, totalItems > 0, totalItems, false);
  }
  const emptyBytes = Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8');
  if (emptyBytes > effectiveMaxBytes) {
    throw new Error(
      `Invalid maxBytes: ${effectiveMaxBytes} bytes is too small for wave verdict envelope (${emptyBytes} bytes)`
    );
  }

  const sliceByTotal = (keepCount) => {
    let remaining = keepCount;
    const sliced = [];
    for (const list of lists) {
      const take = Math.min(list.length, remaining);
      sliced.push(list.slice(0, take));
      remaining -= take;
    }
    const omitted = totalItems - keepCount;
    return buildCandidate(
      sliced[1],
      sliced[2],
      sliced[3],
      sliced[0],
      sliced[4],
      sliced[5],
      includeTrailer,
      omitted > 0,
      omitted,
      includeExtras
    );
  };

  let lo = 0;
  let hi = totalItems;
  let best = emptyEnvelope;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = sliceByTotal(mid);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= effectiveMaxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function buildRecommendedAction({
  state,
  boardRef,
  planRef,
  missingWorkers,
  readyForVerification,
  missingVerifiers,
  openPushbacks,
  reviewRoundsExceeded,
  maxReviewRounds,
  boardError,
  canaryPreflight,
  repairWave,
  preVerifierGate,
}) {
  const safeBoard = sanitizeBoundedString(boardRef || 'board.md', 96);
  const safePlan = sanitizeBoundedString(planRef || 'plan.json', 96);

  if (state === 'blocked_launch') {
    return {
      kind: 'blocked_launch',
      targets: [...missingWorkers],
      summary: sanitizeBoundedString(
        (boardError && boardError.message) ||
          'Pre-wave launch check failed after fallback retry; wave blocked and checkpoint preserved.',
        MAX_SUMMARY_LENGTH
      ),
      command: `crew-flashmob doctor --json`,
    };
  }
  if (state === 'board_error' && canaryPreflight && canaryPreflight.status === 'failed') {
    return {
      kind: 'abort_canary_failure',
      targets: [],
      summary: `Canary pre-flight failed on ${canaryPreflight.harness}; aborted ${canaryPreflight.avoidedSpawns} remaining worker spawn(s).`,
      command: `crew-flashmob doctor --json`,
    };
  }
  if (state === 'dispatch_workers') {
    if (canaryPreflight && canaryPreflight.status === 'required' && canaryPreflight.canaryHandle) {
      return {
        kind: 'spawn_canary',
        targets: [canaryPreflight.canaryHandle],
        summary: `Run 1 canary worker (@${canaryPreflight.canaryHandle}) first on unverified ${canaryPreflight.harness} before fanning out ${Math.max(0, missingWorkers.length - 1)} remaining slice(s).`,
        command: `crew-flashmob wave ingest-output --file ${safeBoard} --plan ${safePlan} --from ${canaryPreflight.canaryHandle}`,
      };
    }
    return {
      kind: 'spawn_workers',
      targets: [...missingWorkers],
      summary: `Dispatch ${missingWorkers.length} worker slice(s) in parallel and ingest each report via wave ingest-output.`,
      command: `crew-flashmob wave ingest-output --file ${safeBoard} --plan ${safePlan} --from ${missingWorkers[0] || '<worker>'}`,
    };
  }
  if (state === 'wait_workers') {
    return {
      kind: 'await_workers',
      targets: [...missingWorkers],
      summary: `Await ${missingWorkers.length} remaining worker slice(s) and ingest outputs before verifier wave.`,
      command: `crew-flashmob wave ingest-output --file ${safeBoard} --plan ${safePlan} --from ${missingWorkers[0] || '<worker>'}`,
    };
  }
  if (state === 'dispatch_verifiers') {
    const targets = missingVerifiers.length > 0 ? [...missingVerifiers] : [...readyForVerification];
    const gateNote =
      preVerifierGate && preVerifierGate.required
        ? 'Run $0 pre-verifier gate (crew-flashmob gate) until passed===true first, then dispatch '
        : 'Dispatch ';
    return {
      kind: 'spawn_verifiers',
      targets,
      summary: sanitizeBoundedString(
        `${gateNote}${missingVerifiers.length} read-only verifier(s) for ${readyForVerification.length} slice(s) and ingest verdicts.`,
        MAX_SUMMARY_LENGTH
      ),
      command: `crew-flashmob wave ingest-output --file ${safeBoard} --plan ${safePlan} --from ${missingVerifiers[0] || '<verifier>'}`,
    };
  }
  if (state === 'dispatch_repair' && repairWave) {
    const repairTargets = Array.isArray(repairWave.targetIds) ? [...repairWave.targetIds] : [];
    const sparkHint =
      repairWave.microSpark && repairWave.microSpark.active
        ? {
            active: true,
            lenses: repairWave.microSpark.recommendedLenses,
            command: `crew-flashmob microspark plan --context repair --prompt "Invert root cause for ${repairTargets.slice(0, 3).join(', ') || 'repair targets'}" --json`,
          }
        : null;
    return {
      kind: 'spawn_repair',
      targets: repairTargets,
      summary: `Dispatch bounded repair wave (maxTurns=${repairWave.maxTurns}, maxUsd=$${repairWave.maxUsd}, maxWallSec=${repairWave.maxWallSec}s) for ${repairTargets.length} target(s).`,
      command: `crew-flashmob wave next --file ${safeBoard} --plan ${safePlan} --json`,
      ...(sparkHint ? { microSpark: sparkHint } : {}),
    };
  }
  if (state === 'resolve_pushbacks') {
    const sliceTargets = [...new Set(openPushbacks.map((p) => p.slice))].sort(lexCompare);
    return {
      kind: 'route_pushbacks',
      targets: sliceTargets,
      summary: `Route ${openPushbacks.length} open pushback(s) to owning slice(s) and ingest verified fixes.`,
      command: `crew-flashmob wave ingest-output --file ${safeBoard} --plan ${safePlan} --from ${sliceTargets[0] || '<worker>'}`,
    };
  }
  if (state === 'ready_to_land') {
    return {
      kind: 'land_wave',
      targets: [],
      summary: 'All 3 landing gates passed; verify diff ownership and commit with recommendedGitTrailer.',
      command: `crew-flashmob verify-diff --handle all --plan ${safePlan} --json`,
    };
  }
  if (state === 'blocked_max_rounds') {
    const blockedSlices = [...new Set(reviewRoundsExceeded.map((r) => r.slice))].sort(lexCompare);
    return {
      kind: 'escalate_max_rounds',
      targets: blockedSlices,
      summary: `Review round cap (${maxReviewRounds}) exceeded; stop retrying and split slice or escalate.`,
      command: `crew-flashmob board audit --file ${safeBoard} --plan ${safePlan} --max-rounds ${maxReviewRounds} --json`,
    };
  }
  return {
    kind: 'fix_board',
    targets: [],
    summary: `Board failed integrity or ownership gate (${boardError ? boardError.code : 'GateFailure'}); repair board before continuing.`,
    command: `crew-flashmob board validate --file ${safeBoard} --json`,
  };
}

/**
 * Evaluate `plan` + `board.md` deterministically in `< 5 ms` and return a
 * compact (`<= 2 KiB`) state-machine verdict driving the next coordinator step.
 */
function computeWaveNextAction(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid computeWaveNextAction arguments: expected an options object');
  }

  const {
    boardPath,
    boardText: inlineBoardText,
    plan,
    planPath,
    cwd,
    maxReviewRounds,
    maxBytes = MAX_WAVE_NEXT_OUTPUT_BYTES,
    maxBoardBytes = MAX_BOARD_FILE_BYTES,
    noCanary = false,
    canaryVerified = false,
    harness = undefined,
    canaryStatus = null,
    claimsPath = undefined,
    claimsText = undefined,
    claimsSummary = null,
    repairBudget = undefined,
    failedChecks = undefined,
    launchCheck = null,
    launchBlocked = false,
    gatePassed = false,
  } = options;

  const effectiveMaxRounds = validateMaxReviewRounds(maxReviewRounds);
  const effectiveMaxBytes = validateWaveMaxBytes(maxBytes, MAX_WAVE_NEXT_OUTPUT_BYTES);
  if (!Number.isInteger(maxBoardBytes) || maxBoardBytes < 1024 || maxBoardBytes > 4 * 1024 * 1024) {
    throw new Error(`Invalid maxBoardBytes: ${String(maxBoardBytes)}`);
  }

  // Fail-closed validation of explicit RepairWaveBudget before any state transition.
  const validatedRepairBudget =
    repairBudget !== undefined && repairBudget !== null
      ? validateRepairWaveBudget(repairBudget)
      : null;

  const explicitFailedChecks = [];
  if (Array.isArray(failedChecks)) {
    for (const fc of failedChecks) {
      if (typeof fc === 'string' && fc.trim()) {
        const clean = fc.trim();
        if (!explicitFailedChecks.includes(clean)) explicitFailedChecks.push(clean);
      }
    }
  }

  const planBundle = plan !== undefined && plan !== null ? normalizeAuditPlanInput(plan) : null;
  const planRef = typeof planPath === 'string' && planPath.trim() ? planPath.trim() : 'plan.json';

  let rawBoardText = null;
  let boardRef = 'board.md';
  let slugHint = null;
  let fileReadBoardError = null;
  let unseededVirtualBoard = false;
  let resolvedBoardTarget = null;

  if (boardPath !== undefined && boardPath !== null) {
    const { resolvedTarget, stopDir, displayPath } = resolveSafeBoardPath(boardPath, cwd, 'board file');
    resolvedBoardTarget = resolvedTarget;
    boardRef = displayPath;
    slugHint = inferWaveSlugHintFromPath(resolvedTarget);
    const st = assertNotSymlinkIfExists(resolvedTarget, 'board file');
    if (!st) {
      const initialPlan = selectNormalizedPlanForBoard(planBundle, slugHint);
      const seedFlashmob = (initialPlan && initialPlan.name) || slugHint;
      if (initialPlan && seedFlashmob && slugOk(seedFlashmob)) {
        rawBoardText = synthesizeInitialBoardFromPlan(seedFlashmob, initialPlan, plan);
        unseededVirtualBoard = true;
      } else {
        fileReadBoardError = {
          code: 'BoardNotFound',
          message: `Board file does not exist: ${displayPath}`,
        };
      }
    } else {
      rawBoardText = readRegularFileBounded(resolvedTarget, maxBoardBytes, 'board file', stopDir);
    }
  } else if (typeof inlineBoardText === 'string') {
    if (Buffer.byteLength(inlineBoardText, 'utf8') > maxBoardBytes) {
      throw new Error(`Invalid boardText: exceeds ${maxBoardBytes} byte limit`);
    }
    rawBoardText = inlineBoardText;
  } else {
    throw new Error('computeWaveNextAction requires boardPath (or boardText)');
  }

  // Load optional claims ledger (explicit path/text/summary, or sibling claims.md next to boardPath).
  let effectiveClaimsSummary = null;
  if (claimsSummary && typeof claimsSummary === 'object') {
    effectiveClaimsSummary = claimsSummary;
  } else if (claimsPath !== undefined && claimsPath !== null) {
    effectiveClaimsSummary = summarizeClaimsLedger({ filePath: claimsPath, cwd });
  } else if (typeof claimsText === 'string' && claimsText.trim()) {
    effectiveClaimsSummary = summarizeParsedClaims(parseClaimsLedger(claimsText));
  } else if (resolvedBoardTarget) {
    const siblingClaimsPath = path.join(path.dirname(resolvedBoardTarget), 'claims.md');
    if (fs.existsSync(siblingClaimsPath)) {
      const sibSt = assertNotSymlinkIfExists(siblingClaimsPath, 'claims ledger');
      if (sibSt && sibSt.isFile()) {
        effectiveClaimsSummary = summarizeClaimsLedger({ filePath: siblingClaimsPath, cwd });
      }
    }
  }

  let parsedBoard = null;
  let boardError = fileReadBoardError;
  if (!boardError && rawBoardText !== null) {
    try {
      parsedBoard = parseBoard(rawBoardText);
    } catch (err) {
      if (err instanceof FlashmobError) {
        boardError = { code: err.code || 'BoardError', message: err.message || 'Invalid board' };
      } else {
        throw err;
      }
    }
  }

  if (!parsedBoard) {
    const normalizedPlan = selectNormalizedPlanForBoard(planBundle, slugHint);
    const members = normalizedPlan ? normalizedPlan.members : [];
    const workers = members.filter((m) => m.kind === 'worker');
    const verifiers = members.filter((m) => m.kind === 'verifier');
    const disjointOwnership =
      normalizedPlan !== null && workers.length > 0 && checkDisjointWriterOwnership(members);
    const missingWorkers = workers.map((w) => w.handle).sort(lexCompare);
    const missingVerifiers = verifiers.map((v) => v.handle).sort(lexCompare);

    return capWaveNextReport(
      {
        flashmob: normalizedPlan ? normalizedPlan.name : slugHint,
        state: 'board_error',
        postCount: 0,
        readyToLand: false,
        maxReviewRounds: effectiveMaxRounds,
        gates: {
          disjointOwnership,
          verified1to4: false,
          idempotentBoard: false,
        },
        missingWorkers,
        readyForVerification: [],
        missingVerifiers,
        openPushbacks: [],
        reviewRoundsExceeded: [],
        recommendedGitTrailer: normalizedPlan ? normalizedPlan.gitTrailer : null,
        boardError: boardError || { code: 'BoardError', message: 'Unable to parse board' },
        recommendedAction: buildRecommendedAction({
          state: 'board_error',
          boardRef,
          planRef,
          missingWorkers,
          readyForVerification: [],
          missingVerifiers,
          openPushbacks: [],
          reviewRoundsExceeded: [],
          maxReviewRounds: effectiveMaxRounds,
          boardError,
        }),
      },
      effectiveMaxBytes
    );
  }

  const { flashmob, posts } = parsedBoard;
  const normalizedPlan = selectNormalizedPlanForBoard(planBundle, flashmob);

  if (normalizedPlan && normalizedPlan.name && normalizedPlan.name !== flashmob) {
    boardError = {
      code: 'BoardFlashmob',
      message: `Board flashmob '${flashmob}' does not match plan name '${normalizedPlan.name}'`,
    };
  }

  let members = [];
  let rosterValid = false;
  let recommendedGitTrailer = null;

  if (normalizedPlan) {
    members = normalizedPlan.members;
    rosterValid = members.length > 0;
    recommendedGitTrailer = normalizedPlan.gitTrailer;
  } else {
    const extracted = parseRosterFromBoard(parsedBoard);
    rosterValid = extracted.valid;
    members = extracted.members;
    if (!extracted.valid && !boardError) {
      boardError = { code: 'InvalidRoster', message: extracted.error };
    }
    if (rosterValid) {
      recommendedGitTrailer = formatGitTrailer(members);
    }
  }

  const workers = members.filter((m) => m.kind === 'worker');
  const verifiers = members.filter((m) => m.kind === 'verifier');
  const workerHandleSet = new Set(workers.map((w) => w.handle));

  const allowedSenders = new Set(['coordinator']);
  for (const m of members) {
    allowedSenders.add(m.handle);
  }

  const unknownSenders = [];
  const postsBySender = new Map();
  for (const post of posts) {
    if (rosterValid && !allowedSenders.has(post.from)) {
      unknownSenders.push(post);
    }
    let list = postsBySender.get(post.from);
    if (!list) {
      list = [];
      postsBySender.set(post.from, list);
    }
    list.push(post);
  }

  if (!boardError && unknownSenders.length > 0) {
    const first = unknownSenders[0];
    boardError = {
      code: 'SpoofedSender',
      message: `Unknown sender '@${first.from}' on post #${first.number} is not in plan roster`,
    };
  }

  const missingWorkers = [];
  const latestWorkerPostNumber = new Map();
  for (const worker of workers) {
    const workerPosts = postsBySender.get(worker.handle) || [];
    if (workerPosts.length === 0) {
      missingWorkers.push(worker.handle);
    } else {
      latestWorkerPostNumber.set(worker.handle, workerPosts[workerPosts.length - 1].number);
    }
  }
  const postedWorkersCount = workers.length - missingWorkers.length;

  const readyForVerificationSet = new Set();
  const missingVerifiersSet = new Set();
  const unverifiedSliceSet = new Set();
  const openPushbacks = [];
  const reviewRoundsExceeded = [];
  const exceededKeySet = new Set();
  const sliceAssignedVerifiers = new Map();

  let verifiersReadOnly = true;
  let verifierGroupSizesOk = true;

  const recordExceeded = (sliceHandle, verifierHandle, rounds) => {
    const key = `${sliceHandle}\0${verifierHandle}`;
    if (exceededKeySet.has(key)) return;
    exceededKeySet.add(key);
    reviewRoundsExceeded.push({
      slice: sliceHandle,
      verifier: verifierHandle,
      rounds,
      maxReviewRounds: effectiveMaxRounds,
    });
  };

  for (const verifier of verifiers) {
    if (verifier.writes === true) {
      verifiersReadOnly = false;
    }
    if (verifier.checks.length > VERIFIER_GROUP_LIMIT) {
      verifierGroupSizesOk = false;
    }

    const verifierPosts = postsBySender.get(verifier.handle) || [];
    if (verifierPosts.length === 0) {
      missingVerifiersSet.add(verifier.handle);
    }

    for (const sliceHandle of verifier.checks) {
      let assigned = sliceAssignedVerifiers.get(sliceHandle);
      if (!assigned) {
        assigned = [];
        sliceAssignedVerifiers.set(sliceHandle, assigned);
      }
      assigned.push(verifier.handle);

      const completedRounds = countReviewRoundsForSlice(posts, sliceHandle, verifier.handle);
      if (completedRounds > effectiveMaxRounds) {
        recordExceeded(sliceHandle, verifier.handle, completedRounds);
      }

      const workerLastNum = latestWorkerPostNumber.get(sliceHandle);
      if (workerLastNum === undefined) {
        unverifiedSliceSet.add(sliceHandle);
        missingVerifiersSet.add(verifier.handle);
        continue;
      }

      let latestVerdict = null;
      for (let i = verifierPosts.length - 1; i >= 0; i -= 1) {
        const vp = verifierPosts[i];
        if (vp.number <= workerLastNum) break;
        if (vp.to === sliceHandle || vp.to === 'coordinator' || vp.to === 'all') {
          latestVerdict = vp;
          break;
        }
      }

      if (latestVerdict === null) {
        readyForVerificationSet.add(sliceHandle);
        unverifiedSliceSet.add(sliceHandle);
        missingVerifiersSet.add(verifier.handle);
      } else if (isRejectionVerdictBody(latestVerdict.body)) {
        const pushbackRound = completedRounds + 1;
        openPushbacks.push({
          slice: sliceHandle,
          verifier: verifier.handle,
          postNumber: latestVerdict.number,
          round: pushbackRound,
        });
        unverifiedSliceSet.add(sliceHandle);
        if (pushbackRound > effectiveMaxRounds) {
          recordExceeded(sliceHandle, verifier.handle, pushbackRound);
        }
      }
    }
  }

  let allWritersAssigned = true;
  for (const worker of workers) {
    if (worker.writes && worker.basisPersona !== 'rainmaker' && !sliceAssignedVerifiers.has(worker.handle)) {
      allWritersAssigned = false;
      unverifiedSliceSet.add(worker.handle);
    }
  }

  let allCheckTargetsValid = true;
  for (const sliceHandle of sliceAssignedVerifiers.keys()) {
    if (!workerHandleSet.has(sliceHandle)) {
      allCheckTargetsValid = false;
      unverifiedSliceSet.add(sliceHandle);
    }
  }

  const disjointOwnership = rosterValid && workers.length > 0 && checkDisjointWriterOwnership(members);
  const idempotentBoard = boardError === null && rosterValid && unknownSenders.length === 0;
  const structuralVerifierConfigOk =
    verifiersReadOnly && verifierGroupSizesOk && allCheckTargetsValid && allWritersAssigned;

  if (!boardError && !disjointOwnership) {
    boardError = {
      code: 'OverlappingOwnership',
      message: 'Gate 1 failed: writer slices have missing, invalid, or overlapping owned paths',
    };
  }
  if (!boardError && !structuralVerifierConfigOk) {
    boardError = {
      code: 'InvalidVerifierConfig',
      message: 'Gate 2 failed: verifiers must be read-only (<= 4 valid slices) covering every writer slice',
    };
  }

  const readyForVerification = [...readyForVerificationSet].sort(lexCompare);
  const missingVerifiers = [...missingVerifiersSet].sort(lexCompare);
  missingWorkers.sort(lexCompare);
  openPushbacks.sort(comparePushbacks);
  reviewRoundsExceeded.sort(compareRoundsExceeded);

  const openDisputes = Array.isArray(effectiveClaimsSummary && effectiveClaimsSummary.openDisputes)
    ? [...effectiveClaimsSummary.openDisputes].sort(lexCompare)
    : [];
  const unconfirmedHighCritical = Array.isArray(
    effectiveClaimsSummary && effectiveClaimsSummary.unconfirmedHighCritical
  )
    ? [...effectiveClaimsSummary.unconfirmedHighCritical].sort(lexCompare)
    : [];
  const pushbackSliceIds = [...new Set(openPushbacks.map((p) => p.slice))].sort(lexCompare);
  const combinedFailedChecks = [...new Set([...explicitFailedChecks, ...pushbackSliceIds])].sort(lexCompare);

  const passingSlices = workers
    .map((w) => w.handle)
    .filter(
      (handle) =>
        latestWorkerPostNumber.has(handle) &&
        !unverifiedSliceSet.has(handle) &&
        !explicitFailedChecks.includes(handle) &&
        !openDisputes.includes(handle) &&
        !unconfirmedHighCritical.includes(handle)
    )
    .sort(lexCompare);

  const hasRepairTriggers =
    openDisputes.length > 0 ||
    unconfirmedHighCritical.length > 0 ||
    explicitFailedChecks.length > 0 ||
    (validatedRepairBudget !== null && openPushbacks.length > 0);

  let repairWave = null;
  if (hasRepairTriggers) {
    const budgetToScope = validatedRepairBudget || {
      ...DEFAULT_REPAIR_WAVE_BUDGET,
      targetIds: [],
    };
    const scoped = scopeRepairWaveTargets({
      budget: budgetToScope,
      openDisputes,
      unconfirmedHighCritical,
      failedChecks: combinedFailedChecks,
      passingSlices,
    });
    if (scoped.targetIds.length > 0) {
      repairWave = {
        maxTurns: scoped.maxTurns,
        maxUsd: scoped.maxUsd,
        maxWallSec: scoped.maxWallSec,
        targetIds: scoped.targetIds,
        openDisputes,
        unconfirmedHighCritical,
        failedChecks: combinedFailedChecks,
        excludedPassingSlices: scoped.excludedPassingSlices,
      };
    }
  }

  const effectiveHarness = normalizeCanaryHarnessKey(
    harness || (plan && typeof plan.host === 'string' ? plan.host : 'unknown')
  );
  let canaryPreflight = null;
  const canaryFailed =
    canaryStatus &&
    typeof canaryStatus === 'object' &&
    String(canaryStatus.status || '').toLowerCase() === 'failed';

  if (canaryFailed) {
    const avoided =
      Number.isInteger(canaryStatus.avoidedSpawns) && canaryStatus.avoidedSpawns >= 0
        ? canaryStatus.avoidedSpawns
        : Math.max(0, missingWorkers.length - 1);
    canaryPreflight = buildCanaryPreflightTelemetry({
      status: 'failed',
      harness: canaryStatus.harness || effectiveHarness,
      elapsedMs: Number(canaryStatus.elapsedMs) || 0,
      avoidedSpawns: avoided,
      failureCategory: canaryStatus.failureCategory || 'startup',
      reason: canaryStatus.reason || 'Canary pre-flight failed',
      canaryHandle: canaryStatus.canaryHandle || missingWorkers[0] || null,
    });
    if (!boardError) {
      boardError = {
        code: 'CanaryPreflightFailed',
        message: canaryPreflight.reason || 'Canary pre-flight failed; remaining fan-out aborted',
      };
    }
  }

  const verified1to4 =
    boardError === null &&
    rosterValid &&
    structuralVerifierConfigOk &&
    missingWorkers.length === 0 &&
    missingVerifiers.length === 0 &&
    unverifiedSliceSet.size === 0 &&
    openPushbacks.length === 0 &&
    reviewRoundsExceeded.length === 0 &&
    openDisputes.length === 0 &&
    unconfirmedHighCritical.length === 0 &&
    explicitFailedChecks.length === 0;

  const readyToLand =
    disjointOwnership &&
    verified1to4 &&
    idempotentBoard &&
    missingWorkers.length === 0 &&
    missingVerifiers.length === 0 &&
    readyForVerification.length === 0 &&
    openPushbacks.length === 0 &&
    unknownSenders.length === 0 &&
    reviewRoundsExceeded.length === 0 &&
    openDisputes.length === 0 &&
    unconfirmedHighCritical.length === 0 &&
    explicitFailedChecks.length === 0;

  const isBlockedByLaunchCheck =
    Boolean(launchBlocked) ||
    (launchCheck && typeof launchCheck === 'object' && launchCheck.ok === false) ||
    posts.some((p) => p && p.number > 1 && isFailedLaunchBody(String(p.body || '')));

  if (isBlockedByLaunchCheck && !boardError) {
    boardError = {
      code: 'BlockedLaunch',
      message:
        (launchCheck && launchCheck.blockedReason) ||
        'Worker launch failed or blocked; checkpoint preserved and wave blocked.',
    };
  }

  let state;
  if (isBlockedByLaunchCheck) {
    state = 'blocked_launch';
  } else if (!idempotentBoard || !disjointOwnership || !structuralVerifierConfigOk || canaryFailed) {
    state = 'board_error';
  } else if (reviewRoundsExceeded.length > 0) {
    state = 'blocked_max_rounds';
  } else if (missingWorkers.length > 0) {
    state = postedWorkersCount === 0 ? 'dispatch_workers' : 'wait_workers';
  } else if (repairWave !== null && (validatedRepairBudget !== null || (readyForVerification.length === 0 && missingVerifiers.length === 0 && openPushbacks.length === 0))) {
    state = 'dispatch_repair';
  } else if (openPushbacks.length > 0) {
    state = 'resolve_pushbacks';
  } else if (readyForVerification.length > 0 || missingVerifiers.length > 0) {
    state = 'dispatch_verifiers';
  } else if (repairWave !== null) {
    state = 'dispatch_repair';
  } else if (readyToLand) {
    state = 'ready_to_land';
  } else {
    state = 'board_error';
  }

  if (state === 'dispatch_workers' && missingWorkers.length >= CANARY_MIN_WORKERS) {
    if (noCanary === true) {
      canaryPreflight = buildCanaryPreflightTelemetry({
        status: 'disabled',
        harness: effectiveHarness,
        elapsedMs: 0,
        avoidedSpawns: 0,
        reason: 'opt_out_no_canary',
      });
    } else if (canaryVerified === true) {
      canaryPreflight = buildCanaryPreflightTelemetry({
        status: 'skipped',
        harness: effectiveHarness,
        elapsedMs: 0,
        avoidedSpawns: 0,
        reason: 'already_verified',
      });
    } else {
      canaryPreflight = buildCanaryPreflightTelemetry({
        status: 'required',
        harness: effectiveHarness,
        elapsedMs: 0,
        avoidedSpawns: 0,
        canaryHandle: missingWorkers[0],
        reason: 'unverified_harness_fanout',
      });
    }
  }

  const turnCapAlerts = detectTurnCapAlertsInPosts(posts);
  let turnCapPolicy = null;
  if (turnCapAlerts.length > 0) {
    try {
      const { readTurnCapConfig, computeSuggestedNextMaxTurns } = require('./turn-cap-control');
      const cfg = readTurnCapConfig(options.env || process.env);
      const firstHit = turnCapAlerts[0];
      const maxLimit = turnCapAlerts.reduce((acc, a) => Math.max(acc, Number.isInteger(a.limit) ? a.limit : 0), 60);
      const suggestedMaxTurns = computeSuggestedNextMaxTurns(maxLimit, cfg);
      const baseAuditName = typeof flashmob === 'string' ? flashmob.replace(/-w\d+$/, '') : 'audit';
      turnCapPolicy = {
        default_quit: cfg.default_quit,
        promptTimeoutSeconds: cfg.promptTimeoutSeconds,
        suggestedMaxTurns,
        promptCommand: sanitizeBoundedString(
          `crew-flashmob turn-cap prompt --name ${baseAuditName} --handle ${firstHit.handle} --limit ${firstHit.limit || maxLimit}`,
          MAX_COMMAND_LENGTH
        ),
        resumeCommand: sanitizeBoundedString(
          `crew-flashmob audit-resume --name ${baseAuditName} --max-turns ${suggestedMaxTurns} --json`,
          MAX_COMMAND_LENGTH
        ),
      };
    } catch {
      turnCapPolicy = null;
    }
  }
  const rawPlanZtcp = plan && typeof plan === 'object' && plan.ztcp && typeof plan.ztcp === 'object' ? plan.ztcp : null;
  const rawPlanZtcpMode = plan && typeof plan === 'object' && typeof plan.ztcpMode === 'string' ? plan.ztcpMode : null;
  const hasWritableWorkerInPlan = workers.some((w) => w && w.writes);
  const hasRainmakerInPlan = members.some(
    (m) => m && (m.personaId === 'rainmaker' || m.basisPersona === 'rainmaker' || (Array.isArray(m.activePersonas) && m.activePersonas.includes('rainmaker')))
  );
  const planRequiresPreVerifierGate =
    hasWritableWorkerInPlan &&
    (Boolean(rawPlanZtcp && rawPlanZtcp.preVerifierGateRequired) ||
      rawPlanZtcpMode === 'pack-and-gate' ||
      rawPlanZtcpMode === 'gate-only' ||
      rawPlanZtcpMode === 'gate-and-autofix' ||
      rawPlanZtcpMode === 'pack-gate-autofix' ||
      (hasRainmakerInPlan && rawPlanZtcpMode !== 'wave-only' && rawPlanZtcpMode !== 'pack-only'));

  const preVerifierGate =
    state === 'dispatch_verifiers' && planRequiresPreVerifierGate && !gatePassed
      ? {
          required: true,
          command: sanitizeBoundedString(
            (rawPlanZtcp && rawPlanZtcp.preVerifierGateCommand) ||
              `crew-flashmob gate --plan ${sanitizeBoundedString(planRef || 'plan.json', 96)} --handle all --json`,
            MAX_COMMAND_LENGTH
          ),
        }
      : null;

  const rawWaveSpark = options.spark !== undefined ? options.spark : options.sparkMode;
  let explicitWaveSpark = null;
  if (rawWaveSpark !== undefined && rawWaveSpark !== null) {
    if (typeof rawWaveSpark !== 'string' || !['auto', 'on', 'off'].includes(rawWaveSpark.trim().toLowerCase())) {
      throw new Error(`Invalid --spark "${rawWaveSpark}": expected one of auto, on, off`);
    }
    explicitWaveSpark = rawWaveSpark.trim().toLowerCase();
  }

  if (state === 'dispatch_repair' && repairWave && explicitWaveSpark !== 'off') {
    try {
      const { evaluateMicroSparkDecision } = require('./brainstorm');
      const repairSpark = evaluateMicroSparkDecision({
        isRepairWave: true,
        retryAttempt: 2,
        sparkFlag: explicitWaveSpark,
        env: options.env || process.env,
      });
      if (repairSpark && repairSpark.active) {
        repairWave = { ...repairWave, microSpark: repairSpark };
      }
    } catch {
      // Fail-open: never break wave next on optional Micro-Spark config read
    }
  }

  const recommendedAction = buildRecommendedAction({
    state,
    boardRef,
    planRef,
    missingWorkers,
    readyForVerification,
    missingVerifiers,
    openPushbacks,
    reviewRoundsExceeded,
    maxReviewRounds: effectiveMaxRounds,
    boardError,
    canaryPreflight,
    repairWave,
    preVerifierGate,
  });

  return capWaveNextReport(
    {
      flashmob,
      state,
      postCount: unseededVirtualBoard ? 0 : posts.length,
      readyToLand,
      maxReviewRounds: effectiveMaxRounds,
      gates: {
        disjointOwnership,
        verified1to4,
        idempotentBoard,
      },
      missingWorkers,
      readyForVerification,
      missingVerifiers,
      openPushbacks,
      reviewRoundsExceeded,
      ...(canaryPreflight ? { canaryPreflight } : {}),
      ...(repairWave ? { repairWave } : {}),
      ...(preVerifierGate ? { preVerifierGate } : {}),
      ...(unconfirmedHighCritical.length > 0 ? { unconfirmedHighCritical } : {}),
      ...(openDisputes.length > 0 ? { openDisputes } : {}),
      ...(turnCapAlerts.length > 0 ? { turnCapAlerts } : {}),
      ...(turnCapPolicy ? { turnCapPolicy } : {}),
      recommendedGitTrailer,
      boardError,
      recommendedAction,
    },
    effectiveMaxBytes
  );
}

module.exports = {
  WAVE_DRIVER_SCHEMA_VERSION,
  MAX_WAVE_INGEST_OUTPUT_BYTES,
  MAX_WAVE_NEXT_OUTPUT_BYTES,
  MAX_WAVE_CLI_OUTPUT_BYTES,
  MAX_BOARD_FILE_BYTES,
  MAX_POST_BODY_BYTES,
  WAVE_STATES,
  REDACTION_TOKENS,
  isValidLuhnPan,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
  computePostDigest,
  detectTurnCapAlertsInPosts,
  capWaveNextReport,
  ingestWorkerOutput,
  computeWaveNextAction,
};
