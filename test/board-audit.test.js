'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob, appendBoardPost, parseBoard } = require('../lib/flashmob');
const {
  SCHEMA_VERSION,
  MAX_BOARD_AUDIT_OUTPUT_BYTES,
  DEFAULT_MAX_REVIEW_ROUNDS,
  countReviewRoundsForSlice,
  capBoardAuditReport,
  auditBoard,
} = require('../lib/board-audit');
const { runCli } = require('../bin/crew-flashmob');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function withTempDir(fn, prefix = 'crew-board-audit-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeSlice(id, lane, owns, writes = true) {
  return {
    id,
    lane,
    summary: `Deliver ${id}`,
    owns: Array.isArray(owns) ? owns : [owns],
    writes,
    doneWhen: `Verify ${id} exits 0`,
  };
}

function appendNext(board, flashmob, from, to, body) {
  const parsed = parseBoard(board);
  const nextNum = parsed.posts.length + 1;
  return appendBoardPost(board, flashmob, nextNum, from, to, body);
}

function makeMultiSlicePlan() {
  // 5 implement slices -> 2 read-only neckbeard-reviewer verifiers (4 + 1 = 1:4 grouping),
  // 1 metrics slice -> 1 read-only measureup-auditor verifier,
  // 1 read-only audit slice -> no verifier required.
  return planFlashmob({
    name: 'phase2-audit-demo',
    host: 'antigravity',
    slices: [
      makeSlice('impl-1', 'implement', ['lib/mod1.js'], true),
      makeSlice('impl-2', 'implement', ['lib/mod2.js'], true),
      makeSlice('impl-3', 'implement', ['lib/mod3.js'], true),
      makeSlice('impl-4', 'implement', ['lib/mod4.js'], true),
      makeSlice('impl-5', 'implement', ['lib/mod5.js'], true),
      makeSlice('metrics-1', 'metrics', ['lib/metrics.js'], true),
      makeSlice('sec-audit', 'audit', ['lib/mod1.js', 'lib/metrics.js'], false),
    ],
  });
}

function makeSimpleTwoSlicePlan() {
  return planFlashmob({
    name: 'simple-audit-wave',
    host: 'antigravity',
    slices: [
      makeSlice('slice-a', 'implement', ['lib/a.js'], true),
      makeSlice('slice-b', 'implement', ['lib/b.js'], true),
      makeSlice('metrics-a', 'metrics', ['lib/m.js'], true),
    ],
  });
}

