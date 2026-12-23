#!/usr/bin/env node
'use strict';
/**
 * Public Crew Universe Personas Installer for CrewFlashMob (Zero-Dependency)
 *
 * Clones/updates all 16 public Crew persona repositories under openasocket/
 * and syncs CrewFlashMob + every selected persona across all detected local
 * AI coding harnesses (Claude Code, OpenAI Codex, Antigravity CLI, Grok CLI,
 * Gemini CLI, Cursor, GitHub Copilot CLI, Pi / Oh My Pi, OpenCode).
 *
 * 100% standalone & public — never depends on private Crew or crew-bench repos.
 * Fail-closed against symlinks (`lstatSync`) and shell injection (`shell: false`).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');
const {
  SUPPORTED_HARNESSES,
  HARNESS_LABELS,
  parseHarnessValues,
  normalizeSelectedHarnesses,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  findBinaryOnPath,
  discoverClaudeConfigRoots,
  scrubChildEnv,
  syncAllHarnesses,
  formatSyncReport,
} = require('./install-all');
const {
  normalizePersonaMode,
  resolvePersonaMode,
  normalizePersonaCommands,
  resolvePersonaCommands,
  applyManagedPersonasMode,
  formatManagedPersonasSummary,
} = require('./managed-personas-mode');

const ROOT = path.resolve(__dirname, '..');
const GITHUB_OWNER = 'openasocket';
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_INSTALLER_SCRIPT_SCAN_BYTES = 512 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const INSTALLER_TIMEOUT_MS = 120_000;

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
]);

/**
 * Canonical roster of all 16 public Crew persona repositories.
 * Private repos (`Crew`, `crew-bench`) are intentionally excluded.
 */
const PUBLIC_PERSONAS = Object.freeze([
  Object.freeze({ id: 'neckbeard', handle: 'NeckBeard', repo: 'NeckBeard', squad: 'build', kind: 'universal' }),
  Object.freeze({ id: 'rainmaker', handle: 'RainMaker', repo: 'RainMaker', squad: 'build', kind: 'universal' }),
  Object.freeze({ id: 'edgelord', handle: 'EdgeLord', repo: 'EdgeLord', squad: 'build', kind: 'universal' }),
  Object.freeze({ id: 'propellerhead', handle: 'PropellerHead', repo: 'PropellerHead', squad: 'build', kind: 'universal' }),
  Object.freeze({ id: 'hipster', handle: 'Hipster', repo: 'Hipster', squad: 'build', kind: 'universal' }),
  Object.freeze({ id: 'headhoncho', handle: 'HeadHoncho', repo: 'HeadHoncho', squad: 'governance', kind: 'universal' }),
  Object.freeze({ id: 'infrasmith', handle: 'InfraSmith', repo: 'InfraSmith', squad: 'ops', kind: 'universal' }),
  Object.freeze({ id: 'storyteller', handle: 'StoryTeller', repo: 'StoryTeller', squad: 'growth', kind: 'universal' }),
  Object.freeze({ id: 'cloutchaser', handle: 'CloutChaser', repo: 'CloutChaser', squad: 'growth', kind: 'universal' }),
  Object.freeze({ id: 'userchamp', handle: 'UserChamp', repo: 'UserChamp', squad: 'ops', kind: 'universal' }),
  Object.freeze({ id: 'redline', handle: 'RedLine', repo: 'RedLine', squad: 'ops', kind: 'universal' }),
  Object.freeze({ id: 'measureup', handle: 'MeasureUp', repo: 'MeasureUp', squad: 'growth', kind: 'universal' }),
  Object.freeze({ id: 'dealmaker', handle: 'DealMaker', repo: 'DealMaker', squad: 'growth', kind: 'universal' }),
  Object.freeze({ id: 'pacemaker', handle: 'PaceMaker', repo: 'PaceMaker', squad: 'delivery', kind: 'universal' }),
  Object.freeze({ id: 'tinfoil', handle: 'TinFoil', repo: 'TinFoil', squad: 'domaincraft', kind: 'domaincraft' }),
  Object.freeze({ id: 'cipherpunk', handle: 'CipherPunk', repo: 'CipherPunk', squad: 'domaincraft', kind: 'domaincraft' }),
]);

const PERSONA_BY_ID = new Map(PUBLIC_PERSONAS.map((p) => [p.id, p]));
const PERSONA_BY_REPO_LOWER = new Map(PUBLIC_PERSONAS.map((p) => [p.repo.toLowerCase(), p]));
const SUPPORTED_HARNESS_LIST = Object.freeze([...SUPPORTED_HARNESSES]);

const FOUNDING_FIVE_IDS = Object.freeze([
  'neckbeard',
  'rainmaker',
  'edgelord',
  'propellerhead',
  'hipster',
]);

const PERSONA_PRESETS = Object.freeze({
  all: Object.freeze(PUBLIC_PERSONAS.map((p) => p.id)),
  'founding-5': FOUNDING_FIVE_IDS,
  founding5: FOUNDING_FIVE_IDS,
  build: FOUNDING_FIVE_IDS,
  executive: Object.freeze(PUBLIC_PERSONAS.filter((p) => !FOUNDING_FIVE_IDS.includes(p.id)).map((p) => p.id)),
  ops: Object.freeze(['infrasmith', 'userchamp', 'redline']),
  growth: Object.freeze(['storyteller', 'cloutchaser', 'measureup', 'dealmaker']),
});

