#!/usr/bin/env node
'use strict';
/**
 * Standalone multi-harness installer & updater for CrewFlashMob.
 *
 * Installs the Crew coordinator skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`)
 * and zero-dependency planner CLI (`crew-flashmob` / `crew-mob`) across every detected harness:
 *   - Claude Code        (~/.claude/plugins/ + settings.json)
 *   - OpenAI Codex       (~/.codex/plugins/cache/ + config.toml)
 *   - GitHub Copilot CLI (~/.copilot/plugins/crew-flashmob/)
 *   - Grok CLI           (~/.grok/installed-plugins/ + config.toml)
 *   - Antigravity CLI    (~/.gemini/config/plugins/crew-flashmob/ in 1x skills mode + rules/AGENTS.md bridge + GEMINI.md rule)
 *   - Gemini CLI         (~/.gemini/extensions/crew-flashmob/)
 *   - Pi / Oh My Pi      (~/.pi/agent/skills/)
 *   - OpenCode           (~/.config/opencode/skills/)
 *   - Cursor             (~/.cursor/plugins/crew-flashmob/)
 *   - Crew Registry      ($CREW_CONFIG_DIR/registry/personas/flashmob.json + presence.jsonl)
 *   - Local CLI PATH     (~/.local/bin/crew-flashmob & crew-mob executable shims when ~/.local/bin exists)
 *
 * Works 100% standalone without requiring the larger Crew desktop/Tauri repository.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  getHomeDir,
  resolveCrewConfigDir,
  isAutoUpdateTempPath,
  isEphemeralTempPath,
  resolveStandaloneCliDir,
  syncDirectoryBundleAtomic,
} = require('../lib/fs-safe');
const {
  AGY_BRIDGE_START,
  AGY_BRIDGE_END,
  buildAntigravityDiscoveryBridgeBody,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityDiscoveryBridge,
  syncAntigravityGlobalRule,
} = require('./antigravity-mode');
const {
  STANDALONE_CLI_BUNDLE_ITEMS,
  bundleItemsForHarness,
  harnessUsesOpenAiYaml,
} = require('../lib/harness');
const { claimGraphOwnership } = require('../lib/graph-owner');
const { syncClaudeStandbyDiscoveryBridge } = require('../lib/crew-infra');
const { inspectHostModelHealth } = require('../lib/host-capabilities');
const {
  normalizePersonaMode,
  resolvePersonaMode,
  normalizePersonaCommands,
  resolvePersonaCommands,
  detectNeedsManagedRecovery,
  applyManagedPersonasMode,
  formatManagedPersonasSummary,
} = require('./managed-personas-mode');
const {
  resolveResourceLimitsConfigPath,
  resolveEffectiveResourceLimits,
  saveResourceLimitsConfig,
  applyResourceLimitsToHarnesses,
} = require('../lib/resource-limits');
const {
  optimizeHarnesses,
  resetHarnessOptimizations,
  formatHarnessOptimizationReport,
} = require('./optimize-harnesses');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_ID = 'crew-flashmob';
const LEGACY_GHOST_ID = 'flashmob';
const VALID_CLAUDE_MARKETPLACE_SOURCES = Object.freeze(new Set([
  'url',
  'github',
  'git',
  'npm',
  'file',
  'directory',
  'skills-dir',
  'hostPattern',
  'pathPattern',
  'settings',
]));
const REPO_SLUG = 'openasocket/CrewFlashMob';
const REPO_URL = 'https://github.com/openasocket/CrewFlashMob';
const REPO_GIT_URL = `${REPO_URL}.git`;
const SKILL_SLUGS = ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob', 'crew-brainstorm', 'crew-teams'];
const HARNESS_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  copilot: 'GitHub Copilot CLI',
  grok: 'Grok CLI',
  antigravity: 'Antigravity CLI',
  gemini: 'Gemini CLI',
  pi: 'Pi / Oh My Pi',
  opencode: 'OpenCode',
  cursor: 'Cursor',
});
const SUPPORTED_HARNESS_LIST = Object.freeze(Object.keys(HARNESS_LABELS));
const SUPPORTED_HARNESSES = new Set(SUPPORTED_HARNESS_LIST);

const VALID_PERSONA_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_DESCRIPTOR_BYTES = 32768;
const MAX_PRESENCE_EVENT_BYTES = 4096;
const MANIFEST_SENSITIVE_RE =
  /(?:https?:\/\/\S+|(?<![A-Za-z0-9_.-])(?:\/(?:Users|home|private|var\/folders|tmp|Volumes|etc|root)\/\S+|~\/[^\s"'<>]+)|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>]+|-----BEGIN (?:[A-Z0-9 ]{1,48} )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|(?:rk|pk)_live_[0-9A-Za-z]{20,})\b)/i;

const DANGEROUS_CHILD_ENV_VARS = [
  'NODE_OPTIONS',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
];
const HARDENED_GIT_FLAGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
];

class ConfigFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigFormatError';
  }
}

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

function resolveEnvDirOverride(env, key, fallbackPath) {
  const raw = env && typeof env[key] === 'string' ? env[key].trim() : '';
  return raw ? path.resolve(raw) : fallbackPath;
}

function detectIsolatedHomeWarning(env = process.env) {
  const rawHome = env && typeof env.HOME === 'string' ? env.HOME.trim() : '';
  if (!rawHome) return null;
  const normalized = rawHome.split('\\').join('/');
  if (!normalized.includes('/.crew-homes/')) return null;
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === '/') end -= 1;
  const trimmed = normalized.slice(0, end);
  const rawBase = path.posix.basename(trimmed) || 'isolated-profile';
  let safeBase = '';
  for (let i = 0; i < rawBase.length && safeBase.length < 128; i += 1) {
    const code = rawBase.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) safeBase += rawBase[i];
  }
  const profileLabel = safeBase || 'isolated-profile';
  return `[crew-flashmob install] Notice: HOME points to an isolated profile directory (${profileLabel}). Prefix with HOME=/Users/<user> (or your real user HOME) to sync real host ~/.claude / ~/.local/bin installations.`;
}

function resolveStopDir(targetRoot, home) {
  const resolvedHome = path.resolve(home);
  const resolvedTarget = path.resolve(targetRoot);
  const insideHome =
    resolvedTarget === resolvedHome || resolvedTarget.startsWith(`${resolvedHome}${path.sep}`);
  return insideHome ? resolvedHome : path.dirname(resolvedTarget);
}

function readOptionalConfigText(filePath, label, stopDir = null) {
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const st = assertNotSymlinkIfExists(filePath, label);
  if (!st) return { exists: false, text: '' };
  const text = readRegularFileBounded(filePath, MAX_CONFIG_BYTES, label, stopDir);
  return { exists: true, text };
}

function parseJsonObjectConfig(rawText, label) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new ConfigFormatError(`Invalid JSON in ${label}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigFormatError(`Invalid ${label}: root must be a JSON object`);
  }
  return parsed;
}

function ensureOptionalPlainObjectField(obj, fieldName, label) {
  if (obj[fieldName] === undefined) {
    obj[fieldName] = {};
    return obj[fieldName];
  }
  if (!isPlainObject(obj[fieldName])) {
    throw new ConfigFormatError(`Invalid ${label}.${fieldName}: expected a JSON object`);
  }
  return obj[fieldName];
}

function readCurrentVersion() {
  try {
    const raw = readRegularFileBounded(path.join(ROOT, 'package.json'), MAX_CONFIG_BYTES, 'package.json');
    return JSON.parse(raw).version || '0.1.3';
  } catch {
    return '0.1.3';
  }
}

function loadAndValidatePersonaManifest(manifestPath = path.join(ROOT, 'crew-persona.json')) {
  const st = assertNotSymlinkIfExists(manifestPath, 'crew-persona.json');
  if (!st || !st.isFile()) {
    throw new Error(`Invalid crew-persona.json: must be a regular non-symlink file (${manifestPath})`);
  }
  if (st.size <= 0 || st.size > MAX_DESCRIPTOR_BYTES) {
    throw new Error(`Invalid crew-persona.json: size ${st.size} bytes exceeds limit ${MAX_DESCRIPTOR_BYTES}`);
  }

  const rawText = readRegularFileBounded(manifestPath, MAX_DESCRIPTOR_BYTES, 'crew-persona.json');
  const byteLen = Buffer.byteLength(rawText, 'utf8');
  if (byteLen <= 0 || byteLen > MAX_DESCRIPTOR_BYTES) {
    throw new Error(`Invalid crew-persona.json: UTF-8 byte length ${byteLen} exceeds ${MAX_DESCRIPTOR_BYTES}`);
  }
  if (MANIFEST_SENSITIVE_RE.test(rawText)) {
    throw new Error('Invalid crew-persona.json: contains forbidden URL, local path, or secret');
  }

  const parsed = parseJsonObjectConfig(rawText, 'crew-persona.json');
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Invalid crew-persona.json: schemaVersion must be 1, got ${JSON.stringify(parsed.schemaVersion)}`);
  }
  if (typeof parsed.id !== 'string' || !VALID_PERSONA_ID_RE.test(parsed.id) || parsed.id === 'crew' || parsed.id === 'ai-audit') {
    throw new Error(`Invalid crew-persona.json: invalid id ${JSON.stringify(parsed.id)}`);
  }
  if (typeof parsed.handle !== 'string' || !parsed.handle.trim()) {
    throw new Error('Invalid crew-persona.json: handle must be a non-empty string');
  }
  if (typeof parsed.version !== 'string' || !SAFE_VERSION_RE.test(parsed.version.trim())) {
    throw new Error(`Invalid crew-persona.json: invalid version ${JSON.stringify(parsed.version)}`);
  }
  if (typeof parsed.kind !== 'string' || !['universal', 'domaincraft', 'community'].includes(parsed.kind)) {
    throw new Error(`Invalid crew-persona.json: invalid kind ${JSON.stringify(parsed.kind)}`);
  }
  if (typeof parsed.squad !== 'string' || !parsed.squad.trim()) {
    throw new Error('Invalid crew-persona.json: squad must be a non-empty string');
  }
  if (!Number.isInteger(parsed.pipelinePriority) || parsed.pipelinePriority < 10) {
    throw new Error(`Invalid crew-persona.json: pipelinePriority must be an integer >= 10, got ${JSON.stringify(parsed.pipelinePriority)}`);
  }
  const expectedStoreFile = `.${parsed.id}.json`;
  if (parsed.storeFile !== expectedStoreFile) {
    throw new Error(`Invalid crew-persona.json: storeFile must strictly equal ${expectedStoreFile}, got ${JSON.stringify(parsed.storeFile)}`);
  }
  if (typeof parsed.wireEnvelope !== 'string' || !parsed.wireEnvelope.trim()) {
    throw new Error('Invalid crew-persona.json: wireEnvelope must be a non-empty string');
  }
  if (
    !Array.isArray(parsed.alterEgos) ||
    parsed.alterEgos.length === 0 ||
    parsed.alterEgos.some((a) => !a || typeof a.id !== 'string' || !a.id.trim() || typeof a.name !== 'string' || !a.name.trim())
  ) {
    throw new Error('Invalid crew-persona.json: alterEgos must be a non-empty array of {id, name}');
  }
  if (typeof parsed.themePosture !== 'string' || !parsed.themePosture.trim()) {
    throw new Error('Invalid crew-persona.json: themePosture must be a non-empty string');
  }
  if (!Array.isArray(parsed.gates) || parsed.gates.length === 0 || parsed.gates.some((g) => typeof g !== 'string' || !g.trim())) {
    throw new Error('Invalid crew-persona.json: gates must be a non-empty string array');
  }
  if (typeof parsed.pushbackDomain !== 'string' || !parsed.pushbackDomain.trim()) {
    throw new Error('Invalid crew-persona.json: pushbackDomain must be a non-empty string');
  }
  if (!Array.isArray(parsed.skills) || parsed.skills.length === 0 || parsed.skills.some((s) => typeof s !== 'string' || !s.trim())) {
    throw new Error('Invalid crew-persona.json: skills must be a non-empty string array');
  }
  if (parsed.memoryNamespace !== `memory/agents/${parsed.id}`) {
    throw new Error(`Invalid crew-persona.json: memoryNamespace must equal memory/agents/${parsed.id}`);
  }
  if (typeof parsed.enclaveAware !== 'boolean') {
    throw new Error('Invalid crew-persona.json: enclaveAware must be boolean');
  }
  if (typeof parsed.installerScript !== 'string' || !parsed.installerScript.trim()) {
    throw new Error('Invalid crew-persona.json: installerScript must be a non-empty string');
  }

  return parsed;
}

/**
 * Atomic Drop-In Presence Registration:
 * Reads & validates `crew-persona.json`, strips `installerTargets` before writing the
 * drop-in descriptor to `$CREW_CONFIG_DIR/registry/personas/<id>.json` (so Rust
 * `#[serde(deny_unknown_fields)]` in `registry_discovery.rs` accepts it cleanly),
 * and appends one `<4096B` LF-only JSONL presence event to `$CREW_CONFIG_DIR/registry/presence.jsonl`.
 */
