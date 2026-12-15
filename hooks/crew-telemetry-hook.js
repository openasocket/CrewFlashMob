#!/usr/bin/env node
'use strict';
/**
 * Zero-token CrewFlashMob local telemetry hook receiver.
 * Invoked on Claude Code Stop/SessionEnd, Codex CLI notify, or Antigravity hooks.
 * Updates local SQLite session cache, `status-cache.json`, live `model_runs`,
 * and deduplicated `.local/wave-telemetry.sqlite` wave events with ZERO LLM tokens
 * and exits 0 cleanly so it never blocks an interactive CLI session.
 */

const fs = require('fs');
const { ingestHookEvent } = require('../lib/hq-telemetry');
const { maybeSpawnBackgroundUpdateCheck } = require('../lib/auto-update');

function readBoundedEventPayload(argv) {
  // Codex `notify` passes event JSON as the final CLI argument
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const tok = String(argv[i] || '').trim();
    if (tok.startsWith('{') && tok.length <= 262144) {
      try {
        return JSON.parse(tok);
      } catch {}
    }
  }
  try {
    if (process.stdin.isTTY) return {};
    const maxBytes = 262144;
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(8192);
    while (total < maxBytes) {
      let n = 0;
      try {
        n = fs.readSync(0, scratch, 0, Math.min(scratch.length, maxBytes - total), null);
      } catch (err) {
        if (err && (err.code === 'EAGAIN' || err.code === 'EINTR')) {
          continue;
        }
        break;
      }
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total <= 0) return {};
    const raw = Buffer.concat(chunks, total).toString('utf8').trim();
    if (!raw.startsWith('{')) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

try {
  const args = process.argv.slice(2);
  let harness = 'claude';
  let event = 'stop';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--harness' && args[i + 1]) {
      harness = args[i + 1];
      i += 1;
    } else if (args[i] === '--event' && args[i + 1]) {
      event = args[i + 1];
      i += 1;
    }
  }
  const payload = readBoundedEventPayload(args);
  ingestHookEvent(payload, {
    harness,
    event,
    cwd: (payload && payload.cwd) || process.cwd(),
    env: process.env,
  });
  // Non-blocking (<1ms check) 8-hour auto-update trigger when running in a CLI harness (0 stdout bytes)
  maybeSpawnBackgroundUpdateCheck({ harness, env: process.env });
} catch {
  // Fail-open on hook execution so we never interrupt user turns
}
process.exit(0);
