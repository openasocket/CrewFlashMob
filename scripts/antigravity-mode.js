'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');

const MAX_CONFIG_BYTES = 1024 * 1024;
const VALID_ANTIGRAVITY_MODES = new Set(['skills', 'agents']);
const AGY_RULE_START = '<!-- crew-antigravity-1x:start -->';
const AGY_RULE_END = '<!-- crew-antigravity-1x:end -->';
const AGY_BRIDGE_START = '<!-- crew-antigravity-bridge:start -->';
const AGY_BRIDGE_END = '<!-- crew-antigravity-bridge:end -->';
const AGY_RULE_BODY = `${AGY_RULE_START}
# Antigravity 1x Persona Delegation (avoid 4x custom-agent quota tax)

Antigravity CLI >= 1.5.17 bills custom plugin agents and \`define_subagent\` at **4x** quota per token (default agent, built-in \`research\`/\`self\` subagents, rules, and skills remain **1x**).
- Never call \`define_subagent\` or custom plugin agents on Antigravity.
- For quick single-persona checks, read the persona skill inline from \`~/.gemini/config/plugins/<persona>/skills/<skill>/SKILL.md\`.
- For isolated audits, reviews, or parallel work, delegate via built-in \`research\` (read-only sandbox, 1x) or \`self\` (read/write/commands, 1x) and instruct it to read \`~/.gemini/config/plugins/<persona>/agents.disabled/<role>.md\` or \`skills/<skill>/SKILL.md\`.
- For a flashmob of independent slices, you coordinate and do not edit the workers' files. Pipe the request to \`crew-flashmob plan --json\` (or \`crew flashmob plan --json\`) when installed; otherwise follow the \`crew-flashmob\` skill. Start writers with built-in \`self\` and readers with built-in \`research\`, and load the named persona skill into that helper. Mint a session persona only when no official lane fits, and do not install it.
- To revert if Google removes the 4x multiplier, re-run with \`--antigravity-mode=agents\` (or \`CREW_ANTIGRAVITY_MODE=agents\`).
${AGY_RULE_END}`;

function buildAntigravityDiscoveryBridgeBody(mode = 'skills') {
  const normalized = normalizeAntigravityMode(mode, '--antigravity-mode');
  const lines = [
    AGY_BRIDGE_START,
    '# Crew Standby Personas (Antigravity Discovery)',
    '',
    'Installed Crew plugins stay in standby (`disable-model-invocation: true`) under `~/.gemini/config/plugins/<role>/skills/` to keep `<skills>` compact.',
    "- When `/crew`, `/<role>`, or a project's `AGENTS.md` activates a Crew persona (or for UX, architecture, review, or security passes), read `~/.gemini/config/plugins/<role>/skills/<skill>/SKILL.md` directly.",
  ];
  if (normalized === 'skills') {
    lines.push(
      '- Keep Antigravity on **1x** billing: never call `define_subagent` or custom plugin agents (4x); run inline or delegate via built-in `research` (read-only) / `self` (read/write) loading `skills/<skill>/SKILL.md` or `agents.disabled/<role>.md`.'
    );
  }
  lines.push(AGY_BRIDGE_END);
  return lines.join('\n');
}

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

