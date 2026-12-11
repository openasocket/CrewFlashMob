'use strict';
/**
 * Pure, directly testable runtime actions for the CrewFlashMob Claude Code
 * AbovePrompt Band HUD (`hooks/band/register.tsx`).
 *
 * Kept free of JSX and virtual `claude-code` runtime imports so Node.js 18/20/22
 * (`node --test`) can execute every interactive HUD action (dashboard browser
 * launching, restricted-PATH CLI resolution, promptWeight persistence, status
 * cache loading, and workspace roster discovery) end-to-end against mocks and
 * real CLI subprocesses.
 */

const SUPPORTED_PROMPT_WEIGHTS = Object.freeze(['lean', 'guided', 'strict']);

function isProcessOk(res) {
  if (!res || typeof res !== 'object') return false;
  return res.exitCode === 0 || res.code === 0;
}

function normalizeProcessResult(res) {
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

async function resolveHomeDir($) {
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '';
}

async function resolveCrewConfigDir($) {
  const explicit = (await $.env.get('CREW_CONFIG_DIR'))?.trim();
  if (explicit) return explicit;
  const xdg = (await $.env.get('XDG_CONFIG_HOME'))?.trim();
  const base = xdg || `${await resolveHomeDir($)}/.config`;
  return `${base}/crew`;
}

async function isHudHidden($) {
  const claudeDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await resolveHomeDir($)}/.claude`;
  try {
    return (await $.fs.read(`${claudeDir}/.crew-flashmob-band`)).trim() === 'off';
  } catch {
    return false;
  }
}

async function readStatusCache($) {
  const cfgDir = await resolveCrewConfigDir($);
  try {
    const raw = await $.fs.read(`${cfgDir}/telemetry/status-cache.json`);
    const parsed = JSON.parse(raw);
    return {
      installedAgents: Number(parsed.installedAgents ?? 0),
      totalVerifiedVvu: Number(parsed.totalVerifiedVvu ?? 0),
      verifiedWins: Number(parsed.verifiedWins ?? 0),
      readinessGrade: typeof parsed.readinessGrade === 'string' ? parsed.readinessGrade : null,
      vibesActive: Boolean(parsed.vibesActive),
      cacheHitPct: Number(parsed.cacheHitPct ?? 0),
    };
  } catch {
    return {
      installedAgents: 0,
      totalVerifiedVvu: 0,
      verifiedWins: 0,
      readinessGrade: null,
      vibesActive: false,
      cacheHitPct: 0,
    };
  }
}

async function readSavedPromptWeight($, modelId) {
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

async function runCrewFlashmobCli($, cliArgs) {
  const direct = normalizeProcessResult(
    await $.process.run(['crew-flashmob', ...cliArgs]).catch(() => ({ exitCode: 1 }))
  );
  if (direct.exitCode === 0) return direct;

  const homeDir = await resolveHomeDir($);
  const claudeDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (homeDir ? `${homeDir}/.claude` : '');

  if (homeDir) {
    const localShim = `${homeDir}/.local/bin/crew-flashmob`;
    if (await $.fs.exists(localShim).catch(() => false)) {
      const shimRes = normalizeProcessResult(
        await $.process.run([localShim, ...cliArgs]).catch(() => ({ exitCode: 1 }))
      );
      if (shimRes.exitCode === 0) return shimRes;
    }
  }

  const cliCandidates = claudeDir
    ? [`${claudeDir}/plugins/marketplaces/crew-flashmob/bin/crew-flashmob.js`]
    : [];
  const nodeCandidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node', 'node'];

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

async function persistPromptWeightSetting($, modelId, nextWeight) {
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

async function scanWorkspaceRoster($, rootDir, parsers) {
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

async function launchDashboardInBrowser($) {
  const cfgDir = await resolveCrewConfigDir($);
  const htmlFile = `${cfgDir}/telemetry/dashboard.html`;
  const homeDir = await resolveHomeDir($);

  const existedBefore = await $.fs.exists(htmlFile).catch(() => false);
  if (!existedBefore) {
    if ($.ui && typeof $.ui.toast === 'function') {
      $.ui.toast('Building Crew HQ dashboard…');
    }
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
    const unameRes = await $.process
      .run(['/usr/bin/uname'])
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

  if (!opened && $.ui && typeof $.ui.openUrl === 'function') {
    try {
      await $.ui.openUrl(fileUrl);
      opened = true;
      launcherUsed = 'ui.openUrl';
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }

  if (!opened) {
    throw new Error(lastErr ? `browser launch failed (${lastErr})` : `unable to open ${htmlFile}`);
  }

  if ($.ui && typeof $.ui.toast === 'function') {
    $.ui.toast('Opened Crew HQ dashboard');
  }

  // Refresh dashboard.html asynchronously when opening an existing file so clicks never stall 3+ seconds
  if (existedBefore) {
    void runCrewFlashmobCli($, ['dashboard', '--no-open']).catch(() => {});
  }

  return { ok: true, htmlFile, fileUrl, launcherUsed, existedBefore };
}

module.exports = {
  SUPPORTED_PROMPT_WEIGHTS,
  isProcessOk,
  normalizeProcessResult,
  resolveHomeDir,
  resolveCrewConfigDir,
  isHudHidden,
  readStatusCache,
  readSavedPromptWeight,
  runCrewFlashmobCli,
  persistPromptWeightSetting,
  scanWorkspaceRoster,
  launchDashboardInBrowser,
};
