'use strict';

/**
 * CrewFlashMob Managed Personas Mode (`scripts/managed-personas-mode.js`)
 *
 * Ensures that when CrewFlashMob installs/manages the 16 Crew personas across
 * local harnesses, personas expose their direct `/command` skills cleanly
 * WITHOUT registering 16x standalone hooks, 28 eager custom agents, or 16 eager
 * AGENTS.md context files on every prompt:
 *
 *   - Claude Code : sets `enabledPlugins["<persona>@<persona>"] = false` (keeping
 *                   `plugins/cache/` intact for on-demand `--plugin-dir` & `Read(skillPath)`),
 *                   mirrors primary `/<persona>` command skills into `~/.claude/skills/`
 *                   (Option A default; configurable `primary|all|none`), and wires ONE
 *                   shared JIT hook dispatcher (`hooks/crew-hook-dispatcher.js`) into
 *                   `settings.json` (migrating any stale external dispatcher entries while
 *                   preserving all non-Crew hooks).
 *   - Cursor      : prunes all 16 per-persona `hooks/cursor-adapter.js` entries from
 *                   `~/.cursor/hooks.json`, wires ONE shared JIT dispatcher entry per event,
 *                   and strips `"hooks"` from installed persona `.cursor-plugin/plugin.json`
 *                   while keeping `"skills"` intact.
 *   - Gemini CLI  : removes eager `"contextFileName": "AGENTS.md"` from installed persona
 *                   `gemini-extension.json` manifests so inactive personas don't inject
 *                   16 full `AGENTS.md` files on every turn.
 *   - Pi/OpenCode : moves per-persona hook scripts (`<id>.js|mjs`) into `extensions.disabled/`
 *                   or `plugins.disabled/` while preserving their `skills/`.
 *
 * 100% reversible via `--persona-mode=standalone` (or `CREW_PERSONA_MODE=standalone`).
 * Fail-closed against symlinks (`lstatSync`) and atomic on every file/dir write.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  getHomeDir,
} = require('../lib/fs-safe');
const { KNOWN_PERSONAS } = require('../hooks/crew-hook-dispatcher');

const PERSONA_MODES = Object.freeze(['managed', 'standalone']);
const PERSONA_COMMAND_MODES = Object.freeze(['primary', 'all', 'none']);
const DEFAULT_PERSONA_MODE = 'managed';
const DEFAULT_PERSONA_COMMANDS = 'primary';
const MAX_CONFIG_BYTES = 1024 * 1024;
const HOOK_BACKSTOP_TIMEOUT_SEC = 30;
const MANAGED_SKILLS_MANIFEST_FILE = '.crew-flashmob-managed.json';
const KNOWN_PERSONA_SET = new Set(KNOWN_PERSONAS);

const CLAUDE_DISPATCHER_EVENTS = Object.freeze([
  Object.freeze({ event: 'SessionStart', arg: 'session-start', matcher: 'startup|resume|clear|compact' }),
  Object.freeze({ event: 'SubagentStart', arg: 'subagent-start', matcher: '' }),
  Object.freeze({ event: 'UserPromptSubmit', arg: 'user-prompt-submit', matcher: '' }),
  Object.freeze({ event: 'PreToolUse', arg: 'pre-tool-use', matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash' }),
]);

const CURSOR_DISPATCHER_EVENTS = Object.freeze([
  'sessionStart',
  'subagentStart',
  'beforeSubmitPrompt',
  'preToolUse',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lstatExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function resolveStopDir(targetRoot, home) {
  const resolvedHome = path.resolve(home);
  const resolvedTarget = path.resolve(targetRoot);
  const insideHome =
    resolvedTarget === resolvedHome || resolvedTarget.startsWith(`${resolvedHome}${path.sep}`);
  return insideHome ? resolvedHome : path.dirname(resolvedTarget);
}

function normalizePersonaMode(raw, flagName = '--persona-mode', opts = {}) {
  const empty = raw === undefined || raw === null || String(raw).trim() === '';
  if (empty) {
    if (opts.requireValue) {
      throw new Error(`Invalid ${flagName}: expected managed or standalone`);
    }
    return DEFAULT_PERSONA_MODE;
  }
  const value = String(raw).trim().toLowerCase();
  if (value === 'managed' || value === 'commands-only' || value === 'jit') return 'managed';
  if (value === 'standalone' || value === 'full') return 'standalone';
  throw new Error(`Invalid ${flagName} value "${String(raw).trim()}": expected managed or standalone`);
}

function resolvePersonaMode(options = {}, env = process.env) {
  if (options && options.personaMode !== undefined && options.personaMode !== null && String(options.personaMode).trim() !== '') {
    return normalizePersonaMode(options.personaMode, '--persona-mode', { requireValue: true });
  }
  const safeEnv = env || process.env;
  if (safeEnv && typeof safeEnv.CREW_PERSONA_MODE === 'string' && safeEnv.CREW_PERSONA_MODE.trim()) {
    return normalizePersonaMode(safeEnv.CREW_PERSONA_MODE, 'CREW_PERSONA_MODE', { requireValue: true });
  }
  return DEFAULT_PERSONA_MODE;
}

function normalizePersonaCommands(raw, flagName = '--persona-commands', opts = {}) {
  const empty = raw === undefined || raw === null || String(raw).trim() === '';
  if (empty) {
    if (opts.requireValue) {
      throw new Error(`Invalid ${flagName}: expected primary, all, or none`);
    }
    return DEFAULT_PERSONA_COMMANDS;
  }
  const value = String(raw).trim().toLowerCase();
  if (PERSONA_COMMAND_MODES.includes(value)) return value;
  throw new Error(`Invalid ${flagName} value "${String(raw).trim()}": expected primary, all, or none`);
}

function resolvePersonaCommands(options = {}, env = process.env) {
  if (options && options.personaCommands !== undefined && options.personaCommands !== null && String(options.personaCommands).trim() !== '') {
    return normalizePersonaCommands(options.personaCommands, '--persona-commands', { requireValue: true });
  }
  const safeEnv = env || process.env;
  if (safeEnv && typeof safeEnv.CREW_PERSONA_COMMANDS === 'string' && safeEnv.CREW_PERSONA_COMMANDS.trim()) {
    return normalizePersonaCommands(safeEnv.CREW_PERSONA_COMMANDS, 'CREW_PERSONA_COMMANDS', { requireValue: true });
  }
  return DEFAULT_PERSONA_COMMANDS;
}

function resolveNodeCommandToken(nodeBin = process.execPath) {
  if (
    typeof nodeBin === 'string' &&
    nodeBin.trim() &&
    !/["\r\n\0]/.test(nodeBin) &&
    path.isAbsolute(nodeBin)
  ) {
    return `"${nodeBin}"`;
  }
  return 'node';
}

function readJsonFileOptional(filePath, label, stopDir = null) {
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const st = assertNotSymlinkIfExists(filePath, label);
  if (!st) return { exists: false, data: null };
  if (!st.isFile()) throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  const raw = readRegularFileBounded(filePath, MAX_CONFIG_BYTES, label, stopDir);
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid ${label}: root must be a JSON object`);
  }
  return { exists: true, data: parsed };
}

function compareSemverDesc(a, b) {
  const pa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(b).localeCompare(String(a));
}

function findCachedPersonaPluginDir(claudeRoot, personaId, installedPlugins, stopDir) {
  const key = `${personaId}@${personaId}`;
  if (installedPlugins && Array.isArray(installedPlugins[key]) && isPlainObject(installedPlugins[key][0])) {
    const rawPath = installedPlugins[key][0].installPath;
    if (typeof rawPath === 'string' && rawPath.trim()) {
      const candidate = path.resolve(rawPath.trim());
      try {
        assertNoAncestorSymlinks(candidate, `${personaId} installPath`, stopDir);
        const st = assertNotSymlinkIfExists(candidate, `${personaId} installPath`);
        if (st && st.isDirectory()) return candidate;
      } catch {
        // Fall through to cache probe
      }
    }
  }

  const cacheBase = path.join(claudeRoot, 'plugins', 'cache', personaId, personaId);
  try {
    assertNoAncestorSymlinks(cacheBase, `${personaId} cache dir`, stopDir);
    const st = assertNotSymlinkIfExists(cacheBase, `${personaId} cache dir`);
    if (st && st.isDirectory()) {
      const versions = fs.readdirSync(cacheBase).sort(compareSemverDesc);
      for (const ver of versions) {
        const verDir = path.join(cacheBase, ver);
        const verSt = assertNotSymlinkIfExists(verDir, `${personaId} cache version`);
        if (verSt && verSt.isDirectory()) return verDir;
      }
    }
  } catch {
    // Ignore missing/invalid cache dir
  }

  const mpDir = path.join(claudeRoot, 'plugins', 'marketplaces', personaId);
  try {
    assertNoAncestorSymlinks(mpDir, `${personaId} marketplace dir`, stopDir);
    const st = assertNotSymlinkIfExists(mpDir, `${personaId} marketplace dir`);
    if (st && st.isDirectory()) return mpDir;
  } catch {
    // Ignore missing marketplace dir
  }
  return null;
}

function findFlashmobClaudeDispatcherPath(claudeRoot, installedPlugins, stopDir, dryRun = false) {
  const dir = findCachedPersonaPluginDir(claudeRoot, 'crew-flashmob', installedPlugins, stopDir);
  if (!dir) return null;
  const candidate = path.join(dir, 'hooks', 'crew-hook-dispatcher.js');
  try {
    assertNoAncestorSymlinks(candidate, 'CrewFlashMob Claude dispatcher', stopDir);
    const st = assertNotSymlinkIfExists(candidate, 'CrewFlashMob Claude dispatcher');
    if (st && st.isFile()) return candidate;
    if (dryRun && !st) return candidate;
  } catch {
    return null;
  }
  return null;
}

function copySkillDirAtomic(srcDir, dstDir, label, stopDir) {
  assertNoAncestorSymlinks(dstDir, label, stopDir);
  assertNoSymlinksInTree(srcDir, `source ${label}`);
  const existing = assertNoSymlinksInTree(dstDir, label);
  if (existing && !existing.isDirectory()) {
    throw new Error(`Invalid ${label}: must be a directory (${dstDir})`);
  }

  const stageDir = `${dstDir}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  assertNotSymlinkIfExists(stageDir, `${label} staging dir`);
  try {
    fs.cpSync(srcDir, stageDir, {
      recursive: true,
      force: false,
      errorOnExist: true,
      dereference: false,
    });
    // Strip Codex-only agents/openai.yaml inside skill dirs if present
    const nestedAgents = path.join(stageDir, 'agents');
    const nestedSt = assertNoSymlinksInTree(nestedAgents, `${label}/agents`);
    if (nestedSt && nestedSt.isDirectory()) {
      fs.rmSync(nestedAgents, { recursive: true, force: true });
    }
    assertNoSymlinksInTree(stageDir, `${label} staging dir`);
    const preSwap = assertNoSymlinksInTree(dstDir, label);
    if (preSwap) {
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, dstDir);
  } catch (err) {
    try {
      const st = assertNotSymlinkIfExists(stageDir, `${label} staging cleanup`);
      if (st) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
}

function collectPersonaCommandSkills(pluginDir, personaId, personaCommands) {
  if (personaCommands === 'none') return [];
  const skillsRoot = path.join(pluginDir, 'skills');
  const rootSt = assertNotSymlinkIfExists(skillsRoot, `${personaId} skills dir`);
  if (!rootSt || !rootSt.isDirectory()) return [];

  const entries = [];
  if (personaCommands === 'primary') {
    const primaryDir = path.join(skillsRoot, personaId);
    const primarySt = assertNotSymlinkIfExists(primaryDir, `${personaId} primary skill`);
    const skillMd = path.join(primaryDir, 'SKILL.md');
    const mdSt = primarySt && primarySt.isDirectory() ? assertNotSymlinkIfExists(skillMd, `${personaId} SKILL.md`) : null;
    if (mdSt && mdSt.isFile()) {
      entries.push({ slug: personaId, srcDir: primaryDir, personaId });
    }
    return entries;
  }

  for (const name of fs.readdirSync(skillsRoot).sort()) {
    if (!/^[a-z][a-z0-9-]{1,63}$/i.test(name)) continue;
    const subDir = path.join(skillsRoot, name);
    const subSt = assertNotSymlinkIfExists(subDir, `${personaId} skill ${name}`);
    if (!subSt || !subSt.isDirectory()) continue;
    const mdSt = assertNotSymlinkIfExists(path.join(subDir, 'SKILL.md'), `${personaId} skill ${name}/SKILL.md`);
    if (mdSt && mdSt.isFile()) {
      entries.push({ slug: name, srcDir: subDir, personaId });
    }
  }
  return entries;
}

function syncClaudeManagedPersonaSkills(claudeRoot, installedPersonasMap, personaMode, personaCommands, stopDir, dryRun) {
  const skillsRoot = path.join(claudeRoot, 'skills');
  const manifestPath = path.join(skillsRoot, MANAGED_SKILLS_MANIFEST_FILE);

  let prevManaged = [];
  if (lstatExists(skillsRoot)) {
    assertNoAncestorSymlinks(skillsRoot, 'Claude skills dir', stopDir);
    const rootSt = assertNotSymlinkIfExists(skillsRoot, 'Claude skills dir');
    if (rootSt && !rootSt.isDirectory()) {
      throw new Error(`Invalid Claude skills dir: must be a directory (${skillsRoot})`);
    }
    const prev = readJsonFileOptional(manifestPath, 'CrewFlashMob managed skills manifest', stopDir);
    if (prev.exists && Array.isArray(prev.data.managedSlugs)) {
      prevManaged = prev.data.managedSlugs.filter((s) => typeof s === 'string' && /^[a-z][a-z0-9-]{1,63}$/i.test(s));
    }
  }

  const desired = new Map();
  if (personaMode === 'managed' && personaCommands !== 'none') {
    for (const [personaId, pluginDir] of installedPersonasMap.entries()) {
      for (const item of collectPersonaCommandSkills(pluginDir, personaId, personaCommands)) {
        if (!desired.has(item.slug)) {
          desired.set(item.slug, item);
        }
      }
    }
  }

  const toPrune = prevManaged.filter((slug) => !desired.has(slug));
  const desiredSlugs = [...desired.keys()].sort();

  if (dryRun) {
    return {
      mirrored: desiredSlugs,
      pruned: toPrune,
      changed: desiredSlugs.length > 0 || toPrune.length > 0,
    };
  }

  if (desiredSlugs.length > 0 || prevManaged.length > 0) {
    assertNoAncestorSymlinks(skillsRoot, 'Claude skills dir', stopDir);
    fs.mkdirSync(skillsRoot, { recursive: true });
  }

  for (const slug of toPrune) {
    const dst = path.join(skillsRoot, slug);
    const st = assertNoSymlinksInTree(dst, `Claude managed skill ${slug}`);
    if (st && st.isDirectory()) {
      fs.rmSync(dst, { recursive: true, force: true });
    }
  }

  for (const slug of desiredSlugs) {
    const item = desired.get(slug);
    const dst = path.join(skillsRoot, slug);
    copySkillDirAtomic(item.srcDir, dst, `Claude managed skill ${slug}`, stopDir);
  }

  if (desiredSlugs.length > 0) {
    const payload = {
      schemaVersion: 1,
      managedBy: 'crew-flashmob',
      personaMode,
      personaCommands,
      managedSlugs: desiredSlugs,
      updatedAt: new Date().toISOString(),
    };
    writeAtomicNoFollow(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, 'CrewFlashMob managed skills manifest', 0o600, stopDir);
  } else if (lstatExists(manifestPath)) {
    assertNotSymlinkIfExists(manifestPath, 'CrewFlashMob managed skills manifest');
    fs.rmSync(manifestPath, { force: true });
  }

  return {
    mirrored: desiredSlugs,
    pruned: toPrune,
    changed: desiredSlugs.length > 0 || toPrune.length > 0,
  };
}

function isDispatcherHookGroup(group) {
  return (
    isPlainObject(group) &&
    Array.isArray(group.hooks) &&
    group.hooks.some((h) => isPlainObject(h) && typeof h.command === 'string' && h.command.includes('crew-hook-dispatcher.js'))
  );
}

function applyManagedClaudeRoot(claudeRoot, home, options = {}) {
  const personaMode = options.personaMode || DEFAULT_PERSONA_MODE;
  const personaCommands = options.personaCommands || DEFAULT_PERSONA_COMMANDS;
  const noDispatcher = Boolean(options.noDispatcher);
  const dryRun = Boolean(options.dryRun);
  const nodeBin = options.nodeBin || process.execPath;
  const stopDir = resolveStopDir(claudeRoot, home);

  if (!lstatExists(claudeRoot)) {
    return { claudeRoot, detected: false, changed: false, disabledPersonas: [], enabledPersonas: [], mirroredSkills: [], prunedSkills: [], dispatcherWired: false };
  }

  assertNoAncestorSymlinks(claudeRoot, 'Claude config root', stopDir);
  const rootSt = assertNotSymlinkIfExists(claudeRoot, 'Claude config root');
  if (!rootSt || !rootSt.isDirectory()) {
    throw new Error(`Invalid Claude config root: must be a directory (${claudeRoot})`);
  }

  const settingsFile = path.join(claudeRoot, 'settings.json');
  const installedFile = path.join(claudeRoot, 'plugins', 'installed_plugins.json');

  const settingsRes = readJsonFileOptional(settingsFile, 'Claude settings.json', stopDir);
  const installedRes = readJsonFileOptional(installedFile, 'Claude installed_plugins.json', stopDir);
  const settings = settingsRes.exists ? settingsRes.data : {};
  const installedPlugins = installedRes.exists && isPlainObject(installedRes.data.plugins)
    ? installedRes.data.plugins
    : {};

  if (settings.enabledPlugins !== undefined && !isPlainObject(settings.enabledPlugins)) {
    throw new Error('Invalid Claude settings.json.enabledPlugins: expected a JSON object');
  }
  if (settings.hooks !== undefined && !isPlainObject(settings.hooks)) {
    throw new Error('Invalid Claude settings.json.hooks: expected a JSON object');
  }

  const enabledPlugins = isPlainObject(settings.enabledPlugins) ? { ...settings.enabledPlugins } : {};
  const hooksObj = isPlainObject(settings.hooks) ? { ...settings.hooks } : {};

  // Discover all installed official Crew personas in this Claude root
  const installedPersonasMap = new Map();
  for (const id of KNOWN_PERSONAS) {
    const dir = findCachedPersonaPluginDir(claudeRoot, id, installedPlugins, stopDir);
    if (dir) {
      installedPersonasMap.set(id, dir);
    }
  }

  const disabledPersonas = [];
  const enabledPersonas = [];
  let settingsChanged = false;

  if (personaMode === 'managed') {
    for (const id of KNOWN_PERSONAS) {
      const key = `${id}@${id}`;
      const isInstalled = installedPersonasMap.has(id) || Object.prototype.hasOwnProperty.call(enabledPlugins, key);
      if (!isInstalled) continue;
      if (enabledPlugins[key] !== false) {
        enabledPlugins[key] = false;
        disabledPersonas.push(id);
        settingsChanged = true;
      }
    }
  } else {
    for (const id of installedPersonasMap.keys()) {
      const key = `${id}@${id}`;
      if (enabledPlugins[key] !== true) {
        enabledPlugins[key] = true;
        enabledPersonas.push(id);
        settingsChanged = true;
      }
    }
  }

  // Wire or remove the single shared JIT hook dispatcher
  const dispatcherPath = options.dispatcherPath || findFlashmobClaudeDispatcherPath(claudeRoot, installedPlugins, stopDir, dryRun);
  let dispatcherWired = false;
  const resolvedNode = resolveNodeCommandToken(nodeBin);

  for (const spec of CLAUDE_DISPATCHER_EVENTS) {
    const existingArr = Array.isArray(hooksObj[spec.event]) ? hooksObj[spec.event] : [];
    const cleaned = existingArr.filter((group) => !isDispatcherHookGroup(group));
    const removedCount = existingArr.length - cleaned.length;

    if (personaMode === 'managed' && !noDispatcher && dispatcherPath) {
      const cmd = `${resolvedNode} "${dispatcherPath}" --harness claude --event ${spec.arg}`;
      const entry = {
        ...(spec.matcher ? { matcher: spec.matcher } : {}),
        hooks: [{ type: 'command', command: cmd, timeout: HOOK_BACKSTOP_TIMEOUT_SEC }],
      };
      const nextArr = [...cleaned, entry];
      if (JSON.stringify(nextArr) !== JSON.stringify(existingArr)) {
        hooksObj[spec.event] = nextArr;
        settingsChanged = true;
      }
      dispatcherWired = true;
    } else if (removedCount > 0) {
      if (cleaned.length > 0) {
        hooksObj[spec.event] = cleaned;
      } else {
        delete hooksObj[spec.event];
      }
      settingsChanged = true;
    }
  }

  const skillSync = syncClaudeManagedPersonaSkills(
    claudeRoot,
    installedPersonasMap,
    personaMode,
    personaCommands,
    stopDir,
    dryRun
  );

  if (!dryRun && settingsChanged) {
    settings.enabledPlugins = enabledPlugins;
    if (Object.keys(hooksObj).length > 0) {
      settings.hooks = hooksObj;
    } else {
      delete settings.hooks;
    }
    writeAtomicNoFollow(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, 'Claude settings.json', 0o600, stopDir);
  }

  return {
    claudeRoot,
    detected: true,
    changed: settingsChanged || skillSync.changed,
    installedPersonaCount: installedPersonasMap.size,
    disabledPersonas,
    enabledPersonas,
    mirroredSkills: skillSync.mirrored,
    prunedSkills: skillSync.pruned,
    dispatcherWired,
    dispatcherPath: dispatcherWired ? dispatcherPath : null,
  };
}

function isCrewCursorAdapterCommand(command) {
  if (typeof command !== 'string') return false;
  if (command.includes('crew-hook-dispatcher.js')) return true;
  if (!command.includes('cursor-adapter.js')) return false;
  for (const id of KNOWN_PERSONAS) {
    const normalized = command.replace(/\\/g, '/').toLowerCase();
    if (normalized.includes(`/plugins/${id}/hooks/cursor-adapter.js`)) {
      return true;
    }
  }
  return false;
}

function applyManagedCursor(home, options = {}) {
  const env = options.env || process.env;
  const cursorRoot = (env && typeof env.CURSOR_CONFIG_DIR === 'string' && env.CURSOR_CONFIG_DIR.trim())
    ? path.resolve(env.CURSOR_CONFIG_DIR.trim())
    : path.join(home, '.cursor');
  const stopDir = resolveStopDir(cursorRoot, home);
  const personaMode = options.personaMode || DEFAULT_PERSONA_MODE;
  const noDispatcher = Boolean(options.noDispatcher);
  const dryRun = Boolean(options.dryRun);
  const nodeBin = options.nodeBin || process.execPath;

  if (!lstatExists(cursorRoot)) {
    return { harness: 'cursor', detected: false, changed: false, prunedHooks: 0, manifestsUpdated: 0, dispatcherWired: false };
  }

  assertNoAncestorSymlinks(cursorRoot, 'Cursor root', stopDir);
  const rootSt = assertNotSymlinkIfExists(cursorRoot, 'Cursor root');
  if (!rootSt || !rootSt.isDirectory()) {
    throw new Error(`Invalid Cursor root: must be a directory (${cursorRoot})`);
  }

  const hooksFile = path.join(cursorRoot, 'hooks.json');
  const pluginsRoot = path.join(cursorRoot, 'plugins');
  const dispatcherPath = path.join(pluginsRoot, 'crew-flashmob', 'hooks', 'crew-hook-dispatcher.js');
  const hasDispatcherFile = (() => {
    try {
      assertNoAncestorSymlinks(dispatcherPath, 'Cursor dispatcher', stopDir);
      const st = assertNotSymlinkIfExists(dispatcherPath, 'Cursor dispatcher');
      if (st && st.isFile()) return true;
      return Boolean(dryRun && !st && lstatExists(path.join(pluginsRoot, 'crew-flashmob')));
    } catch {
      return false;
    }
  })();

  let prunedHooks = 0;
  let hooksChanged = false;
  let dispatcherWired = false;
  const resolvedNode = resolveNodeCommandToken(nodeBin);

  const hooksRes = readJsonFileOptional(hooksFile, 'Cursor hooks.json', stopDir);
  if (hooksRes.exists || (personaMode === 'managed' && !noDispatcher && hasDispatcherFile)) {
    const hooksDoc = hooksRes.exists ? hooksRes.data : { version: 1, hooks: {} };
    if (hooksDoc.hooks !== undefined && !isPlainObject(hooksDoc.hooks)) {
      throw new Error('Invalid Cursor hooks.json.hooks: expected a JSON object');
    }
    const hooksMap = isPlainObject(hooksDoc.hooks) ? { ...hooksDoc.hooks } : {};

    for (const evt of CURSOR_DISPATCHER_EVENTS) {
      const arr = Array.isArray(hooksMap[evt]) ? hooksMap[evt] : [];
      const kept = arr.filter((entry) => {
        const isCrew = isPlainObject(entry) && isCrewCursorAdapterCommand(entry.command);
        if (isCrew) prunedHooks += 1;
        return !isCrew;
      });
      if (personaMode === 'managed' && !noDispatcher && hasDispatcherFile) {
        const nextEntry = {
          command: `${resolvedNode} "${dispatcherPath}" --harness cursor --event ${evt}`,
          timeout: HOOK_BACKSTOP_TIMEOUT_SEC,
        };
        const nextArr = [...kept, nextEntry];
        if (JSON.stringify(nextArr) !== JSON.stringify(arr)) {
          hooksMap[evt] = nextArr;
          hooksChanged = true;
        }
        dispatcherWired = true;
      } else if (kept.length !== arr.length) {
        if (kept.length > 0) {
          hooksMap[evt] = kept;
        } else {
          delete hooksMap[evt];
        }
        hooksChanged = true;
      }
    }

    if (!dryRun && hooksChanged) {
      hooksDoc.version = hooksDoc.version || 1;
      hooksDoc.hooks = hooksMap;
      writeAtomicNoFollow(hooksFile, `${JSON.stringify(hooksDoc, null, 2)}\n`, 'Cursor hooks.json', 0o600, stopDir);
    }
  }

  // Strip or restore "hooks" in each installed persona's .cursor-plugin/plugin.json
  let manifestsUpdated = 0;
  if (lstatExists(pluginsRoot)) {
    assertNoAncestorSymlinks(pluginsRoot, 'Cursor plugins dir', stopDir);
    const pluginsSt = assertNotSymlinkIfExists(pluginsRoot, 'Cursor plugins dir');
    if (pluginsSt && pluginsSt.isDirectory()) {
      for (const id of KNOWN_PERSONAS) {
        const pluginDir = path.join(pluginsRoot, id);
        const manifestFile = path.join(pluginDir, '.cursor-plugin', 'plugin.json');
        if (!lstatExists(manifestFile)) continue;
        const manifestRes = readJsonFileOptional(manifestFile, `Cursor ${id} plugin.json`, stopDir);
        if (!manifestRes.exists) continue;
        const manifest = { ...manifestRes.data };
        let modified = false;
        if (personaMode === 'managed') {
          if (manifest.hooks !== undefined) {
            delete manifest.hooks;
            modified = true;
          }
        } else {
          const cursorHooksRel = path.join(pluginDir, 'hooks', 'cursor-hooks.json');
          if (manifest.hooks === undefined && lstatExists(cursorHooksRel)) {
            manifest.hooks = './hooks/cursor-hooks.json';
            modified = true;
          }
        }
        if (modified) {
          manifestsUpdated += 1;
          if (!dryRun) {
            writeAtomicNoFollow(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, `Cursor ${id} plugin.json`, 0o600, stopDir);
          }
        }
      }
    }
  }

  return {
    harness: 'cursor',
    detected: true,
    changed: hooksChanged || manifestsUpdated > 0,
    prunedHooks,
    manifestsUpdated,
    dispatcherWired,
  };
}

function applyManagedGemini(home, options = {}) {
  const extRoot = path.join(home, '.gemini', 'extensions');
  const stopDir = resolveStopDir(extRoot, home);
  const personaMode = options.personaMode || DEFAULT_PERSONA_MODE;
  const dryRun = Boolean(options.dryRun);

  if (!lstatExists(extRoot)) {
    return { harness: 'gemini', detected: false, changed: false, updatedPersonas: [] };
  }

  assertNoAncestorSymlinks(extRoot, 'Gemini extensions root', stopDir);
  const rootSt = assertNotSymlinkIfExists(extRoot, 'Gemini extensions root');
  if (!rootSt || !rootSt.isDirectory()) {
    throw new Error(`Invalid Gemini extensions root: must be a directory (${extRoot})`);
  }

  const updatedPersonas = [];
  for (const id of KNOWN_PERSONAS) {
    const extDir = path.join(extRoot, id);
    const manifestFile = path.join(extDir, 'gemini-extension.json');
    if (!lstatExists(manifestFile)) continue;
    const res = readJsonFileOptional(manifestFile, `Gemini ${id} gemini-extension.json`, stopDir);
    if (!res.exists) continue;
    const manifest = { ...res.data };
    let modified = false;
    if (personaMode === 'managed') {
      if (manifest.contextFileName !== undefined) {
        delete manifest.contextFileName;
        modified = true;
      }
    } else if (manifest.contextFileName === undefined && lstatExists(path.join(extDir, 'AGENTS.md'))) {
      manifest.contextFileName = 'AGENTS.md';
      modified = true;
    }
    if (modified) {
      updatedPersonas.push(id);
      if (!dryRun) {
        writeAtomicNoFollow(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, `Gemini ${id} gemini-extension.json`, 0o600, stopDir);
      }
    }
  }

  return {
    harness: 'gemini',
    detected: true,
    changed: updatedPersonas.length > 0,
    updatedPersonas,
  };
}

function togglePersonaHookScriptsDir(activeDir, disabledDir, label, personaMode, stopDir, dryRun) {
  const moved = [];
  const hasActive = lstatExists(activeDir);
  const hasDisabled = lstatExists(disabledDir);
  if (!hasActive && !hasDisabled) {
    return { detected: false, changed: false, moved };
  }

  const srcDir = personaMode === 'managed' ? activeDir : disabledDir;
  const dstDir = personaMode === 'managed' ? disabledDir : activeDir;
  if (!lstatExists(srcDir)) {
    return { detected: true, changed: false, moved };
  }

  assertNoAncestorSymlinks(srcDir, `${label} source dir`, stopDir);
  const srcSt = assertNotSymlinkIfExists(srcDir, `${label} source dir`);
  if (!srcSt || !srcSt.isDirectory()) return { detected: true, changed: false, moved };

  for (const entry of fs.readdirSync(srcDir).sort()) {
    const base = entry.replace(/\.(?:m?js|cjs|ts)$/i, '').toLowerCase();
    if (!KNOWN_PERSONA_SET.has(base)) continue;
    const srcPath = path.join(srcDir, entry);
    const st = assertNotSymlinkIfExists(srcPath, `${label} ${entry}`);
    if (!st || (!st.isFile() && !st.isDirectory())) continue;
    moved.push(entry);
    if (!dryRun) {
      assertNoAncestorSymlinks(dstDir, `${label} dest dir`, stopDir);
      fs.mkdirSync(dstDir, { recursive: true });
      const dstPath = path.join(dstDir, entry);
      const dstSt = assertNotSymlinkIfExists(dstPath, `${label} dest ${entry}`);
      if (dstSt) {
        fs.rmSync(dstPath, { recursive: true, force: true });
      }
      fs.renameSync(srcPath, dstPath);
    }
  }

  return { detected: true, changed: moved.length > 0, moved };
}

function applyManagedPi(home, options = {}) {
  const piRoot = path.join(home, '.pi', 'agent');
  if (!lstatExists(piRoot)) {
    return { harness: 'pi', detected: false, changed: false, moved: [] };
  }
  const stopDir = resolveStopDir(piRoot, home);
  const res = togglePersonaHookScriptsDir(
    path.join(piRoot, 'extensions'),
    path.join(piRoot, 'extensions.disabled'),
    'Pi persona hook',
    options.personaMode || DEFAULT_PERSONA_MODE,
    stopDir,
    Boolean(options.dryRun)
  );
  return { harness: 'pi', ...res };
}

function applyManagedOpenCode(home, options = {}) {
  const env = options.env || process.env;
  const xdg = (env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim())
    ? path.resolve(env.XDG_CONFIG_HOME.trim())
    : path.join(home, '.config');
  const ocRoot = path.join(xdg, 'opencode');
  if (!lstatExists(ocRoot)) {
    return { harness: 'opencode', detected: false, changed: false, moved: [] };
  }
  const stopDir = resolveStopDir(ocRoot, home);
  const res = togglePersonaHookScriptsDir(
    path.join(ocRoot, 'plugins'),
    path.join(ocRoot, 'plugins.disabled'),
    'OpenCode persona hook',
    options.personaMode || DEFAULT_PERSONA_MODE,
    stopDir,
    Boolean(options.dryRun)
  );
  return { harness: 'opencode', ...res };
}

function detectNeedsManagedRecovery(options = {}) {
  const env = options.env || process.env;
  const home = options.home ? path.resolve(options.home) : getHomeDir(env);
  const selected = options.selectedHarnesses instanceof Set && options.selectedHarnesses.size > 0
    ? options.selectedHarnesses
    : null;
  const include = (h) => !selected || selected.has(h);

  // Never auto-recover if the user explicitly opted into standalone mode via env
  const rawMode = env && typeof env.CREW_PERSONA_MODE === 'string' ? env.CREW_PERSONA_MODE.trim().toLowerCase() : '';
  if (rawMode === 'standalone' || rawMode === 'full') {
    return { needed: false, reasons: [] };
  }

  const reasons = [];

  if (include('claude')) {
    const claudeRoots = Array.isArray(options.claudeRoots) && options.claudeRoots.length > 0
      ? options.claudeRoots
      : [
          (env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim())
            ? path.resolve(env.CLAUDE_CONFIG_DIR.trim())
            : path.join(home, '.claude'),
        ];
    for (const claudeRoot of claudeRoots) {
      if (!lstatExists(claudeRoot)) continue;
      const stopDir = resolveStopDir(claudeRoot, home);
      try {
        const settingsRes = readJsonFileOptional(path.join(claudeRoot, 'settings.json'), 'Claude settings.json', stopDir);
        const installedRes = readJsonFileOptional(path.join(claudeRoot, 'plugins', 'installed_plugins.json'), 'Claude installed_plugins.json', stopDir);
        const settings = settingsRes.exists ? settingsRes.data : {};
        const enabled = isPlainObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
        const hooks = isPlainObject(settings.hooks) ? settings.hooks : {};
        const installedPlugins = installedRes.exists && isPlainObject(installedRes.data.plugins) ? installedRes.data.plugins : {};

        let enabledCrewCount = 0;
        let tinfoilEnabled = false;
        for (const id of KNOWN_PERSONAS) {
          const key = `${id}@${id}`;
          if (enabled[key] === true) {
            enabledCrewCount += 1;
            if (id === 'tinfoil') tinfoilEnabled = true;
          }
        }
        if (enabledCrewCount >= 2) {
          reasons.push(`claude:${path.basename(claudeRoot)} has ${enabledCrewCount} globally enabled Crew persona plugins`);
        }
        if (tinfoilEnabled) {
          reasons.push(`claude:${path.basename(claudeRoot)} has read-only fence tinfoil enabled globally`);
        }

        const expectedDispatcher = findFlashmobClaudeDispatcherPath(claudeRoot, installedPlugins, stopDir, Boolean(options.dryRun));
        for (const spec of CLAUDE_DISPATCHER_EVENTS) {
          const arr = Array.isArray(hooks[spec.event]) ? hooks[spec.event] : [];
          for (const g of arr) {
            if (!isDispatcherHookGroup(g)) continue;
            const cmd = (g.hooks.find((h) => isPlainObject(h) && typeof h.command === 'string' && h.command.includes('crew-hook-dispatcher.js')) || {}).command || '';
            if (expectedDispatcher && !cmd.includes(expectedDispatcher)) {
              reasons.push(`claude:${path.basename(claudeRoot)} has stale dispatcher path in ${spec.event}`);
              break;
            }
          }
        }
      } catch {
        // Skip unreadable profile during detection
      }
    }
  }

  if (include('cursor')) {
    const cursorRoot = (env && typeof env.CURSOR_CONFIG_DIR === 'string' && env.CURSOR_CONFIG_DIR.trim())
      ? path.resolve(env.CURSOR_CONFIG_DIR.trim())
      : path.join(home, '.cursor');
    if (lstatExists(cursorRoot)) {
      const stopDir = resolveStopDir(cursorRoot, home);
      try {
        const hooksRes = readJsonFileOptional(path.join(cursorRoot, 'hooks.json'), 'Cursor hooks.json', stopDir);
        if (hooksRes.exists && isPlainObject(hooksRes.data.hooks)) {
          let adapterCount = 0;
          for (const evt of CURSOR_DISPATCHER_EVENTS) {
            const arr = Array.isArray(hooksRes.data.hooks[evt]) ? hooksRes.data.hooks[evt] : [];
            for (const entry of arr) {
              if (isPlainObject(entry) && typeof entry.command === 'string' && entry.command.includes('cursor-adapter.js') && isCrewCursorAdapterCommand(entry.command)) {
                adapterCount += 1;
              }
            }
          }
          if (adapterCount > 0) {
            reasons.push(`cursor has ${adapterCount} per-persona adapter hook(s) in hooks.json`);
          }
        }
        const pluginsRoot = path.join(cursorRoot, 'plugins');
        if (lstatExists(pluginsRoot)) {
          let manifestHooks = 0;
          for (const id of KNOWN_PERSONAS) {
            const mf = path.join(pluginsRoot, id, '.cursor-plugin', 'plugin.json');
            if (!lstatExists(mf)) continue;
            const res = readJsonFileOptional(mf, `Cursor ${id} plugin.json`, stopDir);
            if (res.exists && res.data.hooks !== undefined) manifestHooks += 1;
          }
          if (manifestHooks >= 2) {
            reasons.push(`cursor has ${manifestHooks} persona plugin manifests with standalone hooks`);
          }
        }
      } catch {
        // Skip unreadable Cursor config during detection
      }
    }
  }

  if (include('gemini')) {
    const extRoot = path.join(home, '.gemini', 'extensions');
    if (lstatExists(extRoot)) {
      const stopDir = resolveStopDir(extRoot, home);
      try {
        let eagerGemini = 0;
        for (const id of KNOWN_PERSONAS) {
          const mf = path.join(extRoot, id, 'gemini-extension.json');
          if (!lstatExists(mf)) continue;
          const res = readJsonFileOptional(mf, `Gemini ${id} gemini-extension.json`, stopDir);
          if (res.exists && res.data.contextFileName !== undefined) eagerGemini += 1;
        }
        if (eagerGemini >= 2) {
          reasons.push(`gemini has ${eagerGemini} persona extensions loading eager AGENTS.md`);
        }
      } catch {
        // Ignore
      }
    }
  }

  if (include('pi')) {
    const piExtDir = path.join(home, '.pi', 'agent', 'extensions');
    if (lstatExists(piExtDir)) {
      try {
        const count = fs.readdirSync(piExtDir).filter((e) => KNOWN_PERSONA_SET.has(e.replace(/\.(?:m?js|cjs|ts)$/i, '').toLowerCase())).length;
        if (count >= 2) reasons.push(`pi has ${count} per-persona extension hooks`);
      } catch {}
    }
  }

  if (include('opencode')) {
    const xdg = (env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim())
      ? path.resolve(env.XDG_CONFIG_HOME.trim())
      : path.join(home, '.config');
    const ocDir = path.join(xdg, 'opencode', 'plugins');
    if (lstatExists(ocDir)) {
      try {
        const count = fs.readdirSync(ocDir).filter((e) => KNOWN_PERSONA_SET.has(e.replace(/\.(?:m?js|cjs|ts)$/i, '').toLowerCase())).length;
        if (count >= 2) reasons.push(`opencode has ${count} per-persona plugin hooks`);
      } catch {}
    }
  }

  return { needed: reasons.length > 0, reasons };
}

function applyManagedPersonasMode(options = {}) {
  const env = options.env || process.env;
  const home = options.home ? path.resolve(options.home) : getHomeDir(env);
  const personaMode = resolvePersonaMode(options, env);
  const personaCommands = resolvePersonaCommands(options, env);
  const noDispatcher = Boolean(options.noDispatcher);
  const dryRun = Boolean(options.dryRun);
  const nodeBin = options.nodeBin || process.execPath;
  const selected = options.selectedHarnesses instanceof Set && options.selectedHarnesses.size > 0
    ? options.selectedHarnesses
    : null;
  const include = (h) => !selected || selected.has(h);

  const claudeRoots = Array.isArray(options.claudeRoots) && options.claudeRoots.length > 0
    ? options.claudeRoots
    : [
        (env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim())
          ? path.resolve(env.CLAUDE_CONFIG_DIR.trim())
          : path.join(home, '.claude'),
      ];

  const report = {
    personaMode,
    personaCommands,
    noDispatcher,
    dryRun,
    claude: [],
    cursor: null,
    gemini: null,
    pi: null,
    opencode: null,
  };

  if (include('claude')) {
    for (const root of claudeRoots) {
      report.claude.push(
        applyManagedClaudeRoot(root, home, {
          personaMode,
          personaCommands,
          noDispatcher,
          dryRun,
          nodeBin,
          dispatcherPath: options.claudeDispatcherPath,
        })
      );
    }
  }

  if (include('cursor')) {
    report.cursor = applyManagedCursor(home, { env, personaMode, noDispatcher, dryRun, nodeBin });
  }
  if (include('gemini')) {
    report.gemini = applyManagedGemini(home, { personaMode, dryRun });
  }
  if (include('pi')) {
    report.pi = applyManagedPi(home, { personaMode, dryRun });
  }
  if (include('opencode')) {
    report.opencode = applyManagedOpenCode(home, { env, personaMode, dryRun });
  }

  return report;
}

function formatManagedPersonasSummary(report) {
  if (!report) return '';
  const parts = [];
  const claudeProfiles = Array.isArray(report.claude) ? report.claude.filter((c) => c.detected) : [];
  if (claudeProfiles.length > 0) {
    const disabled = claudeProfiles.reduce((n, c) => n + c.disabledPersonas.length, 0);
    const mirrored = claudeProfiles[0].mirroredSkills.length;
    const disp = claudeProfiles.some((c) => c.dispatcherWired) ? 'JIT dispatcher wired' : 'no dispatcher';
    if (report.personaMode === 'managed') {
      parts.push(`Claude: ${disabled} disabled, ${mirrored} /command skills (${report.personaCommands}), ${disp}`);
    } else {
      const enabled = claudeProfiles.reduce((n, c) => n + c.enabledPersonas.length, 0);
      parts.push(`Claude: standalone (${enabled} re-enabled)`);
    }
  }
  if (report.cursor && report.cursor.detected) {
    if (report.personaMode === 'managed') {
      parts.push(
        `Cursor: pruned ${report.cursor.prunedHooks} hook(s), ${report.cursor.manifestsUpdated} manifest(s)${report.cursor.dispatcherWired ? ', JIT dispatcher wired' : ''}`
      );
    } else {
      parts.push(`Cursor: standalone (${report.cursor.manifestsUpdated} manifest(s) restored)`);
    }
  }
  if (report.gemini && report.gemini.detected && report.gemini.updatedPersonas.length > 0) {
    parts.push(`Gemini: ${report.gemini.updatedPersonas.length} extension(s)`);
  }
  if (report.pi && report.pi.detected && report.pi.moved.length > 0) {
    parts.push(`Pi: ${report.pi.moved.length} hook(s)`);
  }
  if (report.opencode && report.opencode.detected && report.opencode.moved.length > 0) {
    parts.push(`OpenCode: ${report.opencode.moved.length} hook(s)`);
  }
  return parts.length > 0
    ? `${report.personaMode} (${parts.join(' · ')})`
    : `${report.personaMode} (no per-persona hooks detected)`;
}

module.exports = {
  PERSONA_MODES,
  PERSONA_COMMAND_MODES,
  DEFAULT_PERSONA_MODE,
  DEFAULT_PERSONA_COMMANDS,
  HOOK_BACKSTOP_TIMEOUT_SEC,
  MANAGED_SKILLS_MANIFEST_FILE,
  CLAUDE_DISPATCHER_EVENTS,
  CURSOR_DISPATCHER_EVENTS,
  normalizePersonaMode,
  resolvePersonaMode,
  normalizePersonaCommands,
  resolvePersonaCommands,
  isCrewCursorAdapterCommand,
  applyManagedClaudeRoot,
  applyManagedCursor,
  applyManagedGemini,
  applyManagedPi,
  applyManagedOpenCode,
  detectNeedsManagedRecovery,
  applyManagedPersonasMode,
  formatManagedPersonasSummary,
};
