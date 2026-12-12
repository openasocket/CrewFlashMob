#!/usr/bin/env node
'use strict';
/**
 * Cross-platform, zero-token CrewFlashMob CLI status bar entrypoint.
 * Wired into Claude Code `settings.json` `statusLine` and callable from
 * Codex CLI / Antigravity CLI shell prompts.
 */

const fs = require('fs');
const { renderStatusBar } = require('../lib/status-bar');
const { maybeSpawnBackgroundUpdateCheck } = require('../lib/auto-update');

const MAX_LIVE_STDIN_BYTES = 64 * 1024;

function readOptionalLiveStdin() {
  try {
    if (process.stdin.isTTY) return null;
    const chunks = [];
    const buf = Buffer.allocUnsafe(8192);
    let total = 0;
    let eagainRetries = 0;
    while (total < MAX_LIVE_STDIN_BYTES) {
      let n = 0;
      try {
        n = fs.readSync(0, buf, 0, Math.min(buf.length, MAX_LIVE_STDIN_BYTES - total), null);
      } catch (err) {
        if (err && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK') && eagainRetries < 5) {
          eagainRetries += 1;
          continue;
        }
        break;
      }
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total <= 0) return null;
    const raw = Buffer.concat(chunks, total).toString('utf8').trim();
    if (!raw.startsWith('{')) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

try {
  const args = process.argv.slice(2);
  let harness = 'claude';
  let format = 'ansi';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--harness' && args[i + 1]) {
      harness = args[i + 1];
      i += 1;
    } else if (args[i] === '--format' && args[i + 1]) {
      format = args[i + 1];
      i += 1;
    }
  }
  const livePayload = readOptionalLiveStdin();
  const res = renderStatusBar({
    harness,
    format,
    livePayload,
    trailingNewline: false,
    cwd: (livePayload && livePayload.cwd) || process.cwd(),
    env: process.env,
  });
  process.stdout.write(res.text);
  // Non-blocking (<1ms check) 8-hour auto-update trigger when running in a CLI harness
  try {
    maybeSpawnBackgroundUpdateCheck({ harness, env: process.env });
  } catch {
    // Fail-open; never slow down or pollute statusLine
  }
} catch {
  // Never fail or pollute a user's prompt status line
  process.exit(0);
}
