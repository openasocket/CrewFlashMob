'use strict';
/**
 * Zero-Token, Zero-Dependency CLI Status & Config Bar Renderer for CrewFlashMob.
 *
 * Powers the standalone CLI status bars across:
 *   - Claude Code     (settings.json `statusLine` -> `hooks/crew-statusline.js`)
 *   - Codex CLI       (`crew-flashmob statusbar --harness codex`)
 *   - Antigravity CLI (`crew-flashmob statusbar --harness antigravity`, 1x safe)
 *
 * Reads ONLY the compact cached `$CREW_CONFIG_DIR/telemetry/status-cache.json`
 * (`<= 64 KiB`, symlink fail-closed) + optional live stdin status payload from
 * Claude Code — executes in < 10 ms with ZERO LLM token usage and ZERO dependency
 * on NeckBeard or Crew Desktop.
 */

const fs = require('fs');
const path = require('path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  resolveCrewConfigDir,
} = require('./fs-safe');
const { detectEngagedRoster } = require('./roster');
const { readAutoUpdateState, compareSemver } = require('./auto-update');

const MAX_STATUS_CACHE_BYTES = 64 * 1024;
const MAX_BOARD_SYNC_BYTES = 4 * 1024 * 1024;
const MAX_PLAN_SYNC_BYTES = 2 * 1024 * 1024;
const MAX_STATUS_BAR_BOARD_SCAN = 12;
const RECENT_BOARD_SYNC_WINDOW_MS = 2 * 60 * 60 * 1000;
const VALID_BAR_HARNESSES = new Set(['claude', 'codex', 'antigravity', 'auto']);
const VALID_BAR_FORMATS = new Set(['ansi', 'plain', 'json']);

function readStatusCacheWithStat(env = process.env, telemetryDir = null) {
  const dir = telemetryDir || path.join(resolveCrewConfigDir(env), 'telemetry');
  const file = path.join(dir, 'status-cache.json');
  try {
    assertNoAncestorSymlinks(file, 'Crew status cache', dir);
    const st = assertNotSymlinkIfExists(file, 'Crew status cache');
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_STATUS_CACHE_BYTES) {
      return { cache: null, mtimeMs: 0, dir };
    }
    const parsed = JSON.parse(readRegularFileBounded(file, MAX_STATUS_CACHE_BYTES, 'Crew status cache', dir));
    const cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    return { cache, mtimeMs: cache ? st.mtimeMs : 0, dir };
  } catch {
    return { cache: null, mtimeMs: 0, dir };
  }
}

function readStatusCache(env = process.env, telemetryDir = null) {
  return readStatusCacheWithStat(env, telemetryDir).cache;
}

/**
 * Fast (< 0.2ms steady-state) mtime check: if `wins.jsonl` is newer than
 * `status-cache.json` or an active workspace `.crew/flashmob/<slug>/board.md`
 * was modified more recently than `status-cache.json` (within 2h), lazily
 * harvest verified wins and refresh `status-cache.json` before rendering.
 */
