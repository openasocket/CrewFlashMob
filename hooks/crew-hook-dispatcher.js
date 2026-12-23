#!/usr/bin/env node
'use strict';

/**
 * CrewFlashMob Shared JIT Hook Dispatcher (`hooks/crew-hook-dispatcher.js`)
 *
 * Replaces 60+ per-persona Claude Code hooks and 64+ per-persona Cursor hooks
 * with ONE zero-dependency dispatcher that:
 *   - Exits in <5ms with ZERO child spawns in standby (ordinary prompts/tools)
 *   - Routes `/command` prompts (all 16 official Crew personas + aliases + `/crew`)
 *     and active-session guards JIT to ONLY the target persona's cached hook script
 *   - Always closes child stdin immediately (prevents open-stdin hangs such as redline)
 *   - Enforces a strict child & total budget (<10s) so harness hook timeouts never fire
 *   - Fail-closed against symlinks (`lstatSync`) and shell injection (`shell: false`)
 *   - 100% standalone inside CrewFlashMob (no dependency on external Crew repos)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const KNOWN_PERSONAS = Object.freeze([
  'headhoncho',
  'rainmaker',
  'propellerhead',
  'neckbeard',
  'hipster',
  'edgelord',
  'infrasmith',
  'storyteller',
  'cloutchaser',
  'userchamp',
  'redline',
  'measureup',
  'dealmaker',
  'pacemaker',
  'tinfoil',
  'cipherpunk',
]);

const KNOWN_PERSONA_SET = new Set(KNOWN_PERSONAS);

const PERSONA_ALIASES = Object.freeze({
  mike: 'headhoncho',
  michele: 'headhoncho',
  val: 'rainmaker',
  valentino: 'rainmaker',
  valentina: 'rainmaker',
  danny: 'propellerhead',
  dani: 'propellerhead',
  larry: 'neckbeard',
  lari: 'neckbeard',
  sammy: 'hipster',
  samuel: 'hipster',
  samantha: 'hipster',
  ruckus: 'edgelord',
  ronnie: 'edgelord',
  ronica: 'edgelord',
  zack: 'infrasmith',
  zoe: 'infrasmith',
  nate: 'storyteller',
  nora: 'storyteller',
  vic: 'cloutchaser',
  victor: 'cloutchaser',
  victoria: 'cloutchaser',
  ray: 'userchamp',
  rae: 'userchamp',
  jules: 'redline',
  julian: 'redline',
  julia: 'redline',
  dana: 'measureup',
  dave: 'measureup',
  quint: 'cipherpunk',
});

const ALL_COMMAND_TOKENS = Object.freeze([
  'crew',
  ...KNOWN_PERSONAS,
  ...Object.keys(PERSONA_ALIASES),
]);

const COMMAND_PREFIX_RE = new RegExp(
  `^[/@$](${ALL_COMMAND_TOKENS.join('|')})(?:[:\\s-]|$)`,
  'i'
);

const STOP_COMMAND_RE = new RegExp(
  `^(?:stop\\s+(crew|${KNOWN_PERSONAS.join('|')})|(crew|${KNOWN_PERSONAS.join('|')})\\s+off|normal\\s+mode)\\b`,
  'i'
);

const PROCESS_START_MS = Date.now();
const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_INSTALLED_JSON_BYTES = 1024 * 1024;
const MAX_HOOK_TELEMETRY_LINE_BYTES = 1024;
const DEFAULT_STDIN_TIMEOUT_MS = 1000;
const DEFAULT_CHILD_TIMEOUT_MS = 2500;
const DEFAULT_TOTAL_BUDGET_MS = 4000;
const DEFAULT_LOAD_BACKOFF_THRESHOLD = 1.25;
const SLOW_HOOK_THRESHOLD_MS = 250;
const MAX_CHILD_BUFFER_BYTES = 512 * 1024;

const EVENT_NORMALIZATION = Object.freeze({
  'session-start': { canonical: 'session-start', claudeEvent: 'SessionStart', cursorEvent: 'sessionStart', hookFile: 'session-start.js' },
  sessionstart: { canonical: 'session-start', claudeEvent: 'SessionStart', cursorEvent: 'sessionStart', hookFile: 'session-start.js' },
  'subagent-start': { canonical: 'subagent-start', claudeEvent: 'SubagentStart', cursorEvent: 'subagentStart', hookFile: 'subagent-start.js' },
  subagentstart: { canonical: 'subagent-start', claudeEvent: 'SubagentStart', cursorEvent: 'subagentStart', hookFile: 'subagent-start.js' },
  'user-prompt-submit': { canonical: 'user-prompt-submit', claudeEvent: 'UserPromptSubmit', cursorEvent: 'beforeSubmitPrompt', hookFile: 'prompt.js' },
  userpromptsubmit: { canonical: 'user-prompt-submit', claudeEvent: 'UserPromptSubmit', cursorEvent: 'beforeSubmitPrompt', hookFile: 'prompt.js' },
  beforesubmitprompt: { canonical: 'user-prompt-submit', claudeEvent: 'UserPromptSubmit', cursorEvent: 'beforeSubmitPrompt', hookFile: 'prompt.js' },
  'pre-tool-use': { canonical: 'pre-tool-use', claudeEvent: 'PreToolUse', cursorEvent: 'preToolUse', hookFile: 'guard.js' },
  pretooluse: { canonical: 'pre-tool-use', claudeEvent: 'PreToolUse', cursorEvent: 'preToolUse', hookFile: 'guard.js' },
});

function normalizeEventSpec(rawEvent) {
  const key = String(rawEvent || '').trim().toLowerCase().replace(/_/g, '-');
  return EVENT_NORMALIZATION[key] || EVENT_NORMALIZATION[key.replace(/-/g, '')] || null;
}

function getHomeDir(env = process.env) {
  const safe = env || process.env;
  return (safe && (safe.HOME || safe.USERPROFILE)) || os.homedir();
}

function sessionHash(sessionId) {
  return createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 32);
}

function sessionStateDir(env = process.env) {
  const safe = env || {};
  if (safe.CREW_SESSION_STATE_DIR && String(safe.CREW_SESSION_STATE_DIR).trim()) {
    return String(safe.CREW_SESSION_STATE_DIR).trim();
  }
  if (safe.CREW_CONFIG_DIR && String(safe.CREW_CONFIG_DIR).trim()) {
    return path.join(String(safe.CREW_CONFIG_DIR).trim(), 'session-state');
  }
  const envHome = safe.HOME || safe.USERPROFILE;
  if (envHome && path.resolve(envHome) !== path.resolve(os.homedir())) {
    return path.join(envHome, '.config', 'crew', 'session-state');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.join(os.tmpdir(), `crew-sessions-${uid}`);
}

function isRealDirNoSymlink(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isRealFileNoSymlink(filePath, maxBytes = Infinity) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() && st.size <= maxBytes;
  } catch {
    return false;
  }
}

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function hasNoSymlinkAncestors(targetPath, stopDir = null) {
  try {
    const resolved = path.resolve(targetPath);
    const resolvedStop = stopDir ? path.resolve(stopDir) : null;
    let cur = resolved;
    for (let depth = 0; depth < 64; depth += 1) {
      if (process.platform === 'darwin' && cur !== resolved && DARWIN_SYSTEM_SYMLINKS.has(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
        continue;
      }
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) return false;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return false;
      }
      if (resolvedStop && cur === resolvedStop) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return true;
  } catch {
    return false;
  }
}

function readSessionState(sessionId, env = process.env) {
  if (!sessionId) return null;
  const dir = sessionStateDir(env);
  const file = path.join(dir, `${sessionHash(sessionId)}.json`);
  if (!hasNoSymlinkAncestors(file, path.dirname(dir))) return null;
  if (!isRealFileNoSymlink(file, MAX_STATE_BYTES)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveEnvActivatedPersonas(env = process.env) {
  const safe = env || {};
  const active = new Set();
  const explicit = String(safe.CREW_ACTIVE_PERSONA || safe.CREW_SOLO_PERSONA || '').trim().toLowerCase();
  if (explicit && KNOWN_PERSONA_SET.has(explicit)) active.add(explicit);
  for (const id of KNOWN_PERSONAS) {
    const lvl = String(safe[`${id.toUpperCase()}_LEVEL`] || '').trim().toLowerCase();
    if (lvl && lvl !== 'off') active.add(id);
  }
  const crewAll = ['1', 'true', 'yes', 'on'].includes(
    String(safe.CREW_ENABLED || safe.CREW_EAGER_LOAD || '').trim().toLowerCase()
  );
  return { active: [...active], crewAll };
}

function getActivePersonasForSession(sessionId, env = process.env) {
  const fromEnv = resolveEnvActivatedPersonas(env);
  const state = readSessionState(sessionId, env);
  const active = new Set(fromEnv.active);
  let crewAll = fromEnv.crewAll;

  if (state) {
    if (state.crewEnabled) crewAll = true;
    if (state.personas && typeof state.personas === 'object' && !Array.isArray(state.personas)) {
      for (const [id, entry] of Object.entries(state.personas)) {
        const norm = String(id || '').trim().toLowerCase();
        if (KNOWN_PERSONA_SET.has(norm) && entry && (entry.enabled || entry.oneShot)) {
          active.add(norm);
        }
      }
    }
    if (state.oneshot && typeof state.oneshot.persona === 'string') {
      const norm = state.oneshot.persona.trim().toLowerCase();
      if (KNOWN_PERSONA_SET.has(norm)) active.add(norm);
    }
  }

  return { active: [...active], crewAll };
}

/**
 * Matches direct persona slash commands, aliases, `$persona`/`@persona`,
 * `/crew`, and `stop <persona>` / `<persona> off` / `normal mode`.
 * Returns `'crew'`, a canonical persona id, or `null` for ordinary prompts.
 */