const CANONICAL_PRESET_NAMES = Object.freeze(['all', 'founding-5', 'executive', 'build', 'ops', 'growth']);

function parsePresetValue(raw, flagName = '--preset') {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`Missing value for ${flagName}. Valid presets: ${CANONICAL_PRESET_NAMES.join(', ')}`);
  }
  const key = raw.trim().toLowerCase();
  const preset = PERSONA_PRESETS[key];
  if (!preset) {
    throw new Error(`Unknown preset "${raw.trim()}" for ${flagName}. Valid presets: ${CANONICAL_PRESET_NAMES.join(', ')}`);
  }
  return [...preset];
}

function personaRepoUrl(persona) {
  return `https://github.com/${GITHUB_OWNER}/${persona.repo}.git`;
}

function defaultReposDir(env = process.env, home = os.homedir()) {
  const override = typeof env.CREW_PERSONAS_DIR === 'string' ? env.CREW_PERSONAS_DIR.trim() : '';
  if (override) return path.resolve(override);
  const xdgData = typeof env.XDG_DATA_HOME === 'string' ? env.XDG_DATA_HOME.trim() : '';
  if (xdgData) return path.join(path.resolve(xdgData), 'crew-flashmob', 'repos');
  return path.join(path.resolve(home), '.local', 'share', 'crew-flashmob', 'repos');
}

function parsePersonaValues(raw, flagName = '--persona') {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`Missing value for ${flagName}. Expected comma-separated persona slug(s) or preset (e.g. founding-5, all, neckbeard,edgelord,tinfoil).`);
  }
  const out = [];
  for (const part of raw.split(',')) {
    const key = part.trim().toLowerCase();
    if (!key) continue;
    if (Object.prototype.hasOwnProperty.call(PERSONA_PRESETS, key)) {
      for (const id of PERSONA_PRESETS[key]) {
        if (!out.includes(id)) out.push(id);
      }
      continue;
    }
    const match = PERSONA_BY_ID.get(key) || PERSONA_BY_REPO_LOWER.get(key);
    if (!match) {
      throw new Error(
        `Unknown persona "${part.trim()}" for ${flagName}. Valid presets: ${CANONICAL_PRESET_NAMES.join(', ')}. Valid personas: ${PUBLIC_PERSONAS.map((p) => p.id).join(', ')}`
      );
    }
    if (!out.includes(match.id)) out.push(match.id);
  }
  if (out.length === 0) {
    throw new Error(`Missing value for ${flagName}. Valid personas: ${PUBLIC_PERSONAS.map((p) => p.id).join(', ')}`);
  }
  return out;
}

function parseInteractiveSelection(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('No personas selected.');
  }
  const out = [];
  for (const part of trimmed.split(/[,\s]+/)) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (/^\d+$/.test(token)) {
      const idx = Number.parseInt(token, 10);
      if (idx < 1 || idx > PUBLIC_PERSONAS.length) {
        throw new Error(`Selection number ${idx} is out of range (1..${PUBLIC_PERSONAS.length}).`);
      }
      const id = PUBLIC_PERSONAS[idx - 1].id;
      if (!out.includes(id)) out.push(id);
      continue;
    }
    for (const id of parsePersonaValues(token, 'selection')) {
      if (!out.includes(id)) out.push(id);
    }
  }
  if (out.length === 0) {
    throw new Error('No personas selected.');
  }
  return out;
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'install', // 'install' | 'status' | 'optimize-hooks'
    dryRun: false,
    json: false,
    autoPull: true,
    linkBin: true,
    mirrorSkills: false,
    includeFlashmob: true,
    interactive: false,
    help: false,
    antigravityMode: undefined,
    personaMode: undefined,
    personaCommands: undefined,
    noDispatcher: false,
    harnesses: [],
    personas: [],
    reposDir: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--install' || arg === '--all') {
      opts.mode = 'install';
    } else if (arg === '--update' || arg === '--pull') {
      opts.mode = 'install';
      opts.autoPull = true;
    } else if (arg === '--status' || arg === '--list') {
      opts.mode = 'status';
    } else if (arg === '--optimize-hooks') {
      opts.mode = 'optimize-hooks';
    } else if (arg === '--standalone-personas') {
      opts.personaMode = 'standalone';
    } else if (arg === '--no-hook-dispatcher') {
      opts.noDispatcher = true;
    } else if (arg === '--persona-mode' || arg.startsWith('--persona-mode=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--persona-mode='.length) : argv[++i];
      opts.personaMode = normalizePersonaMode(value, '--persona-mode', { requireValue: true });
    } else if (arg === '--persona-commands' || arg.startsWith('--persona-commands=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--persona-commands='.length) : argv[++i];
      opts.personaCommands = normalizePersonaCommands(value, '--persona-commands', { requireValue: true });
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-pull') {
      opts.autoPull = false;
    } else if (arg === '--no-bin-link') {
      opts.linkBin = false;
    } else if (arg === '--mirror-skills') {
      opts.mirrorSkills = true;
    } else if (arg === '--personas-only') {
      opts.includeFlashmob = false;
    } else if (arg === '--all-harnesses') {
      opts.harnesses = [];
    } else if (arg === '--all-personas') {
      for (const id of PERSONA_PRESETS.all) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
    } else if (arg === '--founding-5' || arg === '--founding5') {
      for (const id of FOUNDING_FIVE_IDS) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
    } else if (arg === '-i' || arg === '--interactive') {
      opts.interactive = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--antigravity-skills') {
      opts.antigravityMode = 'skills';
    } else if (arg === '--antigravity-agents') {
      opts.antigravityMode = 'agents';
    } else if (arg.startsWith('--antigravity-mode=')) {
      opts.antigravityMode = normalizeAntigravityMode(
        arg.slice('--antigravity-mode='.length),
        '--antigravity-mode',
        { requireValue: true }
      );
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--preset='.length) : argv[++i];
      for (const id of parsePresetValue(value, '--preset')) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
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
      for (const id of parsePersonaValues(value, flagName)) {
        if (!opts.personas.includes(id)) opts.personas.push(id);
      }
    } else if (arg === '--repos-dir' || arg.startsWith('--repos-dir=')) {
      const hasEq = arg.includes('=');
      const value = hasEq ? arg.slice('--repos-dir='.length) : argv[++i];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error('Missing value for --repos-dir');
      }
      opts.reposDir = path.resolve(value.trim());
    } else {
      throw new Error(`Unknown option: ${arg.slice(0, 80)}`);
    }
  }
  return opts;
}