function registerCrewPresence(opts = {}) {
  const env = opts.env || process.env;
  const dryRun = Boolean(opts.dryRun);
  const manifestPath = opts.manifestPath || path.join(ROOT, 'crew-persona.json');
  const manifest = loadAndValidatePersonaManifest(manifestPath);

  const home = getHomeDir(env);
  const crewDir = resolveCrewConfigDir(env);
  const registryDir = path.join(crewDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');
  const descriptorPath = path.join(personasDir, `${manifest.id}.json`);
  const presenceLogPath = path.join(registryDir, 'presence.jsonl');

  if (dryRun) {
    return {
      registered: false,
      dryRun: true,
      id: manifest.id,
      version: manifest.version,
      descriptorPath,
      presenceLogPath,
      action: `would register presence -> ${descriptorPath} (+ ${presenceLogPath})`,
    };
  }

  const stopDir = resolveStopDir(crewDir, home);

  assertNoAncestorSymlinks(descriptorPath, 'persona descriptor', stopDir);
  assertNoAncestorSymlinks(presenceLogPath, 'presence log', stopDir);

  fs.mkdirSync(personasDir, { recursive: true, mode: 0o700 });

  // Strip installerTargets so Rust #[serde(deny_unknown_fields)] accepts the drop-in descriptor
  const descriptor = { ...manifest };
  delete descriptor.installerTargets;

  const descriptorJson = `${JSON.stringify(descriptor, null, 2)}\n`;
  if (Buffer.byteLength(descriptorJson, 'utf8') > MAX_DESCRIPTOR_BYTES) {
    throw new Error(`Persona descriptor exceeds ${MAX_DESCRIPTOR_BYTES} bytes`);
  }

  writeAtomicNoFollow(descriptorPath, descriptorJson, 'persona descriptor', 0o600, stopDir);

  const eventRecord = {
    tsIso: new Date().toISOString(),
    event: 'installed',
    id: descriptor.id,
    handle: descriptor.handle,
    version: descriptor.version,
    pipelinePriority: descriptor.pipelinePriority,
    storeFile: descriptor.storeFile,
  };
  const eventLine = `${JSON.stringify(eventRecord).replace(/[\r\n]/g, ' ')}\n`;
  if (Buffer.byteLength(eventLine, 'utf8') >= MAX_PRESENCE_EVENT_BYTES) {
    throw new Error(`Presence JSONL event exceeds <${MAX_PRESENCE_EVENT_BYTES}B limit`);
  }

  const logSt = assertNotSymlinkIfExists(presenceLogPath, 'presence log');
  if (logSt && !logSt.isFile()) {
    throw new Error(`Invalid presence log: must be a regular file (${presenceLogPath})`);
  }
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(presenceLogPath, openFlags, 0o600);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid presence log: must be a regular file (${presenceLogPath})`);
    }
    if (!logSt && process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    const buf = Buffer.from(eventLine, 'utf8');
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(fd, buf, written, buf.length - written);
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    registered: true,
    dryRun: false,
    id: descriptor.id,
    version: descriptor.version,
    descriptorPath,
    presenceLogPath,
    event: eventRecord,
    action: `registered presence -> ${descriptorPath}`,
  };
}

function findBinaryOnPath(binaryName, env = process.env) {
  if (
    typeof binaryName !== 'string' ||
    !binaryName.trim() ||
    binaryName.includes('\0') ||
    binaryName.includes('/') ||
    binaryName.includes('\\')
  ) {
    return null;
  }
  const safeEnv = env || process.env;
  const isWin = process.platform === 'win32';
  const home = getHomeDir(safeEnv);
  const pathSep = isWin ? ';' : ':';
  const hasExplicitPath = Object.prototype.hasOwnProperty.call(safeEnv, 'PATH');
  const rawDirs = (safeEnv.PATH || '').split(pathSep).filter(Boolean);
  const userExtraDirs = isWin
    ? [path.join(home, '.grok', 'bin'), path.join(home, 'AppData', 'Roaming', 'npm')]
    : [path.join(home, '.grok', 'bin'), path.join(home, '.local', 'bin')];
  const systemExtraDirs = !isWin && (!hasExplicitPath || rawDirs.includes('/usr/bin'))
    ? ['/opt/homebrew/bin', '/usr/local/bin']
    : [];
  const searchDirs = [...new Set([...rawDirs, ...userExtraDirs, ...systemExtraDirs])];
  const exts = isWin
    ? (safeEnv.PATHEXT ? safeEnv.PATHEXT.split(';').filter(Boolean) : ['.exe', '.cmd', '.bat'])
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          if ((st.mode & 0o111) === 0) continue;
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function scrubChildEnv(env = process.env) {
  const clean = { ...(env || process.env), GIT_TERMINAL_PROMPT: '0' };
  for (const key of DANGEROUS_CHILD_ENV_VARS) {
    delete clean[key];
  }
  return clean;
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 20000, cwd = ROOT) {
  if (!binPath || !Array.isArray(args)) return { ok: false, status: -1, stdout: '', stderr: 'invalid command' };
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  const res = spawnSync(binPath, args, {
    cwd,
    env: scrubChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: isWinCmd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function maybeAutoPullRepo({ gitBin, rootDir = ROOT, env = process.env, runner = runCliSafe } = {}) {
  if (!gitBin || !rootDir || !fs.existsSync(path.join(rootDir, '.git'))) {
    return null;
  }
  const branchRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'rev-parse', '--abbrev-ref', 'HEAD'], env, 3000, rootDir);
  if (!branchRes || !branchRes.ok || String(branchRes.stdout || '').trim() !== 'main') {
    return null;
  }
  const remoteRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'remote'], env, 3000, rootDir);
  if (!remoteRes || !remoteRes.ok) {
    return null;
  }
  const remotes = String(remoteRes.stdout || '')
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (!remotes.includes('origin')) {
    return null;
  }
  const statusRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'status', '--porcelain'], env, 3000, rootDir);
  if (!statusRes || !statusRes.ok || String(statusRes.stdout || '').trim() !== '') {
    return null;
  }
  const beforeShaRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'rev-parse', 'HEAD'], env, 3000, rootDir);
  const beforeSha = beforeShaRes && beforeShaRes.ok ? String(beforeShaRes.stdout || '').trim() : '';

  const pullRes = runner(
    gitBin,
    [...HARDENED_GIT_FLAGS, 'pull', '--ff-only', 'origin', 'main', '--tags'],
    env,
    15000,
    rootDir
  );
  if (!pullRes || !pullRes.ok) {
    return null;
  }

  const afterShaRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'rev-parse', 'HEAD'], env, 3000, rootDir);
  const afterSha = afterShaRes && afterShaRes.ok ? String(afterShaRes.stdout || '').trim() : '';

  if (beforeSha && afterSha && beforeSha !== afterSha) {
    return `updated main (${beforeSha.slice(0, 7)} -> ${afterSha.slice(0, 7)})`;
  }
  return null;
}

function stripNonCodexSkillMetadata(skillsDir) {
  const rootSt = assertNoSymlinksInTree(skillsDir, 'skills dir');
  if (!rootSt || !rootSt.isDirectory()) return;
  for (const slug of SKILL_SLUGS) {
    const agentsDir = path.join(skillsDir, slug, 'agents');
    const st = assertNoSymlinksInTree(agentsDir, `skill agents dir ${slug}`);
    if (st && st.isDirectory()) {
      fs.rmSync(agentsDir, { recursive: true, force: true });
    }
  }
}

function copyHarnessBundle(srcDir, destDir, harnessId, stopDir = null) {
  const resolvedDest = path.resolve(destDir);
  const destLabel = `${harnessId} plugin destination`;
  assertNoAncestorSymlinks(resolvedDest, destLabel, stopDir);
  const existingDest = assertNoSymlinksInTree(resolvedDest, destLabel);
  if (existingDest && !existingDest.isDirectory()) {
    throw new Error(`Invalid ${destLabel}: must be a directory (${destDir})`);
  }

  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  assertNoAncestorSymlinks(resolvedDest, destLabel, stopDir);

  const stageDir = `${resolvedDest}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  assertNotSymlinkIfExists(stageDir, `${destLabel} staging dir`);
  try {
    fs.mkdirSync(stageDir, { recursive: false, mode: 0o755 });
    for (const item of bundleItemsForHarness(harnessId)) {
      const srcPath = path.join(srcDir, item);
      if (!lstatExists(srcPath)) continue;
      assertNoAncestorSymlinks(srcPath, `${harnessId} bundle source ${item}`, srcDir);
      assertNoSymlinksInTree(srcPath, `${harnessId} bundle source ${item}`);
      const stageItemPath = path.join(stageDir, item);
      fs.mkdirSync(path.dirname(stageItemPath), { recursive: true });
      fs.cpSync(srcPath, stageItemPath, {
        recursive: true,
        force: false,
        errorOnExist: true,
        dereference: false,
      });
    }
    if (!harnessUsesOpenAiYaml(harnessId)) {
      stripNonCodexSkillMetadata(path.join(stageDir, 'skills'));
    }
    assertNoSymlinksInTree(stageDir, `${destLabel} staging dir`);
    const preSwapDest = assertNoSymlinksInTree(resolvedDest, destLabel);
    if (preSwapDest && !preSwapDest.isDirectory()) {
      throw new Error(`Invalid ${destLabel}: must be a directory (${destDir})`);
    }
    if (preSwapDest) {
      fs.rmSync(resolvedDest, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, resolvedDest);
  } catch (err) {
    try {
      const st = assertNotSymlinkIfExists(stageDir, `${destLabel} staging cleanup`);
      if (st) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup if stageDir was not created or already removed
    }
    throw err;
  }
}

function syncStandaloneSkillsDir(skillsRoot, label, harnessId, stopDir = null) {
  const resolvedRoot = path.resolve(skillsRoot);
  assertNoAncestorSymlinks(resolvedRoot, label, stopDir);
  const rootSt = assertNotSymlinkIfExists(resolvedRoot, label);
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid ${label}: must be a directory (${skillsRoot})`);
  }

  // Pre-flight check all managed skill directories before creating or mutating any directory
  if (rootSt) {
    for (const slug of SKILL_SLUGS) {
      const dst = path.join(resolvedRoot, slug);
      const existingSkill = assertNoSymlinksInTree(dst, `${label}/${slug}`);
      if (existingSkill && !existingSkill.isDirectory()) {
        throw new Error(`Invalid ${label}/${slug}: must be a directory (${dst})`);
      }
    }
  }

  fs.mkdirSync(resolvedRoot, { recursive: true });
  assertNoAncestorSymlinks(resolvedRoot, label, stopDir);

  for (const slug of SKILL_SLUGS) {
    const src = path.join(ROOT, 'skills', slug);
    const dst = path.join(resolvedRoot, slug);
    assertNoSymlinksInTree(src, `repo skill ${slug}`);
    const existingSkill = assertNoSymlinksInTree(dst, `${label}/${slug}`);
    if (existingSkill && !existingSkill.isDirectory()) {
      throw new Error(`Invalid ${label}/${slug}: must be a directory (${dst})`);
    }

    const stageDir = `${dst}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    assertNotSymlinkIfExists(stageDir, `${label}/${slug} staging dir`);
    try {
      fs.cpSync(src, stageDir, {
        recursive: true,
        force: false,
        errorOnExist: true,
        dereference: false,
      });
      if (!harnessUsesOpenAiYaml(harnessId)) {
        const agentsDir = path.join(stageDir, 'agents');
        const agentsSt = assertNoSymlinksInTree(agentsDir, `${label}/${slug}/agents`);
        if (agentsSt && agentsSt.isDirectory()) {
          fs.rmSync(agentsDir, { recursive: true, force: true });
        }
      }
      assertNoSymlinksInTree(stageDir, `${label}/${slug} staging dir`);
      const preSwap = assertNoSymlinksInTree(dst, `${label}/${slug}`);
      if (preSwap && !preSwap.isDirectory()) {
        throw new Error(`Invalid ${label}/${slug}: must be a directory (${dst})`);
      }
      if (preSwap) {
        fs.rmSync(dst, { recursive: true, force: true });
      }
      fs.renameSync(stageDir, dst);
    } catch (err) {
      try {
        const st = assertNotSymlinkIfExists(stageDir, `${label}/${slug} staging cleanup`);
        if (st) fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
      throw err;
    }
  }
}

function pruneDuplicateStandaloneSkills(skillsRoot, label, stopDir = null) {
  assertNoAncestorSymlinks(skillsRoot, label, stopDir);
  const rootSt = assertNotSymlinkIfExists(skillsRoot, label);
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid ${label}: must be a directory (${skillsRoot})`);
  }
  if (!rootSt) return 0;

  const toRemove = [];
  for (const slug of SKILL_SLUGS) {
    const dst = path.join(skillsRoot, slug);
    const st = assertNoSymlinksInTree(dst, `${label}/${slug}`);
    if (!st) continue;
    if (!st.isDirectory()) {
      throw new Error(`Invalid ${label}/${slug}: must be a directory (${dst})`);
    }
    toRemove.push(dst);
  }

  for (const dst of toRemove) {
    assertNoSymlinksInTree(dst, label);
    fs.rmSync(dst, { recursive: true, force: true });
  }
  return toRemove.length;
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function formatWindowsCmdShim(targetScript) {
  if (typeof targetScript !== 'string' || targetScript.trim() === '') {
    throw new Error('Unsafe Windows shim target: expected non-empty path string');
  }
  if (targetScript.includes('"') || /[\x00-\x1f\x7f]/.test(targetScript)) {
    throw new Error('Unsafe Windows shim target: contains quote or ASCII control character');
  }
  const escaped = targetScript.replace(/%/g, '%%');
  return `@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "${escaped}" %*\r\n`;
}

function getLatestCommitSha(env = process.env) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin || !fs.existsSync(path.join(ROOT, '.git'))) return '';
  const res = runCliSafe(gitBin, [...HARDENED_GIT_FLAGS, 'rev-parse', 'HEAD'], env, 5000);
  return res.ok ? res.stdout.slice(0, 40) : '';
}

function assertValidClaudeMarketplaceSource(src, label = 'Claude marketplace source') {
  if (!isPlainObject(src)) {
    throw new Error(`Invalid ${label}: expected object`);
  }
  if (typeof src.source !== 'string' || !VALID_CLAUDE_MARKETPLACE_SOURCES.has(src.source)) {
    throw new Error(
      `Invalid ${label}.source: ${JSON.stringify(src.source)} (expected one of: ${[...VALID_CLAUDE_MARKETPLACE_SOURCES].join(', ')})`
    );
  }
  if (src.source === 'github' && (typeof src.repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(src.repo))) {
    throw new Error(`Invalid ${label}.repo for github source: ${JSON.stringify(src.repo)}`);
  }
  if (src.source === 'directory' && (typeof src.path !== 'string' || !src.path.trim())) {
    throw new Error(`Invalid ${label}.path for directory source`);
  }
  return src;
}

function decodeTomlUnicodeEscape(hex, contextLabel) {
  if (!/^[0-9A-Fa-f]+$/.test(hex)) {
    throw new ConfigFormatError(`${contextLabel}: invalid Unicode escape \\u/${hex}`);
  }
  const cp = Number.parseInt(hex, 16);
  if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    throw new ConfigFormatError(`${contextLabel}: Unicode escape out of scalar range`);
  }
  return String.fromCodePoint(cp);
}

function decodeTomlBasicString(text, startIdx, contextLabel) {
  let i = startIdx + 1;
  let out = '';
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      throw new ConfigFormatError(`${contextLabel}: unclosed TOML string`);
    }
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) {
      throw new ConfigFormatError(`${contextLabel}: invalid control character in TOML string`);
    }
    if (ch === '"') {
      return { value: out, nextIdx: i + 1 };
    }
    if (ch === '\\') {
      i += 1;
      if (i >= text.length || text[i] === '\n' || text[i] === '\r') {
        throw new ConfigFormatError(`${contextLabel}: unclosed TOML string`);
      }
      const esc = text[i];
      if (esc === '"') out += '"';
      else if (esc === '\\') out += '\\';
      else if (esc === 'b') out += '\b';
      else if (esc === 'f') out += '\f';
      else if (esc === 'n') out += '\n';
      else if (esc === 'r') out += '\r';
      else if (esc === 't') out += '\t';
      else if (esc === 'u') {
        const hex = text.slice(i + 1, i + 5);
        if (hex.length !== 4) {
          throw new ConfigFormatError(`${contextLabel}: incomplete \\uXXXX escape`);
        }
        out += decodeTomlUnicodeEscape(hex, contextLabel);
        i += 4;
      } else if (esc === 'U') {
        const hex = text.slice(i + 1, i + 9);
        if (hex.length !== 8) {
          throw new ConfigFormatError(`${contextLabel}: incomplete \\UXXXXXXXX escape`);
        }
        out += decodeTomlUnicodeEscape(hex, contextLabel);
        i += 8;
      } else {
        throw new ConfigFormatError(`${contextLabel}: invalid TOML escape \\${esc}`);
      }
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  throw new ConfigFormatError(`${contextLabel}: unclosed TOML string`);
}

function decodeTomlLiteralString(text, startIdx, contextLabel) {
  let i = startIdx + 1;
  let out = '';
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      throw new ConfigFormatError(`${contextLabel}: unclosed TOML literal string`);
    }
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) {
      throw new ConfigFormatError(`${contextLabel}: invalid control character in TOML literal string`);
    }
    if (ch === "'") {
      return { value: out, nextIdx: i + 1 };
    }
    out += ch;
    i += 1;
  }
  throw new ConfigFormatError(`${contextLabel}: unclosed TOML literal string`);
}

function skipTomlMultilineBasicString(text, startIdx, contextLabel) {
  let i = startIdx + 3;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 1;
      if (i >= text.length) break;
      const esc = text[i];
      if (esc === '"' || esc === '\\' || 'bfnrt'.includes(esc)) {
        i += 1;
        continue;
      }
      if (esc === 'u') {
        const hex = text.slice(i + 1, i + 5);
        if (hex.length !== 4) throw new ConfigFormatError(`${contextLabel}: incomplete \\uXXXX escape`);
        decodeTomlUnicodeEscape(hex, contextLabel);
        i += 5;
        continue;
      }
      if (esc === 'U') {
        const hex = text.slice(i + 1, i + 9);
        if (hex.length !== 8) throw new ConfigFormatError(`${contextLabel}: incomplete \\UXXXXXXXX escape`);
        decodeTomlUnicodeEscape(hex, contextLabel);
        i += 9;
        continue;
      }
      if (esc === ' ' || esc === '\t' || esc === '\n') {
        while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
        if (i >= text.length || text[i] !== '\n') {
          throw new ConfigFormatError(`${contextLabel}: invalid line-ending backslash in multiline string`);
        }
        i += 1;
        while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n')) i += 1;
        continue;
      }
      throw new ConfigFormatError(`${contextLabel}: invalid escape \\${esc} in multiline string`);
    }
    if (text.slice(i, i + 3) === '"""') {
      i += 3;
      let extraQuotes = 0;
      while (extraQuotes < 2 && text[i] === '"') {
        i += 1;
        extraQuotes += 1;
      }
      if (text[i] === '"') {
        throw new ConfigFormatError(`${contextLabel}: invalid quote sequence at end of multiline string`);
      }
      return i;
    }
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || code === 0x7f) {
      throw new ConfigFormatError(`${contextLabel}: invalid control character in multiline string`);
    }
    i += 1;
  }
  throw new ConfigFormatError(`${contextLabel}: unclosed multiline TOML string`);
}

function skipTomlMultilineLiteralString(text, startIdx, contextLabel) {
  let i = startIdx + 3;
  while (i < text.length) {
    if (text.slice(i, i + 3) === "'''") {
      i += 3;
      let extraQuotes = 0;
      while (extraQuotes < 2 && text[i] === "'") {
        i += 1;
        extraQuotes += 1;
      }
      if (text[i] === "'") {
        throw new ConfigFormatError(`${contextLabel}: invalid quote sequence at end of multiline literal string`);
      }
      return i;
    }
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || code === 0x7f) {
      throw new ConfigFormatError(`${contextLabel}: invalid control character in multiline literal string`);
    }
    i += 1;
  }
  throw new ConfigFormatError(`${contextLabel}: unclosed multiline TOML literal string`);
}

function skipHorizontalWs(text, idx) {
  let i = idx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i;
}

function parseTomlDottedKey(line, startIdx, contextLabel) {
  let i = skipHorizontalWs(line, startIdx);
  const segments = [];
  while (true) {
    if (i >= line.length) {
      throw new ConfigFormatError(`${contextLabel}: expected TOML key`);
    }
    if (line.slice(i, i + 3) === '"""' || line.slice(i, i + 3) === "'''") {
      throw new ConfigFormatError(`${contextLabel}: multiline string not allowed in TOML key`);
    }
    if (line[i] === '"') {
      const parsed = decodeTomlBasicString(line, i, contextLabel);
      segments.push(parsed.value);
      i = parsed.nextIdx;
    } else if (line[i] === "'") {
      const parsed = decodeTomlLiteralString(line, i, contextLabel);
      segments.push(parsed.value);
      i = parsed.nextIdx;
    } else {
      const bareMatch = line.slice(i).match(/^[A-Za-z0-9_-]+/);
      if (!bareMatch) {
        throw new ConfigFormatError(`${contextLabel}: invalid TOML key syntax`);
      }
      segments.push(bareMatch[0]);
      i += bareMatch[0].length;
    }
    i = skipHorizontalWs(line, i);
    if (i < line.length && line[i] === '.') {
      i = skipHorizontalWs(line, i + 1);
      continue;
    }
    break;
  }
  return { segments, nextIdx: i };
}

function parseTomlTableHeaderLine(line, contextLabel) {
  let i = skipHorizontalWs(line, 0);
  const isArrayTable = line[i + 1] === '[';
  i += isArrayTable ? 2 : 1;
  const { segments, nextIdx } = parseTomlDottedKey(line, i, contextLabel);
  i = nextIdx;
  if (isArrayTable) {
    if (line.slice(i, i + 2) !== ']]') {
      throw new ConfigFormatError(`${contextLabel}: unclosed [[...]] table header`);
    }
    i += 2;
  } else {
    if (line[i] !== ']') {
      throw new ConfigFormatError(`${contextLabel}: unclosed [...] table header`);
    }
    i += 1;
  }
  i = skipHorizontalWs(line, i);
  if (i < line.length && line[i] !== '#') {
    throw new ConfigFormatError(`${contextLabel}: unexpected trailing token after table header`);
  }
  return { isArrayTable, segments };
}

function scanGeneralTomlValue(text, afterEqIdx, contextLabel) {
  let i = skipHorizontalWs(text, afterEqIdx);
  if (i >= text.length || text[i] === '\n' || text[i] === '#') {
    throw new ConfigFormatError(`${contextLabel}: missing TOML value after '='`);
  }
  const stack = [];
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      if (stack.length === 0) return i;
      if (stack[stack.length - 1] === '{') {
        throw new ConfigFormatError(`${contextLabel}: unclosed inline table '{'`);
      }
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (text.slice(i, i + 3) === '"""') {
      i = skipTomlMultilineBasicString(text, i, contextLabel);
      continue;
    }
    if (text.slice(i, i + 3) === "'''") {
      i = skipTomlMultilineLiteralString(text, i, contextLabel);
      continue;
    }
    if (ch === '"') {
      i = decodeTomlBasicString(text, i, contextLabel).nextIdx;
      continue;
    }
    if (ch === "'") {
      i = decodeTomlLiteralString(text, i, contextLabel).nextIdx;
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch);
      i += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (stack.length === 0 || stack[stack.length - 1] !== expected) {
        throw new ConfigFormatError(`${contextLabel}: mismatched '${ch}'`);
      }
      stack.pop();
      i += 1;
      continue;
    }
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) {
      throw new ConfigFormatError(`${contextLabel}: invalid control character in TOML value`);
    }
    i += 1;
  }
  if (stack.length > 0) {
    throw new ConfigFormatError(`${contextLabel}: unclosed '${stack[stack.length - 1]}' in TOML value`);
  }
  return i;
}

function normalizeTomlInput(rawToml, contextLabel) {
  const strippedBom = String(rawToml || '').replace(/^\uFEFF/, '');
  const normalized = strippedBom.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) {
    throw new ConfigFormatError(`${contextLabel}: bare CR control character not allowed in TOML`);
  }
  return normalized;
}

function validateCodexTomlSanity(rawToml) {
  const contextLabel = 'Invalid Codex config.toml';
  const text = normalizeTomlInput(rawToml, contextLabel);
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(pos, lineEnd);
    const firstIdx = skipHorizontalWs(rawLine, 0);
    if (firstIdx >= rawLine.length || rawLine[firstIdx] === '#') {
      pos = lineEnd + 1;
      continue;
    }
    if (rawLine[firstIdx] === '[') {
      parseTomlTableHeaderLine(rawLine, contextLabel);
      pos = lineEnd + 1;
      continue;
    }
    const { nextIdx } = parseTomlDottedKey(rawLine, firstIdx, contextLabel);
    if (nextIdx >= rawLine.length || rawLine[nextIdx] !== '=') {
      throw new ConfigFormatError(`${contextLabel}: expected '=' after key`);
    }
    const afterEqInText = pos + nextIdx + 1;
    const stmtEnd = scanGeneralTomlValue(text, afterEqInText, contextLabel);
    pos = stmtEnd + 1;
  }
}

function pruneGhostCodexFlashmobToml(rawToml, codexRoot) {
  const toml = String(rawToml || '');
  const ghostCacheDir = path.join(codexRoot, 'plugins', 'cache', LEGACY_GHOST_ID);
  if (lstatExists(ghostCacheDir) || toml.includes(`[marketplaces.${LEGACY_GHOST_ID}]`)) {
    return toml;
  }
  const ghostHeader = `[plugins."${LEGACY_GHOST_ID}@${LEGACY_GHOST_ID}"]`;
  if (!toml.includes(ghostHeader)) return toml;
  const lines = toml.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === ghostHeader) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (trimmed.startsWith('[')) {
        skipping = false;
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }
  const cleaned = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return cleaned ? `${cleaned}\n` : '';
}

function formatTomlBasicString(value) {
  return JSON.stringify(String(value)).replace(/\x7f/g, '\\u007f');
}

function parseGrokEnabledArray(text, startIdx, removeSet, collected, contextLabel) {
  let i = skipHorizontalWs(text, startIdx);
  if (i >= text.length || text[i] !== '[') {
    throw new ConfigFormatError(`${contextLabel}: expected TOML array`);
  }
  i += 1;
  let expectCommaOrClose = false;

  while (true) {
    while (i < text.length) {
      const ch = text[i];
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        i += 1;
      } else if (ch === '#') {
        while (i < text.length && text[i] !== '\n') i += 1;
      } else {
        break;
      }
    }
    if (i >= text.length) {
      throw new ConfigFormatError(`${contextLabel}: unclosed TOML array`);
    }

    const ch = text[i];
    if (expectCommaOrClose) {
      if (ch === ',') {
        i += 1;
        expectCommaOrClose = false;
        continue;
      }
      if (ch === ']') {
        i += 1;
        break;
      }
      throw new ConfigFormatError(`${contextLabel}: expected comma or ] in enabled TOML array`);
    }

    if (ch === ']') {
      i += 1;
      break;
    }
    if (text.slice(i, i + 3) === '"""' || text.slice(i, i + 3) === "'''") {
      throw new ConfigFormatError(`${contextLabel}: multiline strings are not allowed in enabled TOML array`);
    }
    if (ch === '"') {
      const parsed = decodeTomlBasicString(text, i, `${contextLabel} (in enabled TOML array)`);
      if (!removeSet.has(parsed.value)) collected.add(parsed.value);
      i = parsed.nextIdx;
      expectCommaOrClose = true;
      continue;
    }
    if (ch === "'") {
      const parsed = decodeTomlLiteralString(text, i, `${contextLabel} (in enabled TOML array)`);
      if (!removeSet.has(parsed.value)) collected.add(parsed.value);
      i = parsed.nextIdx;
      expectCommaOrClose = true;
      continue;
    }
    throw new ConfigFormatError(`${contextLabel}: expected quoted string item in enabled TOML array`);
  }

  i = skipHorizontalWs(text, i);
  if (i < text.length && text[i] !== '\n' && text[i] !== '#') {
    throw new ConfigFormatError(`${contextLabel}: unexpected trailing token after ]`);
  }
  while (i < text.length && text[i] !== '\n') {
    i += 1;
  }
  return i;
}

function mergeGrokEnabledPluginsToml(rawToml, pluginName, opts = {}) {
  const contextLabel = 'Cannot safely merge [plugins].enabled in Grok config.toml';
  const removeSet = new Set(Array.isArray(opts.removeNames) ? opts.removeNames : []);
  const text = normalizeTomlInput(rawToml, contextLabel);

  let inPlugins = false;
  let foundPlugins = false;
  let foundEnabled = false;
  const collected = new Set();
  const out = [];

  const emitEnabledLine = () => {
    const finalItems = [...collected];
    if (!finalItems.includes(pluginName)) {
      finalItems.push(pluginName);
    }
    return `enabled = [${finalItems.map((v) => formatTomlBasicString(v)).join(', ')}]`;
  };

  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(pos, lineEnd);
    const firstIdx = skipHorizontalWs(rawLine, 0);

    if (firstIdx >= rawLine.length || rawLine[firstIdx] === '#') {
      out.push(rawLine);
      pos = lineEnd + 1;
      continue;
    }

    if (rawLine[firstIdx] === '[') {
      const header = parseTomlTableHeaderLine(rawLine, contextLabel);
      if (inPlugins) {
        if (!foundEnabled) {
          let trailingBlankCount = 0;
          while (out.length > 0 && out[out.length - 1].trim() === '') {
            out.pop();
            trailingBlankCount += 1;
          }
          out.push(emitEnabledLine());
          for (let b = 0; b < trailingBlankCount; b += 1) out.push('');
        }
        inPlugins = false;
      }
      const isPluginsSection =
        !header.isArrayTable && header.segments.length === 1 && header.segments[0] === 'plugins';
      if (isPluginsSection) {
        if (foundPlugins) {
          throw new ConfigFormatError(`${contextLabel}: duplicate [plugins] section`);
        }
        foundPlugins = true;
        inPlugins = true;
      }
      out.push(rawLine);
      pos = lineEnd + 1;
      continue;
    }

    const { segments, nextIdx } = parseTomlDottedKey(rawLine, firstIdx, contextLabel);
    if (nextIdx >= rawLine.length || rawLine[nextIdx] !== '=') {
      throw new ConfigFormatError(`${contextLabel}: expected '=' after key`);
    }
    const afterEqInText = pos + nextIdx + 1;

    if (inPlugins && segments.length === 1 && segments[0] === 'enabled') {
      if (foundEnabled) {
        throw new ConfigFormatError(`${contextLabel}: duplicate enabled key in [plugins]`);
      }
      foundEnabled = true;
      const stmtEnd = parseGrokEnabledArray(text, afterEqInText, removeSet, collected, contextLabel);
      out.push(emitEnabledLine());
      pos = stmtEnd + 1;
      continue;
    }

    const stmtEnd = scanGeneralTomlValue(text, afterEqInText, contextLabel);
    out.push(...text.slice(pos, stmtEnd).split('\n'));
    pos = stmtEnd + 1;
  }

  if (inPlugins && !foundEnabled) {
    while (out.length > 0 && out[out.length - 1].trim() === '') {
      out.pop();
    }
    out.push(emitEnabledLine());
  } else if (!foundPlugins) {
    while (out.length > 0 && out[out.length - 1].trim() === '') {
      out.pop();
    }
    if (out.length > 0) out.push('');
    out.push('[plugins]');
    out.push(emitEnabledLine());
  }

  return `${out.join('\n').trimEnd()}\n`;
}

function isClaudeProfileDirectory(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    for (const marker of ['settings.json', '.claude.json', 'plugins', 'projects']) {
      if (lstatExists(path.join(dirPath, marker))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function discoverClaudeConfigRoots(home, env, binPath) {
  const explicit = env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : '';
  if (explicit) {
    const root = resolveEnvDirOverride(env, 'CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
    return lstatExists(root) || binPath ? [root] : [];
  }

  const roots = [];
  const defaultRoot = path.join(home, '.claude');
  if (lstatExists(defaultRoot) || binPath) {
    roots.push(defaultRoot);
  }

  try {
    const homeSt = fs.lstatSync(home);
    if (!homeSt.isSymbolicLink() && homeSt.isDirectory()) {
      const entries = fs.readdirSync(home).sort();
      for (const name of entries) {
        if (!/^\.claude-[A-Za-z0-9._-]+$/.test(name)) continue;
        const candidate = path.join(home, name);
        if (isClaudeProfileDirectory(candidate)) {
          roots.push(candidate);
        }
      }
    }
  } catch {
    // Ignore unreadable home directory
  }

  return roots;
}

function syncSingleClaudeConfigRoot(claudeRoot, home, version, commitSha, opts) {
  const stopDir = resolveStopDir(claudeRoot, home);
  assertNoAncestorSymlinks(claudeRoot, 'Claude config root', stopDir);
  const rootSt = assertNotSymlinkIfExists(claudeRoot, 'Claude config root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Claude config root: must be a directory (${claudeRoot})`);
  }

  const pluginsRoot = path.join(claudeRoot, 'plugins');
  assertNoAncestorSymlinks(pluginsRoot, 'Claude plugins root', stopDir);
  const pluginsSt = assertNotSymlinkIfExists(pluginsRoot, 'Claude plugins root');
  if (pluginsSt && !pluginsSt.isDirectory()) {
    throw new Error(`Invalid Claude plugins root: must be a directory (${pluginsRoot})`);
  }

  const mpDir = path.join(pluginsRoot, 'marketplaces', PLUGIN_ID);
  const cacheParent = path.join(pluginsRoot, 'cache', PLUGIN_ID, PLUGIN_ID);
  const cacheDir = path.join(cacheParent, version);
  const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
  const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
  const settingsFile = path.join(claudeRoot, 'settings.json');
  const claudeMdFile = path.join(claudeRoot, 'CLAUDE.md');
  const key = `${PLUGIN_ID}@${PLUGIN_ID}`;

  // Step 1: Read and validate ALL existing JSON configs (and CLAUDE.md safety) BEFORE mutating disk
  readOptionalConfigText(claudeMdFile, 'Claude CLAUDE.md', stopDir);
  const knownRaw = readOptionalConfigText(knownMpFile, 'Claude known_marketplaces.json', stopDir);
  const known = knownRaw.exists ? parseJsonObjectConfig(knownRaw.text, 'Claude known_marketplaces.json') : {};

  const installedRaw = readOptionalConfigText(installedFile, 'Claude installed_plugins.json', stopDir);
  const installed = installedRaw.exists
    ? parseJsonObjectConfig(installedRaw.text, 'Claude installed_plugins.json')
    : { version: 2, plugins: {} };
  const installedPlugins = ensureOptionalPlainObjectField(installed, 'plugins', 'Claude installed_plugins.json');
  if (installedPlugins[key] !== undefined && !Array.isArray(installedPlugins[key])) {
    throw new ConfigFormatError(`Invalid Claude installed_plugins.json.plugins["${key}"]: expected a JSON array`);
  }

  const settingsRaw = readOptionalConfigText(settingsFile, 'Claude settings.json', stopDir);
  const settings = settingsRaw.exists ? parseJsonObjectConfig(settingsRaw.text, 'Claude settings.json') : {};
  const enabledPlugins = ensureOptionalPlainObjectField(settings, 'enabledPlugins', 'Claude settings.json');
  const extraMarketplaces = ensureOptionalPlainObjectField(settings, 'extraKnownMarketplaces', 'Claude settings.json');
  if (
    !opts.noStatusBar &&
    settings.statusLine !== undefined &&
    settings.statusLine !== null &&
    !isPlainObject(settings.statusLine)
  ) {
    throw new ConfigFormatError('Invalid Claude settings.json.statusLine: expected a JSON object');
  }
  const hooksObj = !opts.noStatusBar
    ? ensureOptionalPlainObjectField(settings, 'hooks', 'Claude settings.json')
    : null;

  // Step 2: Stage and swap plugin bundles + clean stale cache entries
  fs.mkdirSync(pluginsRoot, { recursive: true });
  copyHarnessBundle(ROOT, mpDir, 'claude', stopDir);
  copyHarnessBundle(ROOT, cacheDir, 'claude', stopDir);

  for (const sub of fs.readdirSync(cacheParent)) {
    const subPath = path.join(cacheParent, sub);
    const subSt = assertNoSymlinksInTree(subPath, `Claude cache entry ${sub}`);
    if (sub !== version && subSt && subSt.isDirectory()) {
      fs.rmSync(subPath, { recursive: true, force: true });
    }
  }

  // Step 3: Write validated configs atomically (including fresh settings.json when absent)
  const nowIso = new Date().toISOString();
  const mpSource = assertValidClaudeMarketplaceSource(
    { source: 'github', repo: REPO_SLUG },
    'Claude marketplace source'
  );
  const ghostMpDir = path.join(pluginsRoot, 'marketplaces', LEGACY_GHOST_ID);
  const ghostCacheDir = path.join(pluginsRoot, 'cache', LEGACY_GHOST_ID);
  const hasGhostClaudePlugin = lstatExists(ghostCacheDir);

  known[PLUGIN_ID] = {
    source: mpSource,
    installLocation: mpDir,
    lastUpdated: nowIso,
  };
  const ghostKnown = known[LEGACY_GHOST_ID];
  if (
    ghostKnown !== undefined &&
    (!isPlainObject(ghostKnown) ||
      !isPlainObject(ghostKnown.source) ||
      !VALID_CLAUDE_MARKETPLACE_SOURCES.has(ghostKnown.source.source) ||
      typeof ghostKnown.installLocation !== 'string' ||
      !ghostKnown.installLocation ||
      !lstatExists(ghostKnown.installLocation))
  ) {
    delete known[LEGACY_GHOST_ID];
  }
  writeAtomicNoFollow(knownMpFile, `${JSON.stringify(known, null, 2)}\n`, 'Claude known_marketplaces.json', 0o600, stopDir);

  const prev = Array.isArray(installedPlugins[key]) && isPlainObject(installedPlugins[key][0])
    ? installedPlugins[key][0]
    : null;
  installedPlugins[key] = [
    {
      scope: (prev && typeof prev.scope === 'string' && prev.scope) || 'user',
      installPath: cacheDir,
      version,
      installedAt: (prev && typeof prev.installedAt === 'string' && prev.installedAt) || nowIso,
      lastUpdated: nowIso,
      ...(commitSha ? { gitCommitSha: commitSha } : {}),
    },
  ];
  writeAtomicNoFollow(installedFile, `${JSON.stringify(installed, null, 2)}\n`, 'Claude installed_plugins.json', 0o600, stopDir);

  enabledPlugins[key] = true;
  if (!hasGhostClaudePlugin && Object.prototype.hasOwnProperty.call(enabledPlugins, `${LEGACY_GHOST_ID}@${LEGACY_GHOST_ID}`)) {
    delete enabledPlugins[`${LEGACY_GHOST_ID}@${LEGACY_GHOST_ID}`];
  }
  extraMarketplaces[PLUGIN_ID] = { source: mpSource };
  const ghostExtra = extraMarketplaces[LEGACY_GHOST_ID];
  if (
    ghostExtra !== undefined &&
    (!isPlainObject(ghostExtra) ||
      !isPlainObject(ghostExtra.source) ||
      !VALID_CLAUDE_MARKETPLACE_SOURCES.has(ghostExtra.source.source) ||
      (!lstatExists(ghostMpDir) && !hasGhostClaudePlugin))
  ) {
    delete extraMarketplaces[LEGACY_GHOST_ID];
  }

  // Wire CrewFlashMob zero-token CLI statusLine & Stop/SessionEnd telemetry hooks
  // safely: migrates legacy NeckBeard statusline, never clobbers custom user bars.
  // Use resolved absolute Node binary path when safe so Claude Code's non-login subshells
  // never silently fail with `node: command not found`.
  let statusBarNote = '';
  if (!opts.noStatusBar) {
    const statusScript = path.join(cacheDir, 'hooks', 'crew-statusline.js');
    const telemetryHookScript = path.join(cacheDir, 'hooks', 'crew-telemetry-hook.js');
    const resolvedNodeBin =
      typeof process.execPath === 'string' &&
      process.execPath.trim() &&
      !/["\r\n\0]/.test(process.execPath) &&
      path.isAbsolute(process.execPath)
        ? `"${process.execPath}"`
        : 'node';
    const existingStatusCmd = isPlainObject(settings.statusLine) && typeof settings.statusLine.command === 'string'
      ? settings.statusLine.command
      : '';
    const canManageStatusLine =
      !settings.statusLine ||
      existingStatusCmd.includes('crew-statusline.js') ||
      existingStatusCmd.includes('neckbeard') ||
      existingStatusCmd.includes('statusline.sh');
    if (canManageStatusLine) {
      settings.statusLine = {
        type: 'command',
        command: `${resolvedNodeBin} "${statusScript}" --harness claude`,
      };
      statusBarNote = ' + statusLine, AbovePrompt Band HUD & zero-token hooks';
    }

    for (const [evtName, evtArg] of [['Stop', 'stop'], ['SessionEnd', 'session-end']]) {
      const existingArr = Array.isArray(hooksObj[evtName]) ? hooksObj[evtName] : [];
      const hookCmd = `${resolvedNodeBin} "${telemetryHookScript}" --harness claude --event ${evtArg}`;
      const cleaned = existingArr.filter((entry) => {
        if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) return true;
        return !entry.hooks.some((h) => isPlainObject(h) && typeof h.command === 'string' && h.command.includes('crew-telemetry-hook.js'));
      });
      cleaned.push({
        hooks: [{ type: 'command', command: hookCmd }],
      });
      hooksObj[evtName] = cleaned;
    }
  }
  writeAtomicNoFollow(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, 'Claude settings.json', 0o600, stopDir);
  syncClaudeStandbyDiscoveryBridge(claudeRoot, stopDir, {
    defaultClaudeRoot: path.join(home, '.claude'),
    env: opts.env,
  });

  const skillsDir = path.join(claudeRoot, 'skills');
  let note = `plugin-only${statusBarNote}`;
  if (opts.mirrorSkills) {
    syncStandaloneSkillsDir(skillsDir, 'Claude skills dir', 'claude', stopDir);
    note = `plugin + mirrored skills${statusBarNote}`;
  } else {
    const pruned = pruneDuplicateStandaloneSkills(skillsDir, 'Claude skills dir', stopDir);
    if (pruned > 0) note = `plugin-only${statusBarNote} (pruned ${pruned} duplicate skills)`;
  }

  return { note, claudeRoot };
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const roots = discoverClaudeConfigRoots(home, opts.env, binPath);
  if (roots.length === 0) {
    return { id: 'claude', harness: 'Claude Code', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    const profileSuffix = roots.length > 1 ? ` across ${roots.length} profiles (${roots.map((r) => path.basename(r)).join(', ')})` : '';
    return { id: 'claude', harness: 'Claude Code', detected: true, action: `would sync tailored plugin${profileSuffix} -> v${version}` };
  }

  let primaryNote = 'plugin-only';
  for (let i = 0; i < roots.length; i += 1) {
    const synced = syncSingleClaudeConfigRoot(roots[i], home, version, commitSha, opts);
    if (i === 0) primaryNote = synced.note;
  }

  const profileSuffix = roots.length > 1
    ? ` across ${roots.length} profiles (${roots.map((r) => path.basename(r)).join(', ')})`
    : '';
  return {
    id: 'claude',
    harness: 'Claude Code',
    detected: true,
    profiles: roots.map((r) => path.basename(r)),
    action: `synced ${primaryNote}${profileSuffix} -> v${version}`,
  };
}

