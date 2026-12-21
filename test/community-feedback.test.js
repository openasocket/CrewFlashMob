'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  scaffoldForgedAgentsFromTopicCheck,
  promoteForgedAgent,
  tweakForgedAgent,
  proposeAgentEvolutionFromLessons,
  deleteCustomAgent,
} = require('../lib/domain-forge');
const {
  recordModelRun,
  listModelRuns,
} = require('../lib/model-profiles');
const {
  FORGED_EVENTS_FILENAME,
  readForgedAgentEvents,
  collectCrewHqSnapshot,
  recordLiveFlashmobFromBoard,
} = require('../lib/hq-telemetry');
const {
  TELEMETRY_SHARING_SCHEMA,
  COMMUNITY_SIGNAL_SCHEMA,
  MAX_FORGE_OUTPUT_BYTES,
  MAX_COMMUNITY_SIGNAL_BYTES,
  readTelemetrySharingConfig,
  setTelemetrySharingEnabled,
  isTelemetrySharingBlocked,
  serializeAllowlistedCommunitySignal,
  buildAnonymizedCommunitySignal,
  sendCommunitySignal,
  buildDomainNomination,
  capFeedbackOutput,
} = require('../lib/community-feedback');
const { recordLessons } = require('../lib/lessons-store');
const {
  renderCrewHqDashboardHtml,
  sanitizeForgedSummaryForClient,
} = require('../lib/hq-dashboard');
const { createCrewHqServer } = require('../lib/hq-server');
const { runCli } = require('../bin/crew-flashmob');

let nodeSqlite = null;
try {
  const mod = require('node:sqlite');
  if (mod && typeof mod.DatabaseSync === 'function') nodeSqlite = mod;
} catch {
  nodeSqlite = null;
}

function createHermeticFeedbackEnv(t, prefix = 'cfm-comm-feedback-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(root, 'ConfidentialClientLedgerRepo');
  const cfgDir = path.join(root, 'crew-cfg');
  const telDir = path.join(cfgDir, 'telemetry');
  const homeDir = path.join(root, 'isolated-home');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(telDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    CREW_CONFIG_DIR: cfgDir,
  };
  return { root, repoDir, cfgDir, telDir, homeDir, env };
}

function executeDashboardDom(html) {
  let innerHtmlInvoked = false;
  const byId = new Map();

  function makeNode(tag) {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      className: '',
      colSpan: 1,
      style: {},
      dataset: {},
      attributes: new Map(),
      children: [],
      _text: '',
      get firstChild() {
        return this.children[0] || null;
      },
      get textContent() {
        if (this.children.length === 0) return this._text;
        return this._text + this.children.map((c) => c.textContent).join(' ');
      },
      set textContent(val) {
        this._text = String(val ?? '');
        this.children = [];
      },
      appendChild(child) {
        if (child) {
          this.children.push(child);
          if (child.id) byId.set(child.id, child);
        }
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(k, v) {
        this.attributes.set(String(k), String(v));
        if (k === 'id') {
          this.id = String(v);
          byId.set(this.id, this);
        }
      },
      getAttribute(k) {
        return this.attributes.get(String(k)) || null;
      },
      addEventListener() {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      querySelector: () => makeNode('div'),
      querySelectorAll: () => [],
    };
    Object.defineProperty(node, 'innerHTML', {
      get() {
        return '';
      },
      set() {
        innerHtmlInvoked = true;
        throw new Error('Forbidden innerHTML assignment in Crew HQ dashboard');
      },
    });
    return node;
  }

  const idRe = /\bid="([^"]+)"/g;
  let idMatch;
  while ((idMatch = idRe.exec(html)) !== null) {
    const el = makeNode('div');
    el.id = idMatch[1];
    byId.set(el.id, el);
  }
  const dataTagMatch = html.match(/<script id="crew-hq-data" type="application\/json">([\s\S]*?)<\/script>/);
  if (dataTagMatch && byId.has('crew-hq-data')) {
    byId.get('crew-hq-data').textContent = dataTagMatch[1];
  }

  const scriptOpen = html.indexOf('<script>');
  const scriptClose = html.lastIndexOf('</script>');
  assert.ok(scriptOpen > 0 && scriptClose > scriptOpen, 'expected inline <script> block in dashboard HTML');
  const scriptCode = html.slice(scriptOpen + '<script>'.length, scriptClose);

  const docEl = makeNode('html');
  const sandbox = {
    window: { location: { protocol: 'file:', hash: '' }, addEventListener() {} },
    document: {
      documentElement: docEl,
      body: makeNode('body'),
      getElementById(id) {
        if (!byId.has(id)) {
          const fallback = makeNode('div');
          fallback.id = id;
          byId.set(id, fallback);
        }
        return byId.get(id);
      },
      createElement: (tName) => makeNode(tName),
      createElementNS: (_ns, tName) => makeNode(tName),
      createTextNode: (txt) => ({ tagName: '#text', textContent: String(txt ?? ''), children: [] }),
      querySelector: () => makeNode('div'),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    getComputedStyle: () => ({ getPropertyValue: () => '#38bdf8' }),
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    isFinite,
    parseFloat,
    parseInt,
    console,
  };
  vm.runInNewContext(scriptCode, sandbox, { timeout: 5000 });
  return { byId, innerHtmlInvoked };
}