function movePluginSubtreeStaged(fromDir, toDir, toExists, label) {
  const stageDir = `${path.resolve(toDir)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  assertNotSymlinkIfExists(stageDir, `${label} staging dir`);
  try {
    if (toExists) {
      fs.cpSync(toDir, stageDir, { recursive: true, force: false, errorOnExist: true, dereference: false });
      fs.cpSync(fromDir, stageDir, { recursive: true, force: true, dereference: false });
    } else {
      fs.cpSync(fromDir, stageDir, { recursive: true, force: false, errorOnExist: true, dereference: false });
    }
    assertNoSymlinksInTree(stageDir, `${label} staging dir`);
    assertNoSymlinksInTree(toDir, label);
    assertNoSymlinksInTree(fromDir, `${label} source dir`);
    if (toExists) {
      fs.rmSync(toDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, toDir);
    fs.rmSync(fromDir, { recursive: true, force: true });
  } catch (err) {
    try {
      const st = assertNotSymlinkIfExists(stageDir, `${label} staging cleanup`);
      if (st) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup if stageDir was not created or already removed
    }
    throw err;
  }
}

function applyAntigravityPluginMode(pluginDir, mode = 'skills', stopDir = null) {
  const normalized = normalizeAntigravityMode(mode, '--antigravity-mode');
  assertNoAncestorSymlinks(pluginDir, 'Antigravity plugin dir', stopDir);
  const pluginStat = assertNoSymlinksInTree(pluginDir, 'Antigravity plugin dir');
  if (pluginStat && !pluginStat.isDirectory()) {
    throw new Error(`Invalid Antigravity plugin dir: must be a directory (${pluginDir})`);
  }
  const agentsDir = path.join(pluginDir, 'agents');
  const disabledDir = path.join(pluginDir, 'agents.disabled');
  const agentsStat = assertNoSymlinksInTree(agentsDir, 'Antigravity plugin agents');
  const disabledStat = assertNoSymlinksInTree(disabledDir, 'Antigravity plugin agents.disabled');
  if (agentsStat && !agentsStat.isDirectory()) {
    throw new Error(`Invalid Antigravity plugin agents: must be a directory (${agentsDir})`);
  }
  if (disabledStat && !disabledStat.isDirectory()) {
    throw new Error(`Invalid Antigravity plugin agents.disabled: must be a directory (${disabledDir})`);
  }

  let agentsChanged = false;
  let activeDir = null;
  if (normalized === 'skills') {
    if (agentsStat && agentsStat.isDirectory()) {
      movePluginSubtreeStaged(agentsDir, disabledDir, Boolean(disabledStat), 'Antigravity plugin agents.disabled');
      agentsChanged = true;
      activeDir = disabledDir;
    } else {
      activeDir = disabledStat ? disabledDir : null;
    }
  } else if (disabledStat && disabledStat.isDirectory()) {
    movePluginSubtreeStaged(disabledDir, agentsDir, Boolean(agentsStat), 'Antigravity plugin agents');
    agentsChanged = true;
    activeDir = agentsDir;
  } else {
    activeDir = agentsStat ? agentsDir : null;
  }

  let bridgeChanged = false;
  const rulesMdPath = path.join(pluginDir, 'rules', 'AGENTS.md');
  const rulesMdStat = assertNotSymlinkIfExists(rulesMdPath, 'Antigravity discovery bridge AGENTS.md');
  if (rulesMdStat) {
    const bridgeRes = syncAntigravityDiscoveryBridge(pluginDir, normalized, stopDir);
    bridgeChanged = Boolean(bridgeRes && bridgeRes.changed);
  }

  return {
    mode: normalized,
    changed: agentsChanged || bridgeChanged,
    activeDir,
    bridgeChanged,
  };
}

/**
 * Strictly O(N) removal of all `[startMarker .. endMarker]` blocks (including an
 * optional single surrounding newline on each side), replacing each with `\n`.
 * Avoids regex `[\s\S]*?` backtracking when `startMarker` repeats without an end.
 */
function stripMarkedBlocks(text, startMarker, endMarker) {
  const src = String(text || '');
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const startIdx = src.indexOf(startMarker, pos);
    if (startIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const endIdx = src.indexOf(endMarker, startIdx + startMarker.length);
    if (endIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const sliceEnd = startIdx > pos && src[startIdx - 1] === '\n' ? startIdx - 1 : startIdx;
    out += src.slice(pos, sliceEnd);
    out += '\n';
    let nextPos = endIdx + endMarker.length;
    if (nextPos < src.length && src[nextPos] === '\n') {
      nextPos += 1;
    }
    pos = nextPos;
  }
  return out;
}

function syncAntigravityDiscoveryBridge(pluginDir, mode = 'skills', stopDir = null) {
  const normalized = normalizeAntigravityMode(mode, '--antigravity-mode');
  assertNoAncestorSymlinks(pluginDir, 'Antigravity plugin dir', stopDir);
  const pluginStat = assertNotSymlinkIfExists(pluginDir, 'Antigravity plugin dir');
  if (pluginStat && !pluginStat.isDirectory()) {
    throw new Error(`Invalid Antigravity plugin dir: must be a directory (${pluginDir})`);
  }
  const rulesDir = path.join(pluginDir, 'rules');
  const rulesMdPath = path.join(rulesDir, 'AGENTS.md');
  assertNoAncestorSymlinks(rulesMdPath, 'Antigravity discovery bridge AGENTS.md', stopDir);
  const rulesDirStat = assertNotSymlinkIfExists(rulesDir, 'Antigravity plugin rules dir');
  if (rulesDirStat && !rulesDirStat.isDirectory()) {
    throw new Error(`Invalid Antigravity plugin rules dir: must be a directory (${rulesDir})`);
  }
  const existingStat = assertNotSymlinkIfExists(rulesMdPath, 'Antigravity discovery bridge AGENTS.md');
  if (existingStat && !existingStat.isFile()) {
    throw new Error(`Invalid Antigravity discovery bridge AGENTS.md: must be a regular file (${rulesMdPath})`);
  }
  const existing = existingStat
    ? readRegularFileBounded(rulesMdPath, MAX_CONFIG_BYTES, 'Antigravity discovery bridge AGENTS.md', stopDir)
    : '';

  const stripped = stripMarkedBlocks(existing, AGY_BRIDGE_START, AGY_BRIDGE_END)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const body = buildAntigravityDiscoveryBridgeBody(normalized);
  const next = stripped ? `${stripped}\n\n${body}\n` : `${body}\n`;

  if (next === existing) {
    return { mode: normalized, changed: false, path: rulesMdPath };
  }

  writeAtomicNoFollow(rulesMdPath, next, 'Antigravity discovery bridge AGENTS.md', 0o600, stopDir);
  return { mode: normalized, changed: true, path: rulesMdPath };
}

function syncAntigravityGlobalRule(home, mode = 'skills', stopDir = null) {
  const normalized = normalizeAntigravityMode(mode, '--antigravity-mode');
  const geminiDir = path.join(home, '.gemini');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');
  assertNoAncestorSymlinks(geminiMdPath, 'Antigravity GEMINI.md', stopDir);
  const geminiDirStat = assertNotSymlinkIfExists(geminiDir, 'Antigravity .gemini dir');
  if (geminiDirStat && !geminiDirStat.isDirectory()) {
    throw new Error(`Invalid Antigravity .gemini dir: must be a directory (${geminiDir})`);
  }
  const existingStat = assertNotSymlinkIfExists(geminiMdPath, 'Antigravity GEMINI.md');
  if (existingStat && !existingStat.isFile()) {
    throw new Error(`Invalid Antigravity GEMINI.md: must be a regular file (${geminiMdPath})`);
  }
  const existing = existingStat
    ? readRegularFileBounded(geminiMdPath, MAX_CONFIG_BYTES, 'Antigravity GEMINI.md', stopDir)
    : '';

  const stripped = stripMarkedBlocks(existing, AGY_RULE_START, AGY_RULE_END)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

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

  writeAtomicNoFollow(geminiMdPath, next, 'Antigravity GEMINI.md', 0o600, stopDir);
  return { mode: normalized, changed: true, path: geminiMdPath };
}

module.exports = {
  AGY_RULE_START,
  AGY_RULE_END,
  AGY_RULE_BODY,
  AGY_BRIDGE_START,
  AGY_BRIDGE_END,
  buildAntigravityDiscoveryBridgeBody,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityDiscoveryBridge,
  syncAntigravityGlobalRule,
  resolveCrewConfigDir,
};
