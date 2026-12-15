/**
 * Pure, directly testable ESM runtime actions for the CrewFlashMob Claude Code
 * AbovePrompt Band HUD (`hooks/band/register.tsx`).
 *
 * Uses native ES module `export` declarations (required by Claude Code's static
 * plugin analyzer and natively importable by Node.js 18/20/22 `node --test`
 * without JSX or virtual `claude-code` runtime imports).
 *
 * Static-checker invariants:
 * - Always call `$.<noun>.<method>(...)` directly (never probe SDK methods as
 *   runtime values).
 * - Only invoke supported Claude Code EngineInterface methods.
 */

export const SUPPORTED_PROMPT_WEIGHTS = Object.freeze(['lean', 'guided', 'strict']);
export const DEFAULT_AUTO_UPDATE_INTERVAL_HOURS = 8;
export const DEFAULT_STATUS_CACHE_REFRESH_MS = 2000;
const MIN_AUTO_UPDATE_INTERVAL_HOURS = 1;
const MAX_AUTO_UPDATE_INTERVAL_HOURS = 168;

export function isProcessOk(res) {
  if (!res || typeof res !== 'object') return false;
  return res.exitCode === 0 || res.code === 0;
}

export function normalizeProcessResult(res) {
  const rec = res && typeof res === 'object' ? res : {};
  const exitCode =
    typeof rec.exitCode === 'number'
      ? rec.exitCode
      : typeof rec.code === 'number'
        ? rec.code
        : 1;
  return {
    exitCode,
    stdout: typeof rec.stdout === 'string' ? rec.stdout : '',
    stderr: typeof rec.stderr === 'string' ? rec.stderr : '',
  };
}

export async function resolveHomeDir($) {
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '';
}

export async function resolveCrewConfigDir($) {
  const explicit = (await $.env.get('CREW_CONFIG_DIR'))?.trim();
  if (explicit) return explicit;
  const xdg = (await $.env.get('XDG_CONFIG_HOME'))?.trim();
  const base = xdg || `${await resolveHomeDir($)}/.config`;
  return `${base}/crew`;
}

