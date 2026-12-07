#!/usr/bin/env node
'use strict';
/**
 * Cross-platform, zero-token CrewFlashMob CLI status bar entrypoint.
 * Wired into Claude Code `settings.json` `statusLine` and callable from
 * Codex CLI / Antigravity CLI shell prompts.
 */

const fs = require('fs');
const { renderStatusBar } = require('../lib/status-bar');

function readOptionalLiveStdin() {
  try {
    if (process.stdin.isTTY) return null;
    const buf = Buffer.allocUnsafe(65536);
    const n = fs.readSync(0, buf, 0, buf.length, null);
    if (n <= 0) return null;
    const raw = buf.subarray(0, n).toString('utf8').trim();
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
    cwd: (livePayload && livePayload.cwd) || process.cwd(),
    env: process.env,
  });
  process.stdout.write(res.text);
} catch {
  // Never fail or pollute a user's prompt status line
  process.exit(0);
}
