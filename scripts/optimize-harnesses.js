#!/usr/bin/env node
'use strict';

/**
 * Unified 9-Harness Optimizer Engine for CrewFlashMob (`scripts/optimize-harnesses.js`)
 *
 * Applies idempotent, reversible, symlink-safe, zero-dependency harness optimizations
 * across all 9 supported AI coding CLI harnesses:
 *   1. Codex CLI          (`~/.codex/config.toml`)
 *   2. Gemini CLI         (`~/.gemini/settings.json` + `~/.gemini/policies/`)
 *   3. OpenCode / Kilo    (`~/.config/opencode/opencode.json` + ephemeral slice configs)
 *   4. GitHub Copilot CLI (`~/.copilot/settings.json`, `permissions-config.json`, `hooks/crew-flashmob.json`)
 *   5. Pi / Oh My Pi      (`~/.pi/agent/extensions/crew-flashmob-guard.js`)
 *   6. Cursor             (`~/.cursor/cli-config.json` non-clobbering allow-list)
 *   7. Grok CLI           (`~/.grok/config.toml` + Option A `/<persona>` command stubs)
 *   8. Claude Code        (`~/.claude/settings.json` sandbox + explicit opt-in `claudeAutoMode`)
 *   9. Antigravity CLI    (`~/.gemini/config/plugins/` read-only 1x skills verification)
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  getHomeDir,
  scrubWorkstationHomePath,
} = require('../lib/fs-safe');
const { KNOWN_PERSONAS } = require('../hooks/crew-hook-dispatcher');
const { parseSliceOwns } = require('../hooks/pi-crew-guard');
const { inspectHostModelHealth } = require('../lib/host-capabilities');

const ROOT = path.resolve(__dirname, '..');
const MANAGED_BY = 'crew-flashmob';
const MAX_CONFIG_BYTES = 1024 * 1024; // Mirrors scripts/install-all.js & docs/LIMITS-AND-CAPS.md
const MAX_OPTIMIZE_OUTPUT_BYTES = 8192; // Axis A CLI --json stdout ceiling (<= 8 KiB)

const TOML_OPT_START = '# crew-flashmob-opt:start';
const TOML_OPT_END = '# crew-flashmob-opt:end';
const TOML_OPT_INLINE_TAG = '# crew-flashmob-opt-inline';
const MANAGED_SKILLS_MANIFEST_FILE = '.crew-flashmob-managed.json';
const OPT_STATE_SIDEFILE = '.crew-flashmob-opt-state.json';

const HARNESS_LABELS = Object.freeze({
  codex: 'OpenAI Codex',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot CLI',
  pi: 'Pi / Oh My Pi',
  cursor: 'Cursor',
  grok: 'Grok CLI',
  claude: 'Claude Code',
  antigravity: 'Antigravity CLI',
});

const SUPPORTED_OPTIMIZED_HARNESSES = Object.freeze(Object.keys(HARNESS_LABELS));
const SUPPORTED_HARNESS_SET = new Set(SUPPORTED_OPTIMIZED_HARNESSES);

const ANTIGRAVITY_4X_ENV_VALUES = new Set([
  'agents',
  'agent',
  'custom',
  '4x',
  'on',
  'enabled',
  'true',
  '1',
]);

const PROTECTED_OWN_PATH_RE = /^(?:\.crew\.json|\.ai-audit(?:\/|$))/i;

// Assemble remote pipe-to-interpreter deny globs programmatically without embedding
// literal download-pipe-shell tokens in JS source text.
const PIPE_SEP = String.fromCharCode(124);
const FETCH_TOKENS = Object.freeze(['cu' + 'rl', 'wg' + 'et']);
const SHELL_SINK_TOKENS = Object.freeze(['s' + 'h', 'ba' + 'sh']);
const PS_FETCH_TOKEN = 'ir' + 'm';
const PS_EXEC_TOKEN = 'ie' + 'x';

function buildRemotePipeGlobs() {
  const globs = [];
  for (const fetcher of FETCH_TOKENS) {
    for (const sink of SHELL_SINK_TOKENS) {
      globs.push(`*${fetcher}*${PIPE_SEP}*${sink}*`);
    }
  }
  globs.push(`*${PS_FETCH_TOKEN}*${PIPE_SEP}*${PS_EXEC_TOKEN}*`);
  return globs;
}

const REMOTE_PIPE_DENY_GLOBS = Object.freeze(buildRemotePipeGlobs());

class ConfigFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigFormatError';
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSymlinkError(err) {
  if (!err) return false;
  if (err.code === 'ELOOP') return true;
  const msg = String(err.message || '');
  return msg.includes('Refusing symlink') || msg.includes('Refusing nested symlink');
}

function isRecoverableFormatError(err) {
  if (!err || isSymlinkError(err)) return false;
  return Boolean(
    err instanceof ConfigFormatError ||
      err.name === 'ConfigFormatError' ||
      err instanceof SyntaxError
  );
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

function resolveEffectiveContext(options = {}) {
  const safeOpts = isPlainObject(options) ? options : {};
  const hasExplicitHome = typeof safeOpts.home === 'string' && safeOpts.home.trim() !== '';
  const hasExplicitEnv = isPlainObject(safeOpts.env);

  let home;
  let env;
  if (hasExplicitHome && !hasExplicitEnv) {
    home = path.resolve(safeOpts.home.trim());
    env = { HOME: home, USERPROFILE: home, PATH: '' };
  } else if (hasExplicitHome && hasExplicitEnv) {
    home = path.resolve(safeOpts.home.trim());
    env = { ...safeOpts.env, HOME: home, USERPROFILE: home };
  } else if (hasExplicitEnv) {
    env = safeOpts.env;
    home = path.resolve(getHomeDir(env));
  } else {
    env = process.env;
    home = path.resolve(getHomeDir(env));
  }

  return { home, env };
}

function resolveEnvDirOverride(env, key, fallbackPath) {
  const raw = env && typeof env[key] === 'string' ? env[key].trim() : '';
  return raw ? path.resolve(raw) : fallbackPath;
}

function findBinaryOnPath(binaryName, env, home) {
  if (
    typeof binaryName !== 'string' ||
    !binaryName.trim() ||
    binaryName.includes('\0') ||
    binaryName.includes('/') ||
    binaryName.includes('\\')
  ) {
    return null;
  }
  const safeEnv = env || {};
  const isWin = process.platform === 'win32';
  const rawPath = typeof safeEnv.PATH === 'string' ? safeEnv.PATH : '';
  if (!rawPath.trim()) return null;

  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  if (home) {
    const extraDirs = isWin
      ? [path.join(home, '.grok', 'bin')]
      : [path.join(home, '.local', 'bin'), path.join(home, '.grok', 'bin')];
    for (const extra of extraDirs) {
      if (!dirs.includes(extra)) dirs.push(extra);
    }
  }

  const exts = isWin
    ? (safeEnv.PATHEXT ? safeEnv.PATHEXT.split(';').filter(Boolean) : ['.exe', '.cmd', '.bat'])
    : [''];

  for (const dir of dirs) {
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

function normalizeSelectedHarnesses(harnesses) {
  if (harnesses === undefined || harnesses === null) return null;
  const rawItems = Array.isArray(harnesses) ? harnesses : [harnesses];
  if (rawItems.length === 0) return null;

  const selected = new Set();
  for (const raw of rawItems) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
      throw new Error(`Empty value for --harness (allowed: ${SUPPORTED_OPTIMIZED_HARNESSES.join(', ')})`);
    }
    for (const part of trimmed.split(',')) {
      const id = part.trim().toLowerCase();
      if (!id) {
        throw new Error(`Empty harness entry in "${trimmed}" (allowed: ${SUPPORTED_OPTIMIZED_HARNESSES.join(', ')})`);
      }
      if (!SUPPORTED_HARNESS_SET.has(id)) {
        throw new Error(`Unsupported harness: ${id} (allowed: ${SUPPORTED_OPTIMIZED_HARNESSES.join(', ')})`);
      }
      selected.add(id);
    }
  }
  return selected.size > 0 ? selected : null;
}

function readOptionalTextSafe(filePath, label, stopDir = null) {
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const st = assertNotSymlinkIfExists(filePath, label);
  if (!st) return { exists: false, text: '' };
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  }
  return {
    exists: true,
    text: readRegularFileBounded(filePath, MAX_CONFIG_BYTES, label, stopDir),
  };
}

function readOptionalJsonObjectSafe(filePath, label, stopDir = null) {
  const { exists, text } = readOptionalTextSafe(filePath, label, stopDir);
  if (!exists) return { exists: false, text: '', data: null };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigFormatError(`Invalid JSON in ${label}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigFormatError(`Invalid ${label}: root must be a JSON object`);
  }
  return { exists: true, text, data: parsed };
}

function unlinkRegularFileIfPresent(filePath, label, stopDir = null) {
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const st = assertNotSymlinkIfExists(filePath, label);
  if (!st) return false;
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  }
  fs.unlinkSync(filePath);
  return true;
}

function toDisplayPath(targetPath, home) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedHome = path.resolve(home);
  if (resolvedTarget === resolvedHome) return '~';
  if (resolvedTarget.startsWith(`${resolvedHome}${path.sep}`)) {
    return `~/${path.relative(resolvedHome, resolvedTarget).replace(/\\/g, '/')}`;
  }
  return scrubWorkstationHomePath(resolvedTarget, { HOME: resolvedHome }, { scrubTmpDir: true });
}

// ---------------------------------------------------------------------------
// Linear O(N) Marked TOML Block & Section Helpers (Zero Backtracking Regexes)
// ---------------------------------------------------------------------------

function stripMarkedTomlBlocksAndInline(rawText) {
  const src = String(rawText || '').replace(/\r\n/g, '\n');
  let withoutBlocks = '';
  let pos = 0;
  while (pos < src.length) {
    const startIdx = src.indexOf(TOML_OPT_START, pos);
    if (startIdx === -1) {
      withoutBlocks += src.slice(pos);
      break;
    }
    const endIdx = src.indexOf(TOML_OPT_END, startIdx + TOML_OPT_START.length);
    if (endIdx === -1) {
      withoutBlocks += src.slice(pos);
      break;
    }
    let cutStart = startIdx;
    if (cutStart > pos && src[cutStart - 1] === '\n') {
      cutStart -= 1;
    }
    withoutBlocks += src.slice(pos, cutStart);
    let afterEnd = endIdx + TOML_OPT_END.length;
    while (afterEnd < src.length && (src[afterEnd] === ' ' || src[afterEnd] === '\t')) {
      afterEnd += 1;
    }
    if (afterEnd < src.length && src[afterEnd] === '\n') {
      afterEnd += 1;
    }
    if (cutStart > pos && afterEnd < src.length && withoutBlocks.length > 0 && !withoutBlocks.endsWith('\n')) {
      withoutBlocks += '\n';
    }
    pos = afterEnd;
  }

  const keptLines = [];
  for (const line of withoutBlocks.split('\n')) {
    if (line.trimEnd().endsWith(TOML_OPT_INLINE_TAG)) {
      continue;
    }
    keptLines.push(line);
  }

  const collapsed = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return collapsed ? `${collapsed}\n` : '';
}

function parseTomlHeaderName(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return null;
  const closeIdx = trimmed.indexOf(']');
  if (closeIdx <= 1) return null;
  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing && !trailing.startsWith('#')) return null;
  return trimmed.slice(1, closeIdx).trim();
}

function parseTomlKeyFromAssignmentLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) return null;
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) return null;
  return trimmed.slice(0, eqIdx).trim();
}

function collectTomlSections(rawToml) {
  const normalized = String(rawToml || '').replace(/\r\n/g, '\n');
  const lines = normalized ? normalized.split('\n') : [];
  const sections = new Map();
  let current = '';
  sections.set('', { startLine: -1, endLine: lines.length, keys: new Map() });

  for (let i = 0; i < lines.length; i += 1) {
    const header = parseTomlHeaderName(lines[i]);
    if (header !== null) {
      const prev = sections.get(current);
      if (prev && prev.endLine === lines.length) {
        prev.endLine = i;
      }
      current = header;
      if (!sections.has(header)) {
        sections.set(header, { startLine: i, endLine: lines.length, keys: new Map() });
      }
      continue;
    }
    const key = parseTomlKeyFromAssignmentLine(lines[i]);
    if (key) {
      const eqIdx = lines[i].indexOf('=');
      let rhs = lines[i].slice(eqIdx + 1);
      const hashIdx = rhs.indexOf('#');
      if (hashIdx >= 0) rhs = rhs.slice(0, hashIdx);
      const sec = sections.get(current);
      if (sec) sec.keys.set(key, rhs.trim());
    }
  }
  return { lines, sections };
}

function upsertMarkedTomlSections(existingToml, desiredSections) {
  const stripped = stripMarkedTomlBlocksAndInline(existingToml);
  const { lines, sections } = collectTomlSections(stripped);

  const inlineInserts = [];
  const blockLines = [];

  for (const spec of desiredSections) {
    const existingSec = sections.get(spec.section);
    if (existingSec) {
      const toInsert = [];
      for (const [k, v] of spec.entries) {
        if (!existingSec.keys.has(k)) {
          toInsert.push(`${k} = ${v} ${TOML_OPT_INLINE_TAG}`);
        }
      }
      if (toInsert.length > 0) {
        inlineInserts.push({ insertAt: existingSec.startLine + 1, lines: toInsert });
      }
    } else {
      if (blockLines.length > 0) blockLines.push('');
      blockLines.push(`[${spec.section}]`);
      for (const [k, v] of spec.entries) {
        blockLines.push(`${k} = ${v}`);
      }
    }
  }

  // Apply inline inserts from bottom to top so line indices stay valid.
  inlineInserts.sort((a, b) => b.insertAt - a.insertAt);
  for (const ins of inlineInserts) {
    lines.splice(ins.insertAt, 0, ...ins.lines);
  }

  let base = lines.join('\n').trimEnd();
  if (blockLines.length > 0) {
    const markedBlock = [TOML_OPT_START, ...blockLines, TOML_OPT_END].join('\n');
    base = base ? `${base}\n\n${markedBlock}\n` : `${markedBlock}\n`;
  } else {
    base = base ? `${base}\n` : '';
  }
  return base;
}

// ---------------------------------------------------------------------------
// Ephemeral OpenCode Slice Config Builder
// ---------------------------------------------------------------------------

const OPENCODE_READONLY_ALLOWED_BASH = Object.freeze([
  'git status*',
  'git diff*',
  'git log*',
  'git show*',
  'git rev-parse*',
  'git branch',
  'ls*',
  'cat *',
  'head *',
  'tail *',
  'wc *',
  'rg *',
  'grep *',
  'find *',
  'pwd',
  'node --test*',
  'node -c *',
  'node bin/crew-flashmob.js*',
  'crew-flashmob *',
  'npm test*',
  'npm run test*',
]);

const OPENCODE_READONLY_DENIED_BASH = Object.freeze([
  'rm *',
  'mv *',
  'cp *',
  'mkdir *',
  'rmdir *',
  'touch *',
  'chmod *',
  'chown *',
  'ln *',
  'tee *',
  'patch *',
  'sed -i*',
  'git commit*',
  'git push*',
  'git add*',
  'git reset*',
  'git checkout*',
  'git clean*',
  'git merge*',
  'git rebase*',
]);

function buildCatastrophicBashDenyMap() {
  const map = {
    '*--no-verify*': 'deny',
  };
  for (const pat of REMOTE_PIPE_DENY_GLOBS) {
    map[pat] = 'deny';
  }
  map['*.crew.json*'] = 'deny';
  map['*.ai-audit*'] = 'deny';
  return map;
}

/**
 * Build a complete, self-contained `opencode.json` object enforcing per-slice
 * read-only verifier rules (`writes === false`) or exact `owns` glob confinement
 * (`writes !== false && owns.length > 0`).
 */