function syncCodex(binPath, home, version, opts) {
  const codexRoot = resolveEnvDirOverride(opts.env, 'CODEX_HOME', path.join(home, '.codex'));
  const hasDir = lstatExists(codexRoot);
  if (!binPath && !hasDir) return { id: 'codex', harness: 'OpenAI Codex', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'codex', harness: 'OpenAI Codex', detected: true, action: `would sync tailored plugin (+ openai.yaml) -> v${version}` };
  }

  const stopDir = resolveStopDir(codexRoot, home);
  assertNoAncestorSymlinks(codexRoot, 'Codex home', stopDir);
  const rootSt = assertNotSymlinkIfExists(codexRoot, 'Codex home');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Codex home: must be a directory (${codexRoot})`);
  }

  // Step 1: Read and validate config.toml BEFORE mutating disk
  const configFile = path.join(codexRoot, 'config.toml');
  const cfgRaw = readOptionalConfigText(configFile, 'Codex config.toml', stopDir);
  if (cfgRaw.exists) {
    validateCodexTomlSanity(cfgRaw.text);
  }

  let toml = pruneGhostCodexFlashmobToml(cfgRaw.text, codexRoot);
  if (!toml.includes(`[marketplaces.${PLUGIN_ID}]`)) {
    const prefix = toml.trimEnd();
    toml = `${prefix ? `${prefix}\n\n` : ''}[marketplaces.${PLUGIN_ID}]\nsource_type = "git"\nsource = "${REPO_GIT_URL}"\n`;
  } else if (toml.includes(`source = "${REPO_URL}"`)) {
    toml = toml.replace(`source = "${REPO_URL}"`, `source = "${REPO_GIT_URL}"`);
  }
  if (!toml.includes(`[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]`)) {
    const prefix = toml.trimEnd();
    toml = `${prefix ? `${prefix}\n\n` : ''}[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]\nenabled = true\n`;
  }

  // Step 2: Copy bundle and clean stale versions
  const cacheParent = path.join(codexRoot, 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID);
  const cacheDir = path.join(cacheParent, version);
  copyHarnessBundle(ROOT, cacheDir, 'codex', stopDir);
  for (const sub of fs.readdirSync(cacheParent)) {
    const subPath = path.join(cacheParent, sub);
    const subSt = assertNoSymlinksInTree(subPath, `Codex cache entry ${sub}`);
    if (sub !== version && subSt && subSt.isDirectory()) {
      fs.rmSync(subPath, { recursive: true, force: true });
    }
  }

  // Safely wire zero-token Codex notify telemetry hook when no custom top-level notify exists
  if (!opts.noStatusBar) {
    const codexHookScript = path.join(cacheDir, 'hooks', 'crew-telemetry-hook.js').replace(/\\/g, '/');
    const notifyLine = `notify = ["node", ${formatTomlBasicString(codexHookScript)}, "--harness", "codex", "--event", "notify"]`;
    const existingNotifyMatch = /^notify\s*=\s*([^\n]+)$/m.exec(toml);
    if (!existingNotifyMatch) {
      toml = `${notifyLine}\n${toml ? `\n${toml}` : ''}`;
    } else if (existingNotifyMatch[1].includes('crew-telemetry-hook.js') || existingNotifyMatch[1].includes('neckbeard')) {
      toml = toml.replace(/^notify\s*=\s*[^\n]+$/m, notifyLine);
    }
  }
  validateCodexTomlSanity(toml);

  // Step 3: Write config.toml atomically (creating minimal valid config on fresh $HOME)
  if (!cfgRaw.exists || toml !== cfgRaw.text) {
    writeAtomicNoFollow(configFile, toml, 'Codex config.toml', 0o600, stopDir);
  }

  const skillsDir = path.join(codexRoot, 'skills');
  let note = 'plugin-only (+ openai.yaml)';
  if (opts.mirrorSkills) {
    syncStandaloneSkillsDir(skillsDir, 'Codex skills dir', 'codex', stopDir);
    note = 'plugin + mirrored skills (+ openai.yaml)';
  } else {
    const pruned = pruneDuplicateStandaloneSkills(skillsDir, 'Codex skills dir', stopDir);
    if (pruned > 0) note = `plugin-only (+ openai.yaml, pruned ${pruned} duplicate skills)`;
  }

  let modelHealth = null;
  try {
    modelHealth = inspectHostModelHealth({
      host: 'codex',
      env: opts.env || process.env,
      home,
      cwd: opts.cwd || null,
    });
  } catch {
    modelHealth = null;
  }
  const staleModelWarnings =
    modelHealth && Array.isArray(modelHealth.warnings) && modelHealth.warnings.length > 0
      ? modelHealth.warnings.map((w) => w.message)
      : [];
  const staleModels =
    modelHealth && Array.isArray(modelHealth.staleModels) ? modelHealth.staleModels : [];
  if (staleModels.length > 0) {
    note += ` (WARNING: ${staleModels.length} stale model setting(s) detected: ${staleModels.map((s) => `${s.keyPath}=${s.model}`).join(', ')})`;
  }

  return {
    id: 'codex',
    harness: 'OpenAI Codex',
    detected: true,
    action: `synced ${note} -> v${version}`,
    ...(staleModels.length > 0 ? { staleModels, warnings: staleModelWarnings } : {}),
  };
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginsRoot = path.join(home, '.gemini', 'config', 'plugins');
  const agyPluginDir = path.join(agyPluginsRoot, PLUGIN_ID);
  const hasDir = lstatExists(agyPluginsRoot);
  if (!binPath && !hasDir) {
    return { id: 'antigravity', harness: 'Antigravity CLI', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'antigravity',
      harness: 'Antigravity CLI',
      detected: true,
      action: `would sync ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version} (mode=${opts.antigravityMode})`,
    };
  }

  assertNoAncestorSymlinks(agyPluginsRoot, 'Antigravity plugins root', home);
  const agyRootSt = assertNotSymlinkIfExists(agyPluginsRoot, 'Antigravity plugins root');
  if (agyRootSt && !agyRootSt.isDirectory()) {
    throw new Error(`Invalid Antigravity plugins root: must be a directory (${agyPluginsRoot})`);
  }
  assertNoAncestorSymlinks(agyPluginDir, 'Antigravity plugin dir', home);
  copyHarnessBundle(ROOT, agyPluginDir, 'antigravity', home);
  applyAntigravityPluginMode(agyPluginDir, opts.antigravityMode, home);
  syncAntigravityDiscoveryBridge(agyPluginDir, opts.antigravityMode, home);
  syncAntigravityGlobalRule(home, opts.antigravityMode, home);

  return {
    id: 'antigravity',
    harness: 'Antigravity CLI',
    detected: true,
    action: `synced ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version} (mode=${opts.antigravityMode})`,
  };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = lstatExists(grokRoot);
  if (!binPath && !hasDir) return { id: 'grok', harness: 'Grok CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'grok', harness: 'Grok CLI', detected: true, action: `would sync tailored plugin -> v${version}` };
  }

  const stopDir = resolveStopDir(grokRoot, home);
  assertNoAncestorSymlinks(grokRoot, 'Grok root', stopDir);
  const rootSt = assertNotSymlinkIfExists(grokRoot, 'Grok root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Grok root: must be a directory (${grokRoot})`);
  }

  const installedDir = path.join(grokRoot, 'installed-plugins');
  assertNoAncestorSymlinks(installedDir, 'Grok installed-plugins dir', stopDir);
  const installedSt = assertNotSymlinkIfExists(installedDir, 'Grok installed-plugins dir');
  if (installedSt && !installedSt.isDirectory()) {
    throw new Error(`Invalid Grok installed-plugins dir: must be a directory (${installedDir})`);
  }

  const targetFolder = `${PLUGIN_ID}-local`;
  const targetPath = path.join(installedDir, targetFolder);
  const regFile = path.join(installedDir, 'registry.json');
  const cfgFile = path.join(grokRoot, 'config.toml');

  // Step 1: Read and validate BOTH registry.json and config.toml BEFORE mutating disk
  const regRaw = readOptionalConfigText(regFile, 'Grok registry.json', stopDir);
  const reg = regRaw.exists ? parseJsonObjectConfig(regRaw.text, 'Grok registry.json') : { version: 1, repos: {} };
  const repos = ensureOptionalPlainObjectField(reg, 'repos', 'Grok registry.json');

  const cfgRaw = readOptionalConfigText(cfgFile, 'Grok config.toml', stopDir);
  const hasGhostGrokPlugin =
    lstatExists(path.join(installedDir, LEGACY_GHOST_ID)) ||
    lstatExists(path.join(installedDir, `${LEGACY_GHOST_ID}-local`));
  const updatedCfg = mergeGrokEnabledPluginsToml(cfgRaw.text, PLUGIN_ID, {
    removeNames: hasGhostGrokPlugin ? [] : [LEGACY_GHOST_ID],
  });

  // Step 2: Stage and swap plugin bundle
  fs.mkdirSync(installedDir, { recursive: true });
  copyHarnessBundle(ROOT, targetPath, 'grok', stopDir);

  // Step 3: Write registry.json and config.toml atomically (creating config.toml on fresh $HOME)
  const nowIso = new Date().toISOString();
  const prev = isPlainObject(repos[targetFolder]) ? repos[targetFolder] : null;
  const prevCommit = prev && isPlainObject(prev.kind) && typeof prev.kind.commit === 'string'
    ? prev.kind.commit
    : null;
  repos[targetFolder] = {
    kind: { type: 'Git', url: REPO_URL, commit: commitSha || prevCommit || 'HEAD' },
    installed_at: (prev && typeof prev.installed_at === 'string' && prev.installed_at) || nowIso,
    updated_at: nowIso,
    path: targetPath,
    plugins: { [PLUGIN_ID]: {} },
  };
  writeAtomicNoFollow(regFile, `${JSON.stringify(reg, null, 2)}\n`, 'Grok registry.json', 0o600, stopDir);

  if (!cfgRaw.exists || updatedCfg !== cfgRaw.text) {
    writeAtomicNoFollow(cfgFile, updatedCfg, 'Grok config.toml', 0o600, stopDir);
  }

  const skillsDir = path.join(grokRoot, 'skills');
  let note = targetFolder;
  if (opts.mirrorSkills) {
    syncStandaloneSkillsDir(skillsDir, 'Grok skills dir', 'grok', stopDir);
    note = `${targetFolder} + mirrored skills`;
  } else {
    const pruned = pruneDuplicateStandaloneSkills(skillsDir, 'Grok skills dir', stopDir);
    if (pruned > 0) note = `${targetFolder} (pruned ${pruned} duplicate skills)`;
  }

  return { id: 'grok', harness: 'Grok CLI', detected: true, action: `synced ${note} -> v${version}` };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const hasDir = lstatExists(geminiExtRoot);
  if (!binPath && !hasDir) return { id: 'gemini', harness: 'Gemini CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'gemini', harness: 'Gemini CLI', detected: true, action: `would sync ~/.gemini/extensions/${PLUGIN_ID} -> v${version}` };
  }
  const extDir = path.join(geminiExtRoot, PLUGIN_ID);
  assertNoAncestorSymlinks(geminiExtRoot, 'Gemini extensions root', home);
  const extRootSt = assertNotSymlinkIfExists(geminiExtRoot, 'Gemini extensions root');
  if (extRootSt && !extRootSt.isDirectory()) {
    throw new Error(`Invalid Gemini extensions root: must be a directory (${geminiExtRoot})`);
  }
  assertNoAncestorSymlinks(extDir, 'Gemini extension dir', home);
  copyHarnessBundle(ROOT, extDir, 'gemini', home);
  return { id: 'gemini', harness: 'Gemini CLI', detected: true, action: `synced ~/.gemini/extensions/${PLUGIN_ID} -> v${version}` };
}

