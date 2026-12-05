'use strict';
/**
 * Zero-dependency Maestro `.maestro/cue.yaml` parser & schema validator.
 *
 * Matches Maestro's real Cue configuration contract (`docs/maestro-cue-configuration.md`):
 *   - Pipeline comment headers: `# Pipeline: <Name> (color: #hex)`
 *   - Top-level `subscriptions:` list with `name`, `event`, `prompt` / `prompt_file`,
 *     event-specific required fields (`interval_minutes`, `schedule_times`, `watch`,
 *     `source_session`, `fire_at`, `repo`), and optional `action` (`prompt`, `notify`,
 *     `command`, `autorun`) + `notify` / `command` / `auto_run` objects.
 *   - Optional top-level `settings:` block (`timeout_minutes`, `timeout_on_fail`,
 *     `max_concurrent`, `queue_size`, `owner_agent_id`).
 *
 * Pure Node.js stdlib only (no external YAML dependencies).
 */

const fs = require('node:fs');
const path = require('node:path');

const VALID_CUE_EVENTS = new Set([
  'time.heartbeat',
  'time.scheduled',
  'time.once',
  'file.changed',
  'task.pending',
  'agent.completed',
  'github.pr',
  'github.issue',
  'github.review',
  'github.comment',
  'github.label',
]);

const VALID_CUE_ACTIONS = new Set(['prompt', 'notify', 'command', 'autorun']);

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  // Strip trailing inline comment when unquoted
  const hashIdx = s.indexOf(' #');
  const cleaned = (hashIdx >= 0 ? s.slice(0, hashIdx) : s).trim();
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
  return cleaned;
}

function parseInlineArray(raw) {
  const inner = String(raw || '').trim();
  if (!inner.startsWith('[') || !inner.endsWith(']')) return null;
  const body = inner.slice(1, -1).trim();
  if (!body) return [];
  return body.split(',').map((item) => unquoteYamlScalar(item));
}

/**
 * Parses Maestro `.maestro/cue.yaml` into `{ pipelines, subscriptions, settings }`.
 * Supports standard block mappings, lists, inline arrays (`["09:00", "14:00"]`),
 * nested objects (`notify:`, `command:`, `filter:`), and block scalars (`prompt: |`).
 */