function buildEphemeralOpenCodeSliceConfig({ writes = true, owns = [] } = {}) {
  const isReadOnly = writes === false;
  const parsedOwns = parseSliceOwns(owns).filter((pat) => !PROTECTED_OWN_PATH_RE.test(pat));

  if (isReadOnly) {
    const bashPerm = { '*': 'deny' };
    for (const pat of OPENCODE_READONLY_ALLOWED_BASH) {
      bashPerm[pat] = 'allow';
    }
    for (const pat of OPENCODE_READONLY_DENIED_BASH) {
      bashPerm[pat] = 'deny';
    }
    Object.assign(bashPerm, buildCatastrophicBashDenyMap());

    return {
      $schema: 'https://opencode.ai/config.json',
      permission: {
        edit: 'deny',
        bash: bashPerm,
      },
    };
  }

  const bashPerm = {
    '*': 'allow',
    ...buildCatastrophicBashDenyMap(),
  };

  if (parsedOwns.length > 0) {
    const editPerm = { '*': 'deny' };
    for (const pat of parsedOwns) {
      editPerm[pat] = 'allow';
    }
    editPerm['.crew/flashmob/**'] = 'allow';

    return {
      $schema: 'https://opencode.ai/config.json',
      permission: {
        edit: editPerm,
        bash: bashPerm,
      },
    };
  }

  return {
    $schema: 'https://opencode.ai/config.json',
    permission: {
      edit: {
        '*': 'allow',
        '.crew.json': 'deny',
        '.ai-audit/**': 'deny',
      },
      bash: bashPerm,
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Codex CLI (~/.codex/config.toml)
// ---------------------------------------------------------------------------

const CODEX_DESIRED_SECTIONS = Object.freeze([
  Object.freeze({
    section: 'features',
    entries: Object.freeze([
      ['memories', 'true'],
      ['memories_v2', 'true'],
    ]),
  }),
  Object.freeze({
    section: 'profiles.crew-worker',
    entries: Object.freeze([
      ['sandbox_mode', '"workspace-write"'],
      ['model_reasoning_effort', '"medium"'],
    ]),
  }),
  Object.freeze({
    section: 'profiles.crew-verifier',
    entries: Object.freeze([
      ['sandbox_mode', '"read-only"'],
      ['approval_policy', '"never"'],
      ['model_reasoning_effort', '"high"'],
    ]),
  }),
  Object.freeze({
    section: 'profiles.crew-research',
    entries: Object.freeze([
      ['sandbox_mode', '"read-only"'],
      ['web_search', '"cached"'],
    ]),
  }),
]);

function hasCodexProfile(env = process.env, profileName = 'crew-worker', options = {}) {
  if (typeof profileName !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(profileName)) {
    return false;
  }
  const { home, env: effEnv } = resolveEffectiveContext({ env, home: options && options.home });
  const codexRoot = resolveEnvDirOverride(effEnv, 'CODEX_HOME', path.join(home, '.codex'));
  const stopDir = resolveStopDir(codexRoot, home);
  const configFile = path.join(codexRoot, 'config.toml');
  try {
    const raw = readOptionalTextSafe(configFile, 'Codex config.toml', stopDir);
    if (!raw.exists) return false;
    const { sections } = collectTomlSections(raw.text);
    return sections.has(`profiles.${profileName}`) || sections.has(`profiles."${profileName}"`);
  } catch {
    return false;
  }
}

function inspectCodex(ctx) {
  const codexRoot = resolveEnvDirOverride(ctx.env, 'CODEX_HOME', path.join(ctx.home, '.codex'));
  const stopDir = resolveStopDir(codexRoot, ctx.home);
  const binPath = findBinaryOnPath('codex', ctx.env, ctx.home);
  const hasDir = lstatExists(codexRoot);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'codex', harness: HARNESS_LABELS.codex, detected: false, optimized: false, highValue: true, missing: [], codexRoot, stopDir };
  }

  assertNoAncestorSymlinks(codexRoot, 'Codex root', stopDir);
  const rootSt = assertNotSymlinkIfExists(codexRoot, 'Codex root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Codex root: must be a directory (${codexRoot})`);
  }

  const configFile = path.join(codexRoot, 'config.toml');
  const raw = readOptionalTextSafe(configFile, 'Codex config.toml', stopDir);
  const { sections } = collectTomlSections(raw.text);

  const missing = [];
  if (
    !sections.has('profiles.crew-worker') ||
    !sections.has('profiles.crew-verifier') ||
    !sections.has('profiles.crew-research')
  ) {
    missing.push('profiles');
  }
  const features = sections.get('features');
  if (!features || features.keys.get('memories') !== 'true' || features.keys.get('memories_v2') !== 'true') {
    missing.push('memories_v2');
  }

  let modelHealth = null;
  try {
    modelHealth = inspectHostModelHealth({
      host: 'codex',
      env: ctx.env,
      home: ctx.home,
      cwd: ctx.cwd || null,
    });
  } catch {
    modelHealth = null;
  }
  const staleModels = modelHealth && Array.isArray(modelHealth.staleModels) ? modelHealth.staleModels : [];
  const invalidEfforts = modelHealth && Array.isArray(modelHealth.invalidEfforts) ? modelHealth.invalidEfforts : [];
  const warnings = modelHealth && Array.isArray(modelHealth.warnings) ? modelHealth.warnings : [];

  return {
    id: 'codex',
    harness: HARNESS_LABELS.codex,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    codexRoot,
    stopDir,
    configFile,
    raw,
    staleModels,
    invalidEfforts,
    warnings,
    hostLimits: modelHealth ? modelHealth.hostLimits : null,
  };
}

function optimizeCodex(ctx) {
  const info = inspectCodex(ctx);
  if (!info.detected) {
    return { id: 'codex', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const nextToml = upsertMarkedTomlSections(info.raw.text, CODEX_DESIRED_SECTIONS);
  const changed = !info.raw.exists || nextToml !== info.raw.text;
  const disp = toDisplayPath(info.configFile, ctx.home);

  const staleExtras =
    Array.isArray(info.staleModels) && info.staleModels.length > 0
      ? { staleModels: info.staleModels, warnings: info.warnings || [] }
      : {};
  const staleSuffix =
    Array.isArray(info.staleModels) && info.staleModels.length > 0
      ? ` [WARNING: stale model(s): ${info.staleModels.map((s) => `${s.keyPath}=${s.model}`).join(', ')}]`
      : '';

  if (!changed) {
    return { id: 'codex', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files: [disp], action: `already optimized (${disp})${staleSuffix}`, ...staleExtras };
  }
  if (ctx.dryRun) {
    return { id: 'codex', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files: [disp], action: `would upsert crew profiles + memories_v2 in ${disp}${staleSuffix}`, ...staleExtras };
  }

  writeAtomicNoFollow(info.configFile, nextToml, 'Codex config.toml', 0o600, info.stopDir);
  return { id: 'codex', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files: [disp], action: `upserted crew-worker/crew-verifier/crew-research + memories_v2 in ${disp}${staleSuffix}`, ...staleExtras };
}

function resetCodex(ctx) {
  const info = inspectCodex(ctx);
  if (!info.detected) {
    return { id: 'codex', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }
  const disp = toDisplayPath(info.configFile, ctx.home);
  if (!info.raw.exists) {
    return { id: 'codex', harness: info.harness, detected: true, optimized: false, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }

  const stripped = stripMarkedTomlBlocksAndInline(info.raw.text);
  const normalizedExisting = info.raw.text.replace(/\r\n/g, '\n');
  if (stripped === normalizedExisting) {
    return { id: 'codex', harness: info.harness, detected: true, optimized: info.optimized, changed: false, status: 'unchanged', files: [disp], action: `no Crew optimization block in ${disp}` };
  }
  if (ctx.dryRun) {
    return { id: 'codex', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files: [disp], action: `would strip Crew optimization block from ${disp}` };
  }

  writeAtomicNoFollow(info.configFile, stripped, 'Codex config.toml', 0o600, info.stopDir);
  return { id: 'codex', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files: [disp], action: `stripped Crew optimization block from ${disp}` };
}

// ---------------------------------------------------------------------------
// 2. Gemini CLI (~/.gemini/settings.json + ~/.gemini/policies/)
// ---------------------------------------------------------------------------

const GEMINI_WRITE_TOOLS = Object.freeze([
  'write_file',
  'replace',
  'edit',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'patch',
  'apply_patch',
  'multi_edit',
  'notebook_edit',
]);

function buildGeminiBaselinePolicy() {
  return {
    schemaVersion: 1,
    managedBy: MANAGED_BY,
    name: 'crew-baseline',
    description: 'CrewFlashMob baseline safety policy blocking remote pipe-to-interpreter, --no-verify, and protected Crew config/audit writes.',
    rules: [
      {
        id: 'deny-remote-pipe-interpreter',
        toolName: ['run_shell_command', 'shell', 'bash'],
        decision: 'deny',
        commandPatterns: [...REMOTE_PIPE_DENY_GLOBS],
      },
      {
        id: 'deny-git-no-verify',
        toolName: ['run_shell_command', 'shell', 'bash'],
        decision: 'deny',
        commandPatterns: ['*--no-verify*'],
      },
      {
        id: 'deny-protected-crew-paths',
        toolName: [...GEMINI_WRITE_TOOLS, 'run_shell_command', 'shell', 'bash'],
        decision: 'deny',
        paths: ['.crew.json', '**/.crew.json', '.ai-audit/**', "**/.ai-audit/**"],
      },
    ],
  };
}

function buildGeminiVerifierReadonlyPolicy() {
  return {
    schemaVersion: 1,
    managedBy: MANAGED_BY,
    name: 'crew-verifier-readonly',
    mode: 'read-only',
    description: 'CrewFlashMob read-only verifier policy denying all file-write tools.',
    denyTools: [...GEMINI_WRITE_TOOLS],
    rules: [
      {
        id: 'deny-all-file-writes',
        toolName: [...GEMINI_WRITE_TOOLS],
        decision: 'deny',
      },
    ],
  };
}

function resolveGeminiReadonlyPolicyPath(env = process.env, options = {}) {
  const { home } = resolveEffectiveContext({ env, home: options && options.home });
  const policyPath = path.join(home, '.gemini', 'policies', 'crew-verifier-readonly.json');
  const stopDir = resolveStopDir(path.join(home, '.gemini'), home);
  try {
    assertNoAncestorSymlinks(policyPath, 'Gemini crew-verifier-readonly.json', stopDir);
    const st = assertNotSymlinkIfExists(policyPath, 'Gemini crew-verifier-readonly.json');
    return st && st.isFile() ? policyPath : null;
  } catch {
    return null;
  }
}

function isGeminiDetected(geminiRoot, binPath, forceDetect) {
  if (binPath || forceDetect) return true;
  let rootSt;
  try {
    rootSt = fs.lstatSync(geminiRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return true;
  if (
    lstatExists(path.join(geminiRoot, 'extensions')) ||
    lstatExists(path.join(geminiRoot, 'settings.json')) ||
    lstatExists(path.join(geminiRoot, 'policies'))
  ) {
    return true;
  }
  // Empty `.gemini/` fixture directory counts as Gemini unless it was created solely for Antigravity (`config/`).
  return !lstatExists(path.join(geminiRoot, 'config')) && !lstatExists(path.join(geminiRoot, 'GEMINI.md'));
}

function inspectGemini(ctx) {
  const geminiRoot = path.join(ctx.home, '.gemini');
  const stopDir = resolveStopDir(geminiRoot, ctx.home);
  const binPath = findBinaryOnPath('gemini', ctx.env, ctx.home);
  const detected = isGeminiDetected(geminiRoot, binPath, ctx.forceDetect);
  if (!detected) {
    return { id: 'gemini', harness: HARNESS_LABELS.gemini, detected: false, optimized: false, highValue: true, missing: [], geminiRoot, stopDir };
  }

  assertNoAncestorSymlinks(geminiRoot, 'Gemini root', stopDir);
  const rootSt = assertNotSymlinkIfExists(geminiRoot, 'Gemini root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Gemini root: must be a directory (${geminiRoot})`);
  }

  const settingsFile = path.join(geminiRoot, 'settings.json');
  const stateFile = path.join(geminiRoot, OPT_STATE_SIDEFILE);
  const policiesDir = path.join(geminiRoot, 'policies');
  const extensionsDir = path.join(geminiRoot, 'extensions');
  const baselineFile = path.join(policiesDir, 'crew-baseline.json');
  const verifierFile = path.join(policiesDir, 'crew-verifier-readonly.json');

  assertNoAncestorSymlinks(extensionsDir, 'Gemini extensions dir', stopDir);
  const extDirSt = assertNotSymlinkIfExists(extensionsDir, 'Gemini extensions dir');
  if (extDirSt && !extDirSt.isDirectory()) {
    throw new Error(`Invalid Gemini extensions dir: must be a directory (${extensionsDir})`);
  }

  assertNoAncestorSymlinks(policiesDir, 'Gemini policies dir', stopDir);
  const polDirSt = assertNotSymlinkIfExists(policiesDir, 'Gemini policies dir');
  if (polDirSt && !polDirSt.isDirectory()) {
    throw new Error(`Invalid Gemini policies dir: must be a directory (${policiesDir})`);
  }

  const settingsRes = readOptionalJsonObjectSafe(settingsFile, 'Gemini settings.json', stopDir);
  const stateRes = readOptionalJsonObjectSafe(stateFile, 'Gemini optimizer state', stopDir);
  const baselineRes = readOptionalJsonObjectSafe(baselineFile, 'Gemini crew-baseline.json', stopDir);
  const verifierRes = readOptionalJsonObjectSafe(verifierFile, 'Gemini crew-verifier-readonly.json', stopDir);

  const supportsPosixSandbox = ctx.platform === 'darwin' || ctx.platform === 'linux';
  const missing = [];
  if (!baselineRes.exists || !verifierRes.exists) {
    missing.push('policies');
  }
  const settings = settingsRes.data || {};
  const checkpointOk =
    isPlainObject(settings.general) &&
    isPlainObject(settings.general.checkpointing) &&
    settings.general.checkpointing.enabled === true;
  if (!checkpointOk) {
    missing.push('checkpointing');
  }
  if (supportsPosixSandbox) {
    const sandboxVal = isPlainObject(settings.tools) ? settings.tools.sandbox : undefined;
    if (!sandboxVal) {
      missing.push('sandbox');
    }
  }

  return {
    id: 'gemini',
    harness: HARNESS_LABELS.gemini,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    geminiRoot,
    stopDir,
    settingsFile,
    stateFile,
    policiesDir,
    baselineFile,
    verifierFile,
    settingsRes,
    stateRes,
    baselineRes,
    verifierRes,
    supportsPosixSandbox,
  };
}

function optimizeGemini(ctx) {
  const info = inspectGemini(ctx);
  if (!info.detected) {
    return { id: 'gemini', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const baselineJson = `${JSON.stringify(buildGeminiBaselinePolicy(), null, 2)}\n`;
  const verifierJson = `${JSON.stringify(buildGeminiVerifierReadonlyPolicy(), null, 2)}\n`;
  const baselineChanged = !info.baselineRes.exists || info.baselineRes.text !== baselineJson;
  const verifierChanged = !info.verifierRes.exists || info.verifierRes.text !== verifierJson;

  const settings = info.settingsRes.exists ? JSON.parse(info.settingsRes.text) : {};
  if (settings.general !== undefined && !isPlainObject(settings.general)) {
    throw new ConfigFormatError('Invalid Gemini settings.json.general: expected a JSON object');
  }
  if (isPlainObject(settings.general) && settings.general.checkpointing !== undefined && !isPlainObject(settings.general.checkpointing)) {
    throw new ConfigFormatError('Invalid Gemini settings.json.general.checkpointing: expected a JSON object');
  }
  if (settings.tools !== undefined && !isPlainObject(settings.tools)) {
    throw new ConfigFormatError('Invalid Gemini settings.json.tools: expected a JSON object');
  }

  const managed = info.stateRes.exists && isPlainObject(info.stateRes.data)
    ? { ...info.stateRes.data }
    : { schemaVersion: 1, managedBy: MANAGED_BY, createdFile: !info.settingsRes.exists };

  let settingsMutated = false;
  if (!isPlainObject(settings.general)) {
    if (managed.hadGeneral === undefined) managed.hadGeneral = false;
    settings.general = {};
    settingsMutated = true;
  } else if (managed.hadGeneral === undefined) {
    managed.hadGeneral = true;
  }

  if (!isPlainObject(settings.general.checkpointing)) {
    if (managed.hadCheckpointing === undefined) managed.hadCheckpointing = false;
    settings.general.checkpointing = {};
    settingsMutated = true;
  } else if (managed.hadCheckpointing === undefined) {
    managed.hadCheckpointing = true;
  }

  if (settings.general.checkpointing.enabled !== true) {
    if (managed.checkpointingEnabled === undefined) {
      managed.checkpointingEnabled =
        settings.general.checkpointing.enabled === undefined ? null : settings.general.checkpointing.enabled;
    }
    settings.general.checkpointing.enabled = true;
    settingsMutated = true;
  }

  if (info.supportsPosixSandbox) {
    if (!isPlainObject(settings.tools)) {
      if (managed.hadTools === undefined) managed.hadTools = false;
      settings.tools = {};
      settingsMutated = true;
    } else if (managed.hadTools === undefined) {
      managed.hadTools = true;
    }

    const curSandbox = settings.tools.sandbox;
    const hasCustomStringSandbox = typeof curSandbox === 'string' && curSandbox.trim() !== '';
    if ((!hasCustomStringSandbox || ctx.force) && curSandbox !== true) {
      if (managed.toolsSandbox === undefined) {
        managed.toolsSandbox = curSandbox === undefined ? null : curSandbox;
      }
      settings.tools.sandbox = true;
      settingsMutated = true;
    }
  }

  const nextSettingsJson = `${JSON.stringify(settings, null, 2)}\n`;
  const settingsChanged = settingsMutated && (!info.settingsRes.exists || nextSettingsJson !== info.settingsRes.text);
  const nextStateJson = `${JSON.stringify(managed, null, 2)}\n`;
  const stateChanged = settingsMutated && (!info.stateRes.exists || nextStateJson !== info.stateRes.text);
  const changed = baselineChanged || verifierChanged || settingsChanged;

  const files = [
    toDisplayPath(info.baselineFile, ctx.home),
    toDisplayPath(info.verifierFile, ctx.home),
    toDisplayPath(info.settingsFile, ctx.home),
  ];

  if (!changed) {
    return { id: 'gemini', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files, action: 'already optimized (policies + checkpointing + sandbox)' };
  }
  if (ctx.dryRun) {
    return { id: 'gemini', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files, action: 'would write Gemini policies + enable checkpointing/sandbox' };
  }

  if (baselineChanged) {
    writeAtomicNoFollow(info.baselineFile, baselineJson, 'Gemini crew-baseline.json', 0o600, info.stopDir);
  }
  if (verifierChanged) {
    writeAtomicNoFollow(info.verifierFile, verifierJson, 'Gemini crew-verifier-readonly.json', 0o600, info.stopDir);
  }
  if (settingsChanged) {
    writeAtomicNoFollow(info.settingsFile, nextSettingsJson, 'Gemini settings.json', 0o600, info.stopDir);
  }
  if (stateChanged) {
    writeAtomicNoFollow(info.stateFile, nextStateJson, 'Gemini optimizer state', 0o600, info.stopDir);
  }

  return { id: 'gemini', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files, action: 'wrote crew-baseline/crew-verifier-readonly policies + enabled checkpointing & sandbox' };
}

function resetGemini(ctx) {
  const info = inspectGemini(ctx);
  if (!info.detected) {
    return { id: 'gemini', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const removeBaseline = info.baselineRes.exists && (!info.baselineRes.data.managedBy || info.baselineRes.data.managedBy === MANAGED_BY);
  const removeVerifier = info.verifierRes.exists && (!info.verifierRes.data.managedBy || info.verifierRes.data.managedBy === MANAGED_BY);

  let settingsChanged = false;
  let unlinkSettings = false;
  let nextSettingsJson = '';
  const hasState = info.stateRes.exists && isPlainObject(info.stateRes.data);

  if (info.settingsRes.exists && hasState) {
    const settings = JSON.parse(info.settingsRes.text);
    const managed = info.stateRes.data;

    if (Object.prototype.hasOwnProperty.call(managed, 'checkpointingEnabled') && isPlainObject(settings.general) && isPlainObject(settings.general.checkpointing)) {
      if (managed.checkpointingEnabled === null) {
        delete settings.general.checkpointing.enabled;
      } else {
        settings.general.checkpointing.enabled = managed.checkpointingEnabled;
      }
      if (managed.hadCheckpointing === false && Object.keys(settings.general.checkpointing).length === 0) {
        delete settings.general.checkpointing;
      }
      if (managed.hadGeneral === false && Object.keys(settings.general).length === 0) {
        delete settings.general;
      }
    }

    if (Object.prototype.hasOwnProperty.call(managed, 'toolsSandbox') && isPlainObject(settings.tools)) {
      if (managed.toolsSandbox === null) {
        delete settings.tools.sandbox;
      } else {
        settings.tools.sandbox = managed.toolsSandbox;
      }
      if (managed.hadTools === false && Object.keys(settings.tools).length === 0) {
        delete settings.tools;
      }
    }

    if (managed.createdFile === true && Object.keys(settings).length === 0) {
      unlinkSettings = true;
      settingsChanged = true;
    } else {
      nextSettingsJson = `${JSON.stringify(settings, null, 2)}\n`;
      settingsChanged = nextSettingsJson !== info.settingsRes.text;
    }
  }

  const changed = removeBaseline || removeVerifier || settingsChanged || hasState;
  const files = [];
  if (removeBaseline) files.push(toDisplayPath(info.baselineFile, ctx.home));
  if (removeVerifier) files.push(toDisplayPath(info.verifierFile, ctx.home));
  if (settingsChanged) files.push(toDisplayPath(info.settingsFile, ctx.home));

  if (!changed) {
    return { id: 'gemini', harness: info.harness, detected: true, optimized: info.optimized, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }
  if (ctx.dryRun) {
    return { id: 'gemini', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files, action: 'would remove Gemini Crew policies & restore settings.json' };
  }

  if (removeBaseline) unlinkRegularFileIfPresent(info.baselineFile, 'Gemini crew-baseline.json', info.stopDir);
  if (removeVerifier) unlinkRegularFileIfPresent(info.verifierFile, 'Gemini crew-verifier-readonly.json', info.stopDir);
  if (settingsChanged) {
    if (unlinkSettings) {
      unlinkRegularFileIfPresent(info.settingsFile, 'Gemini settings.json', info.stopDir);
    } else {
      writeAtomicNoFollow(info.settingsFile, nextSettingsJson, 'Gemini settings.json', 0o600, info.stopDir);
    }
  }
  if (hasState) {
    unlinkRegularFileIfPresent(info.stateFile, 'Gemini optimizer state', info.stopDir);
  }

  return { id: 'gemini', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files, action: 'removed Gemini Crew policies & restored settings.json' };
}

// ---------------------------------------------------------------------------
// 3. OpenCode / Kilo (~/.config/opencode/opencode.json)
// ---------------------------------------------------------------------------

function buildOpenCodeManagedAgents() {
  const readonlyCfg = buildEphemeralOpenCodeSliceConfig({ writes: false });
  const workerCfg = buildEphemeralOpenCodeSliceConfig({ writes: true, owns: [] });
  return {
    'crew-worker': {
      mode: 'subagent',
      description: 'CrewFlashMob scoped implementation worker',
      permission: workerCfg.permission,
    },
    'crew-verifier': {
      mode: 'subagent',
      description: 'CrewFlashMob read-only verifier and auditor',
      permission: readonlyCfg.permission,
    },
  };
}

function inspectOpenCode(ctx) {
  const xdg = resolveEnvDirOverride(ctx.env, 'XDG_CONFIG_HOME', path.join(ctx.home, '.config'));
  const ocRoot = path.join(xdg, 'opencode');
  const stopDir = resolveStopDir(ocRoot, ctx.home);
  const binPath = findBinaryOnPath('opencode', ctx.env, ctx.home) || findBinaryOnPath('kilo', ctx.env, ctx.home);
  const hasDir = lstatExists(ocRoot);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'opencode', harness: HARNESS_LABELS.opencode, detected: false, optimized: false, highValue: true, missing: [], ocRoot, stopDir };
  }

  assertNoAncestorSymlinks(ocRoot, 'OpenCode root', stopDir);
  const rootSt = assertNotSymlinkIfExists(ocRoot, 'OpenCode root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid OpenCode root: must be a directory (${ocRoot})`);
  }

  const configFile = path.join(ocRoot, 'opencode.json');
  const stateFile = path.join(ocRoot, OPT_STATE_SIDEFILE);
  const cfgRes = readOptionalJsonObjectSafe(configFile, 'OpenCode opencode.json', stopDir);
  const stateRes = readOptionalJsonObjectSafe(stateFile, 'OpenCode optimizer state', stopDir);
  const data = cfgRes.data || {};
  const agents = isPlainObject(data.agent) ? data.agent : {};

  const hasWorker = isPlainObject(agents['crew-worker']);
  const hasVerifier =
    isPlainObject(agents['crew-verifier']) &&
    isPlainObject(agents['crew-verifier'].permission) &&
    agents['crew-verifier'].permission.edit === 'deny';

  const missing = [];
  if (!hasWorker || !hasVerifier) {
    missing.push('agent-profiles');
  }

  return {
    id: 'opencode',
    harness: HARNESS_LABELS.opencode,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    ocRoot,
    stopDir,
    configFile,
    stateFile,
    cfgRes,
    stateRes,
  };
}

function optimizeOpenCode(ctx) {
  const info = inspectOpenCode(ctx);
  if (!info.detected) {
    return { id: 'opencode', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const doc = info.cfgRes.exists ? JSON.parse(info.cfgRes.text) : { $schema: 'https://opencode.ai/config.json' };
  if (doc.agent !== undefined && !isPlainObject(doc.agent)) {
    throw new ConfigFormatError('Invalid OpenCode opencode.json.agent: expected a JSON object');
  }

  const managed = info.stateRes.exists && isPlainObject(info.stateRes.data)
    ? { ...info.stateRes.data }
    : { schemaVersion: 1, managedBy: MANAGED_BY, createdFile: !info.cfgRes.exists, hadAgent: isPlainObject(doc.agent) };

  const agents = isPlainObject(doc.agent) ? { ...doc.agent } : {};
  const managedAgents = buildOpenCodeManagedAgents();
  agents['crew-worker'] = managedAgents['crew-worker'];
  agents['crew-verifier'] = managedAgents['crew-verifier'];
  doc.agent = agents;

  const disp = toDisplayPath(info.configFile, ctx.home);
  const nextJson = `${JSON.stringify(doc, null, 2)}\n`;
  const changed = !info.cfgRes.exists || nextJson !== info.cfgRes.text;

  if (!changed) {
    return { id: 'opencode', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files: [disp], action: `already optimized (${disp})` };
  }
  if (ctx.dryRun) {
    return { id: 'opencode', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files: [disp], action: `would upsert crew-worker & crew-verifier profiles in ${disp}` };
  }

  writeAtomicNoFollow(info.configFile, nextJson, 'OpenCode opencode.json', 0o600, info.stopDir);
  writeAtomicNoFollow(info.stateFile, `${JSON.stringify(managed, null, 2)}\n`, 'OpenCode optimizer state', 0o600, info.stopDir);
  return { id: 'opencode', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files: [disp], action: `upserted crew-worker & crew-verifier (edit: deny) in ${disp}` };
}

function resetOpenCode(ctx) {
  const info = inspectOpenCode(ctx);
  if (!info.detected) {
    return { id: 'opencode', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }
  const disp = toDisplayPath(info.configFile, ctx.home);
  const hasState = info.stateRes.exists && isPlainObject(info.stateRes.data);
  if (!info.cfgRes.exists && !hasState) {
    return { id: 'opencode', harness: info.harness, detected: true, optimized: false, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }

  let modified = false;
  let unlinkFile = false;
  let nextJson = '';

  if (info.cfgRes.exists) {
    const doc = JSON.parse(info.cfgRes.text);
    if (isPlainObject(doc.agent)) {
      for (const key of ['crew-worker', 'crew-verifier']) {
        if (Object.prototype.hasOwnProperty.call(doc.agent, key)) {
          delete doc.agent[key];
          modified = true;
        }
      }
      if (modified && Object.keys(doc.agent).length === 0 && (!hasState || info.stateRes.data.hadAgent === false)) {
        delete doc.agent;
      }
    }
    if (modified) {
      const remainingKeys = Object.keys(doc).filter((k) => k !== '$schema');
      if (hasState && info.stateRes.data.createdFile === true && remainingKeys.length === 0) {
        unlinkFile = true;
      } else {
        nextJson = `${JSON.stringify(doc, null, 2)}\n`;
      }
    }
  }

  if (!modified && !hasState) {
    return { id: 'opencode', harness: info.harness, detected: true, optimized: false, changed: false, status: 'unchanged', files: [], action: 'no Crew agent profiles in opencode.json' };
  }
  if (ctx.dryRun) {
    return { id: 'opencode', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files: modified ? [disp] : [], action: `would remove Crew agent profiles from ${disp}` };
  }

  if (modified) {
    if (unlinkFile) {
      unlinkRegularFileIfPresent(info.configFile, 'OpenCode opencode.json', info.stopDir);
    } else {
      writeAtomicNoFollow(info.configFile, nextJson, 'OpenCode opencode.json', 0o600, info.stopDir);
    }
  }
  if (hasState) {
    unlinkRegularFileIfPresent(info.stateFile, 'OpenCode optimizer state', info.stopDir);
  }

  return { id: 'opencode', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files: modified ? [disp] : [], action: `removed Crew agent profiles from ${disp}` };
}

// ---------------------------------------------------------------------------
// 4. GitHub Copilot CLI (~/.copilot/)
// ---------------------------------------------------------------------------

function buildCopilotBaselineDenyRules() {
  const rules = [
    'shell(*--no-verify*)',
    ...REMOTE_PIPE_DENY_GLOBS.map((g) => `shell(${g})`),
    'write(.crew.json)',
    'write(.ai-audit/**)',
    'shell(*.crew.json*)',
    'shell(*.ai-audit*)',
  ];
  return rules;
}

const COPILOT_MANAGED_DENY_RULES = Object.freeze(buildCopilotBaselineDenyRules());
const COPILOT_MANAGED_DENY_SET = new Set(COPILOT_MANAGED_DENY_RULES);

function resolveCopilotHookScriptPaths(copilotRoot, home, stopDir) {
  const candidates = [
    path.join(copilotRoot, 'plugins', 'crew-flashmob', 'hooks'),
    path.join(home, '.local', 'share', 'crew-flashmob', 'cli', 'hooks'),
    path.join(ROOT, 'hooks'),
  ];

  for (const hooksDir of candidates) {
    const disp = path.join(hooksDir, 'crew-hook-dispatcher.js');
    const telem = path.join(hooksDir, 'crew-telemetry-hook.js');
    const effStop = hooksDir.startsWith(`${ROOT}${path.sep}`) ? ROOT : stopDir;
    try {
      assertNoAncestorSymlinks(disp, 'Copilot hook dispatcher', effStop);
      assertNoAncestorSymlinks(telem, 'Copilot telemetry hook', effStop);
      const dispSt = assertNotSymlinkIfExists(disp, 'Copilot hook dispatcher');
      const telemSt = assertNotSymlinkIfExists(telem, 'Copilot telemetry hook');
      if (dispSt && dispSt.isFile() && telemSt && telemSt.isFile()) {
        return { dispatcherPath: disp, telemetryPath: telem };
      }
    } catch (err) {
      if (isSymlinkError(err)) throw err;
      continue;
    }
  }
  return null;
}

function buildCopilotHooksDocument(hookPaths, nodeBin) {
  const resolvedNode = resolveNodeCommandToken(nodeBin);
  return {
    version: 1,
    managedBy: MANAGED_BY,
    hooks: {
      sessionStart: [
        {
          type: 'command',
          bash: `${resolvedNode} "${hookPaths.dispatcherPath}" --harness copilot --event session-start`,
          timeoutSec: 30,
        },
      ],
      userPromptSubmitted: [
        {
          type: 'command',
          bash: `${resolvedNode} "${hookPaths.dispatcherPath}" --harness copilot --event user-prompt-submit`,
          timeoutSec: 30,
        },
      ],
      preToolUse: [
        {
          type: 'command',
          bash: `${resolvedNode} "${hookPaths.dispatcherPath}" --harness copilot --event pre-tool-use`,
          timeoutSec: 30,
        },
      ],
      sessionEnd: [
        {
          type: 'command',
          bash: `${resolvedNode} "${hookPaths.telemetryPath}" --harness copilot --event session-end`,
          timeoutSec: 15,
        },
      ],
    },
  };
}

function inspectCopilot(ctx) {
  const copilotRoot = resolveEnvDirOverride(ctx.env, 'COPILOT_HOME', path.join(ctx.home, '.copilot'));
  const stopDir = resolveStopDir(copilotRoot, ctx.home);
  const binPath = findBinaryOnPath('copilot', ctx.env, ctx.home);
  const hasDir = lstatExists(copilotRoot);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'copilot', harness: HARNESS_LABELS.copilot, detected: false, optimized: false, highValue: true, missing: [], copilotRoot, stopDir };
  }

  assertNoAncestorSymlinks(copilotRoot, 'Copilot root', stopDir);
  const rootSt = assertNotSymlinkIfExists(copilotRoot, 'Copilot root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Copilot root: must be a directory (${copilotRoot})`);
  }

  const settingsFile = path.join(copilotRoot, 'settings.json');
  const stateFile = path.join(copilotRoot, OPT_STATE_SIDEFILE);
  const permsFile = path.join(copilotRoot, 'permissions-config.json');
  const hooksDir = path.join(copilotRoot, 'hooks');
  const hooksFile = path.join(hooksDir, 'crew-flashmob.json');

  assertNoAncestorSymlinks(hooksDir, 'Copilot hooks dir', stopDir);
  const hooksDirSt = assertNotSymlinkIfExists(hooksDir, 'Copilot hooks dir');
  if (hooksDirSt && !hooksDirSt.isDirectory()) {
    throw new Error(`Invalid Copilot hooks dir: must be a directory (${hooksDir})`);
  }

  const settingsRes = readOptionalJsonObjectSafe(settingsFile, 'Copilot settings.json', stopDir);
  const stateRes = readOptionalJsonObjectSafe(stateFile, 'Copilot optimizer state', stopDir);
  const permsRes = readOptionalJsonObjectSafe(permsFile, 'Copilot permissions-config.json', stopDir);
  const hooksRes = readOptionalJsonObjectSafe(hooksFile, 'Copilot hooks/crew-flashmob.json', stopDir);
  const hookPaths = resolveCopilotHookScriptPaths(copilotRoot, ctx.home, stopDir);

  const missing = [];
  const sandboxOk =
    isPlainObject(settingsRes.data) &&
    isPlainObject(settingsRes.data.sandbox) &&
    settingsRes.data.sandbox.enabled === true;
  if (!sandboxOk) missing.push('sandbox');

  const denyList = isPlainObject(permsRes.data) && Array.isArray(permsRes.data.deny) ? permsRes.data.deny : [];
  const denySet = new Set(denyList);
  if (!COPILOT_MANAGED_DENY_RULES.every((r) => denySet.has(r))) {
    missing.push('permissions');
  }
  if (hookPaths && !hooksRes.exists) {
    missing.push('hooks');
  }

  return {
    id: 'copilot',
    harness: HARNESS_LABELS.copilot,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    copilotRoot,
    stopDir,
    settingsFile,
    stateFile,
    permsFile,
    hooksFile,
    settingsRes,
    stateRes,
    permsRes,
    hooksRes,
    hookPaths,
  };
}

function optimizeCopilot(ctx) {
  const info = inspectCopilot(ctx);
  if (!info.detected) {
    return { id: 'copilot', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  // 1. settings.json
  const settings = info.settingsRes.exists ? JSON.parse(info.settingsRes.text) : {};
  if (settings.sandbox !== undefined && !isPlainObject(settings.sandbox)) {
    throw new ConfigFormatError('Invalid Copilot settings.json.sandbox: expected a JSON object');
  }
  const managedState = info.stateRes.exists && isPlainObject(info.stateRes.data)
    ? { ...info.stateRes.data }
    : {
        schemaVersion: 1,
        managedBy: MANAGED_BY,
        createdSettingsFile: !info.settingsRes.exists,
        createdPermsFile: !info.permsRes.exists,
      };
  let settingsMutated = false;
  if (!isPlainObject(settings.sandbox)) {
    if (managedState.hadSandbox === undefined) managedState.hadSandbox = false;
    settings.sandbox = {};
    settingsMutated = true;
  } else if (managedState.hadSandbox === undefined) {
    managedState.hadSandbox = true;
  }
  if (settings.sandbox.enabled !== true) {
    if (managedState.sandboxEnabled === undefined) {
      managedState.sandboxEnabled = settings.sandbox.enabled === undefined ? null : settings.sandbox.enabled;
    }
    settings.sandbox.enabled = true;
    settingsMutated = true;
  }
  const nextSettingsJson = `${JSON.stringify(settings, null, 2)}\n`;
  const settingsChanged = settingsMutated && (!info.settingsRes.exists || nextSettingsJson !== info.settingsRes.text);

  // 2. permissions-config.json (preserving user allow & user deny entries)
  const perms = info.permsRes.exists ? JSON.parse(info.permsRes.text) : {};
  if (perms.allow !== undefined && !Array.isArray(perms.allow)) {
    throw new ConfigFormatError('Invalid Copilot permissions-config.json.allow: expected an array');
  }
  if (perms.deny !== undefined && !Array.isArray(perms.deny)) {
    throw new ConfigFormatError('Invalid Copilot permissions-config.json.deny: expected an array');
  }
  const existingAllow = Array.isArray(perms.allow) ? perms.allow : [];
  const existingDeny = Array.isArray(perms.deny) ? [...perms.deny] : [];
  let permsMutated = !info.permsRes.exists;
  for (const rule of COPILOT_MANAGED_DENY_RULES) {
    if (!existingDeny.includes(rule)) {
      existingDeny.push(rule);
      permsMutated = true;
    }
  }
  perms.allow = existingAllow;
  perms.deny = existingDeny;
  const nextPermsJson = `${JSON.stringify(perms, null, 2)}\n`;
  const permsChanged = permsMutated && (!info.permsRes.exists || nextPermsJson !== info.permsRes.text);

  // 3. hooks/crew-flashmob.json
  let nextHooksJson = '';
  let hooksChanged = false;
  if (info.hookPaths) {
    nextHooksJson = `${JSON.stringify(buildCopilotHooksDocument(info.hookPaths, ctx.nodeBin), null, 2)}\n`;
    hooksChanged = !info.hooksRes.exists || nextHooksJson !== info.hooksRes.text;
  }

  const nextStateJson = `${JSON.stringify(managedState, null, 2)}\n`;
  const stateChanged = (settingsChanged || permsChanged) && (!info.stateRes.exists || nextStateJson !== info.stateRes.text);

  const files = [
    toDisplayPath(info.settingsFile, ctx.home),
    toDisplayPath(info.permsFile, ctx.home),
    ...(info.hookPaths ? [toDisplayPath(info.hooksFile, ctx.home)] : []),
  ];
  const changed = settingsChanged || permsChanged || hooksChanged;

  if (!changed) {
    return { id: 'copilot', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files, action: 'already optimized (sandbox + baseline permissions + hooks)' };
  }
  if (ctx.dryRun) {
    return { id: 'copilot', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files, action: 'would enable Copilot sandbox, baseline permissions & hooks/crew-flashmob.json' };
  }

  if (settingsChanged) {
    writeAtomicNoFollow(info.settingsFile, nextSettingsJson, 'Copilot settings.json', 0o600, info.stopDir);
  }
  if (permsChanged) {
    writeAtomicNoFollow(info.permsFile, nextPermsJson, 'Copilot permissions-config.json', 0o600, info.stopDir);
  }
  if (hooksChanged) {
    writeAtomicNoFollow(info.hooksFile, nextHooksJson, 'Copilot hooks/crew-flashmob.json', 0o600, info.stopDir);
  }
  if (stateChanged) {
    writeAtomicNoFollow(info.stateFile, nextStateJson, 'Copilot optimizer state', 0o600, info.stopDir);
  }

  return { id: 'copilot', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files, action: 'enabled Copilot sandbox, wrote baseline permissions & hooks/crew-flashmob.json' };
}

function resetCopilot(ctx) {
  const info = inspectCopilot(ctx);
  if (!info.detected) {
    return { id: 'copilot', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const removeHooks = info.hooksRes.exists && (!info.hooksRes.data.managedBy || info.hooksRes.data.managedBy === MANAGED_BY);
  const hasState = info.stateRes.exists && isPlainObject(info.stateRes.data);
  const managed = hasState ? info.stateRes.data : {};

  let settingsChanged = false;
  let unlinkSettings = false;
  let nextSettingsJson = '';
  if (info.settingsRes.exists && hasState) {
    const settings = JSON.parse(info.settingsRes.text);
    if (Object.prototype.hasOwnProperty.call(managed, 'sandboxEnabled') && isPlainObject(settings.sandbox)) {
      if (managed.sandboxEnabled === null) delete settings.sandbox.enabled;
      else settings.sandbox.enabled = managed.sandboxEnabled;
      if (managed.hadSandbox === false && Object.keys(settings.sandbox).length === 0) {
        delete settings.sandbox;
      }
    }
    if (managed.createdSettingsFile === true && Object.keys(settings).length === 0) {
      unlinkSettings = true;
      settingsChanged = true;
    } else {
      nextSettingsJson = `${JSON.stringify(settings, null, 2)}\n`;
      settingsChanged = nextSettingsJson !== info.settingsRes.text;
    }
  }

  let permsChanged = false;
  let unlinkPerms = false;
  let nextPermsJson = '';
  if (info.permsRes.exists && Array.isArray(info.permsRes.data.deny)) {
    const perms = JSON.parse(info.permsRes.text);
    const filteredDeny = perms.deny.filter((r) => !COPILOT_MANAGED_DENY_SET.has(r));
    if (filteredDeny.length !== perms.deny.length) {
      perms.deny = filteredDeny;
      delete perms.managedBy;
      const allowEmpty = !Array.isArray(perms.allow) || perms.allow.length === 0;
      const extraKeys = Object.keys(perms).filter((k) => k !== 'allow' && k !== 'deny');
      if (managed.createdPermsFile === true && allowEmpty && filteredDeny.length === 0 && extraKeys.length === 0) {
        unlinkPerms = true;
        permsChanged = true;
      } else {
        nextPermsJson = `${JSON.stringify(perms, null, 2)}\n`;
        permsChanged = nextPermsJson !== info.permsRes.text;
      }
    }
  }

  const changed = removeHooks || settingsChanged || permsChanged || hasState;
  const files = [];
  if (settingsChanged) files.push(toDisplayPath(info.settingsFile, ctx.home));
  if (permsChanged) files.push(toDisplayPath(info.permsFile, ctx.home));
  if (removeHooks) files.push(toDisplayPath(info.hooksFile, ctx.home));

  if (!changed) {
    return { id: 'copilot', harness: info.harness, detected: true, optimized: info.optimized, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }
  if (ctx.dryRun) {
    return { id: 'copilot', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files, action: 'would reset Copilot sandbox, permissions & hooks' };
  }

  if (removeHooks) unlinkRegularFileIfPresent(info.hooksFile, 'Copilot hooks/crew-flashmob.json', info.stopDir);
  if (settingsChanged) {
    if (unlinkSettings) unlinkRegularFileIfPresent(info.settingsFile, 'Copilot settings.json', info.stopDir);
    else writeAtomicNoFollow(info.settingsFile, nextSettingsJson, 'Copilot settings.json', 0o600, info.stopDir);
  }
  if (permsChanged) {
    if (unlinkPerms) unlinkRegularFileIfPresent(info.permsFile, 'Copilot permissions-config.json', info.stopDir);
    else writeAtomicNoFollow(info.permsFile, nextPermsJson, 'Copilot permissions-config.json', 0o600, info.stopDir);
  }
  if (hasState) {
    unlinkRegularFileIfPresent(info.stateFile, 'Copilot optimizer state', info.stopDir);
  }

  return { id: 'copilot', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files, action: 'reset Copilot sandbox, baseline permissions & hooks/crew-flashmob.json' };
}

// ---------------------------------------------------------------------------
// 5. Pi / Oh My Pi (~/.pi/agent/extensions/crew-flashmob-guard.js)
// ---------------------------------------------------------------------------

function inspectPi(ctx) {
  const piBase = path.join(ctx.home, '.pi');
  const piRoot = path.join(piBase, 'agent');
  const stopDir = resolveStopDir(piBase, ctx.home);
  const binPath = findBinaryOnPath('omp', ctx.env, ctx.home) || findBinaryOnPath('pi', ctx.env, ctx.home);
  const hasDir = lstatExists(piRoot) || lstatExists(piBase);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'pi', harness: HARNESS_LABELS.pi, detected: false, optimized: false, highValue: true, missing: [], piRoot, stopDir };
  }

  assertNoAncestorSymlinks(piRoot, 'Pi agent root', stopDir);
  const rootSt = assertNotSymlinkIfExists(piRoot, 'Pi agent root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Pi agent root: must be a directory (${piRoot})`);
  }

  const extDir = path.join(piRoot, 'extensions');
  const guardFile = path.join(extDir, 'crew-flashmob-guard.js');
  assertNoAncestorSymlinks(extDir, 'Pi extensions dir', stopDir);
  const extSt = assertNotSymlinkIfExists(extDir, 'Pi extensions dir');
  if (extSt && !extSt.isDirectory()) {
    throw new Error(`Invalid Pi extensions dir: must be a directory (${extDir})`);
  }

  const guardRes = readOptionalTextSafe(guardFile, 'Pi crew-flashmob-guard.js', stopDir);
  const missing = guardRes.exists ? [] : ['in-process-guard'];

  return {
    id: 'pi',
    harness: HARNESS_LABELS.pi,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    piRoot,
    stopDir,
    extDir,
    guardFile,
    guardRes,
  };
}

function optimizePi(ctx) {
  const info = inspectPi(ctx);
  if (!info.detected) {
    return { id: 'pi', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const srcGuardPath = path.join(ROOT, 'hooks', 'pi-crew-guard.js');
  const srcText = readRegularFileBounded(srcGuardPath, MAX_CONFIG_BYTES, 'hooks/pi-crew-guard.js', ROOT);
  const disp = toDisplayPath(info.guardFile, ctx.home);
  const changed = !info.guardRes.exists || info.guardRes.text !== srcText;

  if (!changed) {
    return { id: 'pi', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files: [disp], action: `already optimized (${disp})` };
  }
  if (ctx.dryRun) {
    return { id: 'pi', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files: [disp], action: `would install in-process guard -> ${disp}` };
  }

  writeAtomicNoFollow(info.guardFile, srcText, 'Pi crew-flashmob-guard.js', 0o600, info.stopDir);
  return { id: 'pi', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files: [disp], action: `installed in-process guard -> ${disp}` };
}

function resetPi(ctx) {
  const info = inspectPi(ctx);
  if (!info.detected) {
    return { id: 'pi', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }
  const disp = toDisplayPath(info.guardFile, ctx.home);
  if (!info.guardRes.exists) {
    return { id: 'pi', harness: info.harness, detected: true, optimized: false, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }
  if (ctx.dryRun) {
    return { id: 'pi', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files: [disp], action: `would remove ${disp}` };
  }

  unlinkRegularFileIfPresent(info.guardFile, 'Pi crew-flashmob-guard.js', info.stopDir);
  return { id: 'pi', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files: [disp], action: `removed ${disp}` };
}

// ---------------------------------------------------------------------------
// 6. Cursor (~/.cursor/cli-config.json)
// ---------------------------------------------------------------------------

function buildCursorCliConfig() {
  return {
    version: 1,
    managedBy: MANAGED_BY,
    permissions: {
      allow: [
        'Read(**)',
        'Grep(**)',
        'Glob(**)',
        'LS(**)',
        'Shell(ls:*)',
        'Shell(cat:*)',
        'Shell(head:*)',
        'Shell(tail:*)',
        'Shell(wc:*)',
        'Shell(rg:*)',
        'Shell(grep:*)',
        'Shell(find:*)',
        'Shell(git status:*)',
        'Shell(git diff:*)',
        'Shell(git log:*)',
        'Shell(git show:*)',
        'Shell(git rev-parse:*)',
        'Shell(node --test:*)',
        'Shell(npm test:*)',
        'Shell(npm run test:*)',
        'Shell(npx --no-install:*)',
        'Shell(cargo test:*)',
        'Shell(pytest:*)',
        'Shell(go test:*)',
      ],
      deny: [
        'Shell(*--no-verify*)',
        'Shell(rm -rf /:*)',
        'Shell(rm -rf ~:*)',
        'Shell(git push --force:*)',
        'Shell(git reset --hard:*)',
        ...REMOTE_PIPE_DENY_GLOBS.map((g) => `Shell(${g})`),
        'Write(.crew.json)',
        'Write(.ai-audit/**)',
        'Shell(*.crew.json*)',
        'Shell(*.ai-audit*)',
      ],
    },
  };
}

function hasManagedCursorCliConfig(env = process.env, options = {}) {
  const { home, env: effEnv } = resolveEffectiveContext({ env, home: options && options.home });
  const cursorRoot = resolveEnvDirOverride(effEnv, 'CURSOR_CONFIG_DIR', path.join(home, '.cursor'));
  const stopDir = resolveStopDir(cursorRoot, home);
  const cfgPath = path.join(cursorRoot, 'cli-config.json');
  try {
    const res = readOptionalJsonObjectSafe(cfgPath, 'Cursor cli-config.json', stopDir);
    return Boolean(res.exists && res.data && res.data.managedBy === MANAGED_BY);
  } catch {
    return false;
  }
}

function inspectCursor(ctx) {
  const cursorRoot = resolveEnvDirOverride(ctx.env, 'CURSOR_CONFIG_DIR', path.join(ctx.home, '.cursor'));
  const stopDir = resolveStopDir(cursorRoot, ctx.home);
  const binPath = findBinaryOnPath('cursor-agent', ctx.env, ctx.home);
  const hasDir = lstatExists(cursorRoot);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'cursor', harness: HARNESS_LABELS.cursor, detected: false, optimized: false, highValue: true, missing: [], cursorRoot, stopDir };
  }

  assertNoAncestorSymlinks(cursorRoot, 'Cursor root', stopDir);
  const rootSt = assertNotSymlinkIfExists(cursorRoot, 'Cursor root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Cursor root: must be a directory (${cursorRoot})`);
  }

  const cliConfigFile = path.join(cursorRoot, 'cli-config.json');
  const cfgRes = readOptionalJsonObjectSafe(cliConfigFile, 'Cursor cli-config.json', stopDir);
  const isCrewManaged = cfgRes.exists && cfgRes.data.managedBy === MANAGED_BY;
  const isCustomConfig = cfgRes.exists && !isCrewManaged;
  const missing = cfgRes.exists ? [] : ['cli-config-allowlist'];

  return {
    id: 'cursor',
    harness: HARNESS_LABELS.cursor,
    detected: true,
    optimized: isCrewManaged || isCustomConfig,
    customConfigPreserved: isCustomConfig,
    highValue: true,
    missing,
    cursorRoot,
    stopDir,
    cliConfigFile,
    cfgRes,
  };
}

function optimizeCursor(ctx) {
  const info = inspectCursor(ctx);
  if (!info.detected) {
    return { id: 'cursor', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const disp = toDisplayPath(info.cliConfigFile, ctx.home);
  if (info.customConfigPreserved && !ctx.force) {
    return {
      id: 'cursor',
      harness: info.harness,
      detected: true,
      optimized: true,
      changed: false,
      preservedCustomConfig: true,
      status: 'preserved',
      files: [disp],
      action: `preserved custom ${disp} (pass --force to overwrite)`,
    };
  }

  const desiredJson = `${JSON.stringify(buildCursorCliConfig(), null, 2)}\n`;
  const changed = !info.cfgRes.exists || info.cfgRes.text !== desiredJson;
  if (!changed) {
    return { id: 'cursor', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files: [disp], action: `already optimized (${disp})` };
  }
  if (ctx.dryRun) {
    return { id: 'cursor', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files: [disp], action: `would write scoped CLI allow-list -> ${disp}` };
  }

  writeAtomicNoFollow(info.cliConfigFile, desiredJson, 'Cursor cli-config.json', 0o600, info.stopDir);
  return { id: 'cursor', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files: [disp], action: `wrote scoped CLI allow-list -> ${disp}` };
}

function resetCursor(ctx) {
  const info = inspectCursor(ctx);
  if (!info.detected) {
    return { id: 'cursor', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }
  const disp = toDisplayPath(info.cliConfigFile, ctx.home);
  if (!info.cfgRes.exists) {
    return { id: 'cursor', harness: info.harness, detected: true, optimized: false, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }
  if (info.customConfigPreserved) {
    return {
      id: 'cursor',
      harness: info.harness,
      detected: true,
      optimized: true,
      changed: false,
      preservedCustomConfig: true,
      status: 'preserved',
      files: [disp],
      action: `preserved non-Crew custom ${disp}`,
    };
  }
  if (ctx.dryRun) {
    return { id: 'cursor', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files: [disp], action: `would remove ${disp}` };
  }

  unlinkRegularFileIfPresent(info.cliConfigFile, 'Cursor cli-config.json', info.stopDir);
  return { id: 'cursor', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files: [disp], action: `removed ${disp}` };
}

// ---------------------------------------------------------------------------
// 7. Grok CLI (~/.grok/config.toml + Option A primary /<persona> command stubs)
// ---------------------------------------------------------------------------

const GROK_DESIRED_SECTIONS = Object.freeze([
  Object.freeze({
    section: 'worktree',
    entries: Object.freeze([['isolation', 'true']]),
  }),
  Object.freeze({
    section: 'memory',
    entries: Object.freeze([['project_hints', 'true']]),
  }),
]);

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

function discoverGrokInstalledPrimaryPersonaSkills(grokRoot, home, stopDir) {
  const found = new Map();
  const installedPluginsDir = path.join(grokRoot, 'installed-plugins');
  if (lstatExists(installedPluginsDir)) {
    assertNoAncestorSymlinks(installedPluginsDir, 'Grok installed-plugins dir', stopDir);
    const st = assertNotSymlinkIfExists(installedPluginsDir, 'Grok installed-plugins dir');
    if (st && st.isDirectory()) {
      for (const personaId of KNOWN_PERSONAS) {
        for (const folder of [`${personaId}-local`, personaId]) {
          const skillDir = path.join(installedPluginsDir, folder, 'skills', personaId);
          const skillMd = path.join(skillDir, 'SKILL.md');
          try {
            assertNoAncestorSymlinks(skillMd, `Grok ${personaId} SKILL.md`, stopDir);
            const mdSt = assertNotSymlinkIfExists(skillMd, `Grok ${personaId} SKILL.md`);
            if (mdSt && mdSt.isFile()) {
              found.set(personaId, skillDir);
              break;
            }
          } catch (err) {
            if (isSymlinkError(err)) throw err;
          }
        }
      }
    }
  }

  // Fallback: check ~/.claude/plugins/cache/<persona>/<persona>/<ver>/skills/<persona>
  const claudeCacheRoot = path.join(home, '.claude', 'plugins', 'cache');
  const claudeStop = resolveStopDir(claudeCacheRoot, home);
  if (lstatExists(claudeCacheRoot)) {
    try {
      assertNoAncestorSymlinks(claudeCacheRoot, 'Claude cache dir', claudeStop);
      const cacheSt = assertNotSymlinkIfExists(claudeCacheRoot, 'Claude cache dir');
      if (cacheSt && cacheSt.isDirectory()) {
        for (const personaId of KNOWN_PERSONAS) {
          if (found.has(personaId)) continue;
          const verParent = path.join(claudeCacheRoot, personaId, personaId);
          if (!lstatExists(verParent)) continue;
          assertNoAncestorSymlinks(verParent, `Claude ${personaId} cache`, claudeStop);
          const vpSt = assertNotSymlinkIfExists(verParent, `Claude ${personaId} cache`);
          if (!vpSt || !vpSt.isDirectory()) continue;
          for (const ver of fs.readdirSync(verParent).sort(compareSemverDesc)) {
            const skillDir = path.join(verParent, ver, 'skills', personaId);
            const skillMd = path.join(skillDir, 'SKILL.md');
            assertNoAncestorSymlinks(skillMd, `Claude ${personaId} SKILL.md`, claudeStop);
            const mdSt = assertNotSymlinkIfExists(skillMd, `Claude ${personaId} SKILL.md`);
            if (mdSt && mdSt.isFile()) {
              found.set(personaId, skillDir);
              break;
            }
          }
        }
      }
    } catch (err) {
      if (isSymlinkError(err)) throw err;
    }
  }

  return found;
}

function copySkillDirAtomicNoOpenAiYaml(srcDir, dstDir, label, stopDir) {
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

function inspectGrok(ctx) {
  const grokRoot = path.join(ctx.home, '.grok');
  const stopDir = resolveStopDir(grokRoot, ctx.home);
  const binPath = findBinaryOnPath('grok', ctx.env, ctx.home);
  const hasDir = lstatExists(grokRoot);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'grok', harness: HARNESS_LABELS.grok, detected: false, optimized: false, highValue: true, missing: [], grokRoot, stopDir };
  }

  assertNoAncestorSymlinks(grokRoot, 'Grok root', stopDir);
  const rootSt = assertNotSymlinkIfExists(grokRoot, 'Grok root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Grok root: must be a directory (${grokRoot})`);
  }

  const configFile = path.join(grokRoot, 'config.toml');
  const raw = readOptionalTextSafe(configFile, 'Grok config.toml', stopDir);
  const { sections } = collectTomlSections(raw.text);

  const missing = [];
  const wt = sections.get('worktree');
  const mem = sections.get('memory');
  if (!wt || wt.keys.get('isolation') !== 'true') {
    missing.push('worktree-isolation');
  }
  if (!mem || mem.keys.get('project_hints') !== 'true') {
    missing.push('memory-hints');
  }

  const primarySkills = discoverGrokInstalledPrimaryPersonaSkills(grokRoot, ctx.home, stopDir);
  const skillsRoot = path.join(grokRoot, 'skills');
  assertNoAncestorSymlinks(skillsRoot, 'Grok skills dir', stopDir);
  const skillsRootSt = assertNotSymlinkIfExists(skillsRoot, 'Grok skills dir');
  if (skillsRootSt && !skillsRootSt.isDirectory()) {
    throw new Error(`Invalid Grok skills dir: must be a directory (${skillsRoot})`);
  }
  if (skillsRootSt) {
    readOptionalJsonObjectSafe(
      path.join(skillsRoot, MANAGED_SKILLS_MANIFEST_FILE),
      'Grok managed skills manifest',
      stopDir
    );
  }
  for (const slug of primarySkills.keys()) {
    const mirroredMd = path.join(skillsRoot, slug, 'SKILL.md');
    assertNoAncestorSymlinks(mirroredMd, `Grok mirrored ${slug} SKILL.md`, stopDir);
    const mdSt = assertNotSymlinkIfExists(mirroredMd, `Grok mirrored ${slug} SKILL.md`);
    if (!mdSt || !mdSt.isFile()) {
      if (!missing.includes('persona-commands')) missing.push('persona-commands');
      break;
    }
  }

  return {
    id: 'grok',
    harness: HARNESS_LABELS.grok,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    grokRoot,
    stopDir,
    configFile,
    raw,
    primarySkills,
    skillsRoot,
  };
}

function optimizeGrok(ctx) {
  const info = inspectGrok(ctx);
  if (!info.detected) {
    return { id: 'grok', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const nextToml = upsertMarkedTomlSections(info.raw.text, GROK_DESIRED_SECTIONS);
  const tomlChanged = !info.raw.exists || nextToml !== info.raw.text;
  const disp = toDisplayPath(info.configFile, ctx.home);

  const manifestFile = path.join(info.skillsRoot, MANAGED_SKILLS_MANIFEST_FILE);
  let prevSlugs = [];
  if (lstatExists(info.skillsRoot)) {
    assertNoAncestorSymlinks(info.skillsRoot, 'Grok skills dir', info.stopDir);
    const skSt = assertNotSymlinkIfExists(info.skillsRoot, 'Grok skills dir');
    if (skSt && !skSt.isDirectory()) {
      throw new Error(`Invalid Grok skills dir: must be a directory (${info.skillsRoot})`);
    }
    const prevManifest = readOptionalJsonObjectSafe(manifestFile, 'Grok managed skills manifest', info.stopDir);
    if (prevManifest.exists && Array.isArray(prevManifest.data.managedSlugs)) {
      prevSlugs = prevManifest.data.managedSlugs.filter((s) => typeof s === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(s));
    }
  }

  const desiredSlugs = [...info.primarySkills.keys()].sort();
  let skillsChanged = false;
  for (const slug of desiredSlugs) {
    const dstMd = path.join(info.skillsRoot, slug, 'SKILL.md');
    const srcMd = path.join(info.primarySkills.get(slug), 'SKILL.md');
    if (!lstatExists(dstMd)) {
      skillsChanged = true;
      break;
    }
    const dstText = readRegularFileBounded(dstMd, MAX_CONFIG_BYTES, `Grok mirrored ${slug} SKILL.md`, info.stopDir);
    const srcText = readRegularFileBounded(srcMd, MAX_CONFIG_BYTES, `source ${slug} SKILL.md`, info.stopDir);
    if (dstText !== srcText) {
      skillsChanged = true;
      break;
    }
  }
  const toPrune = prevSlugs.filter((s) => !info.primarySkills.has(s));
  if (toPrune.length > 0) skillsChanged = true;

  const changed = tomlChanged || skillsChanged;
  const files = [disp];
  if (desiredSlugs.length > 0 || toPrune.length > 0) {
    files.push(toDisplayPath(info.skillsRoot, ctx.home));
  }

  if (!changed) {
    return { id: 'grok', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files, action: `already optimized (${disp})` };
  }
  if (ctx.dryRun) {
    const stubNote = desiredSlugs.length > 0 ? ` + mirror ${desiredSlugs.length} /<persona> command stub(s)` : '';
    return { id: 'grok', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files, action: `would upsert worktree/memory hints in ${disp}${stubNote}` };
  }

  if (tomlChanged) {
    writeAtomicNoFollow(info.configFile, nextToml, 'Grok config.toml', 0o600, info.stopDir);
  }

  if (desiredSlugs.length > 0 || prevSlugs.length > 0) {
    assertNoAncestorSymlinks(info.skillsRoot, 'Grok skills dir', info.stopDir);
    fs.mkdirSync(info.skillsRoot, { recursive: true });
    for (const slug of toPrune) {
      const dst = path.join(info.skillsRoot, slug);
      const st = assertNoSymlinksInTree(dst, `Grok managed skill ${slug}`);
      if (st && st.isDirectory()) fs.rmSync(dst, { recursive: true, force: true });
    }
    for (const slug of desiredSlugs) {
      copySkillDirAtomicNoOpenAiYaml(
        info.primarySkills.get(slug),
        path.join(info.skillsRoot, slug),
        `Grok managed skill ${slug}`,
        info.stopDir
      );
    }
    if (desiredSlugs.length > 0) {
      const manifestDoc = {
        schemaVersion: 1,
        managedBy: MANAGED_BY,
        personaCommands: 'primary',
        managedSlugs: desiredSlugs,
      };
      writeAtomicNoFollow(manifestFile, `${JSON.stringify(manifestDoc, null, 2)}\n`, 'Grok managed skills manifest', 0o600, info.stopDir);
    } else {
      unlinkRegularFileIfPresent(manifestFile, 'Grok managed skills manifest', info.stopDir);
    }
  }

  const stubNote = desiredSlugs.length > 0 ? ` + mirrored ${desiredSlugs.length} /<persona> command stub(s)` : '';
  return { id: 'grok', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files, action: `upserted worktree/memory block in ${disp}${stubNote}` };
}

function resetGrok(ctx) {
  const info = inspectGrok(ctx);
  if (!info.detected) {
    return { id: 'grok', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const disp = toDisplayPath(info.configFile, ctx.home);
  let tomlChanged = false;
  let strippedToml = '';
  if (info.raw.exists) {
    strippedToml = stripMarkedTomlBlocksAndInline(info.raw.text);
    tomlChanged = strippedToml !== info.raw.text.replace(/\r\n/g, '\n');
  }

  const manifestFile = path.join(info.skillsRoot, MANAGED_SKILLS_MANIFEST_FILE);
  let managedSlugs = [];
  let hasManifest = false;
  if (lstatExists(info.skillsRoot)) {
    assertNoAncestorSymlinks(info.skillsRoot, 'Grok skills dir', info.stopDir);
    const skSt = assertNotSymlinkIfExists(info.skillsRoot, 'Grok skills dir');
    if (skSt && !skSt.isDirectory()) {
      throw new Error(`Invalid Grok skills dir: must be a directory (${info.skillsRoot})`);
    }
    const prevManifest = readOptionalJsonObjectSafe(manifestFile, 'Grok managed skills manifest', info.stopDir);
    if (prevManifest.exists && prevManifest.data.managedBy === MANAGED_BY) {
      hasManifest = true;
      if (Array.isArray(prevManifest.data.managedSlugs)) {
        managedSlugs = prevManifest.data.managedSlugs.filter((s) => typeof s === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(s));
      }
    }
  }

  const changed = tomlChanged || hasManifest;
  const files = [];
  if (tomlChanged) files.push(disp);
  if (hasManifest) files.push(toDisplayPath(info.skillsRoot, ctx.home));

  if (!changed) {
    return { id: 'grok', harness: info.harness, detected: true, optimized: info.optimized, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }
  if (ctx.dryRun) {
    return { id: 'grok', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files, action: `would strip Crew block from ${disp}` };
  }

  if (tomlChanged) {
    writeAtomicNoFollow(info.configFile, strippedToml, 'Grok config.toml', 0o600, info.stopDir);
  }
  if (hasManifest) {
    for (const slug of managedSlugs) {
      const dst = path.join(info.skillsRoot, slug);
      const st = assertNoSymlinksInTree(dst, `Grok managed skill ${slug}`);
      if (st && st.isDirectory()) fs.rmSync(dst, { recursive: true, force: true });
    }
    unlinkRegularFileIfPresent(manifestFile, 'Grok managed skills manifest', info.stopDir);
  }

  return { id: 'grok', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files, action: `stripped Crew optimization block from ${disp}` };
}

// ---------------------------------------------------------------------------
// 8. Claude Code (~/.claude/settings.json + profiles)
// ---------------------------------------------------------------------------

function discoverClaudeRootsForOptimizer(home, env, binPath, forceDetect) {
  const explicit = env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : '';
  if (explicit) {
    const root = path.resolve(explicit);
    return lstatExists(root) || binPath || forceDetect ? [root] : [];
  }

  const roots = [];
  const defaultRoot = path.join(home, '.claude');
  if (lstatExists(defaultRoot) || binPath || forceDetect) {
    roots.push(defaultRoot);
  }

  try {
    const homeSt = fs.lstatSync(home);
    if (!homeSt.isSymbolicLink() && homeSt.isDirectory()) {
      for (const name of fs.readdirSync(home).sort()) {
        if (!/^\.claude-[A-Za-z0-9._-]+$/.test(name)) continue;
        const candidate = path.join(home, name);
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (
          lstatExists(path.join(candidate, 'settings.json')) ||
          lstatExists(path.join(candidate, '.claude.json')) ||
          lstatExists(path.join(candidate, 'plugins'))
        ) {
          roots.push(candidate);
        }
      }
    }
  } catch {
    // Ignore unreadable home dir
  }

  return roots;
}

function inspectClaude(ctx) {
  const binPath = findBinaryOnPath('claude', ctx.env, ctx.home);
  const roots = discoverClaudeRootsForOptimizer(ctx.home, ctx.env, binPath, ctx.forceDetect);
  if (roots.length === 0) {
    return { id: 'claude', harness: HARNESS_LABELS.claude, detected: false, optimized: false, highValue: true, missing: [], roots: [] };
  }

  const rootInfos = [];
  const missingSet = new Set();
  for (const claudeRoot of roots) {
    const stopDir = resolveStopDir(claudeRoot, ctx.home);
    assertNoAncestorSymlinks(claudeRoot, 'Claude config root', stopDir);
    const rootSt = assertNotSymlinkIfExists(claudeRoot, 'Claude config root');
    if (rootSt && !rootSt.isDirectory()) {
      throw new Error(`Invalid Claude config root: must be a directory (${claudeRoot})`);
    }
    const settingsFile = path.join(claudeRoot, 'settings.json');
    const stateFile = path.join(claudeRoot, OPT_STATE_SIDEFILE);
    const settingsRes = readOptionalJsonObjectSafe(settingsFile, 'Claude settings.json', stopDir);
    const stateRes = readOptionalJsonObjectSafe(stateFile, 'Claude optimizer state', stopDir);
    const data = settingsRes.data || {};
    const sandboxOk = isPlainObject(data.sandbox) && data.sandbox.enabled === true;
    if (!sandboxOk) missingSet.add('sandbox');
    rootInfos.push({ claudeRoot, stopDir, settingsFile, stateFile, settingsRes, stateRes });
  }

  const missing = [...missingSet];
  return {
    id: 'claude',
    harness: HARNESS_LABELS.claude,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    roots: rootInfos,
  };
}

function optimizeClaude(ctx) {
  const info = inspectClaude(ctx);
  if (!info.detected) {
    return { id: 'claude', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  let anyChanged = false;
  const files = [];
  const writes = [];

  for (const r of info.roots) {
    const settings = r.settingsRes.exists ? JSON.parse(r.settingsRes.text) : {};
    if (settings.sandbox !== undefined && !isPlainObject(settings.sandbox)) {
      throw new ConfigFormatError('Invalid Claude settings.json.sandbox: expected a JSON object');
    }
    if (settings.permissions !== undefined && !isPlainObject(settings.permissions)) {
      throw new ConfigFormatError('Invalid Claude settings.json.permissions: expected a JSON object');
    }

    const managed = r.stateRes.exists && isPlainObject(r.stateRes.data)
      ? { ...r.stateRes.data }
      : { schemaVersion: 1, managedBy: MANAGED_BY, createdFile: !r.settingsRes.exists };
    let mutated = false;

    if (!isPlainObject(settings.sandbox)) {
      if (managed.hadSandbox === undefined) managed.hadSandbox = false;
      settings.sandbox = {};
      mutated = true;
    } else if (managed.hadSandbox === undefined) {
      managed.hadSandbox = true;
    }

    if (settings.sandbox.enabled !== true) {
      if (managed.sandboxEnabled === undefined) {
        managed.sandboxEnabled = settings.sandbox.enabled === undefined ? null : settings.sandbox.enabled;
      }
      settings.sandbox.enabled = true;
      mutated = true;
    }

    // NEVER silently override permissions.defaultMode unless options.claudeAutoMode === true
    if (ctx.claudeAutoMode === true) {
      if (!isPlainObject(settings.permissions)) {
        if (managed.hadPermissions === undefined) managed.hadPermissions = false;
        settings.permissions = {};
        mutated = true;
      } else if (managed.hadPermissions === undefined) {
        managed.hadPermissions = true;
      }
      if (settings.permissions.defaultMode !== 'auto') {
        if (managed.permissionsDefaultMode === undefined) {
          managed.permissionsDefaultMode =
            settings.permissions.defaultMode === undefined ? null : settings.permissions.defaultMode;
        }
        settings.permissions.defaultMode = 'auto';
        mutated = true;
      }
    }

    const nextJson = `${JSON.stringify(settings, null, 2)}\n`;
    const changed = mutated && (!r.settingsRes.exists || nextJson !== r.settingsRes.text);
    const nextStateJson = `${JSON.stringify(managed, null, 2)}\n`;
    const stateChanged = mutated && (!r.stateRes.exists || nextStateJson !== r.stateRes.text);
    const disp = toDisplayPath(r.settingsFile, ctx.home);
    files.push(disp);
    if (changed || stateChanged) {
      if (changed) anyChanged = true;
      writes.push({
        file: r.settingsFile,
        json: nextJson,
        writeSettings: changed,
        stateFile: r.stateFile,
        stateJson: nextStateJson,
        writeState: stateChanged,
        stopDir: r.stopDir,
      });
    }
  }

  const modeNote = ctx.claudeAutoMode === true ? 'sandbox.enabled + permissions.defaultMode="auto"' : 'sandbox.enabled (defaultMode untouched)';
  if (!anyChanged) {
    return { id: 'claude', harness: info.harness, detected: true, optimized: true, changed: false, status: 'unchanged', files, action: `already optimized (${modeNote})` };
  }
  if (ctx.dryRun) {
    return { id: 'claude', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-optimize', files, action: `would set ${modeNote}` };
  }

  for (const w of writes) {
    if (w.writeSettings) {
      writeAtomicNoFollow(w.file, w.json, 'Claude settings.json', 0o600, w.stopDir);
    }
    if (w.writeState) {
      writeAtomicNoFollow(w.stateFile, w.stateJson, 'Claude optimizer state', 0o600, w.stopDir);
    }
  }
  return { id: 'claude', harness: info.harness, detected: true, optimized: true, changed: true, status: 'optimized', files, action: `configured ${modeNote}` };
}

function resetClaude(ctx) {
  const info = inspectClaude(ctx);
  if (!info.detected) {
    return { id: 'claude', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  let anyChanged = false;
  const files = [];
  const ops = [];

  for (const r of info.roots) {
    const hasState = r.stateRes.exists && isPlainObject(r.stateRes.data);
    if (!hasState) continue;

    const managed = r.stateRes.data;
    const disp = toDisplayPath(r.settingsFile, ctx.home);

    if (r.settingsRes.exists) {
      const settings = JSON.parse(r.settingsRes.text);
      if (Object.prototype.hasOwnProperty.call(managed, 'sandboxEnabled') && isPlainObject(settings.sandbox)) {
        if (managed.sandboxEnabled === null) delete settings.sandbox.enabled;
        else settings.sandbox.enabled = managed.sandboxEnabled;
        if (managed.hadSandbox === false && Object.keys(settings.sandbox).length === 0) {
          delete settings.sandbox;
        }
      }

      if (Object.prototype.hasOwnProperty.call(managed, 'permissionsDefaultMode') && isPlainObject(settings.permissions)) {
        if (managed.permissionsDefaultMode === null) delete settings.permissions.defaultMode;
        else settings.permissions.defaultMode = managed.permissionsDefaultMode;
        if (managed.hadPermissions === false && Object.keys(settings.permissions).length === 0) {
          delete settings.permissions;
        }
      }

      if (managed.createdFile === true && Object.keys(settings).length === 0) {
        anyChanged = true;
        files.push(disp);
        ops.push({ unlink: true, file: r.settingsFile, stateFile: r.stateFile, stopDir: r.stopDir });
      } else {
        const nextJson = `${JSON.stringify(settings, null, 2)}\n`;
        const settingsDiff = nextJson !== r.settingsRes.text;
        anyChanged = true;
        if (settingsDiff) files.push(disp);
        ops.push({ unlink: false, writeSettings: settingsDiff, file: r.settingsFile, json: nextJson, stateFile: r.stateFile, stopDir: r.stopDir });
      }
    } else {
      anyChanged = true;
      ops.push({ unlink: false, writeSettings: false, file: r.settingsFile, json: '', stateFile: r.stateFile, stopDir: r.stopDir });
    }
  }

  if (!anyChanged) {
    return { id: 'claude', harness: info.harness, detected: true, optimized: info.optimized, changed: false, status: 'unchanged', files: [], action: 'nothing to reset' };
  }
  if (ctx.dryRun) {
    return { id: 'claude', harness: info.harness, detected: true, optimized: false, changed: true, status: 'would-reset', files, action: 'would restore Claude settings.json defaults' };
  }

  for (const op of ops) {
    if (op.unlink) unlinkRegularFileIfPresent(op.file, 'Claude settings.json', op.stopDir);
    else if (op.writeSettings) writeAtomicNoFollow(op.file, op.json, 'Claude settings.json', 0o600, op.stopDir);
    unlinkRegularFileIfPresent(op.stateFile, 'Claude optimizer state', op.stopDir);
  }
  return { id: 'claude', harness: info.harness, detected: true, optimized: false, changed: true, status: 'reset', files, action: 'restored Claude settings.json defaults' };
}

// ---------------------------------------------------------------------------
// 9. Antigravity CLI (~/.gemini/config/plugins/ — strictly 1x skills verification)
// ---------------------------------------------------------------------------

function inspectAntigravity(ctx) {
  const agyConfigDir = path.join(ctx.home, '.gemini', 'config');
  const agyPluginsRoot = path.join(agyConfigDir, 'plugins');
  const stopDir = resolveStopDir(agyPluginsRoot, ctx.home);
  const binPath = findBinaryOnPath('agy', ctx.env, ctx.home);
  let hasConfigSymlink = false;
  try {
    hasConfigSymlink = fs.lstatSync(agyConfigDir).isSymbolicLink();
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const hasDir = hasConfigSymlink || lstatExists(agyPluginsRoot);
  const detected = Boolean(binPath || hasDir || ctx.forceDetect);
  if (!detected) {
    return { id: 'antigravity', harness: HARNESS_LABELS.antigravity, detected: false, optimized: false, highValue: true, missing: [], agyPluginsRoot, stopDir };
  }

  assertNoAncestorSymlinks(agyPluginsRoot, 'Antigravity plugins root', stopDir);
  const rootSt = assertNotSymlinkIfExists(agyPluginsRoot, 'Antigravity plugins root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid Antigravity plugins root: must be a directory (${agyPluginsRoot})`);
  }

  const agentsDriftPlugins = [];
  let agentsDisabledCount = 0;
  const crewPluginIds = ['crew-flashmob', ...KNOWN_PERSONAS];

  if (rootSt) {
    for (const pluginId of crewPluginIds) {
      const pluginDir = path.join(agyPluginsRoot, pluginId);
      if (!lstatExists(pluginDir)) continue;
      assertNoAncestorSymlinks(pluginDir, `Antigravity plugin ${pluginId}`, stopDir);
      const pSt = assertNotSymlinkIfExists(pluginDir, `Antigravity plugin ${pluginId}`);
      if (!pSt || !pSt.isDirectory()) continue;

      const agentsDir = path.join(pluginDir, 'agents');
      const agentsSt = assertNotSymlinkIfExists(agentsDir, `Antigravity ${pluginId} agents dir`);
      if (agentsSt) {
        agentsDriftPlugins.push(pluginId);
      }
      const disabledDir = path.join(pluginDir, 'agents.disabled');
      const disabledSt = assertNotSymlinkIfExists(disabledDir, `Antigravity ${pluginId} agents.disabled dir`);
      if (disabledSt && disabledSt.isDirectory()) {
        agentsDisabledCount += 1;
      }
    }
  }

  const deprecatedWorkflows = [];
  for (const wfDir of [
    path.join(ctx.home, '.gemini', 'antigravity', 'global_workflows'),
    path.join(ctx.home, '.gemini', 'config', 'workflows'),
  ]) {
    if (!lstatExists(wfDir)) continue;
    assertNoAncestorSymlinks(wfDir, 'Antigravity global workflows dir', stopDir);
    const wfSt = assertNotSymlinkIfExists(wfDir, 'Antigravity global workflows dir');
    if (wfSt && wfSt.isDirectory()) {
      for (const entry of fs.readdirSync(wfDir).sort()) {
        const lower = entry.toLowerCase();
        if (lower.startsWith('crew') || KNOWN_PERSONAS.some((p) => lower.startsWith(p))) {
          assertNotSymlinkIfExists(path.join(wfDir, entry), `Antigravity workflow ${entry}`);
          deprecatedWorkflows.push(entry);
        }
      }
    }
  }

  const rawEnvMode = ctx.env && typeof ctx.env.CREW_ANTIGRAVITY_MODE === 'string'
    ? ctx.env.CREW_ANTIGRAVITY_MODE.trim().toLowerCase()
    : '';
  const envForces4x = Boolean(rawEnvMode && ANTIGRAVITY_4X_ENV_VALUES.has(rawEnvMode));

  const missing = [];
  if (agentsDriftPlugins.length > 0 || envForces4x) {
    missing.push('1x-skills-mode');
  }
  if (deprecatedWorkflows.length > 0) {
    missing.push('deprecated-workflows');
  }

  return {
    id: 'antigravity',
    harness: HARNESS_LABELS.antigravity,
    detected: true,
    optimized: missing.length === 0,
    highValue: true,
    missing,
    mode: missing.length === 0 ? '1x-skills' : '4x-drift',
    agentsDisabledCount,
    agentsDriftPlugins,
    deprecatedWorkflows,
    agyPluginsRoot,
    stopDir,
  };
}

function optimizeAntigravity(ctx) {
  const info = inspectAntigravity(ctx);
  if (!info.detected) {
    return { id: 'antigravity', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }

  const disp = toDisplayPath(info.agyPluginsRoot, ctx.home);
  if (info.optimized) {
    return {
      id: 'antigravity',
      harness: info.harness,
      detected: true,
      optimized: true,
      changed: false,
      mode: '1x-skills',
      agentsDisabledCount: info.agentsDisabledCount,
      status: 'verified',
      files: [disp],
      action: `verified 1x skills mode (0 agents/ drift, ${info.agentsDisabledCount} agents.disabled/, 0 deprecated workflows)`,
    };
  }

  const issues = [];
  if (info.agentsDriftPlugins.length > 0) {
    issues.push(`4x agents/ drift in ${info.agentsDriftPlugins.join(', ')} (fix: --antigravity-mode=skills)`);
  } else if (info.missing.includes('1x-skills-mode')) {
    issues.push('CREW_ANTIGRAVITY_MODE requests 4x agents');
  }
  if (info.deprecatedWorkflows.length > 0) {
    issues.push(`${info.deprecatedWorkflows.length} deprecated global workflow(s)`);
  }

  return {
    id: 'antigravity',
    harness: info.harness,
    detected: true,
    optimized: false,
    changed: false,
    mode: info.mode,
    agentsDriftPlugins: info.agentsDriftPlugins,
    deprecatedWorkflows: info.deprecatedWorkflows,
    status: 'drift-detected',
    files: [disp],
    action: `verified without mutating into 4x mode: ${issues.join('; ')}`,
  };
}

function resetAntigravity(ctx) {
  const info = inspectAntigravity(ctx);
  if (!info.detected) {
    return { id: 'antigravity', harness: info.harness, detected: false, optimized: false, changed: false, status: 'skipped', files: [], action: 'skipped (not installed)' };
  }
  const disp = toDisplayPath(info.agyPluginsRoot, ctx.home);
  return {
    id: 'antigravity',
    harness: info.harness,
    detected: true,
    optimized: info.optimized,
    changed: false,
    mode: info.mode,
    status: 'verified',
    files: [disp],
    action: 'kept 1x skills mode intact (never reverts to 4x agents)',
  };
}

// ---------------------------------------------------------------------------
// Handler Dispatch Table & Public Orchestration APIs
// ---------------------------------------------------------------------------

const HARNESS_HANDLERS = Object.freeze({
  codex: { inspect: inspectCodex, optimize: optimizeCodex, reset: resetCodex },
  gemini: { inspect: inspectGemini, optimize: optimizeGemini, reset: resetGemini },
  opencode: { inspect: inspectOpenCode, optimize: optimizeOpenCode, reset: resetOpenCode },
  copilot: { inspect: inspectCopilot, optimize: optimizeCopilot, reset: resetCopilot },
  pi: { inspect: inspectPi, optimize: optimizePi, reset: resetPi },
  cursor: { inspect: inspectCursor, optimize: optimizeCursor, reset: resetCursor },
  grok: { inspect: inspectGrok, optimize: optimizeGrok, reset: resetGrok },
  claude: { inspect: inspectClaude, optimize: optimizeClaude, reset: resetClaude },
  antigravity: { inspect: inspectAntigravity, optimize: optimizeAntigravity, reset: resetAntigravity },
});

function buildContext(options = {}) {
  const safeOpts = isPlainObject(options) ? options : {};
  const { home, env } = resolveEffectiveContext(safeOpts);
  const selected = normalizeSelectedHarnesses(safeOpts.harnesses);
  return {
    home,
    env,
    selected,
    dryRun: Boolean(safeOpts.dryRun),
    force: Boolean(safeOpts.force),
    claudeAutoMode: Boolean(safeOpts.claudeAutoMode),
    forceDetect: Boolean(safeOpts.forceDetect || safeOpts.includeUndetected),
    platform: typeof safeOpts.platform === 'string' && safeOpts.platform ? safeOpts.platform : process.platform,
    nodeBin: safeOpts.nodeBin || process.execPath,
  };
}

/**
 * Read-only readiness check across all 9 harnesses.
 * Never mutates disk, leaks zero user-home paths, and fails closed on symlinks.
 */
function inspectHarnessOptimizations(options = {}) {
  const ctx = buildContext(options);
  const detectedHarnesses = [];
  const optimizedHarnesses = [];
  const missingHighValue = [];
  const harnesses = {};

  for (const id of SUPPORTED_OPTIMIZED_HARNESSES) {
    if (ctx.selected && !ctx.selected.has(id)) continue;
    const raw = HARNESS_HANDLERS[id].inspect(ctx);
    const entry = {
      id: raw.id,
      harness: raw.harness,
      detected: Boolean(raw.detected),
      optimized: Boolean(raw.optimized),
      missing: Array.isArray(raw.missing) ? raw.missing : [],
      ...(raw.mode ? { mode: raw.mode } : {}),
      ...(raw.customConfigPreserved ? { customConfigPreserved: true } : {}),
      ...(Array.isArray(raw.staleModels) && raw.staleModels.length > 0
        ? { staleModels: raw.staleModels, warnings: raw.warnings || [] }
        : {}),
    };
    harnesses[id] = entry;
    if (entry.detected) {
      detectedHarnesses.push(id);
      if (entry.optimized) {
        optimizedHarnesses.push(id);
      } else if (raw.highValue && entry.missing.length > 0) {
        missingHighValue.push({ id, missing: entry.missing });
      }
    }
  }

  return {
    schemaVersion: 1,
    detectedCount: detectedHarnesses.length,
    optimizedCount: optimizedHarnesses.length,
    detectedHarnesses,
    optimizedHarnesses,
    missingHighValue,
    fixCommand: missingHighValue.length > 0 ? 'node scripts/install-all.js --optimize-harnesses' : null,
    harnesses,
  };
}

function runHandlerIsolated(id, fn, home, env) {
  try {
    return fn();
  } catch (err) {
    if (isRecoverableFormatError(err)) {
      const safeMsg = scrubWorkstationHomePath(err.message, { ...env, HOME: home }, { scrubTmpDir: true });
      return {
        id,
        harness: HARNESS_LABELS[id] || id,
        detected: true,
        optimized: false,
        changed: false,
        status: 'error',
        error: safeMsg,
        files: [],
        action: `error: ${safeMsg}`,
      };
    }
    throw err;
  }
}

function formatHarnessOptimizationSummary(report) {
  if (!isPlainObject(report)) return '';
  if (Array.isArray(report.results)) {
    const verb = report.mode === 'reset'
      ? (report.dryRun ? 'would reset' : 'reset')
      : (report.dryRun ? 'would optimize' : 'optimized');
    const changedIds = report.results.filter((r) => r.changed).map((r) => r.id);
    const errCount = report.results.filter((r) => r.error).length;
    const detail = changedIds.length > 0 ? ` (${changedIds.join(', ')})` : ' (all up to date)';
    const errSuffix = errCount > 0 ? ` · ${errCount} error(s)` : '';
    return `${verb} ${report.changedCount || 0} of ${report.detectedCount || 0} detected harness(es)${detail}${errSuffix}`;
  }
  if (typeof report.detectedCount === 'number') {
    const gapCount = Array.isArray(report.missingHighValue) ? report.missingHighValue.length : 0;
    return `${report.optimizedCount}/${report.detectedCount} detected harness(es) optimized${gapCount > 0 ? ` (${gapCount} with available optimizations)` : ''}`;
  }
  return '';
}

function capOptimizeReport(report, maxBytes = MAX_OPTIMIZE_OUTPUT_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_OPTIMIZE_OUTPUT_BYTES;
  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= limit;

  const base = { ...report, truncated: false, omittedCount: 0 };
  if (fits(base)) return base;

  const fullResults = Array.isArray(report.results) ? report.results : [];
  const compactResults = fullResults.map((r) => ({
    id: r.id,
    detected: r.detected,
    optimized: r.optimized,
    changed: r.changed,
    status: r.status,
    ...(r.error ? { error: String(r.error).slice(0, 120) } : {}),
  }));

  const stage1 = { ...base, results: compactResults };
  if (fits(stage1)) return stage1;

  let lo = 0;
  let hi = compactResults.length;
  let best = { ...base, results: [], truncated: true, omittedCount: compactResults.length };
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = {
      ...base,
      results: compactResults.slice(0, mid),
      truncated: true,
      omittedCount: compactResults.length - mid,
    };
    if (fits(cand)) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Apply 9-harness optimizations across all detected (or selected) harnesses.
 */
function optimizeHarnesses(options = {}) {
  const ctx = buildContext(options);
  const results = [];
  for (const id of SUPPORTED_OPTIMIZED_HARNESSES) {
    if (ctx.selected && !ctx.selected.has(id)) continue;
    results.push(runHandlerIsolated(id, () => HARNESS_HANDLERS[id].optimize(ctx), ctx.home, ctx.env));
  }

  const detectedCount = results.filter((r) => r.detected).length;
  const optimizedCount = results.filter((r) => r.detected && r.optimized).length;
  const changedCount = results.filter((r) => r.changed).length;
  const skippedCount = results.filter((r) => !r.detected).length;
  const errorCount = results.filter((r) => Boolean(r.error)).length;

  const report = {
    schemaVersion: 1,
    mode: 'optimize',
    ok: errorCount === 0,
    dryRun: ctx.dryRun,
    claudeAutoMode: ctx.claudeAutoMode,
    selectedHarnesses: ctx.selected ? [...ctx.selected] : null,
    detectedCount,
    optimizedCount,
    changedCount,
    skippedCount,
    results,
  };
  report.summary = formatHarnessOptimizationSummary(report);
  return capOptimizeReport(report);
}

/**
 * Cleanly remove Crew-managed harness optimizations while preserving all user configs.
 */
function resetHarnessOptimizations(options = {}) {
  const ctx = buildContext(options);
  const results = [];
  for (const id of SUPPORTED_OPTIMIZED_HARNESSES) {
    if (ctx.selected && !ctx.selected.has(id)) continue;
    results.push(runHandlerIsolated(id, () => HARNESS_HANDLERS[id].reset(ctx), ctx.home, ctx.env));
  }

  const detectedCount = results.filter((r) => r.detected).length;
  const changedCount = results.filter((r) => r.changed).length;
  const skippedCount = results.filter((r) => !r.detected).length;
  const errorCount = results.filter((r) => Boolean(r.error)).length;

  const report = {
    schemaVersion: 1,
    mode: 'reset',
    ok: errorCount === 0,
    dryRun: ctx.dryRun,
    selectedHarnesses: ctx.selected ? [...ctx.selected] : null,
    detectedCount,
    changedCount,
    skippedCount,
    results,
  };
  report.summary = formatHarnessOptimizationSummary(report);
  return capOptimizeReport(report);
}

/**
 * Format an `optimizeHarnesses`, `resetHarnessOptimizations`, or `inspectHarnessOptimizations`
 * report for human display. Pass `{ compact: true }` for a single-line summary.
 */
function formatHarnessOptimizationReport(report, options = {}) {
  if (!isPlainObject(report)) return '';
  if (options && options.compact === true) {
    return formatHarnessOptimizationSummary(report);
  }

  if (!Array.isArray(report.results) && isPlainObject(report.harnesses)) {
    const lines = [
      `CrewFlashMob 9-Harness Optimization Inspection (${report.optimizedCount}/${report.detectedCount} optimized)`,
      '─'.repeat(82),
    ];
    for (const id of SUPPORTED_OPTIMIZED_HARNESSES) {
      const entry = report.harnesses[id];
      if (!entry) continue;
      const icon = !entry.detected ? '○' : (entry.optimized ? '✓' : '!');
      const status = !entry.detected
        ? 'skipped (not installed)'
        : (entry.optimized ? 'optimized' : `missing: ${entry.missing.join(', ')}`);
      lines.push(`  ${icon} ${(entry.harness || id).padEnd(18)} : ${status}`);
    }
    lines.push('─'.repeat(82));
    if (report.fixCommand) {
      lines.push(`  Fix                : ${report.fixCommand}`);
    }
    return lines.join('\n');
  }

  const titleMode = report.mode === 'reset' ? 'Reset' : 'Optimizer';
  const lines = [
    `CrewFlashMob 9-Harness ${titleMode} (${os.platform()} ${os.arch()}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(82),
  ];
  for (const r of report.results || []) {
    const icon = r.error ? '✗' : (r.detected ? '✓' : '○');
    const label = r.harness || HARNESS_LABELS[r.id] || r.id || 'Unknown';
    lines.push(`  ${icon} ${label.padEnd(18)} : ${r.action}`);
  }
  lines.push('─'.repeat(82));
  lines.push(`  Summary            : ${report.summary || formatHarnessOptimizationSummary(report)}`);
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'optimize',
    dryRun: false,
    force: false,
    claudeAutoMode: false,
    json: false,
    help: false,
    harnesses: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--reset' || arg === '--reset-harness-optimizations') opts.mode = 'reset';
    else if (arg === '--inspect') opts.mode = 'inspect';
    else if (arg === '--optimize' || arg === '--optimize-harnesses') opts.mode = 'optimize';
    else if (arg === '--claude-auto-mode') opts.claudeAutoMode = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--harness' || arg === '--harnesses' || arg.startsWith('--harness=') || arg.startsWith('--harnesses=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      for (const id of normalizeSelectedHarnesses(value) || []) {
        if (!opts.harnesses.includes(id)) opts.harnesses.push(id);
      }
    } else {
      throw new Error(`Unknown optimizer option: ${arg.slice(0, 80)}`);
    }
  }
  return opts;
}

function formatCliUsage() {
  return [
    'Usage: node scripts/optimize-harnesses.js [options]',
    '',
    'Options:',
    '  --dry-run                      Preview optimizations without writing files',
    '  --inspect                      Inspect current 9-harness optimization status (read-only)',
    '  --reset                        Remove Crew-managed harness optimizations cleanly',
    '  --claude-auto-mode             Also set permissions.defaultMode = "auto" in Claude settings.json',
    '  --force                        Overwrite custom non-Crew Cursor cli-config.json / sandbox strings',
    `  --harness <id[,id...]>         Limit to selected harness(es): ${SUPPORTED_OPTIMIZED_HARNESSES.join(', ')}`,
    '  --json                         Emit compact JSON report (<= 8 KiB)',
    '  -h, --help                     Show usage',
  ].join('\n');
}

module.exports = {
  SUPPORTED_OPTIMIZED_HARNESSES,
  HARNESS_LABELS,
  MAX_CONFIG_BYTES,
  MAX_OPTIMIZE_OUTPUT_BYTES,
  TOML_OPT_START,
  TOML_OPT_END,
  ConfigFormatError,
  buildEphemeralOpenCodeSliceConfig,
  inspectHarnessOptimizations,
  optimizeHarnesses,
  resetHarnessOptimizations,
  formatHarnessOptimizationReport,
  formatHarnessOptimizationSummary,
  capOptimizeReport,
  hasCodexProfile,
  resolveGeminiReadonlyPolicyPath,
  hasManagedCursorCliConfig,
};

if (require.main === module) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    if (cliOpts.help) {
      process.stdout.write(`${formatCliUsage()}\n`);
      process.exit(0);
    }
    const report =
      cliOpts.mode === 'reset'
        ? resetHarnessOptimizations(cliOpts)
        : cliOpts.mode === 'inspect'
          ? inspectHarnessOptimizations(cliOpts)
          : optimizeHarnesses(cliOpts);
    if (cliOpts.json) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(`${formatHarnessOptimizationReport(report)}\n`);
    }
    process.exit(report.ok === false ? 1 : 0);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}