function syncCursor(home, version, opts) {
  const cursorRoot = path.join(home, '.cursor');
  const hasDir = lstatExists(cursorRoot);
  if (!hasDir) return { id: 'cursor', harness: 'Cursor', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'cursor', harness: 'Cursor', detected: true, action: `would sync ~/.cursor/plugins/${PLUGIN_ID} -> v${version}` };
  }
  const dest = path.join(cursorRoot, 'plugins', PLUGIN_ID);
  assertNoAncestorSymlinks(cursorRoot, 'Cursor root', home);
  const cursorRootSt = assertNotSymlinkIfExists(cursorRoot, 'Cursor root');
  if (cursorRootSt && !cursorRootSt.isDirectory()) {
    throw new Error(`Invalid Cursor root: must be a directory (${cursorRoot})`);
  }
  assertNoAncestorSymlinks(dest, 'Cursor plugin dir', home);
  copyHarnessBundle(ROOT, dest, 'cursor', home);
  const skillsDir = path.join(cursorRoot, 'skills');
  let note = `~/.cursor/plugins/${PLUGIN_ID}`;
  if (opts.mirrorSkills) {
    syncStandaloneSkillsDir(skillsDir, 'Cursor skills dir', 'cursor', home);
    note += ' + mirrored skills';
  } else {
    const pruned = pruneDuplicateStandaloneSkills(skillsDir, 'Cursor skills dir', home);
    if (pruned > 0) note += ` (pruned ${pruned} duplicate skills)`;
  }
  return { id: 'cursor', harness: 'Cursor', detected: true, action: `synced ${note} -> v${version}` };
}

