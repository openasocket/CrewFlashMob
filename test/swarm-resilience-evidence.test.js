'use strict';
/**
 * Comprehensive Unit & Red-Team Verification Suite for Cross-Repo Swarm
 * Resilience & Evidence Patterns (CREW-HORDE-01..04):
 *
 * 1. Canary Pre-Flight (`lib/agent-runner.js` + `lib/wave-driver.js` + `--no-canary`)
 * 2. Mediated Claim/Finding Ledger + Second-Auditor Confirmation (`lib/claim-ledger.js` + CLI + `lib/report-aggregate.js` + `lib/wave-driver.js`)
 * 3. Time/Token-Boxed Repair Wave (`lib/turn-cap-control.js` + `lib/wave-driver.js` + CLI)
 * 4. Zero-JS Static Evidence Bundle Export (`lib/evidence-bundle.js` + `lib/hq-server.js` + CLI `export`)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const {
  CANARY_MIN_WORKERS,
  createCanaryHarnessTracker,
  classifyCanaryFailure,
  runWaveWithCanary,
} = require('../lib/agent-runner');
const {
  CLAIMS_OPEN_PREFIX,
  CLAIMS_CLOSE,
  MAX_CLAIMS_FILE_BYTES,
  MAX_CLAIMS_CLI_OUTPUT_BYTES,
  MAX_CLAIMS_COUNT,
  normalizeActorHandle,
  parseClaimsLedger,
  initClaimsLedger,
  recordClaim,
  confirmClaim,
  disputeClaim,
  summarizeClaimsLedger,
} = require('../lib/claim-ledger');
const {
  DEFAULT_REPAIR_WAVE_BUDGET,
  validateRepairWaveBudget,
  scopeRepairWaveTargets,
  checkRepairBudgetExhausted,
} = require('../lib/turn-cap-control');
const {
  WAVE_STATES,
  MAX_WAVE_NEXT_OUTPUT_BYTES,
  ingestWorkerOutput,
  computeWaveNextAction,
} = require('../lib/wave-driver');
const { aggregateCrewReport } = require('../lib/report-aggregate');
const {
  EVIDENCE_BUNDLE_SCHEMA,
  MAX_SOURCE_FILE_BYTES,
  DEFAULT_MAX_EXPORT_BYTES,
  CEILING_MAX_EXPORT_BYTES,
  MAX_HTTP_EXPORT_BYTES,
  MAX_INDEX_INLINE_PREVIEW_BYTES,
  resolveMaxExportBytes,
  assertSafeZipEntryName,
  createZipBuffer,
  parseZipBuffer,
  buildEvidenceBundleZip,
  exportEvidenceBundleToFile,
} = require('../lib/evidence-bundle');
const { createCrewHqServer } = require('../lib/hq-server');
const { runCli } = require('../bin/crew-flashmob');

function withTempDir(fn, prefix = 'cfm-swarm-resilience-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn, prefix = 'cfm-swarm-resilience-async-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeThreeSlicePlan(name = 'canary-wave') {
  return planFlashmob({
    name,
    host: 'claude',
    slices: [
      {
        id: 'api-slice',
        lane: 'implement',
        summary: 'Implement rate limit middleware',
        owns: ['src/api/rate.js'],
        writes: true,
        doneWhen: 'API tests pass',
      },
      {
        id: 'auth-slice',
        lane: 'implement',
        summary: 'Harden session token verification',
        owns: ['src/auth/guard.js'],
        writes: true,
        doneWhen: 'Auth tests pass',
      },
      {
        id: 'ui-slice',
        lane: 'experience',
        summary: 'Build accessible error banner',
        owns: ['src/ui/banner.html'],
        writes: true,
        doneWhen: 'UI tests pass',
      },
    ],
  });
}

function httpGetBuffer(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
  });
}

// ============================================================================
// 1. Canary Pre-Flight Tests (Unit + Red-Team Fail-Fast + Opt-Out)
// ============================================================================

test('1a. Canary Pre-Flight runs 1 canary first on >=3 workers, reuses its completed work on pass, and skips on verified harness', async () => {
  assert.equal(CANARY_MIN_WORKERS, 3);
  const tracker = createCanaryHarnessTracker();
  const events = [];
  const spawnLog = [];
  const workers = [
    { handle: 'api-slice' },
    { handle: 'auth-slice' },
    { handle: 'ui-slice' },
    { handle: 'docs-slice' },
  ];

  let canaryCompletedBeforeOthersStarted = false;
  let canaryDone = false;

  const res = await runWaveWithCanary({
    workers,
    harness: 'claude',
    provider: 'anthropic',
    verifiedHarnesses: tracker,
    onTelemetry: (evt) => events.push(evt),
    runWorker: async (worker, meta) => {
      spawnLog.push({ handle: worker.handle, isCanary: meta.isCanary });
      if (meta.isCanary) {
        await new Promise((r) => setTimeout(r, 15));
        canaryDone = true;
        return { exitCode: 0, timedOut: false, stdout: `done:${worker.handle}` };
      }
      if (worker.handle === 'auth-slice') {
        canaryCompletedBeforeOthersStarted = canaryDone;
      }
      return { exitCode: 0, timedOut: false, stdout: `done:${worker.handle}` };
    },
  });

  assert.equal(res.aborted, false);
  assert.equal(res.canaryRan, true);
  assert.equal(res.canaryHandle, 'api-slice');
  assert.equal(canaryCompletedBeforeOthersStarted, true, 'canary must finish before remaining workers fan out');
  assert.equal(res.results.length, 4);
  // Canary worker's completed work is reused — api-slice spawned strictly ONCE
  assert.equal(
    spawnLog.filter((s) => s.handle === 'api-slice').length,
    1,
    'canary worker must NOT be re-run after passing'
  );
  assert.equal(spawnLog.length, 4);
  assert.equal(res.results[0].result.stdout, 'done:api-slice');
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'canary_preflight');
  assert.equal(events[0].status, 'passed');
  assert.equal(events[0].harness, 'claude:anthropic');
  assert.ok(events[0].elapsedMs >= 0);
  assert.equal(events[0].avoidedSpawns, 0);
  assert.equal(tracker.isVerified('claude', 'anthropic'), true);

  // Second wave on now-verified harness skips canary and fans out immediately
  const secondEvents = [];
  const secondRes = await runWaveWithCanary({
    workers,
    harness: 'claude',
    provider: 'anthropic',
    verifiedHarnesses: tracker,
    onTelemetry: (evt) => secondEvents.push(evt),
    runWorker: async (worker) => ({ exitCode: 0, timedOut: false, stdout: `w2:${worker.handle}` }),
  });
  assert.equal(secondRes.canaryRan, false);
  assert.equal(secondEvents[0].status, 'skipped');
  assert.equal(secondEvents[0].avoidedSpawns, 0);
});

test('1b. Canary Pre-Flight red-team fail-fast aborts fan-out on auth, provider, proxy, and startup failures (1 spawn instead of N)', async () => {
  const cases = [
    {
      name: 'auth failure (401 invalid API key)',
      result: { exitCode: 1, timedOut: false, stderr: 'Error: 401 Unauthorized - invalid_api_key' },
      expectedCategory: 'auth',
    },
    {
      name: 'provider failure (503 service unavailable)',
      result: { exitCode: 1, timedOut: false, stderr: 'HTTP 503 Service Unavailable: overloaded_error' },
      expectedCategory: 'provider',
    },
    {
      name: 'proxy/TLS failure (ECONNREFUSED)',
      result: { exitCode: 1, timedOut: false, stderr: 'connect ECONNREFUSED 127.0.0.1:8888 (HTTPS_PROXY)' },
      expectedCategory: 'proxy',
    },
    {
      name: 'startup failure (ENOENT thrown error)',
      throwErr: Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }),
      expectedCategory: 'startup',
    },
  ];

  const workers = [
    { handle: 'w1' },
    { handle: 'w2' },
    { handle: 'w3' },
    { handle: 'w4' },
    { handle: 'w5' },
  ];

  for (const tc of cases) {
    let spawnCount = 0;
    const telemetry = [];
    const tracker = createCanaryHarnessTracker();

    const out = await runWaveWithCanary({
      workers,
      harness: 'codex',
      verifiedHarnesses: tracker,
      onTelemetry: (evt) => telemetry.push(evt),
      runWorker: async () => {
        spawnCount += 1;
        if (tc.throwErr) throw tc.throwErr;
        return tc.result;
      },
    });

    assert.equal(spawnCount, 1, `${tc.name}: must cost 1 spawn instead of ${workers.length}`);
    assert.equal(out.aborted, true, `${tc.name}: must abort remaining fan-out`);
    assert.equal(out.skippedWorkers.length, 4);
    assert.equal(out.canaryPreflight.event, 'canary_preflight');
    assert.equal(out.canaryPreflight.status, 'failed');
    assert.equal(out.canaryPreflight.harness, 'codex');
    assert.equal(out.canaryPreflight.avoidedSpawns, 4);
    assert.equal(out.canaryPreflight.failureCategory, tc.expectedCategory);
    assert.equal(telemetry.length, 1);
    assert.equal(tracker.isVerified('codex'), false);
  }

  // Classify check sanity
  assert.equal(classifyCanaryFailure({ exitCode: 0, timedOut: false }).abortFanout, false);
});

test('1c. Canary Pre-Flight wave-driver integration + explicit --no-canary opt-out via API and CLI', () => {
  withTempDir((tmpDir) => {
    const plan = makeThreeSlicePlan('canary-cli-test');
    const boardRel = '.crew/flashmob/canary-cli-test/board.md';
    const planRel = '.crew/flashmob/canary-cli-test/plan.json';
    fs.mkdirSync(path.join(tmpDir, '.crew/flashmob/canary-cli-test'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, boardRel), plan.board, 'utf8');
    fs.writeFileSync(path.join(tmpDir, planRel), JSON.stringify(plan, null, 2), 'utf8');

    // Unverified 3-worker wave -> spawn_canary targeting 1 worker first
    const canaryVerdict = computeWaveNextAction({ boardPath: boardRel, plan, cwd: tmpDir });
    assert.equal(canaryVerdict.state, 'dispatch_workers');
    assert.equal(canaryVerdict.recommendedAction.kind, 'spawn_canary');
    assert.deepEqual(canaryVerdict.recommendedAction.targets, ['api-slice']);
    assert.equal(canaryVerdict.canaryPreflight.status, 'required');
    assert.equal(canaryVerdict.canaryPreflight.canaryHandle, 'api-slice');

    // Explicit --no-canary via CLI bypasses canary and dispatches all 3 workers
    const cliRes = runCli([
      'wave',
      'next',
      '--file',
      boardRel,
      '--plan',
      planRel,
      '--cwd',
      tmpDir,
      '--no-canary',
      '--json',
    ]);
    assert.equal(cliRes.exitCode, 0);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.state, 'dispatch_workers');
    assert.equal(parsed.recommendedAction.kind, 'spawn_workers');
    assert.deepEqual(parsed.recommendedAction.targets, ['api-slice', 'auth-slice', 'ui-slice']);
    assert.equal(parsed.canaryPreflight.status, 'disabled');
    assert.equal(parsed.canaryPreflight.avoidedSpawns, 0);

    // Failed canary aborts fan-out in computeWaveNextAction
    const failVerdict = computeWaveNextAction({
      boardPath: boardRel,
      plan,
      cwd: tmpDir,
      canaryStatus: { status: 'failed', harness: 'claude', elapsedMs: 420, reason: '401 Unauthorized' },
    });
    assert.equal(failVerdict.state, 'board_error');
    assert.equal(failVerdict.recommendedAction.kind, 'abort_canary_failure');
    assert.equal(failVerdict.canaryPreflight.avoidedSpawns, 2);
  });
});

// ============================================================================
// 2. Mediated Claim/Finding Ledger + Second-Auditor Confirmation Tests
// ============================================================================

test('2a. Mediated claim ledger lifecycle (init/claim/confirm/dispute/summary), canonical markers, idempotency, and <= 8 KiB CLI cap', () => {
  withTempDir((tmpDir) => {
    const claimsRel = '.crew/flashmob/audit-sec/claims.md';
    const claimsAbs = path.join(tmpDir, claimsRel);

    // init via CLI
    const initRes = runCli(['claims', 'init', '--file', claimsRel, '--cwd', tmpDir, '--json']);
    assert.equal(initRes.exitCode, 0);
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.created, true);
    assert.equal(initJson.flashmob, 'audit-sec');

    // Idempotent second init
    const initAgain = initClaimsLedger({ filePath: claimsRel, cwd: tmpDir });
    assert.equal(initAgain.created, false);
    assert.equal(initAgain.idempotent, true);

    // Check canonical markers & 0o600 permissions
    const rawInit = fs.readFileSync(claimsAbs, 'utf8');
    assert.ok(rawInit.startsWith(`${CLAIMS_OPEN_PREFIX}audit-sec -->\n`));
    assert.ok(rawInit.trimEnd().endsWith(CLAIMS_CLOSE));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(claimsAbs).mode & 0o777, 0o600);
    }

    // Record High & Critical claims
    const c1 = runCli([
      'claims',
      'claim',
      '--file',
      claimsRel,
      '--id',
      'C-01',
      '--author',
      'EdgeLord',
      '--severity',
      'critical',
      '--title',
      'Timing oracle in session check',
      '--location',
      'src/auth/guard.js:42',
      '--evidence',
      'String === used on HMAC digest instead of timingSafeEqual',
      '--cwd',
      tmpDir,
      '--json',
    ]);
    assert.equal(c1.exitCode, 0);
    const c1Json = JSON.parse(c1.stdout);
    assert.equal(c1Json.appended, true);
    assert.deepEqual(c1Json.unconfirmedHighCritical, ['C-01']);

    // Idempotent identical claim write
    const c1Dup = recordClaim({
      filePath: claimsRel,
      id: 'C-01',
      author: 'edgelord',
      severity: 'critical',
      title: 'Timing oracle in session check',
      location: 'src/auth/guard.js:42',
      evidence: 'String === used on HMAC digest instead of timingSafeEqual',
      cwd: tmpDir,
    });
    assert.equal(c1Dup.appended, false);
    assert.equal(c1Dup.idempotent, true);

    // Record a second High claim and a Medium claim
    recordClaim({
      filePath: claimsRel,
      id: 'C-02',
      author: 'tinfoil',
      severity: 'high',
      title: 'Missing CSRF token check',
      location: 'src/api/rate.js:18',
      evidence: 'POST handler accepts request without X-Crew-Token',
      cwd: tmpDir,
    });
    recordClaim({
      filePath: claimsRel,
      id: 'C-03',
      author: 'hipster',
      severity: 'medium',
      title: 'Low contrast focus outline',
      location: 'src/ui/banner.html:12',
      evidence: 'Focus ring contrast is 2.1:1',
      cwd: tmpDir,
    });

    // Confirm C-01 by distinct second auditor (tinfoil) -> drops out of unconfirmedHighCritical
    const confRes = runCli([
      'claims',
      'confirm',
      '--file',
      claimsRel,
      '--id',
      'C-01',
      '--by',
      'TinFoil',
      '--evidence',
      'Reproduced timing delta on guard.js:42',
      '--cwd',
      tmpDir,
      '--json',
    ]);
    assert.equal(confRes.exitCode, 0);
    const confJson = JSON.parse(confRes.stdout);
    assert.equal(confJson.appended, true);
    assert.deepEqual(confJson.unconfirmedHighCritical, ['C-02']);

    // Dispute C-02 via CLI
    const dispRes = runCli([
      'claims',
      'dispute',
      '--file',
      claimsRel,
      '--id',
      'C-02',
      '--by',
      'neckbeard',
      '--reason',
      'Endpoint is read-only GET in router.js:9',
      '--cwd',
      tmpDir,
      '--json',
    ]);
    assert.equal(dispRes.exitCode, 0);
    const dispJson = JSON.parse(dispRes.stdout);
    assert.deepEqual(dispJson.openDisputes, ['C-02']);

    // Summary check
    const sumRes = runCli(['claims', 'summary', '--file', claimsRel, '--cwd', tmpDir, '--json']);
    assert.equal(sumRes.exitCode, 0);
    assert.ok(Buffer.byteLength(sumRes.stdout, 'utf8') <= MAX_CLAIMS_CLI_OUTPUT_BYTES);
    const sumJson = JSON.parse(sumRes.stdout);
    assert.equal(sumJson.totalClaims, 3);
    assert.deepEqual(sumJson.unconfirmedHighCritical, ['C-02']);
    assert.deepEqual(sumJson.openDisputes, ['C-02']);
    assert.equal(sumJson.secondAuditorRouting[0].excludeAuthor, 'tinfoil');

    // Stress test: 120 claims still stay strictly <= 8192 UTF-8 bytes in CLI summary --json
    for (let i = 10; i < 130; i += 1) {
      recordClaim({
        filePath: claimsRel,
        id: `C-${i}`,
        author: 'edgelord',
        severity: i % 3 === 0 ? 'high' : 'low',
        title: `Finding ${i} with verbose context payload`,
        location: `src/mod-${i}/handler.js:${i}`,
        evidence: `Detailed reproduction trace ${'x'.repeat(80)}`,
        cwd: tmpDir,
      });
    }
    const bigSum = runCli(['claims', 'summary', '--file', claimsRel, '--cwd', tmpDir, '--json']);
    assert.equal(bigSum.exitCode, 0);
    assert.ok(
      Buffer.byteLength(bigSum.stdout, 'utf8') <= MAX_CLAIMS_CLI_OUTPUT_BYTES,
      `Expected claims summary <= 8192 B, got ${Buffer.byteLength(bigSum.stdout, 'utf8')} B`
    );
    const bigParsed = JSON.parse(bigSum.stdout);
    assert.equal(bigParsed.truncated, true);
  });
});

test('2b. Claim ledger red-team: self-confirmation spoofing, duplicate IDs, single author, missing location/evidence, marker injection, and symlinks', () => {
  withTempDir((tmpDir) => {
    const claimsRel = '.crew/flashmob/redteam-claims/claims.md';
    initClaimsLedger({ filePath: claimsRel, cwd: tmpDir });

    // Mandatory location & evidence
    assert.throws(
      () =>
        recordClaim({
          filePath: claimsRel,
          id: 'C-LOC',
          author: 'edgelord',
          severity: 'high',
          location: '   ',
          evidence: 'valid evidence',
          cwd: tmpDir,
        }),
      /MissingLocation|location/i
    );
    assert.throws(
      () =>
        recordClaim({
          filePath: claimsRel,
          id: 'C-EV',
          author: 'edgelord',
          severity: 'high',
          location: 'src/a.js:1',
          evidence: '',
          cwd: tmpDir,
        }),
      /MissingEvidence|evidence/i
    );

    // Record base claim by edgelord
    recordClaim({
      filePath: claimsRel,
      id: 'C-01',
      author: 'edgelord',
      severity: 'critical',
      title: 'RCE vector',
      location: 'src/exec.js:10',
      evidence: 'shell: true with user input',
      cwd: tmpDir,
    });

    // Single author violation & duplicate claim ID with different content
    assert.throws(
      () =>
        recordClaim({
          filePath: claimsRel,
          id: 'C-01',
          author: 'tinfoil',
          severity: 'critical',
          title: 'RCE vector',
          location: 'src/exec.js:10',
          evidence: 'shell: true with user input',
          cwd: tmpDir,
        }),
      /single author/i
    );
    assert.throws(
      () =>
        recordClaim({
          filePath: claimsRel,
          id: 'C-01',
          author: 'edgelord',
          severity: 'critical',
          title: 'Different title',
          location: 'src/exec.js:10',
          evidence: 'shell: true with user input',
          cwd: tmpDir,
        }),
      /already exists/i
    );

    // Self-confirmation spoofing variants (exact, case, whitespace, @-prefix)
    for (const spoof of ['edgelord', 'EdgeLord', 'EDGELORD', '  edgelord  ', '\tEdgeLord\n', '@edgelord', ' @EDGELORD ']) {
      assert.throws(
        () => confirmClaim({ filePath: claimsRel, id: 'C-01', by: spoof, evidence: 'LGTM', cwd: tmpDir }),
        /Self-confirmation is forbidden/i,
        `Must reject self-confirmation spoof: ${JSON.stringify(spoof)}`
      );
    }

    // Homoglyph & zero-width handle spoofing rejected fail-closed
    for (const badHandle of ['edgel\u200bord', '\u0435dgelord', 'edge lord', 'edgelord\0']) {
      assert.throws(() => normalizeActorHandle(badHandle), /Invalid/i);
    }

    // Hand-tampered claims.md containing self-confirmation caught on parse
    const tampered =
      '<!-- crew-claims:v1 flashmob=redteam-claims -->\n' +
      '<!-- claim id=C-99 author=edgelord severity=critical -->\n' +
      'title: Forged\n' +
      'location: src/x.js:1\n' +
      'evidence: proof\n' +
      '<!-- /claim -->\n' +
      '<!-- confirm id=C-99 by=EDGELORD -->\n' +
      'evidence: self-approved\n' +
      '<!-- /confirm -->\n' +
      '<!-- /crew-claims -->\n';
    assert.throws(() => parseClaimsLedger(tampered), /Self-confirmation is forbidden/i);

    // Marker injection rejected
    assert.throws(
      () =>
        recordClaim({
          filePath: claimsRel,
          id: 'C-INJ',
          author: 'tinfoil',
          severity: 'high',
          location: 'src/x.js:1',
          evidence: 'proof <!-- /crew-claims --> injected',
          cwd: tmpDir,
        }),
      /markers are forbidden/i
    );

    // Symlink & path traversal fail-closed
    const outsideFile = path.join(tmpDir, 'outside.md');
    fs.writeFileSync(outsideFile, 'secret', 'utf8');
    const symlinkRel = '.crew/flashmob/redteam-claims/evil-link.md';
    fs.symlinkSync(outsideFile, path.join(tmpDir, symlinkRel));
    assert.throws(() => summarizeClaimsLedger({ filePath: symlinkRel, cwd: tmpDir }), /Refusing symlink/i);
    assert.throws(() => initClaimsLedger({ filePath: '../escape.md', cwd: tmpDir }), /path traversal/i);
  });
});

test('2c. report-aggregate.js auto-discovers sibling claims.md and surfaces unconfirmedHighCritical for second-auditor routing', () => {
  withTempDir((tmpDir) => {
    const fmDir = path.join(tmpDir, '.crew/flashmob/sec-review');
    fs.mkdirSync(fmDir, { recursive: true });
    const boardRel = '.crew/flashmob/sec-review/board.md';
    const claimsRel = '.crew/flashmob/sec-review/claims.md';

    const boardText =
      '<!-- crew-board:v1 flashmob=sec-review -->\n' +
      '<!-- post 1 from=coordinator to=all -->\n' +
      'Roster: @edgelord red-team @tinfoil security\n' +
      '<!-- /post -->\n' +
      '<!-- post 2 from=edgelord to=coordinator -->\n' +
      'FINDING | severity=critical | bucket=security | title=Unchecked JWT alg=none | location=src/auth.js:12 | evidence=Accepts unsigned tokens\n' +
      '<!-- /post -->\n' +
      '<!-- /crew-board -->\n';
    fs.writeFileSync(path.join(tmpDir, boardRel), boardText, 'utf8');

    initClaimsLedger({ filePath: claimsRel, cwd: tmpDir });
    recordClaim({
      filePath: claimsRel,
      id: 'C-JWT',
      author: 'edgelord',
      severity: 'critical',
      title: 'Unchecked JWT alg=none',
      location: 'src/auth.js:12',
      evidence: 'Accepts unsigned tokens',
      cwd: tmpDir,
    });

    const report = aggregateCrewReport({ boards: [boardRel], cwd: tmpDir });
    assert.ok(report.claimsLedger, 'sibling claims.md should be auto-discovered');
    assert.deepEqual(report.unconfirmedHighCritical, ['C-JWT']);
    assert.equal(report.secondAuditorRouting[0].id, 'C-JWT');
    assert.equal(report.secondAuditorRouting[0].excludeAuthor, 'edgelord');
  });
});

// ============================================================================
// 3. Time/Token-Boxed Repair Wave Tests (Validation + Scoping + Never Re-Dispatch Passing)
// ============================================================================

test('3a. RepairWaveBudget validation rejects NaN, <= 0, Infinity, non-integer maxTurns, and malformed targetIds', () => {
  const valid = validateRepairWaveBudget({
    maxTurns: 25,
    maxUsd: 1.75,
    maxWallSec: 180,
    targetIds: ['C-02', 'auth-slice', 'C-02'],
  });
  assert.deepEqual(valid, {
    maxTurns: 25,
    maxUsd: 1.75,
    maxWallSec: 180,
    targetIds: ['C-02', 'auth-slice'],
  });

  const invalidBudgets = [
    null,
    [],
    { maxTurns: NaN, maxUsd: 1, maxWallSec: 60, targetIds: [] },
    { maxTurns: 0, maxUsd: 1, maxWallSec: 60, targetIds: [] },
    { maxTurns: -10, maxUsd: 1, maxWallSec: 60, targetIds: [] },
    { maxTurns: 12.5, maxUsd: 1, maxWallSec: 60, targetIds: [] },
    { maxTurns: Infinity, maxUsd: 1, maxWallSec: 60, targetIds: [] },
    { maxTurns: 10, maxUsd: NaN, maxWallSec: 60, targetIds: [] },
    { maxTurns: 10, maxUsd: 0, maxWallSec: 60, targetIds: [] },
    { maxTurns: 10, maxUsd: -0.5, maxWallSec: 60, targetIds: [] },
    { maxTurns: 10, maxUsd: Infinity, maxWallSec: 60, targetIds: [] },
    { maxTurns: 10, maxUsd: 1, maxWallSec: NaN, targetIds: [] },
    { maxTurns: 10, maxUsd: 1, maxWallSec: 0, targetIds: [] },
    { maxTurns: 10, maxUsd: 1, maxWallSec: -1, targetIds: [] },
    { maxTurns: 10, maxUsd: 1, maxWallSec: Infinity, targetIds: [] },
    { maxTurns: 10, maxUsd: 1, maxWallSec: 60, targetIds: 'auth-slice' },
    { maxTurns: 10, maxUsd: 1, maxWallSec: 60, targetIds: [''] },
    { maxTurns: 10, maxUsd: 1, maxWallSec: 60, targetIds: ['bad\0id'] },
  ];
  for (const bad of invalidBudgets) {
    assert.throws(() => validateRepairWaveBudget(bad), /Invalid RepairWaveBudget/i);
  }

  // Budget exhaustion check
  const ex = checkRepairBudgetExhausted(valid, { turnsUsed: 25, usdUsed: 0.5, wallSecUsed: 40 });
  assert.equal(ex.exhausted, true);
  assert.equal(ex.remaining.turns, 0);
  const ok = checkRepairBudgetExhausted(valid, { turnsUsed: 10, usdUsed: 0.5, wallSecUsed: 40 });
  assert.equal(ok.exhausted, false);
});

test('3b. dispatch_repair wave state scopes strictly to open disputes, unconfirmed High/Critical claims, or failed checks and NEVER re-dispatches passing slices', () => {
  assert.ok(WAVE_STATES.includes('dispatch_repair'));

  // Direct scoping helper never includes passing slices
  const scoped = scopeRepairWaveTargets({
    budget: { maxTurns: 20, maxUsd: 1.5, maxWallSec: 120, targetIds: ['auth-slice', 'ui-slice', 'C-01'] },
    openDisputes: ['C-01'],
    unconfirmedHighCritical: [],
    failedChecks: ['auth-slice'],
    passingSlices: ['ui-slice'],
  });
  assert.deepEqual(scoped.targetIds, ['C-01', 'auth-slice']);
  assert.deepEqual(scoped.excludedPassingSlices, ['ui-slice']);
  assert.equal(scoped.targetIds.includes('ui-slice'), false);

  withTempDir((tmpDir) => {
    const plan = planFlashmob({
      name: 'repair-wave-test',
      host: 'claude',
      slices: [
        {
          id: 'auth-slice',
          lane: 'implement',
          summary: 'Harden auth guard',
          owns: ['src/auth/guard.js'],
          writes: true,
          doneWhen: 'Auth tests pass',
        },
        {
          id: 'ui-slice',
          lane: 'experience',
          summary: 'Polish checkout banner',
          owns: ['src/ui/banner.html'],
          writes: true,
          doneWhen: 'UI tests pass',
        },
      ],
    });
    const boardRel = '.crew/flashmob/repair-wave-test/board.md';
    const claimsRel = '.crew/flashmob/repair-wave-test/claims.md';
    const planRel = '.crew/flashmob/repair-wave-test/plan.json';
    fs.mkdirSync(path.join(tmpDir, '.crew/flashmob/repair-wave-test'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, boardRel), plan.board, 'utf8');
    fs.writeFileSync(path.join(tmpDir, planRel), JSON.stringify(plan, null, 2), 'utf8');

    // Both workers post, ui-slice APPROVED, auth-slice APPROVED on board — but claims.md has unconfirmed Critical C-01!
    ingestWorkerOutput({ boardPath: boardRel, plan, from: 'auth-slice', body: 'Done auth', cwd: tmpDir });
    ingestWorkerOutput({ boardPath: boardRel, plan, from: 'ui-slice', body: 'Done ui', cwd: tmpDir });
    ingestWorkerOutput({ boardPath: boardRel, plan, from: 'hipster-verifier', body: 'APPROVED ui-slice', cwd: tmpDir });
    ingestWorkerOutput({ boardPath: boardRel, plan, from: 'neckbeard-reviewer', body: 'APPROVED auth-slice', cwd: tmpDir });

    initClaimsLedger({ filePath: claimsRel, cwd: tmpDir });
    recordClaim({
      filePath: claimsRel,
      id: 'C-01',
      author: 'edgelord',
      severity: 'critical',
      title: 'Unconfirmed token replay',
      location: 'src/auth/guard.js:30',
      evidence: 'Nonce not invalidated after use',
      cwd: tmpDir,
    });

    // Even if caller tries to include passing 'ui-slice' in repairBudget.targetIds, it MUST be excluded!
    const verdict = computeWaveNextAction({
      boardPath: boardRel,
      plan,
      cwd: tmpDir,
      repairBudget: {
        maxTurns: 20,
        maxUsd: 1.5,
        maxWallSec: 120,
        targetIds: ['C-01', 'ui-slice'],
      },
    });
    assert.equal(verdict.state, 'dispatch_repair');
    assert.equal(verdict.readyToLand, false);
    assert.equal(verdict.recommendedAction.kind, 'spawn_repair');
    assert.deepEqual(verdict.repairWave.targetIds, ['C-01']);
    assert.deepEqual(verdict.repairWave.excludedPassingSlices, ['ui-slice']);
    assert.deepEqual(verdict.unconfirmedHighCritical, ['C-01']);
    assert.ok(Buffer.byteLength(JSON.stringify(verdict), 'utf8') <= MAX_WAVE_NEXT_OUTPUT_BYTES);

    // Invalid NaN repair budget via CLI fails closed
    assert.throws(
      () =>
        runCli([
          'wave',
          'next',
          '--file',
          boardRel,
          '--plan',
          planRel,
          '--cwd',
          tmpDir,
          '--repair-max-turns',
          'NaN',
          '--json',
        ]),
      /Invalid RepairWaveBudget/i
    );

    // Once C-01 is confirmed by a second auditor (tinfoil), wave transitions cleanly to ready_to_land!
    confirmClaim({
      filePath: claimsRel,
      id: 'C-01',
      by: 'tinfoil',
      evidence: 'Verified fix and confirmed replay protection',
      cwd: tmpDir,
    });
    const finalVerdict = computeWaveNextAction({ boardPath: boardRel, plan, cwd: tmpDir });
    assert.equal(finalVerdict.state, 'ready_to_land');
    assert.equal(finalVerdict.readyToLand, true);
  });
});

// ============================================================================
// 4. Zero-JS Static Evidence Bundle Export Tests (CLI + Loopback HTTP + Red-Team)
// ============================================================================

test('4a. Evidence bundle CLI export produces valid crew.evidence-bundle.v1 ZIP with SHA-256 manifest, zero <script>, strict CSP, XSS escaping, and secret scrubbing', () => {
  withTempDir((tmpDir) => {
    const fmDir = path.join(tmpDir, '.crew/flashmob/xss-secret-bundle');
    fs.mkdirSync(fmDir, { recursive: true });
    const boardRel = '.crew/flashmob/xss-secret-bundle/board.md';
    const claimsRel = '.crew/flashmob/xss-secret-bundle/claims.md';
    const reportRel = 'audit-report.md';
    const pmRel = 'post-mortem.md';
    const zipRel = 'evidence-out.zip';

    const fakeApiKey = 'sk-ant-api03-SUPERSECRETKEYVALUE1234567890';
    const fakeGhp = 'ghp_1234567890ABCDEFGHIJKLMNOPQRSTUVWX';
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';

    const boardText =
      '<!-- crew-board:v1 flashmob=xss-secret-bundle -->\n' +
      '<!-- post 1 from=coordinator to=all -->\n' +
      'Roster: @edgelord red-team @tinfoil security\n' +
      '<!-- /post -->\n' +
      '<!-- post 2 from=edgelord to=coordinator -->\n' +
      `Found XSS ${xssPayload} and leaked key ${fakeApiKey} at /Users/alice/private-repo/app.js\n` +
      '<!-- /post -->\n' +
      '<!-- /crew-board -->\n';
    fs.writeFileSync(path.join(tmpDir, boardRel), boardText, 'utf8');

    initClaimsLedger({ filePath: claimsRel, cwd: tmpDir });
    recordClaim({
      filePath: claimsRel,
      id: 'C-XSS',
      author: 'edgelord',
      severity: 'critical',
      title: `Reflected ${xssPayload}`,
      location: 'src/render.js:77',
      evidence: `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig and ${fakeGhp}`,
      cwd: tmpDir,
    });

    fs.writeFileSync(
      path.join(tmpDir, reportRel),
      `# Audit Report\n\nSecret token="super-secret-token-value-999999"\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----\n${xssPayload}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, pmRel),
      `# Post-Mortem\n\nRoot cause involved ${xssPayload} and ${fakeApiKey}\n`,
      'utf8'
    );

    const cliRes = runCli([
      'export',
      '--out',
      zipRel,
      '--board',
      boardRel,
      '--claims',
      claimsRel,
      '--report',
      reportRel,
      '--post-mortem',
      pmRel,
      '--project',
      `demo-${xssPayload}`,
      '--cwd',
      tmpDir,
      '--json',
    ]);
    assert.equal(cliRes.exitCode, 0);
    const cliJson = JSON.parse(cliRes.stdout);
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.schema, EVIDENCE_BUNDLE_SCHEMA);

    const zipBytes = fs.readFileSync(path.join(tmpDir, zipRel));
    assert.equal(crypto.createHash('sha256').update(zipBytes).digest('hex'), cliJson.sha256);

    const entries = parseZipBuffer(zipBytes);
    assert.ok(entries.has('evidence-manifest.json'));
    assert.ok(entries.has('index.html'));
    assert.ok(entries.has('board.md'));
    assert.ok(entries.has('claims.md'));
    assert.ok(entries.has('report.md'));
    assert.ok(entries.has('post-mortem.md'));

    // Verify manifest per-file SHA-256 checksums & exact byte lengths
    const manifest = JSON.parse(entries.get('evidence-manifest.json').toString('utf8'));
    assert.equal(manifest.schema, 'crew.evidence-bundle.v1');
    assert.equal(manifest.zeroScript, true);
    assert.equal(manifest.secretScrubbed, true);
    assert.ok(manifest.csp.includes("default-src 'none'"));
    assert.equal(manifest.files.length, 5);
    for (const fileMeta of manifest.files) {
      const actualBuf = entries.get(fileMeta.path);
      assert.ok(actualBuf, `Manifest file missing from ZIP: ${fileMeta.path}`);
      assert.equal(actualBuf.length, fileMeta.bytes);
      assert.equal(crypto.createHash('sha256').update(actualBuf).digest('hex'), fileMeta.sha256);
    }

    // Verify strict CSP, zero <script> tags, and complete XSS escaping in index.html
    const indexHtml = entries.get('index.html').toString('utf8');
    assert.ok(indexHtml.includes("default-src 'none'"), 'index.html must include default-src none CSP');
    assert.equal(/<script\b/i.test(indexHtml), false, 'index.html must contain zero <script> tags');
    assert.equal(indexHtml.includes('<img src=x onerror='), false, 'raw XSS img tag must be escaped');
    assert.ok(indexHtml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'XSS payload must be HTML-escaped');

    // Verify secrets & workstation home paths are scrubbed across ALL files in the ZIP
    for (const [name, buf] of entries.entries()) {
      const content = buf.toString('utf8');
      assert.equal(content.includes(fakeApiKey), false, `${name} must not leak Anthropic API key`);
      assert.equal(content.includes(fakeGhp), false, `${name} must not leak GitHub PAT`);
      assert.equal(content.includes('super-secret-token-value-999999'), false, `${name} must not leak token= assignment`);
      assert.equal(content.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC'), false, `${name} must not leak PEM private key`);
      assert.equal(content.includes('/Users/alice/'), false, `${name} must scrub workstation home paths`);
    }
  });
});

test('4b. Evidence bundle red-team: zip-slip entry names, path traversal, and symlinks fail closed', () => {
  // Zip-slip rejection
  for (const evilName of [
    '../evil.txt',
    'a/../../etc/passwd',
    '/etc/passwd',
    'C:\\Windows\\system.ini',
    'nested\\file.txt',
    'good/./bad.txt',
    'bad\0name.txt',
  ]) {
    assert.throws(() => assertSafeZipEntryName(evilName), /ZipSlip|Refusing|Invalid/i);
    assert.throws(() => createZipBuffer([{ name: evilName, content: 'x' }]), /ZipSlip|Refusing|Invalid/i);
  }

  withTempDir((tmpDir) => {
    const outside = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(outside, 'sensitive', 'utf8');
    const ws = path.join(tmpDir, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    // Symlinked board input fails closed
    const linkBoard = path.join(ws, 'board.md');
    fs.symlinkSync(outside, linkBoard);
    assert.throws(
      () => buildEvidenceBundleZip({ cwd: ws, boardPath: 'board.md', enforceContainment: true }),
      /Refusing symlink/i
    );

    // Symlinked output zip fails closed
    const linkOut = path.join(ws, 'out.zip');
    fs.symlinkSync(outside, linkOut);
    assert.throws(
      () => exportEvidenceBundleToFile({ cwd: ws, outPath: 'out.zip', enforceContainment: true }),
      /Refusing symlink/i
    );

    // Path traversal in --out fails closed
    assert.throws(
      () => exportEvidenceBundleToFile({ cwd: ws, outPath: '../escape.zip', enforceContainment: true }),
      /path traversal/i
    );
  });
});

test('4c. Loopback-only GET /export.zip on hq-server.js serves valid crew.evidence-bundle.v1 ZIP and enforces loopback Host & slug validation', async () => {
  await withTempDirAsync(async (tmpDir) => {
    const telemetryDir = path.join(tmpDir, 'telemetry');
    const wsDir = path.join(tmpDir, 'project-a');
    fs.mkdirSync(path.join(wsDir, '.crew/flashmob/live-bundle'), { recursive: true });
    fs.mkdirSync(telemetryDir, { recursive: true });

    const boardText =
      '<!-- crew-board:v1 flashmob=live-bundle -->\n' +
      '<!-- post 1 from=coordinator to=all -->\n' +
      'Roster: @edgelord red-team @tinfoil security\n' +
      '<!-- /post -->\n' +
      '<!-- post 2 from=edgelord to=coordinator -->\n' +
      'Checked loopback guard with <script>bad()</script>\n' +
      '<!-- /post -->\n' +
      '<!-- /crew-board -->\n';
    fs.writeFileSync(path.join(wsDir, '.crew/flashmob/live-bundle/board.md'), boardText, 'utf8');
    initClaimsLedger({
      filePath: '.crew/flashmob/live-bundle/claims.md',
      cwd: wsDir,
    });
    recordClaim({
      filePath: '.crew/flashmob/live-bundle/claims.md',
      id: 'C-LIVE',
      author: 'edgelord',
      severity: 'high',
      title: 'Live server check',
      location: 'lib/hq-server.js:140',
      evidence: 'Verified loopback-only export',
      cwd: wsDir,
    });

    const srv = createCrewHqServer({ cwd: wsDir, telemetryDir, env: { ...process.env, CREW_CONFIG_DIR: tmpDir } });
    const info = await srv.listen(0);
    try {
      assert.equal(info.host, '127.0.0.1');

      // Valid loopback GET /export.zip
      const okRes = await httpGetBuffer(`${info.url}export.zip?slug=live-bundle`);
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.headers['content-type'], 'application/zip');
      assert.equal(okRes.headers['x-crew-evidence-schema'], 'crew.evidence-bundle.v1');
      assert.equal(okRes.headers['content-security-policy'], "default-src 'none'");

      const entries = parseZipBuffer(okRes.body);
      const manifest = JSON.parse(entries.get('evidence-manifest.json').toString('utf8'));
      assert.equal(manifest.schema, 'crew.evidence-bundle.v1');
      assert.equal(manifest.flashmob, 'live-bundle');
      const indexHtml = entries.get('index.html').toString('utf8');
      assert.equal(/<script\b/i.test(indexHtml), false);
      assert.ok(indexHtml.includes('&lt;script&gt;bad()&lt;/script&gt;'));

      // DNS rebinding / non-loopback Host header rejected with 403
      const badHost = await httpGetBuffer(`${info.url}export.zip`, { Host: 'evil.attacker.test' });
      assert.equal(badHost.statusCode, 403);

      // Invalid slug traversal rejected with 400
      const badSlug = await httpGetBuffer(`${info.url}export.zip?slug=../etc`);
      assert.equal(badSlug.statusCode, 400);

      // Unregistered project rejected with 404
      const badProj = await httpGetBuffer(`${info.url}export.zip?project=unregistered-proj`);
      assert.equal(badProj.statusCode, 404);
    } finally {
      await srv.close();
    }
  });
});

test('4d. Aligned caps mirror CrewFlashMob defaults and support multi-MiB real-world exports with bounded index.html preview', () => {
  // Verify aligned caps mirror existing CrewFlashMob constants
  assert.equal(MAX_SOURCE_FILE_BYTES, 64 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_EXPORT_BYTES, 256 * 1024 * 1024);
  assert.equal(CEILING_MAX_EXPORT_BYTES, 512 * 1024 * 1024);
  assert.equal(MAX_HTTP_EXPORT_BYTES, 64 * 1024 * 1024);
  assert.equal(MAX_INDEX_INLINE_PREVIEW_BYTES, 256 * 1024);
  assert.equal(MAX_CLAIMS_FILE_BYTES, 4 * 1024 * 1024);
  assert.equal(MAX_CLAIMS_COUNT, 1000);
  assert.deepEqual(DEFAULT_REPAIR_WAVE_BUDGET, {
    maxTurns: 40,
    maxUsd: 5.0,
    maxWallSec: 600,
  });

  // CREW_MAX_EXPORT_BYTES override & 512 MiB ceiling clamp
  assert.equal(resolveMaxExportBytes(undefined, {}), 256 * 1024 * 1024);
  assert.equal(
    resolveMaxExportBytes(undefined, { CREW_MAX_EXPORT_BYTES: String(384 * 1024 * 1024) }),
    384 * 1024 * 1024
  );
  assert.equal(
    resolveMaxExportBytes(undefined, { CREW_MAX_EXPORT_BYTES: String(2 * 1024 * 1024 * 1024) }),
    512 * 1024 * 1024
  );

  // Export a 3 MiB report (> old 2 MiB cap): full 3 MiB preserved in ZIP, index.html inline preview bounded
  withTempDir((tmpDir) => {
    const bigReportPath = path.join(tmpDir, 'large-audit-report.md');
    const line = 'Finding detail line with verified audit evidence for large-scale multi-wave run.\n';
    const bigReport = `# Large Real-World Audit Report\n\n${line.repeat(42000)}`; // ~3.3 MiB
    assert.ok(Buffer.byteLength(bigReport, 'utf8') > 3 * 1024 * 1024);
    fs.writeFileSync(bigReportPath, bigReport, 'utf8');

    const built = buildEvidenceBundleZip({
      cwd: tmpDir,
      flashmob: 'large-audit',
      reportPath: 'large-audit-report.md',
      enforceContainment: true,
    });
    const entries = parseZipBuffer(built.zipBuffer);
    const extractedReport = entries.get('report.md');
    const extractedHtml = entries.get('index.html').toString('utf8');

    assert.equal(extractedReport.toString('utf8'), bigReport, 'full 3+ MiB report.md must be preserved in ZIP');
    assert.ok(
      Buffer.byteLength(extractedHtml, 'utf8') < 400 * 1024,
      'index.html inline preview must remain compact even for multi-MiB reports'
    );
    assert.ok(extractedHtml.includes('inline preview truncated at 256 KiB'), 'index.html should note inline preview truncation');
    assert.equal(/<script\b/i.test(extractedHtml), false);

    // Oversized bundle fails closed against maxBundleBytes
    assert.throws(
      () =>
        buildEvidenceBundleZip({
          cwd: tmpDir,
          flashmob: 'large-audit',
          reportText: bigReport,
          maxBundleBytes: 1024 * 1024,
        }),
      /OversizedBundle|exceeds .* byte limit/i
    );
  });
});