function maybeReconcileStaleStatusCache(env, telemetryDir, cwd, cacheMtimeMs) {
  try {
    const dir = telemetryDir || path.join(resolveCrewConfigDir(env), 'telemetry');
    let winsNewer = false;
    try {
      const winsPath = path.join(dir, 'wins.jsonl');
      assertNoAncestorSymlinks(winsPath, 'verifiable wins file', dir);
      const wSt = assertNotSymlinkIfExists(winsPath, 'verifiable wins file');
      if (wSt && wSt.isFile() && wSt.size > 0 && wSt.mtimeMs > cacheMtimeMs) {
        winsNewer = true;
      }
    } catch {
      winsNewer = false;
    }

    const newerBoards = [];
    if (typeof cwd === 'string' && cwd.trim()) {
      const resolvedCwd = path.resolve(cwd);
      const fmRoot = path.join(resolvedCwd, '.crew', 'flashmob');
      try {
        assertNoAncestorSymlinks(fmRoot, 'flashmob root', resolvedCwd);
        const fmSt = assertNotSymlinkIfExists(fmRoot, 'flashmob root');
        if (fmSt && fmSt.isDirectory()) {
          const nowMs = Date.now();
          const entries = fs.readdirSync(fmRoot, { withFileTypes: true }).slice(0, MAX_STATUS_BAR_BOARD_SCAN);
          for (const e of entries) {
            if (e.isSymbolicLink() || !e.isDirectory()) continue;
            const bp = path.join(fmRoot, e.name, 'board.md');
            const bSt = assertNotSymlinkIfExists(bp, 'board.md');
            if (
              bSt &&
              bSt.isFile() &&
              bSt.size > 0 &&
              bSt.size <= MAX_BOARD_SYNC_BYTES &&
              bSt.mtimeMs > cacheMtimeMs &&
              nowMs - bSt.mtimeMs <= RECENT_BOARD_SYNC_WINDOW_MS
            ) {
              newerBoards.push({ slug: e.name, boardPath: bp, slugDir: path.join(fmRoot, e.name) });
            }
          }
        }
      } catch {
        // Fail-open on workspace board scan
      }
    }

    if (!winsNewer && newerBoards.length === 0) return false;

    const {
      extractVerifiedWinsFromBoard,
      syncVerifiedWinsToGlobalTelemetry,
      refreshStatusCacheWins,
    } = require('./hq-telemetry');

    if (newerBoards.length > 0) {
      const resolvedCwd = path.resolve(cwd);
      const harvestedWins = [];
      for (const item of newerBoards) {
        try {
          const boardText = readRegularFileBounded(item.boardPath, MAX_BOARD_SYNC_BYTES, 'board.md', resolvedCwd);
          let plan = null;
          const planPath = path.join(item.slugDir, 'plan.json');
          const pSt = assertNotSymlinkIfExists(planPath, 'plan.json');
          if (pSt && pSt.isFile() && pSt.size > 0 && pSt.size <= MAX_PLAN_SYNC_BYTES) {
            try {
              plan = JSON.parse(readRegularFileBounded(planPath, MAX_PLAN_SYNC_BYTES, 'plan.json', resolvedCwd));
            } catch {
              plan = null;
            }
          }
          const extracted = extractVerifiedWinsFromBoard({
            boardText,
            boardPath: item.boardPath,
            plan,
            flashmobSlug: item.slug,
            cwd: resolvedCwd,
            env,
          });
          if (extracted.wins.length > 0) {
            harvestedWins.push(...extracted.wins);
          }
        } catch {
          // Fail-open per board
        }
      }
      const syncRes = syncVerifiedWinsToGlobalTelemetry(harvestedWins, {
        env,
        telemetryDir: telemetryDir || undefined,
        cwd: resolvedCwd,
        lastEvent: 'statusbar-sync',
      });
      return Boolean(syncRes && !syncRes.skipped);
    }

    const refRes = refreshStatusCacheWins({
      env,
      telemetryDir: telemetryDir || undefined,
      lastEvent: 'statusbar-sync',
    });
    return Boolean(refRes && !refRes.skipped);
  } catch {
    return false;
  }
}

