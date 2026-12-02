'use strict';

const fs = require('fs');
const path = require('path');

const VALID_ANTIGRAVITY_MODES = new Set(['skills', 'agents']);
const AGY_RULE_START = '<!-- crew-antigravity-1x:start -->';
const AGY_RULE_END = '<!-- crew-antigravity-1x:end -->';
const AGY_RULE_BODY = `${AGY_RULE_START}
# Antigravity 1x Persona Delegation (avoid 4x custom-agent quota tax)

Antigravity CLI >= 1.5.17 bills custom plugin agents and \`define_subagent\` at **4x** quota per token (default agent, built-in \`research\`/\`self\` subagents, rules, and skills remain **1x**).
- Never call \`define_subagent\` or custom plugin agents on Antigravity.
- For quick single-persona checks, read the persona skill inline from \`~/.gemini/config/plugins/<persona>/skills/<skill>/SKILL.md\`.
- For isolated audits, reviews, or parallel work, delegate via built-in \`research\` (read-only sandbox, 1x) or \`self\` (read/write/commands, 1x) and instruct it to read \`~/.gemini/config/plugins/<persona>/agents.disabled/<role>.md\` or \`skills/<skill>/SKILL.md\`.
- For a flashmob of independent slices, you coordinate and do not edit the workers' files. Pipe the request to \`crew-flashmob plan --json\` (or \`crew flashmob plan --json\`) when installed; otherwise follow the \`crew-flashmob\` skill. Start writers with built-in \`self\` and readers with built-in \`research\`, and load the named persona skill into that helper. Mint a session persona only when no official lane fits, and do not install it.
- To revert if Google removes the 4x multiplier, re-run with \`--antigravity-mode=agents\` (or \`CREW_ANTIGRAVITY_MODE=agents\`).
${AGY_RULE_END}`;

function normalizeAntigravityMode(raw, flagName = '--antigravity-mode', opts = {}) {
  const empty = raw === undefined || raw === null || String(raw).trim() === '';
  if (empty) {
    if (opts.requireValue) {
      throw new Error(`Invalid ${flagName}: expected skills or agents`);
    }
    return 'skills';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (['skills', 'skill', '1x', 'off', 'disabled', 'false', '0'].includes(normalized)) {
    return 'skills';
  }
  if (['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1'].includes(normalized)) {
    return 'agents';
  }
  if (!VALID_ANTIGRAVITY_MODES.has(normalized)) {
    throw new Error(`Invalid ${flagName}: expected skills or agents`);
  }
  return normalized;
}

function resolveAntigravityMode(options = {}, env = process.env) {
  const safeEnv = env || process.env;
  if (options.antigravityMode !== undefined) {
    return normalizeAntigravityMode(options.antigravityMode, '--antigravity-mode', { requireValue: true });
  }
  if (safeEnv.CREW_ANTIGRAVITY_MODE !== undefined && String(safeEnv.CREW_ANTIGRAVITY_MODE).trim() !== '') {
    return normalizeAntigravityMode(safeEnv.CREW_ANTIGRAVITY_MODE, 'CREW_ANTIGRAVITY_MODE');
  }
  return 'skills';
}

function assertRealOrMissingNoSymlink(targetPath, label) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label}: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function applyAntigravityPluginMode(pluginDir, mode = 'skills') {
  const normalized = normalizeAntigravityMode(mode, '--antigravity-mode');
  assertRealOrMissingNoSymlink(pluginDir, 'Antigravity plugin dir');
  const agentsDir = path.join(pluginDir, 'agents');
  const disabledDir = path.join(pluginDir, 'agents.disabled');
  const agentsStat = assertRealOrMissingNoSymlink(agentsDir, 'Antigravity plugin agents');
  const disabledStat = assertRealOrMissingNoSymlink(disabledDir, 'Antigravity plugin agents.disabled');

  if (normalized === 'skills') {
    if (agentsStat && agentsStat.isDirectory()) {
      fs.cpSync(agentsDir, disabledDir, { recursive: true, force: true, dereference: false });
      fs.rmSync(agentsDir, { recursive: true, force: true });
      return { mode: 'skills', changed: true, activeDir: disabledDir };
    }
    return { mode: 'skills', changed: false, activeDir: disabledStat ? disabledDir : null };
  }

  if (disabledStat && disabledStat.isDirectory()) {
    fs.cpSync(disabledDir, agentsDir, { recursive: true, force: true, dereference: false });
    fs.rmSync(disabledDir, { recursive: true, force: true });
    return { mode: 'agents', changed: true, activeDir: agentsDir };
  }
  return { mode: 'agents', changed: false, activeDir: agentsStat ? agentsDir : null };
}

function syncAntigravityGlobalRule(home, mode = 'skills') {
  const normalized = normalizeAntigravityMode(mode, '--antigravity-mode');
  const geminiDir = path.join(home, '.gemini');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');
  assertRealOrMissingNoSymlink(geminiDir, 'Antigravity .gemini dir');
  const existingStat = assertRealOrMissingNoSymlink(geminiMdPath, 'Antigravity GEMINI.md');
  const existing = existingStat && existingStat.isFile() ? fs.readFileSync(geminiMdPath, 'utf8') : '';

  const blockRe = new RegExp(
    `\\n?${AGY_RULE_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${AGY_RULE_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`,
    'g'
  );
  const stripped = existing.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();

  let next;
  if (normalized === 'agents') {
    if (stripped === existing.trim()) {
      return { mode: 'agents', changed: false, path: geminiMdPath };
    }
    next = stripped ? `${stripped}\n` : '';
  } else {
    next = stripped ? `${stripped}\n\n${AGY_RULE_BODY}\n` : `${AGY_RULE_BODY}\n`;
    if (next === existing) {
      return { mode: 'skills', changed: false, path: geminiMdPath };
    }
  }

  fs.mkdirSync(geminiDir, { recursive: true });
  const suffix = `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${geminiMdPath}.${suffix}.tmp`;
  fs.writeFileSync(tmpPath, next, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, geminiMdPath);
  return { mode: normalized, changed: true, path: geminiMdPath };
}

module.exports = {
  AGY_RULE_START,
  AGY_RULE_END,
  AGY_RULE_BODY,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};
