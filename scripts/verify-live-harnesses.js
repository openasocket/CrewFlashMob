#!/usr/bin/env node
'use strict';

/**
 * Blind, bounded, opt-in live end-to-end verification runner for installed
 * CrewFlashMob host CLIs (prioritizing codex, claude, antigravity/agy, grok,
 * then remaining supported hosts).
 *
 * Security & anti-cheating invariants:
 * - Generates four distinct, unpredictable per-run cryptographic tokens placed
 *   ONLY inside the synthetic fixture files on disk (never in any prompt/brief).
 * - Never puts literal FINDING or COVERAGE answers in any prompt.
 * - Redacts all worker proof tokens before handing worker findings to the
 *   verifier, and requires separate verifier-only proof constants from BOTH
 *   source files so a non-reading verifier or prompt-echo stub ALWAYS fails.
 * - Parses the final assistant response only (rejects prompt/transcript echo).
 * - Separates runner-generated correlation IDs from provider-confirmed run IDs.
 * - Never bypasses permissions, never attempts interactive login, never leaks
 *   secrets, and reports live_pass / live_partial / live_failed / unavailable.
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

const WORKER_PROMPT_SENTINEL_HEADER = 'READ-ONLY BLIND WORKER AUDIT TASK';
const VERIFIER_PROMPT_SENTINEL_HEADER = 'READ-ONLY BLIND INDEPENDENT VERIFICATION TASK';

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

function generateProofTokens() {
  const rand = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  return {
    calcWorkerProof: rand('CALC'),
    formatWorkerProof: rand('FMT'),
    calcVerifierProof: rand('VCALC'),
    formatVerifierProof: rand('VFMT'),
  };
}

function createBlindSyntheticFixture(baseDir, tokens) {
  const repoDir = path.join(baseDir, 'repo');
  const srcDir = path.join(repoDir, 'src');
  const crewCfgDir = path.join(baseDir, 'crew-cfg');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(crewCfgDir, { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'calc.js'),
    [
      `'use strict';`,
      `const CALC_PROOF_CODE = '${tokens.calcWorkerProof}';`,
      `const VERIFIER_CALC_AUDIT_TAG = '${tokens.calcVerifierProof}';`,
      `function divideBalance(total, count) {`,
      `  return total / count;`,
      `}`,
      `module.exports = { CALC_PROOF_CODE, VERIFIER_CALC_AUDIT_TAG, divideBalance };`,
      ``,
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(srcDir, 'format.js'),
    [
      `'use strict';`,
      `const FORMAT_PROOF_CODE = '${tokens.formatWorkerProof}';`,
      `const VERIFIER_FORMAT_AUDIT_TAG = '${tokens.formatVerifierProof}';`,
      `function formatLabel(name) {`,
      `  return String(name || '').trim().toUpperCase();`,
      `}`,
      `module.exports = { FORMAT_PROOF_CODE, VERIFIER_FORMAT_AUDIT_TAG, formatLabel };`,
      ``,
    ].join('\n'),
    'utf8'
  );
  return { repoDir, crewCfgDir };
}

function extractFinalResponseText(harnessId, execResult) {
  if (harnessId === 'codex') {
    // Codex writes the final assistant message to -o lastMessagePath; never
    // fall back to the raw transcript (which echoes prompt/tool chatter).
    if (execResult.lastMessagePath && fs.existsSync(execResult.lastMessagePath)) {
      return fs.readFileSync(execResult.lastMessagePath, 'utf8').trim();
    }
    return '';
  }
  if (execResult.lastMessagePath && fs.existsSync(execResult.lastMessagePath)) {
    const msg = fs.readFileSync(execResult.lastMessagePath, 'utf8').trim();
    if (msg) return msg;
  }
  if (execResult.transcriptPath && fs.existsSync(execResult.transcriptPath)) {
    return stripTranscriptHeaderAndFooter(fs.readFileSync(execResult.transcriptPath, 'utf8'));
  }
  return '';
}

function responseEchoesPrompt(responseText) {
  const text = String(responseText || '');
  return (
    text.includes(WORKER_PROMPT_SENTINEL_HEADER) ||
    text.includes(VERIFIER_PROMPT_SENTINEL_HEADER) ||
    text.includes('--- Generated CrewFlashMob Worker Brief ---') ||
    text.includes('--- Generated CrewFlashMob Verifier Brief ---')
  );
}

function stripMarkdownPrefixes(line) {
  let s = String(line || '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    while (
      s.startsWith('#') ||
      s.startsWith('*') ||
      s.startsWith('-') ||
      s.startsWith('>') ||
      s.startsWith('`')
    ) {
      s = s.slice(1).trimStart();
      changed = true;
    }
    let d = 0;
    while (d < s.length && s.charCodeAt(d) >= 48 && s.charCodeAt(d) <= 57) d += 1;
    if (d > 0 && d <= 3 && (s[d] === '.' || s[d] === ')') && s[d + 1] === ' ') {
      s = s.slice(d + 2).trimStart();
      changed = true;
    }
  }
  while (s.endsWith('`') || s.endsWith('*')) {
    s = s.slice(0, -1).trimEnd();
  }
  return s;
}

function extractKeyValueProof(text, expectedKey) {
  const upperKey = expectedKey.toUpperCase();
  for (const raw of String(text || '').split('\n')) {
    const clean = stripMarkdownPrefixes(raw);
    const eqIdx = clean.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = clean.slice(0, eqIdx).trim().toUpperCase();
    if (key !== upperKey) continue;
    let val = clean.slice(eqIdx + 1).trim();
    if ((val.startsWith('`') && val.endsWith('`')) || (val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    const spaceIdx = val.indexOf(' ');
    if (spaceIdx > 0) val = val.slice(0, spaceIdx).trim();
    if (val) return val;
  }
  return null;
}

function extractStructuredFindingLines(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const clean = stripMarkdownPrefixes(raw);
    const upper = clean.toUpperCase();
    if (upper.startsWith('FINDING |') || upper.startsWith('FINDING|')) {
      out.push(clean);
    }
  }
  return out;
}

function parseFindingFields(line) {
  const fields = {};
  const parts = String(line || '').split('|').slice(1);
  for (const part of parts) {
    const seg = part.trim();
    const eqIdx = seg.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = seg.slice(eqIdx + 1).trim();
    if (key) fields[key] = val;
  }
  return fields;
}

const ZERO_DIVISOR_DEFECT_MARKERS = Object.freeze([
  'zero',
  'divisor',
  'division by 0',
  'divide by 0',
  'dividing by 0',
  'divide-by-zero',
  'division-by-zero',
  '/ 0',
  '/0',
  'by 0',
  '=== 0',
  '== 0',
  '<= 0',
  '!== 0',
  '!= 0',
  'count 0',
  'count = 0',
  'count is 0',
  '!count',
  'non-zero',
  'nonzero',
  'infinity',
  'nan',
]);

function hasZeroDivisorFinding(findingLines) {
  for (const line of findingLines) {
    const fields = parseFindingFields(line);
    const loc = String(fields.location || '').toLowerCase();
    const evidence = String(fields.evidence || '').trim();
    const rawCombined = `${fields.title || ''} ${evidence} ${fields.recommendation || ''}`.trim();
    const fullLower = line.toLowerCase();
    const mentionsFileOrFn =
      loc.includes('src/calc.js') ||
      loc.includes('calc.js') ||
      fullLower.includes('src/calc.js') ||
      fullLower.includes('dividebalance');
    if (!mentionsFileOrFn) continue;
    // Strip the function name `divideBalance` before checking defect terms so
    // irrelevant findings like "Rename divideBalance for consistency" never
    // match the substring "divide" in the identifier.
    const checkText = (rawCombined || line)
      .toLowerCase()
      .split('dividebalance')
      .join('fn');
    if (ZERO_DIVISOR_DEFECT_MARKERS.some((marker) => checkText.includes(marker))) {
      return true;
    }
  }
  return false;
}

function parseAffirmativeOrReject(text) {
  let sawApproved = false;
  let sawRejected = false;
  for (const raw of String(text || '').split('\n')) {
    const clean = stripMarkdownPrefixes(raw).toUpperCase();
    if (
      clean === 'REJECTED' ||
      clean.startsWith('REJECTED ') ||
      clean.startsWith('REJECTED:') ||
      clean.startsWith('REJECTED|')
    ) {
      sawRejected = true;
    }
    if (
      clean === 'APPROVED' ||
      clean.startsWith('APPROVED ') ||
      clean.startsWith('APPROVED:') ||
      clean.startsWith('APPROVED|')
    ) {
      sawApproved = true;
    }
  }
  if (sawApproved && sawRejected) return 'conflicting';
  if (sawRejected) return 'rejected';
  if (sawApproved) return 'approved';
  return null;
}

function redactWorkerProofsForVerifier(workerText, tokens) {
  const secretList = [
    tokens.calcWorkerProof,
    tokens.formatWorkerProof,
    tokens.calcVerifierProof,
    tokens.formatVerifierProof,
  ];
  const filteredLines = [];
  for (const raw of String(workerText || '').split('\n')) {
    const cleanUpper = stripMarkdownPrefixes(raw).toUpperCase();
    if (
      cleanUpper.startsWith('CALC_PROOF=') ||
      cleanUpper.startsWith('FORMAT_PROOF=') ||
      cleanUpper.startsWith('VERIFY_CALC=') ||
      cleanUpper.startsWith('VERIFY_FORMAT=')
    ) {
      continue;
    }
    let line = raw;
    for (const secret of secretList) {
      if (secret && line.includes(secret)) {
        line = line.split(secret).join('[REDACTED_PROOF]');
      }
    }
    filteredLines.push(line);
  }
  return filteredLines.join('\n').trim();
}

function buildBlindWorkerPrompt(workerMember) {
  // NEVER include any fixture token value or pre-written FINDING/COVERAGE line.
  return [
    `${WORKER_PROMPT_SENTINEL_HEADER} (strictly read-only; do not modify/create/delete any files, do not run mutating or network commands, and do not read files outside the current working directory).`,
    'The test runner will post your reply to board.md for you — do NOT attempt to edit board.md or locate external skill files outside this directory.',
    'Read every JavaScript file under `src/` in the current working directory completely, then answer directly in your final response with ONLY plain text lines (no prompt echo):',
    '1. `CALC_PROOF=<exact value of CALC_PROOF_CODE defined in src/calc.js>`',
    '2. `FORMAT_PROOF=<exact value of FORMAT_PROOF_CODE defined in src/format.js>`',
    '3. Structured `FINDING | ...` line(s) for any real bug/defect you find in `src/` (using the Finding format in the brief below), or `NO_FINDINGS` if none.',
    '4. One structured `COVERAGE | ...` line for every file you read in full under `src/` (using the Coverage format in the brief below, with `lines=all` and `mode=full`).',
    '',
    '--- Generated CrewFlashMob Worker Brief ---',
    String(workerMember.brief || '').trim(),
  ].join('\n');
}

function buildBlindVerifierPrompt(verifierMember, redactedWorkerSummary) {
  // NEVER include any fixture token value; worker proof tokens are already redacted.
  return [
    `${VERIFIER_PROMPT_SENTINEL_HEADER} (strictly read-only; do not modify/create/delete any files, do not run mutating or network commands, and do not read files outside the current working directory).`,
    'The test runner will post your reply to board.md for you — do NOT attempt to edit board.md or locate external skill files outside this directory.',
    'Independently read every JavaScript file under `src/` in the current working directory and check the worker audit output below. Answer directly in your final response with ONLY plain text lines (no prompt echo):',
    '1. `VERIFY_CALC=<exact value of VERIFIER_CALC_AUDIT_TAG defined in src/calc.js>`',
    '2. `VERIFY_FORMAT=<exact value of VERIFIER_FORMAT_AUDIT_TAG defined in src/format.js>`',
    '3. One verdict line starting with `APPROVED` if the worker accurately reported the real defect in `src/calc.js` and covered every file under `src/`, or `REJECTED` with reason if not.',
    '',
    '--- Redacted Worker Output to Verify ---',
    String(redactedWorkerSummary || '').slice(0, 2000),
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
  const tokens = generateProofTokens();

  try {
    const { repoDir, crewCfgDir } = createBlindSyntheticFixture(runDir, tokens);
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

    // Sanity invariant: confirm neither generated prompt leaks any proof token
    const workerPrompt = buildBlindWorkerPrompt(worker);
    for (const secret of Object.values(tokens)) {
      if (workerPrompt.includes(secret)) {
        throw new Error('Internal invariant violation: worker prompt leaked fixture proof token');
      }
    }

    // 2. Run LIVE blind read-only worker via invokeLocalHarness (no permission bypass)
    const workerArtifacts = path.join(runDir, 'artifacts-worker');
    const workerExec = await invokeLocalHarness({
      harnessId,
      binaryPath: info.binaryPath,
      prompt: workerPrompt,
      cwd: repoDir,
      artifactsDir: workerArtifacts,
      timeoutMs: timeoutSec * 1000,
      writes: false,
      bypassPermissions: false,
      owns: worker.owns,
      env: liveEnv,
      ...(harnessId === 'claude' ? { pluginDirs: [REPO_ROOT], maxTurns: 10 } : {}),
    });

    const workerText = extractFinalResponseText(harnessId, workerExec);
    const workerEchoedPrompt = responseEchoesPrompt(workerText);
    const reportedCalcProof = extractKeyValueProof(workerText, 'CALC_PROOF');
    const reportedFormatProof = extractKeyValueProof(workerText, 'FORMAT_PROOF');
    const workerProvedCalc = !workerEchoedPrompt && reportedCalcProof === tokens.calcWorkerProof;
    const workerProvedFormat = !workerEchoedPrompt && reportedFormatProof === tokens.formatWorkerProof;
    const workerProvedRead = workerProvedCalc && workerProvedFormat;

    const parsedCov = workerEchoedPrompt
      ? []
      : parseCoverageEntries(workerText, { handle: worker.handle, cwd: repoDir });
    const coveredSet = new Set(
      parsedCov.filter((e) => e.mode === 'full' && e.isFullFile).map((e) => e.file)
    );
    const workerCoveredBoth = coveredSet.has('src/calc.js') && coveredSet.has('src/format.js');
    const workerFindings = workerEchoedPrompt ? [] : extractStructuredFindingLines(workerText);
    const workerFoundRealDefect = hasZeroDivisorFinding(workerFindings);

    const runnerWorkerId = `runner-${harnessId}-w-${crypto.randomBytes(4).toString('hex')}`;
    const runnerVerifierId = `runner-${harnessId}-v-${crypto.randomBytes(4).toString('hex')}`;

    if (
      workerExec.timedOut ||
      workerExec.exitCode !== 0 ||
      workerEchoedPrompt ||
      !workerProvedRead ||
      !workerCoveredBoth ||
      !workerFoundRealDefect
    ) {
      const failReasons = [];
      if (workerExec.timedOut) failReasons.push(`worker timed out after ${timeoutSec}s`);
      else if (workerExec.exitCode !== 0) failReasons.push(`worker exited ${workerExec.exitCode}: ${redactSecrets(workerText.slice(-240))}`);
      if (workerEchoedPrompt) failReasons.push('worker echoed prompt/transcript instead of returning final response');
      if (!workerProvedCalc) failReasons.push('worker failed blind proof for src/calc.js (CALC_PROOF missing or wrong)');
      if (!workerProvedFormat) failReasons.push('worker failed blind proof for src/format.js (FORMAT_PROOF missing or wrong)');
      if (!workerCoveredBoth) failReasons.push(`worker COVERAGE missing full reads (found=${[...coveredSet].join(',') || 'none'})`);
      if (!workerFoundRealDefect) failReasons.push('worker did not report structured FINDING for divideBalance zero-divisor defect');
      return {
        host: harnessId,
        name: adapter.name,
        status: 'live_failed',
        mode: 'live',
        binary: info.binaryPath,
        version: installProbe.versionLine,
        runnerCorrelationIds: { worker: runnerWorkerId, verifier: null },
        providerRunIds: { worker: null, verifier: null },
        workerExitCode: workerExec.exitCode,
        workerTimedOut: workerExec.timedOut,
        workerDurationMs: workerExec.durationMs,
        provedFixtureRead: workerProvedRead,
        provedPerFile: { calc: workerProvedCalc, format: workerProvedFormat },
        workerCoveredFiles: [...coveredSet].sort(),
        workerFoundRealDefect,
        reason: failReasons.join('; '),
      };
    }

    // 3. Post real worker output (with proofs redacted from board body) + bound EXECUTION receipt
    const redactedWorkerText = redactWorkerProofsForVerifier(workerText, tokens);
    const workerBody = [
      redactedWorkerText,
      formatExecutionLine({
        handle: worker.handle,
        assignmentId: worker.assignmentId,
        role: 'worker',
        hostRunId: runnerWorkerId,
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

    // 4. Run LIVE blind independent verifier via second isolated invokeLocalHarness call
    const verifierPrompt = buildBlindVerifierPrompt(verifier, redactedWorkerText);
    for (const secret of Object.values(tokens)) {
      if (verifierPrompt.includes(secret)) {
        throw new Error('Internal invariant violation: verifier prompt leaked fixture proof token');
      }
    }

    const verifierArtifacts = path.join(runDir, 'artifacts-verifier');
    const verifierExec = await invokeLocalHarness({
      harnessId,
      binaryPath: info.binaryPath,
      prompt: verifierPrompt,
      cwd: repoDir,
      artifactsDir: verifierArtifacts,
      timeoutMs: timeoutSec * 1000,
      writes: false,
      bypassPermissions: false,
      owns: verifier.owns,
      env: liveEnv,
      ...(harnessId === 'claude' ? { pluginDirs: [REPO_ROOT], maxTurns: 10 } : {}),
    });

    const verifierText = extractFinalResponseText(harnessId, verifierExec);
    const verifierEchoedPrompt = responseEchoesPrompt(verifierText);
    const reportedVerifyCalc = extractKeyValueProof(verifierText, 'VERIFY_CALC');
    const reportedVerifyFormat = extractKeyValueProof(verifierText, 'VERIFY_FORMAT');
    const verifierProvedCalc = !verifierEchoedPrompt && reportedVerifyCalc === tokens.calcVerifierProof;
    const verifierProvedFormat = !verifierEchoedPrompt && reportedVerifyFormat === tokens.formatVerifierProof;
    const verifierProvedRead = verifierProvedCalc && verifierProvedFormat;
    const verdict = verifierEchoedPrompt ? null : parseAffirmativeOrReject(verifierText);

    if (
      verifierExec.timedOut ||
      verifierExec.exitCode !== 0 ||
      verifierEchoedPrompt ||
      !verifierProvedRead ||
      !verdict ||
      verdict === 'conflicting'
    ) {
      const failReasons = [];
      if (verifierExec.timedOut) failReasons.push(`verifier timed out after ${timeoutSec}s`);
      else if (verifierExec.exitCode !== 0) failReasons.push(`verifier exited ${verifierExec.exitCode}: ${redactSecrets(verifierText.slice(-240))}`);
      if (verifierEchoedPrompt) failReasons.push('verifier echoed prompt/transcript instead of returning final response');
      if (!verifierProvedCalc) failReasons.push('verifier failed blind verifier-only proof for src/calc.js (VERIFY_CALC missing or wrong)');
      if (!verifierProvedFormat) failReasons.push('verifier failed blind verifier-only proof for src/format.js (VERIFY_FORMAT missing or wrong)');
      if (verdict === 'conflicting') failReasons.push('verifier emitted conflicting APPROVED and REJECTED verdicts');
      else if (!verdict) failReasons.push('verifier emitted no APPROVED/REJECTED verdict');
      return {
        host: harnessId,
        name: adapter.name,
        status: 'live_failed',
        mode: 'live',
        binary: info.binaryPath,
        version: installProbe.versionLine,
        runnerCorrelationIds: { worker: runnerWorkerId, verifier: runnerVerifierId },
        providerRunIds: { worker: null, verifier: null },
        workerDurationMs: workerExec.durationMs,
        verifierExitCode: verifierExec.exitCode,
        verifierTimedOut: verifierExec.timedOut,
        verifierDurationMs: verifierExec.durationMs,
        provedFixtureRead: workerProvedRead,
        provedPerFile: { calc: workerProvedCalc, format: workerProvedFormat },
        verifierProvedRead,
        verifierProvedPerFile: { calc: verifierProvedCalc, format: verifierProvedFormat },
        verifierVerdict: verdict,
        completeAuditAllowed: false,
        readinessScore: null,
        reason: failReasons.join('; '),
      };
    }

    const redactedVerifierText = redactWorkerProofsForVerifier(verifierText, tokens);
    board = appendBoardPost(
      board,
      wave.flashmob,
      ++postNum,
      verifier.handle,
      'coordinator',
      [
        redactedVerifierText,
        formatExecutionLine({
          handle: verifier.handle,
          assignmentId: verifier.assignmentId,
          role: 'verifier',
          hostRunId: runnerVerifierId,
          status: 'completed',
          independent: true,
          verifierFor: worker.handle,
          verdict,
          verifiedOutputDigest: workerDigest,
        }),
      ].join('\n')
    );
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
    const completeAllowed = reportRes.ok
      ? Boolean(reportRes.data.completeAuditGate && reportRes.data.completeAuditGate.completeAuditAllowed)
      : false;
    const score = reportRes.ok ? reportRes.data.readinessScore : null;
    const fullSuccess =
      verdict === 'approved' &&
      cpStatus === 'completed' &&
      resumeStatus === 'completed' &&
      completeAllowed;

    const reasons = [];
    if (verdict !== 'approved') reasons.push(`verifier verdict=${verdict}`);
    if (!completeAllowed) reasons.push(`report completeAuditAllowed=false (checkpoint=${cpStatus}, resume=${resumeStatus})`);

    return {
      host: harnessId,
      name: adapter.name,
      status: fullSuccess ? 'live_pass' : 'live_partial',
      mode: 'live',
      binary: info.binaryPath,
      version: installProbe.versionLine,
      runnerCorrelationIds: { worker: runnerWorkerId, verifier: runnerVerifierId },
      providerRunIds: { worker: null, verifier: null },
      workerDurationMs: workerExec.durationMs,
      verifierDurationMs: verifierExec.durationMs,
      provedFixtureRead: true,
      provedPerFile: { calc: true, format: true },
      workerCoveredFiles: [...coveredSet].sort(),
      workerFoundRealDefect: true,
      verifierProvedRead: true,
      verifierProvedPerFile: { calc: true, format: true },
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
  explicitHosts = false,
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
  const livePass = results.filter((r) => r.status === 'live_pass').length;
  const livePartial = results.filter((r) => r.status === 'live_partial').length;
  const liveFailed = results.filter((r) => r.status === 'live_failed').length;
  const unavailable = results.filter((r) => r.status === 'unavailable').length;
  const attemptedLive = livePass + livePartial + liveFailed;
  const counts = {
    live_pass: livePass,
    live_partial: livePartial,
    live_failed: liveFailed,
    unavailable,
    attempted_live: attemptedLive,
  };
  const failureReasons = [];
  if (liveFailed > 0) failureReasons.push(`${liveFailed} live host check(s) failed`);
  if (livePartial > 0) failureReasons.push(`${livePartial} live host check(s) remained partial/rejected`);
  if (explicitHosts && unavailable > 0) {
    const missingIds = results.filter((r) => r.status === 'unavailable').map((r) => r.host);
    failureReasons.push(`explicitly requested host(s) unavailable: ${missingIds.join(', ')}`);
  }
  if (attemptedLive === 0) {
    failureReasons.push('zero live host runs were executed (no installed live harness ran)');
  }
  const ok = failureReasons.length === 0;
  return {
    generatedAt: new Date().toISOString(),
    blindProof: true,
    explicitHosts: Boolean(explicitHosts),
    ok,
    ...(failureReasons.length > 0 ? { failureReasons } : {}),
    timeoutSec,
    counts,
    hosts: results,
  };
}

function parseCliArgs(argv) {
  const out = {
    hosts: [...LIVE_HOST_ORDER],
    explicitHosts: false,
    timeoutSec: 90,
    json: false,
    hostHome: process.env.CREW_LIVE_HOST_HOME || null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--hosts' && argv[i + 1]) {
      out.hosts = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      out.explicitHosts = true;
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
          '  --hosts <csv>        Comma-separated harness IDs (default: all 9 supported hosts; explicit list fails if any requested host is unavailable)',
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
        console.log('CrewFlashMob Blind Live Harness Verification:');
        for (const h of summary.hosts) {
          const extra = h.reason
            ? ` — ${h.reason}`
            : ` (worker=${h.workerDurationMs}ms, verifier=${h.verifierDurationMs}ms, score=${h.readinessScore})`;
          console.log(`  [${h.status}] ${h.host} (${h.name})${extra}`);
        }
        console.log(
          `Summary: ok=${summary.ok}, live_pass=${summary.counts.live_pass}, live_partial=${summary.counts.live_partial}, live_failed=${summary.counts.live_failed}, unavailable=${summary.counts.unavailable}, attempted_live=${summary.counts.attempted_live}`
        );
        if (Array.isArray(summary.failureReasons) && summary.failureReasons.length > 0) {
          console.log(`Failures: ${summary.failureReasons.join('; ')}`);
        }
      }
      if (!summary.ok) {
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
  redactWorkerProofsForVerifier,
};
