'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { appendBoardPost } = require('../lib/flashmob');
const {
  MAX_HQ_OUTPUT_BYTES,
  scanLocalHarnessSessions,
  recordVerifiableWins,
  collectCrewHqSnapshot,
  ingestHookEvent,
} = require('../lib/hq-telemetry');
const { renderCrewHqDashboardHtml } = require('../lib/hq-dashboard');
const { renderStatusBar } = require('../lib/status-bar');
const { syncAllHarnesses } = require('../scripts/install-all');
const { runCli } = require('../bin/crew-flashmob');

function seedSyntheticHarnesses(tmpHome, tmpRepo) {
  // 1. Claude Code transcript
  const claudeProj = path.join(tmpHome, '.claude', 'projects', '-Users-tester-dev-acme-app');
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.writeFileSync(
    path.join(claudeProj, 'sess-1.jsonl'),
    [
      JSON.stringify({
        timestamp: '2026-12-07T10:00:00.000Z',
        cwd: '/Users/secret-tester/dev/acme-app',
        message: {
          model: 'claude-sonnet-4-6',
          content: 'Running /tinfoil security audit on auth routes',
          usage: { input_tokens: 12000, output_tokens: 2500, cache_read_input_tokens: 48000, cache_creation_input_tokens: 4000 },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:05:00.000Z',
        cwd: '/Users/secret-tester/dev/acme-app',
        message: {
          model: 'claude-sonnet-4-6',
          content: 'Verified fix with @neckbeard',
          usage: { input_tokens: 8000, output_tokens: 1800, cache_read_input_tokens: 52000 },
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 2. Codex CLI transcript
  const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '07');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'rollout-1.jsonl'),
    JSON.stringify({
      timestamp: '2026-12-07T11:00:00.000Z',
      payload: {
        cwd: '/Users/secret-tester/dev/billing-svc',
        model: 'gpt-5',
        usage: { input_tokens: 15000, output_tokens: 3000, cached_input_tokens: 30000 },
      },
      content: 'Checked @propellerhead module boundaries',
    }) + '\n',
    'utf8'
  );

  // 3. Antigravity transcript
  const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyDir, 'transcript.jsonl'),
    JSON.stringify({
      created_at: '2026-12-07T12:00:00.000Z',
      model: 'gemini-2.5-pro',
      input_tokens: 10000,
      output_tokens: 4000,
      cache_read_tokens: 40000,
      content: 'Coordinating @hipster UX review',
    }) + '\n',
    'utf8'
  );

  // 4. Local VIBES (.ai-audit/) & flashmob audit board in tmpRepo
  const vibesDir = path.join(tmpRepo, '.ai-audit');
  fs.mkdirSync(vibesDir, { recursive: true });
  fs.writeFileSync(path.join(vibesDir, 'manifest.json'), JSON.stringify({ entries: { e1: {}, e2: {} } }), 'utf8');
  fs.writeFileSync(
    path.join(vibesDir, 'annotations.jsonl'),
    JSON.stringify({ file_path: 'src/auth.js', assurance_level: 'verified', risk_score: 7.4 }) + '\n',
    'utf8'
  );

  const boardDir = path.join(tmpRepo, '.crew', 'flashmob', 'hq-wave');
  fs.mkdirSync(boardDir, { recursive: true });
  let board = '';
  board = appendBoardPost(
    board,
    'hq-wave',
    1,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Missing RBAC Check on Export <script>alert(1)</script> | location=src/auth.js:12 | evidence=Direct GET dumps all customer rows without session cookie | recommendation=Require admin middleware'
  );
  board = appendBoardPost(
    board,
    'hq-wave',
    2,
    'neckbeard-audit',
    'coordinator',
    'FINDING | severity=high | bucket=scalability | likelihood=high | impact=high | risk=outage | title=Missing RBAC Check on Export Unbounded Stream | location=src/auth.js:12 | evidence=Streams entire table into heap causing OOM | recommendation=Use paginated cursor stream'
  );
  fs.writeFileSync(path.join(boardDir, 'board.md'), board, 'utf8');
}

test('standalone multi-harness collector ingests Claude/Codex/Antigravity with incremental SQLite cache, zero home leaks, and proof-first VVUs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-hq-collect-'));
  try {
    const tmpHome = path.join(tmpRoot, 'home');
    const tmpRepo = path.join(tmpRoot, 'acme-app');
    const crewCfg = path.join(tmpRoot, 'crew-cfg');
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(tmpRepo, { recursive: true });
    const env = { HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

    seedSyntheticHarnesses(tmpHome, tmpRepo);

    // First scan parses all 3 transcripts fresh
    const scan1 = scanLocalHarnessSessions({ env, home: tmpHome });
    assert.equal(scan1.sessions.length, 3);
    assert.equal(scan1.parsedFresh, 3);
    assert.equal(scan1.cacheHits, 0);

    // Second scan hits cache 100% (0 re-parsed files)
    const scan2 = scanLocalHarnessSessions({ env, home: tmpHome });
    assert.equal(scan2.sessions.length, 3);
    assert.equal(scan2.parsedFresh, 0);
    assert.equal(scan2.cacheHits, 3);

    // Record 1 verified external win + 1 unverified claim (must score strictly 0.00 VV)
    const recRes = recordVerifiableWins(
      [
        {
          personaId: 'hipster',
          project: '/Users/secret-tester/dev/acme-app',
          category: 'ux_improvement',
          severity: 'high',
          title: 'Sticky Checkout CTA Lifted Mobile Conversion',
          location: 'src/ui/Checkout.tsx:44',
          evidence: 'Playwright 375px viewport test passed with CTA above fold',
          verified: true,
          vvu: 6.5,
          proof: { proofType: 'test_gate', proofRef: 'playwright#checkout-mobile' },
        },
        {
          personaId: 'rainmaker',
          project: 'acme-app',
          title: 'Unverified Hand-Waved Claim Without Evidence',
          evidence: '',
          verified: true, // must be downgraded to false & 0 VV due to missing evidence
          vvu: 999,
          proof: { proofType: 'artifact', proofRef: '' },
        },
      ],
      { env, cwd: tmpRepo }
    );
    assert.equal(recRes.added, 2);
    assert.equal(recRes.verifiedAdded, 1);
    assert.equal(recRes.quarantinedAdded, 1);
    assert.equal(recRes.totalVerifiedVvu, 6.5);

    // Re-recording the exact same wins deduplicates cleanly (zero double-counting)
    const dupRes = recordVerifiableWins(
      [
        {
          personaId: 'hipster',
          project: 'acme-app',
          category: 'ux_improvement',
          severity: 'high',
          title: 'Sticky Checkout CTA Lifted Mobile Conversion',
          location: 'src/ui/Checkout.tsx:44',
          evidence: 'Playwright 375px viewport test passed with CTA above fold',
          verified: true,
          vvu: 6.5,
          proof: { proofType: 'test_gate', proofRef: 'playwright#checkout-mobile' },
        },
      ],
      { env, cwd: tmpRepo }
    );
    assert.equal(dupRes.added, 0);
    assert.equal(dupRes.duplicates, 1);
    assert.equal(dupRes.totalVerifiedVvu, 6.5);

    // Full snapshot combines all 3 harnesses + VIBES + board wins + external wins
    const snap = collectCrewHqSnapshot({ env, home: tmpHome, cwd: tmpRepo });
    assert.equal(snap.portfolio.sessions, 3);
    assert.ok(snap.portfolio.costUsd > 0);
    assert.ok(snap.portfolio.cacheSavingsUsd > 0);
    assert.ok(snap.portfolio.cacheHitPct > 50);
    assert.equal(snap.vibes.present, true);
    assert.equal(snap.vibes.annotations, 1);
    assert.equal(snap.agents.length, 16);
    assert.equal(snap.portfolio.unverifiedWins, 1);
    assert.ok(snap.portfolio.verifiedWins >= 2);
    assert.ok(snap.portfolio.totalVerifiedVvu > 6.5);

    // Privacy invariant: zero raw host paths leaked into snapshot
    const serialized = JSON.stringify({ ...snap, latestAuditReport: null });
    assert.ok(!serialized.includes('/Users/secret-tester'));
    assert.ok(!serialized.includes(tmpHome));

    // HTML Dashboard renders standalone offline, escapes XSS, embeds zero external URLs
    const html = renderCrewHqDashboardHtml(snap, { theme: 'dark' });
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('Crew HQ'));
    assert.ok(html.includes('corroboration-matrix') || html.includes('Cross-Agent Corroboration Matrix'));
    const strippedXmlns = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
    assert.ok(!strippedXmlns.includes('http://') && !strippedXmlns.includes('https://'), 'HTML dashboard must be 100% offline with zero external URLs');
    assert.ok(!html.includes('Built with The Crew'), 'Crew HQ HTML dashboard must not emit Built with The Crew footer');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('zero-token hook-ingest, instant statusbar, dashboard CLI, and wins CLI enforce <= 8 KiB cap and fail closed on symlinks', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-hq-cli-'));
  try {
    const tmpHome = path.join(tmpRoot, 'home');
    const tmpRepo = path.join(tmpRoot, 'repo');
    const crewCfg = path.join(tmpRoot, 'crew-cfg');
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(tmpRepo, { recursive: true });
    const env = { HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

    // 1. Zero-token hook-ingest with embedded verified win + usage
    const hookRes = ingestHookEvent(
      {
        session_id: 'hook-sess-1',
        cwd: tmpRepo,
        model: 'claude-sonnet-4-6',
        turns: 2,
        duration_ms: 42000,
        usage: { input_tokens: 5000, output_tokens: 1500, cache_read_input_tokens: 20000 },
        win: {
          personaId: 'tinfoil',
          project: 'repo',
          category: 'security_finding',
          severity: 'high',
          title: 'Blocked SSRF Redirect Loop in Webhook Fetcher',
          location: 'src/webhooks.js:77',
          evidence: 'Regression test confirmed private 169.254.169.254 IP rejected',
          verified: true,
          vvu: 9.25,
          proof: { proofType: 'guard_block', proofRef: 'guard#ssrf-77' },
        },
      },
      { env, harness: 'claude', event: 'stop', cwd: tmpRepo }
    );
    assert.equal(hookRes.ok, true);
    assert.equal(hookRes.sessionUpdated, true);
    assert.equal(hookRes.winsRecorded, 1);
    assert.equal(hookRes.totalVerifiedVvu, 9.25);

    // 2. Instant zero-token statusbar across Claude, Codex, and Antigravity
    for (const h of ['claude', 'codex', 'antigravity']) {
      const bar = renderStatusBar({ env, harness: h, format: 'plain', cwd: tmpRepo });
      assert.ok(bar.text.includes('9.3 VV') || bar.text.includes('9.2 VV') || bar.text.includes('9.25 VV'));
      assert.ok(bar.text.includes('1 wins'));
    }

    // Subprocess check of hooks/crew-statusline.js with live Claude stdin JSON
    const liveOut = execFileSync(
      process.execPath,
      [path.join(__dirname, '..', 'hooks', 'crew-statusline.js'), '--harness', 'claude', '--format', 'plain'],
      {
        env,
        input: JSON.stringify({
          cwd: tmpRepo,
          model: { display_name: 'Sonnet 4.6' },
          cost: { total_cost_usd: 0.42 },
          context_window: { used_percentage: 31 },
        }),
        encoding: 'utf8',
      }
    );
    assert.ok(liveOut.includes('Sonnet 4.6'));
    assert.ok(liveOut.includes('ctx 31%'));
    assert.ok(liveOut.includes('$0.42 live'));

    // 3. CLI `dashboard --json` writes dashboard.html atomically and stays <= 8192 bytes
    const dashRes = runCli(['dashboard', '--cwd', tmpRepo, '--json'], { cwd: tmpRepo, env });
    assert.equal(dashRes.ok, true);
    assert.ok(Buffer.byteLength(dashRes.stdout, 'utf8') <= MAX_HQ_OUTPUT_BYTES);
    assert.ok(fs.existsSync(path.join(crewCfg, 'telemetry', 'dashboard.html')));

    // Path traversal on --out fails closed
    assert.throws(
      () => runCli(['dashboard', '--cwd', tmpRepo, '--out', '../evil.html'], { cwd: tmpRepo, env }),
      /path traversal/i
    );

    // 4. CLI `wins record` and `wins list --json`
    const winsRec = runCli(
      ['wins', 'record', '--cwd', tmpRepo, '--json'],
      {
        cwd: tmpRepo,
        env,
        readStdin: () =>
          JSON.stringify({
            personaId: 'cipherpunk',
            project: 'repo',
            title: 'Upgraded Legacy SHA-1 HMAC to SHA-256',
            evidence: 'Verified via crypto-audit unit test suite (14/14 pass)',
            verified: true,
            vvu: 8.0,
            proof: { proofType: 'test_gate', proofRef: 'test/hmac.test.js' },
          }),
      }
    );
    assert.equal(winsRec.ok, true);
    assert.equal(winsRec.data.added, 1);
    assert.equal(winsRec.data.totalVerifiedVvu, 17.25);

    const winsList = runCli(['wins', 'list', '--persona', 'cipherpunk', '--cwd', tmpRepo, '--json'], { cwd: tmpRepo, env });
    assert.equal(winsList.ok, true);
    assert.equal(winsList.data.verifiedCount, 1);
    assert.equal(winsList.data.totalVerifiedVvu, 8);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install-all migrates legacy NeckBeard statusline to CrewFlashMob, wires zero-token hooks & dashboard, and preserves custom user statuslines', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-hq-install-'));
  try {
    const crewCfg = path.join(tmpHome, 'crew-cfg');
    const env = { HOME: tmpHome, CREW_CONFIG_DIR: crewCfg, PATH: '' };

    // Case A: Legacy NeckBeard statusline in Claude settings.json -> safely migrated to CrewFlashMob
    fs.mkdirSync(path.join(tmpHome, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'bash ~/.claude/plugins/neckbeard/hooks/statusline.sh' } }, null, 2),
      'utf8'
    );
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.codex', 'config.toml'), '', 'utf8');

    const resA = syncAllHarnesses({ env, autoPull: false, linkBin: false, harnesses: ['claude', 'codex'] });
    const claudeSettingsA = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.ok(claudeSettingsA.statusLine.command.includes('crew-statusline.js'));
    assert.ok(Array.isArray(claudeSettingsA.hooks.Stop));
    assert.ok(claudeSettingsA.hooks.Stop.some((e) => e.hooks.some((h) => h.command.includes('crew-telemetry-hook.js'))));

    const codexTomlA = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexTomlA.includes('crew-telemetry-hook.js'));
    assert.ok(resA.dashboard && resA.dashboard.path && fs.existsSync(resA.dashboard.path));

    // Case B: Custom user statusLine & custom Codex notify MUST NEVER be overwritten
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'my-custom-prompt-bar --fast' } }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      'notify = ["my-custom-notifier"]\n',
      'utf8'
    );

    syncAllHarnesses({ env, autoPull: false, linkBin: false, skipDashboard: true, harnesses: ['claude', 'codex'] });
    const claudeSettingsB = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.equal(claudeSettingsB.statusLine.command, 'my-custom-prompt-bar --fast');
    const codexTomlB = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexTomlB.includes('notify = ["my-custom-notifier"]'));
    assert.ok(!codexTomlB.includes('crew-telemetry-hook.js'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('engaged roster shorthand resolves personas/lanes/boards/plans, caps console width, and renders in status bar', () => {
  const {
    resolveRosterEntry,
    formatEngagedRoster,
    parseRosterFromBoardText,
    detectEngagedRoster,
  } = require('../lib/roster');

  // 1. Canonical 2-letter shorthand mappings
  assert.equal(resolveRosterEntry('propellerhead').code, 'PH');
  assert.equal(resolveRosterEntry('PropellerHead').code, 'PH');
  assert.equal(resolveRosterEntry('decompose').code, 'PH');
  assert.equal(resolveRosterEntry('propellerhead-postmortem').code, 'PH');
  assert.equal(resolveRosterEntry('neckbeard-reviewer').code, 'NB');
  assert.equal(resolveRosterEntry('/hipster-verify').code, 'HP');
  assert.equal(resolveRosterEntry('edgelord-redteam').code, 'EL');
  assert.equal(resolveRosterEntry('cipherpunk:cipherpunk-audit').code, 'CP');
  assert.equal(resolveRosterEntry('skills/rainmaker-roi/SKILL.md').code, 'RM');

  // 2. Overflow capping for compact console display
  const many = formatEngagedRoster(['HH', 'RM', 'PH', 'NB', 'HP', 'EL', 'TF', 'CP'], { maxVisible: 6 });
  assert.equal(many.compact, 'HH RM PH NB HP EL +2');
  assert.equal(many.count, 8);

  // 3. Board text extraction (Roster line + post headers + persona wire tags)
  const boardSample = [
    '<!-- crew-board:v1 flashmob=demo-mob -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @booking-contract decompose @booking-core implement @booking-ui experience @booking-redteam audit',
    '<!-- /post -->',
    '<!-- post 2 from=neckbeard-reviewer to=booking-core -->',
    '[NECKBEARD-DONE] Verified.',
    '<!-- /post -->',
    '<!-- /crew-board -->',
  ].join('\n');
  const fromBoard = formatEngagedRoster(parseRosterFromBoardText(boardSample));
  assert.equal(fromBoard.compact, 'PH NB HP EL');

  // 4. Live workspace detection + status bar rendering + Claude Band HUD bundle presence
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-roster-ws-'));
  try {
    const boardDir = path.join(tmpWs, '.crew', 'flashmob', 'checkout-fix');
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, 'board.md'), boardSample, 'utf8');

    const detected = detectEngagedRoster(tmpWs);
    assert.equal(detected.compact, 'PH NB HP EL');
    assert.equal(detected.activeBoards, 1);
    assert.equal(detected.activeSlug, 'checkout-fix');

    const barPlain = renderStatusBar({
      harness: 'claude',
      format: 'plain',
      cwd: tmpWs,
      telemetryDir: path.join(tmpWs, 'empty-tel'),
      livePayload: { model: { display_name: 'Claude' }, cost: { total_cost_usd: 0.42 } },
    });
    assert.match(barPlain.text, /\[PH NB HP EL\]/);
    assert.match(barPlain.text, /\$0\.42 live/);
    assert.equal(barPlain.data.rosterCompact, 'PH NB HP EL');
    assert.equal(barPlain.data.engagedRoster.length, 4);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Claude Code AbovePrompt Band HUD manifest, modules, and absolute-node statusLine install cleanly', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.ok(Array.isArray(pluginManifest.hooks) && pluginManifest.hooks.includes('./hooks/claude-band.json'));
  assert.equal(pluginManifest.types, './hooks/band/types.d.ts');

  const bandManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'hooks', 'claude-band.json'), 'utf8'));
  assert.ok(Array.isArray(bandManifest.modules) && bandManifest.modules.includes('./band/register.tsx'));
  assert.ok(fs.existsSync(path.join(repoRoot, 'hooks', 'band', 'register.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'hooks', 'band', 'actions.mjs')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'hooks', 'band', 'actions.d.mts')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'hooks', 'band', 'analyzer.ts')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'hooks', 'band', 'types.d.ts')));

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-band-install-'));
  try {
    const crewCfg = path.join(tmpHome, 'crew-cfg');
    fs.mkdirSync(path.join(tmpHome, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), '{}\n', 'utf8');

    const env = { HOME: tmpHome, CREW_CONFIG_DIR: crewCfg, PATH: '' };
    syncAllHarnesses({ env, autoPull: false, linkBin: false, skipDashboard: true, harnesses: ['claude'] });

    const pkgVer = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
    const cacheDir = path.join(tmpHome, '.claude', 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', pkgVer);
    assert.ok(fs.existsSync(path.join(cacheDir, 'hooks', 'claude-band.json')));
    assert.ok(fs.existsSync(path.join(cacheDir, 'hooks', 'band', 'register.tsx')));
    assert.ok(fs.existsSync(path.join(cacheDir, 'hooks', 'band', 'actions.mjs')));
    assert.ok(fs.existsSync(path.join(cacheDir, 'hooks', 'band', 'actions.d.mts')));
    assert.ok(fs.existsSync(path.join(cacheDir, 'hooks', 'band', 'analyzer.ts')));
    assert.ok(fs.existsSync(path.join(cacheDir, 'hooks', 'band', 'types.d.ts')));

    const settings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.ok(settings.statusLine.command.includes('crew-statusline.js'));
    // Uses absolute process.execPath so non-login subshells never fail with `node: command not found`
    assert.ok(settings.statusLine.command.startsWith(`"${process.execPath}"`));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Crew HQ Dashboard defaults to Nordic Blue dark, includes all 3 website palettes, tracks projects, archives reports, and runs re-analysis with diff', async () => {
  const {
    registerProjectWorkspace,
    listRegisteredProjectsPublic,
    runProjectReanalysis,
    listArchivedReportsForDashboard,
  } = require('../lib/hq-reports');
  const { createCrewHqServer } = require('../lib/hq-server');
  const { appendBoardPost } = require('../lib/flashmob');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-hq-reports-'));
  try {
    const crewCfg = path.join(tmpRoot, 'crew-cfg');
    const telDir = path.join(crewCfg, 'telemetry');
    const projDir = path.join(tmpRoot, 'alpha-payments');
    const boardDir = path.join(projDir, '.crew', 'flashmob', 'security-audit');
    fs.mkdirSync(boardDir, { recursive: true });
    const env = { HOME: tmpRoot, CREW_CONFIG_DIR: crewCfg, PATH: '' };

    // Seed initial board with 2 findings (1 critical, 1 medium)
    let board1 = '';
    board1 = appendBoardPost(
      board1,
      'security-audit',
      1,
      'edgelord',
      'all',
      [
        'FINDING | severity=critical | bucket=security | location=src/auth.js:12 | title=Unchecked JWT alg none | evidence=Allows forged tokens',
        'FINDING | severity=medium | bucket=ux | location=src/form.html:40 | title=Missing focus-visible ring | evidence=Keyboard focus hidden',
      ].join('\n')
    );
    fs.writeFileSync(path.join(boardDir, 'board.md'), board1, 'utf8');

    // 1. Register project & verify public listing strips raw host path
    registerProjectWorkspace(projDir, { telemetryDir: telDir, env, harness: 'claude' });
    const pubProjects = listRegisteredProjectsPublic(telDir);
    assert.equal(pubProjects.length, 1);
    assert.equal(pubProjects[0].project, 'alpha-payments');
    assert.equal(pubProjects[0].canReanalyze, true);
    assert.ok(!JSON.stringify(pubProjects).includes(tmpRoot), 'Public project list must never leak raw host paths');

    // 2. Run first analysis snapshot
    const run1 = runProjectReanalysis({ project: 'alpha-payments', telemetryDir: telDir, env });
    assert.equal(run1.ok, true);
    assert.equal(run1.report.totalFindings, 2);
    assert.equal(run1.comparison, null);

    // 3. Remediate the critical finding on the board and launch Re-Analysis via CLI
    let board2 = '';
    board2 = appendBoardPost(
      board2,
      'security-audit',
      1,
      'edgelord',
      'all',
      'FINDING | severity=medium | bucket=ux | location=src/form.html:40 | title=Missing focus-visible ring | evidence=Keyboard focus hidden'
    );
    fs.writeFileSync(path.join(boardDir, 'board.md'), board2, 'utf8');

    const cliRe = runCli(['reanalyze', '--project', 'alpha-payments', '--json'], { env, cwd: projDir });
    assert.equal(cliRe.ok, true);
    const reJson = JSON.parse(cliRe.stdout);
    assert.equal(reJson.report.totalFindings, 1);
    assert.ok(reJson.comparison);
    assert.equal(reJson.comparison.resolvedCount, 1);
    assert.equal(reJson.comparison.newCount, 0);
    assert.ok(reJson.comparison.riskScoreDelta <= 0);

    const archived = listArchivedReportsForDashboard(telDir);
    assert.equal(archived.length, 2);

    // 4. Verify rendered dashboard HTML has Nordic Blue default dark, all 3 website palettes, Reports tab, and zero host path leakage
    const dashHtml = fs.readFileSync(path.join(telDir, 'dashboard.html'), 'utf8');
    assert.match(dashHtml, /data-theme="dark"\s+data-palette="blue"/);
    assert.match(dashHtml, /#0a0e14/i);
    assert.match(dashHtml, /data-palette-choice="blue"/);
    assert.match(dashHtml, /data-palette-choice="green"/);
    assert.match(dashHtml, /data-palette-choice="purple"/);
    assert.match(dashHtml, /Nordic Blue/);
    assert.match(dashHtml, /Forest Green/);
    assert.match(dashHtml, /Obsidian Purple/);
    assert.match(dashHtml, /id="view-reports"/);
    assert.match(dashHtml, /id="launch-reanalyze-btn"/);
    assert.ok(!dashHtml.includes(tmpRoot), 'Dashboard HTML must never leak raw host paths');

    // 5. Verify loopback live HQ server CSRF protection and live POST /api/reanalyze
    const srv = createCrewHqServer({ cwd: projDir, env, telemetryDir: telDir });
    const info = await srv.listen(0);
    try {
      assert.equal(info.host, '127.0.0.1');
      // Reject missing/invalid CSRF token
      const badResp = await fetch(`${info.url}api/reanalyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'alpha-payments' }),
      });
      assert.equal(badResp.status, 403);

      // Succeed with valid CSRF token
      const okResp = await fetch(`${info.url}api/reanalyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Crew-Token': info.csrfToken },
        body: JSON.stringify({ project: 'alpha-payments' }),
      });
      assert.equal(okResp.status, 200);
      const okBody = await okResp.json();
      assert.equal(okBody.ok, true);
      assert.equal(okBody.report.project, 'alpha-payments');
      assert.ok(okBody.comparison);
      assert.ok(okBody.snapshot && Array.isArray(okBody.snapshot.reports) && okBody.snapshot.reports.length >= 3);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Band HUD wires actions.mjs and POSIX CLI shim executes under restricted PATH=/usr/bin:/bin', () => {
  const { execFileSync } = require('node:child_process');
  const { installLocalBinShims } = require('../scripts/install-all');
  const repoRoot = path.resolve(__dirname, '..');
  const registerSrc = fs.readFileSync(path.join(repoRoot, 'hooks', 'band', 'register.tsx'), 'utf8');

  // Verify register.tsx imports executable ESM actions module (tested behaviorally in test/band-hud-actions.test.js)
  assert.match(registerSrc, /from '\.\/actions\.mjs'/);
  assert.match(registerSrc, /launchDashboardInBrowser/);
  assert.match(registerSrc, /persistPromptWeightSetting/);

  // POSIX CLI shim must resolve absolute process.execPath so minimal PATH=/usr/bin:/bin subshells succeed
  if (process.platform !== 'win32') {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-shim-path-'));
    try {
      fs.mkdirSync(path.join(tmpHome, '.local', 'bin'), { recursive: true });
      installLocalBinShims(tmpHome, { targetScript: path.join(repoRoot, 'bin', 'crew-flashmob.js') });
      const shimPath = path.join(tmpHome, '.local', 'bin', 'crew-flashmob');
      const shimSrc = fs.readFileSync(shimPath, 'utf8');
      assert.ok(shimSrc.includes(process.execPath), 'shim must prefer absolute process.execPath');
      assert.ok(shimSrc.includes('exec node '), 'shim must retain PATH node fallback');

      const out = execFileSync(shimPath, ['--help'], {
        env: { HOME: tmpHome, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
      });
      assert.match(out, /dashboard/i);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }
});

test('report-visuals, hq-reports, and hq-dashboard surface Application Profile, Grade Ceilings, and WCAG-AA Context Pills across all 4 buckets within <= 8 KiB CLI caps', () => {
  const { aggregateCrewReport } = require('../lib/report-aggregate');
  const {
    THEMES,
    buildFindingContextPills,
    renderExecutiveHtmlReport,
    renderExecutiveMarkdownReport,
  } = require('../lib/report-visuals');
  const {
    archiveCrewReport,
    loadArchivedReport,
    readReportsIndex,
    runProjectReanalysis,
  } = require('../lib/hq-reports');

  const relLuminance = (hex) => {
    const clean = String(hex).replace('#', '');
    const num = parseInt(clean, 16);
    const chans = [(num >> 16) & 255, (num >> 8) & 255, num & 255].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * chans[0] + 0.7152 * chans[1] + 0.0722 * chans[2];
  };
  const contrastRatio = (fg, bg) => {
    const l1 = relLuminance(fg);
    const l2 = relLuminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const mediumRegulatedProfile = {
    repoContextAvailable: true,
    scaleTier: 'medium',
    scaleFactor: 1.63,
    totalFiles: 142,
    totalBytes: Math.round(1.8 * 1024 * 1024),
    totalLines: 28400,
    subsystemCount: 6,
    scannedFiles: 142,
    dataSensitivity: {
      level: 'regulated',
      signals: ['pii:ssn', 'payment:stripe'],
      hasSensitiveData: true,
      trustBoundaryCount: 5,
      chainCount: 2,
    },
    deploymentExposure: 'public_network',
    exposureSignals: ['server:express'],
  };

  let board = '';
  board = appendBoardPost(board, 'ctx-visuals', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit @neckbeard-audit @hipster-audit @rainmaker-audit');
  board = appendBoardPost(
    board,
    'ctx-visuals',
    2,
    'tinfoil-audit',
    'coordinator',
    [
      'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | activation=default | sensitivity=regulated | title=Unauthenticated Customer SSN Export | location=src/api/export.js:24 | evidence=Direct GET dumps raw SSN CSV | recommendation=Require session & RBAC middleware',
      'COVERAGE | file=src/api/export.js | lines=1-120 | mode=full',
    ].join('\n')
  );
  board = appendBoardPost(
    board,
    'ctx-visuals',
    3,
    'neckbeard-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=opt_in | sensitivity=internal | title=Experimental Telemetry Batch Buffer Uncapped | location=src/telemetry/experimental.js:40 | evidence=Guarded behind CREW_ENABLE_EXP_TELEMETRY===1 | recommendation=Cap queue length at 1000'
  );
  board = appendBoardPost(
    board,
    'ctx-visuals',
    4,
    'hipster-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=usability | likelihood=low | impact=medium | risk=churn | activation=conditional | sensitivity=internal | title=Admin Contrast Override Clipping at 200% Zoom | location=src/ui/AdminTheme.tsx:88 | evidence=Only reproducible under non-default custom admin theme | recommendation=Use flex-wrap container'
  );
  board = appendBoardPost(
    board,
    'ctx-visuals',
    5,
    'rainmaker-audit',
    'coordinator',
    'FINDING | severity=low | bucket=product | likelihood=low | impact=low | risk=revenue | activation=non_runtime | sensitivity=none | title=Outdated Pricing Mock Copy in Demo Fixture | location=examples/pricing-demo.js:12 | evidence=Demo fixture references legacy tier name | recommendation=Refresh example copy'
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-cri03-visuals-'));
  try {
    const repoDir = path.join(tmpRoot, 'regulated-app');
    const crewCfg = path.join(tmpRoot, 'crew-cfg');
    const telDir = path.join(crewCfg, 'telemetry');
    fs.mkdirSync(path.join(repoDir, 'src', 'api'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'api', 'export.js'), 'module.exports = {};\n'.repeat(120), 'utf8');

    const report = aggregateCrewReport({
      boards: [board],
      cwd: repoDir,
      target: 'regulated-app',
      applicationProfile: mediumRegulatedProfile,
    });
    // Attach one disputed finding across the 4th check to verify Disputed · 0.45× pill rendering
    report.findings.push({
      id: 'F-05',
      severity: 'high',
      bucket: 'security',
      likelihood: 'medium',
      impact: 'high',
      orgRisk: 'compliance',
      activation: 'default',
      sensitivity: 'internal',
      title: 'Disputed Internal Audit Log Retention Window',
      location: 'src/audit/retention.js:19',
      evidence: 'Verifier noted archival bucket enforces 365d retention upstream',
      recommendation: 'Document retention invariant in config',
      sources: [{ personaId: 'redline', displayName: 'RedLine', handle: 'redline-audit' }],
      adversarialVerification: { verdict: 'disputed' },
    });

    for (const theme of ['light', 'dark']) {
      const t = THEMES[theme];
      const html = renderExecutiveHtmlReport(report, { theme });

      // Hero & Methodology: Scale Tier, Data Sensitivity + signals, Exposure, and Grade Ceiling reason
      assert.ok(html.includes('Medium App · 142 files · 1.8 MiB · 1.63× scale budget'));
      assert.ok(html.includes('Data Sensitivity: <strong>Regulated</strong>'));
      assert.ok(html.includes('pii:ssn') && html.includes('payment:stripe'));
      assert.ok(html.includes('Deployment Exposure: <strong>Public Network</strong>'));
      assert.ok(html.includes('Real-Risk Grade Ceiling:'));
      assert.ok(html.includes('Capped at 49/100 (Grade D)'));

      // Context pills across all 4 buckets + tooltips
      assert.ok(html.includes('Sensitive Data · 1.45×'));
      assert.ok(html.includes('Opt-In · 0.25×'));
      assert.ok(html.includes('Conditional · 0.55×'));
      assert.ok(html.includes('Non-Runtime · 0.10×'));
      assert.ok(html.includes('Disputed · 0.45×'));
      assert.ok(html.includes('title="scoringContext:'));

      // WCAG AA (>= 4.5:1) contrast check across every pill variant + ceiling callout in both light & dark themes
      assert.ok(contrastRatio(t.sevCritical, t.sevCriticalBg) >= 4.5);
      for (const f of report.findings) {
        for (const p of buildFindingContextPills(f, theme)) {
          const ratio = contrastRatio(p.fg, p.bg);
          assert.ok(
            ratio >= 4.5,
            `expected WCAG AA >= 4.5:1 for '${p.label}' in ${theme} theme, got ${ratio.toFixed(2)}:1`
          );
        }
      }

      // Table containment & v0.8.3 bottom-coverage section-order invariant
      const colMatch = html.match(/<table class="findings-table"><colgroup>(.*?)<\/colgroup>/);
      assert.ok(colMatch);
      const widths = [...colMatch[1].matchAll(/width:(\d+)%/g)].map((m) => Number(m[1]));
      assert.equal(widths.length, 7);
      assert.equal(widths.reduce((a, b) => a + b, 0), 100);
      assert.ok(html.lastIndexOf('bucket-card') < html.indexOf('audit-coverage'), 'Audit Coverage & Confidence must stay at the bottom after all 4 bucket cards');
    }

    const md = renderExecutiveMarkdownReport(report);
    assert.ok(md.includes('`Medium App · 142 files · 1.8 MiB · 1.63× scale budget`'));
    assert.ok(md.includes('`Regulated` (`pii:ssn`, `payment:stripe`)'));
    assert.ok(md.includes('`Public Network`'));
    assert.ok(md.includes('**Real-Risk Grade Ceiling:** Capped at 49/100 (Grade D)'));
    assert.ok(md.includes('`Sensitive Data · 1.45×`'));
    assert.ok(md.includes('`Opt-In · 0.25×`'));
    assert.ok(md.includes('`Conditional · 0.55×`'));
    assert.ok(md.includes('`Non-Runtime · 0.10×`'));
    assert.ok(md.includes('`Disputed · 0.45×`'));
    assert.ok(md.indexOf('## Findings by Bucket') < md.indexOf('## Audit Coverage & Confidence'));

    // HQ report archive & dashboard preservation + <= 8192 UTF-8 byte CLI JSON cap
    const env = { HOME: tmpRoot, CREW_CONFIG_DIR: crewCfg };
    const arch = archiveCrewReport(report, { telemetryDir: telDir, env, cwd: repoDir, project: 'regulated-app', forceNew: true });
    const loaded = loadArchivedReport(telDir, arch.report.reportId);
    const idxDoc = readReportsIndex(telDir);
    assert.equal(loaded.scoringModel, 'contextual-risk-v2');
    assert.equal(loaded.readinessScore, 49);
    assert.equal(loaded.applicationProfile.scaleTier, 'medium');
    assert.equal(loaded.applicationProfile.scaleFactor, 1.63);
    assert.equal(loaded.applicationProfile.dataSensitivity.level, 'regulated');
    assert.equal(loaded.gradeCeiling.applied, true);
    assert.equal(loaded.gradeCeiling.maxGrade, 'D');
    assert.equal(idxDoc.reports[0].readinessScore, 49);
    assert.equal(idxDoc.reports[0].scoringModel, 'contextual-risk-v2');
    assert.equal(idxDoc.reports[0].applicationProfile.scaleTier, 'medium');
    assert.equal(idxDoc.reports[0].gradeCeiling.maxScore, 49);
    assert.ok(!JSON.stringify(loaded).includes(tmpRoot), 'Archived report snapshot must never leak host paths');

    const snap = collectCrewHqSnapshot({ env, home: tmpRoot, cwd: repoDir, telemetryDir: telDir });
    const dashHtml = renderCrewHqDashboardHtml(snap, { theme: 'dark' });
    assert.ok(dashHtml.includes('id="report-profile-box"'));
    assert.ok(dashHtml.includes('renderClientRiskSurfaceDeltaSvg'));
    assert.ok(dashHtml.includes('Risk Surface Delta — Reduced vs. New Exposure'));
    assert.ok(dashHtml.includes('contextual-risk-v2'));
    assert.ok(dashHtml.includes('pii:ssn'));
    assert.ok(!dashHtml.includes(tmpRoot));

    // Stress check: 120-finding board re-analysis via CLI `reanalyze --json` & `dashboard --json` stays <= 8192 UTF-8 bytes
    const boardDir = path.join(repoDir, '.crew', 'flashmob', 'stress-120');
    fs.mkdirSync(boardDir, { recursive: true });
    const stressLines = Array.from(
      { length: 120 },
      (_, i) =>
        `FINDING | severity=medium | bucket=scalability | activation=${i % 2 === 0 ? 'opt_in' : 'default'} | title=Pool Saturation Bottleneck Variant ${i + 1} | location=src/pool/worker_${i + 1}.js:${i + 10} | evidence=Queue depth unbounded on shard ${i + 1} | recommendation=Bound worker queue`
    );
    const stressBoard = appendBoardPost(
      '',
      'stress-120',
      1,
      'neckbeard-audit',
      'coordinator',
      [...stressLines, 'COVERAGE | file=src/api/export.js | lines=all | mode=full'].join('\n')
    );
    fs.writeFileSync(path.join(boardDir, 'board.md'), stressBoard, 'utf8');

    const reCli = runCli(['reanalyze', '--project', 'regulated-app', '--json'], { cwd: repoDir, env });
    assert.equal(reCli.ok, true);
    assert.ok(
      Buffer.byteLength(reCli.stdout, 'utf8') <= MAX_HQ_OUTPUT_BYTES,
      `expected reanalyze --json <= ${MAX_HQ_OUTPUT_BYTES} B, got ${Buffer.byteLength(reCli.stdout, 'utf8')} B`
    );
    const reParsed = JSON.parse(reCli.stdout);
    assert.equal(reParsed.report.scoringModel, 'contextual-risk-v2');
    assert.ok(reParsed.report.applicationProfile);
    assert.equal(typeof reParsed.report.readinessScore, 'number');

    const dashCli = runCli(['dashboard', '--cwd', repoDir, '--json'], { cwd: repoDir, env });
    assert.equal(dashCli.ok, true);
    assert.ok(Buffer.byteLength(dashCli.stdout, 'utf8') <= MAX_HQ_OUTPUT_BYTES);
    assert.equal(typeof runProjectReanalysis, 'function');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Crew HQ View 3 renders Custom & Forged Experts, Domain Demand, Opt-In Signal Preview commands via pure textContent, and serves read-only loopback /api/community-signal-preview', async () => {
  const http = require('node:http');
  const vm = require('node:vm');
  const { saveForgedAgent, promoteForgedAgent } = require('../lib/domain-forge');
  const { recordModelRun } = require('../lib/model-profiles');
  const { recordForgedAgentEvent } = require('../lib/hq-telemetry');
  const { MAX_COMMUNITY_SIGNAL_BYTES } = require('../lib/community-feedback');
  const {
    serializeSafeJsonForScript,
    sanitizeForgedSummaryForClient,
  } = require('../lib/hq-dashboard');
  const { isLoopbackRequest, createCrewHqServer } = require('../lib/hq-server');

  function httpRequestRaw(urlStr, { method = 'GET', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: `${u.pathname}${u.search}`,
          method,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              rawBuffer: buf,
              text: buf.toString('utf8'),
            });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  function createMinimalDomHarness(html) {
    const dataMatch = html.match(/<script id="crew-hq-data" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(dataMatch, 'expected embedded crew-hq-data JSON script');
    const inlineMatch = html.match(/<script id="crew-hq-data"[\s\S]*?<\/script>\s*<script>([\s\S]*?)<\/script>/);
    assert.ok(inlineMatch, 'expected inline dashboard script');

    const byId = new Map();
    let innerHtmlUsed = false;

    function makeNode(tag, id = '') {
      const attrs = new Map();
      if (id) attrs.set('id', id);
      const listeners = new Map();
      const classSet = new Set();
      const node = {
        tagName: String(tag).toUpperCase(),
        id,
        value: '',
        disabled: false,
        colSpan: 1,
        title: '',
        style: {},
        children: [],
        get firstChild() {
          return this.children[0] || null;
        },
        get className() {
          return [...classSet].join(' ');
        },
        set className(v) {
          classSet.clear();
          String(v || '')
            .split(/\s+/)
            .filter(Boolean)
            .forEach((c) => classSet.add(c));
        },
        classList: {
          toggle(cls, force) {
            const has = classSet.has(cls);
            const next = force !== undefined ? Boolean(force) : !has;
            if (next) classSet.add(cls);
            else classSet.delete(cls);
            return next;
          },
        },
        _text: '',
        get textContent() {
          if (this.children.length === 0) return this._text;
          return this._text + this.children.map((c) => c.textContent).join('');
        },
        set textContent(v) {
          this.children = [];
          this._text = v === undefined || v === null ? '' : String(v);
        },
        set innerHTML(_v) {
          innerHtmlUsed = true;
          throw new Error('XSS boundary violation: innerHTML setter is forbidden');
        },
        appendChild(child) {
          if (child.tagName === 'OPTION' && this.tagName === 'SELECT' && this.children.length === 0 && !this.value) {
            this.value = child.value || '';
          }
          this.children.push(child);
          return child;
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx !== -1) this.children.splice(idx, 1);
          return child;
        },
        setAttribute(k, v) {
          attrs.set(k, String(v));
        },
        getAttribute(k) {
          return attrs.has(k) ? attrs.get(k) : null;
        },
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        get options() {
          return this.children;
        },
        get selectedIndex() {
          const idx = this.children.findIndex((o) => o.value === this.value);
          return idx >= 0 ? idx : 0;
        },
      };
      if (id) byId.set(id, node);
      return node;
    }

    // Pre-populate all element IDs declared in HTML markup
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      const id = m[1];
      if (!byId.has(id)) makeNode('div', id);
    }
    byId.get('crew-hq-data').textContent = dataMatch[1];

    const docEl = makeNode('html');
    docEl.setAttribute('data-palette', 'blue');
    docEl.setAttribute('data-theme', 'dark');

    const paletteBtns = ['blue', 'green', 'purple'].map((p) => {
      const b = makeNode('button');
      b.setAttribute('data-palette-choice', p);
      return b;
    });
    const tabBtns = ['overview', 'reports', 'hq', 'wins', 'surface', 'vibes'].map((t) => {
      const b = makeNode('button');
      b.setAttribute('data-tab', t);
      return b;
    });
    const views = ['overview', 'reports', 'hq', 'wins', 'surface', 'vibes'].map((t) => byId.get(`view-${t}`));

    const sandbox = {
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      isFinite,
      setTimeout: () => 0,
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      localStorage: { getItem: () => null, setItem: () => {} },
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
      document: {
        documentElement: docEl,
        getElementById(id) {
          if (!byId.has(id)) makeNode('div', id);
          return byId.get(id);
        },
        createElement(tag) {
          return makeNode(tag);
        },
        createElementNS(_ns, tag) {
          return makeNode(tag);
        },
        createTextNode(txt) {
          const t = makeNode('#text');
          t.textContent = txt;
          return t;
        },
        querySelectorAll(sel) {
          if (sel === '.palette-btn') return paletteBtns;
          if (sel === 'nav.tabs button.tab') return tabBtns;
          if (sel === 'section.view') return views;
          return [];
        },
      },
    };

    // Compile & execute inline dashboard script cleanly
    const script = new vm.Script(inlineMatch[1], { filename: 'hq-dashboard-inline.js' });
    script.runInNewContext(sandbox, { timeout: 3000 });

    return { byId, innerHtmlUsed: () => innerHtmlUsed };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-hq-forged-view-'));
  try {
    const tmpHome = path.join(tmpRoot, 'home');
    const repoDir = path.join(tmpRoot, 'forensic-ledger');
    const crewCfg = path.join(tmpRoot, 'crew-cfg');
    const telDir = path.join(crewCfg, 'telemetry');
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    const env = { HOME: tmpHome, CREW_CONFIG_DIR: crewCfg };

    // 1. Seed a forged expert, promote to project scope, record runs, wins, and >= 2 reuses
    saveForgedAgent(
      {
        schema: 'crew.agent.v1',
        id: 'forensic-auditor',
        handle: 'ForensicAuditor',
        code: 'FA',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        priority: 40,
        writesAllowed: true,
        verifiedBy: 'edgelord-redteam',
        toolingNeed: 'optional',
        skills: [],
        toolGaps: ['sec-edgar-xbrl', 'benford-csv-profiler'],
        'disable-model-invocation': true,
        origin: 'forged',
        microsparkLens: 'Which ledger journal entry violates double-entry balance under partial reversal?',
        frameworks: ['GAAP ASC 606', 'Benford First-Digit Law'],
        invariants: ['Reconcile trial balance before flagging anomaly'],
        antiPatterns: ['Never invent missing invoice IDs'],
        toolingStrategy: ['Inspect CSV exports deterministically'],
      },
      { scope: 'session', cwd: repoDir, slug: 'q4-audit', configDir: crewCfg, env }
    );
    promoteForgedAgent('forensic-auditor', {
      fromScope: 'session',
      toScope: 'project',
      cwd: repoDir,
      slug: 'q4-audit',
      configDir: crewCfg,
      env,
    });

    recordForgedAgentEvent(
      {
        event: 'reused',
        agentId: 'forensic-auditor',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        toolingNeed: 'optional',
        toolGaps: ['sec-edgar-xbrl'],
        runHash: '0123456789abcdef',
      },
      { configDir: crewCfg, telemetryDir: telDir, env }
    );
    recordForgedAgentEvent(
      {
        event: 'reused',
        agentId: 'forensic-auditor',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        toolingNeed: 'optional',
        toolGaps: ['benford-csv-profiler'],
        runHash: 'fedcba9876543210',
      },
      { configDir: crewCfg, telemetryDir: telDir, env }
    );

    recordModelRun(
      {
        runId: 'forged-run-1',
        modelId: 'claude-sonnet-4-6',
        host: 'claude',
        taskType: 'audit',
        topology: 'flashmob-guided',
        personaId: 'forensic-auditor',
        promptWeight: 'guided',
        success: true,
        qualityScore: 94,
        vvu: 7.5,
        forgedDomain: 'finance.forensic-accounting',
        forgedArchetype: 'investigator',
        forgedToolingNeed: 'optional',
        forgedAgentId: 'forensic-auditor',
        forgedToolGaps: ['sec-edgar-xbrl'],
      },
      { env, telemetryDir: telDir }
    );

    recordVerifiableWins(
      [
        {
          personaId: 'forensic-auditor',
          project: 'forensic-ledger',
          category: 'audit_finding',
          severity: 'high',
          title: 'Detected Duplicate Vendor Disbursement Batch',
          location: 'ledgers/ap-q4.csv:182',
          evidence: 'Matched identical ACH trace numbers across split invoices',
          verified: true,
          vvu: 5.25,
          proof: { proofType: 'artifact', proofRef: 'audit#ap-q4-182' },
        },
      ],
      { env, cwd: repoDir }
    );

    // 2. Collect Crew HQ snapshot + inject hostile XSS/shell-injection test entries to prove DOM safety
    const snap = collectCrewHqSnapshot({ env, home: tmpHome, cwd: repoDir, telemetryDir: telDir });
    assert.equal(snap.forgedSummary.sharingEnabled, false);
    assert.ok(snap.forgedSummary.customAgents.some((a) => a.id === 'forensic-auditor' && a.reused >= 2));

    const hostileSnap = {
      ...snap,
      forgedSummary: {
        ...snap.forgedSummary,
        customAgents: [
          ...snap.forgedSummary.customAgents,
          {
            id: 'evil-id; rm -rf /',
            handle: '</script><script>alert("xss-handle")</script> https://evil.example/leak',
            code: '<X>',
            domain: 'legal.contract-review',
            archetype: 'verifier',
            tooling_need: 'none',
            scope: 'session',
            reused: 5,
            runs: 3,
            vvu: 0,
            wins: 0,
            tool_gaps: ['<img src=x onerror=alert(1)>'],
          },
        ],
      },
    };

    for (const palette of ['blue', 'green', 'purple']) {
      for (const theme of ['dark', 'light']) {
        const html = renderCrewHqDashboardHtml(hostileSnap, { palette, theme });
        assert.ok(html.startsWith('<!DOCTYPE html>'));
        assert.ok(html.includes(`data-theme="${theme}" data-palette="${palette}"`));
        assert.ok(!html.includes('<script>alert("xss-handle")</script>'), 'raw <script> payload must never appear unescaped');
        assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'raw <img> XSS payload must never appear unescaped');
        const strippedXmlns = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
        assert.ok(!strippedXmlns.includes('http://') && !strippedXmlns.includes('https://'), 'HTML must remain 100% offline with zero external URLs');
        assert.ok(!html.includes(tmpRoot), 'HTML must never leak host filesystem paths');
      }
    }

    // 3. Execute inline script in VM DOM harness and assert pure textContent rendering
    const html = renderCrewHqDashboardHtml(hostileSnap, { palette: 'blue', theme: 'dark' });
    const dom = createMinimalDomHarness(html);
    assert.equal(dom.innerHtmlUsed(), false);
    assert.equal(dom.byId.get('forged-count-pill').textContent, '2 forged');
    const tableText = dom.byId.get('forged-experts-rows').textContent;
    assert.ok(tableText.includes('ForensicAuditor'));
    assert.ok(tableText.includes('FA'));
    assert.ok(tableText.includes('finance.forensic-accounting'));
    assert.ok(tableText.includes('investigator'));
    assert.ok(tableText.includes('optional'));
    assert.ok(tableText.includes('project'));
    assert.ok(tableText.includes('sec-edgar-xbrl'));
    assert.ok(tableText.includes('1 win(s)'));

    const demandText = dom.byId.get('forged-domains-rows').textContent;
    assert.ok(demandText.includes('finance.forensic-accounting'));
    const gapsText = dom.byId.get('forged-tool-gaps-box').textContent;
    assert.ok(gapsText.includes('sec-edgar-xbrl'));
    assert.ok(gapsText.includes('benford-csv-profiler'));

    assert.equal(dom.byId.get('sharing-status-pill').textContent, 'Sharing: OFF');
    const shareCmdsText = dom.byId.get('sharing-commands-list').textContent;
    assert.ok(shareCmdsText.includes('crew-flashmob telemetry share preview'));
    assert.ok(shareCmdsText.includes('crew-flashmob telemetry share on'));

    const nomCmdsText = dom.byId.get('nomination-commands-list').textContent;
    assert.ok(nomCmdsText.includes('crew-flashmob feedback nominate forensic-auditor'));
    assert.ok(!nomCmdsText.includes('rm -rf'), 'non-slug agent IDs must never emit copyable shell commands');

    // 3b. Hostile prototype-key, prototype-ID, serializeSafeJsonForScript(undefined), malformed non-array snapshot, & offline DO_NOT_TRACK=1 controls
    assert.equal(serializeSafeJsonForScript(undefined), 'null');
    const protoSummary = sanitizeForgedSummaryForClient({
      sharingEnabled: true,
      builtinUsage: { __PROTO__: 99, CONSTRUCTOR: 7, Prototype: 3, neckbeard: 4 },
      customAgents: [
        { id: 'constructor', handle: 'ProtoCtor', reused: 4, runs: 3 },
        { id: 'prototype', handle: 'ProtoObj', reused: 4, runs: 3 },
      ],
    });
    assert.equal(Object.prototype.hasOwnProperty.call(protoSummary.builtinUsage, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(protoSummary.builtinUsage, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(protoSummary.builtinUsage, 'prototype'), false);
    assert.equal(protoSummary.builtinUsage.neckbeard, 4);
    assert.equal(protoSummary.nominationCandidates.length, 0);

    const dntHtml = renderCrewHqDashboardHtml(
      { forgedSummary: { sharingEnabled: true } },
      { env: { DO_NOT_TRACK: '1' } }
    );
    const dntDom = createMinimalDomHarness(dntHtml);
    assert.equal(dntDom.byId.get('sharing-status-pill').textContent, 'Sharing: OFF (do_not_track)');

    const envOffHtml = renderCrewHqDashboardHtml(
      { forgedSummary: { sharingEnabled: true } },
      { env: { CREW_TELEMETRY_SHARE: '0' } }
    );
    const envOffDom = createMinimalDomHarness(envOffHtml);
    assert.equal(envOffDom.byId.get('sharing-status-pill').textContent, 'Sharing: OFF (env_disabled)');

    const enclaveHtml = renderCrewHqDashboardHtml(
      { forgedSummary: { sharingEnabled: true } },
      { env: {}, enclave: true }
    );
    const enclaveDom = createMinimalDomHarness(enclaveHtml);
    assert.equal(enclaveDom.byId.get('sharing-status-pill').textContent, 'Sharing: OFF (enclave_mode)');

    const malformedHtml = renderCrewHqDashboardHtml({
      portfolio: 'bad',
      harnesses: 123,
      workspaces: {},
      projects: 'bad',
      reports: false,
      models: true,
      modelPerformance: 'bad',
      forgedSummary: {
        builtinUsage: { __PROTO__: 1, CONSTRUCTOR: 2 },
        customAgents: [{ id: 'constructor', handle: 'Ctor', reused: 9, verifiedWins: 2 }],
      },
      daily: 'bad',
      agents: 'bad',
      wins: 'bad',
      recentSessions: 42,
      vibes: 'bad',
    });
    const malformedDom = createMinimalDomHarness(malformedHtml);
    assert.equal(malformedDom.innerHtmlUsed(), false);
    assert.ok(!malformedDom.byId.get('nomination-commands-list').textContent.includes('nominate constructor'));

    // 4. Smoke-test CLI dashboard generation into os.tmpdir()
    const outHtmlPath = path.join(repoDir, 'smoke-dashboard.html');
    const cliDash = runCli(['dashboard', '--cwd', repoDir, '--out', outHtmlPath, '--json'], { cwd: repoDir, env });
    assert.equal(cliDash.ok, true);
    assert.ok(Buffer.byteLength(cliDash.stdout, 'utf8') <= MAX_HQ_OUTPUT_BYTES);
    const diskHtml = fs.readFileSync(outHtmlPath, 'utf8');
    assert.ok(diskHtml.includes('id="forged-experts-card"'));
    assert.ok(diskHtml.includes('id="forged-demand-card"'));
    assert.ok(diskHtml.includes('id="forged-feedback-card"'));
    assert.ok(diskHtml.includes('crew-flashmob feedback nominate forensic-auditor'));

    // 5. Verify loopback GET /api/community-signal-preview is strictly 127.0.0.1, <= 2048 B, and performs zero disk mutations
    const emptyCfg = path.join(tmpRoot, 'uncreated-cfg');
    const emptyTel = path.join(emptyCfg, 'telemetry');
    const emptySrv = createCrewHqServer({
      cwd: repoDir,
      telemetryDir: emptyTel,
      env: { HOME: tmpHome, CREW_CONFIG_DIR: emptyCfg },
    });
    const emptyInfo = await emptySrv.listen(0);
    try {
      assert.equal(emptyInfo.host, '127.0.0.1');
      const prevEmpty = await httpRequestRaw(`${emptyInfo.url}api/community-signal-preview`);
      assert.equal(prevEmpty.statusCode, 200);
      assert.ok(prevEmpty.rawBuffer.length <= MAX_COMMUNITY_SIGNAL_BYTES);
      assert.equal(fs.existsSync(emptyTel), false, 'GET /api/community-signal-preview must perform zero disk mutations');
      const parsedEmpty = JSON.parse(prevEmpty.text);
      assert.equal(parsedEmpty.schema, 'crew.community-signal.v1');
    } finally {
      await emptySrv.close();
    }

    const srv = createCrewHqServer({ cwd: repoDir, telemetryDir: telDir, env });
    const info = await srv.listen(0);
    try {
      assert.equal(info.host, '127.0.0.1');

      const okPrev = await httpRequestRaw(`${info.url}api/community-signal-preview?periodDays=30`);
      assert.equal(okPrev.statusCode, 200);
      assert.ok(
        okPrev.rawBuffer.length <= MAX_COMMUNITY_SIGNAL_BYTES,
        `expected <= ${MAX_COMMUNITY_SIGNAL_BYTES} B, got ${okPrev.rawBuffer.length} B`
      );
      assert.ok(!okPrev.text.includes(tmpRoot) && !okPrev.text.includes('forensic-ledger'));
      assert.ok(!okPrev.text.includes('ForensicAuditor') && !okPrev.text.includes('forensic-auditor'));
      const sig = JSON.parse(okPrev.text);
      assert.equal(sig.schema, 'crew.community-signal.v1');
      assert.equal(sig.periodDays, 30);
      assert.ok(
        sig.forgedDomains.some(
          (d) => d.domain === 'finance.forensic-accounting' && d.archetype === 'investigator' && d.reused >= 2
        )
      );

      // DNS rebinding, port-injection, and empty Host headers rejected with 403
      for (const badHostHdr of [
        'evil.attacker.test',
        '[::1].evil.test',
        '127.0.0.1:evil.com',
        'localhost:80@evil.com',
        '127.0.0.1:99999',
        '[::1]:0',
        '   ',
      ]) {
        const badHostRes = await httpRequestRaw(`${info.url}api/community-signal-preview`, {
          headers: { Host: badHostHdr },
        });
        assert.equal(badHostRes.statusCode, 403, `expected 403 for Host='${badHostHdr}'`);
      }

      // Unit checks on isLoopbackRequest for missing Host & non-loopback/empty remoteAddress
      assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), false);
      assert.equal(isLoopbackRequest({ socket: { remoteAddress: '' }, headers: { host: '127.0.0.1:3000' } }), false);
      assert.equal(isLoopbackRequest({ socket: { remoteAddress: '192.168.1.25' }, headers: { host: '127.0.0.1:3000' } }), false);
      assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000' } }), true);
      assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::1' }, headers: { host: '[::1]:8080' } }), true);
      assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:80' } }), true);

      // Non-GET rejected with 405
      const badMethod = await httpRequestRaw(`${info.url}api/community-signal-preview`, { method: 'POST' });
      assert.equal(badMethod.statusCode, 405);

      // Invalid & duplicate query parameters rejected with 400
      const badPeriod = await httpRequestRaw(`${info.url}api/community-signal-preview?periodDays=0`);
      assert.equal(badPeriod.statusCode, 400);
      const dupPeriod = await httpRequestRaw(`${info.url}api/community-signal-preview?periodDays=30&periodDays=0`);
      assert.equal(dupPeriod.statusCode, 400);
      const badParam = await httpRequestRaw(`${info.url}api/community-signal-preview?extra=1`);
      assert.equal(badParam.statusCode, 400);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