test('1. complete multi-slice board with worker posts + 1:4 verifier pass returns readyToLand: true, all 3 gates true, and exact plan.gitTrailer', () => {
  const plan = makeMultiSlicePlan();

  // Confirm 1:4 grouping produced 2 neckbeard verifiers + 1 measureup verifier
  const verifiers = plan.members.filter((m) => m.kind === 'verifier');
  assert.deepEqual(
    verifiers.map((v) => ({ handle: v.handle, checks: v.checks })),
    [
      { handle: 'neckbeard-reviewer', checks: ['impl-1', 'impl-2', 'impl-3', 'impl-4'] },
      { handle: 'neckbeard-reviewer-2', checks: ['impl-5'] },
      { handle: 'measureup-auditor', checks: ['metrics-1'] },
    ]
  );

  let board = plan.board;
  for (const w of plan.members.filter((m) => m.kind === 'worker')) {
    board = appendNext(board, plan.name, w.handle, 'coordinator', `DONE: ${w.handle} verified`);
  }
  board = appendNext(board, plan.name, 'neckbeard-reviewer', 'coordinator', 'PASS: impl-1..4 verified');
  board = appendNext(board, plan.name, 'neckbeard-reviewer-2', 'impl-5', 'PASS: impl-5 verified');
  board = appendNext(board, plan.name, 'measureup-auditor', 'all', 'PASS: metrics-1 verified');

  // 1a. Audit with explicit validated plan
  const report = auditBoard({ boardText: board, plan });
  assert.equal(report.schemaVersion, SCHEMA_VERSION);
  assert.equal(report.flashmob, plan.name);
  assert.equal(report.postCount, parseBoard(board).posts.length);
  assert.equal(report.readyToLand, true);
  assert.deepEqual(report.gates, {
    disjointOwnership: true,
    verified1to4: true,
    idempotentBoard: true,
  });
  assert.deepEqual(report.missingWorkers, []);
  assert.deepEqual(report.missingVerifiers, []);
  assert.deepEqual(report.unverifiedSlices, []);
  assert.deepEqual(report.unknownSenders, []);
  assert.deepEqual(report.reviewRoundsExceeded, []);
  assert.equal(report.recommendedGitTrailer, plan.gitTrailer);
  assert.equal(report.truncated, false);
  assert.equal(report.omittedCount, 0);

  // 1b. Audit without external plan (reconstructed from Post #1 Roster + coordinator briefs)
  const boardOnlyReport = auditBoard({ boardText: board });
  assert.equal(boardOnlyReport.readyToLand, true);
  assert.deepEqual(boardOnlyReport.gates, {
    disjointOwnership: true,
    verified1to4: true,
    idempotentBoard: true,
  });
  assert.equal(boardOnlyReport.recommendedGitTrailer, plan.gitTrailer);

  // 1c. Audit with raw FlashmobRequest input (auto-planned)
  const reqReport = auditBoard({
    boardText: board,
    plan: {
      name: 'phase2-audit-demo',
      host: 'antigravity',
      slices: [
        makeSlice('impl-1', 'implement', ['lib/mod1.js'], true),
        makeSlice('impl-2', 'implement', ['lib/mod2.js'], true),
        makeSlice('impl-3', 'implement', ['lib/mod3.js'], true),
        makeSlice('impl-4', 'implement', ['lib/mod4.js'], true),
        makeSlice('impl-5', 'implement', ['lib/mod5.js'], true),
        makeSlice('metrics-1', 'metrics', ['lib/metrics.js'], true),
        makeSlice('sec-audit', 'audit', ['lib/mod1.js', 'lib/metrics.js'], false),
      ],
    },
  });
  assert.equal(reqReport.readyToLand, true);
  assert.equal(reqReport.recommendedGitTrailer, plan.gitTrailer);

  // 1d. Boundary: exactly 3 review rounds (`<= DEFAULT_MAX_REVIEW_ROUNDS`) still passes
  const simple = makeSimpleTwoSlicePlan();
  let b3 = simple.board;
  b3 = appendNext(b3, simple.name, 'slice-a', 'coordinator', 'initial');
  b3 = appendNext(b3, simple.name, 'slice-b', 'coordinator', 'done b');
  b3 = appendNext(b3, simple.name, 'metrics-a', 'coordinator', 'done m');
  b3 = appendNext(b3, simple.name, 'measureup-auditor', 'coordinator', 'PASS metrics-a');
  // Initial verifier review + 3 verifier -> worker -> verifier fix loops
  b3 = appendNext(b3, simple.name, 'neckbeard-reviewer', 'slice-a', 'issue 1');
  for (let round = 1; round <= DEFAULT_MAX_REVIEW_ROUNDS; round += 1) {
    b3 = appendNext(b3, simple.name, 'slice-a', 'coordinator', `fix ${round}`);
    b3 = appendNext(
      b3,
      simple.name,
      'neckbeard-reviewer',
      round === DEFAULT_MAX_REVIEW_ROUNDS ? 'coordinator' : 'slice-a',
      round === DEFAULT_MAX_REVIEW_ROUNDS ? 'PASS' : `issue ${round + 1}`
    );
  }
  const exactThreeReport = auditBoard({ boardText: b3, plan: simple });
  assert.equal(exactThreeReport.readyToLand, true);
  assert.deepEqual(exactThreeReport.reviewRoundsExceeded, []);
  assert.equal(
    countReviewRoundsForSlice(parseBoard(b3).posts, 'slice-a', 'neckbeard-reviewer'),
    3
  );
});

