'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const test = require('node:test');

const {
  REDACTION_TOKENS,
  isValidLuhnPan,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
} = require('../lib/board-redaction');
const {
  buildAgentFeed,
  buildPersonalizedStage2DossierDigest,
  redactGovernanceText: feedRedactText,
  redactGovernancePlanPaths: feedRedactPlan,
} = require('../lib/board-feed');
const { auditBoard } = require('../lib/board-audit');
const { ingestWorkerOutput, computeWaveNextAction } = require('../lib/wave-driver');
const { listLessons } = require('../lib/lessons-store');
const { listModelRuns } = require('../lib/model-profiles');
const { runCli } = require('../bin/crew-flashmob');

function withTempWorkspace(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-board-redaction-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Synthetic test literals assembled dynamically so repository scanners never trip on test source
const TEST_VISA_16 = ['4532', '0151', '1283', '0366'].join('');
const TEST_VISA_DASHED = ['4532', '0151', '1283', '0366'].join('-');
const TEST_VISA_SPACED = ['4532', '0151', '1283', '0366'].join(' ');
const TEST_AMEX_15 = ['3782', '822463', '10005'].join('-');
const TEST_MC_16 = ['5555', '5555', '5555', '4444'].join('');
const TEST_INVALID_LUHN = ['4532', '0151', '1283', '0367'].join('');
const TEST_SSN = ['123', '45', '6789'].join('-');
const TEST_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.');
const TEST_SECRET_VAL = ['fixture', 'secret', '9876543210abcdef'].join('_');
const TEST_UNIX_USER_PATH = '/' + ['Users', 'benchrunner', '.claude', 'plugins', 'neckbeard', 'SKILL.md'].join('/');
const TEST_LINUX_HOME_PATH = '/' + ['home', 'ciworker', '.config', 'crew', 'settings.json'].join('/');
const TEST_DARWIN_VAR_PATH =
  '/' + ['var', 'folders', 'k9', 'ab1234567890xyz', 'T', 'crew-sandbox-7', 'fixture.db'].join('/');
const TEST_DARWIN_PRIV_VAR_PATH = '/private' + TEST_DARWIN_VAR_PATH;
const TEST_WIN_USER_PATH = ['C:', 'Users', 'alice', 'AppData', 'Local', 'Temp', 'dump.json'].join('\\');

function assertZeroSensitiveLeaks(content, label) {
  assert.equal(content.includes(TEST_VISA_16), false, `${label}: leaked Visa 16 PAN`);
  assert.equal(content.includes(TEST_VISA_DASHED), false, `${label}: leaked dashed Visa PAN`);
  assert.equal(content.includes(TEST_VISA_SPACED), false, `${label}: leaked spaced Visa PAN`);
  assert.equal(content.includes(TEST_AMEX_15), false, `${label}: leaked Amex 15 PAN`);
  assert.equal(content.includes(TEST_MC_16), false, `${label}: leaked Mastercard PAN`);
  assert.equal(content.includes(TEST_SSN), false, `${label}: leaked US SSN`);
  assert.equal(content.includes('eyJhbGciOi'), false, `${label}: leaked JWT header`);
  assert.equal(content.includes(TEST_SECRET_VAL), false, `${label}: leaked secret value`);
  assert.equal(content.includes('/' + 'Users/'), false, `${label}: leaked /Users/ path`);
  assert.equal(content.includes('/' + 'home/'), false, `${label}: leaked /home/ path`);
  assert.equal(content.includes('/var/folders/'), false, `${label}: leaked /var/folders/ path`);
  assert.equal(content.includes('C:\\Users\\'), false, `${label}: leaked C:\\Users\\ path`);
}

test('1. redactGovernanceText scrubs Luhn PANs, SSNs, JWTs, >=16-char secrets, and local paths without false positives', () => {
  assert.equal(feedRedactText, redactGovernanceText);
  assert.equal(feedRedactPlan, redactGovernancePlanPaths);

  assert.equal(isValidLuhnPan(TEST_VISA_16), true);
  assert.equal(isValidLuhnPan(TEST_MC_16), true);
  assert.equal(isValidLuhnPan('0000000000000000'), false);
  assert.equal(isValidLuhnPan(TEST_INVALID_LUHN), false);

  // PAN variants (contiguous, dashed, spaced, preceded by order number)
  const panOut = redactGovernanceText(
    `Cards: ${TEST_VISA_16}, ${TEST_VISA_DASHED}, Order 1234 ${TEST_VISA_SPACED}, Amex ${TEST_AMEX_15}, MC (${TEST_MC_16}).`
  );
  assertZeroSensitiveLeaks(panOut, 'PAN redaction');
  assert.equal(
    panOut,
    `Cards: ${REDACTION_TOKENS.PCI_PAN}, ${REDACTION_TOKENS.PCI_PAN}, Order 1234 ${REDACTION_TOKENS.PCI_PAN}, Amex ${REDACTION_TOKENS.PCI_PAN}, MC (${REDACTION_TOKENS.PCI_PAN}).`
  );

  // False-positive immunity: git SHAs, non-Luhn numbers, epoch/ISO timestamps, UUIDs, floats, file:line:col
  const gitSha = '4532015112830366abcdef0123456789deadbeef';
  const epochMsLuhn = '1700000000009'; // 13 digits starting with 17 that passes Luhn (1+5+0..+9 = 15? check 1700000000004: 1+5=6+4=10)
  const epochMsLuhnValid = '1700000000004';
  assert.equal(isValidLuhnPan(epochMsLuhnValid), true);
  const isoCompactTimestamp = '20261215181853'; // 14-digit YYYYMMDDHHmmss
  const uuid = '45320151-1283-0366-9123-456789012345';
  const lineRefs = 'src/billing/card.js:142:18 and test/card.test.js:15-48 and pi=3.4532015112830366';
  const benignText = `commit=${gitSha} nonLuhn=${TEST_INVALID_LUHN} ts=${epochMsLuhnValid} iso=${isoCompactTimestamp} id=${uuid} date=2026-12-15 ${lineRefs}`;
  assert.equal(redactGovernanceText(benignText), benignText);

  // SSN, JWT, Secret/Token assignments, and Bearer headers
  const tokAssign = `token=${TEST_SECRET_VAL}`;
  const secJson = `{"api_key": "${TEST_SECRET_VAL}", "password": "${TEST_SECRET_VAL}!$"}`;
  const bearerHdr = `Authorization: Bearer ${TEST_SECRET_VAL}`;
  const jwtHdr = `Authorization: Bearer ${TEST_JWT}`;
  const shortTok = 'token=short_ok_123'; // < 16 chars preserved
  const counterTok = 'totalTokens=1234567890123456'; // counter preserved
  const repoPathVal = 'token_validator=src/auth/session-token-validator.js'; // repo path preserved

  const mixedOut = redactGovernanceText(
    [
      `SSN=${TEST_SSN}`,
      `JWT=${TEST_JWT}`,
      tokAssign,
      secJson,
      bearerHdr,
      jwtHdr,
      shortTok,
      counterTok,
      repoPathVal,
    ].join(' | ')
  );
  assertZeroSensitiveLeaks(mixedOut, 'SSN/JWT/secret redaction');
  assert.ok(mixedOut.includes(`SSN=${REDACTION_TOKENS.PHI_SSN}`));
  assert.ok(mixedOut.includes(`JWT=${REDACTION_TOKENS.JWT}`));
  assert.ok(mixedOut.includes(`token=${REDACTION_TOKENS.SECRET}`));
  assert.ok(mixedOut.includes(`"api_key": "${REDACTION_TOKENS.SECRET}"`));
  assert.ok(mixedOut.includes(`"password": "${REDACTION_TOKENS.SECRET}"`));
  assert.ok(mixedOut.includes(`Authorization: Bearer ${REDACTION_TOKENS.SECRET}`));
  assert.ok(mixedOut.includes(`Authorization: Bearer ${REDACTION_TOKENS.JWT}`));
  assert.ok(mixedOut.includes(shortTok));
  assert.ok(mixedOut.includes(counterTok));
  assert.ok(mixedOut.includes(repoPathVal));

  // Host-specific paths vs repo-relative paths inside cwd
  const fakeCwd = '/' + ['Users', 'benchrunner', 'workspace', 'my-app'].join('/');
  const pathText = [
    `${fakeCwd}/src/pay/checkout.js:44`,
    TEST_UNIX_USER_PATH,
    TEST_LINUX_HOME_PATH,
    TEST_DARWIN_VAR_PATH,
    TEST_DARWIN_PRIV_VAR_PATH,
    TEST_WIN_USER_PATH,
  ].join(' ');
  const pathOut = redactGovernanceText(pathText, {
    cwd: fakeCwd,
    env: { HOME: '/' + ['Users', 'benchrunner'].join('/') },
  });
  assertZeroSensitiveLeaks(pathOut, 'path redaction');
  assert.ok(pathOut.includes('./src/pay/checkout.js:44'));
  assert.ok(pathOut.includes(`${REDACTION_TOKENS.LOCAL_PATH}/.claude/plugins/neckbeard/SKILL.md`));
  assert.ok(pathOut.includes(`${REDACTION_TOKENS.LOCAL_PATH}/.config/crew/settings.json`));
  assert.ok(pathOut.includes(`${REDACTION_TOKENS.LOCAL_PATH}/crew-sandbox-7/fixture.db`));
  assert.ok(pathOut.includes(`${REDACTION_TOKENS.LOCAL_PATH}\\AppData\\Local\\Temp\\dump.json`));
});

test('2. End-to-end redaction across plan --write-artifacts, wave init, wave ingest-output, board post, board feed, board audit, and learning-loop', () => {
  withTempWorkspace((root) => {
    const repo = path.join(root, 'repo');
    const fakeHome = path.join(root, 'fake-home');
    const cfgDir = path.join(root, 'crew-cfg');
    const pluginSkillDir = path.join(fakeHome, '.claude', 'plugins', 'neckbeard', 'skills', 'neckbeard');
    const reviewSkillDir = path.join(fakeHome, '.claude', 'plugins', 'neckbeard', 'skills', 'neckbeard-review');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(pluginSkillDir, { recursive: true });
    fs.mkdirSync(reviewSkillDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(pluginSkillDir, 'SKILL.md'), '# NeckBeard\n', 'utf8');
    fs.writeFileSync(path.join(reviewSkillDir, 'SKILL.md'), '# NeckBeard Review\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'vault.js'), 'module.exports = {};\n', 'utf8');

    const env = {
      ...process.env,
      HOME: fakeHome,
      CREW_CONFIG_DIR: cfgDir,
      CREW_HARNESS: 'claude',
      CREW_MODEL: 'claude-sonnet-4-6',
    };

    const req = {
      name: 'redact-e2e-wave',
      host: 'claude',
      slices: [
        {
          id: 'vault-builder',
          lane: 'implement',
          summary: `Harden vault token=${TEST_SECRET_VAL} against fixture ${TEST_VISA_16}`,
          owns: ['src/vault.js'],
          writes: true,
          doneWhen: 'Vault unit tests pass with masked PANs and SSNs',
        },
      ],
    };

    // 2a. `plan --write-artifacts` scrubs persisted plan.json and board.md on disk
    const planRes = runCli(['plan', '--write-artifacts', '--cwd', repo, '--json'], {
      cwd: repo,
      env,
      readStdin: () => JSON.stringify(req),
    });
    assert.equal(planRes.ok, true);

    const planAbs = path.join(repo, '.crew', 'flashmob', 'redact-e2e-wave', 'plan.json');
    const boardAbs = path.join(repo, '.crew', 'flashmob', 'redact-e2e-wave', 'board.md');
    const onDiskPlanRaw = fs.readFileSync(planAbs, 'utf8');
    const onDiskSeededBoard = fs.readFileSync(boardAbs, 'utf8');

    assertZeroSensitiveLeaks(onDiskPlanRaw, 'on-disk plan.json');
    assertZeroSensitiveLeaks(onDiskSeededBoard, 'on-disk seeded board.md');
    assert.equal(onDiskPlanRaw.includes(fakeHome), false, 'fakeHome scrubbed from plan.json');
    assert.equal(onDiskSeededBoard.includes(fakeHome), false, 'fakeHome scrubbed from seeded board.md');
    assert.ok(onDiskPlanRaw.includes(REDACTION_TOKENS.SECRET));
    assert.ok(onDiskPlanRaw.includes(REDACTION_TOKENS.PCI_PAN));
    assert.ok(onDiskPlanRaw.includes(`${REDACTION_TOKENS.LOCAL_PATH}/.claude/plugins/neckbeard/skills/neckbeard/SKILL.md`));

    // 2b. `wave init` into a fresh board path from plan.json also scrubs & validates cleanly
    const altBoardRel = '.crew/flashmob/redact-e2e-wave/alt-board.md';
    const waveInitRes = runCli(
      ['wave', 'init', '--file', altBoardRel, '--plan', '.crew/flashmob/redact-e2e-wave/plan.json', '--cwd', repo, '--json'],
      { cwd: repo, env }
    );
    assert.equal(waveInitRes.ok, true);
    assertZeroSensitiveLeaks(fs.readFileSync(path.join(repo, altBoardRel), 'utf8'), 'wave init board');
    fs.unlinkSync(path.join(repo, altBoardRel));

    const boardRel = '.crew/flashmob/redact-e2e-wave/board.md';
    const planRel = '.crew/flashmob/redact-e2e-wave/plan.json';

    // 2c. Writable builder post via `wave ingest-output` echoing fixture PAN, SSN, JWT, secret, and host path
    const w1 = runCli(
      [
        'wave',
        'ingest-output',
        '--file',
        boardRel,
        '--plan',
        planRel,
        '--from',
        'vault-builder',
        '--body',
        `Implemented vault in ${path.join(repo, 'src/vault.js')}. Fixture inputs: card=${TEST_VISA_DASHED}, ssn=${TEST_SSN}, jwt=${TEST_JWT}, apiKey="${TEST_SECRET_VAL}", tmp=${TEST_DARWIN_VAR_PATH}`,
        '--cwd',
        repo,
        '--json',
      ],
      { cwd: repo, env }
    );
    assert.equal(w1.ok, true);

    // 2d. Verifier `[PUSHBACK]` verdict via `wave ingest-output` preserves rejection state + extracts redacted lesson
    const vRejectBody =
      `[PUSHBACK] Found unmasked test secret='${TEST_SECRET_VAL}' and SSN ${TEST_SSN} in ${TEST_UNIX_USER_PATH}\n` +
      `FINDING | severity=high | bucket=security | location=src/vault.js:12 | title=Mask PAN ${TEST_MC_16} and token=${TEST_SECRET_VAL} before logging`;
    const v1 = runCli(
      [
        'wave',
        'ingest-output',
        '--file',
        boardRel,
        '--plan',
        planRel,
        '--from',
        'neckbeard-reviewer',
        '--to',
        'vault-builder',
        '--body',
        vRejectBody,
        '--cwd',
        repo,
        '--json',
      ],
      { cwd: repo, env }
    );
    assert.equal(v1.ok, true);

    // Verify `wave next` sees `resolve_pushbacks` cleanly!
    const parsedOnDiskPlan = JSON.parse(onDiskPlanRaw);
    const nextAfterPushback = computeWaveNextAction({
      boardPath: boardRel,
      plan: parsedOnDiskPlan,
      cwd: repo,
    });
    assert.equal(nextAfterPushback.state, 'resolve_pushbacks');
    assert.equal(nextAfterPushback.openPushbacks.length, 1);

    // 2e. Worker `[FIXED]` follow-up via `board post` (testing standalone `board post` redaction!)
    const postAfterPushbackNum = nextAfterPushback.postCount + 1;
    const bpWorker = runCli(
      [
        'board',
        'post',
        '--file',
        boardAbs,
        '--flashmob',
        'redact-e2e-wave',
        '--number',
        String(postAfterPushbackNum),
        '--from',
        'vault-builder',
        '--to',
        'neckbeard-reviewer',
        '--body',
        `[FIXED] Replaced raw ${TEST_AMEX_15}, ${TEST_JWT}, and ${TEST_WIN_USER_PATH} in src/vault.js; LESSON | category=security | title=Never log fixture PAN ${TEST_VISA_16} | lesson=Always scrub secret=${TEST_SECRET_VAL} before writing logs`,
        '--json',
      ],
      { cwd: repo, env }
    );
    assert.equal(bpWorker.ok, true);

    // 2f. Verifier `[APPROVED]` verdict via `wave ingest-output --record-live`
    const vApprove = runCli(
      [
        'wave',
        'ingest-output',
        '--file',
        boardRel,
        '--plan',
        planRel,
        '--from',
        'neckbeard-reviewer',
        '--to',
        'vault-builder',
        '--body',
        `[APPROVED] Verified src/vault.js masks card ${TEST_VISA_SPACED} and Bearer ${TEST_SECRET_VAL}; 14/14 tests pass.`,
        '--record-live',
        '--cwd',
        repo,
        '--json',
      ],
      { cwd: repo, env }
    );
    assert.equal(vApprove.ok, true);

    // Verify final board.md on disk has ZERO leaks while preserving [PUSHBACK], [FIXED], [APPROVED]
    const finalBoardText = fs.readFileSync(boardAbs, 'utf8');
    assertZeroSensitiveLeaks(finalBoardText, 'final board.md');
    assert.ok(finalBoardText.includes('[PUSHBACK]'));
    assert.ok(finalBoardText.includes('[FIXED]'));
    assert.ok(finalBoardText.includes('[APPROVED]'));
    assert.ok(finalBoardText.includes('./src/vault.js'));

    // 2g. Verify `board audit` (both with plan AND board-only reconstruction!) passes all 3 gates
    const auditWithPlan = auditBoard({ boardText: finalBoardText, plan: parsedOnDiskPlan });
    assert.equal(auditWithPlan.readyToLand, true);
    assert.deepEqual(auditWithPlan.gates, {
      disjointOwnership: true,
      verified1to4: true,
      idempotentBoard: true,
    });

    const auditBoardOnly = auditBoard({ boardText: finalBoardText });
    assert.equal(auditBoardOnly.readyToLand, true);
    assert.ok(auditBoardOnly.recommendedGitTrailer.includes('NeckBeard (review)'));

    // 2h. Verify learning-loop (`model_runs`, `wins.jsonl`, `.crew/lessons.jsonl`) recorded & remained leak-free
    const modelRuns = listModelRuns({ env }).runs;
    assert.ok(modelRuns.length >= 1, 'learning-loop model_runs populated');
    const winsRaw = fs.readFileSync(path.join(cfgDir, 'telemetry', 'wins.jsonl'), 'utf8');
    assert.ok(winsRaw.trim().length > 0, 'verified wins.jsonl populated');
    assertZeroSensitiveLeaks(winsRaw, 'wins.jsonl');

    const repoLessons = listLessons({ cwd: repo, env, scope: 'repo' });
    assert.ok(repoLessons.lessons.length >= 1, 'repo .crew/lessons.jsonl populated');
    const lessonsDiskRaw = fs.readFileSync(path.join(repo, '.crew', 'lessons.jsonl'), 'utf8');
    assertZeroSensitiveLeaks(lessonsDiskRaw, '.crew/lessons.jsonl');

    // 2i. Verify `board-feed` digest generation scrubs inline unredacted legacy board text too
    const legacyInlineBoard = [
      '<!-- crew-board:v1 flashmob=legacy-feed -->',
      '<!-- post 1 from=coordinator to=all -->',
      'Roster: @vault-builder implement @neckbeard-reviewer review',
      '<!-- /post -->',
      '<!-- post 2 from=neckbeard-reviewer to=vault-builder -->',
      `[PUSHBACK] Legacy leak in src/vault.js: pan=${TEST_VISA_16} ssn=${TEST_SSN} jwt=${TEST_JWT} secret=${TEST_SECRET_VAL} path=${TEST_UNIX_USER_PATH}`,
      '<!-- /post -->',
      '<!-- /crew-board -->',
      '',
    ].join('\n');
    const feed = buildAgentFeed({
      boardText: legacyInlineBoard,
      handle: 'vault-builder',
      cwd: repo,
    });
    assert.equal(feed.urgent.length, 1);
    assertZeroSensitiveLeaks(JSON.stringify(feed), 'board-feed JSON');

    const stage2Digest = buildPersonalizedStage2DossierDigest({
      personaId: 'tinfoil',
      stage0: {
        graphSource: 'fallback',
        subsystems: [
          {
            id: 'auth',
            label: 'Auth',
            fileCount: 1,
            totalBytes: 512,
            riskScore: 40,
            domains: ['security'],
            files: [{ relPath: 'src/vault.js' }],
          },
        ],
      },
      dossiersMap: {
        auth: {
          summary: `Inspect token=${TEST_SECRET_VAL} and ${TEST_UNIX_USER_PATH}`,
          contracts: `jwt=${TEST_JWT}`,
          invariants: `pan=${TEST_VISA_16} ssn=${TEST_SSN}`,
          anomalies: [],
          assumptions: [],
        },
      },
    });
    assertZeroSensitiveLeaks(stage2Digest.text, 'Stage 2 dossier digest');

    // Also verify redactBoardText preserves valid markers on legacy boards
    const scrubbedLegacyBoard = redactBoardText(legacyInlineBoard, { cwd: repo, env });
    assertZeroSensitiveLeaks(scrubbedLegacyBoard, 'redactBoardText');
    assert.equal(auditBoard({ boardText: scrubbedLegacyBoard }).gates.idempotentBoard, true);

    // Also verify ingestWorkerOutput direct API works cleanly
    const directIngest = ingestWorkerOutput({
      boardPath: boardRel,
      plan: parsedOnDiskPlan,
      from: 'coordinator',
      to: 'all',
      body: `[CONTRACT] Landed slice cleanly; scrubbed fixture ${TEST_MC_16}`,
      cwd: repo,
      env,
    });
    assert.equal(directIngest.appended, true);
    assertZeroSensitiveLeaks(fs.readFileSync(boardAbs, 'utf8'), 'post-contract board.md');
  });
});

test('3. O(N) linear time guardrail on 64 KiB pathological inputs', () => {
  const inputs = [
    '4'.repeat(65536),
    '4532-'.repeat(13100),
    'token=' + 'a'.repeat(65500),
    '/' + 'Users/' + 'u'.repeat(65500) + '/file.js',
    'C:\\Users\\' + 'w'.repeat(65500) + '\\file.js',
    'eyJ' + 'a'.repeat(30000) + '.eyJ' + 'b'.repeat(30000) + '.c',
  ];
  const t0 = performance.now();
  for (const sample of inputs) {
    const res = redactGovernanceText(sample);
    assert.equal(typeof res, 'string');
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `Expected 6x 64 KiB pathological scans in < 250ms, took ${elapsedMs.toFixed(1)}ms`);
});