function httpGetBuffer(urlStr) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ statusCode: res.statusCode, buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
  });
}

test('1. legacy model_runs SQLite migration adds all 5 forged_* columns idempotently with zero data loss', (t) => {
  const { telDir, env } = createHermeticFeedbackEnv(t, 'cfm-cf-sqlite-');

  if (nodeSqlite) {
    const sqlitePath = path.join(telDir, 'crew-hq.sqlite');
    const db = new nodeSqlite.DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE model_runs (
        run_id TEXT PRIMARY KEY NOT NULL,
        recorded_at TEXT NOT NULL,
        model_id TEXT NOT NULL,
        model_family TEXT NOT NULL,
        model_version TEXT NOT NULL,
        provider TEXT NOT NULL,
        tier TEXT NOT NULL,
        harness TEXT NOT NULL,
        task_type TEXT NOT NULL,
        topology TEXT NOT NULL,
        prompt_weight TEXT NOT NULL,
        slice_count INTEGER NOT NULL,
        success INTEGER NOT NULL,
        first_pass INTEGER NOT NULL,
        score REAL NOT NULL,
        checks_passed INTEGER NOT NULL,
        checks_total INTEGER NOT NULL,
        vvu REAL NOT NULL,
        retries INTEGER NOT NULL,
        rejections INTEGER NOT NULL,
        wall_clock_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        notes TEXT NOT NULL
      );
    `);
    db.prepare(`INSERT INTO model_runs VALUES (${Array(26).fill('?').join(', ')})`).run(
      'legacy-run-001',
      '2026-12-20T08:00:00Z',
      'claude-sonnet-4-6',
      'claude-sonnet',
      '4.6',
      'anthropic',
      'frontier',
      'antigravity',
      'single-slice-bugfix',
      'single-freehand',
      'lean',
      1,
      1,
      1,
      100,
      4,
      4,
      1.8,
      0,
      0,
      6200,
      3200,
      800,
      2000,
      0.03,
      'source=legacy persona=neckbeard'
    );
    db.close();
  }

  // Run migration twice via recordModelRun + listModelRuns to confirm idempotency
  const rec1 = recordModelRun(
    {
      runId: 'forged-run-001',
      modelId: 'claude-sonnet-4-6',
      harness: 'antigravity',
      topology: 'flashmob-lean',
      success: true,
      outcome: 'passed',
      personaId: 'forensic-auditor',
      forgedDomain: 'finance.forensic-accounting',
      forgedArchetype: 'investigator',
      forgedToolingNeed: 'optional',
      forgedAgentId: 'forensic-auditor',
      forgedToolGaps: ['ledger-csv-reconciler', 'benford-profiler'],
    },
    { env }
  );
  assert.equal(rec1.ok, true);

  const rec2 = recordModelRun(
    {
      runId: 'forged-run-002',
      modelId: 'claude-sonnet-4-6',
      harness: 'antigravity',
      topology: 'single-freehand',
      success: true,
      outcome: 'passed',
      personaId: 'cfo-strategist',
      forgedDomain: 'finance.cfo-fpa',
      forgedArchetype: 'strategist',
      forgedToolingNeed: 'none',
      forgedAgentId: 'cfo-strategist',
      forgedToolGaps: [],
    },
    { env }
  );
  assert.equal(rec2.ok, true);

  const listed = listModelRuns({ env }).runs;
  const forgedRow = listed.find((r) => r.runId === 'forged-run-001');
  assert.ok(forgedRow);
  assert.equal(forgedRow.forgedDomain, 'finance.forensic-accounting');
  assert.equal(forgedRow.forgedArchetype, 'investigator');
  assert.equal(forgedRow.forgedToolingNeed, 'optional');
  assert.equal(forgedRow.forgedAgentId, 'forensic-auditor');
  assert.deepEqual(forgedRow.forgedToolGaps, ['ledger-csv-reconciler', 'benford-profiler']);

  if (nodeSqlite) {
    const legacyRow = listed.find((r) => r.runId === 'legacy-run-001');
    assert.ok(legacyRow, 'pre-existing legacy row must survive migration intact');
    assert.equal(legacyRow.forgedDomain, null);
    assert.equal(legacyRow.forgedArchetype, null);
    assert.equal(legacyRow.forgedToolingNeed, null);
    assert.equal(legacyRow.forgedAgentId, null);
    assert.equal(legacyRow.forgedToolGaps, null);

    const dbCheck = new nodeSqlite.DatabaseSync(path.join(telDir, 'crew-hq.sqlite'), { readOnly: true });
    const cols = new Set(dbCheck.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name));
    dbCheck.close();
    for (const col of [
      'forged_domain',
      'forged_archetype',
      'forged_tooling_need',
      'forged_agent_id',
      'forged_tool_gaps',
    ]) {
      assert.equal(cols.has(col), true, `missing migrated column ${col}`);
    }
  }
});

test('2. local forged-agent lifecycle logging, default-OFF privacy blocks, sanitizer proof, mocked opt-in send, voluntary nomination, and XSS-safe Crew HQ view', async (t) => {
  const { repoDir, cfgDir, telDir, env } = createHermeticFeedbackEnv(t, 'cfm-cf-e2e-');
  const sensitiveHomePath = ['', 'Users', 'secret-corp', 'ledger-q4.xlsx'].join('/');
  const sensitiveEmail = 'controller@secret-corp.com';
  const sensitiveSecret = ['sk', 'live', '99SecretAuditKeyABCDEF123456'].join('_');

  // -------------------------------------------------------------------------
  // Lifecycle logging: forged -> edited -> kept_global -> evolved -> reused >= 2 -> deleted
  // -------------------------------------------------------------------------
  scaffoldForgedAgentsFromTopicCheck(
    {
      schema: 'crew.topic-check.v1',
      domain: 'finance.forensic-accounting',
      subtopics: ['benford-scan', 'cutoff-audit'],
      tooling_need: 'optional',
      fit: 'gap',
      keep_existing: ['propellerhead'],
      forge: [
        {
          id: 'forensic-auditor',
          handle: 'ForensicAuditor',
          code: 'FA',
          archetype: 'investigator',
          writes: true,
          anchor_focus: 'GAAP ASC 606 revenue cutoff and journal trial-balance reconciliation',
          tool_gaps: ['ledger-csv-reconciler'],
        },
        {
          id: 'gaap-reviewer',
          handle: 'GAAPReviewer',
          code: 'GR',
          archetype: 'verifier',
          writes: false,
          anchor_focus: 'Independent read-only GAAP evidentiary review',
        },
      ],
    },
    { cwd: repoDir, slug: 'q1-ledger-run', configDir: cfgDir, env, writeFiles: true }
  );

  // Seed synthetic sensitive strings into custom agent prose to test sanitizer & nomination redaction
  tweakForgedAgent(
    'forensic-auditor',
    {
      addInvariants: [
        `Verify ${sensitiveHomePath} opening balance $7,450,000.00 and USD 320k accrual for ${sensitiveEmail} in ConfidentialClientLedgerRepo with api_key: ${sensitiveSecret}.`,
      ],
    },
    { cwd: repoDir, slug: 'q1-ledger-run', configDir: cfgDir, env }
  );

  promoteForgedAgent('forensic-auditor', {
    fromScope: 'session',
    toScope: 'global',
    cwd: repoDir,
    slug: 'q1-ledger-run',
    configDir: cfgDir,
    env,
  });

  recordLessons(
    {
      category: 'verification',
      personaId: 'forensic-auditor',
      domain: 'finance.forensic-accounting',
      severity: 'high',
      title: 'Cutoff timestamp verification',
      lesson: 'Never sign off Q4 cutoff adjustments without shipping carrier POD timestamps.',
    },
    { cwd: repoDir, configDir: cfgDir, env, scope: 'repo' }
  );
  proposeAgentEvolutionFromLessons('forensic-auditor', {
    cwd: repoDir,
    slug: 'q1-ledger-run',
    configDir: cfgDir,
    env,
    apply: true,
  });

  const buildBoard = (slugName) =>
    [
      `<!-- crew-board:v1 flashmob=${slugName} -->`,
      '<!-- post 1 from=coordinator to=all -->',
      'Roster: @forensic-auditor implement @gaap-reviewer audit',
      '<!-- /post -->',
      '<!-- post 2 from=coordinator to=forensic-auditor -->',
      `DOMAIN CONTRACT ForensicAuditor [forensic-auditor] | finance.forensic-accounting | investigator p=40 | WRITER | tooling=optional | prompt=${sensitiveHomePath}`,
      '<!-- /post -->',
      '<!-- post 3 from=coordinator to=gaap-reviewer -->',
      'DOMAIN CONTRACT GAAPReviewer [gaap-reviewer] | finance.forensic-accounting | verifier p=65 | READ-ONLY | tooling=optional',
      '<!-- /post -->',
      '<!-- post 4 from=forensic-auditor to=coordinator -->',
      'Reconciled all journal vouchers.',
      '<!-- /post -->',
      '<!-- post 5 from=gaap-reviewer to=forensic-auditor -->',
      '[APPROVED] Trial balance and cutoff controls verified.',
      '<!-- /post -->',
      '<!-- /crew-board -->',
    ].join('\n');

  recordLiveFlashmobFromBoard({
    boardText: buildBoard('q1-ledger-run'),
    flashmobSlug: 'q1-ledger-run',
    cwd: repoDir,
    configDir: cfgDir,
    env,
    settleMode: 'audit',
  });
  recordLiveFlashmobFromBoard({
    boardText: buildBoard('q2-ledger-run'),
    flashmobSlug: 'q2-ledger-run',
    cwd: repoDir,
    configDir: cfgDir,
    env,
    settleMode: 'audit',
  });

  deleteCustomAgent('gaap-reviewer', {
    scope: 'session',
    slug: 'q1-ledger-run',
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });

  const eventsPath = path.join(telDir, FORGED_EVENTS_FILENAME);
  assert.equal(fs.existsSync(eventsPath), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(eventsPath).mode & 0o777, 0o600);
  }
  const events = readForgedAgentEvents({ configDir: cfgDir, env });
  const seenEvents = new Set(events.map((e) => e.event));
  for (const kind of ['forged', 'edited', 'kept_global', 'evolved', 'reused', 'deleted']) {
    assert.equal(seenEvents.has(kind), true, `missing lifecycle event ${kind}`);
  }

  const snapshot = collectCrewHqSnapshot({
    cwd: repoDir,
    configDir: cfgDir,
    env,
    skipTranscriptScan: true,
    skipProjectRegister: true,
  });
  assert.ok(snapshot.forgedSummary);
  assert.equal(snapshot.forgedSummary.sharingEnabled, false);
  assert.ok(snapshot.forgedSummary.topDomains.some((d) => d.domain === 'finance.forensic-accounting'));
  assert.ok(
    snapshot.forgedSummary.nominationCandidates.some((c) => c.id === 'forensic-auditor' && c.reused >= 2)
  );

  // -------------------------------------------------------------------------
  // Default-OFF enforcement & DO_NOT_TRACK / CREW_TELEMETRY_SHARE / enclave blocks
  // -------------------------------------------------------------------------
  const statusCli = runCli(['telemetry', 'share', 'status', '--json'], { cwd: repoDir, env });
  assert.equal(statusCli.ok, true);
  assert.ok(Buffer.byteLength(statusCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  const statusJson = JSON.parse(statusCli.stdout);
  assert.equal(statusJson.schema, TELEMETRY_SHARING_SCHEMA);
  assert.equal(statusJson.enabled, false);

  let networkCalls = 0;
  const failIfCalledFetch = async () => {
    networkCalls += 1;
    return { ok: true, status: 200 };
  };

  // Refuses when OFF
  await assert.rejects(
    () => sendCommunitySignal({ configDir: cfgDir, env, fetchImpl: failIfCalledFetch }),
    /opt_in_disabled/i
  );

  // Enable opt-in sharing, then confirm DO_NOT_TRACK=1, CREW_TELEMETRY_SHARE=0, and enclave:true each hard-block
  setTelemetrySharingEnabled(true, { configDir: cfgDir, env });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(telDir, 'sharing.json')).mode & 0o777, 0o600);
  }
  assert.equal(isTelemetrySharingBlocked({ configDir: cfgDir, env: { ...env, DO_NOT_TRACK: '1' } }).blocked, true);
  assert.equal(
    isTelemetrySharingBlocked({ configDir: cfgDir, env: { ...env, CREW_TELEMETRY_SHARE: '0' } }).blocked,
    true
  );
  assert.equal(isTelemetrySharingBlocked({ configDir: cfgDir, env, enclave: true }).blocked, true);

  await assert.rejects(
    () => sendCommunitySignal({ configDir: cfgDir, env: { ...env, DO_NOT_TRACK: '1' }, fetchImpl: failIfCalledFetch }),
    /do_not_track/i
  );
  await assert.rejects(
    () =>
      sendCommunitySignal({
        configDir: cfgDir,
        env: { ...env, CREW_TELEMETRY_SHARE: '0' },
        fetchImpl: failIfCalledFetch,
      }),
    /env_disabled/i
  );
  await assert.rejects(
    () => sendCommunitySignal({ configDir: cfgDir, env, enclave: true, fetchImpl: failIfCalledFetch }),
    /enclave_mode/i
  );
  assert.equal(networkCalls, 0, 'blocked signal paths must execute zero outbound fetch calls');

  // -------------------------------------------------------------------------
  // Sanitizer proof: <= 2048 B and ZERO leaked paths, prompts, emails, secrets, or custom prose
  // -------------------------------------------------------------------------
  const signalObj = buildAnonymizedCommunitySignal({ periodDays: 30, configDir: cfgDir, env });
  const serializedSignalObj = serializeAllowlistedCommunitySignal(signalObj);
  const serializedSignal = serializedSignalObj.json;
  const signalBytes = Buffer.byteLength(serializedSignal, 'utf8');
  assert.equal(signalBytes, serializedSignalObj.byteLength);
  assert.ok(signalBytes > 0 && signalBytes <= MAX_COMMUNITY_SIGNAL_BYTES);
  assert.deepEqual(Object.keys(JSON.parse(serializedSignal)).sort(), [
    'builtinUsage',
    'forgedDomains',
    'host',
    'periodDays',
    'schema',
    'version',
  ]);
  for (const forbidden of [
    '/',
    '\\',
    '@',
    'secret-corp',
    'ledger-q4',
    'ConfidentialClientLedgerRepo',
    sensitiveSecret,
    '7,450,000',
    '320k',
    'forensic-auditor',
    'ForensicAuditor',
    'ASC 606',
  ]) {
    assert.equal(
      serializedSignal.includes(forbidden),
      false,
      `community signal leaked sensitive token: ${forbidden}`
    );
  }
  assert.throws(
    () => serializeAllowlistedCommunitySignal({ ...signalObj, rawPrompt: 'secret ledger' }),
    /Disallowed top-level community signal key/
  );

  const previewCli = runCli(['telemetry', 'share', 'preview', '--json'], { cwd: repoDir, env });
  assert.equal(previewCli.ok, true);
  assert.ok(Buffer.byteLength(previewCli.stdout, 'utf8') <= MAX_COMMUNITY_SIGNAL_BYTES);
  assert.equal(JSON.parse(previewCli.stdout).schema, COMMUNITY_SIGNAL_SCHEMA);

  // -------------------------------------------------------------------------
  // Mocked fetchImpl opt-in `telemetry share send` posts exact preview JSON and updates lastSentUtc
  // -------------------------------------------------------------------------
  let capturedUrl = '';
  let capturedInit = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return { ok: true, status: 202, redirected: false };
  };
  const sendTask = runCli(['telemetry', 'share', 'send', '--json'], {
    cwd: repoDir,
    env,
    fetchImpl: mockFetch,
  });
  const sendRes = await sendTask.asyncTask();
  assert.equal(sendRes.ok, true);
  assert.ok(Buffer.byteLength(sendRes.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  assert.equal(capturedUrl, 'https://thecrewis.here/api/crew-signal');
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.redirect, 'error');
  assert.equal(capturedInit.body, previewCli.stdout.trim());
  const postSendCfg = readTelemetrySharingConfig({ configDir: cfgDir, env });
  assert.ok(typeof postSendCfg.lastSentUtc === 'string' && postSendCfg.lastSentUtc.endsWith('Z'));

  // Turn sharing OFF and verify `feedback nominate <id>` works locally with privacy redaction
  runCli(['telemetry', 'share', 'off', '--json'], { cwd: repoDir, env });
  assert.equal(readTelemetrySharingConfig({ configDir: cfgDir, env }).enabled, false);

  const nomNoTplCli = runCli(['feedback', 'nominate', 'forensic-auditor', '--cwd', repoDir, '--json'], {
    cwd: repoDir,
    env,
  });
  assert.equal(nomNoTplCli.ok, true);
  assert.ok(Buffer.byteLength(nomNoTplCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  const nomNoTpl = JSON.parse(nomNoTplCli.stdout);
  assert.equal(nomNoTpl.sharingEnabled, false);
  assert.equal(nomNoTpl.includeTemplate, false);
  assert.equal(nomNoTpl.redactedTemplate, undefined);
  assert.equal(nomNoTpl.markdown.includes('## Hard Invariants'), false);

  const nomTpl = buildDomainNomination({
    agentId: 'forensic-auditor',
    includeTemplate: true,
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  assert.equal(nomTpl.includeTemplate, true);
  assert.match(nomTpl.redactedTemplate, /## Hard Invariants/);
  for (const redactedTarget of [
    sensitiveHomePath,
    'secret-corp',
    'ledger-q4.xlsx',
    sensitiveEmail,
    sensitiveSecret,
    'ConfidentialClientLedgerRepo',
    '$7,450,000.00',
    '7,450,000',
    '320k',
  ]) {
    assert.equal(
      nomTpl.markdown.includes(redactedTarget),
      false,
      `--include-template nomination leaked sensitive literal: ${redactedTarget}`
    );
  }
  assert.ok(Buffer.byteLength(JSON.stringify(capFeedbackOutput(nomTpl)), 'utf8') <= MAX_FORGE_OUTPUT_BYTES);

  // -------------------------------------------------------------------------
  // Crew HQ dashboard HTML & loopback server XSS / zero-CDN verification
  // -------------------------------------------------------------------------
  const xssSnapshot = {
    ...snapshot,
    forgedSummary: sanitizeForgedSummaryForClient({
      ...snapshot.forgedSummary,
      customAgents: [
        ...snapshot.forgedSummary.customAgents,
        {
          id: 'xss-probe; curl evil.example',
          handle: '</script><script src="https://cdn.evil.example/pwn.js"></script><img src=x onerror=alert(1)>',
          code: '<X>',
          domain: 'finance.forensic-accounting',
          archetype: 'verifier',
          toolingNeed: 'none',
          scope: 'session',
          runs: 2,
          reused: 4,
          verifiedWins: 0,
          toolGaps: ['<svg onload=alert(2)>'],
        },
      ],
    }),
  };

  const html = renderCrewHqDashboardHtml(xssSnapshot, { palette: 'blue', theme: 'dark', env });
  assert.equal(html.includes('<script src='), false, 'dashboard must contain zero external <script src> tags');
  assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
  assert.equal(html.includes('<svg onload=alert(2)>'), false);
  const withoutSvgNs = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
  assert.equal(withoutSvgNs.includes('http://'), false);
  assert.equal(withoutSvgNs.includes('https://'), false);

  const dom = executeDashboardDom(html);
  assert.equal(dom.innerHtmlInvoked, false, 'Crew HQ must render strictly via DOM textContent');
  assert.equal(dom.byId.get('sharing-status-pill').textContent, 'Sharing: OFF');
  assert.match(dom.byId.get('forged-experts-rows').textContent, /ForensicAuditor/);
  assert.match(dom.byId.get('nomination-commands-list').textContent, /crew-flashmob feedback nominate forensic-auditor/);
  assert.equal(dom.byId.get('nomination-commands-list').textContent.includes('curl evil'), false);

  const srv = createCrewHqServer({ cwd: repoDir, telemetryDir: telDir, env });
  const srvInfo = await srv.listen(0);
  try {
    assert.equal(srvInfo.host, '127.0.0.1');
    const resp = await httpGetBuffer(`${srvInfo.url}api/community-signal-preview`);
    assert.equal(resp.statusCode, 200);
    assert.ok(resp.buf.length <= MAX_COMMUNITY_SIGNAL_BYTES);
    assert.equal(resp.text.includes('secret-corp'), false);
    assert.equal(JSON.parse(resp.text).schema, COMMUNITY_SIGNAL_SCHEMA);
  } finally {
    await srv.close();
  }

  // TF-01: symlinked wins.jsonl fails closed in buildAnonymizedCommunitySignal
  if (process.platform !== 'win32') {
    const symTelRoot = path.join(cfgDir, '..', 'sym-wins-cfg');
    const symTelDir = path.join(symTelRoot, 'telemetry');
    fs.mkdirSync(symTelDir, { recursive: true });
    const outsideWins = path.join(cfgDir, '..', 'outside-wins.jsonl');
    fs.writeFileSync(outsideWins, '{}\n', 'utf8');
    fs.symlinkSync(outsideWins, path.join(symTelDir, 'wins.jsonl'));
    assert.throws(
      () => buildAnonymizedCommunitySignal({ configDir: symTelRoot, env: { ...env, CREW_CONFIG_DIR: symTelRoot } }),
      /symlink/i
    );
  }
});
