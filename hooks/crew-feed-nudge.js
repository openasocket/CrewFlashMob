#!/usr/bin/env node
'use strict';
/**
 * Opt-in, zero-token, KV-cache-safe CrewFlashMob Urgent Feed Nudge Hook
 * (`hooks/crew-feed-nudge.js`) for Claude Code / Codex `PostToolUse` integration.
 *
 * Contract:
 * - Runs strictly with `urgentOnly: true` in `< 5 ms`.
 * - When no URGENT items exist (`emitBytes === 0`), emits **0 bytes** on stdout
 *   and exits `0` silently, preserving 100% prompt KV-cache prefix hits.
 * - When URGENT items (`@mention`, `[PUSHBACK]`, `[BLOCKED]`, `[REJECTED]`,
 *   coordinator `[CONTRACT]` pin, or owned-file citation) arrive since the
 *   agent's cursor, advances `.crew/flashmob/<slug>/cursors.json` atomically
 *   (`0o600`) and emits a compact `<= 4 KiB` alert once.
 */

const fs = require('fs');
const path = require('path');
const { buildAgentFeed, formatBoardFeedHuman, DEFAULT_FEED_MAX_BYTES } = require('../lib/board-feed');
const { assertNoAncestorSymlinks, readRegularFileBounded } = require('../lib/fs-safe');
const { slugOk } = require('../lib/flashmob');

const MAX_HOOK_STDIN_BYTES = 64 * 1024;
const MAX_HOOK_PLAN_BYTES = 512 * 1024;

function readOptionalHookStdin(io = {}) {
  if (typeof io.readStdin === 'function') {
    try {
      const raw = io.readStdin();
      return typeof raw === 'string' && raw.trim().startsWith('{') ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  try {
    if (process.stdin.isTTY) return null;
    const buf = Buffer.allocUnsafe(MAX_HOOK_STDIN_BYTES);
    const n = fs.readSync(0, buf, 0, buf.length, null);
    if (n <= 0) return null;
    const raw = buf.subarray(0, n).toString('utf8').trim();
    if (!raw.startsWith('{')) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function runFeedNudge(argv = [], io = {}) {
  const env = io.env || process.env;
  let boardPath = env.CREW_BOARD_FILE || '';
  let handle = env.CREW_SLICE_HANDLE || env.CREW_AGENT_HANDLE || '';
  let planPath = env.CREW_PLAN_FILE || '';
  let cwd = io.cwd || '';
  let format = 'auto';
  let advanceCursor = true;
  let maxBytes = DEFAULT_FEED_MAX_BYTES;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file' && argv[i + 1]) {
      boardPath = argv[i + 1];
      i += 1;
    } else if (arg === '--for' && argv[i + 1]) {
      handle = argv[i + 1];
      i += 1;
    } else if (arg === '--plan' && argv[i + 1]) {
      planPath = argv[i + 1];
      i += 1;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = argv[i + 1];
      i += 1;
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[i + 1].trim().toLowerCase();
      i += 1;
    } else if (arg === '--max-bytes' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(parsed) && parsed >= 256 && parsed <= 8192) {
        maxBytes = parsed;
      }
      i += 1;
    } else if (arg === '--no-advance-cursor') {
      advanceCursor = false;
    } else if (arg === '--urgent-only' || arg === '--advance-cursor') {
      // Explicit flags accepted for symmetry with `crew-flashmob board feed`
    }
  }

  const trimmedHandle = String(handle || '').trim().toLowerCase();
  const trimmedBoard = String(boardPath || '').trim();
  if (!trimmedBoard || !slugOk(trimmedHandle) || trimmedHandle === 'all') {
    return { exitCode: 0, stdout: '', emitBytes: 0, skipped: true };
  }

  const hookPayload = readOptionalHookStdin(io);
  const effectiveCwd =
    (typeof cwd === 'string' && cwd.trim()) ||
    (hookPayload && typeof hookPayload.cwd === 'string' && hookPayload.cwd.trim()) ||
    undefined;

  let plan;
  if (planPath && planPath.trim()) {
    const resolvedPlan =
      effectiveCwd && !path.isAbsolute(planPath)
        ? path.resolve(effectiveCwd, planPath.trim())
        : path.resolve(planPath.trim());
    assertNoAncestorSymlinks(resolvedPlan, 'plan file');
    plan = JSON.parse(readRegularFileBounded(resolvedPlan, MAX_HOOK_PLAN_BYTES, 'plan file'));
  }

  const feed = buildAgentFeed({
    boardPath: trimmedBoard,
    plan,
    handle: trimmedHandle,
    urgentOnly: true,
    advanceCursor,
    maxBytes,
    cwd: effectiveCwd,
  });

  if (!feed || feed.emitBytes === 0 || !Array.isArray(feed.urgent) || feed.urgent.length === 0) {
    return { exitCode: 0, stdout: '', emitBytes: 0, feed };
  }

  const effectiveFormat =
    format === 'auto'
      ? hookPayload && hookPayload.hook_event_name === 'PostToolUse'
        ? 'claude'
        : 'text'
      : format;

  let stdout = '';
  if (effectiveFormat === 'json') {
    stdout = `${JSON.stringify(feed)}\n`;
  } else if (effectiveFormat === 'claude') {
    const human = formatBoardFeedHuman(feed).trim();
    stdout = `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: human,
      },
    })}\n`;
  } else {
    stdout = formatBoardFeedHuman(feed);
  }

  return {
    exitCode: 0,
    stdout,
    emitBytes: Buffer.byteLength(stdout, 'utf8'),
    feed,
  };
}

if (require.main === module) {
  try {
    const res = runFeedNudge(process.argv.slice(2));
    if (res.stdout && res.emitBytes > 0) {
      process.stdout.write(res.stdout);
    }
  } catch {
    // Fail-open on interactive hook execution so a missing/corrupt board never blocks tool use
  }
  process.exit(0);
}

module.exports = {
  runFeedNudge,
};