function parseCueYaml(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n?/g, '\n').split('\n');
  const pipelines = [];
  const subscriptions = [];
  const settings = {};

  let section = null; // 'subscriptions' | 'settings'
  let currentSub = null;
  let currentNestedKey = null; // e.g., 'notify', 'command', 'filter', 'auto_run', or list key like 'schedule_times'
  let currentNestedIndent = -1;
  let blockScalar = null; // { target, key, indent, lines }

  function flushBlockScalar() {
    if (!blockScalar) return;
    blockScalar.target[blockScalar.key] = blockScalar.lines.join('\n').trim();
    blockScalar = null;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    const pipeMatch = trimmed.match(/^#\s*Pipeline:\s*(.+?)(?:\s*\(color:\s*(#[0-9a-fA-F]{3,8})\))?\s*$/i);
    if (pipeMatch) {
      pipelines.push({ name: pipeMatch[1].trim(), color: pipeMatch[2] || null });
      continue;
    }

    if (blockScalar) {
      const indent = rawLine.search(/\S/);
      if (trimmed === '') {
        blockScalar.lines.push('');
        continue;
      }
      if (indent > blockScalar.indent) {
        blockScalar.lines.push(rawLine.slice(blockScalar.indent + 2));
        continue;
      }
      flushBlockScalar();
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.search(/\S/);

    // Top-level keys
    if (indent === 0) {
      currentNestedKey = null;
      currentNestedIndent = -1;
      if (/^subscriptions\s*:/.test(trimmed)) {
        section = 'subscriptions';
        currentSub = null;
        continue;
      }
      if (/^settings\s*:/.test(trimmed)) {
        section = 'settings';
        currentSub = null;
        continue;
      }
      section = null;
      currentSub = null;
      continue;
    }

    if (section === 'settings') {
      const kv = trimmed.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (kv) {
        const [, k, v] = kv;
        settings[k] = parseInlineArray(v) ?? unquoteYamlScalar(v);
      }
      continue;
    }

    if (section === 'subscriptions') {
      // New subscription item: `- name: ...` or `- event: ...`
      const itemMatch = rawLine.match(/^(\s*)-\s+([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (itemMatch && (!currentSub || itemMatch[1].length <= 2)) {
        currentSub = {};
        subscriptions.push(currentSub);
        currentNestedKey = null;
        currentNestedIndent = -1;
        const [, , k, v] = itemMatch;
        if (v === '|' || v === '>') {
          blockScalar = { target: currentSub, key: k, indent: itemMatch[1].length + 2, lines: [] };
        } else {
          currentSub[k] = parseInlineArray(v) ?? unquoteYamlScalar(v);
        }
        continue;
      }

      if (!currentSub) continue;

      // Nested list item under e.g. `schedule_times:` or `schedule_days:` or `fan_out:`
      const nestedListMatch = rawLine.match(/^(\s*)-\s+(.+)$/);
      if (nestedListMatch && currentNestedKey && indent >= currentNestedIndent) {
        if (!Array.isArray(currentSub[currentNestedKey])) {
          currentSub[currentNestedKey] = [];
        }
        currentSub[currentNestedKey].push(unquoteYamlScalar(nestedListMatch[2]));
        continue;
      }

      const kv = trimmed.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const [, k, v] = kv;

      // Nested object property (e.g. `notify:` -> `message:`, `level:`)
      if (currentNestedKey && indent > currentNestedIndent && currentSub[currentNestedKey] && typeof currentSub[currentNestedKey] === 'object' && !Array.isArray(currentSub[currentNestedKey])) {
        if (v === '|' || v === '>') {
          blockScalar = { target: currentSub[currentNestedKey], key: k, indent, lines: [] };
        } else {
          currentSub[currentNestedKey][k] = parseInlineArray(v) ?? unquoteYamlScalar(v);
        }
        continue;
      }

      // Subscription-level property
      currentNestedKey = null;
      currentNestedIndent = -1;
      if (v === '|' || v === '>') {
        blockScalar = { target: currentSub, key: k, indent, lines: [] };
      } else if (v === '') {
        // Could become an array or nested object on subsequent lines
        const listKeys = new Set(['schedule_times', 'schedule_days', 'fan_out', 'fan_out_ids', 'source_session', 'source_session_ids', 'source_sub', 'gh_labels']);
        currentSub[k] = listKeys.has(k) ? [] : {};
        currentNestedKey = k;
        currentNestedIndent = indent;
      } else {
        currentSub[k] = parseInlineArray(v) ?? unquoteYamlScalar(v);
      }
    }
  }

  flushBlockScalar();
  return { pipelines, subscriptions, settings };
}

/**
 * Validates a parsed `.maestro/cue.yaml` against Maestro's schema rules,
 * optionally verifying every `prompt_file` exists inside `workspaceRoot`.
 */
function validateCueConfig(parsed, workspaceRoot = null) {
  const errors = [];
  const subs = Array.isArray(parsed && parsed.subscriptions) ? parsed.subscriptions : [];
  if (subs.length === 0) {
    errors.push('subscriptions list is missing or empty');
  }

  const seenNames = new Set();
  for (let i = 0; i < subs.length; i += 1) {
    const sub = subs[i];
    const tag = sub && sub.name ? `subscription '${sub.name}'` : `subscription[${i}]`;

    if (!sub || typeof sub.name !== 'string' || !sub.name.trim()) {
      errors.push(`${tag}: missing required 'name'`);
    } else if (seenNames.has(sub.name)) {
      errors.push(`${tag}: duplicate subscription name`);
    } else {
      seenNames.add(sub.name);
    }

    if (!sub || !VALID_CUE_EVENTS.has(sub.event)) {
      errors.push(`${tag}: invalid or missing event '${sub ? sub.event : ''}'`);
    }

    const action = sub && sub.action ? String(sub.action) : 'prompt';
    if (!VALID_CUE_ACTIONS.has(action)) {
      errors.push(`${tag}: invalid action '${action}'`);
    }

    if (action === 'prompt') {
      const hasPrompt = typeof sub.prompt === 'string' && sub.prompt.trim().length > 0;
      const hasPromptFile = typeof sub.prompt_file === 'string' && sub.prompt_file.trim().length > 0;
      if (!hasPrompt && !hasPromptFile) {
        errors.push(`${tag}: action 'prompt' requires 'prompt' or 'prompt_file'`);
      }
      if (hasPromptFile && workspaceRoot) {
        const resolved = path.resolve(workspaceRoot, sub.prompt_file);
        if (!resolved.startsWith(path.resolve(workspaceRoot) + path.sep) || !fs.existsSync(resolved)) {
          errors.push(`${tag}: prompt_file not found inside workspace (${sub.prompt_file})`);
        }
      }
    }

    if (action === 'notify') {
      if (!sub.notify || typeof sub.notify !== 'object' || !String(sub.notify.message || '').trim()) {
        errors.push(`${tag}: action 'notify' requires notify.message`);
      }
    }

    if (sub.event === 'time.heartbeat') {
      if (typeof sub.interval_minutes !== 'number' || sub.interval_minutes <= 0) {
        errors.push(`${tag}: time.heartbeat requires positive numeric interval_minutes`);
      }
    }
    if (sub.event === 'time.scheduled') {
      if (!Array.isArray(sub.schedule_times) || sub.schedule_times.length === 0) {
        errors.push(`${tag}: time.scheduled requires non-empty schedule_times`);
      }
    }
    if (sub.event === 'file.changed' || sub.event === 'task.pending') {
      if (typeof sub.watch !== 'string' || !sub.watch.trim()) {
        errors.push(`${tag}: ${sub.event} requires 'watch' glob pattern`);
      }
    }
    if (sub.event === 'agent.completed') {
      if (!sub.source_session || (Array.isArray(sub.source_session) && sub.source_session.length === 0)) {
        errors.push(`${tag}: agent.completed requires 'source_session'`);
      }
    }
  }

  const settings = (parsed && parsed.settings) || {};
  if (settings.timeout_minutes !== undefined && (typeof settings.timeout_minutes !== 'number' || settings.timeout_minutes <= 0)) {
    errors.push(`settings.timeout_minutes must be a positive number`);
  }
  if (settings.max_concurrent !== undefined && (typeof settings.max_concurrent !== 'number' || settings.max_concurrent < 1 || settings.max_concurrent > 10)) {
    errors.push(`settings.max_concurrent must be between 1 and 10`);
  }

  return {
    ok: errors.length === 0,
    errors,
    subscriptions: subs,
    pipelines: (parsed && parsed.pipelines) || [],
    settings,
  };
}

module.exports = {
  VALID_CUE_EVENTS,
  VALID_CUE_ACTIONS,
  parseCueYaml,
  validateCueConfig,
};
