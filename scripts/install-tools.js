#!/usr/bin/env node
'use strict';
/**
 * CrewFlashMob Cross-Platform Local CLI Tool Installer (macOS / Linux / Windows).
 *
 * Explicit, user-invoked installer for optional local CLI companions:
 *   - crew-graph      (`crew-graph`,      category: graph)
 *   - sloptimize      (`st`,              category: context)
 *   - jq              (`jq`,              category: telemetry)
 *   - sqlite3         (`sqlite3`,         category: telemetry)
 *
 * Never auto-invoked by `bin/crew-flashmob.js` or agent hooks.
 * Security invariants:
 *   - `shell: false` everywhere with strict argument arrays (zero remote-script pipes)
 *   - scrubbed child environment stripping loader/shell/git injection variables
 *   - fail-closed CLI parsing (exit code 2 on unknown flags, categories, tools, or platforms)
 *   - Windows `.cmd`/`.bat` -> regular-file sibling `.ps1` safe invocation
 *   - bounded JSON output strictly <= 8192 UTF-8 bytes
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getHomeDir } = require('../lib/fs-safe');
const {
  MIN_CREW_GRAPH_VERSION,
  compareSemver,
  getCrewGraphVersion,
  isEnclaveBlocked,
} = require('../lib/graph-owner');

const MAX_INSTALL_OUTPUT_BYTES = 8192;
const ALLOWED_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const ALLOWED_WIN_PATHEXT_SET = new Set(ALLOWED_WIN_PATHEXT);

const VALID_CATEGORIES = Object.freeze(new Set(['graph', 'context', 'telemetry', 'all']));

const SCRUBBED_ENV_KEYS = Object.freeze(new Set([
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'GIT_ASKPASS',
  'GIT_TEMPLATE_DIR',
  'RUBYOPT',
  'RUBYLIB',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PERL5OPT',
  'PERL5LIB',
  'IFS',
  'CDPATH',
  'ZDOTDIR',
  'PSMODULEPATH',
]));

const SCRUBBED_ENV_PREFIXES = Object.freeze([
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
  'GIT_CONFIG_',
]);

const SCRUBBED_ENV_PATTERNS = Object.freeze([
  /^CARGO_TARGET_[A-Z0-9_]+_RUNNER$/,
]);

const SCRUBBED_SECRET_ENV_RE = /(?:^|_)(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|TOKEN|SECRET)$/;

function isScrubbedEnvKey(key) {
  const upper = String(key || '').toUpperCase();
  if (!upper) return true;
  if (SCRUBBED_ENV_KEYS.has(upper)) return true;
  for (const prefix of SCRUBBED_ENV_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  for (const re of SCRUBBED_ENV_PATTERNS) {
    if (re.test(upper)) return true;
  }
  if (SCRUBBED_SECRET_ENV_RE.test(upper)) return true;
  return false;
}

function getEnvVar(env, targetKey, caseInsensitive = false) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, targetKey) && env[targetKey] !== undefined) {
    return env[targetKey];
  }
  if (!caseInsensitive) return undefined;
  const upper = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function isAbsoluteForPlatform(dirPath, platform) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  return platform === 'win32'
    ? path.win32.isAbsolute(dirPath)
    : path.posix.isAbsolute(dirPath);
}

const TOOL_CATALOG = Object.freeze({
  'crew-graph': Object.freeze({
    id: 'crew-graph',
    name: 'CrewGraph',
    category: 'graph',
    binaries: Object.freeze(['crew-graph']),
    minVersion: MIN_CREW_GRAPH_VERSION,
    description: 'Standalone pure-Rust 25-language code-graph builder (AGPL-3.0-only) producing .crew/graph.json',
    homepage: 'https://github.com/openasocket/crew-graph',
  }),
  sloptimize: Object.freeze({
    id: 'sloptimize',
    name: 'SlopTimize',
    category: 'context',
    binaries: Object.freeze(['st']),
    description: 'AI-optimized local CLI tool replacements (st) for compact context output',
    homepage: 'https://github.com/openasocket/SlopTimize',
  }),
  jq: Object.freeze({
    id: 'jq',
    name: 'jq',
    category: 'telemetry',
    binaries: Object.freeze(['jq']),
    description: 'Lightweight command-line JSON processor for telemetry and board reports',
    homepage: 'https://jqlang.org/download/',
  }),
  sqlite3: Object.freeze({
    id: 'sqlite3',
    name: 'SQLite3',
    category: 'telemetry',
    binaries: Object.freeze(['sqlite3']),
    description: 'SQLite CLI fallback for local wave-telemetry storage',
    homepage: 'https://sqlite.org/download.html',
  }),
});

// Each strategy specifies a package manager key and a strict argv array (`shell: false`).
const TOOL_INSTALL_RECIPES = Object.freeze({
  'crew-graph': Object.freeze({
    homepage: 'https://github.com/openasocket/crew-graph',
    darwin: Object.freeze([
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/crew-graph.git',
          '--locked',
          'crew-graph',
        ]),
        note: 'Builds crew-graph (25 languages, zero C deps) into ~/.cargo/bin; prebuilt SHA-256-verified binaries are also available at https://github.com/openasocket/crew-graph/releases/latest.',
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/crew-graph.git',
          '--locked',
          'crew-graph',
        ]),
        note: 'Builds crew-graph (25 languages, zero C deps) into ~/.cargo/bin; prebuilt SHA-256-verified binaries are also available at https://github.com/openasocket/crew-graph/releases/latest.',
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/crew-graph.git',
          '--locked',
          'crew-graph',
        ]),
        note: 'Builds crew-graph (25 languages, zero C deps) into %USERPROFILE%\\.cargo\\bin; prebuilt SHA-256-verified binaries are also available at https://github.com/openasocket/crew-graph/releases/latest.',
      }),
    ]),
  }),
  sloptimize: Object.freeze({
    homepage: 'https://github.com/openasocket/SlopTimize',
    darwin: Object.freeze([
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/SlopTimize.git',
          '--locked',
          'stcli',
        ]),
        note: 'Builds the st binary from source into ~/.cargo/bin (requires Rust 1.89+).',
      }),
      Object.freeze({
        manager: 'brew',
        args: Object.freeze(['install', 'sloptimize']),
        note: 'Uses Homebrew when a tap providing sloptimize is configured.',
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/SlopTimize.git',
          '--locked',
          'stcli',
        ]),
        note: 'Builds the st binary from source into ~/.cargo/bin (requires Rust 1.89+).',
      }),
      Object.freeze({
        manager: 'brew',
        args: Object.freeze(['install', 'sloptimize']),
        note: 'Uses Homebrew when a tap providing sloptimize is configured.',
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/SlopTimize.git',
          '--locked',
          'stcli',
        ]),
        note: 'Builds the st binary from source into %USERPROFILE%\\.cargo\\bin (requires Rust 1.89+).',
      }),
    ]),
  }),
  jq: Object.freeze({
    homepage: 'https://jqlang.org/download/',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'jq']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'jq']), needsRoot: true }),
      Object.freeze({ manager: 'dnf', args: Object.freeze(['install', '-y', 'jq']), needsRoot: true }),
      Object.freeze({ manager: 'pacman', args: Object.freeze(['-S', '--noconfirm', 'jq']), needsRoot: true }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'jq']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze([
          'install',
          '--id',
          'jqlang.jq',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ]),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'jq']) }),
      Object.freeze({ manager: 'choco', args: Object.freeze(['install', 'jq', '-y']) }),
    ]),
  }),
  sqlite3: Object.freeze({
    homepage: 'https://sqlite.org/download.html',
    darwin: Object.freeze([
      Object.freeze({
        manager: 'brew',
        args: Object.freeze(['install', 'sqlite']),
        note: 'macOS also includes system /usr/bin/sqlite3.',
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'sqlite3']), needsRoot: true }),
      Object.freeze({ manager: 'dnf', args: Object.freeze(['install', '-y', 'sqlite']), needsRoot: true }),
      Object.freeze({ manager: 'pacman', args: Object.freeze(['-S', '--noconfirm', 'sqlite']), needsRoot: true }),
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'sqlite']) }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze([
          'install',
          '--id',
          'SQLite.SQLite',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ]),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'sqlite']) }),
      Object.freeze({ manager: 'choco', args: Object.freeze(['install', 'sqlite', '-y']) }),
    ]),
  }),
});

const PACKAGE_MANAGER_BINARIES = Object.freeze({
  cargo: Object.freeze(['cargo']),
  brew: Object.freeze(['brew']),
  apt: Object.freeze(['apt-get']),
  dnf: Object.freeze(['dnf']),
  pacman: Object.freeze(['pacman']),
  winget: Object.freeze(['winget']),
  scoop: Object.freeze(['scoop']),
  choco: Object.freeze(['choco']),
  sudo: Object.freeze(['sudo']),
});

function filterWindowsPathext(pathextEnv) {
  if (typeof pathextEnv !== 'string' || pathextEnv.trim().length === 0) {
    return [...ALLOWED_WIN_PATHEXT];
  }
  const seen = new Set();
  const filtered = [];
  for (const raw of pathextEnv.split(';')) {
    const ext = raw.trim().toLowerCase();
    if (!ext || seen.has(ext)) continue;
    if (ALLOWED_WIN_PATHEXT_SET.has(ext)) {
      seen.add(ext);
      filtered.push(ext);
    }
  }
  return filtered.length > 0 ? filtered : [...ALLOWED_WIN_PATHEXT];
}

function scrubChildEnv(env = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v === 'undefined') continue;
    if (!isScrubbedEnvKey(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

function normalizePlatform(rawPlatform) {
  const p = String(rawPlatform === undefined || rawPlatform === null ? process.platform : rawPlatform)
    .trim()
    .toLowerCase();
  if (p === 'macos' || p === 'mac' || p === 'osx' || p === 'darwin') return 'darwin';
  if (p === 'linux') return 'linux';
  if (p === 'windows' || p === 'win' || p === 'win32') return 'win32';
  throw new Error(`Unsupported platform "${rawPlatform}". Expected darwin, linux, or win32.`);
}

function findExecutable(binName, env = process.env, options = {}) {
  if (
    typeof binName !== 'string' ||
    !binName.trim() ||
    binName.includes('\0') ||
    binName.includes('/') ||
    binName.includes('\\') ||
    binName === '.' ||
    binName === '..'
  ) {
    return null;
  }
  const platform = normalizePlatform(options.platform || process.platform);
  const isWin = platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawPathVal = getEnvVar(env, 'PATH', isWin);
  const rawDirs = String(rawPathVal || '')
    .split(pathSep)
    .map((d) => d.trim())
    .filter((d) => isAbsoluteForPlatform(d, platform));

  let extraDirs = [];
  if (options.includeDefaultDirs !== false) {
    if (platform === 'win32') {
      extraDirs = [
        path.join(home, '.cargo', 'bin'),
        path.join(home, 'scoop', 'shims'),
        path.join(home, '.local', 'bin'),
      ];
    } else if (platform === 'darwin') {
      extraDirs = [
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
      ];
    } else {
      extraDirs = [
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.local', 'bin'),
        '/home/linuxbrew/.linuxbrew/bin',
        '/usr/local/bin',
        '/usr/bin',
      ];
    }
  }

  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin
    ? (Array.isArray(options.allowedExtensions) && options.allowedExtensions.length > 0
      ? options.allowedExtensions.map((e) => String(e).toLowerCase())
      : filterWindowsPathext(getEnvVar(env, 'PATHEXT', true)))
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binName}${ext}` : binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue scanning
      }
    }
  }
  return null;
}

function detectPackageManagers(env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const detected = {};
  for (const [mgr, bins] of Object.entries(PACKAGE_MANAGER_BINARIES)) {
    for (const bin of bins) {
      const found = findExecutable(bin, env, {
        platform,
        includeDefaultDirs: options.includeDefaultDirs,
      });
      if (found) {
        detected[mgr] = found;
        break;
      }
    }
  }
  return detected;
}

function detectToolBinary(toolId, env = process.env, options = {}) {
  const spec = TOOL_CATALOG[toolId];
  if (!spec) return null;
  for (const bin of spec.binaries) {
    const found = findExecutable(bin, env, options);
    if (found) return found;
  }
  return null;
}

function selectTargetTools({ tools = [], categories = [] } = {}) {
  const allIds = Object.keys(TOOL_CATALOG);

  for (const cat of categories) {
    if (!VALID_CATEGORIES.has(cat)) {
      throw new Error(`Unknown category "${cat}". Valid categories: graph, context, telemetry, all`);
    }
  }

  if (tools.length > 0) {
    const unknown = tools.filter((id) => !Object.prototype.hasOwnProperty.call(TOOL_CATALOG, id));
    if (unknown.length > 0) {
      throw new Error(`Unknown tool ID(s): ${unknown.join(', ')}. Valid IDs: ${allIds.join(', ')}`);
    }
    return [...new Set(tools)];
  }

  if (categories.length === 0 || categories.includes('all')) {
    return allIds;
  }

  const wantedCats = new Set(categories);
  return allIds.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
}

function resolveInstallCommand(toolId, {
  platform = process.platform,
  managers = {},
  noSudo = false,
  isRoot = (typeof process.getuid === 'function' ? process.getuid() === 0 : false),
} = {}) {
  const plat = normalizePlatform(platform);
  const recipe = TOOL_INSTALL_RECIPES[toolId];
  if (!recipe) return null;
  const strategies = recipe[plat] || [];

  for (const strat of strategies) {
    const mgrBin = managers[strat.manager];
    if (!mgrBin) continue;
    const mgrDisplayName = plat === 'win32'
      ? path.win32.basename(mgrBin)
      : path.posix.basename(mgrBin);

    if (strat.needsRoot && plat === 'linux' && !isRoot) {
      if (noSudo || !managers.sudo) continue;
      return {
        manager: strat.manager,
        binary: managers.sudo,
        args: ['--', mgrBin, ...strat.args],
        usesSudo: true,
        display: `sudo -- ${mgrDisplayName} ${strat.args.join(' ')}`,
        note: strat.note || null,
        homepage: recipe.homepage,
        suggestedManagers: [],
      };
    }

    return {
      manager: strat.manager,
      binary: mgrBin,
      args: [...strat.args],
      usesSudo: false,
      display: `${mgrDisplayName} ${strat.args.join(' ')}`,
      note: strat.note || null,
      homepage: recipe.homepage,
      suggestedManagers: [],
    };
  }

  return {
    manager: null,
    binary: null,
    args: [],
    display: null,
    note: `No supported non-shell package manager found on PATH for ${toolId} on ${plat}. Install manually from ${recipe.homepage}`,
    homepage: recipe.homepage,
    suggestedManagers: [...new Set(strategies.map((s) => s.manager))],
  };
}

function buildInstallPlan(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const managers = options.managers || detectPackageManagers(env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });
  const selectedIds = selectTargetTools({
    tools: options.tools || [],
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const upgrade = Boolean(options.upgrade);
  const enclave = isEnclaveBlocked(env, Boolean(options.enclave));
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolBinary(id, env, { platform, includeDefaultDirs: options.includeDefaultDirs });
    const installedVersion =
      installedPath && id === 'crew-graph' && !options.skipVersionProbe
        ? getCrewGraphVersion(installedPath, { env, spawnFn: options.versionSpawnFn })
        : null;
    const minVersion = spec.minVersion || null;
    const outdated = Boolean(
      installedVersion && minVersion && compareSemver(installedVersion, minVersion) < 0
    );
    const plan = resolveInstallCommand(id, { platform, managers, noSudo, isRoot });
    const wantsUpgrade = Boolean(installedPath && upgrade);
    const effectiveArgs = plan
      ? (wantsUpgrade && plan.manager === 'cargo' && !plan.args.includes('--force')
          ? [...plan.args.slice(0, -1), '--force', plan.args[plan.args.length - 1]]
          : [...plan.args])
      : [];
    const effectiveCommand = plan && plan.display
      ? (wantsUpgrade && plan.manager === 'cargo' && !plan.args.includes('--force')
          ? `${plan.manager} ${effectiveArgs.join(' ')}`
          : plan.display)
      : null;

    let action;
    if (installedPath && !wantsUpgrade) {
      action = 'already-installed';
    } else if (enclave) {
      action = 'blocked-enclave';
    } else if (plan && plan.binary) {
      action = wantsUpgrade ? 'upgrade' : 'install';
    } else {
      action = 'manual-required';
    }

    return {
      id,
      name: spec.name,
      category: spec.category,
      binaries: [...spec.binaries],
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      ...(minVersion ? { installedVersion, minVersion, outdated } : {}),
      action,
      manager: plan ? plan.manager : null,
      binary: plan ? plan.binary : null,
      args: effectiveArgs,
      usesSudo: Boolean(plan && plan.usesSudo),
      command: effectiveCommand,
      note: enclave && action === 'blocked-enclave'
        ? `Remote ${wantsUpgrade ? 'upgrade' : 'install'} blocked in enclave/no-network mode.`
        : (plan ? plan.note : null),
      homepage: plan ? plan.homepage : spec.homepage,
      suggestedManagers: (plan && plan.suggestedManagers) ? [...plan.suggestedManagers] : [],
    };
  });

  return {
    platform,
    enclave,
    upgrade,
    managers: Object.keys(managers).sort(),
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed && i.action === 'already-installed').length,
    outdatedCount: items.filter((i) => Boolean(i.outdated)).length,
    toInstall: items.filter((i) => i.action === 'install' || i.action === 'upgrade').length,
    manualRequired: items.filter((i) => i.action === 'manual-required').length,
    items,
  };
}

function resolveWindowsSafeInvocation(binary, args, env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  if (platform !== 'win32' || typeof binary !== 'string') {
    return { binary, args: [...args] };
  }
  const lower = binary.toLowerCase();
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) {
    return { binary, args: [...args] };
  }
  // Prefer a regular non-symlink sibling .ps1 executed directly via pwsh/powershell (`shell: false`).
  const siblingPs1 = binary.slice(0, -4) + '.ps1';
  try {
    const st = fs.lstatSync(siblingPs1);
    if (!st.isSymbolicLink() && st.isFile()) {
      const pwsh =
        findExecutable('pwsh', env, {
          platform,
          includeDefaultDirs: options.includeDefaultDirs,
          allowedExtensions: ['.exe'],
        }) ||
        findExecutable('powershell', env, {
          platform,
          includeDefaultDirs: options.includeDefaultDirs,
          allowedExtensions: ['.exe'],
        }) ||
        'powershell.exe';
      return {
        binary: pwsh,
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, ...args],
      };
    }
  } catch {
    // Fall back to invoking binary directly with shell: false
  }
  return { binary, args: [...args] };
}

function redactHomeInString(val, homePrefixes) {
  if (typeof val !== 'string' || !val) return val;
  let out = val;
  for (const prefix of homePrefixes) {
    if (out.includes(prefix)) {
      out = out.split(prefix).join('~');
    }
  }
  return out;
}

function redactInstallReport(report, env = process.env) {
  const prefixes = [];
  const seen = new Set();
  const addPrefix = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const trimmed = raw.trim().replace(/(?<![\\/])[\\/]+$/, '');
    if (!trimmed || trimmed === '/' || trimmed === '\\') return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      prefixes.push(trimmed);
    }
    try {
      const real = fs.realpathSync(trimmed).replace(/(?<![\\/])[\\/]+$/, '');
      if (real && real !== '/' && real !== '\\' && !seen.has(real)) {
        seen.add(real);
        prefixes.push(real);
      }
    } catch {
      // path may not exist
    }
  };
  addPrefix(getHomeDir(env));
  try {
    addPrefix(require('os').homedir());
  } catch {
    // ignore
  }
  try {
    addPrefix(require('os').userInfo().homedir);
  } catch {
    // ignore
  }
  prefixes.sort((a, b) => b.length - a.length);
  if (prefixes.length === 0) return report;

  return {
    ...report,
    results: Array.isArray(report.results)
      ? report.results.map((r) => ({
          ...r,
          installedPath: redactHomeInString(r.installedPath, prefixes),
          binary: redactHomeInString(r.binary, prefixes),
          args: Array.isArray(r.args) ? r.args.map((a) => redactHomeInString(a, prefixes)) : r.args,
          error: redactHomeInString(r.error, prefixes),
        }))
      : [],
  };
}

function capInstallReport(report, maxBytes = MAX_INSTALL_OUTPUT_BYTES) {
  const limit = Math.max(256, Number(maxBytes) || MAX_INSTALL_OUTPUT_BYTES);
  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= limit;

  const base = {
    ...report,
    results: Array.isArray(report.results) ? report.results.map((r) => ({ ...r })) : [],
    truncated: Boolean(report.truncated),
  };
  if (fits(base)) return base;

  // Stage 1: trim optional verbose text fields on results.
  const trimmed = {
    ...base,
    results: base.results.map((r) => {
      const next = { ...r };
      if (typeof next.error === 'string' && next.error.length > 120) {
        next.error = `${next.error.slice(0, 117)}...`;
      }
      if (typeof next.note === 'string' && next.note.length > 120) {
        next.note = `${next.note.slice(0, 117)}...`;
      }
      return next;
    }),
    truncated: true,
  };
  if (fits(trimmed)) return trimmed;

  // Stage 2: compact result records to essential fields.
  const compactResults = trimmed.results.map((r) => ({
    id: r.id,
    category: r.category,
    installed: Boolean(r.installed),
    action: r.action,
    status: r.status,
    ok: Boolean(r.ok),
    manager: r.manager || null,
    command: r.command || null,
  }));
  const stage2 = { ...trimmed, results: compactResults, truncated: true };
  if (fits(stage2)) return stage2;

  // Stage 3: binary-search drop trailing result rows until within limit.
  let lo = 0;
  let hi = compactResults.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const probe = {
      ...stage2,
      results: compactResults.slice(0, mid),
      omittedCount: compactResults.length - mid,
      truncated: true,
    };
    if (fits(probe)) lo = mid;
    else hi = mid - 1;
  }

  const stage3 = {
    ...stage2,
    results: compactResults.slice(0, lo),
    omittedCount: compactResults.length - lo,
    truncated: true,
  };
  if (fits(stage3)) return stage3;

  // Stage 4: minimal fallback envelope for very small custom maxBytes.
  return {
    schemaVersion: stage2.schemaVersion || 1,
    platform: stage2.platform,
    dryRun: Boolean(stage2.dryRun),
    results: [],
    omittedCount: compactResults.length,
    truncated: true,
  };
}

function executeInstallPlan(plan, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const checkOnly = Boolean(options.checkOnly);
  const env = scrubChildEnv(options.env || process.env);
  const spawnFn = options.spawnFn || spawnSync;
  const failFast = Boolean(options.failFast);
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 300000);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const results = [];
  for (const item of plan.items) {
    if (item.action === 'already-installed') {
      const rec = { ...item, status: 'skipped-installed', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'blocked-enclave') {
      const rec = { ...item, status: 'blocked-enclave', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'manual-required' || !item.binary) {
      const rec = { ...item, status: 'manual-required', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (dryRun) {
      const rec = { ...item, status: item.action === 'upgrade' ? 'would-upgrade' : 'would-install', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }

    const execArgs = item.usesSudo && !options.inheritStdio
      ? ['-n', ...item.args]
      : [...item.args];
    const inv = resolveWindowsSafeInvocation(item.binary, execArgs, env, {
      platform: plan.platform,
      includeDefaultDirs: options.includeDefaultDirs,
    });
    const res = spawnFn(inv.binary, inv.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    const ok = Boolean(res) && !res.error && res.status === 0;
    const rec = {
      ...item,
      status: ok ? 'installed' : 'failed',
      ok,
      exitCode: res && typeof res.status === 'number' ? res.status : -1,
      error: res && res.error
        ? res.error.message
        : (!ok ? String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 400) : null),
    };
    results.push(rec);
    if (onProgress) onProgress(rec);
    if (!ok && failFast) break;
  }

  const installedCount = results.filter((r) => r.status === 'installed').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const manualCount = results.filter((r) => r.status === 'manual-required').length;

  return {
    schemaVersion: 1,
    platform: plan.platform,
    dryRun,
    checkOnly,
    managers: plan.managers,
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      installed: installedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
      failed: failedCount,
      manualRequired: manualCount,
    },
    results,
  };
}

function parseCsvFlagValues(rawValue, flagName) {
  const parts = String(rawValue || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return parts;
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    checkOnly: false,
    upgrade: false,
    enclave: false,
    json: false,
    noSudo: false,
    failFast: false,
    help: false,
    platform: null,
    categories: [],
    tools: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--check' || a === '--list') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (a === '--upgrade' || a === '--update') {
      opts.upgrade = true;
    } else if (a === '--enclave') {
      opts.enclave = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--no-sudo') {
      opts.noSudo = true;
    } else if (a === '--fail-fast') {
      opts.failFast = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--platform') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --platform');
      }
      opts.platform = next;
      i += 1;
    } else if (a.startsWith('--platform=')) {
      const val = a.slice('--platform='.length).trim();
      if (!val) throw new Error('Missing value for --platform');
      opts.platform = val;
    } else if (a === '--category' || a === '--categories') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${a}`);
      }
      opts.categories.push(...parseCsvFlagValues(next, a));
      i += 1;
    } else if (a.startsWith('--category=') || a.startsWith('--categories=')) {
      const val = a.slice(a.indexOf('=') + 1);
      opts.categories.push(...parseCsvFlagValues(val, a.slice(0, a.indexOf('='))));
    } else if (a === '--tool' || a === '--tools') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${a}`);
      }
      opts.tools.push(...parseCsvFlagValues(next, a));
      i += 1;
    } else if (a.startsWith('--tool=') || a.startsWith('--tools=')) {
      const val = a.slice(a.indexOf('=') + 1);
      opts.tools.push(...parseCsvFlagValues(val, a.slice(0, a.indexOf('='))));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function formatUsage() {
  return [
    'CrewFlashMob Cross-Platform Local CLI Tool Installer (macOS / Linux / Windows)',
    '',
    'Usage: node scripts/install-tools.js [options]  (or: npm run install:tools -- [options])',
    '',
    'Options:',
    '  --check, --list                 Show installed vs. missing status for local CLI tools',
    '  --dry-run                       Preview exact install plan without installing anything',
    '  --upgrade, --update             Upgrade already-installed tools (e.g., crew-graph via cargo --force / release)',
    '  --enclave                       Hard-block remote downloads/installs (local check only)',
    '  --category <csv>                Filter by category: graph, context, telemetry, all',
    '  --tools <csv>                   Install specific tool IDs only (comma-separated)',
    '  --platform <darwin|linux|win32> Override OS target for --check/--dry-run inspection',
    '  --no-sudo                       Skip Linux root package managers (user-space only)',
    '  --fail-fast                     Stop on first install failure (default: continue)',
    '  --json                          Output compact machine-readable JSON (<= 8 KiB)',
    '  -h, --help                      Show this help text',
    '',
    `Supported tools (${Object.keys(TOOL_CATALOG).length}):`,
    `  ${Object.keys(TOOL_CATALOG).join(', ')}`,
    '',
    'Note: CrewFlashMob NEVER auto-installs CLI binaries; this installer is strictly opt-in.',
  ].join('\n');
}

function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || ((line) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr || ((line) => process.stderr.write(`${line}\n`));
  const env = io.env || process.env;

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    stderr(`[crew-flashmob-install-tools] ${err.message}`);
    return 2;
  }

  if (opts.help) {
    stdout(formatUsage());
    return 0;
  }

  let plan;
  try {
    plan = buildInstallPlan({
      env,
      platform: opts.platform || io.platform || process.platform,
      categories: opts.categories,
      tools: opts.tools,
      noSudo: opts.noSudo,
      upgrade: opts.upgrade,
      enclave: opts.enclave,
      managers: io.managers,
      includeDefaultDirs: io.includeDefaultDirs,
      skipDetectInstalled: io.skipDetectInstalled,
      skipVersionProbe: io.skipVersionProbe,
      versionSpawnFn: io.versionSpawnFn,
      isRoot: io.isRoot,
    });
  } catch (err) {
    stderr(`[crew-flashmob-install-tools] ${err.message}`);
    return 2;
  }

  if (!opts.json) {
    stdout(
      `CrewFlashMob Tool Installer (${plan.platform}) — detected package managers: `
      + `${plan.managers.join(', ') || 'none'}`
    );
  }

  const report = executeInstallPlan(plan, {
    env,
    dryRun: opts.dryRun,
    checkOnly: opts.checkOnly,
    failFast: opts.failFast,
    spawnFn: io.spawnFn,
    includeDefaultDirs: io.includeDefaultDirs,
    inheritStdio: !opts.json && !opts.dryRun && !io.spawnFn,
    onProgress: (rec) => {
      if (opts.json) return;
      const idCol = rec.id.padEnd(14);
      const catCol = rec.category.padEnd(9);
      if (rec.status === 'skipped-installed') {
        const verSuffix = rec.installedVersion
          ? ` (v${rec.installedVersion}${rec.outdated ? `, OUTDATED < v${rec.minVersion}; run \`crew-flashmob graph upgrade\`` : ''})`
          : '';
        stdout(`  [ok]      ${idCol} (${catCol}) already installed at ${rec.installedPath}${verSuffix}`);
      } else if (rec.status === 'would-install' || rec.status === 'would-upgrade') {
        stdout(`  [plan]    ${idCol} (${catCol}) -> ${rec.command}`);
      } else if (rec.status === 'blocked-enclave') {
        stdout(`  [enclave] ${idCol} (${catCol}) ${rec.note}`);
      } else if (rec.status === 'installed') {
        stdout(`  [added]   ${idCol} (${catCol}) installed via ${rec.manager}`);
      } else if (rec.status === 'manual-required') {
        stdout(`  [manual]  ${idCol} (${catCol}) ${rec.note}`);
      } else {
        stdout(`  [failed]  ${idCol} (${catCol}) ${rec.command} -> ${rec.error || `exit ${rec.exitCode}`}`);
      }
    },
  });

  if (opts.json) {
    const redacted = redactInstallReport(report, env);
    const capped = capInstallReport(redacted, MAX_INSTALL_OUTPUT_BYTES - 1);
    stdout(JSON.stringify(capped));
  } else {
    const s = report.summary;
    stdout('');
    stdout(
      `Summary: total=${s.total} installed=${s.alreadyInstalled + s.installed} `
      + (opts.dryRun ? `wouldInstall=${s.wouldInstall} ` : `newlyInstalled=${s.installed} failed=${s.failed} `)
      + `manualRequired=${s.manualRequired}`
    );
    if (!opts.dryRun && s.installed > 0) {
      const hint = plan.platform === 'win32'
        ? 'Ensure %USERPROFILE%\\.cargo\\bin, %USERPROFILE%\\.local\\bin, and %USERPROFILE%\\scoop\\shims are on PATH.'
        : 'Ensure ~/.cargo/bin and ~/.local/bin are on PATH, then run `npm run tools:check` to verify.';
      stdout(`Tip: ${hint}`);
    }
  }

  if (!opts.dryRun && (report.summary.failed > 0 || report.summary.manualRequired > 0)) {
    return 1;
  }
  return 0;
}

function main(argv = process.argv.slice(2)) {
  const code = runCli(argv);
  if (code !== 0) {
    process.exit(code);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  MAX_INSTALL_OUTPUT_BYTES,
  ALLOWED_WIN_PATHEXT,
  VALID_CATEGORIES,
  SCRUBBED_ENV_KEYS,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  filterWindowsPathext,
  scrubChildEnv,
  normalizePlatform,
  findExecutable,
  detectPackageManagers,
  detectToolBinary,
  selectTargetTools,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  capInstallReport,
  executeInstallPlan,
  parseCliArgs,
  formatUsage,
  runCli,
  main,
};
