'use strict';
/**
 * Zero-dependency live CLI monitor / watcher for CrewFlashMob E2E scenarios.
 *
 * Lets users launch or attach to a running CrewFlashMob scenario from the
 * command line and watch the specialists work toward the goal in real time:
 *   - Live specialist roster & `.crew/flashmob/<slug>/board.md` post stream
 *   - Live deterministic check progress bar (`passed/total checks`)
 *   - Live workspace artifact feed (created / modified deliverables)
 *   - Live agent activity tail line
 *
 * Renders an ANSI refreshing dashboard in TTY terminals and clean append-only
 * milestone updates in non-TTY / piped terminals (never flickers or hangs CI).
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseBoard } = require('./flashmob');
const { assertNotSymlinkIfExists, readRegularFileBounded } = require('./fs-safe');

const MAX_LIVE_BOARD_BYTES = 2 * 1024 * 1024;
const MAX_WORKSPACE_DEPTH = 32;
const DEFAULT_MAX_WORKSPACE_FILES = 500;

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderProgressBar(passed, total, width = 22) {
  const safeTotal = Math.max(1, total || 1);
  const ratio = Math.max(0, Math.min(1, (passed || 0) / safeTotal));
  const filled = Math.round(ratio * width);
  return `[${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}] ${passed}/${total}`;
}

function listWorkspaceFiles(rootDir, maxFiles = DEFAULT_MAX_WORKSPACE_FILES, maxDepth = MAX_WORKSPACE_DEPTH) {
  const results = [];
  const visitedDirs = new Set();
  try {
    const rootSt = fs.lstatSync(rootDir);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return results;
    if (typeof rootSt.ino === 'number' && rootSt.ino !== 0) {
      visitedDirs.add(`${rootSt.dev}:${rootSt.ino}`);
    }
  } catch {
    return results;
  }

  function walk(dir, relPrefix = '', depth = 0) {
    if (results.length >= maxFiles || depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name === '.git' || entry.name === '.e2e-artifacts' || entry.name === 'node_modules') continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (typeof st.ino === 'number' && st.ino !== 0) {
          const id = `${st.dev}:${st.ino}`;
          if (visitedDirs.has(id)) continue;
          visitedDirs.add(id);
        }
        walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        results.push({ path: rel, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  }
  walk(rootDir, '', 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function readBoardSnapshot(sandboxDir, slug) {
  const boardPath = path.join(sandboxDir, '.crew', 'flashmob', slug, 'board.md');
  try {
    const st = assertNotSymlinkIfExists(boardPath, 'board file');
    if (!st) {
      return { exists: false, valid: false, posts: [], error: null };
    }
    const raw = readRegularFileBounded(boardPath, MAX_LIVE_BOARD_BYTES, 'board file', sandboxDir);
    const parsed = parseBoard(raw);
    return { exists: true, valid: true, posts: parsed.posts || [], error: null };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      posts: [],
      error: err && err.message ? err.message : String(err),
    };
  }
}

function readLatestActivityLine(transcriptPath) {
  if (!transcriptPath) return '';
  try {
    const st = fs.lstatSync(transcriptPath);
    if (st.isSymbolicLink() || !st.isFile()) return '';
    const readSize = Math.min(st.size, 8192);
    if (readSize <= 0) return '';
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(transcriptPath, openFlags);
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
      const lines = buf
        .toString('utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
      return lines.length > 0 ? lines[lines.length - 1].slice(0, 110) : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function renderWatchFrame({
  scenario,
  harnessName,
  sandboxDir,
  topicTitle = null,
  elapsedMs = 0,
  board,
  verification,
  recentFiles = [],
  latestActivity = '',
  phaseLabel = 'RUNNING',
}) {
  const lines = [];
  const border = '═'.repeat(76);
  const subBorder = '─'.repeat(76);

  lines.push(border);
  lines.push(
    ` CREWFLASHMOB LIVE MONITOR  |  Scenario 0${scenario.meta.number}: ${scenario.meta.title}`
  );
  lines.push(
    ` Status: ${phaseLabel}  |  Harness: ${harnessName || 'external'}  |  Elapsed: ${formatElapsed(elapsedMs)}`
  );
  if (topicTitle) {
    lines.push(` Topic:  ${topicTitle}`);
  }
  lines.push(` Output: ${sandboxDir}`);
  lines.push(border);

  // Live Goal Progress
  const passedCount = verification ? verification.passedCount : 0;
  const totalCount = verification ? verification.totalCount : 0;
  lines.push(` GOAL PROGRESS: ${renderProgressBar(passedCount, totalCount)} checks passing`);
  if (verification && Array.isArray(verification.lanes)) {
    for (const lane of verification.lanes) {
      const icon = lane.passed ? '✓' : lane.passedCount > 0 ? '◐' : '○';
      const status = lane.passed ? 'PASS' : 'WORK';
      lines.push(
        `   ${icon} ${lane.agent.padEnd(22)} (${lane.lane.padEnd(10)})  [${status}] ${lane.passedCount}/${lane.totalCount}`
      );
    }
  }
  lines.push(subBorder);

  // Live Shared Board Stream
  const boardStatus = !board.exists
    ? 'waiting for .crew/flashmob/' + scenario.meta.slug + '/board.md...'
    : board.valid
      ? `${board.posts.length} validated post(s)`
      : `board parse warning: ${board.error}`;
  lines.push(` SHARED BOARD (.crew/flashmob/${scenario.meta.slug}/board.md): ${boardStatus}`);
  if (board.posts.length > 0) {
    const tail = board.posts.slice(-4);
    for (const p of tail) {
      const snippet = String(p.body || '').replace(/\s+/g, ' ').trim().slice(0, 88);
      lines.push(`   #${p.number} ${p.from} → ${p.to}: ${snippet}`);
    }
  }
  lines.push(subBorder);

  // Recent Workspace Files
  const shownFiles = recentFiles.slice(0, 6);
  lines.push(
    ` WORKSPACE ARTIFACTS (${recentFiles.length} file${recentFiles.length === 1 ? '' : 's'} tracked):`
  );
  if (shownFiles.length === 0) {
    lines.push('   (waiting for files...)');
  } else {
    for (const f of shownFiles) {
      lines.push(`   • ${f.path} (${f.size} B)`);
    }
  }

  if (latestActivity) {
    lines.push(subBorder);
    lines.push(` LATEST AGENT ACTIVITY: ${latestActivity}`);
  }
  lines.push(border);
  return `${lines.join('\n')}\n`;
}

/**
 * Starts a non-blocking periodic live monitor attached to an active E2E sandbox.
 * Returns `{ renderNow(phaseLabel), stop(finalPhaseLabel) }`.
 */