test('2. gate failure diagnostics: missing worker, missing verifier, early verifier post, spoofed handle, >3 review rounds, and structural errors', () => {
  const plan = makeSimpleTwoSlicePlan();

  // 2a. Missing worker post (`slice-b` never posts)
  let missingWorkerBoard = plan.board;
  missingWorkerBoard = appendNext(missingWorkerBoard, plan.name, 'slice-a', 'coordinator', 'done a');
  missingWorkerBoard = appendNext(missingWorkerBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
  missingWorkerBoard = appendNext(missingWorkerBoard, plan.name, 'neckbeard-reviewer', 'coordinator', 'PASS');
  missingWorkerBoard = appendNext(missingWorkerBoard, plan.name, 'measureup-auditor', 'coordinator', 'PASS');

  const mwReport = auditBoard({ boardText: missingWorkerBoard, plan });
  assert.equal(mwReport.readyToLand, false);
  assert.equal(mwReport.gates.disjointOwnership, true);
  assert.equal(mwReport.gates.idempotentBoard, true);
  assert.equal(mwReport.gates.verified1to4, false);
  assert.deepEqual(mwReport.missingWorkers, ['slice-b']);
  assert.deepEqual(mwReport.missingVerifiers, []);
  assert.deepEqual(mwReport.unverifiedSlices, ['slice-b']);
  assert.deepEqual(mwReport.unknownSenders, []);
  assert.deepEqual(mwReport.reviewRoundsExceeded, []);

  // 2b. Missing verifier post (`measureup-auditor` never posts)
  let missingVerifierBoard = plan.board;
  missingVerifierBoard = appendNext(missingVerifierBoard, plan.name, 'slice-a', 'coordinator', 'done a');
  missingVerifierBoard = appendNext(missingVerifierBoard, plan.name, 'slice-b', 'coordinator', 'done b');
  missingVerifierBoard = appendNext(missingVerifierBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
  missingVerifierBoard = appendNext(missingVerifierBoard, plan.name, 'neckbeard-reviewer', 'coordinator', 'PASS');

  const mvReport = auditBoard({ boardText: missingVerifierBoard, plan });
  assert.equal(mvReport.readyToLand, false);
  assert.equal(mvReport.gates.disjointOwnership, true);
  assert.equal(mvReport.gates.idempotentBoard, true);
  assert.equal(mvReport.gates.verified1to4, false);
  assert.deepEqual(mvReport.missingWorkers, []);
  assert.deepEqual(mvReport.missingVerifiers, ['measureup-auditor']);
  assert.deepEqual(mvReport.unverifiedSlices, ['metrics-a']);

  // 2c. Verifier posts BEFORE worker finishes (stale verdict) or addresses unrelated slice only
  let earlyVerifierBoard = plan.board;
  earlyVerifierBoard = appendNext(earlyVerifierBoard, plan.name, 'slice-b', 'coordinator', 'done b');
  earlyVerifierBoard = appendNext(earlyVerifierBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
  earlyVerifierBoard = appendNext(earlyVerifierBoard, plan.name, 'neckbeard-reviewer', 'coordinator', 'premature PASS');
  earlyVerifierBoard = appendNext(earlyVerifierBoard, plan.name, 'slice-a', 'coordinator', 'done a AFTER verifier');
  earlyVerifierBoard = appendNext(earlyVerifierBoard, plan.name, 'measureup-auditor', 'coordinator', 'PASS metrics-a');

  const evReport = auditBoard({ boardText: earlyVerifierBoard, plan });
  assert.equal(evReport.readyToLand, false);
  assert.equal(evReport.gates.verified1to4, false);
  assert.deepEqual(evReport.missingWorkers, []);
  assert.deepEqual(evReport.missingVerifiers, []);
  assert.deepEqual(evReport.unverifiedSlices, ['slice-a']);

  // Verifier posting specifically `to=slice-b` after both workers finish still leaves `slice-a` unverified
  let targetedBoard = plan.board;
  targetedBoard = appendNext(targetedBoard, plan.name, 'slice-a', 'coordinator', 'done a');
  targetedBoard = appendNext(targetedBoard, plan.name, 'slice-b', 'coordinator', 'done b');
  targetedBoard = appendNext(targetedBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
  targetedBoard = appendNext(targetedBoard, plan.name, 'neckbeard-reviewer', 'slice-b', 'PASS slice-b only');
  targetedBoard = appendNext(targetedBoard, plan.name, 'measureup-auditor', 'metrics-a', 'PASS metrics-a');

  const targetedReport = auditBoard({ boardText: targetedBoard, plan });
  assert.equal(targetedReport.readyToLand, false);
  assert.deepEqual(targetedReport.unverifiedSlices, ['slice-a']);

  // 2d. Spoofed non-roster `from` handle
  let spoofedBoard = plan.board;
  spoofedBoard = appendNext(spoofedBoard, plan.name, 'slice-a', 'coordinator', 'done a');
  spoofedBoard = appendNext(spoofedBoard, plan.name, 'slice-b', 'coordinator', 'done b');
  spoofedBoard = appendNext(spoofedBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
  const spoofPostNumber = parseBoard(spoofedBoard).posts.length + 1;
  spoofedBoard = appendNext(spoofedBoard, plan.name, 'rogue-impostor', 'coordinator', 'fake approval');
  spoofedBoard = appendNext(spoofedBoard, plan.name, 'neckbeard-reviewer', 'coordinator', 'PASS');
  spoofedBoard = appendNext(spoofedBoard, plan.name, 'measureup-auditor', 'coordinator', 'PASS');

  const spoofReport = auditBoard({ boardText: spoofedBoard, plan });
  assert.equal(spoofReport.readyToLand, false);
  assert.equal(spoofReport.gates.idempotentBoard, false);
  assert.equal(spoofReport.gates.disjointOwnership, true);
  assert.equal(spoofReport.gates.verified1to4, true);
  assert.deepEqual(spoofReport.unknownSenders, [
    { postNumber: spoofPostNumber, from: 'rogue-impostor', to: 'coordinator' },
  ]);

  // 2e. > 3 review rounds triggers reviewRoundsExceeded
  let loopBoard = plan.board;
  loopBoard = appendNext(loopBoard, plan.name, 'slice-a', 'coordinator', 'initial a');
  loopBoard = appendNext(loopBoard, plan.name, 'slice-b', 'coordinator', 'done b');
  loopBoard = appendNext(loopBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
  loopBoard = appendNext(loopBoard, plan.name, 'measureup-auditor', 'coordinator', 'PASS m');
  loopBoard = appendNext(loopBoard, plan.name, 'neckbeard-reviewer', 'slice-a', 'round 0 findings');
  for (let round = 1; round <= 4; round += 1) {
    loopBoard = appendNext(loopBoard, plan.name, 'slice-a', 'coordinator', `revision ${round}`);
    loopBoard = appendNext(
      loopBoard,
      plan.name,
      'neckbeard-reviewer',
      round === 4 ? 'coordinator' : 'slice-a',
      round === 4 ? 'PASS after 4 rounds' : `round ${round} findings`
    );
  }

  const loopReport = auditBoard({ boardText: loopBoard, plan });
  assert.equal(loopReport.readyToLand, false);
  assert.equal(loopReport.gates.verified1to4, false);
  assert.deepEqual(loopReport.reviewRoundsExceeded, [
    {
      slice: 'slice-a',
      verifier: 'neckbeard-reviewer',
      rounds: 4,
      maxReviewRounds: 3,
    },
  ]);

  // Raising maxReviewRounds to 4 clears the failure
  const relaxedLoopReport = auditBoard({ boardText: loopBoard, plan, maxReviewRounds: 4 });
  assert.equal(relaxedLoopReport.readyToLand, true);
  assert.deepEqual(relaxedLoopReport.reviewRoundsExceeded, []);

  // 2f. Gate 1 overlapping writer paths, Gate 2 write-enabled / >4 verifier, Gate 3 malformed board & slug mismatch
  const overlappingPlan = {
    name: plan.name,
    members: [
      { handle: 'slice-a', kind: 'worker', role: 'implement', writes: true, owns: ['lib/Shared/core.js'], checks: [] },
      { handle: 'slice-b', kind: 'worker', role: 'implement', writes: true, owns: ['lib/shared'], checks: [] },
      {
        handle: 'neckbeard-reviewer',
        kind: 'verifier',
        role: 'review',
        writes: false,
        owns: ['lib/shared'],
        checks: ['slice-a', 'slice-b'],
      },
    ],
  };
  let overlapBoard = appendBoardPost('', plan.name, 1, 'coordinator', 'all', 'Roster: @slice-a implement @slice-b implement @neckbeard-reviewer review');
  overlapBoard = appendNext(overlapBoard, plan.name, 'slice-a', 'coordinator', 'done a');
  overlapBoard = appendNext(overlapBoard, plan.name, 'slice-b', 'coordinator', 'done b');
  overlapBoard = appendNext(overlapBoard, plan.name, 'neckbeard-reviewer', 'coordinator', 'PASS');

  const overlapReport = auditBoard({ boardText: overlapBoard, plan: overlappingPlan });
  assert.equal(overlapReport.readyToLand, false);
  assert.equal(overlapReport.gates.disjointOwnership, false);

  // Write-enabled verifier or >4 checked slices fails Gate 2
  const writeVerifierPlan = {
    name: plan.name,
    members: [
      { handle: 'slice-a', kind: 'worker', role: 'implement', writes: true, owns: ['lib/a.js'], checks: [] },
      {
        handle: 'neckbeard-reviewer',
        kind: 'verifier',
        role: 'review',
        writes: true,
        owns: ['lib/a.js'],
        checks: ['slice-a'],
      },
    ],
  };
  const writeVerifierReport = auditBoard({ boardText: overlapBoard, plan: writeVerifierPlan });
  assert.equal(writeVerifierReport.readyToLand, false);
  assert.equal(writeVerifierReport.gates.verified1to4, false);

  // Malformed board (unclosed board marker) returns structured Gate 3 failure report instead of throwing
  const malformedReport = auditBoard({
    boardText: '<!-- crew-board:v1 flashmob=simple-audit-wave -->\n<!-- post 1 from=coordinator to=all -->\nRoster: @slice-a implement\n',
    plan,
  });
  assert.equal(malformedReport.readyToLand, false);
  assert.equal(malformedReport.gates.idempotentBoard, false);
  assert.equal(malformedReport.gates.verified1to4, false);
  assert.ok(malformedReport.boardError && malformedReport.boardError.code);

  // Flashmob slug mismatch between board and plan fails Gate 3
  const mismatchPlan = { ...plan, name: 'other-flashmob' };
  const mismatchReport = auditBoard({ boardText: missingWorkerBoard, plan: mismatchPlan });
  assert.equal(mismatchReport.readyToLand, false);
  assert.equal(mismatchReport.gates.idempotentBoard, false);
  assert.equal(mismatchReport.boardError.code, 'BoardFlashmob');
});

test('3. symlinked --file or --plan fails closed, oversized audit diagnostics stay <= 8192 UTF-8 bytes, and CLI exit codes work', () => {
  withTempDir((tmpDir) => {
    const plan = makeSimpleTwoSlicePlan();
    const realDir = path.join(tmpDir, 'real');
    fs.mkdirSync(realDir, { recursive: true });

    // Build a valid passing board and save alongside plan JSON
    let passingBoard = plan.board;
    passingBoard = appendNext(passingBoard, plan.name, 'slice-a', 'coordinator', 'done a');
    passingBoard = appendNext(passingBoard, plan.name, 'slice-b', 'coordinator', 'done b');
    passingBoard = appendNext(passingBoard, plan.name, 'metrics-a', 'coordinator', 'done m');
    passingBoard = appendNext(passingBoard, plan.name, 'neckbeard-reviewer', 'coordinator', 'PASS');
    passingBoard = appendNext(passingBoard, plan.name, 'measureup-auditor', 'coordinator', 'PASS');

    const boardFile = path.join(realDir, 'board.md');
    const planFile = path.join(realDir, 'plan.json');
    fs.writeFileSync(boardFile, passingBoard, 'utf8');
    fs.writeFileSync(planFile, JSON.stringify(plan, null, 2), 'utf8');

    // 3a. Symlinked --file, symlinked --plan, symlinked parent directory, relative `..` traversal, and symlinked --cwd all fail closed
    const symlinkBoard = path.join(tmpDir, 'board-link.md');
    const symlinkPlan = path.join(tmpDir, 'plan-link.json');
    const symlinkDir = path.join(tmpDir, 'dir-link');
    fs.symlinkSync(boardFile, symlinkBoard);
    fs.symlinkSync(planFile, symlinkPlan);
    fs.symlinkSync(realDir, symlinkDir);

    assert.throws(
      () => runCli(['board', 'audit', '--file', symlinkBoard, '--plan', planFile, '--json']),
      /symlink/i
    );
    assert.throws(
      () => runCli(['board', 'audit', '--file', boardFile, '--plan', symlinkPlan, '--json']),
      /symlink/i
    );
    assert.throws(
      () => runCli(['board', 'audit', '--file', path.join(symlinkDir, 'board.md'), '--json']),
      /symlink/i
    );
    assert.throws(
      () => runCli(['board', 'audit', '--file', boardFile, '--plan', path.join(symlinkDir, 'plan.json'), '--json']),
      /symlink/i
    );
    assert.throws(
      () => runCli(['board', 'audit', '--file', `${symlinkDir}${path.sep}..${path.sep}real${path.sep}board.md`, '--json']),
      /symlink/i
    );
    assert.throws(
      () => runCli(['board', 'audit', '--cwd', symlinkDir, '--file', 'board.md', '--json']),
      /symlink/i
    );

    // 3b. Oversized audit diagnostics remain strictly <= 8192 UTF-8 bytes (API + capBoardAuditReport + CLI)
    let bloatedBoard = plan.board;
    const baseCount = parseBoard(bloatedBoard).posts.length;
    const spoofCount = 190 - baseCount;
    for (let i = 0; i < spoofCount; i += 1) {
      const handle = `spoof-unlisted-actor-handle-long-${String(i + 1).padStart(3, '0')}`;
      bloatedBoard = appendNext(bloatedBoard, plan.name, handle, 'coordinator', `spoof post ${i + 1}`);
    }

    const bloatedReport = auditBoard({ boardText: bloatedBoard, plan });
    const bloatedBytes = Buffer.byteLength(JSON.stringify(bloatedReport), 'utf8');
    assert.ok(
      bloatedBytes <= MAX_BOARD_AUDIT_OUTPUT_BYTES,
      `auditBoard exceeded 8 KiB cap: ${bloatedBytes} bytes`
    );
    assert.equal(bloatedReport.readyToLand, false);
    assert.equal(bloatedReport.gates.idempotentBoard, false);
    assert.equal(bloatedReport.truncated, true);
    assert.ok(bloatedReport.omittedCount > 0);
    assert.ok(bloatedReport.unknownSenders.length > 0);
    assert.ok(bloatedReport.unknownSenders.length < spoofCount);

    const bloatedFile = path.join(realDir, 'bloated-board.md');
    fs.writeFileSync(bloatedFile, bloatedBoard, 'utf8');
    const cliBloated = runCli(['board', 'audit', '--file', bloatedFile, '--plan', planFile, '--json']);
    assert.equal(cliBloated.ok, false);
    assert.equal(cliBloated.exitCode, 1);
    assert.ok(
      Buffer.byteLength(cliBloated.stdout, 'utf8') <= MAX_BOARD_AUDIT_OUTPUT_BYTES,
      `CLI board audit stdout exceeded 8 KiB: ${Buffer.byteLength(cliBloated.stdout, 'utf8')} bytes`
    );
    const parsedCliBloated = JSON.parse(cliBloated.stdout);
    assert.equal(parsedCliBloated.truncated, true);
    assert.ok(parsedCliBloated.omittedCount > 0);

    // Direct capBoardAuditReport checks: deterministic sort, pruning, and fail-closed tiny maxBytes
    const syntheticCapped = capBoardAuditReport(
      {
        schemaVersion: SCHEMA_VERSION,
        flashmob: 'huge-audit',
        postCount: 200,
        readyToLand: false,
        gates: { disjointOwnership: false, verified1to4: false, idempotentBoard: false },
        missingWorkers: ['worker-z', 'worker-a'],
        missingVerifiers: ['verifier-b', 'verifier-a'],
        unverifiedSlices: ['slice-b', 'slice-a'],
        reviewRoundsExceeded: [],
        unknownSenders: Array.from({ length: 220 }, (_, i) => ({
          postNumber: 220 - i,
          from: `unlisted-sender-${String(i + 1).padStart(3, '0')}`,
          to: 'coordinator',
        })),
        recommendedGitTrailer: plan.gitTrailer,
        truncated: false,
        omittedCount: 0,
      },
      MAX_BOARD_AUDIT_OUTPUT_BYTES
    );
    assert.ok(Buffer.byteLength(JSON.stringify(syntheticCapped), 'utf8') <= MAX_BOARD_AUDIT_OUTPUT_BYTES);
    assert.deepEqual(syntheticCapped.missingWorkers, ['worker-a', 'worker-z']);
    assert.deepEqual(syntheticCapped.missingVerifiers, ['verifier-a', 'verifier-b']);
    assert.equal(syntheticCapped.unknownSenders[0].postNumber, 1);
    assert.equal(syntheticCapped.truncated, true);
    assert.ok(syntheticCapped.omittedCount > 0);
    assert.throws(() => capBoardAuditReport(syntheticCapped, 256), /too small/);

    // 3c. CLI round-trip (runCli + real subprocess) for passing (exit 0) and failing (exit 1) boards
    const cliPass = runCli(['board', 'audit', '--file', boardFile, '--plan', planFile, '--json']);
    assert.equal(cliPass.ok, true);
    assert.equal(cliPass.exitCode, 0);
    const passJson = JSON.parse(cliPass.stdout);
    assert.equal(passJson.readyToLand, true);
    assert.equal(passJson.recommendedGitTrailer, plan.gitTrailer);

    const cliPassHuman = runCli(['board', 'audit', '--file', boardFile, '--plan', planFile]);
    assert.equal(cliPassHuman.ok, true);
    assert.match(cliPassHuman.stdout, /Board Audit READY TO LAND/);
    assert.match(cliPassHuman.stdout, /Git Trailer:/);

    const procPass = spawnSync(
      process.execPath,
      [CLI_BIN, 'board', 'audit', '--file', boardFile, '--plan', planFile, '--json'],
      { encoding: 'utf8', shell: false }
    );
    assert.equal(procPass.status, 0, procPass.stderr);
    assert.equal(JSON.parse(procPass.stdout).readyToLand, true);

    const procFail = spawnSync(
      process.execPath,
      [CLI_BIN, 'board', 'audit', '--file', bloatedFile, '--plan', planFile, '--json'],
      { encoding: 'utf8', shell: false }
    );
    assert.equal(procFail.status, 1, procFail.stderr);
    assert.equal(JSON.parse(procFail.stdout).readyToLand, false);

    // Invalid CLI flags fail closed
    assert.throws(() => runCli(['board', 'audit']), /Missing required --file/);
    assert.throws(
      () => runCli(['board', 'audit', '--file', boardFile, '--max-rounds', '-1']),
      /Invalid --max-rounds/
    );
    assert.throws(
      () => runCli(['board', 'audit', '--file', boardFile, '--max-rounds', 'abc']),
      /Invalid --max-rounds/
    );
  });
});

test('4. checker-review regressions: 1:4 early-verifier round count, Gate 1 empty/invalid owns & read-only subpath worker, rejection verdict gating, DoS bounds, and io.cwd', () => {
  // 4a. 1:4 multi-worker verifier approving slice-a BEFORE slice-b posts must NOT charge a phantom review round to slice-b
  const simple = makeSimpleTwoSlicePlan();
  let staggeredBoard = simple.board;
  staggeredBoard = appendNext(staggeredBoard, simple.name, 'slice-a', 'coordinator', 'DONE slice-a');
  staggeredBoard = appendNext(staggeredBoard, simple.name, 'neckbeard-reviewer', 'coordinator', 'PASS slice-a');
  staggeredBoard = appendNext(staggeredBoard, simple.name, 'slice-b', 'coordinator', 'DONE slice-b');
  staggeredBoard = appendNext(staggeredBoard, simple.name, 'metrics-a', 'coordinator', 'DONE metrics-a');
  staggeredBoard = appendNext(staggeredBoard, simple.name, 'neckbeard-reviewer', 'coordinator', 'PASS slice-b');
  staggeredBoard = appendNext(staggeredBoard, simple.name, 'measureup-auditor', 'coordinator', 'PASS metrics-a');

  assert.equal(
    countReviewRoundsForSlice(parseBoard(staggeredBoard).posts, 'slice-b', 'neckbeard-reviewer'),
    0,
    'early sibling verifier post must not charge a phantom review round to unposted slice-b'
  );
  const zeroMaxRounds = auditBoard({ boardText: staggeredBoard, plan: simple, maxReviewRounds: 0 });
  assert.equal(zeroMaxRounds.readyToLand, true);
  assert.deepEqual(zeroMaxRounds.reviewRoundsExceeded, []);

  // 4b. Gate 1 fails closed on write-enabled worker with empty owns: [] and on invalid board-only You own paths
  const emptyOwnsPlan = {
    name: simple.name,
    members: [
      { handle: 'slice-a', kind: 'worker', role: 'implement', writes: true, owns: [], checks: [] },
      { handle: 'neckbeard-reviewer', kind: 'verifier', role: 'review', writes: false, owns: [], checks: ['slice-a'] },
    ],
  };
  let minimalBoard = appendBoardPost('', simple.name, 1, 'coordinator', 'all', 'Roster: @slice-a implement @neckbeard-reviewer review');
  minimalBoard = appendNext(minimalBoard, simple.name, 'slice-a', 'coordinator', 'DONE');
  minimalBoard = appendNext(minimalBoard, simple.name, 'neckbeard-reviewer', 'coordinator', 'PASS');
  assert.equal(auditBoard({ boardText: minimalBoard, plan: emptyOwnsPlan }).gates.disjointOwnership, false);
  assert.equal(auditBoard({ boardText: minimalBoard }).gates.disjointOwnership, false);

  let traversalBoard = appendBoardPost('', simple.name, 1, 'coordinator', 'all', 'Roster: @slice-a implement @neckbeard-reviewer review');
  traversalBoard = appendNext(traversalBoard, simple.name, 'coordinator', 'slice-a', 'You are NeckBeard (implement).\nYou own: ../outside/evil.js\n');
  traversalBoard = appendNext(traversalBoard, simple.name, 'coordinator', 'neckbeard-reviewer', 'You are NeckBeard (review).\nYou check: lib/a.js\nCheck these workers: slice-a\n');
  traversalBoard = appendNext(traversalBoard, simple.name, 'slice-a', 'coordinator', 'DONE');
  traversalBoard = appendNext(traversalBoard, simple.name, 'neckbeard-reviewer', 'coordinator', 'PASS');
  assert.equal(auditBoard({ boardText: traversalBoard }).gates.disjointOwnership, false);

  // 4c. Board-only mode accurately classifies read-only subpath worker on writable lane (`writes: false` inside writer's parent dir)
  const subpathPlan = planFlashmob({
    name: 'subpath-ro-wave',
    host: 'antigravity',
    slices: [
      makeSlice('writer-a', 'implement', ['lib/a'], true),
      makeSlice('reader-sub', 'implement', ['lib/a/sub.js'], false),
    ],
  });
  let subpathBoard = subpathPlan.board;
  subpathBoard = appendNext(subpathBoard, subpathPlan.name, 'writer-a', 'coordinator', 'DONE writer-a');
  subpathBoard = appendNext(subpathBoard, subpathPlan.name, 'reader-sub', 'coordinator', 'DONE reader-sub');
  subpathBoard = appendNext(subpathBoard, subpathPlan.name, 'neckbeard-reviewer', 'coordinator', 'PASS writer-a');
  const subpathBoardOnly = auditBoard({ boardText: subpathBoard });
  assert.equal(subpathBoardOnly.gates.disjointOwnership, true);
  assert.equal(subpathBoardOnly.readyToLand, true);

  // 4d. Gate 2 rejects final verifier REJECT/FAIL post with no subsequent approval, while accepting PASS prose mentioning "0 failed" / "rejected"
  let rejectedBoard = simple.board;
  rejectedBoard = appendNext(rejectedBoard, simple.name, 'slice-a', 'coordinator', 'DONE a');
  rejectedBoard = appendNext(rejectedBoard, simple.name, 'slice-b', 'coordinator', 'DONE b');
  rejectedBoard = appendNext(rejectedBoard, simple.name, 'metrics-a', 'coordinator', 'DONE m');
  rejectedBoard = appendNext(rejectedBoard, simple.name, 'neckbeard-reviewer', 'slice-a', 'REJECT: critical SQL bug, do not land');
  rejectedBoard = appendNext(rejectedBoard, simple.name, 'neckbeard-reviewer', 'slice-b', 'PASS: verified 0 failed, rejected SQLi payloads');
  rejectedBoard = appendNext(rejectedBoard, simple.name, 'measureup-auditor', 'coordinator', 'PASS: metrics-a verified');

  const rejectedReport = auditBoard({ boardText: rejectedBoard, plan: simple });
  assert.equal(rejectedReport.readyToLand, false);
  assert.equal(rejectedReport.gates.verified1to4, false);
  assert.deepEqual(rejectedReport.unverifiedSlices, ['slice-a']);

  // 4e. Unbounded plan.members (> 64) fails closed against quadratic CPU DoS
  const hugeMembers = [];
  for (let i = 0; i < 65; i += 1) {
    hugeMembers.push({
      handle: `worker-${i}`,
      kind: 'worker',
      role: 'implement',
      writes: true,
      owns: [`lib/file-${i}.js`],
      checks: [],
    });
  }
  assert.throws(
    () => auditBoard({ boardText: staggeredBoard, plan: { name: simple.name, members: hugeMembers } }),
    /exceeds maximum/i
  );

  // 4f. Programmatic io.cwd without --cwd resolves relative --file/--plan and rejects symlinked io.cwd
  withTempDir((tmpDir) => {
    const workDir = path.join(tmpDir, 'work');
    const symWorkDir = path.join(tmpDir, 'work-link');
    fs.mkdirSync(workDir, { recursive: true });
    fs.symlinkSync(workDir, symWorkDir);
    fs.writeFileSync(path.join(workDir, 'board.md'), staggeredBoard, 'utf8');
    fs.writeFileSync(path.join(workDir, 'plan.json'), JSON.stringify(simple), 'utf8');

    const relRes = runCli(['board', 'audit', '--file', 'board.md', '--plan', 'plan.json', '--json'], { cwd: workDir });
    assert.equal(relRes.ok, true);
    assert.equal(relRes.exitCode, 0);
    assert.equal(JSON.parse(relRes.stdout).readyToLand, true);

    assert.throws(
      () => runCli(['board', 'audit', '--file', 'board.md', '--json'], { cwd: symWorkDir }),
      /symlink/i
    );
  });
});