function formatUsage() {
  return [
    'CrewFlashMob Public Personas Installer (CrewFlashMob + all 16 public Crew personas)',
    '',
    'Usage:',
    '  node scripts/install-personas.js [options]',
    '',
    'Persona Selection:',
    '  --all-personas                      Install/sync all 16 public personas (default)',
    '  --founding-5                        Install/sync the Founding 5 (NeckBeard, RainMaker, EdgeLord, PropellerHead, Hipster)',
    `  --preset <name>                     Select a preset (${CANONICAL_PRESET_NAMES.join(', ')}); composable with --persona`,
    '  --persona <slug[,slug...]>          Select any persona(s) or preset (repeatable/CSV; alias: --personas)',
    `                                      Available: ${PUBLIC_PERSONAS.map((p) => p.id).join(', ')}`,
    '  -i, --interactive                   Interactively choose All 16, Founding 5, or a custom selection (TTY)',
    '',
    'Options:',
    '  --install, --update, --pull         Clone/update public persona repos and sync harnesses (default)',
    '  --status, --list                    Inspect local checkouts, versions, and Crew registry status',
    '  --optimize-hooks                    Optimize already-installed personas (managed mode + JIT dispatcher) without pulling',
    '  --persona-mode=<managed|standalone> Managed (default: 0 per-persona hooks + JIT dispatcher) or standalone (reversible)',
    '  --persona-commands=<primary|all|none> Claude /command skills to mirror in managed mode (default: primary 16)',
    '  --standalone-personas               Shorthand for --persona-mode=standalone',
    '  --no-hook-dispatcher                Skip wiring the shared JIT hook dispatcher in managed mode',
    '  --harness <id[,id...]>              Limit install to selected harness(es) (repeatable/CSV; alias: --harnesses)',
    `                                      Allowed: ${SUPPORTED_HARNESS_LIST.join(', ')}`,
    '  --all-harnesses                     Sync all detected harnesses (default)',
    '  --antigravity-mode=<skills|agents>  Antigravity mode: skills (1x default) or agents (reversible)',
    '  --antigravity-skills                Shorthand for --antigravity-mode=skills',
    '  --antigravity-agents                Shorthand for --antigravity-mode=agents',
    '  --personas-only                     Skip syncing CrewFlashMob itself; only sync selected personas',
    '  --repos-dir <path>                  Directory for cloned persona repos (default: ~/.local/share/crew-flashmob/repos)',
    '  --mirror-skills                     Also copy CrewFlashMob skills into ~/.<harness>/skills/',
    '  --no-bin-link                       Skip creating ~/.local/bin/crew-flashmob & crew-mob shims',
    '  --no-pull                           Skip git pull --ff-only on existing local checkouts',
    '  --dry-run                           Preview clone/pull/sync actions without writing files',
    '  --json                              Emit structured JSON report',
    '  -h, --help                          Show usage',
  ].join('\n');
}

function defaultRunProcess(binary, args, env, timeoutMs, cwd) {
  const childEnv = scrubChildEnv(env);
  childEnv.GIT_TERMINAL_PROMPT = '0';
  const res = spawnSync(binary, args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    status: typeof res.status === 'number' ? res.status : null,
    stdout: String(res.stdout || ''),
    stderr: res.error ? res.error.message : String(res.stderr || ''),
  };
}

function isExpectedOriginUrl(rawUrl, persona) {
  const trimmed = String(rawUrl || '').trim();
  const slug = `${GITHUB_OWNER}/${persona.repo}`.toLowerCase();
  const normalized = trimmed.replace(/\.git$/i, '').toLowerCase();
  return (
    normalized === `https://github.com/${slug}` ||
    normalized === `git@github.com:${slug}` ||
    normalized === `ssh://git@github.com/${slug}`
  );
}