function syncCopilot(binPath, home, version, opts) {
  const copilotRoot = resolveEnvDirOverride(opts.env, 'COPILOT_HOME', path.join(home, '.copilot'));
  const hasDir = lstatExists(copilotRoot);
  if (!binPath && !hasDir) return { id: 'copilot', harness: 'GitHub Copilot CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'copilot', harness: 'GitHub Copilot CLI', detected: true, action: `would sync ~/.copilot/plugins/${PLUGIN_ID} -> v${version}` };
  }
  const stopDir = resolveStopDir(copilotRoot, home);
  assertNoAncestorSymlinks(copilotRoot, 'Copilot root', stopDir);
  const copilotRootSt = assertNotSymlinkIfExists(copilotRoot, 'Copilot root');
  if (copilotRootSt && !copilotRootSt.isDirectory()) {
    throw new Error(`Invalid Copilot root: must be a directory (${copilotRoot})`);
  }
  const dest = path.join(copilotRoot, 'plugins', PLUGIN_ID);
  assertNoAncestorSymlinks(dest, 'Copilot plugin dir', stopDir);
  copyHarnessBundle(ROOT, dest, 'copilot', stopDir);
  return { id: 'copilot', harness: 'GitHub Copilot CLI', detected: true, action: `synced ~/.copilot/plugins/${PLUGIN_ID} -> v${version}` };
}