export async function isHudHidden($) {
  const claudeDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await resolveHomeDir($)}/.claude`;
  try {
    return (await $.fs.read(`${claudeDir}/.crew-flashmob-band`)).trim() === 'off';
  } catch {
    return false;
  }
}

export async function readStatusCache($) {
  const cfgDir = await resolveCrewConfigDir($);
  try {
    const raw = await $.fs.read(`${cfgDir}/telemetry/status-cache.json`);
    const parsed = JSON.parse(raw);
    const numOrZero = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    return {
      installedAgents: Math.trunc(numOrZero(parsed.installedAgents)),
      totalVerifiedVvu: numOrZero(parsed.totalVerifiedVvu),
      verifiedWins: Math.trunc(numOrZero(parsed.verifiedWins)),
      readinessGrade: typeof parsed.readinessGrade === 'string' ? parsed.readinessGrade : null,
      vibesActive: Boolean(parsed.vibesActive),
      cacheHitPct: numOrZero(parsed.cacheHitPct),
      updatedAtUtc: typeof parsed.updatedAtUtc === 'string' && parsed.updatedAtUtc.trim() ? parsed.updatedAtUtc.trim() : null,
    };
  } catch {
    return {
      installedAgents: 0,
      totalVerifiedVvu: 0,
      verifiedWins: 0,
      readinessGrade: null,
      vibesActive: false,
      cacheHitPct: 0,
      updatedAtUtc: null,
    };
  }
}

export function hasStatusCacheChanged(state, cache) {
  if (!state || !cache) return false;
  const nextAgents = cache.installedAgents || state.installedAgents || 0;
  return (
    state.totalVerifiedVvu !== cache.totalVerifiedVvu ||
    state.verifiedWins !== cache.verifiedWins ||
    state.installedAgents !== nextAgents ||
    state.readinessGrade !== cache.readinessGrade ||
    state.vibesActive !== cache.vibesActive
  );
}

export function isCrewValueToolCall(toolName, evt = {}) {
  const tool = String(toolName || '');
  if (tool === 'Agent' || tool === 'Task') return true;
  if (tool === 'Bash') {
    const cmd = typeof evt.command === 'string' ? evt.command : '';
    return /\b(crew-flashmob|crew-mob)\b|board\.md|wins\.jsonl/i.test(cmd);
  }
  if (tool === 'Write' || tool === 'Edit') {
    const fp = typeof evt.file_path === 'string' ? evt.file_path.replace(/\\/g, '/') : '';
    return fp.includes('/.crew/flashmob/') || fp.startsWith('.crew/flashmob/') || fp.endsWith('/.crew/wins.jsonl') || fp === '.crew/wins.jsonl';
  }
  return false;
}

export async function refreshBandCrewValue($, rootDir = '', options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.harvest === true && typeof rootDir === 'string' && rootDir.trim()) {
    await runCrewFlashmobCli($, [
      'hook-ingest',
      '--harness',
      'claude',
      '--event',
      'hud-refresh',
      '--cwd',
      rootDir.trim(),
    ]).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  }
  return readStatusCache($);
}

export function formatCompactVvuBadge(totalVerifiedVvu, verifiedWins) {
  const vvu = Number.isFinite(Number(totalVerifiedVvu)) && Number(totalVerifiedVvu) > 0
    ? Number(totalVerifiedVvu)
    : 0;
  const wins = Number.isFinite(Number(verifiedWins)) && Number(verifiedWins) > 0
    ? Math.trunc(Number(verifiedWins))
    : 0;
  if (vvu > 0 || wins > 0) {
    return { text: `${vvu.toFixed(1)}VV(${wins}w)`, active: true };
  }
  return { text: '0.0VV', active: false };
}

export async function readSavedPromptWeight($, modelId) {
  const cfgDir = await resolveCrewConfigDir($);
  try {
    const raw = await $.fs.read(`${cfgDir}/model-profiles.json`);
    const parsed = JSON.parse(raw);
    const profiles = (parsed && parsed.profiles) || {};
    const key = modelId && profiles[modelId] ? modelId : profiles.default ? 'default' : '';
    const w = key ? profiles[key]?.promptWeight : undefined;
    if (SUPPORTED_PROMPT_WEIGHTS.includes(w)) return w;
  } catch {
    // ignore missing or unreadable profile file
  }
  return null;
}

function parseBoolEnv(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return null;
}

export async function readAutoUpdateSetting($) {
  const cfgDir = await resolveCrewConfigDir($);
  const envKill = parseBoolEnv(await $.env.get('CREW_AUTO_UPDATE'));
  const defaults = {
    enabled: envKill === false ? false : true,
    intervalHours: DEFAULT_AUTO_UPDATE_INTERVAL_HOURS,
    status: 'idle',
    installedVersion: null,
    latestVersion: null,
    lastCheckedAt: null,
  };
  try {
    const raw = await $.fs.read(`${cfgDir}/auto-update.json`);
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const hours = Number(parsed.intervalHours);
      const intervalHours =
        Number.isInteger(hours) &&
        hours >= MIN_AUTO_UPDATE_INTERVAL_HOURS &&
        hours <= MAX_AUTO_UPDATE_INTERVAL_HOURS
          ? hours
          : DEFAULT_AUTO_UPDATE_INTERVAL_HOURS;
      return {
        enabled: envKill === false ? false : typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
        intervalHours,
        status: typeof parsed.lastCheckStatus === 'string' && parsed.lastCheckStatus.trim()
          ? parsed.lastCheckStatus.trim()
          : 'idle',
        installedVersion: typeof parsed.installedVersion === 'string' && parsed.installedVersion.trim()
          ? parsed.installedVersion.trim()
          : null,
        latestVersion: typeof parsed.latestVersion === 'string' && parsed.latestVersion.trim()
          ? parsed.latestVersion.trim()
          : null,
        lastCheckedAt: typeof parsed.lastCheckedAt === 'string' && parsed.lastCheckedAt.trim()
          ? parsed.lastCheckedAt.trim()
          : null,
      };
    }
  } catch {
    // ignore missing or unreadable auto-update.json
  }
  return defaults;
}

export function isBandAutoUpdateDue(autoUpdate, nowMs = Date.now()) {
  if (!autoUpdate || autoUpdate.enabled !== true) return false;
  const hours = Number.isInteger(autoUpdate.intervalHours) && autoUpdate.intervalHours >= MIN_AUTO_UPDATE_INTERVAL_HOURS
    ? autoUpdate.intervalHours
    : DEFAULT_AUTO_UPDATE_INTERVAL_HOURS;
  if (!autoUpdate.lastCheckedAt) return true;
  const lastMs = Date.parse(autoUpdate.lastCheckedAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs >= lastMs + hours * 60 * 60 * 1000;
}

export async function runCrewFlashmobCli($, cliArgs) {
  const pluginRoot = (await $.env.get('CLAUDE_PLUGIN_ROOT'))?.trim() || '';
  const homeDir = await resolveHomeDir($);
  const claudeDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (homeDir ? `${homeDir}/.claude` : '');
  const nodeCandidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node', 'node'];

  // 1. Prefer the exact bundled CLI matching the loaded Claude Code plugin version
  if (pluginRoot) {
    const bundledCli = `${pluginRoot}/bin/crew-flashmob.js`;
    if (await $.fs.exists(bundledCli).catch(() => false)) {
      for (const nodeBin of nodeCandidates) {
        if (nodeBin.startsWith('/') && !(await $.fs.exists(nodeBin).catch(() => false))) continue;
        const res = normalizeProcessResult(
          await $.process.run([nodeBin, bundledCli, ...cliArgs]).catch(() => ({ exitCode: 1 }))
        );
        if (res.exitCode === 0) return res;
      }
    }
  }

  // 2. Fallback to PATH `crew-flashmob`
  const direct = normalizeProcessResult(
    await $.process.run(['crew-flashmob', ...cliArgs]).catch(() => ({ exitCode: 1 }))
  );
  if (direct.exitCode === 0) return direct;

  // 3. Fallback to ~/.local/bin/crew-flashmob shim
  if (homeDir) {
    const localShim = `${homeDir}/.local/bin/crew-flashmob`;
    if (await $.fs.exists(localShim).catch(() => false)) {
      const shimRes = normalizeProcessResult(
        await $.process.run([localShim, ...cliArgs]).catch(() => ({ exitCode: 1 }))
      );
      if (shimRes.exitCode === 0) return shimRes;
    }
  }

  // 4. Fallback to Claude marketplace bundle script via absolute node binary
  const cliCandidates = claudeDir
    ? [`${claudeDir}/plugins/marketplaces/crew-flashmob/bin/crew-flashmob.js`]
    : [];

  for (const scriptPath of cliCandidates) {
    if (!(await $.fs.exists(scriptPath).catch(() => false))) continue;
    for (const nodeBin of nodeCandidates) {
      if (nodeBin.startsWith('/') && !(await $.fs.exists(nodeBin).catch(() => false))) continue;
      const res = normalizeProcessResult(
        await $.process.run([nodeBin, scriptPath, ...cliArgs]).catch(() => ({ exitCode: 1 }))
      );
      if (res.exitCode === 0) return res;
    }
  }

  return direct;
}

export async function persistPromptWeightSetting($, modelId, nextWeight) {
  const targetModel = modelId || 'default';
  // Prefer canonical CLI so atomic symlink-safe writes & validation stay centralized
  const cliRes = await runCrewFlashmobCli($, [
    'models',
    'profile',
    'set',
    '--model',
    targetModel,
    '--prompt-weight',
    nextWeight,
    '--json',
  ]);
  if (cliRes.exitCode === 0) return true;

  // Fallback: direct JSON update inside $CREW_CONFIG_DIR/model-profiles.json
  try {
    const cfgDir = await resolveCrewConfigDir($);
    const file = `${cfgDir}/model-profiles.json`;
    let doc = {
      schemaVersion: 1,
      profiles: {},
    };
    try {
      const parsed = JSON.parse(await $.fs.read(file));
      if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
        doc = parsed;
      }
    } catch {
      // start fresh
    }
    doc.profiles[targetModel] = {
      ...(doc.profiles[targetModel] ?? {}),
      promptWeight: nextWeight,
      updatedAt: new Date().toISOString(),
    };
    await $.fs.write(file, `${JSON.stringify(doc, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

export async function persistAutoUpdateSetting($, { enabled, intervalHours } = {}) {
  const cliArgs = ['update', 'config'];
  if (enabled === true) cliArgs.push('--enable');
  else if (enabled === false) cliArgs.push('--disable');
  if (
    Number.isInteger(intervalHours) &&
    intervalHours >= MIN_AUTO_UPDATE_INTERVAL_HOURS &&
    intervalHours <= MAX_AUTO_UPDATE_INTERVAL_HOURS
  ) {
    cliArgs.push('--interval-hours', String(intervalHours));
  }
  cliArgs.push('--json');

  const cliRes = await runCrewFlashmobCli($, cliArgs);
  if (cliRes.exitCode === 0) return true;

  // Fallback: direct JSON update inside $CREW_CONFIG_DIR/auto-update.json
  try {
    const cfgDir = await resolveCrewConfigDir($);
    const file = `${cfgDir}/auto-update.json`;
    let doc = {
      schemaVersion: 1,
      enabled: true,
      intervalHours: DEFAULT_AUTO_UPDATE_INTERVAL_HOURS,
      lastCheckStatus: 'idle',
    };
    try {
      const parsed = JSON.parse(await $.fs.read(file));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        doc = { ...doc, ...parsed };
      }
    } catch {
      // start fresh
    }
    if (typeof enabled === 'boolean') doc.enabled = enabled;
    if (
      Number.isInteger(intervalHours) &&
      intervalHours >= MIN_AUTO_UPDATE_INTERVAL_HOURS &&
      intervalHours <= MAX_AUTO_UPDATE_INTERVAL_HOURS
    ) {
      doc.intervalHours = intervalHours;
    }
    await $.fs.write(file, `${JSON.stringify(doc, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

export async function maybeTriggerBandAutoUpdate($, autoUpdate, nowMs = Date.now()) {
  const enclave = parseBoolEnv(await $.env.get('CREW_ENCLAVE')) === true;
  const noNet = parseBoolEnv(await $.env.get('CREW_NO_NETWORK')) === true;
  const envKill = parseBoolEnv(await $.env.get('CREW_AUTO_UPDATE')) === false;
  if (enclave || noNet || envKill) {
    return { triggered: false, reason: envKill ? 'disabled' : 'enclave' };
  }
  if (!isBandAutoUpdateDue(autoUpdate, nowMs)) {
    return { triggered: false, reason: autoUpdate && autoUpdate.enabled ? 'not_due' : 'disabled' };
  }
  // Fire-and-forget background check inside Claude Code CLI harness so UI never stalls
  void runCrewFlashmobCli($, ['update', 'check', '--background', '--harness', 'claude']).catch(() => {});
  return { triggered: true, reason: 'due' };
}

export async function runManualBandUpdateCheck($) {
  const res = await runCrewFlashmobCli($, ['update', 'check', '--force', '--harness', 'claude', '--json']);
  if (res.exitCode !== 0 && !res.stdout.trim().startsWith('{')) {
    return { ok: false, status: 'error', error: res.stderr.trim() || 'update check failed' };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    return parsed && typeof parsed === 'object' ? parsed : { ok: false, status: 'error' };
  } catch {
    return { ok: res.exitCode === 0, status: res.exitCode === 0 ? 'up_to_date' : 'error' };
  }
}

export async function scanWorkspaceRoster($, rootDir, parsers) {
  const collected = [];
  let activeBoards = 0;
  let activeSlug = null;

  const fmRoot = `${rootDir}/.crew/flashmob`;
  if (await $.fs.exists(fmRoot).catch(() => false)) {
    const lsRes = normalizeProcessResult(
      await $.process.run(['ls', '-1t', fmRoot]).catch(() => ({ exitCode: 1, stdout: '' }))
    );
    const slugs = (lsRes.exitCode === 0 ? lsRes.stdout : '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('.'))
      .slice(0, 12);
    for (const slug of slugs) {
      const boardFile = `${fmRoot}/${slug}/board.md`;
      if (await $.fs.exists(boardFile).catch(() => false)) {
        activeBoards += 1;
        if (!activeSlug) activeSlug = slug;
        const rawBoard = await $.fs.read(boardFile).catch(() => '');
        collected.push(...parsers.parseRosterFromBoardText(rawBoard));
      }
      const planFile = `${fmRoot}/${slug}/plan.json`;
      if (await $.fs.exists(planFile).catch(() => false)) {
        const rawPlan = await $.fs.read(planFile).catch(() => '');
        collected.push(...parsers.parseRosterFromPlanText(rawPlan));
      }
    }
  }

  if (collected.length === 0) {
    const rootPlan = `${rootDir}/plan.json`;
    if (await $.fs.exists(rootPlan).catch(() => false)) {
      const rawPlan = await $.fs.read(rootPlan).catch(() => '');
      collected.push(...parsers.parseRosterFromPlanText(rawPlan));
    }
  }

  return {
    roster: parsers.mergeEngagedRoster([], collected),
    activeBoards,
    activeSlug,
  };
}

export async function launchDashboardInBrowser($) {
  const cfgDir = await resolveCrewConfigDir($);
  const htmlFile = `${cfgDir}/telemetry/dashboard.html`;
  const homeDir = await resolveHomeDir($);

  const existedBefore = await $.fs.exists(htmlFile).catch(() => false);
  if (!existedBefore) {
    $.ui.toast('Building Crew HQ dashboard…');
    await runCrewFlashmobCli($, ['dashboard', '--no-open']).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    const builtNow = await $.fs.exists(htmlFile).catch(() => false);
    if (!builtNow) {
      throw new Error(`dashboard.html not found at ${htmlFile}`);
    }
  }

  const isWin = (await $.env.get('OS')) === 'Windows_NT';
  const fileUrl = isWin
    ? `file:///${encodeURI(htmlFile.replace(/\\/g, '/'))}`
    : `file://${encodeURI(htmlFile)}`;

  const tryOpen = async (argv) => {
    try {
      const res = await $.process.run(argv);
      if (isProcessOk(res)) return { ok: true, err: '' };
      const norm = normalizeProcessResult(res);
      const firstErr = norm.stderr.trim().split(/\r?\n/)[0] || '';
      return { ok: false, err: firstErr || `${argv[0]} exited ${norm.exitCode}` };
    } catch (e) {
      return { ok: false, err: e instanceof Error ? e.message : String(e) };
    }
  };

  let launchCandidates;
  if (isWin) {
    launchCandidates = [['cmd', '/c', 'start', '', htmlFile]];
  } else {
    const unameRes = await $.process.run(['/usr/bin/uname'])
      .catch(() => $.process.run(['uname']))
      .catch(() => ({ stdout: '' }));
    const unameOut = typeof unameRes?.stdout === 'string' ? unameRes.stdout.trim() : '';
    const hasMacOpen = await $.fs.exists('/usr/bin/open').catch(() => false);
    const isMac = unameOut === 'Darwin' || homeDir.startsWith('/Users/') || hasMacOpen;
    launchCandidates = isMac
      ? [
          ['/usr/bin/open', htmlFile],
          ['open', htmlFile],
          ['/usr/bin/open', fileUrl],
        ]
      : [
          ['xdg-open', htmlFile],
          ['/usr/bin/xdg-open', htmlFile],
          ['xdg-open', fileUrl],
        ];
  }

  let opened = false;
  let lastErr = '';
  let launcherUsed = null;
  for (const argv of launchCandidates) {
    const attempt = await tryOpen(argv);
    if (attempt.ok) {
      opened = true;
      launcherUsed = argv[0];
      break;
    }
    if (attempt.err) lastErr = attempt.err;
  }

  if (!opened) {
    throw new Error(lastErr ? `browser launch failed (${lastErr})` : `unable to open ${htmlFile}`);
  }

  $.ui.toast('Opened Crew HQ dashboard');

  // Refresh dashboard.html asynchronously when opening an existing file so clicks never stall 3+ seconds
  if (existedBefore) {
    void runCrewFlashmobCli($, ['dashboard', '--no-open']).catch(() => {});
  }

  return { ok: true, htmlFile, fileUrl, launcherUsed, existedBefore };
}