function readPersonaManifestSafe(repoDir, expectedId) {
  const manifestPath = path.join(repoDir, 'crew-persona.json');
  const st = assertNotSymlinkIfExists(manifestPath, `${expectedId} crew-persona.json`);
  if (!st || !st.isFile()) return null;
  const raw = readRegularFileBounded(manifestPath, MAX_MANIFEST_BYTES, `${expectedId} crew-persona.json`);
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid crew-persona.json in ${repoDir}: expected JSON object`);
  }
  if (expectedId && typeof parsed.id === 'string' && parsed.id.toLowerCase() !== expectedId.toLowerCase()) {
    throw new Error(`Persona manifest id mismatch in ${repoDir}: expected "${expectedId}", found "${parsed.id}"`);
  }
  return parsed;
}

function resolveSafeInstallerPath(repoDir, manifest) {
  const rel = typeof manifest?.installerScript === 'string' && manifest.installerScript.trim()
    ? manifest.installerScript.trim()
    : 'scripts/install-all.js';
  if (path.isAbsolute(rel)) {
    throw new Error(`Unsafe installerScript path (absolute paths forbidden): ${rel}`);
  }
  const normalizedRel = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (normalizedRel === '..' || normalizedRel.startsWith('../') || normalizedRel.includes('/../')) {
    throw new Error(`Unsafe installerScript path traversal: ${rel}`);
  }
  const resolvedRepo = path.resolve(repoDir);
  const resolvedScript = path.resolve(resolvedRepo, normalizedRel);
  if (resolvedScript !== resolvedRepo && !resolvedScript.startsWith(`${resolvedRepo}${path.sep}`)) {
    throw new Error(`Unsafe installerScript escapes repository root: ${rel}`);
  }
  assertNoAncestorSymlinks(resolvedScript, 'persona installerScript', resolvedRepo);
  const st = assertNotSymlinkIfExists(resolvedScript, 'persona installerScript');
  if (!st || !st.isFile()) {
    throw new Error(`Missing persona installer script: ${normalizedRel}`);
  }
  return { rel: normalizedRel, abs: resolvedScript };
}

function detectInstallerFlags(installerAbsPath) {
  try {
    const src = readRegularFileBounded(installerAbsPath, MAX_INSTALLER_SCRIPT_SCAN_BYTES, 'persona installer');
    return {
      dryRun: src.includes('--dry-run'),
      noPull: src.includes('--no-pull'),
      antigravityMode: src.includes('--antigravity-mode'),
      harness: src.includes('--harness'),
      noHooks: src.includes('--no-hooks'),
    };
  } catch {
    return { dryRun: false, noPull: false, antigravityMode: false, harness: false, noHooks: false };
  }
}

function resolvePersonaCheckoutLocation(persona, { reposDir, explicitReposDir, siblingRoot }) {
  if (!explicitReposDir && siblingRoot) {
    const siblingDir = path.join(siblingRoot, persona.repo);
    try {
      assertNoAncestorSymlinks(siblingDir, `${persona.repo} sibling checkout`, siblingRoot);
      const st = assertNotSymlinkIfExists(siblingDir, `${persona.repo} sibling checkout`);
      if (st && st.isDirectory()) {
        const gitSt = assertNotSymlinkIfExists(path.join(siblingDir, '.git'), `${persona.repo} .git`);
        const manifest = readPersonaManifestSafe(siblingDir, persona.id);
        if (gitSt && manifest) {
          return { dir: siblingDir, source: 'sibling', exists: true };
        }
      }
    } catch {
      // Ignore unsafe/non-matching sibling directory and fall through to managed reposDir
    }
  }
  const managedDir = path.join(reposDir, persona.repo);
  assertNoAncestorSymlinks(managedDir, `${persona.repo} managed checkout`, reposDir);
  const st = assertNotSymlinkIfExists(managedDir, `${persona.repo} managed checkout`);
  if (st && !st.isDirectory()) {
    throw new Error(`Invalid persona checkout path (not a directory): ${managedDir}`);
  }
  return { dir: managedDir, source: 'managed', exists: Boolean(st) };
}

function syncPersonaGitRepo(persona, checkout, { gitBin, autoPull, dryRun, env, runner }) {
  const url = personaRepoUrl(persona);
  if (!checkout.exists) {
    if (dryRun) {
      return { ok: true, action: `would clone ${url}`, cloned: false, pulled: false };
    }
    if (!gitBin) {
      return { ok: false, action: 'git binary not found on PATH', error: 'git not found on PATH' };
    }
    const parentDir = path.dirname(checkout.dir);
    assertNoAncestorSymlinks(parentDir, 'persona repos parent dir');
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const cloneRes = runner(
      gitBin,
      [...HARDENED_GIT_FLAGS, 'clone', '--depth', '1', '--single-branch', url, checkout.dir],
      env,
      GIT_TIMEOUT_MS,
      parentDir
    );
    if (!cloneRes.ok) {
      const detail = (cloneRes.stderr || cloneRes.stdout || 'git clone failed').trim().slice(0, 240);
      return { ok: false, action: `clone failed: ${detail}`, error: detail };
    }
    return { ok: true, action: 'cloned', cloned: true, pulled: false };
  }

  if (!autoPull) {
    return { ok: true, action: 'local checkout (--no-pull)', cloned: false, pulled: false };
  }
  if (!gitBin) {
    return { ok: true, action: 'local checkout (git not on PATH; skipped pull)', cloned: false, pulled: false };
  }

  const branchRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'rev-parse', '--abbrev-ref', 'HEAD'], env, 5000, checkout.dir);
  if (!branchRes.ok || branchRes.stdout.trim() !== 'main') {
    const branch = branchRes.ok ? branchRes.stdout.trim() : 'detached';
    return { ok: true, action: `local checkout (skipped pull: branch ${branch})`, cloned: false, pulled: false };
  }

  const originRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'remote', 'get-url', 'origin'], env, 5000, checkout.dir);
  if (!originRes.ok || !isExpectedOriginUrl(originRes.stdout, persona)) {
    return { ok: true, action: 'local checkout (skipped pull: custom origin)', cloned: false, pulled: false };
  }

  const statusRes = runner(gitBin, [...HARDENED_GIT_FLAGS, 'status', '--porcelain'], env, 5000, checkout.dir);
  if (!statusRes.ok || statusRes.stdout.trim() !== '') {
    return { ok: true, action: 'local checkout (skipped pull: dirty working tree)', cloned: false, pulled: false };
  }

  if (dryRun) {
    return { ok: true, action: 'would pull origin/main (--ff-only)', cloned: false, pulled: false };
  }

  const pullRes = runner(
    gitBin,
    [...HARDENED_GIT_FLAGS, 'pull', '--ff-only', 'origin', 'main', '--tags'],
    env,
    GIT_TIMEOUT_MS,
    checkout.dir
  );
  if (!pullRes.ok) {
    const detail = (pullRes.stderr || pullRes.stdout || 'git pull failed').trim().split(/\r?\n/)[0].slice(0, 160);
    return { ok: true, action: `local checkout (pull skipped: ${detail})`, cloned: false, pulled: false };
  }
  return { ok: true, action: 'updated origin/main', cloned: false, pulled: true };
}

function buildPersonaInstallerArgs(manifest, flags, { selectedHarnesses, antigravityMode, personaMode = 'managed', dryRun }) {
  const argv = [];
  if (selectedHarnesses && selectedHarnesses.size > 0) {
    const targetList = [...selectedHarnesses];
    const cap = manifest && manifest.installerTargets;
    const capHarnesses = Array.isArray(cap?.harnesses) ? cap.harnesses : [];
    const unsupported = targetList.filter((h) => !capHarnesses.includes(h));
    if (!cap || cap.flag !== '--harness' || unsupported.length > 0) {
      return {
        ok: false,
        error: `persona installer does not declare --harness support for: ${unsupported.join(', ') || targetList.join(', ')}`,
      };
    }
    argv.push('--harness', targetList.join(','));
  }
  if (flags.antigravityMode) {
    argv.push(`--antigravity-mode=${antigravityMode}`);
  }
  if (personaMode === 'managed' && flags.noHooks) {
    argv.push('--no-hooks');
  }
  if (flags.noPull) {
    argv.push('--no-pull');
  }
  if (dryRun && flags.dryRun) {
    argv.push('--dry-run');
  }
  return { ok: true, argv };
}

function readRegistryPresenceIds(env = process.env) {
  try {
    const regDir = path.join(resolveCrewConfigDir(env), 'registry', 'personas');
    assertNoAncestorSymlinks(regDir, 'crew registry personas dir');
    const st = assertNotSymlinkIfExists(regDir, 'crew registry personas dir');
    if (!st || !st.isDirectory()) return new Set();
    const out = new Set();
    for (const entry of fs.readdirSync(regDir)) {
      if (entry.endsWith('.json')) {
        out.add(entry.slice(0, -'.json'.length).toLowerCase());
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

function getPersonasStatus(options = {}) {
  const env = options.env || process.env;
  const home = options.home || env.HOME || os.homedir();
  const explicitReposDir = Boolean(options.reposDir || (typeof env.CREW_PERSONAS_DIR === 'string' && env.CREW_PERSONAS_DIR.trim()));
  const reposDir = options.reposDir ? path.resolve(options.reposDir) : defaultReposDir(env, home);
  const siblingRoot = options.siblingRoot !== undefined ? options.siblingRoot : path.dirname(ROOT);
  const selectedIds = Array.isArray(options.personas) && options.personas.length > 0
    ? new Set(options.personas)
    : null;
  const registryIds = readRegistryPresenceIds(env);

  const personas = PUBLIC_PERSONAS
    .filter((p) => !selectedIds || selectedIds.has(p.id))
    .map((persona) => {
      try {
        const checkout = resolvePersonaCheckoutLocation(persona, { reposDir, explicitReposDir, siblingRoot });
        const manifest = checkout.exists ? readPersonaManifestSafe(checkout.dir, persona.id) : null;
        return {
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          kind: persona.kind,
          checkedOut: checkout.exists,
          source: checkout.exists ? checkout.source : null,
          localPath: checkout.exists ? checkout.dir : null,
          version: manifest?.version || null,
          registered: registryIds.has(persona.id),
        };
      } catch (err) {
        return {
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          kind: persona.kind,
          checkedOut: false,
          source: null,
          localPath: null,
          version: null,
          registered: registryIds.has(persona.id),
          error: err.message,
        };
      }
    });

  return {
    mode: 'status',
    reposDir,
    flashmobRegistered: registryIds.has('flashmob'),
    total: personas.length,
    checkedOutCount: personas.filter((p) => p.checkedOut).length,
    registeredCount: personas.filter((p) => p.registered).length,
    personas,
  };
}

function installPersonas(options = {}) {
  const env = options.env || process.env;
  const home = options.home || env.HOME || os.homedir();
  const dryRun = Boolean(options.dryRun);
  const autoPull = options.autoPull !== false;
  const includeFlashmob = options.includeFlashmob !== false;
  const antigravityMode = resolveAntigravityMode(options, env);
  const personaMode = resolvePersonaMode(options, env);
  const personaCommands = resolvePersonaCommands(options, env);
  const noDispatcher = Boolean(options.noDispatcher);
  const selectedHarnesses = normalizeSelectedHarnesses(options.harnesses);
  const explicitReposDir = Boolean(options.reposDir || (typeof env.CREW_PERSONAS_DIR === 'string' && env.CREW_PERSONAS_DIR.trim()));
  const reposDir = options.reposDir ? path.resolve(options.reposDir) : defaultReposDir(env, home);
  const siblingRoot = options.siblingRoot !== undefined ? options.siblingRoot : path.dirname(ROOT);
  const runner = typeof options.runProcess === 'function' ? options.runProcess : defaultRunProcess;
  const nodeBin = options.nodeBin || process.execPath;
  const gitBin = options.gitBin !== undefined ? options.gitBin : findBinaryOnPath('git', env);

  const selectedIds = Array.isArray(options.personas) && options.personas.length > 0
    ? new Set(options.personas)
    : null;
  const targets = PUBLIC_PERSONAS.filter((p) => !selectedIds || selectedIds.has(p.id));

  let flashmobReport = null;
  if (includeFlashmob) {
    flashmobReport = syncAllHarnesses({
      dryRun,
      autoPull,
      linkBin: options.linkBin !== false,
      mirrorSkills: Boolean(options.mirrorSkills),
      antigravityMode,
      harnesses: selectedHarnesses ? [...selectedHarnesses] : [],
      env,
      home,
    });
  }

  // Validate reposDir upfront (fail closed on symlinks)
  assertNoAncestorSymlinks(reposDir, 'persona repos directory');
  const reposDirSt = assertNotSymlinkIfExists(reposDir, 'persona repos directory');
  if (reposDirSt && !reposDirSt.isDirectory()) {
    throw new Error(`Invalid --repos-dir (must be a directory): ${reposDir}`);
  }

  const claudeBin = !selectedHarnesses || selectedHarnesses.has('claude') ? findBinaryOnPath('claude', env) : null;
  const claudeRoots = !selectedHarnesses || selectedHarnesses.has('claude')
    ? discoverClaudeConfigRoots(home, env, claudeBin)
    : [];
  const secondaryClaudeRoots = claudeRoots.length > 1 ? claudeRoots.slice(1) : [];

  const results = [];
  for (const persona of targets) {
    try {
      const checkout = resolvePersonaCheckoutLocation(persona, { reposDir, explicitReposDir, siblingRoot });
      const gitSync = syncPersonaGitRepo(persona, checkout, { gitBin, autoPull, dryRun, env, runner });
      if (!gitSync.ok) {
        results.push({
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          ok: false,
          localPath: checkout.dir,
          gitAction: gitSync.action,
          installAction: 'skipped (repo sync failed)',
          error: gitSync.error,
        });
        continue;
      }

      if (!checkout.exists && dryRun) {
        results.push({
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          ok: true,
          localPath: checkout.dir,
          gitAction: gitSync.action,
          installAction: 'would run scripts/install-all.js after clone',
        });
        continue;
      }

      const manifest = readPersonaManifestSafe(checkout.dir, persona.id);
      const installer = resolveSafeInstallerPath(checkout.dir, manifest);
      const flags = detectInstallerFlags(installer.abs);
      const argPlan = buildPersonaInstallerArgs(manifest, flags, {
        selectedHarnesses,
        antigravityMode,
        personaMode,
        dryRun,
      });
      if (!argPlan.ok) {
        results.push({
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          version: manifest?.version || null,
          ok: false,
          localPath: checkout.dir,
          gitAction: gitSync.action,
          installAction: 'skipped',
          error: argPlan.error,
        });
        continue;
      }

      if (dryRun && !flags.dryRun) {
        results.push({
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          version: manifest?.version || null,
          ok: true,
          localPath: checkout.dir,
          gitAction: gitSync.action,
          installAction: `would run node ${installer.rel}${argPlan.argv.length ? ` ${argPlan.argv.join(' ')}` : ''}`,
        });
        continue;
      }

      const childEnv = {
        ...env,
        HOME: home,
        CREW_ANTIGRAVITY_MODE: antigravityMode,
        CREW_MANAGED_INSTALL: personaMode === 'managed' ? '1' : '0',
      };
      if (claudeRoots.length > 0 && !(typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim())) {
        childEnv.CLAUDE_CONFIG_DIR = claudeRoots[0];
      }
      const runRes = runner(
        nodeBin,
        [installer.abs, ...argPlan.argv],
        childEnv,
        INSTALLER_TIMEOUT_MS,
        checkout.dir
      );
      if (!runRes.ok) {
        const errLine = (runRes.stderr || runRes.stdout || `exit code ${runRes.status}`)
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-2)
          .join(' | ')
          .slice(0, 240);
        results.push({
          id: persona.id,
          handle: persona.handle,
          repo: `${GITHUB_OWNER}/${persona.repo}`,
          squad: persona.squad,
          version: manifest?.version || null,
          ok: false,
          localPath: checkout.dir,
          gitAction: gitSync.action,
          installAction: `failed (${errLine})`,
          error: errLine,
        });
        continue;
      }

      // Sync secondary Claude profiles (e.g. ~/.claude-fyc, ~/.claude-iquint)
      // strictly with `--harness claude` + `CLAUDE_CONFIG_DIR=<profile>` so every
      // isolated Claude Code 2.1.356+ profile has all Crew persona plugins cached.
      let syncedSecondaryProfiles = 0;
      const secondaryErrors = [];
      if (secondaryClaudeRoots.length > 0) {
        const claudeOnlyArgPlan = buildPersonaInstallerArgs(manifest, flags, {
          selectedHarnesses: new Set(['claude']),
          antigravityMode,
          personaMode,
          dryRun,
        });
        const secondaryArgv = claudeOnlyArgPlan.ok ? claudeOnlyArgPlan.argv : argPlan.argv;
        for (const secRoot of secondaryClaudeRoots) {
          const secEnv = {
            ...childEnv,
            CLAUDE_CONFIG_DIR: secRoot,
          };
          const secRes = runner(
            nodeBin,
            [installer.abs, ...secondaryArgv],
            secEnv,
            INSTALLER_TIMEOUT_MS,
            checkout.dir
          );
          if (secRes.ok) {
            syncedSecondaryProfiles += 1;
          } else {
            const secErr = (secRes.stderr || secRes.stdout || `exit code ${secRes.status}`)
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .slice(-1)[0] || `exit code ${secRes.status}`;
            secondaryErrors.push(`${path.basename(secRoot)}: ${secErr.slice(0, 100)}`);
          }
        }
      }

      const profileSuffix = syncedSecondaryProfiles > 0
        ? ` (+${syncedSecondaryProfiles} Claude profile${syncedSecondaryProfiles === 1 ? '' : 's'})`
        : '';
      results.push({
        id: persona.id,
        handle: persona.handle,
        repo: `${GITHUB_OWNER}/${persona.repo}`,
        squad: persona.squad,
        version: manifest?.version || null,
        ok: secondaryErrors.length === 0,
        localPath: checkout.dir,
        gitAction: gitSync.action,
        installAction: secondaryErrors.length > 0
          ? `partial (${secondaryErrors.join('; ').slice(0, 200)})`
          : dryRun
            ? `dry-run OK (v${manifest?.version || '?'})${profileSuffix}`
            : `synced (v${manifest?.version || '?'})${profileSuffix}`,
        ...(secondaryErrors.length > 0 ? { error: secondaryErrors.join('; ') } : {}),
      });
    } catch (err) {
      results.push({
        id: persona.id,
        handle: persona.handle,
        repo: `${GITHUB_OWNER}/${persona.repo}`,
        squad: persona.squad,
        ok: false,
        gitAction: 'error',
        installAction: 'failed',
        error: err.message,
      });
    }
  }

  const managedHooks = applyManagedPersonasMode({
    env,
    home,
    personaMode,
    personaCommands,
    noDispatcher,
    dryRun,
    selectedHarnesses,
    claudeRoots,
    nodeBin,
  });

  const failedCount = results.filter((r) => !r.ok).length;
  return {
    mode: 'install',
    dryRun,
    reposDir,
    antigravityMode,
    personaMode,
    personaCommands,
    selectedHarnesses: selectedHarnesses ? [...selectedHarnesses] : null,
    flashmob: flashmobReport,
    managedHooks,
    total: results.length,
    succeeded: results.length - failedCount,
    failed: failedCount,
    ok: failedCount === 0,
    results,
  };
}

function formatStatusReport(report) {
  const lines = [
    `CrewFlashMob Public Personas Status (${report.checkedOutCount}/${report.total} checked out · ${report.registeredCount}/${report.total} registered)`,
    `Managed repos dir : ${report.reposDir}`,
    `CrewFlashMob reg  : ${report.flashmobRegistered ? 'registered' : 'not registered'}`,
    '─'.repeat(86),
  ];
  for (const p of report.personas) {
    const icon = p.error ? '✗' : (p.checkedOut ? '✓' : '○');
    const ver = p.version ? `v${p.version}` : '—';
    const reg = p.registered ? 'registered' : 'unregistered';
    const loc = p.error ? `error: ${p.error}` : (p.checkedOut ? `${p.source} (${p.localPath})` : 'not cloned yet');
    lines.push(`  ${icon} ${p.handle.padEnd(15)} ${ver.padEnd(9)} ${reg.padEnd(13)} ${loc}`);
  }
  lines.push('─'.repeat(86));
  return lines.join('\n');
}

function formatInstallReport(report) {
  const sections = [];
  if (report.flashmob) {
    sections.push(formatSyncReport(report.flashmob));
    sections.push('');
  }
  const lines = [
    `Crew Public Personas Sync (${report.succeeded}/${report.total} OK${report.dryRun ? ' · DRY RUN' : ''} · antigravity=${report.antigravityMode})`,
    '─'.repeat(86),
  ];
  for (const r of report.results) {
    const icon = r.ok ? '✓' : '✗';
    const ver = r.version ? `v${r.version}` : '—';
    lines.push(`  ${icon} ${r.handle.padEnd(15)} ${ver.padEnd(9)} ${r.gitAction} → ${r.installAction}`);
  }
  lines.push('─'.repeat(86));
  lines.push(`  Managed repos dir : ${report.reposDir}`);
  if (report.selectedHarnesses) {
    lines.push(`  Harnesses         : ${report.selectedHarnesses.map((h) => HARNESS_LABELS[h] || h).join(', ')}`);
  }
  if (report.managedHooks) {
    lines.push(`  Persona hooks     : ${formatManagedPersonasSummary(report.managedHooks)}`);
  }
  sections.push(lines.join('\n'));
  return sections.join('\n');
}

async function promptPersonaSelection({ input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) {
    throw new Error('--interactive requires an interactive TTY. Pass --all-personas, --founding-5, --preset <name>, or --persona <csv> in non-interactive shells.');
  }
  const readline = require('node:readline/promises');
  const rl = readline.createInterface({ input, output });
  try {
    output.write('\nChoose which Crew personas to install:\n');
    output.write('  [1] All 16 public personas (Recommended)\n');
    output.write('  [2] Founding 5 (NeckBeard, RainMaker, EdgeLord, PropellerHead, Hipster)\n');
    output.write('  [3] Custom selection (pick any combination)\n\n');
    const choice = (await rl.question('Selection [1]: ')).trim() || '1';
    if (choice === '1' || choice.toLowerCase() === 'all') {
      return [...PERSONA_PRESETS.all];
    }
    if (choice === '2' || choice.toLowerCase() === 'founding-5' || choice.toLowerCase() === 'founding5') {
      return [...FOUNDING_FIVE_IDS];
    }
    if (choice === '3' || choice.toLowerCase() === 'custom') {
      output.write('\nAvailable public Crew personas:\n');
      PUBLIC_PERSONAS.forEach((p, idx) => {
        const tag = FOUNDING_FIVE_IDS.includes(p.id) ? 'Founding 5' : p.squad;
        output.write(`  [${String(idx + 1).padStart(2)}] ${p.handle.padEnd(15)} (${p.id}, ${tag})\n`);
      });
      output.write('\n');
      const custom = await rl.question('Enter numbers or slugs (comma-separated, e.g. 1,3,16 or neckbeard,edgelord,cipherpunk): ');
      return parseInteractiveSelection(custom);
    }
    return parseInteractiveSelection(choice);
  } finally {
    rl.close();
  }
}

async function runCliMain(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(`${formatUsage()}\n`);
    return 0;
  }
  if (opts.mode === 'status') {
    const report = getPersonasStatus(opts);
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatStatusReport(report)}\n`);
    return 0;
  }
  if (opts.mode === 'optimize-hooks') {
    const env = process.env;
    const home = env.HOME || os.homedir();
    const selectedHarnesses = normalizeSelectedHarnesses(opts.harnesses);
    const claudeBin = !selectedHarnesses || selectedHarnesses.has('claude') ? findBinaryOnPath('claude', env) : null;
    const claudeRoots = !selectedHarnesses || selectedHarnesses.has('claude')
      ? discoverClaudeConfigRoots(home, env, claudeBin)
      : [];
    const flashmob = opts.includeFlashmob !== false
      ? syncAllHarnesses({
          dryRun: opts.dryRun,
          autoPull: false,
          linkBin: opts.linkBin !== false,
          mirrorSkills: Boolean(opts.mirrorSkills),
          antigravityMode: resolveAntigravityMode(opts, env),
          harnesses: selectedHarnesses ? [...selectedHarnesses] : [],
          env,
          home,
        })
      : null;
    const managedHooks = applyManagedPersonasMode({
      env,
      home,
      personaMode: resolvePersonaMode(opts, env),
      personaCommands: resolvePersonaCommands(opts, env),
      noDispatcher: Boolean(opts.noDispatcher),
      dryRun: opts.dryRun,
      selectedHarnesses,
      claudeRoots,
    });
    const out = { mode: 'optimize-hooks', ok: true, flashmob, managedHooks };
    process.stdout.write(
      opts.json
        ? `${JSON.stringify(out, null, 2)}\n`
        : `${flashmob ? `${formatSyncReport(flashmob)}\n\n` : ''}Persona hooks: ${formatManagedPersonasSummary(managedHooks)}\n`
    );
    return 0;
  }
  if (opts.interactive) {
    opts.personas = await promptPersonaSelection();
  }
  const report = installPersonas(opts);
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatInstallReport(report)}\n`);
  return report.ok ? 0 : 1;
}

if (require.main === module) {
  runCliMain(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    });
}

module.exports = {
  GITHUB_OWNER,
  HARDENED_GIT_FLAGS,
  PUBLIC_PERSONAS,
  FOUNDING_FIVE_IDS,
  PERSONA_PRESETS,
  CANONICAL_PRESET_NAMES,
  personaRepoUrl,
  defaultReposDir,
  parsePresetValue,
  parsePersonaValues,
  parseInteractiveSelection,
  parseCliArgs,
  formatUsage,
  isExpectedOriginUrl,
  readPersonaManifestSafe,
  resolveSafeInstallerPath,
  detectInstallerFlags,
  resolvePersonaCheckoutLocation,
  syncPersonaGitRepo,
  buildPersonaInstallerArgs,
  getPersonasStatus,
  installPersonas,
  promptPersonaSelection,
  formatStatusReport,
  formatInstallReport,
};