function syncPi(binPath, home, version, opts) {
  const piRoot = path.join(home, '.pi', 'agent');
  const hasDir = lstatExists(piRoot);
  if (!binPath && !hasDir) return { id: 'pi', harness: 'Pi / Oh My Pi', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'pi', harness: 'Pi / Oh My Pi', detected: true, action: `would sync ~/.pi/agent/skills/crew* -> v${version}` };
  }
  assertNoAncestorSymlinks(piRoot, 'Pi agent root', home);
  const piRootSt = assertNotSymlinkIfExists(piRoot, 'Pi agent root');
  if (piRootSt && !piRootSt.isDirectory()) {
    throw new Error(`Invalid Pi agent root: must be a directory (${piRoot})`);
  }
  syncStandaloneSkillsDir(path.join(piRoot, 'skills'), 'Pi skills dir', 'pi', home);
  return { id: 'pi', harness: 'Pi / Oh My Pi', detected: true, action: `synced ~/.pi/agent/skills/crew* -> v${version}` };
}

function syncOpenCode(binPath, home, version, opts) {
  const openCodeRoot = path.join(home, '.config', 'opencode');
  const hasDir = lstatExists(openCodeRoot);
  if (!binPath && !hasDir) return { id: 'opencode', harness: 'OpenCode', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'opencode', harness: 'OpenCode', detected: true, action: `would sync ~/.config/opencode/skills/crew* -> v${version}` };
  }
  assertNoAncestorSymlinks(openCodeRoot, 'OpenCode root', home);
  const openCodeRootSt = assertNotSymlinkIfExists(openCodeRoot, 'OpenCode root');
  if (openCodeRootSt && !openCodeRootSt.isDirectory()) {
    throw new Error(`Invalid OpenCode root: must be a directory (${openCodeRoot})`);
  }
  syncStandaloneSkillsDir(path.join(openCodeRoot, 'skills'), 'OpenCode skills dir', 'opencode', home);
  return { id: 'opencode', harness: 'OpenCode', detected: true, action: `synced ~/.config/opencode/skills/crew* -> v${version}` };
}

function syncStandaloneCliRuntime(srcDir, home, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const resolvedHome = path.resolve(home);
  const cliDir = resolveStandaloneCliDir(resolvedHome, safeOpts.env || process.env, safeOpts.standaloneCliDir);
  const stopDir = resolveStopDir(cliDir, resolvedHome);
  const synced = syncDirectoryBundleAtomic(srcDir, cliDir, STANDALONE_CLI_BUNDLE_ITEMS, {
    label: 'standalone CLI runtime dir',
    stopDir,
    requiredFiles: ['bin/crew-flashmob.js'],
    keepBackup: Boolean(safeOpts.keepBackup),
  });
  return {
    ...synced,
    cliDir,
    binScript: path.join(cliDir, 'bin', 'crew-flashmob.js'),
  };
}

function installLocalBinShims(home, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (safeOpts.linkBin === false) return { installed: false, action: 'skipped (--no-bin-link)' };
  const binDir = path.join(home, '.local', 'bin');
  if (!lstatExists(binDir)) return { installed: false, action: 'skipped (~/.local/bin not present)' };

  const env = safeOpts.env || process.env;
  let targetScript;
  let persistedCliDir = null;
  const sourceRoot = safeOpts.sourceRoot ? path.resolve(safeOpts.sourceRoot) : ROOT;

  if (safeOpts.targetScript !== undefined && safeOpts.targetScript !== null) {
    targetScript = safeOpts.targetScript;
    if (typeof targetScript !== 'string' || !targetScript.trim() || targetScript.includes('\0')) {
      throw new Error('Unsafe CLI shim target: expected non-empty path without null bytes');
    }
    if (
      isAutoUpdateTempPath(targetScript) ||
      (safeOpts.rejectTempTarget === true && isEphemeralTempPath(targetScript, home, env))
    ) {
      throw new Error(`Refusing ephemeral temp CLI shim target: ${targetScript}`);
    }
  } else if (safeOpts.persistStandaloneCli === true || isEphemeralTempPath(sourceRoot, home, env)) {
    persistedCliDir = resolveStandaloneCliDir(home, env, safeOpts.standaloneCliDir);
    targetScript = path.join(persistedCliDir, 'bin', 'crew-flashmob.js');
  } else {
    targetScript = path.join(sourceRoot, 'bin', 'crew-flashmob.js');
  }

  if (safeOpts.dryRun) {
    return {
      installed: false,
      targetScript,
      ...(persistedCliDir ? { standaloneCliDir: persistedCliDir, persisted: true } : {}),
      action: persistedCliDir
        ? `would sync standalone CLI -> ${persistedCliDir} & write crew-flashmob & crew-mob shims in ${binDir}`
        : `would write crew-flashmob & crew-mob shims in ${binDir}`,
    };
  }

  assertNoAncestorSymlinks(binDir, '~/.local/bin', home);
  const binSt = assertNotSymlinkIfExists(binDir, '~/.local/bin');
  if (!binSt || !binSt.isDirectory()) {
    throw new Error(`Invalid ~/.local/bin: must be a directory (${binDir})`);
  }

  if (persistedCliDir) {
    syncStandaloneCliRuntime(sourceRoot, home, {
      env,
      standaloneCliDir: persistedCliDir,
    });
    const entrySt = assertNotSymlinkIfExists(targetScript, 'standalone CLI entrypoint');
    if (!entrySt || !entrySt.isFile()) {
      throw new Error(`Standalone CLI entrypoint missing after sync: ${targetScript}`);
    }
  }

  const isWin = process.platform === 'win32';
  const nodeExec = typeof process.execPath === 'string' && process.execPath.trim() && !process.execPath.includes('\0')
    ? process.execPath.trim()
    : '';
  const quotedTarget = shellSingleQuote(targetScript);
  const content = isWin
    ? formatWindowsCmdShim(targetScript)
    : nodeExec
      ? `#!/usr/bin/env sh\nif [ -x ${shellSingleQuote(nodeExec)} ]; then\n  exec ${shellSingleQuote(nodeExec)} ${quotedTarget} "$@"\nfi\nexec node ${quotedTarget} "$@"\n`
      : `#!/usr/bin/env sh\nexec node ${quotedTarget} "$@"\n`;
  for (const name of ['crew-flashmob', 'crew-mob']) {
    const shimPath = path.join(binDir, isWin ? `${name}.cmd` : name);
    writeAtomicNoFollow(shimPath, content, `${name} CLI shim`, 0o755, home);
  }
  return {
    installed: true,
    binDir,
    targetScript,
    ...(persistedCliDir ? { standaloneCliDir: persistedCliDir, persisted: true } : {}),
    action: persistedCliDir
      ? `installed crew-flashmob & crew-mob in ${binDir} (standalone CLI -> ${persistedCliDir})`
      : `installed crew-flashmob & crew-mob in ${binDir}`,
  };
}

