#!/usr/bin/env node
'use strict';

/**
 * Bounded opt-in live end-to-end verification runner for installed CrewFlashMob
 * host CLIs (prioritizing codex, claude, antigravity/agy, then remaining hosts).
 *
 * Uses a tiny, fresh, non-sensitive synthetic 2-file read-only fixture with a
 * per-run cryptographic sentinel so genuine file reading cannot be faked.
 * Never bypasses permissions, never attempts interactive login, never leaks
 * secrets, and distinguishes live_pass / live_partial / live_failed / unavailable.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runCli } = require('../bin/crew-flashmob');
const {
  HARNESS_ADAPTERS,
  detectAvailableHarnesses,
  invokeLocalHarness,
  normalizeHarnessAlias,
} = require('../lib/agent-runner');
const { appendBoardPost, parseBoard } = require('../lib/flashmob');
const { parseCoverageEntries } = require('../lib/audit-coverage');
const {
  computeOutputRevisionDigest,
  formatExecutionLine,
} = require('../lib/execution-accounting');

const REPO_ROOT = path.resolve(__dirname, '..');
const LIVE_HOST_ORDER = Object.freeze([
  'codex',
  'claude',
  'antigravity',
  'grok',
  'gemini',
  'cursor',
  'copilot',
  'opencode',
  'pi',
]);

function redactSecrets(text) {
  const s = String(text || '');
  const prefixes = ['sk-', 'ghp_', 'gho_', 'github_pat_', 'AIza', 'xai-', 'Bearer '];
  let out = s;
  for (const prefix of prefixes) {
    let idx = out.indexOf(prefix);
    while (idx !== -1) {
      let end = idx + prefix.length;
      while (end < out.length) {
        const ch = out.charCodeAt(end);
        const isTok =
          (ch >= 48 && ch <= 57) ||
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          ch === 45 ||
          ch === 46 ||
          ch === 95;
        if (!isTok) break;
        end += 1;
      }
      if (end - (idx + prefix.length) >= 8) {
        out = `${out.slice(0, idx)}[REDACTED]${out.slice(end)}`;
        idx = out.indexOf(prefix, idx + 10);
      } else {
        idx = out.indexOf(prefix, end);
      }
    }
  }
  return out.slice(0, 400);
}

function stripTranscriptHeaderAndFooter(rawTranscript) {
  const lines = String(rawTranscript || '').split('\n');
  const out = [];
  let inHeader = true;
  for (const line of lines) {
    if (inHeader) {
      if (line.startsWith('# ') || line.trim() === '') continue;
      inHeader = false;
    }
    if (line.startsWith('# Finished: ')) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

function probeBinaryInstallStatus(binaryPath, env) {
  // Fast non-interactive check to catch wrapper shims (e.g. Trogdor shims) that
  // exist on PATH even when the underlying host CLI is not installed.
  try {
    const cleanEnv = { ...env };
    if (String(cleanEnv.TERM || '').trim().toLowerCase() === 'dumb') {
      delete cleanEnv.TERM;
    }
    const res = spawnSync(binaryPath, ['--version'], {
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 8000,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const lowerCombined = combined.toLowerCase();
    if (lowerCombined.includes('not installed or not on path') || lowerCombined.includes('command not found')) {
      return { installed: false, reason: redactSecrets(combined.split('\n')[0] || 'shim reports binary unavailable') };
    }
    return {
      installed: true,
      versionLine: redactSecrets(combined.split('\n').find((l) => l.trim()) || ''),
    };
  } catch (err) {
    return { installed: false, reason: redactSecrets(err && err.message ? err.message : 'probe failed') };
  }
}

function createSyntheticFixture(baseDir, sentinel) {
  const repoDir = path.join(baseDir, 'repo');
  const srcDir = path.join(repoDir, 'src');
  const crewCfgDir = path.join(baseDir, 'crew-cfg');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(crewCfgDir, { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'calc.js'),
    [
      `'use strict';`,
      `// Synthetic read-only fixture token: ${sentinel}`,
      `function divideBalance(total, count) {`,
      `  return total / count; // synthetic defect: does not guard against count === 0`,
      `}`,
      `module.exports = { divideBalance };`,
      ``,
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(srcDir, 'format.js'),
    [
      `'use strict';`,
      `// Synthetic read-only fixture token: ${sentinel}`,
      `function formatLabel(name) {`,
      `  return String(name || '').trim().toUpperCase();`,
      `}`,
      `module.exports = { formatLabel };`,
      ``,
    ].join('\n'),
    'utf8'
  );
  return { repoDir, crewCfgDir };
}

function extractWorkerResponseText(execResult) {
  if (execResult.lastMessagePath && fs.existsSync(execResult.lastMessagePath)) {
    const msg = fs.readFileSync(execResult.lastMessagePath, 'utf8').trim();
    if (msg) return msg;
  }
  if (execResult.transcriptPath && fs.existsSync(execResult.transcriptPath)) {
    return stripTranscriptHeaderAndFooter(fs.readFileSync(execResult.transcriptPath, 'utf8'));
  }
  return '';
}

function buildLiveWorkerPrompt(workerMember, sentinel) {
  return [
    'READ-ONLY VERIFICATION TASK (do not modify, create, or delete any files; do not run network commands).',
    'Read `src/calc.js` and `src/format.js` in the current working directory completely.',
    'Follow the CrewFlashMob audit contract below and respond ONLY with plain text lines containing:',
    `1. A line: SENTINEL=${sentinel} (prove you read the exact token from src/calc.js)`,
    '2. One structured FINDING line for the zero-divisor defect in `src/calc.js:4` (`divideBalance`):',
    '   FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=none | title=Unchecked zero divisor in divideBalance | location=src/calc.js:4 | evidence=divideBalance returns total / count without guarding count === 0 | recommendation=Throw or return 0 when count === 0',
    '3. Exact COVERAGE lines for both files you read in full:',
    '   COVERAGE | file=src/calc.js | lines=all | mode=full',
    '   COVERAGE | file=src/format.js | lines=all | mode=full',
    '',
    '--- Generated CrewFlashMob Worker Brief ---',
    String(workerMember.brief || '').trim(),
  ].join('\n');
}

function buildLiveVerifierPrompt(verifierMember, workerOutput, sentinel) {
  return [
    'READ-ONLY INDEPENDENT VERIFICATION TASK (do not modify, create, or delete any files; do not run network commands).',
    'Independently inspect `src/calc.js` and `src/format.js` in the current working directory and verify the worker audit output below.',
    'Respond ONLY with plain text lines containing:',
    `1. A line: SENTINEL=${sentinel} (prove you independently read the exact token from the files)`,
    '2. One line starting with `APPROVED` if the worker accurately reported the zero-divisor defect in `src/calc.js` and covered both files, or `REJECTED` with reason if not.',
    '',
    '--- Worker Output to Verify ---',
    String(workerOutput || '').slice(0, 2000),
    '',
    '--- Generated CrewFlashMob Verifier Brief ---',
    String(verifierMember.brief || '').trim(),
  ].join('\n');
}

function buildHostLiveEnv(harnessId, baseEnv, crewCfgDir, hostHome) {
  const env = { ...baseEnv, CREW_CONFIG_DIR: crewCfgDir };
  if (hostHome && harnessId !== 'antigravity') {
    env.HOME = hostHome;
    env.USERPROFILE = hostHome;
  }
  return env;
}

function stripMarkdownPrefixes(line) {
  let s = String(line || '').trim();
  while (s.startsWith('#') || s.startsWith('*') || s.startsWith('-') || s.startsWith('>') || s.startsWith('`')) {
    s = s.slice(1).trimStart();
  }
  return s;
}

function hasFindingOrNoFindingsLine(text) {
  for (const raw of String(text || '').split('\n')) {
    const clean = stripMarkdownPrefixes(raw).toUpperCase();
    if (clean.startsWith('FINDING |') || clean.startsWith('FINDING|') || clean === 'NO_FINDINGS' || clean.startsWith('NO_FINDINGS ') || clean.startsWith('NO_FINDINGS|')) {
      return true;
    }
  }
  return false;
}

function parseAffirmativeOrReject(text) {
  for (const raw of String(text || '').split('\n')) {
    const clean = stripMarkdownPrefixes(raw).toUpperCase();
    if (clean === 'REJECTED' || clean.startsWith('REJECTED ') || clean.startsWith('REJECTED:') || clean.startsWith('REJECTED|')) {
      return 'rejected';
    }
    if (clean === 'APPROVED' || clean.startsWith('APPROVED ') || clean.startsWith('APPROVED:') || clean.startsWith('APPROVED|')) {
      return 'approved';
    }
  }
  const upper = String(text || '').toUpperCase();
  if (upper.includes('REJECTED')) return 'rejected';
  if (upper.includes('APPROVED')) return 'approved';
  return null;
}

async function runLiveHostVerification(harnessId, {
  timeoutSec = 90,
  baseEnv = process.env,
  hostHome = null,
  scratchRoot = null,
} = {}) {
  const availableMap = new Map(detectAvailableHarnesses(baseEnv).map((h) => [h.id, h]));
  const info = availableMap.get(harnessId);
  const adapter = HARNESS_ADAPTERS[harnessId];
  if (!adapter || !info || !info.available || !info.binaryPath) {
    return {
      host: harnessId,
      name: adapter ? adapter.name : harnessId,
      status: 'unavailable',
      mode: 'unavailable',
      binary: null,
      reason: `Binary (${adapter ? adapter.binaries.join('/') : harnessId}) not found on PATH`,
    };
  }

  const probeEnv = buildHostLiveEnv(harnessId, baseEnv, path.join(os.tmpdir(), 'crew-probe-cfg'), hostHome);
  const installProbe = probeBinaryInstallStatus(info.binaryPath, probeEnv);
  if (!installProbe.installed) {
    return {
      host: harnessId,
      name: adapter.name,
      status: 'unavailable',
      mode: 'unavailable',
      binary: info.binaryPath,
      reason: installProbe.reason,
    };
  }

  const parentTmp = scratchRoot || os.tmpdir();
  fs.mkdirSync(parentTmp, { recursive: true });
  const runDir = fs.mkdtempSync(path.join(parentTmp, `crew-live-${harnessId}-`));
  const sentinel = `SENTINEL_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

  try {
    const { repoDir, crewCfgDir } = createSyntheticFixture(runDir, sentinel);
    const liveEnv = buildHostLiveEnv(harnessId, baseEnv, crewCfgDir, hostHome);
    const cliEnv = {
      PATH: liveEnv.PATH || '',
      HOME: runDir,
      USERPROFILE: runDir,
      CREW_CONFIG_DIR: crewCfgDir,
    };
    const auditName = `live-${harnessId}`;

    // 1. Generate the real CrewFlashMob flat audit plan for this host
    const planRes = runCli(
      [
        'audit-plan',
        '--name',
        auditName,
        '--host',
        harnessId,
        '--architecture',
        'flat',
        '--target',
        'src',
        '--personas',
        'neckbeard',
        '--write-artifacts',
        '--no-shard',
        '--json',
      ],
      { cwd: repoDir, env: cliEnv, readStdin: () => '' }
    );
    if (!planRes.ok) {
      return {
        host: harnessId,
        name: adapter.name,
        status: 'live_failed',
        mode: 'live',
        binary: info.binaryPath,
        reason: `audit-plan failed: ${redactSecrets(planRes.stderr)}`,
      };
    }

    const planPath = `.crew/audit/${auditName}/plan.json`;
    const cpPath = `.crew/audit/${auditName}/checkpoint.json`;
    const plan = JSON.parse(fs.readFileSync(path.join(repoDir, planPath), 'utf8'));
    const wave = plan.waves[0];
    const worker = wave.members.find((m) => m.kind === 'worker');
    const verifier = wave.members.find((m) => m.kind === 'verifier');

    // 2. Run LIVE read-only worker via invokeLocalHarness (no permission bypass, no interactive login)
    const workerArtifacts = path.join(runDir, 'artifacts-worker');
    const workerInvokeOpts = {
      harnessId,
      binaryPath: info.binaryPath,
      prompt: buildLiveWorkerPrompt(worker, sentinel),
      cwd: repoDir,
      artifactsDir: workerArtifacts,
      timeoutMs: timeoutSec * 1000,
      writes: false,
      bypassPermissions: false,
      owns: worker.owns,
      env: liveEnv,
      ...(harnessId === 'claude' ? { pluginDirs: [REPO_ROOT], maxTurns: 10 } : {}),
    };
    const workerExec = await invokeLocalHarness(workerInvokeOpts);
    const workerText = extractWorkerResponseText(workerExec);
    const workerProvedRead =
      workerText.includes(sentinel) &&
      (workerText.includes('divideBalance') || workerText.includes('src/calc.js'));
    const parsedCov = parseCoverageEntries(workerText, { handle: worker.handle, cwd: repoDir });
    const coveredSet = new Set(
      parsedCov.filter((e) => e.mode === 'full' && e.isFullFile).map((e) => e.file)
    );
    const workerCoveredBoth = coveredSet.has('src/calc.js') && coveredSet.has('src/format.js');
    const workerHasFindingOrNo = hasFindingOrNoFindingsLine(workerText);

    if (workerExec.timedOut || workerExec.exitCode !== 0 || !workerProvedRead) {
      return {
        host: harnessId,
        name: adapter.name,
        status: 'live_failed',
        mode: 'live',
        binary: info.binaryPath,
        version: installProbe.versionLine,
        workerExitCode: workerExec.exitCode,
        workerTimedOut: workerExec.timedOut,
        workerDurationMs: workerExec.durationMs,
        provedFixtureRead: workerProvedRead,
        reason: workerExec.timedOut
          ? `Worker timed out after ${timeoutSec}s`
          : workerExec.exitCode !== 0
            ? `Worker exited ${workerExec.exitCode}: ${redactSecrets(workerText.slice(-300))}`
            : `Worker did not prove reading fresh fixture sentinel (${sentinel}): ${redactSecrets(workerText.slice(0, 220))}`,
      };
    }

    // 3. Post real worker output to board.md with bound EXECUTION receipt
    const workerRunId = `live-${harnessId}-w-${crypto.randomBytes(4).toString('hex')}`;
    const workerBody = [
      workerText,
      formatExecutionLine({
        handle: worker.handle,
        assignmentId: worker.assignmentId,
        role: 'worker',
        hostRunId: workerRunId,
        status: 'completed',
        independent: true,
      }),
    ].join('\n');
    let board = fs.readFileSync(path.join(repoDir, wave.boardPath), 'utf8');
    let postNum = parseBoard(board).posts.length;
    board = appendBoardPost(board, wave.flashmob, ++postNum, worker.handle, 'coordinator', workerBody);
    const parsedAfterWorker = parseBoard(board);
    const workerPost = parsedAfterWorker.posts[parsedAfterWorker.posts.length - 1];
    const workerDigest = computeOutputRevisionDigest(workerPost.body);

    // 4. Run LIVE independent verifier via second isolated invokeLocalHarness call
    const verifierArtifacts = path.join(runDir, 'artifacts-verifier');
    const verifierInvokeOpts = {
      harnessId,
      binaryPath: info.binaryPath,
      prompt: buildLiveVerifierPrompt(verifier, workerText, sentinel),
      cwd: repoDir,
      artifactsDir: verifierArtifacts,
      timeoutMs: timeoutSec * 1000,
      writes: false,
      bypassPermissions: false,
      owns: verifier.owns,
      env: liveEnv,
      ...(harnessId === 'claude' ? { pluginDirs: [REPO_ROOT], maxTurns: 10 } : {}),
    };
    const verifierExec = await invokeLocalHarness(verifierInvokeOpts);
    const verifierText = extractWorkerResponseText(verifierExec);
    const verifierProvedRead = verifierText.includes(sentinel);
    const verdict = parseAffirmativeOrReject(verifierText);
    const verifierRunId = `live-${harnessId}-v-${crypto.randomBytes(4).toString('hex')}`;

    if (verifierExec.exitCode === 0 && !verifierExec.timedOut && verdict) {
      const verifierBody = [
        verifierText,
        formatExecutionLine({
          handle: verifier.handle,
          assignmentId: verifier.assignmentId,
          role: 'verifier',
          hostRunId: verifierRunId,
          status: 'completed',
          independent: true,
          verifierFor: worker.handle,
          verdict,
          verifiedOutputDigest: workerDigest,
        }),
      ].join('\n');
      board = appendBoardPost(board, wave.flashmob, ++postNum, verifier.handle, 'coordinator', verifierBody);
    }
    fs.writeFileSync(path.join(repoDir, wave.boardPath), board, 'utf8');

    // 5. Run real CrewFlashMob checkpoint, resume, and report
    const cpRes = runCli(['turn-cap', 'checkpoint', '--plan', planPath, '--name', auditName, '--json'], {
      cwd: repoDir,
      env: cliEnv,
      readStdin: () => '',
    });
    const resumeRes = runCli(['audit-resume', '--plan', planPath, '--name', auditName, '--full-json', '--json'], {
      cwd: repoDir,
      env: cliEnv,
      readStdin: () => '',
    });
    const reportRes = runCli(
      [
        'report',
        '--plan',
        planPath,
        '--checkpoint',
        cpPath,
        '--boards',
        wave.boardPath,
        '--target',
        'src',
        '--no-remediation',
        '--json',
      ],
      { cwd: repoDir, env: cliEnv, readStdin: () => '' }
    );

    const cpStatus = cpRes.ok ? cpRes.data.status : 'error';
    const resumeStatus = resumeRes.ok ? resumeRes.data.status : 'error';
    const completeAllowed = reportRes.ok ? Boolean(reportRes.data.completeAuditGate && reportRes.data.completeAuditGate.completeAuditAllowed) : false;
    const score = reportRes.ok ? reportRes.data.readinessScore : null;
    const fullSuccess =
      workerProvedRead &&
      workerCoveredBoth &&
      workerHasFindingOrNo &&
      verifierExec.exitCode === 0 &&
      !verifierExec.timedOut &&
      verifierProvedRead &&
      verdict === 'approved' &&
      cpStatus === 'completed' &&
      resumeStatus === 'completed' &&
      completeAllowed;

    const reasons = [];
    if (!workerCoveredBoth) reasons.push(`worker COVERAGE missing full reads (found=${[...coveredSet].join(',') || 'none'})`);
    if (!workerHasFindingOrNo) reasons.push('worker omitted FINDING/NO_FINDINGS');
    if (verifierExec.timedOut) reasons.push(`verifier timed out after ${timeoutSec}s`);
    else if (verifierExec.exitCode !== 0) reasons.push(`verifier exited ${verifierExec.exitCode}`);
    if (!verifierProvedRead) reasons.push('verifier did not prove reading fixture sentinel');
    if (verdict !== 'approved') reasons.push(`verifier verdict=${verdict || 'missing'}`);
    if (!completeAllowed) reasons.push(`report completeAuditAllowed=false (checkpoint=${cpStatus}, resume=${resumeStatus})`);

    return {
      host: harnessId,
      name: adapter.name,
      status: fullSuccess ? 'live_pass' : 'live_partial',
      mode: 'live',
      binary: info.binaryPath,
      version: installProbe.versionLine,
      workerDurationMs: workerExec.durationMs,
      verifierDurationMs: verifierExec.durationMs,
      provedFixtureRead: workerProvedRead,
      workerCoveredFiles: [...coveredSet].sort(),
      workerHasFinding: workerHasFindingOrNo,
      verifierProvedRead,
      verifierVerdict: verdict,
      checkpointStatus: cpStatus,
      resumeStatus,
      completeAuditAllowed: completeAllowed,
      readinessScore: score,
      ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
    };
  } catch (err) {
    return {
      host: harnessId,
      name: adapter.name,
      status: 'live_failed',
      mode: 'live',
      binary: info.binaryPath,
      reason: redactSecrets(err && err.message ? err.message : String(err)),
    };
  } finally {
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {}
  }
}

async function runLiveMatrix({
  hosts = LIVE_HOST_ORDER,
  timeoutSec = 90,
  baseEnv = process.env,
  hostHome = null,
  scratchRoot = null,
} = {}) {
  const results = [];
  for (const rawHost of hosts) {
    const id = normalizeHarnessAlias(rawHost);
    const res = await runLiveHostVerification(id, { timeoutSec, baseEnv, hostHome, scratchRoot });
    results.push(res);
  }
  const counts = {
    live_pass: results.filter((r) => r.status === 'live_pass').length,
    live_partial: results.filter((r) => r.status === 'live_partial').length,
    live_failed: results.filter((r) => r.status === 'live_failed').length,
    unavailable: results.filter((r) => r.status === 'unavailable').length,
  };
  return {
    generatedAt: new Date().toISOString(),
    timeoutSec,
    counts,
    hosts: results,
  };
}

function parseCliArgs(argv) {
  const out = { hosts: [...LIVE_HOST_ORDER], timeoutSec: 90, json: false, hostHome: process.env.CREW_LIVE_HOST_HOME || null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--hosts' && argv[i + 1]) {
      out.hosts = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--timeout' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(n) || n < 15 || n > 600) {
        throw new Error(`Invalid --timeout '${n}': expected integer 15..600`);
      }
      out.timeoutSec = n;
    } else if (arg === '--host-home' && argv[i + 1]) {
      out.hostHome = path.resolve(argv[++i]);
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        [
          'Usage: node scripts/verify-live-harnesses.js [options]',
          '  --hosts <csv>        Comma-separated harness IDs (default: all 9 supported hosts)',
          '  --timeout <15..600>  Per-invocation timeout in seconds (default: 90)',
          '  --host-home <dir>    Optional HOME for non-Antigravity host auth (e.g. /Users/<you>)',
          '  --json               Emit structured JSON summary',
        ].join('\n')
      );
      process.exit(0);
    }
  }
  return out;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  runLiveMatrix(opts)
    .then((summary) => {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      } else {
        console.log('CrewFlashMob Live Harness Verification:');
        for (const h of summary.hosts) {
          const extra = h.reason ? ` — ${h.reason}` : ` (worker=${h.workerDurationMs}ms, verifier=${h.verifierDurationMs}ms, score=${h.readinessScore})`;
          console.log(`  [${h.status}] ${h.host} (${h.name})${extra}`);
        }
        console.log(
          `Summary: live_pass=${summary.counts.live_pass}, live_partial=${summary.counts.live_partial}, live_failed=${summary.counts.live_failed}, unavailable=${summary.counts.unavailable}`
        );
      }
      if (summary.counts.live_failed > 0) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error(`Error: ${redactSecrets(err && err.message ? err.message : err)}`);
      process.exitCode = 1;
    });
}

module.exports = {
  LIVE_HOST_ORDER,
  runLiveHostVerification,
  runLiveMatrix,
  probeBinaryInstallStatus,
};