function startLiveScenarioMonitor({
  scenario,
  harnessName,
  sandboxDir,
  transcriptPath = null,
  topicTitle = null,
  normalizeResult,
  stdout = process.stdout,
  intervalMs = 2000,
}) {
  const startedAt = Date.now();
  const isTty = Boolean(stdout && stdout.isTTY);
  let lastNonTtyDigest = '';
  let stopped = false;
  let busy = false;
  let timer = null;

  async function renderNow(phaseLabel = 'RUNNING') {
    if (busy) return null;
    busy = true;
    try {
      const board = readBoardSnapshot(sandboxDir, scenario.meta.slug);
      let verification = null;
      try {
        const raw = await scenario.verifyWorkspace(sandboxDir);
        verification = normalizeResult(scenario, raw);
      } catch {
        verification = null;
      }
      const recentFiles = listWorkspaceFiles(sandboxDir);
      const latestActivity = readLatestActivityLine(transcriptPath);
      const elapsedMs = Date.now() - startedAt;

      if (isTty) {
        const frame = renderWatchFrame({
          scenario,
          harnessName,
          sandboxDir,
          topicTitle,
          elapsedMs,
          board,
          verification,
          recentFiles,
          latestActivity,
          phaseLabel,
        });
        stdout.write('\x1b[2J\x1b[H');
        stdout.write(frame);
      } else {
        const scoreStr = verification ? `${verification.passedCount}/${verification.totalCount}` : '?/?';
        const digest = `${phaseLabel}|${scoreStr}|posts=${board.posts.length}|files=${recentFiles.length}`;
        if (digest !== lastNonTtyDigest || phaseLabel !== 'RUNNING') {
          lastNonTtyDigest = digest;
          const lastPost = board.posts.length > 0
            ? ` | last post #${board.posts[board.posts.length - 1].number} (${board.posts[board.posts.length - 1].from})`
            : '';
          stdout.write(
            `[WATCH ${formatElapsed(elapsedMs)}] ${phaseLabel} · Scenario 0${scenario.meta.number} · checks=${scoreStr} · boardPosts=${board.posts.length} · files=${recentFiles.length}${lastPost}\n`
          );
        }
      }
      return { board, verification, recentFiles };
    } finally {
      busy = false;
    }
  }

  timer = setInterval(() => {
    if (!stopped) {
      renderNow('RUNNING').catch(() => {});
    }
  }, Math.max(250, intervalMs));
  if (typeof timer.unref === 'function') timer.unref();

  return {
    renderNow,
    async stop(finalPhaseLabel = 'COMPLETE') {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      return renderNow(finalPhaseLabel);
    },
  };
}

module.exports = {
  formatElapsed,
  renderProgressBar,
  listWorkspaceFiles,
  readBoardSnapshot,
  renderWatchFrame,
  startLiveScenarioMonitor,
};