function parseHarnessValues(rawValue, flagName = '--harness') {
  if (rawValue === undefined || rawValue === null) {
    throw new Error(`Missing value for ${flagName} (allowed: ${SUPPORTED_HARNESS_LIST.join(', ')})`);
  }
  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    throw new Error(`Empty value for ${flagName} (allowed: ${SUPPORTED_HARNESS_LIST.join(', ')})`);
  }
  const parts = trimmed.split(',');
  const parsed = [];
  for (const part of parts) {
    const id = part.trim().toLowerCase();
    if (!id) {
      throw new Error(`Empty harness entry in ${flagName} value "${rawValue}" (allowed: ${SUPPORTED_HARNESS_LIST.join(', ')})`);
    }
    if (!SUPPORTED_HARNESSES.has(id)) {
      throw new Error(`Unsupported harness: ${id} (allowed: ${SUPPORTED_HARNESS_LIST.join(', ')})`);
    }
    if (!parsed.includes(id)) parsed.push(id);
  }
  if (parsed.length === 0) {
    throw new Error(`Empty value for ${flagName} (allowed: ${SUPPORTED_HARNESS_LIST.join(', ')})`);
  }
  return parsed;
}

function normalizeSelectedHarnesses(harnesses) {
  if (harnesses === undefined || harnesses === null) return null;
  if (!Array.isArray(harnesses)) {
    return new Set(parseHarnessValues(harnesses, '--harness'));
  }
  if (harnesses.length === 0) return null;
  const normalized = new Set();
  for (const entry of harnesses) {
    for (const id of parseHarnessValues(entry, '--harness')) {
      normalized.add(id);
    }
  }
  return normalized.size > 0 ? normalized : null;
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    json: false,
    autoPull: true,
    linkBin: true,
    mirrorSkills: false,
    skipDashboard: false,
    noStatusBar: false,
    applyLimits: false,
    noResourceLimits: false,
    resourceProfile: undefined,
    withPersonas: false,
    optimizeHooks: false,
    optimizeHarnesses: false,
    resetHarnessOptimizations: false,
    claudeAutoMode: false,
    personaMode: undefined,
    personaCommands: undefined,
    noDispatcher: false,
    interactive: false,
    personas: [],
    reposDir: null,
    help: false,
    antigravityMode: undefined,
    harnesses: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-pull') opts.autoPull = false;
    else if (arg === '--no-bin-link') opts.linkBin = false;
    else if (arg === '--mirror-skills') opts.mirrorSkills = true;
    else if (arg === '--skip-dashboard') opts.skipDashboard = true;
    else if (arg === '--no-status-bar') opts.noStatusBar = true;
    else if (arg === '--apply-limits') opts.applyLimits = true;
    else if (arg === '--no-resource-limits') opts.noResourceLimits = true;
    else if (arg === '--resource-profile' || arg.startsWith('--resource-profile=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--resource-profile='.length) : argv[++i];
      if (typeof value !== 'string' || !['conservative', 'balanced', 'aggressive'].includes(value.trim().toLowerCase())) {
        throw new Error(`Invalid --resource-profile value '${value || ''}': expected conservative, balanced, or aggressive`);
      }
      opts.resourceProfile = value.trim().toLowerCase();
    }
    else if (arg === '--with-personas' || arg === '--all-personas') opts.withPersonas = true;
    else if (arg === '--optimize-hooks') opts.optimizeHooks = true;
    else if (arg === '--optimize-harnesses') opts.optimizeHarnesses = true;
    else if (arg === '--reset-harness-optimizations') opts.resetHarnessOptimizations = true;
    else if (arg === '--claude-auto-mode') opts.claudeAutoMode = true;
    else if (arg === '--standalone-personas') {
      opts.personaMode = 'standalone';
      opts.optimizeHooks = true;
    } else if (arg === '--no-hook-dispatcher') opts.noDispatcher = true;
    else if (arg === '--persona-mode' || arg.startsWith('--persona-mode=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--persona-mode='.length) : argv[++i];
      opts.personaMode = normalizePersonaMode(value, '--persona-mode', { requireValue: true });
      opts.optimizeHooks = true;
    } else if (arg === '--persona-commands' || arg.startsWith('--persona-commands=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--persona-commands='.length) : argv[++i];
      opts.personaCommands = normalizePersonaCommands(value, '--persona-commands', { requireValue: true });
      opts.optimizeHooks = true;
    }
    else if (arg === '--founding-5' || arg === '--founding5') {
      const { FOUNDING_FIVE_IDS } = require('./install-personas');
      for (const id of FOUNDING_FIVE_IDS) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
      opts.withPersonas = true;
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--preset='.length) : argv[++i];
      const { parsePresetValue } = require('./install-personas');
      for (const id of parsePresetValue(value, '--preset')) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
      opts.withPersonas = true;
    } else if (arg === '-i' || arg === '--interactive') {
      opts.interactive = true;
      opts.withPersonas = true;
    } else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--antigravity-skills') opts.antigravityMode = 'skills';
    else if (arg === '--antigravity-agents') opts.antigravityMode = 'agents';
    else if (arg.startsWith('--antigravity-mode=')) {
      opts.antigravityMode = normalizeAntigravityMode(
        arg.slice('--antigravity-mode='.length),
        '--antigravity-mode',
        { requireValue: true }
      );
    } else if (arg === '--harness' || arg === '--harnesses' || arg.startsWith('--harness=') || arg.startsWith('--harnesses=')) {
      const hasEq = arg.includes('=');
      const flagName = hasEq ? arg.slice(0, arg.indexOf('=')) : arg;
      const value = hasEq ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      for (const h of parseHarnessValues(value, flagName)) {
        if (!opts.harnesses.includes(h)) opts.harnesses.push(h);
      }
    } else if (arg === '--persona' || arg === '--personas' || arg.startsWith('--persona=') || arg.startsWith('--personas=')) {
      const hasEq = arg.includes('=');
      const flagName = hasEq ? arg.slice(0, arg.indexOf('=')) : arg;
      const value = hasEq ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      const { parsePersonaValues } = require('./install-personas');
      for (const id of parsePersonaValues(value, flagName)) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
      opts.withPersonas = true;
    } else if (arg === '--repos-dir' || arg.startsWith('--repos-dir=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--repos-dir='.length) : argv[++i];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error('Missing value for --repos-dir');
      }
      opts.reposDir = path.resolve(value.trim());
    } else {
      throw new Error(`Unknown installer option: ${arg.slice(0, 80)}`);
    }
  }
  if (opts.optimizeHarnesses && opts.resetHarnessOptimizations) {
    throw new Error('Cannot combine --optimize-harnesses and --reset-harness-optimizations');
  }
  return opts;
}

function formatUsage() {
  return [
    'Usage: node scripts/install-all.js [options]',
    '',
    'Options:',
    '  --dry-run                           Preview actions without writing files',
    '  --with-personas                     Also clone/update and sync all 16 public Crew personas (alias: --all-personas)',
    '  --founding-5                        Sync CrewFlashMob + the Founding 5 personas (NeckBeard, RainMaker, EdgeLord, PropellerHead, Hipster)',
    '  --preset <name>                     Sync CrewFlashMob + a persona preset (all, founding-5, executive, build, ops, growth)',
    '  --persona <slug[,slug...]>          Sync specific public Crew persona(s) alongside CrewFlashMob (implies --with-personas)',
    '  --optimize-hooks                    Optimize installed Crew personas to managed commands-only + single JIT dispatcher',
    '  --optimize-harnesses                Apply idempotent 9-harness optimizations (profiles, policies, sandboxes, Pi guard)',
    '  --reset-harness-optimizations       Cleanly remove Crew-managed 9-harness optimizations (mutually exclusive)',
    '  --claude-auto-mode                  With --optimize-harnesses, set permissions.defaultMode = "auto" in Claude settings.json',
    '  --persona-mode=<managed|standalone> Managed (default: 0 per-persona hooks + JIT dispatcher) or standalone (reversible)',
    '  --persona-commands=<primary|all|none> Claude /command skills to mirror in managed mode (default: primary 16)',
    '  --standalone-personas               Shorthand for --persona-mode=standalone',
    '  --no-hook-dispatcher                Skip wiring the shared JIT hook dispatcher in managed mode',
    '  -i, --interactive                   Interactively pick All 16, Founding 5, or a custom persona selection (TTY)',
    '  --repos-dir <path>                  Directory for cloned public persona repos (used with --with-personas)',
    '  --harness <id[,id...]>              Limit install to selected harness(es) (repeatable/CSV; alias: --harnesses)',
    `                                      Allowed: ${SUPPORTED_HARNESS_LIST.join(', ')}`,
    '  --antigravity-mode=<skills|agents>  Antigravity mode: skills (1x default) or agents (reversible)',
    '  --antigravity-skills                Shorthand for --antigravity-mode=skills',
    '  --antigravity-agents                Shorthand for --antigravity-mode=agents',
    '  --mirror-skills                     Also copy skills into ~/.<harness>/skills/ (off by default to prevent duplicates)',
    '  --apply-limits                      Also apply hardware-tuned limits to ~/.claude/settings.json & ~/.codex/config.toml',
    '  --resource-profile <name>           Hardware resource profile (conservative, balanced, aggressive)',
    '  --no-resource-limits                Skip writing default $CREW_CONFIG_DIR/resource-limits.json',
    '  --no-bin-link                       Do not write ~/.local/bin/crew-flashmob & crew-mob shims',
    '  --no-pull                           Skip git pull --ff-only before syncing',
    '  --json                              Emit JSON report',
    '  -h, --help                          Show usage',
  ].join('\n');
}

function isRecoverableConfigError(err) {
  return Boolean(
    err &&
      (err instanceof ConfigFormatError ||
        err.name === 'ConfigFormatError' ||
        err instanceof SyntaxError)
  );
}

