#!/usr/bin/env node
'use strict';
/**
 * Standalone multi-harness installer & updater for CrewFlashMob.
 *
 * Installs the Crew coordinator skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`)
 * and zero-dependency planner CLI (`crew-flashmob` / `crew-mob`) across every detected harness:
 *   - Claude Code      (~/.claude/plugins/ + settings.json)
 *   - OpenAI Codex     (~/.codex/plugins/cache/ + config.toml + ~/.codex/skills/)
 *   - Antigravity CLI  (~/.gemini/config/plugins/crew-flashmob/ in 1x skills mode + GEMINI.md rule)
 *   - Grok CLI         (~/.grok/installed-plugins/ + config.toml + ~/.grok/skills/)
 *   - Gemini CLI       (~/.gemini/extensions/crew-flashmob/)
 *   - Cursor           (~/.cursor/plugins/crew-flashmob/)
 *   - Local CLI PATH   (~/.local/bin/crew-flashmob & crew-mob executable shims when ~/.local/bin exists)
 *
 * Works 100% standalone without requiring the larger Crew desktop/Tauri repository.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('./antigravity-mode');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_ID = 'crew-flashmob';
const REPO_SLUG = 'openasocket/CrewFlashMob';
const REPO_URL = 'https://github.com/openasocket/CrewFlashMob';
const SKILL_SLUGS = ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob'];
const SUPPORTED_HARNESSES = new Set([
  'claude',
  'codex',
  'antigravity',
  'grok',
  'gemini',
  'cursor',
  'copilot',
  'pi',
  'opencode',
]);

const SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
  'INSTALL.md',
  'SPEC.md',
  'LICENSE',
  'package.json',
  'plugin.json',
  'gemini-extension.json',
  '.claude-plugin',
  '.codex-plugin',
  '.cursor-plugin',
  '.grok-plugin',
  '.github',
  'bin',
  'lib',
  'skills',
];

function readCurrentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function getHomeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function findBinaryOnPath(binaryName, env = process.env) {
  const isWin = process.platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = (env.PATH || '').split(pathSep).filter(Boolean);
  const extraDirs = isWin
    ? [path.join(home, '.grok', 'bin'), path.join(home, 'AppData', 'Roaming', 'npm')]
    : [path.join(home, '.grok', 'bin'), path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const searchDirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin
    ? (env.PATHEXT ? env.PATHEXT.split(';').filter(Boolean) : ['.exe', '.cmd', '.bat'])
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 20000) {
  if (!binPath || !Array.isArray(args)) return { ok: false, status: -1, stdout: '', stderr: 'invalid command' };
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  const res = spawnSync(binPath, args, {
    cwd: ROOT,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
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

function assertNotSymlinkIfExists(targetPath, label) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label}: ${targetPath}`);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
}

function writeAtomicNoFollow(filePath, content, label, mode = 0o644) {
  assertNotSymlinkIfExists(path.dirname(filePath), `${label} parent`);
  assertNotSymlinkIfExists(filePath, label);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

function copyTreeFiltered(srcDir, destDir) {
  assertNotSymlinkIfExists(destDir, 'plugin destination');
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    assertNotSymlinkIfExists(destPath, `plugin item ${item}`);
    fs.cpSync(srcPath, destPath, { recursive: true, force: true, dereference: false });
  }
}

function syncStandaloneSkillsDir(skillsRoot, label) {
  assertNotSymlinkIfExists(skillsRoot, label);
  fs.mkdirSync(skillsRoot, { recursive: true });
  for (const slug of SKILL_SLUGS) {
    const src = path.join(ROOT, 'skills', slug);
    const dst = path.join(skillsRoot, slug);
    assertNotSymlinkIfExists(dst, `${label}/${slug}`);
    fs.cpSync(src, dst, { recursive: true, force: true, dereference: false });
  }
}

function getLatestCommitSha(env = process.env) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin || !fs.existsSync(path.join(ROOT, '.git'))) return '';
  const res = runCliSafe(gitBin, ['rev-parse', 'HEAD'], env, 5000);
  return res.ok ? res.stdout.slice(0, 40) : '';
}

function mergeGrokEnabledPluginsToml(rawToml, pluginName) {
  const lines = String(rawToml || '').split(/\r?\n/);
  let inPlugins = false;
  let foundPlugins = false;
  const collected = new Set();
  const out = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      if (inPlugins) {
        collected.add(pluginName);
        out.push(`enabled = [${[...collected].map((v) => JSON.stringify(v)).join(', ')}]`);
      }
      inPlugins = trimmed === '[plugins]';
      if (inPlugins) foundPlugins = true;
      out.push(line);
      continue;
    }
    if (inPlugins && /^enabled\s*=/.test(trimmed)) {
      const m = trimmed.match(/\[([\s\S]*)\]/);
      if (m) {
        for (const item of m[1].split(',')) {
          const clean = item.trim().replace(/^["']|["']$/g, '');
          if (clean) collected.add(clean);
        }
      }
      continue;
    }
    out.push(line);
  }
  if (inPlugins) {
    collected.add(pluginName);
    out.push(`enabled = [${[...collected].map((v) => JSON.stringify(v)).join(', ')}]`);
  } else if (!foundPlugins) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    out.push('[plugins]');
    out.push(`enabled = [${JSON.stringify(pluginName)}]`);
  }
  return `${out.join('\n').trimEnd()}\n`;
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const claudeRoot = opts.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const pluginsRoot = path.join(claudeRoot, 'plugins');
  const hasDir = fs.existsSync(claudeRoot);
  if (!binPath && !hasDir) return { id: 'claude', harness: 'Claude Code', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'claude', harness: 'Claude Code', detected: true, action: `would sync plugin & skills -> v${version}` };
  }

  assertNotSymlinkIfExists(claudeRoot, 'Claude config root');
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const mpDir = path.join(pluginsRoot, 'marketplaces', PLUGIN_ID);
  const cacheParent = path.join(pluginsRoot, 'cache', PLUGIN_ID, PLUGIN_ID);
  const cacheDir = path.join(cacheParent, version);
  copyTreeFiltered(ROOT, mpDir);
  copyTreeFiltered(ROOT, cacheDir);

  for (const sub of fs.readdirSync(cacheParent)) {
    const subPath = path.join(cacheParent, sub);
    if (sub !== version && fs.lstatSync(subPath).isDirectory()) {
      fs.rmSync(subPath, { recursive: true, force: true });
    }
  }

  const nowIso = new Date().toISOString();
  const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
  const known = fs.existsSync(knownMpFile) ? JSON.parse(fs.readFileSync(knownMpFile, 'utf8')) : {};
  known[PLUGIN_ID] = {
    source: { source: 'github', repo: REPO_SLUG },
    installLocation: mpDir,
    lastUpdated: nowIso,
  };
  writeAtomicNoFollow(knownMpFile, `${JSON.stringify(known, null, 2)}\n`, 'Claude known_marketplaces.json');

  const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
  const installed = fs.existsSync(installedFile) ? JSON.parse(fs.readFileSync(installedFile, 'utf8')) : { version: 2, plugins: {} };
  installed.plugins = installed.plugins || {};
  const key = `${PLUGIN_ID}@${PLUGIN_ID}`;
  const prev = Array.isArray(installed.plugins[key]) && installed.plugins[key][0];
  installed.plugins[key] = [
    {
      scope: (prev && prev.scope) || 'user',
      installPath: cacheDir,
      version,
      installedAt: (prev && prev.installedAt) || nowIso,
      lastUpdated: nowIso,
      ...(commitSha ? { gitCommitSha: commitSha } : {}),
    },
  ];
  writeAtomicNoFollow(installedFile, `${JSON.stringify(installed, null, 2)}\n`, 'Claude installed_plugins.json');

  const settingsFile = path.join(claudeRoot, 'settings.json');
  if (fs.existsSync(settingsFile)) {
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    settings.enabledPlugins = settings.enabledPlugins || {};
    settings.enabledPlugins[key] = true;
    settings.extraKnownMarketplaces = settings.extraKnownMarketplaces || {};
    settings.extraKnownMarketplaces[PLUGIN_ID] = { source: { source: 'github', repo: REPO_SLUG } };
    writeAtomicNoFollow(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, 'Claude settings.json');
  }

  // Also mirror coordinator skills into ~/.claude/skills/ so /crew, /crew-plan, /crew-flashmob, /crew-mob work directly
  syncStandaloneSkillsDir(path.join(claudeRoot, 'skills'), 'Claude skills dir');

  return { id: 'claude', harness: 'Claude Code', detected: true, action: `synced plugin + 4 coordinator skills -> v${version}` };
}

function syncCodex(binPath, home, version, opts) {
  const codexRoot = opts.env.CODEX_HOME || path.join(home, '.codex');
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) return { id: 'codex', harness: 'OpenAI Codex', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'codex', harness: 'OpenAI Codex', detected: true, action: `would sync plugin & skills -> v${version}` };
  }

  assertNotSymlinkIfExists(codexRoot, 'Codex home');
  const cacheParent = path.join(codexRoot, 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID);
  const cacheDir = path.join(cacheParent, version);
  copyTreeFiltered(ROOT, cacheDir);
  for (const sub of fs.readdirSync(cacheParent)) {
    const subPath = path.join(cacheParent, sub);
    if (sub !== version && fs.lstatSync(subPath).isDirectory()) {
      fs.rmSync(subPath, { recursive: true, force: true });
    }
  }

  const configFile = path.join(codexRoot, 'config.toml');
  if (fs.existsSync(configFile)) {
    let toml = fs.readFileSync(configFile, 'utf8');
    let changed = false;
    if (!toml.includes(`[marketplaces.${PLUGIN_ID}]`)) {
      toml = `${toml.trimEnd()}\n\n[marketplaces.${PLUGIN_ID}]\nsource_type = "git"\nsource = "${REPO_URL}"\n`;
      changed = true;
    }
    if (!toml.includes(`[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]`)) {
      toml = `${toml.trimEnd()}\n\n[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]\nenabled = true\n`;
      changed = true;
    }
    if (changed) writeAtomicNoFollow(configFile, toml, 'Codex config.toml');
  }

  syncStandaloneSkillsDir(path.join(codexRoot, 'skills'), 'Codex skills dir');

  return { id: 'codex', harness: 'OpenAI Codex', detected: true, action: `synced plugin + 4 coordinator skills -> v${version}` };
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginsRoot = path.join(home, '.gemini', 'config', 'plugins');
  const agyPluginDir = path.join(agyPluginsRoot, PLUGIN_ID);
  const hasDir = fs.existsSync(agyPluginsRoot);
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

  assertNotSymlinkIfExists(path.join(home, '.gemini'), 'Gemini root');
  assertNotSymlinkIfExists(path.join(home, '.gemini', 'config'), 'Gemini config');
  assertNotSymlinkIfExists(agyPluginsRoot, 'Antigravity plugins root');
  copyTreeFiltered(ROOT, agyPluginDir);
  applyAntigravityPluginMode(agyPluginDir, opts.antigravityMode);
  syncAntigravityGlobalRule(home, opts.antigravityMode);

  return {
    id: 'antigravity',
    harness: 'Antigravity CLI',
    detected: true,
    action: `synced ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version} (mode=${opts.antigravityMode})`,
  };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) return { id: 'grok', harness: 'Grok CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'grok', harness: 'Grok CLI', detected: true, action: `would sync plugin & skills -> v${version}` };
  }

  assertNotSymlinkIfExists(grokRoot, 'Grok root');
  const installedDir = path.join(grokRoot, 'installed-plugins');
  fs.mkdirSync(installedDir, { recursive: true });
  const targetFolder = `${PLUGIN_ID}-local`;
  const targetPath = path.join(installedDir, targetFolder);
  copyTreeFiltered(ROOT, targetPath);

  const regFile = path.join(installedDir, 'registry.json');
  const reg = fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : { version: 1, repos: {} };
  reg.repos = reg.repos || {};
  const nowIso = new Date().toISOString();
  const prev = reg.repos[targetFolder];
  reg.repos[targetFolder] = {
    kind: { type: 'Git', url: REPO_URL, commit: commitSha || (prev && prev.kind && prev.kind.commit) || 'HEAD' },
    installed_at: (prev && prev.installed_at) || nowIso,
    updated_at: nowIso,
    path: targetPath,
    plugins: { [PLUGIN_ID]: {} },
  };
  writeAtomicNoFollow(regFile, `${JSON.stringify(reg, null, 2)}\n`, 'Grok registry.json');

  const cfgFile = path.join(grokRoot, 'config.toml');
  if (fs.existsSync(cfgFile)) {
    const cfg = fs.readFileSync(cfgFile, 'utf8');
    const updated = mergeGrokEnabledPluginsToml(cfg, PLUGIN_ID);
    if (updated !== cfg) writeAtomicNoFollow(cfgFile, updated, 'Grok config.toml');
  }

  syncStandaloneSkillsDir(path.join(grokRoot, 'skills'), 'Grok skills dir');

  return { id: 'grok', harness: 'Grok CLI', detected: true, action: `synced ${targetFolder} + 4 skills -> v${version}` };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const hasDir = fs.existsSync(geminiExtRoot);
  if (!binPath && !hasDir) return { id: 'gemini', harness: 'Gemini CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'gemini', harness: 'Gemini CLI', detected: true, action: `would sync ~/.gemini/extensions/${PLUGIN_ID} -> v${version}` };
  }
  const extDir = path.join(geminiExtRoot, PLUGIN_ID);
  copyTreeFiltered(ROOT, extDir);
  return { id: 'gemini', harness: 'Gemini CLI', detected: true, action: `synced ~/.gemini/extensions/${PLUGIN_ID} -> v${version}` };
}

function syncCursor(home, version, opts) {
  const cursorRoot = path.join(home, '.cursor');
  const hasDir = fs.existsSync(cursorRoot);
  if (!hasDir) return { id: 'cursor', harness: 'Cursor', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'cursor', harness: 'Cursor', detected: true, action: `would sync ~/.cursor/plugins/${PLUGIN_ID} -> v${version}` };
  }
  const dest = path.join(cursorRoot, 'plugins', PLUGIN_ID);
  copyTreeFiltered(ROOT, dest);
  syncStandaloneSkillsDir(path.join(cursorRoot, 'skills'), 'Cursor skills dir');
  return { id: 'cursor', harness: 'Cursor', detected: true, action: `synced ~/.cursor/plugins/${PLUGIN_ID} -> v${version}` };
}

function installLocalBinShims(home, opts) {
  if (opts.linkBin === false) return { installed: false, action: 'skipped (--no-bin-link)' };
  const binDir = path.join(home, '.local', 'bin');
  if (!fs.existsSync(binDir)) return { installed: false, action: 'skipped (~/.local/bin not present)' };
  if (opts.dryRun) {
    return { installed: false, action: `would write crew-flashmob & crew-mob shims in ${binDir}` };
  }
  assertNotSymlinkIfExists(binDir, '~/.local/bin');
  const targetScript = path.join(ROOT, 'bin', 'crew-flashmob.js');
  const isWin = process.platform === 'win32';
  for (const name of ['crew-flashmob', 'crew-mob']) {
    const shimPath = path.join(binDir, isWin ? `${name}.cmd` : name);
    const content = isWin
      ? `@echo off\r\nnode "${targetScript}" %*\r\n`
      : `#!/usr/bin/env sh\nexec node "${targetScript}" "$@"\n`;
    writeAtomicNoFollow(shimPath, content, `${name} CLI shim`, 0o755);
  }
  return { installed: true, binDir, action: `installed crew-flashmob & crew-mob in ${binDir}` };
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    json: false,
    autoPull: true,
    linkBin: true,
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
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--antigravity-skills') opts.antigravityMode = 'skills';
    else if (arg === '--antigravity-agents') opts.antigravityMode = 'agents';
    else if (arg.startsWith('--antigravity-mode=')) {
      opts.antigravityMode = normalizeAntigravityMode(
        arg.slice('--antigravity-mode='.length),
        '--antigravity-mode',
        { requireValue: true }
      );
    } else if (arg === '--harness' || arg === '--harnesses' || arg.startsWith('--harness=') || arg.startsWith('--harnesses=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('Missing value for --harness');
      for (const h of String(value).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        if (!SUPPORTED_HARNESSES.has(h)) throw new Error(`Unsupported harness: ${h}`);
        opts.harnesses.push(h);
      }
    } else {
      throw new Error(`Unknown installer option: ${arg.slice(0, 80)}`);
    }
  }
  return opts;
}

function formatUsage() {
  return [
    'Usage: node scripts/install-all.js [options]',
    '',
    'Options:',
    '  --dry-run                           Preview actions without writing files',
    '  --harness <id[,id...]>              Limit install to selected harness(es)',
    '  --antigravity-mode=<skills|agents>  Antigravity mode: skills (1x default) or agents (reversible)',
    '  --antigravity-skills                Shorthand for --antigravity-mode=skills',
    '  --antigravity-agents                Shorthand for --antigravity-mode=agents',
    '  --no-bin-link                       Do not write ~/.local/bin/crew-flashmob & crew-mob shims',
    '  --no-pull                           Skip git pull --ff-only before syncing',
    '  --json                              Emit JSON report',
    '  -h, --help                          Show usage',
  ].join('\n');
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const autoPull = options.autoPull !== false && !dryRun;
  const linkBin = options.linkBin !== false;
  const home = getHomeDir(env);
  const antigravityMode = resolveAntigravityMode(options, env);
  const selected = Array.isArray(options.harnesses) && options.harnesses.length > 0
    ? new Set(options.harnesses)
    : null;

  const gitBin = findBinaryOnPath('git', env);
  if (autoPull && gitBin && fs.existsSync(path.join(ROOT, '.git'))) {
    const remote = runCliSafe(gitBin, ['remote'], env, 3000);
    const status = runCliSafe(gitBin, ['status', '--porcelain'], env, 3000);
    if (remote.ok && remote.stdout && status.ok && status.stdout === '') {
      runCliSafe(gitBin, ['pull', '--ff-only', 'origin', 'main', '--tags'], env, 15000);
    }
  }

  const version = readCurrentVersion();
  const commitSha = getLatestCommitSha(env);
  const bins = {
    claude: findBinaryOnPath('claude', env),
    codex: findBinaryOnPath('codex', env),
    agy: findBinaryOnPath('agy', env),
    grok: findBinaryOnPath('grok', env),
    gemini: findBinaryOnPath('gemini', env),
  };

  const opts = { env, dryRun, antigravityMode, linkBin };
  const include = (id) => !selected || selected.has(id);
  const results = [];
  if (include('claude')) results.push(syncClaudeCode(bins.claude, home, version, commitSha, opts));
  if (include('codex')) results.push(syncCodex(bins.codex, home, version, opts));
  if (include('antigravity')) results.push(syncAntigravity(bins.agy, home, version, opts));
  if (include('grok')) results.push(syncGrok(bins.grok, home, version, commitSha, opts));
  if (include('gemini')) results.push(syncGeminiCli(bins.gemini, home, version, opts));
  if (include('cursor')) results.push(syncCursor(home, version, opts));

  const cliBin = installLocalBinShims(home, opts);

  return {
    pluginId: PLUGIN_ID,
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    antigravityMode,
    skills: SKILL_SLUGS,
    cliBin,
    results,
  };
}

function formatSyncReport(report) {
  const lines = [
    `CrewFlashMob Standalone Installer (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(82),
  ];
  for (const r of report.results) {
    const icon = r.detected ? '✓' : '○';
    lines.push(`  ${icon} ${r.harness.padEnd(18)} : ${r.action}`);
  }
  lines.push('─'.repeat(82));
  lines.push(`  Skills installed   : ${report.skills.map((s) => `/${s}`).join(', ')}`);
  lines.push(`  Antigravity mode   : ${report.antigravityMode}`);
  lines.push(`  CLI shims          : ${report.cliBin.action}`);
  return lines.join('\n');
}

if (require.main === module) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    if (cliOpts.help) {
      process.stdout.write(`${formatUsage()}\n`);
      process.exit(0);
    }
    const report = syncAllHarnesses(cliOpts);
    process.stdout.write(cliOpts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatSyncReport(report)}\n`);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  PLUGIN_ID,
  SKILL_SLUGS,
  parseCliArgs,
  syncAllHarnesses,
  formatSyncReport,
  mergeGrokEnabledPluginsToml,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};
