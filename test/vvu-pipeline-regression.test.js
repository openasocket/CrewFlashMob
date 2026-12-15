'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { planFlashmob, appendBoardPost, parseBoard } = require('../lib/flashmob');
const {
  ingestHookEvent,
  extractVerifiedWinsFromBoard,
  readWinsFromFile,
  collectCrewHqSnapshot,
} = require('../lib/hq-telemetry');
const { registerProjectWorkspace } = require('../lib/hq-reports');
const { renderStatusBar } = require('../lib/status-bar');
const { runCli } = require('../bin/crew-flashmob');

const REPO_ROOT = path.resolve(__dirname, '..');
const BAND_ACTIONS_PATH = path.join(REPO_ROOT, 'hooks', 'band', 'actions.mjs');
const REGISTER_TSX_PATH = path.join(REPO_ROOT, 'hooks', 'band', 'register.tsx');
const STATUSLINE_HOOK_PATH = path.join(REPO_ROOT, 'hooks', 'crew-statusline.js');

let bandActionsPromise = null;
function loadBandActions() {
  if (!bandActionsPromise) {
    bandActionsPromise = import(pathToFileURL(BAND_ACTIONS_PATH).href);
  }
  return bandActionsPromise;
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function appendNext(boardText, flashmob, from, to, body) {
  const parsed = parseBoard(boardText);
  return appendBoardPost(boardText, flashmob, parsed.posts.length + 1, from, to, body);
}

function writeClaudeTranscript(filePath, cwd) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      cwd,
      message: {
        model: 'claude-sonnet-4-6',
        content: 'Completed /tinfoil and /neckbeard verification pass',
        usage: {
          input_tokens: 4000,
          output_tokens: 1200,
          cache_read_input_tokens: 24000,
        },
      },
    })}\n`,
    'utf8'
  );
}

function createAuditBoardFile(repoDir, slug = 'sec-audit') {
  const boardDir = path.join(repoDir, '.crew', 'flashmob', slug);
  fs.mkdirSync(boardDir, { recursive: true });
  let board = '';
  board = appendBoardPost(
    board,
    slug,
    1,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Unauthenticated Admin Export Endpoint | location=src/api/export.js:42 | evidence=GET /api/admin/export streams all tenant records without checking session middleware | recommendation=Enforce requireAdmin middleware and add regression test'
  );
  board = appendBoardPost(
    board,
    slug,
    2,
    'neckbeard-audit',
    'coordinator',
    'FINDING | severity=high | bucket=scalability | likelihood=high | impact=high | risk=outage | title=Unbounded Heap Buffer on CSV Export | location=src/api/export.js:58 | evidence=Loads 500k rows into a single JS array before serializing causing OOM under load | recommendation=Stream rows using an async cursor with backpressure'
  );
  const boardPath = path.join(boardDir, 'board.md');
  fs.writeFileSync(boardPath, board, 'utf8');
  return { boardDir, boardPath, boardText: board };
}

test('1. Native Claude Stop/SessionEnd hook (no evt.win) auto-harvests verified FINDING wins into wins.jsonl and status-cache.json without double-counting', (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-hook-audit-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const tmpHome = path.join(tmpRoot, 'home');
  const repoDir = path.join(tmpRoot, 'acme-api');
  const crewCfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

  createAuditBoardFile(repoDir, 'sec-audit');
  const txPath = path.join(tmpHome, '.claude', 'projects', 'acme-api', 'sess-audit.jsonl');
  writeClaudeTranscript(txPath, repoDir);

  // Native Claude Code Stop hook payload carries ONLY session_id, cwd, transcript_path (never evt.win)
  const res1 = ingestHookEvent(
    {
      hook_event_name: 'Stop',
      session_id: 'claude-sess-1',
      cwd: repoDir,
      transcript_path: txPath,
    },
    { env, harness: 'claude' }
  );

  assert.equal(res1.ok, true);
  assert.ok(res1.winsRecorded >= 2, `expected >= 2 auto-harvested wins, got ${res1.winsRecorded}`);
  assert.ok(res1.totalVerifiedVvu > 0, `expected totalVerifiedVvu > 0, got ${res1.totalVerifiedVvu}`);
  assert.ok(res1.verifiedWins >= 2, `expected verifiedWins >= 2, got ${res1.verifiedWins}`);

  const winsPath = path.join(crewCfg, 'telemetry', 'wins.jsonl');
  const cachePath = path.join(crewCfg, 'telemetry', 'status-cache.json');
  assert.equal(fs.existsSync(winsPath), true, 'wins.jsonl must be written automatically by hook');
  assert.equal(fs.existsSync(cachePath), true, 'status-cache.json must be written automatically by hook');

  const storedWins = readWinsFromFile(winsPath);
  assert.equal(storedWins.length, res1.verifiedWins);
  assert.ok(storedWins.every((w) => w.verified === true && w.vvu > 0));

  const cache1 = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cache1.totalVerifiedVvu, res1.totalVerifiedVvu);
  assert.equal(cache1.verifiedWins, res1.verifiedWins);
  assert.ok(cache1.topAgent && cache1.topAgent.vvu > 0, 'status-cache.json should record topAgent');

  // Re-firing Stop and SessionEnd hooks multiple times must NEVER double-count VVUs
  for (const eventName of ['Stop', 'Stop', 'SessionEnd']) {
    const again = ingestHookEvent(
      {
        hook_event_name: eventName,
        session_id: 'claude-sess-1',
        cwd: repoDir,
        transcript_path: txPath,
      },
      { env, harness: 'claude' }
    );
    assert.equal(again.winsRecorded, 0, `${eventName} re-run must add 0 duplicate wins`);
    assert.equal(again.totalVerifiedVvu, res1.totalVerifiedVvu, 'VVU total must stay invariant on repeated hooks');
    assert.equal(again.verifiedWins, res1.verifiedWins, 'verifiedWins count must stay invariant on repeated hooks');
  }
});

test('2. Native Stop hook and board audit auto-harvest verifier-APPROVED build/delivery slices without double-counting', (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-hook-build-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const tmpHome = path.join(tmpRoot, 'home');
  const repoDir = path.join(tmpRoot, 'checkout-web');
  const crewCfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

  const plan = planFlashmob({
    name: 'checkout-wave',
    host: 'claude',
    slices: [
      {
        id: 'checkout-slice',
        lane: 'implement',
        summary: 'Implement idempotency key and retry guard on checkout handler',
        owns: ['src/checkout.js'],
        writes: true,
        doneWhen: 'checkout idempotency unit tests green',
      },
    ],
  });

  const verifierMember = plan.members.find((m) => m.kind === 'verifier');
  assert.ok(verifierMember, 'planFlashmob must include a read-only verifier');

  let board = plan.board;
  board = appendNext(board, 'checkout-wave', 'checkout-slice', verifierMember.handle, 'Implemented idempotency lock in src/checkout.js and added 4 unit tests.');
  board = appendNext(board, 'checkout-wave', verifierMember.handle, 'checkout-slice', 'APPROVED: verified idempotency lock prevents duplicate charges under concurrent POST replay.');

  const boardDir = path.join(repoDir, '.crew', 'flashmob', 'checkout-wave');
  fs.mkdirSync(boardDir, { recursive: true });
  const boardPath = path.join(boardDir, 'board.md');
  const planPath = path.join(boardDir, 'plan.json');
  fs.writeFileSync(boardPath, board, 'utf8');
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

  const hookRes = ingestHookEvent(
    {
      hook_event_name: 'Stop',
      session_id: 'build-sess-1',
      cwd: repoDir,
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 3000, output_tokens: 900, cache_read_input_tokens: 12000 },
    },
    { env, harness: 'claude' }
  );

  assert.equal(hookRes.verifiedWins, 1);
  assert.equal(hookRes.totalVerifiedVvu, 2.5);

  const wins = readWinsFromFile(path.join(crewCfg, 'telemetry', 'wins.jsonl'));
  assert.equal(wins.length, 1);
  assert.equal(wins[0].personaId, 'neckbeard');
  assert.equal(wins[0].category, 'verified_delivery');
  assert.equal(wins[0].proof.proofType, 'board_verifier_approval');
  assert.deepEqual(wins[0].proof.verifiedBy, [verifierMember.handle]);

  // Running `crew-flashmob board audit` on the same board must NOT double-count
  const auditCli = runCli(
    ['board', 'audit', '--file', boardPath, '--plan', planPath, '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(auditCli.ok, true);
  const cacheAfterAudit = JSON.parse(fs.readFileSync(path.join(crewCfg, 'telemetry', 'status-cache.json'), 'utf8'));
  assert.equal(cacheAfterAudit.totalVerifiedVvu, 2.5);
  assert.equal(cacheAfterAudit.verifiedWins, 1);
});

test('3. Proof-first anti-inflation: unverified findings, self-approvals, rejected slices, and empty approvals score strictly 0.00 VV', (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-proof-guard-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const repoDir = path.join(tmpRoot, 'unverified-repo');
  const crewCfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: crewCfg };

  const plan = planFlashmob({
    name: 'unverified-wave',
    host: 'claude',
    slices: [
      {
        id: 'api-slice',
        lane: 'implement',
        summary: 'API slice for proof guard test',
        owns: ['src/a.js'],
        writes: true,
        doneWhen: 'api tests pass',
      },
      {
        id: 'ui-slice',
        lane: 'experience',
        summary: 'UI slice for proof guard test',
        owns: ['src/b.tsx'],
        writes: true,
        doneWhen: 'ui tests pass',
      },
    ],
  });

  const verifierMember = plan.members.find((m) => m.kind === 'verifier');
  assert.ok(verifierMember);

  let board = plan.board;
  // Worker self-approval attempt (must NEVER count)
  board = appendNext(board, 'unverified-wave', 'api-slice', 'coordinator', 'APPROVED: I checked my own code and it looks totally fine!');
  // Finding missing concrete evidence (< 8 chars)
  board = appendNext(
    board,
    'unverified-wave',
    'api-slice',
    'coordinator',
    'FINDING | severity=critical | bucket=security | title=Handwaved Bug | location=src/a.js:1 | evidence=bad'
  );
  // Worker slice with latest verdict REJECTED (must NEVER count)
  board = appendNext(board, 'unverified-wave', 'ui-slice', verifierMember.handle, 'Updated src/b.tsx form.');
  board = appendNext(board, 'unverified-wave', verifierMember.handle, 'ui-slice', 'REJECTED: keyboard focus trap breaks modal escape handling.');

  const extracted = extractVerifiedWinsFromBoard({
    boardText: board,
    plan,
    flashmobSlug: 'unverified-wave',
    cwd: repoDir,
    env,
  });
  const verifiedOnly = extracted.wins.filter((w) => w.verified);
  assert.equal(verifiedOnly.length, 0, 'unverified/self-approved/rejected work must yield 0 verified wins');
  assert.equal(
    extracted.wins.reduce((s, w) => s + w.vvu, 0),
    0,
    'total VVU for unverified/rejected work must be strictly 0.00'
  );

  const boardDir = path.join(repoDir, '.crew', 'flashmob', 'unverified-wave');
  fs.mkdirSync(boardDir, { recursive: true });
  fs.writeFileSync(path.join(boardDir, 'board.md'), board, 'utf8');
  fs.writeFileSync(path.join(boardDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

  const hookRes = ingestHookEvent(
    { hook_event_name: 'Stop', session_id: 'unv-1', cwd: repoDir, usage: { input_tokens: 100, output_tokens: 50 } },
    { env, harness: 'claude' }
  );
  assert.equal(hookRes.totalVerifiedVvu, 0);
  assert.equal(hookRes.verifiedWins, 0);
});

test('4. CLI report (without --wins-out), funnel report, and wins record all auto-sync global wins.jsonl and preserve status-cache.json metrics', (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-cli-sync-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const repoDir = path.join(tmpRoot, 'billing-svc');
  const cfgReport = path.join(tmpRoot, 'cfg-report');
  const cfgFunnel = path.join(tmpRoot, 'cfg-funnel');
  const cfgWins = path.join(tmpRoot, 'cfg-wins');
  fs.mkdirSync(repoDir, { recursive: true });

  const { boardPath } = createAuditBoardFile(repoDir, 'audit-wave');

  // Seed existing status-cache.json metrics so we verify report sync preserves sessions/turns/cost
  const reportTelDir = path.join(cfgReport, 'telemetry');
  fs.mkdirSync(reportTelDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportTelDir, 'status-cache.json'),
    `${JSON.stringify({
      schema: 'crew-flashmob.status-cache.v1',
      updatedAtUtc: '2026-12-10T00:00:00.000Z',
      installedAgents: 16,
      sessions: 42,
      turns: 310,
      costUsd: 19.75,
      cacheSavingsUsd: 24.5,
      cacheHitPct: 86.2,
      totalVerifiedVvu: 0,
      verifiedWins: 0,
    })}\n`,
    'utf8'
  );

  // 4a. `crew-flashmob report` WITHOUT `--wins-out`
  const rptCli = runCli(
    ['report', '--boards', boardPath, '--target', 'billing-svc', '--cwd', repoDir, '--json'],
    { cwd: repoDir, env: { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgReport } }
  );
  assert.equal(rptCli.ok, true);
  const reportCache = JSON.parse(fs.readFileSync(path.join(reportTelDir, 'status-cache.json'), 'utf8'));
  assert.ok(reportCache.totalVerifiedVvu > 0, 'report must sync non-zero totalVerifiedVvu to status-cache.json');
  assert.ok(reportCache.verifiedWins >= 2, 'report must sync verifiedWins to status-cache.json');
  assert.equal(reportCache.sessions, 42, 'report sync must preserve existing sessions count');
  assert.equal(reportCache.turns, 310, 'report sync must preserve existing turns count');
  assert.equal(reportCache.costUsd, 19.75, 'report sync must preserve existing costUsd');
  assert.equal(reportCache.cacheHitPct, 86.2, 'report sync must preserve existing cacheHitPct');

  // 4b. `crew-flashmob funnel report`
  const funnelCli = runCli(
    ['funnel', 'report', '--stage1-boards', boardPath, '--target', 'billing-svc', '--cwd', repoDir, '--json'],
    { cwd: repoDir, env: { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgFunnel } }
  );
  assert.equal(funnelCli.ok, true);
  const funnelCache = JSON.parse(fs.readFileSync(path.join(cfgFunnel, 'telemetry', 'status-cache.json'), 'utf8'));
  assert.ok(funnelCache.totalVerifiedVvu > 0, 'funnel report must sync non-zero totalVerifiedVvu');
  assert.ok(funnelCache.verifiedWins >= 2, 'funnel report must sync verifiedWins');

  // 4c. `crew-flashmob wins record` refreshes status-cache.json immediately
  const manualWinPayload = JSON.stringify({
    personaId: 'cipherpunk',
    project: 'billing-svc',
    category: 'crypto_hardening',
    severity: 'high',
    title: 'Replaced SHA-1 Token HMAC with SHA-256 Constant-Time Check',
    location: 'src/auth/hmac.js:29',
    evidence: 'Verified timingSafeEqual and SHA-256 envelope tests pass across 12 vectors',
    verified: true,
    vvu: 8.4,
    proof: { proofType: 'test_gate', proofRef: 'vitest#hmac-v2' },
  });
  const winsCli = runCli(
    ['wins', 'record', '--json'],
    {
      cwd: repoDir,
      readStdin: () => manualWinPayload,
      env: { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgWins },
    }
  );
  assert.equal(winsCli.ok, true);
  const winsCache = JSON.parse(fs.readFileSync(path.join(cfgWins, 'telemetry', 'status-cache.json'), 'utf8'));
  assert.equal(winsCache.totalVerifiedVvu, 8.4);
  assert.equal(winsCache.verifiedWins, 1);
});

test('5. collectCrewHqSnapshot persists sibling project board wins into wins.jsonl so later Stop hooks never reset VVUs to 0', (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-snapshot-persist-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const tmpHome = path.join(tmpRoot, 'home');
  const siblingRepo = path.join(tmpRoot, 'sibling-app');
  const otherRepo = path.join(tmpRoot, 'other-empty-app');
  const crewCfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(siblingRepo, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

  createAuditBoardFile(siblingRepo, 'sibling-audit');
  registerProjectWorkspace(siblingRepo, { env });

  const snap = collectCrewHqSnapshot({ env, home: tmpHome, cwd: otherRepo, skipTranscriptScan: true });
  assert.ok(snap.portfolio.totalVerifiedVvu > 0, 'snapshot must collect sibling registered-project board VVUs');
  assert.ok(snap.portfolio.verifiedWins >= 2);

  // Now simulate a Claude Stop hook firing in an unrelated empty workspace:
  // previously, because board wins were not persisted to wins.jsonl, this reset status-cache.json to 0!
  const stopRes = ingestHookEvent(
    {
      hook_event_name: 'Stop',
      session_id: 'later-empty-turn',
      cwd: otherRepo,
      usage: { input_tokens: 500, output_tokens: 150 },
    },
    { env, harness: 'claude' }
  );
  assert.equal(stopRes.totalVerifiedVvu, snap.portfolio.totalVerifiedVvu);
  assert.equal(stopRes.verifiedWins, snap.portfolio.verifiedWins);
});

test('6. End-to-end display pipeline: Claude Band actions.mjs, register.tsx, status-bar.js, and crew-statusline.js surface live VVUs and 0.0VV fallback', async (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-display-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const tmpHome = path.join(tmpRoot, 'home');
  const repoDir = path.join(tmpRoot, 'demo-app');
  const crewCfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

  createAuditBoardFile(repoDir, 'display-audit');
  const hookRes = ingestHookEvent(
    {
      hook_event_name: 'Stop',
      session_id: 'display-sess-1',
      cwd: repoDir,
      usage: { input_tokens: 1000, output_tokens: 400, cache_read_input_tokens: 5000 },
    },
    { env, harness: 'claude' }
  );
  assert.ok(hookRes.totalVerifiedVvu > 0);

  // 6a. Claude Band actions.mjs reads status-cache.json & formats badge cleanly
  const { readStatusCache, formatCompactVvuBadge } = await loadBandActions();
  const mockEngine = {
    env: {
      async get(key) {
        return key === 'CREW_CONFIG_DIR' ? crewCfg : key === 'HOME' ? tmpHome : undefined;
      },
    },
    fs: {
      async read(p) {
        return fs.readFileSync(p, 'utf8');
      },
    },
  };
  const bandCache = await readStatusCache(mockEngine);
  assert.equal(bandCache.totalVerifiedVvu, hookRes.totalVerifiedVvu);
  assert.equal(bandCache.verifiedWins, hookRes.verifiedWins);

  const activeBadge = formatCompactVvuBadge(bandCache.totalVerifiedVvu, bandCache.verifiedWins);
  assert.equal(activeBadge.active, true);
  assert.equal(activeBadge.text, `${hookRes.totalVerifiedVvu.toFixed(1)}VV(${hookRes.verifiedWins}w)`);

  const zeroBadge = formatCompactVvuBadge(0, 0);
  assert.equal(zeroBadge.active, false);
  assert.equal(zeroBadge.text, '0.0VV');

  const nanBadge = formatCompactVvuBadge(NaN, -3);
  assert.equal(nanBadge.active, false);
  assert.equal(nanBadge.text, '0.0VV');

  // 6b. register.tsx must always render vvuBadge (both active & zero fallback, never silently hidden)
  const registerSrc = fs.readFileSync(REGISTER_TSX_PATH, 'utf8');
  assert.match(registerSrc, /\bformatCompactVvuBadge\b/, 'register.tsx must use formatCompactVvuBadge');
  assert.match(registerSrc, /vvuBadge\.active\s*\?/, 'register.tsx must render both active and dimmed zero VVU states');

  // 6c. lib/status-bar.js + real hooks/crew-statusline.js subprocess render live VVUs
  const bar = renderStatusBar({ env, harness: 'claude', format: 'plain', cwd: repoDir });
  assert.equal(bar.data.totalVerifiedVvu, hookRes.totalVerifiedVvu);
  assert.equal(bar.data.verifiedWins, hookRes.verifiedWins);
  assert.ok(
    bar.text.includes(`${hookRes.totalVerifiedVvu.toFixed(1)} VV (${hookRes.verifiedWins} wins)`),
    `status bar must display live VVUs, got: ${bar.text}`
  );

  const slProc = spawnSync(
    process.execPath,
    [STATUSLINE_HOOK_PATH, '--harness', 'claude', '--format', 'plain'],
    { encoding: 'utf8', env, cwd: repoDir, timeout: 5000 }
  );
  assert.equal(slProc.status, 0);
  assert.ok(
    slProc.stdout.includes(`${hookRes.totalVerifiedVvu.toFixed(1)} VV (${hookRes.verifiedWins} wins)`),
    `crew-statusline.js must display live VVUs, got: ${slProc.stdout}`
  );
});

test('7. Live banner freshness: board post, status-bar mtime reconciliation, and Claude Band HUD refresh keep Crew HQ Value up to date', async (t) => {
  const tmpRoot = makeTempDir('cfm-vvu-live-banner-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const tmpHome = path.join(tmpRoot, 'home');
  const repoDir = path.join(tmpRoot, 'live-repo');
  const crewCfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

  // 7a. `crew-flashmob board post` immediately harvests verified FINDING into wins.jsonl & status-cache.json
  const boardPath = path.join(repoDir, '.crew', 'flashmob', 'live-sec', 'board.md');
  fs.mkdirSync(path.dirname(boardPath), { recursive: true });
  const postRes = runCli(
    [
      'board', 'post',
      '--file', boardPath,
      '--flashmob', 'live-sec',
      '--number', '1',
      '--from', 'tinfoil-audit',
      '--to', 'coordinator',
      '--body', 'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=SQL Injection in Report Filter | location=src/query.js:18 | evidence=Unsanitized req.query.filter interpolated directly into SQL WHERE clause | recommendation=Use bound SQL parameters',
      '--json',
    ],
    { cwd: repoDir, env }
  );
  assert.equal(postRes.ok, true);
  const cachePath = path.join(crewCfg, 'telemetry', 'status-cache.json');
  assert.equal(fs.existsSync(cachePath), true, 'board post must refresh status-cache.json immediately');
  const cacheAfterPost = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.ok(cacheAfterPost.totalVerifiedVvu > 0, 'board post must immediately accrue non-zero VVU');
  assert.equal(cacheAfterPost.verifiedWins, 1);

  // 7b. If a newer board.md is written directly (bypassing CLI/Stop hook), renderStatusBar auto-reconciles stale status-cache.json
  const pastTime = new Date(Date.now() - 60_000);
  fs.utimesSync(cachePath, pastTime, pastTime);
  const directBoardPath = path.join(repoDir, '.crew', 'flashmob', 'direct-audit', 'board.md');
  fs.mkdirSync(path.dirname(directBoardPath), { recursive: true });
  const directBoardText = appendBoardPost(
    '',
    'direct-audit',
    1,
    'neckbeard-audit',
    'coordinator',
    'FINDING | severity=high | bucket=scalability | likelihood=high | impact=high | risk=outage | title=Unbounded Queue Growth in Worker Pool | location=src/pool.js:77 | evidence=Pending jobs array grows without backpressure limit causing OOM under spike load | recommendation=Cap queue length and apply backpressure'
  );
  fs.writeFileSync(directBoardPath, directBoardText, 'utf8');

  const barAfterDirectWrite = renderStatusBar({ env, harness: 'claude', format: 'plain', cwd: repoDir });
  assert.equal(barAfterDirectWrite.data.verifiedWins, 2, 'status-bar must harvest newer workspace board before rendering');
  assert.ok(barAfterDirectWrite.data.totalVerifiedVvu > cacheAfterPost.totalVerifiedVvu);

  // 7c. Claude Band HUD actions.mjs helpers detect Crew-value tool calls, cache diffs, and run hud-refresh harvesting
  const {
    DEFAULT_STATUS_CACHE_REFRESH_MS,
    hasStatusCacheChanged,
    isCrewValueToolCall,
    refreshBandCrewValue,
  } = await loadBandActions();
  assert.ok(DEFAULT_STATUS_CACHE_REFRESH_MS > 0 && DEFAULT_STATUS_CACHE_REFRESH_MS <= 5000);
  assert.equal(isCrewValueToolCall('Agent', {}), true);
  assert.equal(isCrewValueToolCall('Bash', { command: 'crew-flashmob board post --file board.md' }), true);
  assert.equal(isCrewValueToolCall('Bash', { command: 'ls -la' }), false);
  assert.equal(isCrewValueToolCall('Write', { file_path: `${repoDir}/.crew/flashmob/live-sec/board.md` }), true);
  assert.equal(isCrewValueToolCall('Write', { file_path: `${repoDir}/src/app.js` }), false);
  assert.equal(
    hasStatusCacheChanged(
      { installedAgents: 16, totalVerifiedVvu: 10, verifiedWins: 2, readinessGrade: null, vibesActive: false },
      { installedAgents: 16, totalVerifiedVvu: 12.5, verifiedWins: 3, readinessGrade: null, vibesActive: false }
    ),
    true
  );

  // Simulate clicking Refresh on a workspace with an older (>2h) unharvested board
  const staleRepo = path.join(tmpRoot, 'stale-board-repo');
  const staleCfg = path.join(tmpRoot, 'stale-crew-cfg');
  fs.mkdirSync(staleRepo, { recursive: true });
  const { boardPath: oldBoardPath } = createAuditBoardFile(staleRepo, 'older-audit');
  const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
  fs.utimesSync(oldBoardPath, fourHoursAgo, fourHoursAgo);

  const staleEnv = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: staleCfg };
  const mockRefreshEngine = {
    env: {
      async get(key) {
        return key === 'CREW_CONFIG_DIR' ? staleCfg : key === 'HOME' ? tmpHome : undefined;
      },
    },
    fs: {
      async exists(p) {
        return fs.existsSync(p);
      },
      async read(p) {
        return fs.readFileSync(p, 'utf8');
      },
    },
    process: {
      async run(argv) {
        if (argv[0] === 'crew-flashmob') {
          const r = runCli(argv.slice(1), { cwd: staleRepo, env: staleEnv });
          return { exitCode: r.ok ? 0 : 1, stdout: r.stdout || '', stderr: r.stderr || '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'not found' };
      },
    },
  };
  const refreshedCache = await refreshBandCrewValue(mockRefreshEngine, staleRepo, { harvest: true });
  assert.ok(refreshedCache.totalVerifiedVvu > 0, 'hud-refresh must harvest older unharvested boards in cwd');
  assert.equal(refreshedCache.verifiedWins, 2);

  // 7d. Verify register.tsx wires throttled ui.render polling, tool.call/prompt.submit refresh, and hud-refresh button
  const registerSrc = fs.readFileSync(REGISTER_TSX_PATH, 'utf8');
  assert.match(registerSrc, /\bDEFAULT_STATUS_CACHE_REFRESH_MS\b/);
  assert.match(registerSrc, /\bhasStatusCacheChanged\b/);
  assert.match(registerSrc, /\bisCrewValueToolCall\b/);
  assert.match(registerSrc, /\brefreshBandCrewValue\b/);
  assert.match(registerSrc, /lastStatusCachePollMs\s*=\s*0/, 'turn.complete must reset poll timer to catch async Stop hook writes');
});