function runHarnessSyncIsolated(id, fn) {
  try {
    return fn();
  } catch (err) {
    if (isRecoverableConfigError(err)) {
      return {
        id,
        harness: HARNESS_LABELS[id] || id,
        detected: true,
        error: err.message,
        action: `error: ${err.message}`,
      };
    }
    throw err;
  }
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const autoPull = options.autoPull !== false && !dryRun;
  const linkBin = options.linkBin !== false;
  const mirrorSkills = Boolean(options.mirrorSkills);
  const skipDashboard = Boolean(options.skipDashboard);
  const noStatusBar = Boolean(options.noStatusBar);
  const applyLimits = Boolean(options.applyLimits);
  const noResourceLimits = Boolean(options.noResourceLimits);
  const resourceProfile = options.resourceProfile;
  const optimizeHooks = Boolean(options.optimizeHooks);
  const shouldOptimizeHarnesses = Boolean(options.optimizeHarnesses);
  const shouldResetHarnessOptimizations = Boolean(options.resetHarnessOptimizations);
  const claudeAutoMode = Boolean(options.claudeAutoMode);
  if (shouldOptimizeHarnesses && shouldResetHarnessOptimizations) {
    throw new Error('Cannot combine --optimize-harnesses and --reset-harness-optimizations');
  }
  const personaMode = options.personaMode !== undefined ? resolvePersonaMode(options, env) : undefined;
  const personaCommands = options.personaCommands !== undefined ? resolvePersonaCommands(options, env) : undefined;
  const noDispatcher = Boolean(options.noDispatcher);
  const home = getHomeDir(env);
  const isolatedHomeWarning = detectIsolatedHomeWarning(env);
  const antigravityMode = resolveAntigravityMode(options, env);
  const selected = normalizeSelectedHarnesses(options.harnesses);

  const gitBin = findBinaryOnPath('git', env);
  const autoPullNote = autoPull && gitBin
    ? maybeAutoPullRepo({ gitBin, rootDir: ROOT, env })
    : null;

  const version = readCurrentVersion();
  const commitSha = getLatestCommitSha(env);
  const include = (id) => !selected || selected.has(id);
  const bins = {
    claude: include('claude') ? findBinaryOnPath('claude', env) : null,
    codex: include('codex') ? findBinaryOnPath('codex', env) : null,
    agy: include('antigravity') ? findBinaryOnPath('agy', env) : null,
    grok: include('grok') ? findBinaryOnPath('grok', env) : null,
    gemini: include('gemini') ? findBinaryOnPath('gemini', env) : null,
    copilot: include('copilot') ? findBinaryOnPath('copilot', env) : null,
    pi: include('pi') ? (findBinaryOnPath('pi', env) || findBinaryOnPath('omp', env)) : null,
    opencode: include('opencode') ? (findBinaryOnPath('opencode', env) || findBinaryOnPath('kilo', env)) : null,
  };

  const opts = { env, dryRun, antigravityMode, linkBin, mirrorSkills, noStatusBar };
  const results = [];
  if (include('claude')) {
    results.push(runHarnessSyncIsolated('claude', () => syncClaudeCode(bins.claude, home, version, commitSha, opts)));
  }
  if (include('codex')) {
    results.push(runHarnessSyncIsolated('codex', () => syncCodex(bins.codex, home, version, opts)));
  }
  if (include('antigravity')) {
    results.push(runHarnessSyncIsolated('antigravity', () => syncAntigravity(bins.agy, home, version, opts)));
  }
  if (include('grok')) {
    results.push(runHarnessSyncIsolated('grok', () => syncGrok(bins.grok, home, version, commitSha, opts)));
  }
  if (include('gemini')) {
    results.push(runHarnessSyncIsolated('gemini', () => syncGeminiCli(bins.gemini, home, version, opts)));
  }
  if (include('cursor')) {
    results.push(runHarnessSyncIsolated('cursor', () => syncCursor(home, version, opts)));
  }
  if (include('copilot')) {
    results.push(runHarnessSyncIsolated('copilot', () => syncCopilot(bins.copilot, home, version, opts)));
  }
  if (include('pi')) {
    results.push(runHarnessSyncIsolated('pi', () => syncPi(bins.pi, home, version, opts)));
  }
  if (include('opencode')) {
    results.push(runHarnessSyncIsolated('opencode', () => syncOpenCode(bins.opencode, home, version, opts)));
  }

  const cliBin = installLocalBinShims(home, opts);
  const registry = registerCrewPresence({ env, dryRun });
  let graphOwnership = { claimed: false, dryRun, action: 'skipped' };
  try {
    graphOwnership = claimGraphOwnership({ env, version, dryRun });
  } catch (err) {
    graphOwnership = {
      claimed: false,
      dryRun,
      action: `skipped (${err && err.message ? err.message : 'unavailable'})`,
    };
  }

  // Build standalone Crew HQ HTML dashboard + zero-token status-cache.json
  let dashboard = { path: null, action: dryRun ? 'would build Crew HQ dashboard.html' : 'skipped' };
  if (!dryRun && !skipDashboard) {
    try {
      const { resolveTelemetryDir, ensureSafeTelemetryDir, collectCrewHqSnapshot } = require('../lib/hq-telemetry');
      const { renderCrewHqDashboardHtml } = require('../lib/hq-dashboard');
      const telemetryDir = resolveTelemetryDir(env);
      ensureSafeTelemetryDir(telemetryDir);
      const snapshot = collectCrewHqSnapshot({ env, home, telemetryDir, cwd: ROOT });
      const htmlPath = path.join(telemetryDir, 'dashboard.html');
      assertNoAncestorSymlinks(htmlPath, 'Crew HQ dashboard HTML', telemetryDir);
      assertNotSymlinkIfExists(htmlPath, 'Crew HQ dashboard HTML');
      writeAtomicNoFollow(htmlPath, renderCrewHqDashboardHtml(snapshot, { theme: 'dark' }), 'Crew HQ dashboard HTML', 0o600, telemetryDir);
      dashboard = { path: htmlPath, action: `built ${htmlPath}` };
    } catch (err) {
      dashboard = { path: null, action: `skipped (${err && err.message ? err.message : 'unavailable'})` };
    }
  }

  // Seed portable hardware-tuned $CREW_CONFIG_DIR/resource-limits.json (and optionally apply to harnesses)
  let resourceLimits = { path: null, action: 'skipped' };
  if (!noResourceLimits) {
    try {
      const { cfgPath } = resolveResourceLimitsConfigPath(env);
      const existsAlready = lstatExists(cfgPath);
      if (applyLimits) {
        const applied = applyResourceLimitsToHarnesses({
          env,
          dryRun,
          profile: resourceProfile,
          harnesses: selected ? [...selected] : ['claude', 'codex'],
        });
        resourceLimits = {
          path: cfgPath,
          profile: applied.profile,
          maxConcurrentAgents: applied.agents.maxConcurrentAgents,
          cargoBuildJobs: applied.toolchains.rust.cargoBuildJobs,
          appliedHarnesses: applied.actions.filter((a) => a.target !== 'crew-config' && (a.status === 'updated' || a.status === 'would_update')).map((a) => a.target),
          action: dryRun
            ? `would apply ${applied.profile} limits (agents=${applied.agents.maxConcurrentAgents}, cargo=${applied.toolchains.rust.cargoBuildJobs})`
            : `applied ${applied.profile} limits (agents=${applied.agents.maxConcurrentAgents}, cargo=${applied.toolchains.rust.cargoBuildJobs})`,
        };
      } else {
        const resolved = resolveEffectiveResourceLimits({ env, profile: resourceProfile });
        if (!existsAlready) {
          if (!dryRun) {
            saveResourceLimitsConfig({ enabled: true, profile: resolved.profile }, env);
          }
          resourceLimits = {
            path: cfgPath,
            profile: resolved.profile,
            maxConcurrentAgents: resolved.agents.maxConcurrentAgents,
            cargoBuildJobs: resolved.toolchains.rust.cargoBuildJobs,
            action: dryRun
              ? `would seed ${resolved.profile} limits (agents=${resolved.agents.maxConcurrentAgents}, cargo=${resolved.toolchains.rust.cargoBuildJobs})`
              : `seeded ${resolved.profile} limits (agents=${resolved.agents.maxConcurrentAgents}, cargo=${resolved.toolchains.rust.cargoBuildJobs})`,
          };
        } else {
          resourceLimits = {
            path: cfgPath,
            profile: resolved.profile,
            maxConcurrentAgents: resolved.agents.maxConcurrentAgents,
            cargoBuildJobs: resolved.toolchains.rust.cargoBuildJobs,
            action: `preserved existing (${resolved.profile}, agents=${resolved.agents.maxConcurrentAgents}, cargo=${resolved.toolchains.rust.cargoBuildJobs})`,
          };
        }
      }
    } catch (err) {
      resourceLimits = {
        path: null,
        action: `skipped (${err && err.message ? err.message : 'unavailable'})`,
      };
    }
  }

  let managedHooks = null;
  const claudeRootsForManaged = include('claude') ? discoverClaudeConfigRoots(home, env, bins.claude) : [];
  const autoRecovery = (optimizeHooks || personaMode !== undefined)
    ? { needed: false, reasons: [] }
    : detectNeedsManagedRecovery({
        env,
        home,
        claudeRoots: claudeRootsForManaged,
        selectedHarnesses: selected,
        dryRun,
      });
  if (optimizeHooks || personaMode !== undefined || autoRecovery.needed) {
    managedHooks = applyManagedPersonasMode({
      env,
      home,
      personaMode: personaMode || resolvePersonaMode({}, env),
      personaCommands: personaCommands || resolvePersonaCommands({}, env),
      noDispatcher,
      dryRun,
      selectedHarnesses: selected,
      claudeRoots: claudeRootsForManaged,
    });
    if (autoRecovery.needed) {
      managedHooks.autoRecovered = true;
      managedHooks.recoveryReasons = autoRecovery.reasons;
    }
  }

  let harnessOptimizations = null;
  if (shouldOptimizeHarnesses) {
    harnessOptimizations = optimizeHarnesses({
      env,
      home,
      dryRun,
      harnesses: selected ? [...selected] : undefined,
      claudeAutoMode,
    });
  } else if (shouldResetHarnessOptimizations) {
    harnessOptimizations = resetHarnessOptimizations({
      env,
      home,
      dryRun,
      harnesses: selected ? [...selected] : undefined,
    });
  }

  return {
    pluginId: PLUGIN_ID,
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    ...(autoPullNote ? { autoPullNote } : {}),
    ...(isolatedHomeWarning ? { isolatedHomeWarning } : {}),
    selectedHarnesses: selected ? [...selected] : null,
    antigravityMode,
    mirrorSkills,
    skills: SKILL_SLUGS,
    cliBin,
    registry,
    graphOwnership,
    dashboard,
    resourceLimits,
    ...(managedHooks ? { managedHooks } : {}),
    ...(harnessOptimizations ? { harnessOptimizations } : {}),
    results,
  };
}

function formatSyncReport(report) {
  const lines = [
    `CrewFlashMob Standalone Installer (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(82),
  ];
  for (const r of report.results) {
    const icon = r.error ? '✗' : (r.detected ? '✓' : '○');
    const label = r.harness || HARNESS_LABELS[r.id] || r.id || 'Unknown';
    lines.push(`  ${icon} ${label.padEnd(18)} : ${r.action}`);
  }
  lines.push('─'.repeat(82));
  if (report.autoPullNote) {
    lines.push(`  Repo update        : ${report.autoPullNote}`);
  }
  lines.push(`  Skills installed   : ${report.skills.map((s) => `/${s}`).join(', ')}`);
  lines.push(`  Antigravity mode   : ${report.antigravityMode}`);
  lines.push(`  CLI shims          : ${report.cliBin.action}`);
  if (report.registry) {
    lines.push(`  Crew registry      : ${report.registry.action}`);
  }
  if (report.graphOwnership && report.graphOwnership.action) {
    lines.push(`  Graph ownership    : ${report.graphOwnership.action}`);
  }
  if (report.dashboard && report.dashboard.action) {
    lines.push(`  Crew HQ dashboard  : ${report.dashboard.action}`);
  }
  if (report.resourceLimits && report.resourceLimits.action) {
    lines.push(`  Resource limits    : ${report.resourceLimits.action}`);
  }
  if (report.managedHooks) {
    lines.push(`  Persona hooks      : ${formatManagedPersonasSummary(report.managedHooks)}`);
  }
  if (report.harnessOptimizations) {
    lines.push(`  Harness optimize   : ${formatHarnessOptimizationReport(report.harnessOptimizations, { compact: true })}`);
  }
  return lines.join('\n');
}

module.exports = {
  PLUGIN_ID,
  LEGACY_GHOST_ID,
  VALID_CLAUDE_MARKETPLACE_SOURCES,
  SKILL_SLUGS,
  HARNESS_LABELS,
  SUPPORTED_HARNESSES,
  MAX_CONFIG_BYTES,
  ConfigFormatError,
  assertValidClaudeMarketplaceSource,
  validateCodexTomlSanity,
  pruneGhostCodexFlashmobToml,
  parseCliArgs,
  parseHarnessValues,
  normalizeSelectedHarnesses,
  formatUsage,
  syncAllHarnesses,
  formatSyncReport,
  mergeGrokEnabledPluginsToml,
  AGY_BRIDGE_START,
  AGY_BRIDGE_END,
  buildAntigravityDiscoveryBridgeBody,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityDiscoveryBridge,
  syncAntigravityGlobalRule,
  bundleItemsForHarness,
  discoverClaudeConfigRoots,
  assertNoAncestorSymlinks,
  copyHarnessBundle,
  syncStandaloneSkillsDir,
  pruneDuplicateStandaloneSkills,
  findBinaryOnPath,
  maybeAutoPullRepo,
  scrubChildEnv,
  shellSingleQuote,
  formatWindowsCmdShim,
  isEphemeralTempPath,
  resolveStandaloneCliDir,
  syncStandaloneCliRuntime,
  installLocalBinShims,
  resolveCrewConfigDir,
  detectIsolatedHomeWarning,
  loadAndValidatePersonaManifest,
  registerCrewPresence,
};

if (require.main === module) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    if (cliOpts.help) {
      process.stdout.write(`${formatUsage()}\n`);
      process.exit(0);
    }
    const isolatedHomeWarning = detectIsolatedHomeWarning(process.env);
    if (isolatedHomeWarning && !cliOpts.json) {
      process.stderr.write(`${isolatedHomeWarning}\n`);
    }
    if (cliOpts.withPersonas) {
      const { installPersonas, formatInstallReport, promptPersonaSelection } = require('./install-personas');
      const runWithPersonas = async () => {
        const personas = cliOpts.interactive ? await promptPersonaSelection() : cliOpts.personas;
        const report = installPersonas({
          dryRun: cliOpts.dryRun,
          autoPull: cliOpts.autoPull,
          linkBin: cliOpts.linkBin,
          mirrorSkills: cliOpts.mirrorSkills,
          antigravityMode: cliOpts.antigravityMode,
          personaMode: cliOpts.personaMode,
          personaCommands: cliOpts.personaCommands,
          noDispatcher: cliOpts.noDispatcher,
          harnesses: cliOpts.harnesses,
          personas,
          reposDir: cliOpts.reposDir,
          includeFlashmob: true,
        });
        if (isolatedHomeWarning && cliOpts.json && !report.isolatedHomeWarning) {
          report.isolatedHomeWarning = isolatedHomeWarning;
        }
        if (cliOpts.optimizeHarnesses) {
          report.harnessOptimizations = optimizeHarnesses({
            dryRun: cliOpts.dryRun,
            harnesses: cliOpts.harnesses,
            claudeAutoMode: cliOpts.claudeAutoMode,
          });
        } else if (cliOpts.resetHarnessOptimizations) {
          report.harnessOptimizations = resetHarnessOptimizations({
            dryRun: cliOpts.dryRun,
            harnesses: cliOpts.harnesses,
          });
        }
        const humanReport = report.harnessOptimizations
          ? `${formatInstallReport(report)}\n  Harness optimize   : ${formatHarnessOptimizationReport(report.harnessOptimizations, { compact: true })}`
          : formatInstallReport(report);
        process.stdout.write(cliOpts.json ? `${JSON.stringify(report, null, 2)}\n` : `${humanReport}\n`);
        process.exit(report.ok && (!report.harnessOptimizations || report.harnessOptimizations.ok) ? 0 : 1);
      };
      runWithPersonas().catch((err) => {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exit(1);
      });
      return;
    }
    const report = syncAllHarnesses(cliOpts);
    process.stdout.write(cliOpts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatSyncReport(report)}\n`);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}