function detectActiveBoardCount(cwd) {
  try {
    const root = path.join(path.resolve(cwd || process.cwd()), '.crew', 'flashmob');
    assertNoAncestorSymlinks(root, 'flashmob root', path.resolve(cwd || process.cwd()));
    const st = assertNotSymlinkIfExists(root, 'flashmob root');
    if (!st || !st.isDirectory()) return 0;
    let count = 0;
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isSymbolicLink() && e.isDirectory()) {
        const bp = path.join(root, e.name, 'board.md');
        const bst = assertNotSymlinkIfExists(bp, 'board.md');
        if (bst && bst.isFile()) count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function sanitizeShort(str, maxLen = 28) {
  const s = String(str ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return s.length <= maxLen ? s : `${s.slice(0, maxLen - 1)}…`;
}

/**
 * Render a single-line zero-token Crew HQ CLI status bar.
 */
function renderStatusBar(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rawHarness = String(opts.harness || 'auto').trim().toLowerCase();
  const harness = VALID_BAR_HARNESSES.has(rawHarness) ? rawHarness : 'auto';
  const rawFormat = String(opts.format || 'ansi').trim().toLowerCase();
  const format = VALID_BAR_FORMATS.has(rawFormat) ? rawFormat : 'ansi';

  let cacheProbe = readStatusCacheWithStat(env, opts.telemetryDir);
  if (opts.readOnly !== true && maybeReconcileStaleStatusCache(env, opts.telemetryDir, opts.cwd, cacheProbe.mtimeMs)) {
    cacheProbe = readStatusCacheWithStat(env, opts.telemetryDir);
  }
  const cache = cacheProbe.cache || {
    installedAgents: 0,
    sessions: 0,
    turns: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    cacheHitPct: 0,
    totalVerifiedVvu: 0,
    verifiedWins: 0,
    vibesActive: false,
    readinessGrade: null,
  };

  const live = opts.livePayload && typeof opts.livePayload === 'object' ? opts.livePayload : null;
  const extraHandles = [];
  if (Array.isArray(opts.engagedRoster)) extraHandles.push(...opts.engagedRoster);
  if (live && Array.isArray(live.engagedRoster)) extraHandles.push(...live.engagedRoster);
  const roster = detectEngagedRoster(opts.cwd, { extraHandles, maxVisible: 6 });
  const activeBoards = roster.activeBoards || detectActiveBoardCount(opts.cwd);
  const autoUpdateState = readAutoUpdateState({ env });
  const hasNewerLatest = Boolean(
    autoUpdateState.latestVersion &&
    autoUpdateState.installedVersion &&
    compareSemver(autoUpdateState.latestVersion, autoUpdateState.installedVersion) > 0
  );
  const autoUpdateBadge = !autoUpdateState.enabled
    ? 'upd:off'
    : autoUpdateState.lastCheckStatus === 'updated' && autoUpdateState.latestVersion
      ? `↑v${autoUpdateState.latestVersion}`
      : hasNewerLatest && (autoUpdateState.lastCheckStatus === 'update_available' || autoUpdateState.lastCheckStatus === 'skipped_non_cli')
        ? `↑v${autoUpdateState.latestVersion} avail`
        : `upd:${autoUpdateState.intervalHours}h`;

  // Harness-specific mode badge
  const modeTag = harness === 'antigravity'
    ? 'AGY 1x'
    : harness === 'codex'
      ? 'CODEX'
      : harness === 'claude'
        ? 'CLAUDE'
        : 'CREW HQ';

  const liveModel = live && live.model
    ? sanitizeShort(typeof live.model === 'string' ? live.model : (live.model.display_name || live.model.id || ''), 24)
    : '';
  const liveCostUsd = live && live.cost && Number.isFinite(Number(live.cost.total_cost_usd))
    ? Number(live.cost.total_cost_usd)
    : null;
  const ctxPct = live && live.context_window && Number.isFinite(Number(live.context_window.used_percentage))
    ? Math.round(Number(live.context_window.used_percentage))
    : null;

  const segments = [];
  segments.push(`CREW [${modeTag}${cache.installedAgents > 0 ? ` · ${cache.installedAgents} agents` : ''}]`);
  if (roster.compact) segments.push(`[${roster.compact}]`);
  if (liveModel) segments.push(liveModel);
  if (ctxPct !== null) segments.push(`ctx ${ctxPct}%`);
  if (liveCostUsd !== null) {
    segments.push(`$${liveCostUsd.toFixed(2)} live`);
  } else if (cache.costUsd > 0 || cache.cacheSavingsUsd > 0) {
    segments.push(`$${Number(cache.costUsd || 0).toFixed(2)} (${Number(cache.cacheHitPct || 0).toFixed(0)}% cache)`);
  }
  segments.push(`${Number(cache.totalVerifiedVvu || 0).toFixed(1)} VV (${cache.verifiedWins || 0} wins)`);
  if (cache.readinessGrade) segments.push(`Grade ${cache.readinessGrade}`);
  if (activeBoards > 0) segments.push(`${activeBoards} mob`);
  if (cache.vibesActive) segments.push('VIBES');
  segments.push(autoUpdateBadge);

  const plainLine = `● ${segments.join(' · ')}`;
  const data = {
    schema: 'crew-flashmob.statusbar.v1',
    harness,
    modeTag,
    installedAgents: cache.installedAgents || 0,
    engagedRoster: roster.engaged,
    rosterCompact: roster.compact,
    activeSlug: roster.activeSlug,
    costUsd: liveCostUsd !== null ? liveCostUsd : Number(cache.costUsd || 0),
    cacheHitPct: Number(cache.cacheHitPct || 0),
    totalVerifiedVvu: Number(cache.totalVerifiedVvu || 0),
    verifiedWins: cache.verifiedWins || 0,
    activeBoards,
    vibesActive: Boolean(cache.vibesActive),
    readinessGrade: cache.readinessGrade || null,
    autoUpdate: {
      enabled: Boolean(autoUpdateState.enabled),
      intervalHours: autoUpdateState.intervalHours,
      status: autoUpdateState.lastCheckStatus,
      installedVersion: autoUpdateState.installedVersion,
      latestVersion: autoUpdateState.latestVersion,
      lastCheckedAt: autoUpdateState.lastCheckedAt,
      badge: autoUpdateBadge,
    },
    line: plainLine,
  };

  const trailingNewline = opts.trailingNewline !== false;
  const eol = trailingNewline ? '\n' : '';
  if (format === 'json') {
    return { text: `${JSON.stringify(data)}${eol}`, data };
  }
  if (format === 'plain' || env.NO_COLOR) {
    return { text: `${plainLine}${eol}`, data };
  }

  // ANSI colorized compact single-line terminal status bar with clear item differentiation
  const badgeColor =
    harness === 'antigravity'
      ? '\x1b[38;5;214m'
      : harness === 'codex'
        ? '\x1b[38;5;39m'
        : '\x1b[38;5;42m';
  const dim = '\x1b[38;5;245m';
  const vvCol = '\x1b[38;5;48m';
  const rosterCol = '\x1b[38;5;117m';
  const modelCol = '\x1b[38;5;255m';
  const costCol = '\x1b[38;5;222m';
  const ctxCol = ctxPct !== null && ctxPct >= 75 ? '\x1b[38;5;214m' : '\x1b[38;5;152m';
  const gradeCol = '\x1b[38;5;183m';
  const updOnCol = '\x1b[38;5;80m';
  const updAvailCol = '\x1b[38;5;214m';
  const updOffCol = '\x1b[38;5;242m';
  const reset = '\x1b[0m';
  const rest = segments.slice(1).map((seg) => {
    if (roster.compact && seg === `[${roster.compact}]`) return `${rosterCol}${seg}${reset}`;
    if (liveModel && seg === liveModel) return `${modelCol}${seg}${reset}`;
    if (seg.startsWith('ctx ')) return `${ctxCol}${seg}${reset}`;
    if (seg.startsWith('$')) return `${costCol}${seg}${reset}`;
    if (seg.includes(' VV ')) return `${vvCol}${seg}${reset}`;
    if (seg.startsWith('Grade ')) return `${gradeCol}${seg}${reset}`;
    if (seg === autoUpdateBadge && seg.endsWith(' avail')) return `${updAvailCol}${seg}${reset}`;
    if (seg === autoUpdateBadge && seg.startsWith('↑v')) return `${badgeColor}${seg}${reset}`;
    if (seg === autoUpdateBadge && seg === 'upd:off') return `${updOffCol}${seg}${reset}`;
    if (seg === autoUpdateBadge) return `${updOnCol}${seg}${reset}`;
    return seg;
  });
  const ansiLine = `${badgeColor}● ${segments[0]}${reset}${rest.length > 0 ? ` ${dim}│${reset} ${rest.join(` ${dim}·${reset} `)}` : ''}`;
  return { text: `${ansiLine}${eol}`, data };
}

module.exports = {
  MAX_STATUS_CACHE_BYTES,
  readStatusCache,
  renderStatusBar,
};