function matchPromptTargetPersona(promptText) {
  const raw = String(promptText || '').trim();
  if (!raw) return null;

  const prefixMatch = raw.match(COMMAND_PREFIX_RE);
  if (prefixMatch && prefixMatch[1]) {
    const token = prefixMatch[1].toLowerCase();
    if (token === 'crew') {
      // Let CrewFlashMob's own coordinator skills (/crew-plan, /crew-flashmob, /crew-mob) pass through
      if (/^[/@$]crew-(?:plan|flashmob|mob)\b/i.test(raw)) return null;
      return 'crew';
    }
    if (KNOWN_PERSONA_SET.has(token)) return token;
    if (Object.prototype.hasOwnProperty.call(PERSONA_ALIASES, token)) {
      return PERSONA_ALIASES[token];
    }
  }

  const stopMatch = raw.match(STOP_COMMAND_RE);
  if (stopMatch) {
    const token = String(stopMatch[1] || stopMatch[2] || 'crew').toLowerCase();
    if (token === 'crew') return 'crew';
    if (KNOWN_PERSONA_SET.has(token)) return token;
  }

  return null;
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

function isValidPluginHookDir(dir, hookFile, stopDir = null) {
  if (!dir || typeof dir !== 'string') return false;
  if (!hasNoSymlinkAncestors(dir, stopDir)) return false;
  if (!isRealDirNoSymlink(dir)) return false;
  const hookPath = path.join(dir, 'hooks', hookFile);
  if (!hasNoSymlinkAncestors(hookPath, dir)) return false;
  return isRealFileNoSymlink(hookPath);
}

function readClaudeInstalledPluginPath(claudeRoot, personaId, home) {
  const installedFile = path.join(claudeRoot, 'plugins', 'installed_plugins.json');
  if (!hasNoSymlinkAncestors(installedFile, home)) return null;
  if (!isRealFileNoSymlink(installedFile, MAX_INSTALLED_JSON_BYTES)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
    const plugins = parsed && typeof parsed.plugins === 'object' ? parsed.plugins : null;
    if (!plugins) return null;
    const key = `${personaId}@${personaId}`;
    const entry = Array.isArray(plugins[key]) ? plugins[key][0] : plugins[key];
    if (entry && typeof entry.installPath === 'string' && entry.installPath.trim()) {
      return path.resolve(entry.installPath.trim());
    }
  } catch {
    // Ignore malformed installed_plugins.json
  }
  return null;
}

function resolvePersonaPluginDir(personaId, hookFile = 'prompt.js', env = process.env, harness = 'claude') {
  if (!KNOWN_PERSONA_SET.has(personaId)) return null;
  const safeEnv = env || process.env;
  const home = getHomeDir(safeEnv);
  const claudeRoot = (safeEnv.CLAUDE_CONFIG_DIR && String(safeEnv.CLAUDE_CONFIG_DIR).trim())
    ? path.resolve(String(safeEnv.CLAUDE_CONFIG_DIR).trim())
    : path.join(home, '.claude');
  const cursorRoot = (safeEnv.CURSOR_CONFIG_DIR && String(safeEnv.CURSOR_CONFIG_DIR).trim())
    ? path.resolve(String(safeEnv.CURSOR_CONFIG_DIR).trim())
    : path.join(home, '.cursor');

  const candidates = [];

  if (harness === 'cursor') {
    candidates.push({ dir: path.join(cursorRoot, 'plugins', personaId), stopDir: cursorRoot });
  }

  const defaultClaudeRoot = path.join(home, '.claude');
  const claudeRoots = claudeRoot !== defaultClaudeRoot
    ? [claudeRoot, defaultClaudeRoot]
    : [claudeRoot];

  for (const cRoot of claudeRoots) {
    const fromInstalled = readClaudeInstalledPluginPath(cRoot, personaId, home);
    if (fromInstalled) {
      candidates.push({ dir: fromInstalled, stopDir: home });
    }

    const cacheBase = path.join(cRoot, 'plugins', 'cache', personaId, personaId);
    if (hasNoSymlinkAncestors(cacheBase, home) && isRealDirNoSymlink(cacheBase)) {
      try {
        const vers = fs.readdirSync(cacheBase).sort(compareSemverDesc).slice(0, 64);
        for (const v of vers) {
          candidates.push({ dir: path.join(cacheBase, v), stopDir: cRoot });
        }
      } catch {
        // Ignore unreadable cache dir
      }
    }

    candidates.push({ dir: path.join(cRoot, 'plugins', 'marketplaces', personaId), stopDir: cRoot });
  }

  if (harness !== 'cursor') {
    candidates.push({ dir: path.join(cursorRoot, 'plugins', personaId), stopDir: cursorRoot });
  }

  for (const cand of candidates) {
    if (isValidPluginHookDir(cand.dir, hookFile, cand.stopDir)) {
      return cand.dir;
    }
  }
  return null;
}

function mapCursorToolName(rawName) {
  const n = String(rawName || '').trim();
  const lower = n.toLowerCase();
  if (lower === 'shell' || lower === 'run_terminal_cmd' || lower === 'terminal' || lower === 'bash') return 'Bash';
  if (lower === 'strreplace' || lower === 'str_replace' || lower === 'edit_file' || lower === 'edit') return 'Edit';
  if (lower === 'write' || lower === 'write_file' || lower === 'create_file') return 'Write';
  if (lower === 'multiedit' || lower === 'multi_edit') return 'MultiEdit';
  return n || 'Unknown';
}

function normalizeCursorPayload(canonicalEvent, cursorInput) {
  const safe = cursorInput && typeof cursorInput === 'object' ? cursorInput : {};
  const roots = Array.isArray(safe.workspace_roots) ? safe.workspace_roots : [];
  const cwd = safe.cwd || (roots.length > 0 ? roots[0] : process.cwd());
  const sessionId = safe.session_id || safe.conversation_id || safe.generation_id || 'cursor-default';

  const base = {
    session_id: String(sessionId),
    cwd: String(cwd),
    source: safe.source || 'startup',
    harness: 'cursor',
  };

  if (canonicalEvent === 'user-prompt-submit') {
    base.prompt = typeof safe.prompt === 'string' ? safe.prompt : String(safe.user_prompt || safe.message || '');
  } else if (canonicalEvent === 'subagent-start') {
    const agentType = safe.agent_type || safe.subagent_type || safe.agent_name || safe.agent || '';
    if (agentType) base.agent_type = String(agentType);
    if (typeof safe.prompt === 'string') base.prompt = safe.prompt;
  } else if (canonicalEvent === 'pre-tool-use') {
    base.tool_name = mapCursorToolName(safe.tool_name || safe.tool || (safe.command ? 'Shell' : ''));
    const ti = safe.tool_input && typeof safe.tool_input === 'object' ? { ...safe.tool_input } : {};
    if (safe.command && !ti.command) ti.command = safe.command;
    if (safe.file_path && !ti.file_path) ti.file_path = safe.file_path;
    if (safe.path && !ti.file_path) ti.file_path = safe.path;
    if (safe.content !== undefined && ti.content === undefined) ti.content = safe.content;
    if (safe.new_string !== undefined && ti.new_string === undefined) ti.new_string = safe.new_string;
    base.tool_input = ti;
  }

  return base;
}

function formatCursorOutput(canonicalEvent, { contexts = [], deniedReason = null } = {}) {
  const joined = contexts.filter(Boolean).join('\n\n');
  if (canonicalEvent === 'pre-tool-use') {
    if (deniedReason) {
      return {
        exitCode: 2,
        stdout: JSON.stringify({
          permission: 'deny',
          agentMessage: deniedReason,
          userMessage: deniedReason,
          additional_context: deniedReason,
        }),
      };
    }
    return { exitCode: 0, stdout: JSON.stringify({ permission: 'allow' }) };
  }
  if (canonicalEvent === 'user-prompt-submit') {
    const out = { continue: true };
    if (joined) out.additional_context = joined;
    return { exitCode: 0, stdout: JSON.stringify(out) };
  }
  if (canonicalEvent === 'subagent-start') {
    const out = { permission: 'allow' };
    if (joined) out.additional_context = joined;
    return { exitCode: 0, stdout: JSON.stringify(out) };
  }
  const out = {};
  if (joined) out.additional_context = joined;
  return { exitCode: 0, stdout: JSON.stringify(out) };
}

function formatClaudeOutput(eventSpec, { contexts = [], deniedRawStdout = null, deniedReason = null } = {}) {
  if (eventSpec.canonical === 'pre-tool-use') {
    if (deniedRawStdout) {
      return { exitCode: 0, stdout: deniedRawStdout };
    }
    if (deniedReason) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: deniedReason,
          },
        }),
      };
    }
    return { exitCode: 0, stdout: '' };
  }
  const joined = contexts.filter(Boolean).join('\n\n');
  if (!joined) return { exitCode: 0, stdout: '' };
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventSpec.claudeEvent,
        additionalContext: joined,
      },
    })}\n`,
  };
}

function runPersonaHook(personaId, hookFile, rawStdin, options = {}) {
  const env = options.env || process.env;
  const harness = options.harness || 'claude';
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_CHILD_TIMEOUT_MS;
  const pluginDir = options.pluginDir || resolvePersonaPluginDir(personaId, hookFile, env, harness);
  if (!pluginDir) return null;

  const scriptPath = path.join(pluginDir, 'hooks', hookFile);
  const stopDir = options.stopDir || getHomeDir(env);
  if (!isValidPluginHookDir(pluginDir, hookFile, stopDir)) return null;

  const res = spawnSync(process.execPath, [scriptPath], {
    input: rawStdin,
    env: { ...env, CLAUDE_PLUGIN_ROOT: pluginDir },
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_CHILD_BUFFER_BYTES,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  return {
    personaId,
    pluginDir,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    status: typeof res.status === 'number' ? res.status : 0,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

function getCrewConfigDir(env = process.env) {
  const safe = env || process.env;
  const explicit = safe && typeof safe.CREW_CONFIG_DIR === 'string' ? safe.CREW_CONFIG_DIR.trim() : '';
  if (explicit) return path.resolve(explicit);
  return path.join(getHomeDir(safe), '.config', 'crew');
}

function getHookTelemetryPath(env = process.env) {
  return path.join(getCrewConfigDir(env), 'telemetry', 'hook-events.jsonl');
}

function getNormalizedLoadRatio() {
  if (process.platform === 'win32') return 0;
  try {
    const load1 = os.loadavg()[0];
    const cpus = Math.max(1, (os.cpus() || []).length || 1);
    return Number.isFinite(load1) ? load1 / cpus : 0;
  } catch {
    return 0;
  }
}

function resolveLoadBackoffThreshold(options = {}, env = process.env) {
  if (options && options.disableLoadBackoff) return Infinity;
  const safe = env || {};
  if (String(safe.CREW_HOOK_LOAD_BACKOFF || '').trim() === '0') return Infinity;
  if (Number.isFinite(options.loadBackoffThreshold) && options.loadBackoffThreshold > 0) {
    return options.loadBackoffThreshold;
  }
  const fromEnv = Number(safe.CREW_HOOK_LOAD_THRESHOLD);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_LOAD_BACKOFF_THRESHOLD;
}

function appendHookTelemetryEvent(record, env = process.env) {
  try {
    const safe = env || process.env;
    if (String(safe.CREW_HOOK_TELEMETRY || '').trim() === '0') return false;
    const filePath = getHookTelemetryPath(safe);
    const dirPath = path.dirname(filePath);
    const stopDir = getCrewConfigDir(safe);
    if (!hasNoSymlinkAncestors(dirPath, path.dirname(stopDir))) return false;
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    if (!hasNoSymlinkAncestors(filePath, stopDir)) return false;
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return false;
    }
    const line = `${JSON.stringify(record).replace(/[\r\n]/g, ' ')}\n`;
    if (Buffer.byteLength(line, 'utf8') > MAX_HOOK_TELEMETRY_LINE_BYTES) return false;
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(filePath, flags, 0o600);
    try {
      const fdSt = fs.fstatSync(fd);
      if (!fdSt.isFile()) return false;
      fs.writeSync(fd, line, null, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveLeaderPersona(hookFile, env, harness) {
  for (const id of KNOWN_PERSONAS) {
    if (resolvePersonaPluginDir(id, hookFile, env, harness)) {
      return id;
    }
  }
  return null;
}

function dispatchEvent(rawEvent, rawStdin, options = {}) {
  const startMs = Number.isFinite(options.startMs) ? options.startMs : Date.now();
  const env = options.env || process.env;
  const harness = String(options.harness || 'claude').trim().toLowerCase() === 'cursor' ? 'cursor' : 'claude';
  const eventSpec = normalizeEventSpec(rawEvent);
  if (!eventSpec) {
    return { exitCode: 0, stdout: '', standby: true, dispatched: [], backedOffUnderLoad: false, durationMs: 0 };
  }

  const raw = String(rawStdin || '');
  let parsed = {};
  if (raw.trim()) {
    try {
      const obj = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj;
      }
    } catch {
      parsed = {};
    }
  }

  const payload = harness === 'cursor'
    ? normalizeCursorPayload(eventSpec.canonical, parsed)
    : parsed;
  const childStdin = harness === 'cursor' ? JSON.stringify(payload) : raw;
  const sessionId = String(payload.session_id || payload.sessionId || '');

  const envChildTimeout = Number(env && env.CREW_HOOK_CHILD_TIMEOUT_MS);
  const envTotalBudget = Number(env && env.CREW_HOOK_BUDGET_MS);
  const childTimeoutMs = Number.isFinite(options.childTimeoutMs) && options.childTimeoutMs > 0
    ? Math.floor(options.childTimeoutMs)
    : (Number.isFinite(envChildTimeout) && envChildTimeout > 0 ? Math.floor(envChildTimeout) : DEFAULT_CHILD_TIMEOUT_MS);
  const totalBudgetMs = Number.isFinite(options.totalBudgetMs) && options.totalBudgetMs > 0
    ? Math.floor(options.totalBudgetMs)
    : (Number.isFinite(envTotalBudget) && envTotalBudget > 0 ? Math.floor(envTotalBudget) : DEFAULT_TOTAL_BUDGET_MS);
  const runner = typeof options.runPersonaHook === 'function' ? options.runPersonaHook : runPersonaHook;

  const { active, crewAll } = getActivePersonasForSession(sessionId, env);

  const loadRatio = Number.isFinite(options.loadRatio) ? options.loadRatio : getNormalizedLoadRatio();
  const loadThreshold = resolveLoadBackoffThreshold(options, env);
  const underHighLoad = loadRatio > loadThreshold;

  // Determine exact JIT target persona(s)
  let targets = [];
  let isExplicitCommand = false;
  if (eventSpec.canonical === 'user-prompt-submit') {
    const promptText = payload.prompt || payload.user_prompt || '';
    const directTarget = matchPromptTargetPersona(promptText);
    isExplicitCommand = Boolean(directTarget);
    if (!directTarget && !crewAll && active.length === 0) {
      const out = harness === 'cursor'
        ? formatCursorOutput(eventSpec.canonical)
        : formatClaudeOutput(eventSpec);
      const durationMs = Math.max(0, Date.now() - startMs);
      if (durationMs >= SLOW_HOOK_THRESHOLD_MS) {
        appendHookTelemetryEvent({
          tsIso: new Date().toISOString(),
          harness,
          event: eventSpec.canonical,
          personaId: 'standby',
          durationMs,
          timedOut: false,
          backedOff: false,
          loadRatio: Math.round(loadRatio * 100) / 100,
        }, env);
      }
      return { ...out, standby: true, dispatched: [], backedOffUnderLoad: false, durationMs };
    }
    // Back off ambient non-command hydration under high system load
    if (!isExplicitCommand && underHighLoad) {
      const out = harness === 'cursor'
        ? formatCursorOutput(eventSpec.canonical)
        : formatClaudeOutput(eventSpec);
      const durationMs = Math.max(0, Date.now() - startMs);
      appendHookTelemetryEvent({
        tsIso: new Date().toISOString(),
        harness,
        event: eventSpec.canonical,
        personaId: active[0] || 'crew',
        durationMs,
        timedOut: false,
        backedOff: true,
        loadRatio: Math.round(loadRatio * 100) / 100,
      }, env);
      return { ...out, standby: false, dispatched: [], backedOffUnderLoad: true, durationMs };
    }
    const targetSet = new Set(active);
    if (directTarget === 'crew') {
      const leader = resolveLeaderPersona(eventSpec.hookFile, env, harness) || 'headhoncho';
      targetSet.add(leader);
    } else if (directTarget) {
      targetSet.add(directTarget);
    } else if (crewAll && targetSet.size === 0) {
      const leader = resolveLeaderPersona(eventSpec.hookFile, env, harness) || 'headhoncho';
      targetSet.add(leader);
    }
    targets = [...targetSet];
  } else if (eventSpec.canonical === 'pre-tool-use') {
    if (!crewAll && active.length === 0) {
      const out = harness === 'cursor'
        ? formatCursorOutput(eventSpec.canonical)
        : formatClaudeOutput(eventSpec);
      return { ...out, standby: true, dispatched: [], backedOffUnderLoad: false, durationMs: Math.max(0, Date.now() - startMs) };
    }
    // Never skip security PreToolUse guards under load
    targets = active.length > 0 ? active : KNOWN_PERSONAS;
  } else {
    // session-start or subagent-start
    if (!crewAll && active.length === 0) {
      const out = harness === 'cursor'
        ? formatCursorOutput(eventSpec.canonical)
        : formatClaudeOutput(eventSpec);
      return { ...out, standby: true, dispatched: [], backedOffUnderLoad: false, durationMs: Math.max(0, Date.now() - startMs) };
    }
    if (underHighLoad) {
      const out = harness === 'cursor'
        ? formatCursorOutput(eventSpec.canonical)
        : formatClaudeOutput(eventSpec);
      const durationMs = Math.max(0, Date.now() - startMs);
      appendHookTelemetryEvent({
        tsIso: new Date().toISOString(),
        harness,
        event: eventSpec.canonical,
        personaId: active[0] || 'crew',
        durationMs,
        timedOut: false,
        backedOff: true,
        loadRatio: Math.round(loadRatio * 100) / 100,
      }, env);
      return { ...out, standby: false, dispatched: [], backedOffUnderLoad: true, durationMs };
    }
    if (active.length > 0) {
      targets = active;
    } else {
      const leader = resolveLeaderPersona(eventSpec.hookFile, env, harness) || 'headhoncho';
      targets = [leader];
    }
  }

  const deadline = startMs + totalBudgetMs;
  const contexts = [];
  const dispatched = [];
  const timedOutPersonas = [];

  for (const personaId of targets) {
    const remaining = deadline - Date.now();
    if (remaining <= 100) {
      timedOutPersonas.push(personaId);
      appendHookTelemetryEvent({
        tsIso: new Date().toISOString(),
        harness,
        event: eventSpec.canonical,
        personaId,
        durationMs: Math.max(0, Date.now() - startMs),
        timedOut: true,
        backedOff: false,
        loadRatio: Math.round(loadRatio * 100) / 100,
      }, env);
      break;
    }
    const budget = Math.min(childTimeoutMs, remaining);
    const childStart = Date.now();
    const res = runner(personaId, eventSpec.hookFile, childStdin, {
      env,
      harness,
      timeoutMs: budget,
    });
    if (!res) continue;
    const childDurationMs = Math.max(0, Date.now() - childStart);
    dispatched.push(personaId);
    appendHookTelemetryEvent({
      tsIso: new Date().toISOString(),
      harness,
      event: eventSpec.canonical,
      personaId,
      durationMs: childDurationMs,
      timedOut: Boolean(res.timedOut),
      backedOff: false,
      loadRatio: Math.round(loadRatio * 100) / 100,
    }, env);
    if (res.timedOut) {
      timedOutPersonas.push(personaId);
      continue;
    }

    const trimmed = String(res.stdout || '').trim();
    if (!trimmed) continue;

    if (eventSpec.canonical === 'pre-tool-use') {
      try {
        const outJson = JSON.parse(trimmed);
        const hso = outJson && outJson.hookSpecificOutput;
        if (hso && hso.permissionDecision === 'deny') {
          const reason = hso.permissionDecisionReason || `Blocked by ${personaId} PreToolUse guard.`;
          const out = harness === 'cursor'
            ? formatCursorOutput(eventSpec.canonical, { deniedReason: reason })
            : formatClaudeOutput(eventSpec, { deniedRawStdout: res.stdout, deniedReason: reason });
          return {
            ...out,
            standby: false,
            dispatched,
            blockedBy: personaId,
            timedOutPersonas,
            backedOffUnderLoad: false,
            durationMs: Math.max(0, Date.now() - startMs),
          };
        }
      } catch {
        // Ignore non-JSON guard output
      }
      continue;
    }

    try {
      const outJson = JSON.parse(trimmed);
      const ctx = outJson && outJson.hookSpecificOutput && outJson.hookSpecificOutput.additionalContext;
      if (typeof ctx === 'string' && ctx.trim()) {
        contexts.push(ctx);
      }
    } catch {
      // Ignore non-JSON output
    }
  }

  const formatted = harness === 'cursor'
    ? formatCursorOutput(eventSpec.canonical, { contexts })
    : formatClaudeOutput(eventSpec, { contexts });

  return {
    ...formatted,
    standby: false,
    dispatched,
    timedOutPersonas,
    backedOffUnderLoad: false,
    durationMs: Math.max(0, Date.now() - startMs),
  };
}

function readStdinBounded(timeoutMs = DEFAULT_STDIN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let raw = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.removeListener('data', onData); } catch {}
      try { process.stdin.removeListener('end', finish); } catch {}
      try { process.stdin.removeListener('error', finish); } catch {}
      try { process.stdin.pause(); } catch {}
      resolve(raw);
    };
    const onData = (chunk) => {
      if (raw.length < MAX_STDIN_BYTES) {
        raw += String(chunk).slice(0, MAX_STDIN_BYTES - raw.length);
      }
      if (raw.length >= MAX_STDIN_BYTES) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function parseCliInvocation(argv) {
  let harness = 'claude';
  let event = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--harness' && argv[i + 1]) {
      harness = String(argv[++i]);
    } else if (arg.startsWith('--harness=')) {
      harness = arg.slice('--harness='.length);
    } else if (arg === '--event' && argv[i + 1]) {
      event = String(argv[++i]);
    } else if (arg.startsWith('--event=')) {
      event = arg.slice('--event='.length);
    } else if (!arg.startsWith('-') && !event) {
      event = arg;
    }
  }
  return { harness, event };
}

module.exports = {
  KNOWN_PERSONAS,
  PERSONA_ALIASES,
  MAX_STDIN_BYTES,
  DEFAULT_CHILD_TIMEOUT_MS,
  DEFAULT_TOTAL_BUDGET_MS,
  DEFAULT_LOAD_BACKOFF_THRESHOLD,
  SLOW_HOOK_THRESHOLD_MS,
  getHookTelemetryPath,
  getNormalizedLoadRatio,
  appendHookTelemetryEvent,
  normalizeEventSpec,
  matchPromptTargetPersona,
  getActivePersonasForSession,
  resolvePersonaPluginDir,
  normalizeCursorPayload,
  formatCursorOutput,
  formatClaudeOutput,
  runPersonaHook,
  dispatchEvent,
  parseCliInvocation,
};

if (require.main === module) {
  const { harness, event } = parseCliInvocation(process.argv.slice(2));
  let exitCode = 0;
  (async () => {
    const raw = await readStdinBounded();
    const res = dispatchEvent(event, raw, { env: process.env, harness, startMs: PROCESS_START_MS });
    if (res && res.stdout) {
      process.stdout.write(res.stdout);
    }
    exitCode = res && typeof res.exitCode === 'number' ? res.exitCode : 0;
  })()
    .catch(() => {
      exitCode = 0;
    })
    .finally(() => {
      setTimeout(() => process.exit(exitCode), 0);
    });
}
