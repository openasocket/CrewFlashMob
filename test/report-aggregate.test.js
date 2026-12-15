'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendBoardPost, parseBoard } = require('../lib/flashmob');
const { auditBoard } = require('../lib/board-audit');
const {
  CREW_WINS_SCHEMA,
  MAX_REPORT_OUTPUT_BYTES,
  MAX_BASELINE_BYTES,
  BASELINE_VERIFIER_HANDLE,
  BASELINE_CHECK_FORMAT_TEMPLATE,
  EXECUTIVE_BUCKETS,
  ORG_RISK_CATEGORIES,
  COVERAGE_FORMAT_TEMPLATE,
  FINDING_FORMAT_TEMPLATE,
  AUDIT_COVERAGE_FLOOR_INSTRUCTION,
  PROVISIONAL_POSTURE_TAG,
  evaluateRiskSurfaceGrid,
  evaluateRiskSurfaceDeltaGrid,
  buildBaselineRiskSurfaceDelta,
  extractVerifiableAgentWins,
  formatWinsJsonl,
  loadGraphBlastIndex,
  loadBaselineFindings,
  parseBaselineChecks,
  computeBaselineDelta,
  planFullCrewAudit,
  parseFindingsFromBoard,
  buildRepoFileIndex,
  parseAndNormalizeLocation,
  locationsMatchForDedupe,
  findingsMatchForDedupe,
  mergeFindingEntryInto,
  dedupeFindings,
  computeReadinessMetrics,
  aggregateCrewReport,
  capAggregateReport,
  renderMarkdownReport,
} = require('../lib/report-aggregate');
const {
  ensureVisualReportConsistent,
  renderRiskSurfaceDeltaSvg,
  renderExecutiveSvgBundle,
  renderExecutiveMarkdownReport,
  renderExecutiveHtmlReport,
  renderHtmlReport,
} = require('../lib/report-visuals');
const { runCli, formatAggregateReportHuman } = require('../bin/crew-flashmob');

function buildTwoWaveSampleBoards() {
  let b1 = '';
  b1 = appendBoardPost(b1, 'acme-audit-w1', 1, 'coordinator', 'all', 'Wave 1 full-crew read-only audit started.');
  b1 = appendBoardPost(
    b1,
    'acme-audit-w1',
    2,
    'tinfoil-audit',
    'coordinator',
    [
      'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Unauthenticated Admin Export Endpoint | location=src/api/admin.js:42 | evidence=Missing session check before streaming customer CSV | recommendation=Require admin RBAC middleware and audit logging',
      'FINDING | severity=high | bucket=security | likelihood=medium | impact=high | risk=breach | title=Missing CSP Headers on Auth Callback | location=src/server/headers.js:18 | evidence=Inline script execution allowed on OAuth redirect | recommendation=Enforce strict nonce-based Content-Security-Policy',
    ].join('\n')
  );
  b1 = appendBoardPost(
    b1,
    'acme-audit-w1',
    3,
    'edgelord-audit',
    'coordinator',
    // Independently corroborates TinFoil's finding on the same location/topic
    'FINDING | severity=high | bucket=security | likelihood=high | impact=critical | risk=breach | title=Unauthenticated Admin Export Endpoint Bypass | location=src/api/admin.js:42 | evidence=Direct curl GET returned 200 OK with full table dump | recommendation=Fail closed with 401 when session cookie absent'
  );
  b1 = appendBoardPost(
    b1,
    'acme-audit-w1',
    4,
    'redline-audit',
    'coordinator',
    'FINDING | severity=high | bucket=security | likelihood=medium | impact=high | risk=compliance | title=Telemetry SDK Sends PII Without Consent | location=src/analytics/track.ts:88 | evidence=Email hash emitted prior to cookie banner acceptance | recommendation=Gate telemetry init behind explicit opt-in consent state'
  );
  b1 = appendBoardPost(
    b1,
    'acme-audit-w1',
    5,
    'neckbeard-audit',
    'coordinator',
    [
      'FINDING | severity=critical | bucket=scalability | likelihood=high | impact=high | risk=outage | title=Unbounded Regex Backtracking in Search Parser | location=src/search/query.js:114 | evidence=25k char query hangs Node event loop for 12s | recommendation=Replace nested quantifier with linear indexOf tokenizer',
      '```crew-finding',
      JSON.stringify({
        severity: 'medium',
        bucket: 'scalability',
        likelihood: 'medium',
        impact: 'medium',
        risk: 'outage',
        title: 'Missing Connection Pool Timeout on Billing DB',
        location: 'src/db/pool.js:19',
        evidence: 'Default infinite wait queues requests during failover',
        recommendation: 'Set statement_timeout and connectionTimeoutMillis to 5000ms',
      }),
      '```',
    ].join('\n')
  );

  let b2 = '';
  b2 = appendBoardPost(b2, 'acme-audit-w2', 1, 'coordinator', 'all', 'Wave 2 full-crew read-only audit started.');
  b2 = appendBoardPost(
    b2,
    'acme-audit-w2',
    2,
    'hipster-audit',
    'coordinator',
    'FINDING | severity=high | bucket=usability | likelihood=high | impact=high | risk=churn | title=Checkout Primary CTA Hidden Below Fold on Mobile | location=src/ui/Checkout.tsx:210 | evidence=375px viewport requires 2 full scrolls to reach Pay button | recommendation=Pin sticky summary CTA footer on mobile viewports'
  );
  b2 = appendBoardPost(
    b2,
    'acme-audit-w2',
    3,
    'userchamp-audit',
    'coordinator',
    '- [MEDIUM] Opaque 500 Error Screen Drops Support Reference ID — Users see blank error modal with no correlation ID for support triage'
  );
  b2 = appendBoardPost(
    b2,
    'acme-audit-w2',
    4,
    'rainmaker-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=product | likelihood=medium | impact=high | risk=revenue | title=Pricing Page Lacks Enterprise Self-Serve ROI Calculator | location=src/pages/Pricing.tsx:55 | evidence=Prospects drop off before booking demo due to unclear seat tiers | recommendation=Add transparent 3-tier estimator with clear upgrade trigger'
  );

  return { b1, b2 };
}

test('planFullCrewAudit batches all 15 worker personas into <= 8-slice read-only Antigravity 1x waves', () => {
  const full = planFullCrewAudit({ name: 'acme-audit', host: 'antigravity', target: ['src', 'docs'] });
  assert.equal(full.totalAgents, 15);
  assert.equal(full.waveCount, 2);
  assert.equal(full.waves[0].sliceCount, 8);
  assert.equal(full.waves[1].sliceCount, 7);
  assert.equal(full.buckets.length, 4);
  for (const w of full.waves) {
    assert.equal(w.plan.separateWorkingCopies, false);
    for (const m of w.plan.members) {
      if (m.kind === 'worker') {
        assert.equal(m.writes, false);
        assert.equal(m.spawn, 'research');
      }
    }
  }

  // Filtered audit (single bucket) fits in 1 wave
  const secOnly = planFullCrewAudit({ name: 'sec-sweep', host: 'claude', buckets: ['security'] });
  assert.equal(secOnly.waveCount, 1);
  assert.equal(secOnly.totalAgents, 4);
  assert.deepEqual(secOnly.waves[0].personas.sort(), ['cipherpunk', 'edgelord', 'redline', 'tinfoil']);

  assert.throws(() => planFullCrewAudit({ name: 'bad', buckets: ['bogus'] }), /Unknown audit bucket/);
  assert.throws(() => planFullCrewAudit({ name: 'bad', personas: ['bogus'] }), /Unknown worker persona/);
});

test('aggregateCrewReport parses multi-wave boards, attributes sources, deduplicates corroboration, and maps org risks', () => {
  const { b1, b2 } = buildTwoWaveSampleBoards();
  const parsed1 = parseFindingsFromBoard(b1);
  assert.equal(parsed1.findings.length, 6);

  const report = aggregateCrewReport({
    boards: [b1, b2],
    title: 'Acme Platform Full-Crew Executive Audit',
    target: 'acme-web',
  });

  // 9 raw findings across 2 waves -> 8 unique (TinFoil + EdgeLord corroborated on admin export)
  assert.equal(report.rawFindingCount, 9);
  assert.equal(report.deduplicatedCount, 1);
  assert.equal(report.findings.length, 8);
  assert.equal(report.severityCounts.corroborated, 1);
  assert.equal(report.severityCounts.critical, 2);
  assert.equal(report.severityCounts.high, 3);
  assert.equal(report.severityCounts.medium, 3);
  assert.equal(report.buckets.length, EXECUTIVE_BUCKETS.length);
  assert.equal(report.orgRisks.length, ORG_RISK_CATEGORIES.length);

  // Corroborated critical finding should rank #1 with both EdgeLord and TinFoil attributed
  const top = report.findings[0];
  assert.equal(top.id, 'F-01');
  assert.equal(top.corroborated, true);
  assert.equal(top.severity, 'critical');
  assert.deepEqual(top.sources.map((s) => s.displayName), ['EdgeLord', 'TinFoil']);

  // Verify every bucket has accurate counts and source attribution
  const byBucket = Object.fromEntries(report.buckets.map((b) => [b.id, b]));
  assert.equal(byBucket.security.counts.total, 3);
  assert.equal(byBucket.scalability.counts.total, 2);
  assert.equal(byBucket.usability.counts.total, 2);
  assert.equal(byBucket.product.counts.total, 1);
  assert.ok(byBucket.security.sources.includes('TinFoil'));
  assert.ok(byBucket.security.sources.includes('EdgeLord'));
  assert.ok(byBucket.security.sources.includes('RedLine'));

  // Verify org risks captured breach, compliance, outage, churn, revenue
  const byRisk = Object.fromEntries(report.orgRisks.map((r) => [r.id, r]));
  assert.equal(byRisk.breach.counts.total, 2);
  assert.equal(byRisk.compliance.counts.total, 1);
  assert.equal(byRisk.outage.counts.total, 2);
  assert.equal(byRisk.churn.counts.total, 2);
  assert.equal(byRisk.revenue.counts.total, 1);
});

test('executive SVG charts, Markdown, and offline HTML escape untrusted input and render cleanly in light/dark themes', () => {
  let evilBoard = '';
  evilBoard = appendBoardPost(
    evilBoard,
    'xss-test',
    1,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=critical | bucket=security | risk=breach | title=<script>alert(1)</script> & SQLi | location=src/a.js:1 | evidence=<b>raw</b> | recommendation=Escape & parameterize'
  );
  const report = aggregateCrewReport({ boards: [evilBoard], title: 'Audit <script>x</script> & Co' });

  for (const theme of ['light', 'dark']) {
    const svgs = renderExecutiveSvgBundle(report, theme);
    assert.deepEqual(Object.keys(svgs).sort(), [
      'corroboration-matrix.svg',
      'org-risk-map.svg',
      'remediation-roi.svg',
      'risk-matrix.svg',
      'risk-scorecard.svg',
      'risk-surface.svg',
      'source-attribution.svg',
    ]);
    for (const [name, svg] of Object.entries(svgs)) {
      assert.ok(svg.startsWith('<svg '), `${name} missing opening <svg>`);
      assert.ok(svg.endsWith('</svg>'), `${name} missing closing </svg>`);
      assert.ok(!svg.includes('<script>'), `${name} failed to escape <script>`);
      assert.ok(!svg.includes('style="'), `${name} must not use inline style="" attributes`);
      const withoutXmlns = svg.replace('http://www.w3.org/2000/svg', '');
      assert.ok(!withoutXmlns.includes('http://') && !withoutXmlns.includes('https://'), `${name} must not embed external URLs`);
    }
  }

  const html = renderExecutiveHtmlReport(report, { theme: 'light' });
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('TinFoil'));

  const md = renderExecutiveMarkdownReport(report, { assetsRelDir: './charts' });
  assert.ok(md.includes('![Executive Risk Scorecard](./charts/risk-scorecard.svg)'));
  assert.ok(md.includes('**TinFoil**'));
  assert.ok(!md.includes('Built with The Crew'), 'audit reports must not inject Built with The Crew badge');
  assert.ok(!html.includes('Built with The Crew'), 'HTML briefings must not inject Built with The Crew footer');
});

test('CLI audit-plan and report enforce <= 8 KiB JSON cap, write atomic artifacts, and fail closed on symlinks/traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-exec-report-'));
  try {
    const { b1, b2 } = buildTwoWaveSampleBoards();
    const b1Path = path.join(tmpDir, 'w1-board.md');
    const b2Path = path.join(tmpDir, 'w2-board.md');
    fs.writeFileSync(b1Path, b1, 'utf8');
    fs.writeFileSync(b2Path, b2, 'utf8');

    const planRes = runCli(['audit-plan', '--name', 'acme-audit', '--host', 'antigravity', '--json'], { cwd: tmpDir, env: {} });
    assert.equal(planRes.ok, true);
    assert.equal(planRes.data.totalAgents, 15);
    assert.equal(planRes.data.waveCount, 2);

    const repRes = runCli(
      [
        'report',
        '--cwd', tmpDir,
        '--boards', 'w1-board.md,w2-board.md',
        '--title', 'Acme Executive Report',
        '--out', 'exec-report.md',
        '--html', 'exec-briefing.html',
        '--assets-dir', 'exec-charts',
        '--json',
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(repRes.ok, true);
    assert.ok(Buffer.byteLength(repRes.stdout, 'utf8') <= MAX_REPORT_OUTPUT_BYTES);
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-report.md')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-briefing.html')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'risk-scorecard.svg')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'corroboration-matrix.svg')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'risk-surface.svg')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'remediation-roi.svg')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'risk-matrix.svg')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'source-attribution.svg')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'exec-charts', 'org-risk-map.svg')));

    // Path traversal & symlink output fail closed
    assert.throws(
      () => runCli(['report', '--cwd', tmpDir, '--boards', 'w1-board.md', '--out', '../escape.md'], { cwd: tmpDir, env: {} }),
      /path traversal/i
    );
    const symBoard = path.join(tmpDir, 'sym-board.md');
    fs.symlinkSync(b1Path, symBoard);
    assert.throws(
      () => runCli(['report', '--cwd', tmpDir, '--boards', 'sym-board.md'], { cwd: tmpDir, env: {} }),
      /symlink/i
    );

    // 140-finding stress test stays strictly <= 8192 UTF-8 bytes
    let hugeBoard = '';
    const hugeLines = [];
    for (let i = 1; i <= 140; i += 1) {
      hugeLines.push(
        `FINDING | severity=medium | bucket=scalability | risk=outage | title=ModuleAlpha${i} QueueSaturation${i} WorkerPool${i} | location=src/mod_${i}.js:${i} | evidence=Repeated bottleneck ${i} | recommendation=Optimize loop ${i}`
      );
    }
    hugeBoard = appendBoardPost(hugeBoard, 'stress-audit', 1, 'neckbeard-audit', 'coordinator', hugeLines.join('\n'));
    const stressReport = aggregateCrewReport({ boards: [hugeBoard] });
    const capped = capAggregateReport(stressReport, MAX_REPORT_OUTPUT_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_REPORT_OUTPUT_BYTES);
    assert.equal(capped.truncated, true);
    assert.ok(capped.omittedFindings > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('propeller-graph takes precedence over rustygraphify, computes cross-bucket C_f, blast B_f, Gaussian Z(x,y), and remediation ROI', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-graph-surface-'));
  try {
    // 1. Cross-bucket corroboration board: TinFoil (security) + EdgeLord (security) + NeckBeard (scalability)
    // all independently converge on src/api/admin.js:42
    let board = '';
    board = appendBoardPost(
      board,
      'surface-audit',
      1,
      'tinfoil-audit',
      'coordinator',
      'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Unauthenticated Admin Export Endpoint | location=src/api/admin.js:42 | evidence=No RBAC check | recommendation=Add RBAC middleware'
    );
    board = appendBoardPost(
      board,
      'surface-audit',
      2,
      'edgelord-audit',
      'coordinator',
      'FINDING | severity=high | bucket=security | likelihood=high | impact=critical | risk=breach | title=Unauthenticated Admin Export Endpoint Bypass | location=src/api/admin.js:42 | evidence=Curl 200 dump | recommendation=Fail closed 401'
    );
    board = appendBoardPost(
      board,
      'surface-audit',
      3,
      'neckbeard-audit',
      'coordinator',
      'FINDING | severity=high | bucket=scalability | likelihood=high | impact=high | risk=outage | title=Unauthenticated Admin Export Endpoint Unbounded Stream | location=src/api/admin.js:42 | evidence=Full table stream OOMs worker | recommendation=Paginate export stream'
    );
    board = appendBoardPost(
      board,
      'surface-audit',
      4,
      'hipster-audit',
      'coordinator',
      'FINDING | severity=medium | bucket=usability | likelihood=medium | impact=medium | risk=churn | title=Sticky Cart Button Overlap on Mobile | location=src/ui/Cart.tsx:18 | evidence=Overlaps promo field | recommendation=Add bottom safe padding'
    );

    // Baseline (no graph): B_f = 1.0
    const noGraphReport = aggregateCrewReport({ boards: [board], cwd: tmpDir });
    assert.equal(noGraphReport.riskSurface.graph.source, 'none');
    const f1NoGraph = noGraphReport.findings[0];
    assert.equal(f1NoGraph.sources.length, 3);
    assert.equal(f1NoGraph.distinctBuckets, 2);
    assert.equal(f1NoGraph.crossBucketCorroborated, true);
    assert.equal(f1NoGraph.blastMultiplier, 1);
    // C_f = 1 + 0.35*ln(3) + 0.20*(2-1) ≈ 1.585
    const expectedC = Math.round((1 + 0.35 * Math.log(3) + 0.20) * 1000) / 1000;
    assert.equal(f1NoGraph.corroborationMultiplier, expectedC);
    // R_f = 4 * 0.85 * 4 * C_f * 1.0
    const expectedMassNoGraph = Math.round(4 * 0.85 * 4 * (1 + 0.35 * Math.log(3) + 0.20) * 100) / 100;
    assert.equal(f1NoGraph.effectiveRiskMass, expectedMassNoGraph);

    // 2. RustyGraphify fallback when only rustygraphify-out/graph.json exists
    const rustyDir = path.join(tmpDir, 'rustygraphify-out');
    fs.mkdirSync(rustyDir, { recursive: true });
    fs.writeFileSync(
      path.join(rustyDir, 'graph.json'),
      JSON.stringify({
        identity_version: 2,
        nodes: [
          { id: 'v2:src/api/admin.js', source_file: 'src/api/admin.js' },
          { id: 'v2:src/routes/a.js', source_file: 'src/routes/a.js' },
          { id: 'v2:src/routes/b.js', source_file: 'src/routes/b.js' },
          { id: 'v2:src/routes/c.js', source_file: 'src/routes/c.js' },
        ],
        edges: [
          { source: 'v2:src/routes/a.js', target: 'v2:src/api/admin.js', relation: 'imports' },
          { source: 'v2:src/routes/b.js', target: 'v2:src/api/admin.js', relation: 'imports' },
          { source: 'v2:src/routes/c.js', target: 'v2:src/api/admin.js', relation: 'calls' },
        ],
      }),
      'utf8'
    );

    const rustyReport = aggregateCrewReport({ boards: [board], cwd: tmpDir });
    assert.equal(rustyReport.riskSurface.graph.source, 'rustygraphify');
    assert.equal(rustyReport.findings[0].fanIn, 3);
    assert.equal(
      rustyReport.findings[0].blastMultiplier,
      Math.round((1 + 0.15 * Math.log(4)) * 1000) / 1000
    );

    // 3. Bundled 25-language propeller-graph (.propellerhead-graph/graph.json) takes priority over rustygraphify
    const pgDir = path.join(tmpDir, '.propellerhead-graph');
    fs.mkdirSync(pgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pgDir, 'graph.json'),
      JSON.stringify({
        schema: 'propellerhead.code-graph.v1',
        nodes: [
          { id: 'src/api/admin.js', file: 'src/api/admin.js', language: 'javascript', fan_in: 12, fan_out: 2 },
          { id: 'src/ui/Cart.tsx', file: 'src/ui/Cart.tsx', language: 'typescript', fan_in: 1, fan_out: 3 },
        ],
        edges: [
          { from: 'src/app.ts', to: 'src/api/admin.js', relation: 'imports', weight: 1 },
        ],
      }),
      'utf8'
    );

    const pgReport = aggregateCrewReport({ boards: [board], cwd: tmpDir });
    assert.equal(pgReport.riskSurface.graph.source, 'propeller-graph');
    assert.equal(pgReport.riskSurface.graph.matchedFindings, 2);
    assert.equal(pgReport.riskSurface.graph.maxFanIn, 12);
    assert.equal(pgReport.findings[0].fanIn, 12);
    const expectedB = Math.round((1 + 0.15 * Math.log(13)) * 1000) / 1000;
    assert.equal(pgReport.findings[0].blastMultiplier, expectedB);
    assert.ok(pgReport.findings[0].effectiveRiskMass > rustyReport.findings[0].effectiveRiskMass);

    // Gaussian superposition check: two co-located findings sum constructively
    const singleGrid = evaluateRiskSurfaceGrid([{ x: 0, y: 3, mass: 10 }]);
    const doubleGrid = evaluateRiskSurfaceGrid([{ x: 0, y: 3, mass: 10 }, { x: 0, y: 3, mass: 10 }]);
    assert.ok(Math.abs(doubleGrid.maxZ - singleGrid.maxZ * 2) < 0.05);

    // Remediation ROI collapses risk surface and lifts readiness
    const roi = pgReport.riskSurface.remediationRoi;
    assert.equal(roi.topK, 2);
    assert.equal(roi.deltaPercent, 100);
    assert.equal(roi.projectedReadinessScore, 100);
    assert.equal(roi.projectedRiskGrade, 'A');
    assert.equal(roi.envelope.axes.length, 5);

    // Symlinked graph fails closed
    const secretFile = path.join(tmpDir, 'outside.json');
    fs.writeFileSync(secretFile, '{"nodes":[],"edges":[]}', 'utf8');
    const symGraph = path.join(tmpDir, 'sym-graph.json');
    fs.symlinkSync(secretFile, symGraph);
    assert.throws(() => loadGraphBlastIndex({ cwd: tmpDir, graphPath: 'sym-graph.json' }), /symlink/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verifiable agent wins ledger enforces strict proof-first VVUs (unverified = 0 VV), zero double-counting, and atomic --wins-out export', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-wins-ledger-'));
  try {
    let board = '';
    board = appendBoardPost(
      board,
      'hq-audit',
      1,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Missing Session Auth on Billing Export | location=src/billing/export.js:31 | evidence=Direct GET returns 200 with customer PII | recommendation=Require session middleware',
        // Unverified claim (missing evidence) must score strictly 0.00 VV
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Unproven Speculative Header Issue | location=src/headers.js:4',
      ].join('\n')
    );
    board = appendBoardPost(
      board,
      'hq-audit',
      2,
      'neckbeard-audit',
      'coordinator',
      'FINDING | severity=high | bucket=scalability | likelihood=high | impact=high | risk=outage | title=Missing Session Auth on Billing Export Stream | location=src/billing/export.js:31 | evidence=Unbounded stream exhausts worker heap | recommendation=Stream paginated chunks'
    );

    const boardPath = path.join(tmpDir, 'hq-board.md');
    fs.writeFileSync(boardPath, board, 'utf8');

    const report = aggregateCrewReport({
      boards: [boardPath],
      cwd: tmpDir,
      target: '/Users/secret-home/dev/acme-payments',
    });
    const vw = report.verifiableWins;
    assert.equal(vw.schema, CREW_WINS_SCHEMA);
    // Project basename sanitized — never leaks host path
    assert.equal(vw.project, 'acme-payments');
    assert.ok(!JSON.stringify(vw).includes('/Users/secret-home'));

    // 2 verified wins (TinFoil + NeckBeard sharing F-01), 1 unverified quarantined at 0 VV
    assert.equal(vw.verifiedCount, 2);
    assert.equal(vw.unverifiedCount, 1);

    const unverifiedWin = vw.wins.find((w) => w.title.includes('Unproven'));
    assert.equal(unverifiedWin.verified, false);
    assert.equal(unverifiedWin.vvu, 0);

    // Zero double-counting: sum of individual win VVUs === sum of perAgentValue VVUs === totalVerifiedVvu === F-01 effectiveRiskMass
    const sumWins = Math.round(vw.wins.reduce((s, w) => s + w.vvu, 0) * 100) / 100;
    const sumAgents = Math.round(vw.perAgentValue.reduce((s, a) => s + a.totalVvu, 0) * 100) / 100;
    assert.equal(sumWins, vw.totalVerifiedVvu);
    assert.equal(sumAgents, vw.totalVerifiedVvu);
    assert.equal(vw.totalVerifiedVvu, report.findings[0].effectiveRiskMass);

    // Every win carries deterministic winId + 64-hex SHA-256 digest
    for (const w of vw.wins) {
      assert.match(w.winId, /^win_[0-9a-f]{16}$/);
      assert.match(w.proof.contentSha256, /^[0-9a-f]{64}$/);
      assert.equal(w.proof.proofType, 'flashmob_board');
      assert.ok(w.proof.proofRef.startsWith('hq-audit#'));
    }

    // CLI --wins-out writes valid JSONL atomically and fails closed on path traversal
    const cliRes = runCli(
      ['report', '--cwd', tmpDir, '--boards', 'hq-board.md', '--target', 'acme-payments', '--wins-out', 'crew-wins.jsonl', '--json'],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliRes.ok, true);
    const jsonlRaw = fs.readFileSync(path.join(tmpDir, 'crew-wins.jsonl'), 'utf8');
    const parsedLines = jsonlRaw.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(parsedLines.length, 3);
    assert.deepEqual(
      parsedLines.map((w) => ({ winId: w.winId, vvu: w.vvu, verified: w.verified, project: w.project })),
      vw.wins.map((w) => ({ winId: w.winId, vvu: w.vvu, verified: w.verified, project: w.project }))
    );
    assert.equal(formatWinsJsonl(extractVerifiableAgentWins(report, { cwd: tmpDir, project: 'acme-payments' })), formatWinsJsonl(vw));

    assert.throws(
      () => runCli(['report', '--cwd', tmpDir, '--boards', 'hq-board.md', '--wins-out', '../escape.jsonl'], { cwd: tmpDir, env: {} }),
      /path traversal/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('planFullCrewAudit + board audit end-to-end compatibility on 10-agent pure read-only audit boards sharing one target root', () => {
  const personas10 = [
    'neckbeard',
    'hipster',
    'infrasmith',
    'propellerhead',
    'measureup',
    'userchamp',
    'cipherpunk',
    'edgelord',
    'tinfoil',
    'redline',
  ];
  const auditPlan = planFullCrewAudit({
    name: 'ro-10-audit',
    host: 'claude',
    target: ['dashboard'],
    personas: personas10,
    skillPaths: {},
  });

  assert.equal(auditPlan.totalAgents, 10);
  assert.equal(auditPlan.waveCount, 2);
  assert.deepEqual(auditPlan.boardPaths, [
    '.crew/flashmob/ro-10-audit-w1/board.md',
    '.crew/flashmob/ro-10-audit-w2/board.md',
  ]);

  // Every generated wave slice & member explicitly carries writes: false and read-only scope header
  const allWorkers = [];
  const allVerifiers = [];
  for (const w of auditPlan.waves) {
    assert.equal(w.boardPath, `.crew/flashmob/${w.flashmob}/board.md`);
    assert.equal(w.plan.separateWorkingCopies, false);
    for (const m of w.plan.members) {
      assert.strictEqual(m.writes, false, `expected explicit writes: false on ${m.handle}`);
      if (m.kind === 'worker') {
        assert.deepEqual(m.owns, ['dashboard']);
        assert.deepEqual(m.mustNotTouch, []);
        assert.match(m.brief, /You inspect \(read-only\): dashboard/);
        allWorkers.push(m);
      } else if (m.kind === 'verifier') {
        allVerifiers.push(m);
      }
    }

    // Seeded wave board passes Gate 1 (disjointOwnership) with wave.plan, full auditPlan, and board-only
    assert.equal(auditBoard({ boardText: w.plan.board, plan: w.plan }).gates.disjointOwnership, true);
    assert.equal(auditBoard({ boardText: w.plan.board, plan: auditPlan }).gates.disjointOwnership, true);
    assert.equal(auditBoard({ boardText: w.plan.board }).gates.disjointOwnership, true);
  }
  assert.equal(allWorkers.length, 10);

  // Seeded + completed single 10-agent read-only audit board sharing `dashboard`
  const combinedMembers = [...allWorkers, ...allVerifiers];
  const rosterLine = `Roster:${combinedMembers.map((m) => ` @${m.handle} ${m.role}`).join('')}`;
  let combinedSeeded = appendBoardPost('', auditPlan.name, 1, 'coordinator', 'all', rosterLine);
  let postNum = 2;
  for (const m of combinedMembers) {
    combinedSeeded = appendBoardPost(combinedSeeded, auditPlan.name, postNum, 'coordinator', m.handle, m.brief);
    postNum += 1;
  }

  const combinedSeededReport = auditBoard({ boardText: combinedSeeded, plan: auditPlan });
  assert.equal(combinedSeededReport.gates.disjointOwnership, true);
  assert.equal(combinedSeededReport.gates.idempotentBoard, true);
  assert.equal(auditBoard({ boardText: combinedSeeded }).gates.disjointOwnership, true);

  let combinedCompleted = combinedSeeded;
  for (const w of allWorkers) {
    combinedCompleted = appendBoardPost(
      combinedCompleted,
      auditPlan.name,
      parseBoard(combinedCompleted).posts.length + 1,
      w.handle,
      'coordinator',
      'NO_FINDINGS'
    );
  }
  for (const v of allVerifiers) {
    combinedCompleted = appendBoardPost(
      combinedCompleted,
      auditPlan.name,
      parseBoard(combinedCompleted).posts.length + 1,
      v.handle,
      'coordinator',
      'PASS: read-only audit receipts verified'
    );
  }
  const combinedCompletedReport = auditBoard({ boardText: combinedCompleted, plan: auditPlan });
  assert.equal(combinedCompletedReport.readyToLand, true);
  assert.deepEqual(combinedCompletedReport.gates, {
    disjointOwnership: true,
    verified1to4: true,
    idempotentBoard: true,
  });

  // Unrelated board slug fails closed under multi-wave auditPlan
  const wrongSlugBoard = appendBoardPost('', 'unrelated-mob', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit audit');
  const mismatchReport = auditBoard({ boardText: wrongSlugBoard, plan: auditPlan });
  assert.equal(mismatchReport.readyToLand, false);
  assert.equal(mismatchReport.gates.idempotentBoard, false);
  assert.equal(mismatchReport.boardError.code, 'BoardFlashmob');

  // CLI round-trip: `audit-plan --json` -> `board audit --file <wave-board> --plan <audit-plan.json> --json`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-plan-board-'));
  try {
    const cliPlan = runCli(
      [
        'audit-plan',
        '--name', 'ro-10-cli',
        '--host', 'claude',
        '--target', 'dashboard',
        '--personas', personas10.join(','),
        '--json',
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliPlan.ok, true);
    const parsedCliPlan = JSON.parse(cliPlan.stdout);
    assert.equal(parsedCliPlan.waveCount, 2);
    for (const w of parsedCliPlan.waves) {
      assert.equal(w.boardPath, `.crew/flashmob/${w.flashmob}/board.md`);
      for (const m of w.plan.members) {
        assert.strictEqual(m.writes, false);
      }
    }

    const planFile = path.join(tmpDir, 'audit-plan.json');
    fs.writeFileSync(planFile, cliPlan.stdout, 'utf8');

    for (const w of parsedCliPlan.waves) {
      let board = w.plan.board;
      for (const m of w.plan.members.filter((x) => x.kind === 'worker')) {
        board = appendBoardPost(board, w.flashmob, parseBoard(board).posts.length + 1, m.handle, 'coordinator', 'NO_FINDINGS');
      }
      for (const v of w.plan.members.filter((x) => x.kind === 'verifier')) {
        board = appendBoardPost(board, w.flashmob, parseBoard(board).posts.length + 1, v.handle, 'coordinator', 'PASS');
      }
      const boardFile = path.join(tmpDir, `${w.flashmob}-board.md`);
      fs.writeFileSync(boardFile, board, 'utf8');

      const auditRes = runCli(
        ['board', 'audit', '--cwd', tmpDir, '--file', `${w.flashmob}-board.md`, '--plan', 'audit-plan.json', '--json'],
        { cwd: tmpDir, env: { HOME: tmpDir, CREW_CONFIG_DIR: path.join(tmpDir, '.crew-cfg') } }
      );
      assert.equal(auditRes.ok, true);
      assert.equal(auditRes.exitCode, 0);
      const reportJson = JSON.parse(auditRes.stdout);
      assert.equal(reportJson.readyToLand, true);
      assert.deepEqual(reportJson.gates, {
        disjointOwnership: true,
        verified1to4: true,
        idempotentBoard: true,
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseAndNormalizeLocation and locationsMatchForDedupe normalize paths, parse line specifiers, guard monorepo suffixes, and run in O(N)', () => {
  const { performance } = require('node:perf_hooks');

  // 1. Trailing line specifier forms + file-only
  assert.deepEqual(
    {
      normPath: parseAndNormalizeLocation('dashboard/backend/app.py:1059').normPath,
      lineStart: parseAndNormalizeLocation('dashboard/backend/app.py:1059').lineStart,
      lineEnd: parseAndNormalizeLocation('dashboard/backend/app.py:1059').lineEnd,
      isGeneric: parseAndNormalizeLocation('dashboard/backend/app.py:1059').isGeneric,
    },
    { normPath: 'dashboard/backend/app.py', lineStart: 1059, lineEnd: 1059, isGeneric: false }
  );
  assert.deepEqual(
    {
      normPath: parseAndNormalizeLocation('./dashboard\\backend\\app.py:940-1140').normPath,
      lineStart: parseAndNormalizeLocation('./dashboard\\backend\\app.py:940-1140').lineStart,
      lineEnd: parseAndNormalizeLocation('./dashboard\\backend\\app.py:940-1140').lineEnd,
    },
    { normPath: 'dashboard/backend/app.py', lineStart: 940, lineEnd: 1140 }
  );
  assert.deepEqual(
    {
      normPath: parseAndNormalizeLocation('dashboard/backend/app.py:1059:12').normPath,
      lineStart: parseAndNormalizeLocation('dashboard/backend/app.py:1059:12').lineStart,
      lineEnd: parseAndNormalizeLocation('dashboard/backend/app.py:1059:12').lineEnd,
    },
    { normPath: 'dashboard/backend/app.py', lineStart: 1059, lineEnd: 1059 }
  );
  assert.deepEqual(
    {
      normPath: parseAndNormalizeLocation('dashboard/backend/app.py#L940-L1140').normPath,
      lineStart: parseAndNormalizeLocation('dashboard/backend/app.py#L940-L1140').lineStart,
      lineEnd: parseAndNormalizeLocation('dashboard/backend/app.py#L940-L1140').lineEnd,
    },
    { normPath: 'dashboard/backend/app.py', lineStart: 940, lineEnd: 1140 }
  );
  assert.deepEqual(
    {
      normPath: parseAndNormalizeLocation('`dashboard/backend/app.py (lines 940-1140)`').normPath,
      lineStart: parseAndNormalizeLocation('`dashboard/backend/app.py (lines 940-1140)`').lineStart,
      lineEnd: parseAndNormalizeLocation('`dashboard/backend/app.py (lines 940-1140)`').lineEnd,
    },
    { normPath: 'dashboard/backend/app.py', lineStart: 940, lineEnd: 1140 }
  );
  const fileOnly = parseAndNormalizeLocation('dashboard/backend/app.py');
  assert.equal(fileOnly.normPath, 'dashboard/backend/app.py');
  assert.equal(fileOnly.lineStart, null);
  assert.equal(fileOnly.lineEnd, null);
  assert.equal(fileOnly.isGeneric, false);

  // 2. --cwd stripping: case-aware on POSIX, case-insensitive on Windows
  assert.equal(
    parseAndNormalizeLocation('/Users/alice/proj/dashboard/backend/app.py:1059', { cwd: '/Users/alice/proj' }).normPath,
    'dashboard/backend/app.py'
  );
  assert.equal(
    parseAndNormalizeLocation('/Users/alice/proj/dashboard/backend/app.py:1059', { cwd: '/Users/Alice/Proj' }).normPath,
    '/Users/alice/proj/dashboard/backend/app.py'
  );
  assert.equal(
    parseAndNormalizeLocation('C:\\Users\\Alice\\Proj\\dashboard\\backend\\app.py:1059', { cwd: 'c:\\users\\alice\\proj' }).normPath,
    'dashboard/backend/app.py'
  );

  // 3. /Users/.../ and /home/.../ workspace stripping + unambiguous repoFileIndex suffix resolution
  const inferredIdx = buildRepoFileIndex({
    scanDisk: false,
    observedLocations: [
      '/Users/alice/proj/dashboard/backend/app.py:1059',
      'backend/app.py:1059',
    ],
  });
  const absParsed = parseAndNormalizeLocation('/Users/alice/proj/dashboard/backend/app.py:1059', {
    repoFileIndex: inferredIdx,
  });
  const homeParsed = parseAndNormalizeLocation('/home/ci/build/dashboard/backend/app.py:1055-1065', {
    repoFileIndex: inferredIdx,
  });
  const shortRelParsed = parseAndNormalizeLocation('backend/app.py:1059', {
    repoFileIndex: inferredIdx,
  });
  assert.equal(absParsed.normPath, 'dashboard/backend/app.py');
  assert.equal(homeParsed.normPath, 'dashboard/backend/app.py');
  assert.equal(shortRelParsed.normPath, 'dashboard/backend/app.py');
  // Unrelated home dotfile without matching repo-relative suffix is never stripped
  assert.equal(
    parseAndNormalizeLocation('/Users/alice/.ssh/authorized_keys:1', { repoFileIndex: inferredIdx }).normPath,
    '/Users/alice/.ssh/authorized_keys'
  );

  // Disk-backed repoFileIndex + monorepo ambiguity guard
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-loc-index-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'svc-a', 'backend'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'svc-b', 'backend'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dashboard', 'frontend'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'svc-a', 'backend', 'app.py'), '# a\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'svc-b', 'backend', 'app.py'), '# b\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'dashboard', 'frontend', 'App.jsx'), '// ui\n', 'utf8');

    const diskIdx = buildRepoFileIndex({ cwd: tmpDir });
    // Unambiguous suffix resolves cleanly
    assert.equal(
      parseAndNormalizeLocation('frontend/App.jsx:42', { cwd: tmpDir, repoFileIndex: diskIdx }).normPath,
      'dashboard/frontend/App.jsx'
    );
    // Ambiguous suffix `backend/app.py` across `svc-a` and `svc-b` NEVER false-merges
    const svcA = parseAndNormalizeLocation('svc-a/backend/app.py:10', { cwd: tmpDir, repoFileIndex: diskIdx });
    const svcB = parseAndNormalizeLocation('svc-b/backend/app.py:10', { cwd: tmpDir, repoFileIndex: diskIdx });
    const ambig = parseAndNormalizeLocation('backend/app.py:10', { cwd: tmpDir, repoFileIndex: diskIdx });
    assert.equal(svcA.normPath, 'svc-a/backend/app.py');
    assert.equal(svcB.normPath, 'svc-b/backend/app.py');
    assert.equal(ambig.normPath, 'backend/app.py');
    assert.deepEqual(locationsMatchForDedupe(svcA, svcB), { matched: false, kind: 'none' });
    assert.deepEqual(locationsMatchForDedupe(svcA, ambig), { matched: false, kind: 'none' });
    assert.deepEqual(locationsMatchForDedupe(svcB, ambig), { matched: false, kind: 'none' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Generic placeholders
  for (const placeholder of ['repository', 'repo', 'project', 'unknown', 'n/a', 'N/A', '', '   ']) {
    const g = parseAndNormalizeLocation(placeholder);
    assert.equal(g.isGeneric, true, `expected '${placeholder}' to be generic`);
    assert.deepEqual(locationsMatchForDedupe(g, g), { matched: false, kind: 'none' });
  }

  // 5. locationsMatchForDedupe interval overlap, proximity (<= 15), same_file, and distant_lines (> 15)
  assert.deepEqual(locationsMatchForDedupe(absParsed, homeParsed), { matched: true, kind: 'line_overlap' });
  assert.deepEqual(
    locationsMatchForDedupe(
      parseAndNormalizeLocation('dashboard/backend/app.py:100'),
      parseAndNormalizeLocation('dashboard/backend/app.py:115')
    ),
    { matched: true, kind: 'line_overlap' }
  );
  assert.deepEqual(
    locationsMatchForDedupe(
      parseAndNormalizeLocation('dashboard/backend/app.py:100'),
      parseAndNormalizeLocation('dashboard/backend/app.py:116')
    ),
    { matched: true, kind: 'same_file_distant_lines' }
  );
  assert.deepEqual(
    locationsMatchForDedupe(
      parseAndNormalizeLocation('dashboard/backend/app.py'),
      parseAndNormalizeLocation('dashboard/backend/app.py:1059')
    ),
    { matched: true, kind: 'same_file' }
  );
  assert.deepEqual(
    locationsMatchForDedupe(
      parseAndNormalizeLocation('dashboard/backend/app.py:10'),
      parseAndNormalizeLocation('dashboard/backend/other.py:10')
    ),
    { matched: false, kind: 'none' }
  );

  // 6. Adversarial 10,000-char inputs complete in < 20 ms without exceptions
  const adversarial = [
    ':'.repeat(10000),
    '-'.repeat(10000),
    '/Users/alice/' + 'a/'.repeat(5000) + 'app.py:1059:12',
    'app.py' + ' (lines '.repeat(1250) + '940-1140)',
  ];
  const t0 = performance.now();
  for (const input of adversarial) {
    const p = parseAndNormalizeLocation(input, { repoFileIndex: inferredIdx });
    assert.equal(typeof p.isGeneric, 'boolean');
  }
  const dt = performance.now() - t0;
  assert.ok(dt < 20, `expected adversarial location parsing < 20ms, took ${dt.toFixed(2)}ms`);
});

test('findingsMatchForDedupe enforces tiered location/evidence thresholds and aggregateCrewReport retains canonical location, allLocations, and sourceHandles', () => {
  const repoFileIndex = buildRepoFileIndex({
    scanDisk: false,
    observedLocations: [
      '/Users/alice/proj/dashboard/backend/app.py:1059',
      'dashboard/backend/requirements.txt',
    ],
  });
  const ctx = { repoFileIndex };

  // Tier 1: Exact normalized title match merges across whitespace/case differences
  assert.equal(
    findingsMatchForDedupe(
      { title: '  Wildcard   CORS   Origin Policy ', location: 'repository', bucket: 'security' },
      { title: 'wildcard cors origin policy', location: 'dashboard/backend/app.py:1059', bucket: 'scalability' },
      ctx
    ),
    true
  );

  // Tier 2 (`line_overlap`): same-bucket >= 0.25, cross-bucket >= 0.30, using title + evidence + domain synonyms
  const corsInfra = {
    title: 'Permissive CORS Config on Backend API',
    location: '/Users/alice/proj/dashboard/backend/app.py:1055-1065',
    evidence: "CORS(app, origins='*') allows cross-origin requests",
    bucket: 'scalability',
  };
  const corsSec = {
    title: 'Insecure Wildcard CORS Policy',
    location: 'backend/app.py:1059',
    evidence: "Flask CORS configured with origins='*' on API endpoints",
    bucket: 'security',
  };
  assert.equal(findingsMatchForDedupe(corsInfra, corsSec, ctx), true);

  // Unrelated bug on overlapping lines does NOT merge (sim << 0.25)
  const debugModeSameLine = {
    title: 'Flask Debug Mode Enabled in Production',
    location: 'backend/app.py:1060',
    evidence: 'app.run(debug=True) exposes interactive Werkzeug debugger',
    bucket: 'scalability',
  };
  assert.equal(findingsMatchForDedupe(corsInfra, debugModeSameLine, ctx), false);

  // Tier 3 (`same_file`, file-only vs line or file-only vs file-only): same-bucket >= 0.35, cross-bucket >= 0.45
  const depsScale = {
    title: 'Unpinned Python Package Dependencies in requirements.txt',
    location: 'dashboard/backend/requirements.txt',
    evidence: 'flask and pymongo packages omit exact version pins',
    bucket: 'scalability',
  };
  const depsSec = {
    title: 'Unpinned Dependency Versions in Python requirements.txt',
    location: 'requirements.txt:1-12',
    evidence: 'pymongo and flask dependencies lack exact pinned package versions',
    bucket: 'security',
  };
  assert.equal(findingsMatchForDedupe(depsScale, depsSec, ctx), true);

  // Low-overlap same_file cross-bucket (< 0.45) stays separate
  const unrelatedReqsSec = {
    title: 'Deprecated Cryptography Wheel Source URL',
    location: 'requirements.txt',
    evidence: 'extra-index-url uses plain HTTP mirror',
    bucket: 'security',
  };
  assert.equal(findingsMatchForDedupe(depsScale, unrelatedReqsSec, ctx), false);

  // Tier 4 (`same_file_distant_lines` or generic/different file): strict >= 0.72 same-bucket ONLY
  const distantLineA = {
    title: 'Missing Auth Token Check on Admin Route',
    location: 'dashboard/backend/app.py:120',
    evidence: 'admin export endpoint skips bearer token verification',
    bucket: 'security',
  };
  const distantLineB = {
    title: 'Missing Auth Token Check on Webhook Billing Handler',
    location: 'dashboard/backend/app.py:1059',
    evidence: 'stripe webhook callback omits signature header validation',
    bucket: 'security',
  };
  assert.equal(findingsMatchForDedupe(distantLineA, distantLineB, ctx), false);

  // Even >= 0.72 title similarity does NOT merge cross-bucket when lines are distant (> 15 lines apart)
  const highSimDistantCrossBucket = {
    title: 'Missing Auth Token Check on Admin Route Handler',
    location: 'dashboard/backend/app.py:1059',
    evidence: 'admin export endpoint skips bearer token verification',
    bucket: 'scalability',
  };
  assert.equal(findingsMatchForDedupe(distantLineA, highSimDistantCrossBucket, ctx), false);

  // Merged report retains most specific canonical location, allLocations, sourceHandles, distinctBuckets, and corroborationMultiplier
  let board = '';
  board = appendBoardPost(
    board,
    'dedupe-merge-check',
    1,
    'infrasmith-audit',
    'coordinator',
    "FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=high | risk=outage | title=Permissive CORS Config on Backend API | location=/Users/alice/proj/dashboard/backend/app.py:1055-1065 | evidence=CORS(app, origins='*') allows cross-origin requests | recommendation=Restrict origins allowlist"
  );
  board = appendBoardPost(
    board,
    'dedupe-merge-check',
    2,
    'tinfoil-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Insecure Wildcard CORS Policy | location=backend/app.py:1059 | evidence=Flask CORS configured with origins='*' on API endpoints | recommendation=Enforce explicit origin allowlist"
  );
  board = appendBoardPost(
    board,
    'dedupe-merge-check',
    3,
    'edgelord-audit',
    'coordinator',
    'FINDING | severity=high | bucket=security | likelihood=high | impact=critical | risk=breach | title=Wildcard CORS Origin Policy Exposure | location=dashboard/backend/app.py | evidence=Arbitrary Origin reflected by Flask CORS wildcard policy | recommendation=Remove wildcard CORS origin'
  );

  const report = aggregateCrewReport({ boards: [board] });
  assert.equal(report.rawFindingCount, 3);
  assert.equal(report.findings.length, 1);
  assert.equal(report.severityCounts.corroborated, 1);

  const merged = report.findings[0];
  // Pinpoint `:1059` (span 0) preferred over `:1055-1065` (span 10) and file-only
  assert.equal(merged.location, 'dashboard/backend/app.py:1059');
  assert.deepEqual(merged.allLocations, [
    'dashboard/backend/app.py:1059',
    'dashboard/backend/app.py',
    'dashboard/backend/app.py:1055-1065',
  ]);
  assert.deepEqual(merged.sourceHandles, ['edgelord-audit', 'infrasmith-audit', 'tinfoil-audit']);
  assert.equal(merged.sources.length, 3);
  assert.equal(merged.distinctBuckets, 2);
  assert.equal(merged.crossBucketCorroborated, true);
  assert.ok(merged.corroborationMultiplier > 1.5);
});

test('Run-2 regression 1: InfraSmith /Users/alice/proj/dashboard/backend/app.py:1059 + TinFoil backend/app.py:1059 merges cross-bucket and same-bucket', () => {
  // 1a. Cross-bucket multi-wave Run-2 CORS reproducer (InfraSmith scalability + TinFoil security)
  let w1 = '';
  w1 = appendBoardPost(
    w1,
    'run2-cors-w1',
    1,
    'tinfoil-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Wildcard CORS Origin Policy on Backend API | location=backend/app.py:1059 | evidence=Flask CORS(app, origins='*') allows arbitrary cross-origin requests on /api/* | recommendation=Restrict CORS origins to explicit allowlist"
  );
  let w2 = '';
  w2 = appendBoardPost(
    w2,
    'run2-cors-w2',
    1,
    'infrasmith-audit',
    'coordinator',
    "FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=high | risk=outage | title=Permissive Wildcard CORS Configuration in Flask App | location=/Users/alice/proj/dashboard/backend/app.py:1059 | evidence=CORS configured with origins='*' on Flask API endpoints in app.py | recommendation=Configure environment-scoped CORS origin allowlist"
  );

  const crossBucketReport = aggregateCrewReport({ boards: [w1, w2] });
  assert.equal(crossBucketReport.rawFindingCount, 2);
  assert.equal(crossBucketReport.deduplicatedCount, 1);
  assert.equal(crossBucketReport.findings.length, 1);
  assert.equal(crossBucketReport.severityCounts.corroborated, 1);

  const crossFinding = crossBucketReport.findings[0];
  assert.equal(crossFinding.corroborated, true);
  assert.equal(crossFinding.location, 'dashboard/backend/app.py:1059');
  assert.equal(crossFinding.sources.length, 2);
  assert.deepEqual(crossFinding.sources.map((s) => s.displayName), ['InfraSmith', 'TinFoil']);
  assert.equal(crossFinding.distinctBuckets, 2);
  assert.equal(crossFinding.crossBucketCorroborated, true);
  assert.ok(crossFinding.corroborationMultiplier > 1, `expected C_f > 1, got ${crossFinding.corroborationMultiplier}`);

  // 1b. Same-bucket variants:
  //   - InfraSmith + TinFoil both explicitly tagged `bucket=security` (merges via same-bucket 0.25 tier;
  //     persona attribution still reflects 2 home executive domains: Scalability + Security)
  //   - TinFoil + EdgeLord (both Security personas) at `/Users/alice/proj/dashboard/backend/app.py:1059`
  //     and `backend/app.py:1059` (`distinctBuckets === 1`, `crossBucketCorroborated === false`)
  let sameTagBoard = '';
  sameTagBoard = appendBoardPost(
    sameTagBoard,
    'run2-cors-same-tag',
    1,
    'infrasmith-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Permissive Wildcard CORS Configuration in Flask App | location=/Users/alice/proj/dashboard/backend/app.py:1059 | evidence=CORS configured with origins='*' on Flask API endpoints | recommendation=Restrict CORS allowlist"
  );
  sameTagBoard = appendBoardPost(
    sameTagBoard,
    'run2-cors-same-tag',
    2,
    'tinfoil-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Wildcard CORS Origin Policy on Backend API | location=backend/app.py:1059 | evidence=Flask CORS(app, origins='*') allows arbitrary cross-origin requests | recommendation=Enforce explicit origin allowlist"
  );

  const sameTagReport = aggregateCrewReport({ boards: [sameTagBoard] });
  assert.equal(sameTagReport.findings.length, 1);
  assert.equal(sameTagReport.severityCounts.corroborated, 1);
  assert.equal(sameTagReport.findings[0].sources.length, 2);
  assert.ok(sameTagReport.findings[0].corroborationMultiplier > 1);

  let samePersonaBucketBoard = '';
  samePersonaBucketBoard = appendBoardPost(
    samePersonaBucketBoard,
    'run2-cors-sec-bucket',
    1,
    'edgelord-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Permissive Wildcard CORS Configuration in Flask App | location=/Users/alice/proj/dashboard/backend/app.py:1059 | evidence=CORS configured with origins='*' on Flask API endpoints | recommendation=Restrict CORS allowlist"
  );
  samePersonaBucketBoard = appendBoardPost(
    samePersonaBucketBoard,
    'run2-cors-sec-bucket',
    2,
    'tinfoil-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Wildcard CORS Origin Policy on Backend API | location=backend/app.py:1059 | evidence=Flask CORS(app, origins='*') allows arbitrary cross-origin requests | recommendation=Enforce explicit origin allowlist"
  );

  const sameBucketReport = aggregateCrewReport({ boards: [samePersonaBucketBoard] });
  assert.equal(sameBucketReport.findings.length, 1);
  assert.equal(sameBucketReport.severityCounts.corroborated, 1);
  assert.equal(sameBucketReport.findings[0].sources.length, 2);
  assert.equal(sameBucketReport.findings[0].distinctBuckets, 1);
  assert.equal(sameBucketReport.findings[0].crossBucketCorroborated, false);
  assert.ok(sameBucketReport.findings[0].corroborationMultiplier > 1);

  // 1c. Disk-backed --cwd workspace where dashboard/backend/app.py exists on disk
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-run2-cors-cwd-'));
  try {
    fs.mkdirSync(path.join(tmpProj, 'dashboard', 'backend'), { recursive: true });
    fs.writeFileSync(path.join(tmpProj, 'dashboard', 'backend', 'app.py'), '# flask app\n', 'utf8');

    let diskBoard = '';
    diskBoard = appendBoardPost(
      diskBoard,
      'run2-cors-disk',
      1,
      'infrasmith-audit',
      'coordinator',
      `FINDING | severity=medium | bucket=scalability | risk=outage | title=Permissive CORS Config on Backend API | location=${path.join(tmpProj, 'dashboard', 'backend', 'app.py')}:1059 | evidence=CORS(app, origins='*') enabled on API | recommendation=Restrict CORS origins`
    );
    diskBoard = appendBoardPost(
      diskBoard,
      'run2-cors-disk',
      2,
      'tinfoil-audit',
      'coordinator',
      "FINDING | severity=high | bucket=security | risk=breach | title=Insecure Wildcard CORS Origin Policy | location=backend/app.py:1059 | evidence=Flask CORS(app, origins='*') allows cross-origin API access | recommendation=Restrict CORS origins"
    );

    const diskReport = aggregateCrewReport({ boards: [diskBoard], cwd: tmpProj });
    assert.equal(diskReport.findings.length, 1);
    assert.equal(diskReport.findings[0].location, 'dashboard/backend/app.py:1059');
    assert.equal(diskReport.findings[0].sources.length, 2);
    assert.ok(diskReport.findings[0].corroborationMultiplier > 1);
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('Run-2 regression 2: line-range proximity merges overlapping/nearby ranges on app.py while keeping distant lines separate', () => {
  // Overlapping range `dashboard/backend/app.py:1055-1065` + pinpoint `dashboard/backend/app.py:1059` merge,
  // while `app.py:120` (distant > 15 lines from 1059) with a different title stays strictly separate.
  let board = '';
  board = appendBoardPost(
    board,
    'run2-proximity',
    1,
    'infrasmith-audit',
    'coordinator',
    "FINDING | severity=medium | bucket=scalability | risk=outage | title=Permissive CORS Configuration on Flask API | location=dashboard/backend/app.py:1055-1065 | evidence=Flask CORS(app, origins='*') allows cross-origin requests on API endpoints | recommendation=Restrict allowed origins"
  );
  board = appendBoardPost(
    board,
    'run2-proximity',
    2,
    'tinfoil-audit',
    'coordinator',
    "FINDING | severity=high | bucket=security | risk=breach | title=Wildcard CORS Origin Policy Enabled on Flask Routes | location=dashboard/backend/app.py:1059 | evidence=Flask CORS(app, origins='*') configured on API endpoints | recommendation=Use strict origin allowlist"
  );
  board = appendBoardPost(
    board,
    'run2-proximity',
    3,
    'edgelord-audit',
    'coordinator',
    'FINDING | severity=high | bucket=security | risk=breach | title=Unvalidated Sort Parameter in Metrics Query Handler | location=app.py:120 | evidence=request.args.get("sort") interpolated directly into aggregation pipeline | recommendation=Allowlist sortable field names'
  );

  const report = aggregateCrewReport({ boards: [board] });
  assert.equal(report.rawFindingCount, 3);
  assert.equal(report.deduplicatedCount, 1);
  assert.equal(report.findings.length, 2);
  assert.equal(report.severityCounts.corroborated, 1);

  const corsMerged = report.findings.find((f) => f.corroborated);
  const line120Separate = report.findings.find((f) => !f.corroborated);
  assert.ok(corsMerged, 'expected :1055-1065 and :1059 CORS findings to merge');
  assert.equal(corsMerged.location, 'dashboard/backend/app.py:1059');
  assert.deepEqual(corsMerged.allLocations, [
    'dashboard/backend/app.py:1059',
    'dashboard/backend/app.py:1055-1065',
  ]);
  assert.equal(corsMerged.sources.length, 2);

  assert.ok(line120Separate, 'expected app.py:120 finding with different title to stay separate');
  assert.equal(line120Separate.location, 'dashboard/backend/app.py:120');
  assert.equal(line120Separate.sources.length, 1);
  assert.equal(line120Separate.sources[0].displayName, 'EdgeLord');

  // Direct helper verification for `app.py:120` vs `app.py:1059`:
  //   1) Distinct defects on distant lines do NOT merge
  //   2) Even moderate token overlap (~0.45, which WOULD merge on `:1055-1065` vs `:1059`)
  //      does NOT merge when separated by > 15 lines (`app.py:120` vs `app.py:1059`)
  assert.equal(
    findingsMatchForDedupe(
      {
        title: 'Missing Bearer Auth Check on Metrics Endpoint',
        location: 'app.py:120',
        evidence: 'metrics endpoint returns data without token verification',
        bucket: 'security',
      },
      {
        title: 'Wildcard CORS Origin Policy on API App',
        location: 'app.py:1059',
        evidence: "CORS(app, origins='*') reflects arbitrary Origin headers",
        bucket: 'security',
      }
    ),
    false
  );
  assert.equal(
    findingsMatchForDedupe(
      {
        title: 'Missing Auth Token Guard on Metrics Flask Endpoint',
        location: 'app.py:120',
        evidence: 'Flask endpoint omits bearer auth token verification',
        bucket: 'security',
      },
      {
        title: 'Missing Auth Token Guard on Export Flask Route',
        location: 'app.py:1059',
        evidence: 'Flask route omits session cookie auth verification',
        bucket: 'security',
      }
    ),
    false
  );
});

test('Run-2 regression 3: multi-agent dependency pinning (4 personas) and MongoDB client config (5 personas) merge cleanly and order-independently', () => {
  let w1 = '';
  w1 = appendBoardPost(
    w1,
    'run2-clusters-w1',
    1,
    'tinfoil-audit',
    'coordinator',
    [
      'FINDING | severity=high | bucket=security | risk=breach | title=Supply-Chain Risk from Unpinned Python Dependencies | location=backend/requirements.txt | evidence=requirements.txt lists flask, flask-cors, and pymongo packages without pinned versions | recommendation=Pin exact versions with hashes',
      'FINDING | severity=medium | bucket=security | risk=breach | title=Insecure MongoDB Client Connection Lacks TLS and Timeout Controls | location=backend/app.py:48:15 | evidence=MongoClient(MONGO_URI) connects without tls=True or serverSelectionTimeoutMS bounds | recommendation=Enable TLS and explicit MongoDB timeouts',
    ].join('\n')
  );
  w1 = appendBoardPost(
    w1,
    'run2-clusters-w1',
    2,
    'redline-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=security | risk=compliance | title=Unpinned Third-Party Package Versions Block SBOM Audit | location=dashboard/backend/requirements.txt:1-12 | evidence=requirements.txt leaves flask, flask-cors, and pymongo dependencies without version pins | recommendation=Lock dependency versions for deterministic license compliance'
  );
  w1 = appendBoardPost(
    w1,
    'run2-clusters-w1',
    3,
    'neckbeard-audit',
    'coordinator',
    [
      'FINDING | severity=medium | bucket=scalability | risk=outage | title=Non-Deterministic Builds from Unpinned Python Packages | location=./dashboard/backend/requirements.txt | evidence=Backend requirements.txt leaves flask, flask-cors, and pymongo dependency versions unpinned | recommendation=Pin requirements.txt with pip-compile',
      'FINDING | severity=high | bucket=scalability | risk=outage | title=Unbounded MongoDB Connection Pool and Missing Socket Timeouts | location=dashboard/backend/app.py:45-55 | evidence=pymongo.MongoClient(MONGO_URI) uses default blocking timeout without maxPoolSize cap | recommendation=Set maxPoolSize and serverSelectionTimeoutMS=5000',
    ].join('\n')
  );

  let w2 = '';
  w2 = appendBoardPost(
    w2,
    'run2-clusters-w2',
    1,
    'infrasmith-audit',
    'coordinator',
    [
      'FINDING | severity=medium | bucket=scalability | risk=outage | title=Floating Python Dependency Versions in requirements.txt | location=/Users/alice/proj/dashboard/backend/requirements.txt:1-8 | evidence=flask, flask-cors, and pymongo packages lack exact version pins in requirements.txt | recommendation=Pin exact dependency versions',
      'FINDING | severity=high | bucket=scalability | risk=outage | title=MongoClient Initialized Without Server Selection Timeout | location=/Users/alice/proj/dashboard/backend/app.py:48 | evidence=MongoClient(MONGO_URI) omits serverSelectionTimeoutMS and connectTimeoutMS | recommendation=Configure bounded MongoDB timeouts',
    ].join('\n')
  );
  w2 = appendBoardPost(
    w2,
    'run2-clusters-w2',
    2,
    'propellerhead-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=scalability | risk=outage | title=Global Synchronous MongoDB Client Couples Startup to DB Availability | location=backend/app.py:47-50 | evidence=Module-level MongoClient(MONGO_URI) initialization lacks timeout and retry resilience | recommendation=Lazy-initialize MongoClient with bounded timeout'
  );
  w2 = appendBoardPost(
    w2,
    'run2-clusters-w2',
    3,
    'measureup-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=scalability | risk=outage | title=MongoClient Connection Lacks Timeout Instrumentation and Health Probes | location=dashboard/backend/app.py#L45-L53 | evidence=MongoClient(MONGO_URI) has no serverSelectionTimeoutMS or connection failure metrics | recommendation=Instrument MongoDB client timeouts and failure counters'
  );

  const forward = aggregateCrewReport({ boards: [w1, w2] });
  const reverse = aggregateCrewReport({ boards: [w2, w1] });

  for (const report of [forward, reverse]) {
    assert.equal(report.rawFindingCount, 9);
    assert.equal(report.findings.length, 2);
    assert.equal(report.deduplicatedCount, 7);
    assert.equal(report.severityCounts.corroborated, 2);

    const mongoFinding = report.findings.find((f) => f.location.startsWith('dashboard/backend/app.py'));
    const depsFinding = report.findings.find((f) => f.location.startsWith('dashboard/backend/requirements.txt'));

    assert.ok(mongoFinding, 'expected merged 5-persona MongoDB client config finding');
    assert.equal(mongoFinding.location, 'dashboard/backend/app.py:48');
    assert.equal(mongoFinding.sources.length, 5);
    assert.deepEqual(
      mongoFinding.sources.map((s) => s.displayName),
      ['InfraSmith', 'MeasureUp', 'NeckBeard', 'PropellerHead', 'TinFoil']
    );
    assert.equal(mongoFinding.distinctBuckets, 2);
    assert.equal(mongoFinding.crossBucketCorroborated, true);
    assert.ok(mongoFinding.corroborationMultiplier > 1.7);

    assert.ok(depsFinding, 'expected merged 4-persona dependency pinning finding');
    assert.equal(depsFinding.location, 'dashboard/backend/requirements.txt:1-8');
    assert.equal(depsFinding.sources.length, 4);
    assert.deepEqual(
      depsFinding.sources.map((s) => s.displayName),
      ['InfraSmith', 'NeckBeard', 'RedLine', 'TinFoil']
    );
    assert.equal(depsFinding.distinctBuckets, 2);
    assert.equal(depsFinding.crossBucketCorroborated, true);
    assert.ok(depsFinding.corroborationMultiplier > 1.6);
  }
});

test('Run-2 regression 4: monorepo ambiguity guard prevents svc-a/backend/app.py:10 and svc-b/backend/app.py:10 from false-merging even with ambiguous backend/app.py:10', () => {
  const tmpMonorepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-monorepo-dedupe-'));
  try {
    fs.mkdirSync(path.join(tmpMonorepo, 'svc-a', 'backend'), { recursive: true });
    fs.mkdirSync(path.join(tmpMonorepo, 'svc-b', 'backend'), { recursive: true });
    fs.writeFileSync(path.join(tmpMonorepo, 'svc-a', 'backend', 'app.py'), '# svc-a\n', 'utf8');
    fs.writeFileSync(path.join(tmpMonorepo, 'svc-b', 'backend', 'app.py'), '# svc-b\n', 'utf8');

    const diskIndex = buildRepoFileIndex({ cwd: tmpMonorepo });
    const ctx = { cwd: tmpMonorepo, repoFileIndex: diskIndex };

    const findingSvcA = {
      title: 'Wildcard CORS Origin Policy Enabled',
      location: 'svc-a/backend/app.py:10',
      evidence: "CORS(app, origins='*') allows arbitrary origins",
      bucket: 'security',
    };
    const findingSvcB = {
      title: 'Wildcard CORS Origin Policy Enabled',
      location: 'svc-b/backend/app.py:10',
      evidence: "CORS(app, origins='*') allows arbitrary origins",
      bucket: 'security',
    };
    const findingAmbig = {
      title: 'Wildcard CORS Origin Policy Enabled',
      location: 'backend/app.py:10',
      evidence: "CORS(app, origins='*') allows arbitrary origins",
      bucket: 'security',
    };

    // Even with identical titles and identical evidence, distinct monorepo services and ambiguous suffixes NEVER merge
    assert.equal(findingsMatchForDedupe(findingSvcA, findingSvcB, ctx), false);
    assert.equal(findingsMatchForDedupe(findingSvcA, findingAmbig, ctx), false);
    assert.equal(findingsMatchForDedupe(findingSvcB, findingAmbig, ctx), false);

    // End-to-end board aggregation: unambiguous svc-a absolute + relative merge (2 sources),
    // while svc-b and ambiguous backend/app.py:10 remain separate (neither false-merging nor bridging)
    let board = '';
    board = appendBoardPost(
      board,
      'monorepo-audit',
      1,
      'tinfoil-audit',
      'coordinator',
      `FINDING | severity=high | bucket=security | risk=breach | title=Wildcard CORS Origin Policy Enabled | location=${path.join(tmpMonorepo, 'svc-a', 'backend', 'app.py')}:10 | evidence=CORS(app, origins='*') on svc-a | recommendation=Restrict origins`
    );
    board = appendBoardPost(
      board,
      'monorepo-audit',
      2,
      'edgelord-audit',
      'coordinator',
      "FINDING | severity=high | bucket=security | risk=breach | title=Wildcard CORS Origin Policy Enabled | location=svc-a/backend/app.py:10 | evidence=CORS(app, origins='*') reflected on svc-a API | recommendation=Restrict origins"
    );
    board = appendBoardPost(
      board,
      'monorepo-audit',
      3,
      'infrasmith-audit',
      'coordinator',
      "FINDING | severity=high | bucket=scalability | risk=outage | title=Wildcard CORS Origin Policy Enabled | location=svc-b/backend/app.py:10 | evidence=CORS(app, origins='*') on svc-b | recommendation=Restrict origins"
    );
    board = appendBoardPost(
      board,
      'monorepo-audit',
      4,
      'neckbeard-audit',
      'coordinator',
      "FINDING | severity=medium | bucket=scalability | risk=outage | title=Wildcard CORS Origin Policy Enabled | location=backend/app.py:10 | evidence=CORS(app, origins='*') on backend | recommendation=Restrict origins"
    );

    for (const report of [
      aggregateCrewReport({ boards: [board], cwd: tmpMonorepo }),
      // Also verify pure board-inferred virtual index (without disk scan) enforces the exact same monorepo guard
      aggregateCrewReport({
        boards: [board.replace(path.join(tmpMonorepo, 'svc-a', 'backend', 'app.py'), '/Users/alice/monorepo/svc-a/backend/app.py')],
        scanDisk: false,
      }),
    ]) {
      assert.equal(report.findings.length, 3);
      assert.equal(report.deduplicatedCount, 1);
      assert.equal(report.severityCounts.corroborated, 1);

      const byLoc = Object.fromEntries(report.findings.map((f) => [f.location, f]));
      assert.deepEqual(byLoc['svc-a/backend/app.py:10'].sources.map((s) => s.displayName), ['EdgeLord', 'TinFoil']);
      assert.deepEqual(byLoc['svc-b/backend/app.py:10'].sources.map((s) => s.displayName), ['InfraSmith']);
      assert.deepEqual(byLoc['backend/app.py:10'].sources.map((s) => s.displayName), ['NeckBeard']);
    }
  } finally {
    fs.rmSync(tmpMonorepo, { recursive: true, force: true });
  }
});

test('Run-2 regression 5: adversarial 10,000-char malformed location strings complete in < 20 ms with zero exceptions across dedupe pipeline', () => {
  const { performance } = require('node:perf_hooks');

  const repoFileIndex = buildRepoFileIndex({
    scanDisk: false,
    observedLocations: [
      '/Users/alice/proj/dashboard/backend/app.py:1059',
      'svc-a/backend/app.py:10',
      'svc-b/backend/app.py:10',
    ],
  });
  const ctx = { cwd: '/Users/alice/proj', repoFileIndex };
  const baselineFinding = {
    title: 'Wildcard CORS Origin Policy',
    location: 'dashboard/backend/app.py:1059',
    evidence: "CORS(app, origins='*')",
    bucket: 'security',
  };

  const adversarialLocations = [
    ':'.repeat(10000),
    '-'.repeat(10000),
    ':-'.repeat(5000),
    ':10-20'.repeat(1667),
    '#L940-L1140'.repeat(910),
    ' (lines 1-2)'.repeat(834),
    '/Users/alice/' + 'a/'.repeat(4990) + 'app.py:1059:12',
    '../'.repeat(3333) + 'etc/passwd:1-999999999',
    'app.py:' + '9'.repeat(9993),
    '`' + '\\'.repeat(9998) + '`',
  ];

  // Warm JIT once on a trivial benign string so measurement reflects algorithmic runtime rather than first-call V8 parse
  parseAndNormalizeLocation('dashboard/backend/app.py:1', ctx);

  const t0 = performance.now();
  for (const loc of adversarialLocations) {
    assert.ok(loc.length >= 10000, `expected adversarial payload >= 10000 chars, got ${loc.length}`);
    const parsed = parseAndNormalizeLocation(loc, ctx);
    assert.equal(typeof parsed.normPath, 'string');
    assert.equal(typeof parsed.isGeneric, 'boolean');
    const locMatch = locationsMatchForDedupe(parsed, parseAndNormalizeLocation('dashboard/backend/app.py:1059', ctx));
    assert.equal(typeof locMatch.matched, 'boolean');
    const matched = findingsMatchForDedupe(
      { title: 'Wildcard CORS Policy', location: loc, evidence: "origins='*'", bucket: 'scalability' },
      baselineFinding,
      ctx
    );
    assert.equal(typeof matched, 'boolean');
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 20,
    `expected 10x 10,000-char adversarial location normalization + dedupe in < 20ms, took ${elapsedMs.toFixed(2)}ms`
  );
});

test('planFullCrewAudit and CLI audit-plan wire sharding, .neckbeard.json trust-boundary priority, --max-shard-kb, --no-shard, and COVERAGE contract briefs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-plan-shard-'));
  try {
    const makeSizedContent = (targetBytes, prefix) => {
      const line = `${prefix} = "0123456789abcdef0123456789abcdef0123456789abcdef"\n`;
      const repeatCount = Math.ceil(targetBytes / Buffer.byteLength(line, 'utf8'));
      return line.repeat(repeatCount).slice(0, targetBytes);
    };

    // 180 KB App.jsx + 148 KB app.py + trust-boundary Python modules + Next.js bracketed path
    fs.writeFileSync(path.join(tmpDir, 'App.jsx'), makeSizedContent(180 * 1024, 'const uiRow'), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'app.py'), makeSizedContent(148 * 1024, 'route_handler'), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'sharepoint_pilot_production.py'),
      makeSizedContent(12 * 1024, 'sp_bridge'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'shared_confirmation_production.py'),
      makeSizedContent(10 * 1024, 'confirm_token'),
      'utf8'
    );
    fs.mkdirSync(path.join(tmpDir, 'src', 'app', '[id]'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'app', '[id]', 'page.tsx'), 'export default function Page() { return null; }\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, '.neckbeard.json'),
      JSON.stringify({
        trust_boundaries: [
          'app.py->sharepoint,mongodb',
          'sharepoint_pilot_production.py',
          'shared_confirmation_production.py',
        ],
      }),
      'utf8'
    );

    const plan = planFullCrewAudit({
      name: 'dashboard-sharded-audit',
      host: 'antigravity',
      cwd: tmpDir,
      target: ['.'],
      skillPaths: {},
    });

    assert.equal(plan.coverageFormat, COVERAGE_FORMAT_TEMPLATE);
    assert.ok(plan.coverageManifest, 'expected coverageManifest when target files exist on disk');
    assert.equal(plan.coverageManifest.totalFiles, 5);
    assert.ok(plan.coverageManifest.totalBytes > 340 * 1024);
    assert.equal(plan.coverageManifest.maxShardKb, 256);
    assert.deepEqual(plan.coverageManifest.trustBoundaryFiles, [
      'app.py',
      'shared_confirmation_production.py',
      'sharepoint_pilot_production.py',
    ]);

    const shards = plan.coverageManifest.shards;
    const appPyShards = shards.filter((s) => s.relPath === 'app.py');
    const appJsxShards = shards.filter((s) => s.relPath === 'App.jsx');
    assert.ok(appPyShards.length >= 2, `expected 148 KB app.py split into >= 2 shards, got ${appPyShards.length}`);
    assert.ok(appJsxShards.length >= 2, `expected 180 KB App.jsx split into >= 2 shards, got ${appJsxShards.length}`);
    assert.ok(appPyShards.every((s) => s.isSplit && s.requiredFullRead === true && s.trustBoundary === true));
    assert.ok(appJsxShards.every((s) => s.isSplit && s.requiredFullRead === false));

    // Trust-boundary shards must be prioritized ahead of non-trust-boundary shards
    const firstNonTbIdx = shards.findIndex((s) => !s.requiredFullRead);
    const lastTbIdx = shards.map((s) => s.requiredFullRead).lastIndexOf(true);
    assert.ok(firstNonTbIdx > lastTbIdx, 'all requiredFullRead trust-boundary shards must precede non-boundary shards');

    // Every worker brief across all waves contains assigned shard targets, COVERAGE_FORMAT_TEMPLATE, and floor instruction
    let sawTrustBoundaryWorkerBrief = false;
    for (const wave of plan.waves) {
      const boardAudit = auditBoard({ boardText: wave.plan.board, plan });
      assert.equal(boardAudit.gates.disjointOwnership, true);
      assert.equal(boardAudit.gates.idempotentBoard, true);
      assert.equal(auditBoard({ boardText: wave.plan.board }).gates.disjointOwnership, true);

      for (const m of wave.plan.members) {
        if (m.kind !== 'worker') continue;
        assert.ok(Array.isArray(m.shardTargets) && m.shardTargets.length >= 1);
        assert.ok(m.brief.includes('Assigned shard targets ('));
        assert.ok(m.brief.includes('Required full-read trust-boundary targets:'));
        assert.ok(m.brief.includes(AUDIT_COVERAGE_FLOOR_INSTRUCTION));
        assert.ok(m.brief.includes(COVERAGE_FORMAT_TEMPLATE));
        if (m.requiredFullReadTargets.length > 0) {
          sawTrustBoundaryWorkerBrief = true;
          for (const reqTarget of m.requiredFullReadTargets) {
            assert.ok(m.brief.includes(reqTarget), `expected worker ${m.handle} brief to name ${reqTarget}`);
          }
        }
      }
    }
    assert.equal(sawTrustBoundaryWorkerBrief, true);

    // CLI --max-shard-kb splits more finely and round-trips through `board audit --plan`
    const fineCli = runCli(
      [
        'audit-plan',
        '--name', 'fine-cli-audit',
        '--host', 'claude',
        '--cwd', tmpDir,
        '--target', '.',
        '--buckets', 'security',
        '--max-shard-kb', '48',
        '--json',
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(fineCli.ok, true);
    const finePlan = JSON.parse(fineCli.stdout);
    assert.equal(finePlan.coverageManifest.maxShardKb, 48);
    assert.ok(
      finePlan.coverageManifest.shards.filter((s) => s.relPath === 'App.jsx').length >= 4,
      '48 KB shard ceiling should split 180 KB App.jsx into >= 4 shards'
    );

    const planJsonPath = path.join(tmpDir, 'fine-plan.json');
    fs.writeFileSync(planJsonPath, fineCli.stdout, 'utf8');
    let waveBoard = finePlan.waves[0].plan.board;
    for (const m of finePlan.waves[0].plan.members.filter((x) => x.kind === 'worker')) {
      waveBoard = appendBoardPost(waveBoard, finePlan.waves[0].flashmob, parseBoard(waveBoard).posts.length + 1, m.handle, 'coordinator', 'NO_FINDINGS');
    }
    for (const v of finePlan.waves[0].plan.members.filter((x) => x.kind === 'verifier')) {
      waveBoard = appendBoardPost(waveBoard, finePlan.waves[0].flashmob, parseBoard(waveBoard).posts.length + 1, v.handle, 'coordinator', 'PASS');
    }
    fs.writeFileSync(path.join(tmpDir, 'fine-board.md'), waveBoard, 'utf8');
    const boardRes = runCli(
      ['board', 'audit', '--cwd', tmpDir, '--file', 'fine-board.md', '--plan', 'fine-plan.json', '--json'],
      { cwd: tmpDir, env: { HOME: tmpDir, CREW_CONFIG_DIR: path.join(tmpDir, '.crew-cfg') } }
    );
    assert.equal(boardRes.ok, true);

    // CLI --no-shard opts out of sharding while keeping COVERAGE contract & floor in every worker brief
    const noShardCli = runCli(
      ['audit-plan', '--name', 'noshard-cli', '--host', 'claude', '--cwd', tmpDir, '--no-shard', '--buckets', 'security', '--json'],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(noShardCli.ok, true);
    assert.equal(noShardCli.data.coverageManifest, null);
    for (const m of noShardCli.data.waves[0].plan.members.filter((x) => x.kind === 'worker')) {
      assert.equal(m.shardTargets, undefined);
      assert.ok(m.brief.includes(COVERAGE_FORMAT_TEMPLATE));
      assert.ok(m.brief.includes(AUDIT_COVERAGE_FLOOR_INSTRUCTION));
    }

    // Human CLI output renders Coverage Format & Coverage Shards lines
    const humanCli = runCli(
      ['audit-plan', '--name', 'human-cli', '--host', 'claude', '--cwd', tmpDir, '--buckets', 'security'],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(humanCli.ok, true);
    assert.match(humanCli.stdout, /Coverage Format: COVERAGE \| file=<repo-rel-path>/);
    assert.match(humanCli.stdout, /Coverage Shards:/);

    // Invalid --max-shard-kb fails closed
    for (const badKb of ['0', '-5', '99999', 'abc']) {
      assert.throws(
        () => runCli(['audit-plan', '--cwd', tmpDir, '--max-shard-kb', badKb, '--json'], { cwd: tmpDir, env: {} }),
        /Invalid --max-shard-kb/
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('report aggregates COVERAGE and NOT CHECKED across boards, gates PROVISIONAL (LOW COVERAGE) posture, and renders Audit Coverage & Confidence across Markdown, HTML, SVG, and CLI', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-report-coverage-'));
  try {
    const dashDir = path.join(tmpDir, 'dashboard');
    fs.mkdirSync(dashDir, { recursive: true });
    // Unrelated directory outside --target dashboard to verify scoped target + trust-boundary filtering
    fs.mkdirSync(path.join(tmpDir, 'unrelated-cli'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'unrelated-cli', 'main.py'), 'print("outside")\n', 'utf8');

    const makeLines = (lineCount, lineBytes = 100) => {
      const padLen = Math.max(1, lineBytes - 10);
      const out = [];
      for (let i = 1; i <= lineCount; i += 1) {
        out.push(`r${String(i).padStart(7, '0')}=${'x'.repeat(padLen)}`);
      }
      return `${out.join('\n')}\n`;
    };

    // Total in `dashboard`: 1000 lines * 100 B = 100,000 B total
    //   - App.jsx: 600 lines (60,000 B)
    //   - app.py: 150 lines (15,000 B) [trust boundary]
    //   - sharepoint_pilot_production.py: 150 lines (15,000 B) [trust boundary]
    //   - shared_confirmation_production.py: 100 lines (10,000 B) [trust boundary]
    const appJsxContent = makeLines(600, 100);
    const appPyContent = makeLines(150, 100);
    const spContent = makeLines(150, 100);
    const confirmContent = makeLines(100, 100);

    fs.writeFileSync(path.join(dashDir, 'App.jsx'), appJsxContent, 'utf8');
    fs.writeFileSync(path.join(dashDir, 'app.py'), appPyContent, 'utf8');
    fs.writeFileSync(path.join(dashDir, 'sharepoint_pilot_production.py'), spContent, 'utf8');
    fs.writeFileSync(path.join(dashDir, 'shared_confirmation_production.py'), confirmContent, 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, '.neckbeard.json'),
      JSON.stringify({
        trust_boundaries: [
          'dashboard/app.py->mongodb,sharepoint',
          'dashboard/sharepoint_pilot_production.py',
          'dashboard/shared_confirmation_production.py',
          'unrelated-cli/main.py',
        ],
      }),
      'utf8'
    );

    // 1. Shallow Run (~15% byte coverage):
    //   - Wave 1: TinFoil reads `dashboard/app.py` in full (15,000 / 100,000 B = 15%), posts 1 finding;
    //     EdgeLord posts NO_FINDINGS with 0 COVERAGE lines (must appear in byAgent at 0%).
    //   - Wave 2: Hipster only greps `dashboard/App.jsx` (`mode=grep`) and lists
    //     `dashboard/shared_confirmation_production.py` under legacy `## NOT CHECKED`;
    //     `dashboard/sharepoint_pilot_production.py` is completely untouched.
    let shallowW1 = '';
    shallowW1 = appendBoardPost(shallowW1, 'dash-cov-w1', 1, 'coordinator', 'all', 'Wave 1 started.');
    shallowW1 = appendBoardPost(
      shallowW1,
      'dash-cov-w1',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        "FINDING | severity=high | bucket=security | risk=breach | title=Wildcard CORS Policy | location=dashboard/app.py:42 | evidence=CORS(app, origins='*') allows arbitrary origins | recommendation=Restrict allowed origins",
        'COVERAGE | file=dashboard/app.py | lines=all | mode=full',
      ].join('\n')
    );
    shallowW1 = appendBoardPost(shallowW1, 'dash-cov-w1', 3, 'edgelord-audit', 'coordinator', 'NO_FINDINGS');

    let shallowW2 = '';
    shallowW2 = appendBoardPost(shallowW2, 'dash-cov-w2', 1, 'coordinator', 'all', 'Wave 2 started.');
    shallowW2 = appendBoardPost(
      shallowW2,
      'dash-cov-w2',
      2,
      'hipster-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=dashboard/App.jsx | lines=all | mode=grep | reason=skimmed with rg <script>alert(1)</script>',
        '',
        '## NOT CHECKED',
        '- `dashboard/shared_confirmation_production.py` — deferred due to time budget',
      ].join('\n')
    );

    const w1Path = path.join(tmpDir, 'shallow-w1.md');
    const w2Path = path.join(tmpDir, 'shallow-w2.md');
    fs.writeFileSync(w1Path, shallowW1, 'utf8');
    fs.writeFileSync(w2Path, shallowW2, 'utf8');

    const shallowReport = aggregateCrewReport({
      boards: ['shallow-w1.md', 'shallow-w2.md'],
      cwd: tmpDir,
      target: 'dashboard',
      title: 'Dashboard Shallow Audit',
    });

    assert.equal(shallowReport.coverage.available, true);
    assert.equal(shallowReport.coverage.totalFiles, 4);
    assert.equal(shallowReport.coverage.totalBytes, 100000);
    assert.equal(shallowReport.coverage.fullReadBytes, 15000);
    assert.equal(shallowReport.coverage.byteCoveragePct, 15);
    assert.equal(shallowReport.coverage.fileCoveragePct, 25);
    assert.equal(shallowReport.coverage.trustBoundaryTotal, 3);
    assert.equal(shallowReport.coverage.trustBoundaryRead, 1);
    assert.deepEqual(shallowReport.coverage.unreadTrustBoundaryFiles.sort(), [
      'dashboard/shared_confirmation_production.py',
      'dashboard/sharepoint_pilot_production.py',
    ]);
    assert.deepEqual(shallowReport.coverage.grepOnlyFiles, ['dashboard/App.jsx']);
    assert.deepEqual(shallowReport.coverage.skippedFiles, ['dashboard/shared_confirmation_production.py']);
    assert.equal(shallowReport.coverage.isProvisional, true);
    assert.equal(shallowReport.coverage.provisionalReasons.length, 2);
    assert.ok(
      shallowReport.overallPosture.includes(PROVISIONAL_POSTURE_TAG),
      `expected overallPosture to include '${PROVISIONAL_POSTURE_TAG}', got '${shallowReport.overallPosture}'`
    );

    // Verify per-agent coverage includes TinFoil (15%), Hipster (0% full, 1 grep, 1 skipped), and EdgeLord (0%, 0 entries)
    const agentCovByHandle = Object.fromEntries(shallowReport.coverage.byAgent.map((a) => [a.handle, a]));
    assert.equal(agentCovByHandle['tinfoil-audit'].displayName, 'TinFoil');
    assert.equal(agentCovByHandle['tinfoil-audit'].byteCoveragePct, 15);
    assert.equal(agentCovByHandle['tinfoil-audit'].fullReadFiles, 1);
    assert.equal(agentCovByHandle['hipster-audit'].displayName, 'Hipster');
    assert.equal(agentCovByHandle['hipster-audit'].byteCoveragePct, 0);
    assert.equal(agentCovByHandle['hipster-audit'].grepCount, 1);
    assert.equal(agentCovByHandle['hipster-audit'].skippedCount, 1);
    assert.equal(agentCovByHandle['edgelord-audit'].displayName, 'EdgeLord');
    assert.equal(agentCovByHandle['edgelord-audit'].entryCount, 0);
    assert.equal(agentCovByHandle['edgelord-audit'].byteCoveragePct, 0);

    // Markdown, HTML, SVG, and CLI rendering verification on provisional report
    const mdA = renderMarkdownReport(shallowReport);
    const mdB = renderExecutiveMarkdownReport(shallowReport);
    assert.equal(mdA, mdB);
    assert.ok(mdA.includes('## Audit Coverage & Confidence'));
    assert.ok(
      mdA.indexOf('## Audit Coverage & Confidence') > mdA.indexOf('## Findings by Bucket'),
      'Markdown Audit Coverage & Confidence must render toward the bottom after Findings by Bucket'
    );
    assert.ok(mdA.includes('> [!WARNING]'));
    assert.ok(mdA.includes('PROVISIONAL (LOW COVERAGE)'));
    assert.ok(mdA.includes('Unread Trust-Boundary Alert (2):'));
    assert.ok(mdA.includes('`dashboard/sharepoint_pilot_production.py`'));
    assert.ok(mdA.includes('`dashboard/App.jsx`'));
    assert.ok(mdA.includes('| **TinFoil** | `@tinfoil-audit` |'));
    assert.ok(mdA.includes('| **Hipster** | `@hipster-audit` |'));
    assert.ok(!mdA.includes('Built with The Crew'));

    const htmlA = renderHtmlReport(shallowReport, { theme: 'light' });
    const htmlB = renderExecutiveHtmlReport(shallowReport, { theme: 'light' });
    assert.equal(htmlA, htmlB);
    assert.ok(htmlA.includes('Audit Coverage &amp; Confidence'));
    const htmlSecIdx = htmlA.indexOf('<h2>Security &amp; Compliance');
    const htmlProdIdx = htmlA.indexOf('<h2>Product Value &amp; Delivery');
    const htmlCovIdx = htmlA.indexOf('Audit Coverage &amp; Confidence');
    assert.ok(htmlSecIdx > 0 && htmlProdIdx > htmlSecIdx, 'HTML must include all findings buckets');
    assert.ok(
      htmlCovIdx > htmlProdIdx,
      'HTML/PDF Audit Coverage & Confidence must appear at the bottom after all findings buckets'
    );
    assert.ok(htmlA.includes('PROVISIONAL (LOW COVERAGE)'));
    assert.ok(htmlA.includes('Unread Trust-Boundary Files (2):'));
    assert.ok(htmlA.includes('dashboard/sharepoint_pilot_production.py'));
    assert.ok(!htmlA.includes('<script>alert(1)</script>'));
    assert.ok(!htmlA.includes('Built with The Crew'));

    for (const theme of ['light', 'dark']) {
      const svgs = renderExecutiveSvgBundle(shallowReport, theme);
      assert.ok(svgs['risk-scorecard.svg'].includes('PROVISIONAL (LOW COVERAGE)'));
      assert.ok(!svgs['risk-scorecard.svg'].includes('style="'));
    }

    const humanText = formatAggregateReportHuman(shallowReport);
    assert.ok(humanText.includes('PROVISIONAL (LOW COVERAGE)'));
    assert.ok(humanText.includes('Audit Coverage & Confidence: PROVISIONAL (LOW COVERAGE)'));
    assert.ok(humanText.includes('Unread Trust-Boundary Files (2):'));
    assert.ok(humanText.includes('Grep-Only Files (1): dashboard/App.jsx'));
    assert.ok(humanText.includes('Per-Agent Coverage:'));
    assert.ok(humanText.includes('TinFoil (@tinfoil-audit): 15% bytes'));

    // CLI `--json` and repeat run with `--out` / `--html` inside `dashboard` target dir
    const cliShallowJson = runCli(
      [
        'report',
        '--cwd', tmpDir,
        '--target', 'dashboard',
        '--boards', 'shallow-w1.md,shallow-w2.md',
        '--out', 'dashboard/audit-report.md',
        '--html', 'dashboard/audit-report.html',
        '--json',
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliShallowJson.ok, true);
    assert.ok(Buffer.byteLength(cliShallowJson.stdout, 'utf8') <= MAX_REPORT_OUTPUT_BYTES);
    const parsedShallowJson = JSON.parse(cliShallowJson.stdout);
    assert.equal(parsedShallowJson.coverage.isProvisional, true);
    assert.equal(parsedShallowJson.coverage.byteCoveragePct, 15);
    assert.ok(parsedShallowJson.overallPosture.includes(PROVISIONAL_POSTURE_TAG));

    // Re-running CLI when `dashboard/audit-report.md` and `dashboard/audit-report.html` already exist on disk
    // excludes those output artifacts so `totalFiles` stays 4 and `totalBytes` stays 100,000
    const cliRepeatHuman = runCli(
      [
        'report',
        '--cwd', tmpDir,
        '--target', 'dashboard',
        '--boards', 'shallow-w1.md,shallow-w2.md',
        '--out', 'dashboard/audit-report.md',
        '--html', 'dashboard/audit-report.html',
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliRepeatHuman.ok, true);
    assert.ok(cliRepeatHuman.stdout.includes('bytes=15% (15000/100000 B)'));
    assert.ok(cliRepeatHuman.stdout.includes('files=25% (1/4 full'));

    // Clean up report artifacts from `dashboard/` before testing high-coverage scenarios
    fs.rmSync(path.join(dashDir, 'audit-report.md'), { force: true });
    fs.rmSync(path.join(dashDir, 'audit-report.html'), { force: true });

    // 2. High Byte Coverage (75% >= 50%) WITH 1 Unread Trust-Boundary File -> STILL PROVISIONAL
    let highBytesMissingTb = '';
    highBytesMissingTb = appendBoardPost(
      highBytesMissingTb,
      'dash-missing-tb',
      1,
      'hipster-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=dashboard/App.jsx | lines=1-350 | mode=full',
        'COVERAGE | file=dashboard/App.jsx | lines=300-600 | mode=full',
        'COVERAGE | file=dashboard/app.py | lines=all | mode=full',
      ].join('\n')
    );
    const missingTbReport = aggregateCrewReport({
      boards: [highBytesMissingTb],
      cwd: tmpDir,
      target: 'dashboard',
    });
    assert.equal(missingTbReport.coverage.byteCoveragePct, 75);
    assert.equal(missingTbReport.coverage.unreadTrustBoundaryFiles.length, 2);
    assert.equal(missingTbReport.coverage.isProvisional, true);
    assert.ok(missingTbReport.overallPosture.includes(PROVISIONAL_POSTURE_TAG));

    // 3. Authoritative Run: all 3 trust-boundary files read in full (including split shards) + >= 50% byte coverage
    let fullBoard = '';
    fullBoard = appendBoardPost(
      fullBoard,
      'dash-verified',
      1,
      'neckbeard-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=dashboard/app.py | lines=1-80 | mode=full',
        'COVERAGE | file=dashboard/sharepoint_pilot_production.py | lines=all | mode=full',
      ].join('\n')
    );
    fullBoard = appendBoardPost(
      fullBoard,
      'dash-verified',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=dashboard/app.py | lines=81-150 | mode=full',
        'COVERAGE | file=dashboard/shared_confirmation_production.py | lines=all | mode=full',
      ].join('\n')
    );
    fullBoard = appendBoardPost(
      fullBoard,
      'dash-verified',
      3,
      'hipster-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=dashboard/App.jsx | lines=1-300 | mode=full',
      ].join('\n')
    );
    // 15,000 + 15,000 + 10,000 + 30,000 (half of App.jsx) = 70,000 / 100,000 = 70% bytes >= 50%, 3/3 trust boundaries read in full!
    const verifiedReport = aggregateCrewReport({
      boards: [fullBoard],
      cwd: tmpDir,
      target: 'dashboard',
    });
    assert.equal(verifiedReport.coverage.available, true);
    assert.equal(verifiedReport.coverage.byteCoveragePct, 70);
    assert.equal(verifiedReport.coverage.trustBoundaryTotal, 3);
    assert.equal(verifiedReport.coverage.trustBoundaryRead, 3);
    assert.deepEqual(verifiedReport.coverage.unreadTrustBoundaryFiles, []);
    assert.equal(verifiedReport.coverage.isProvisional, false);
    assert.deepEqual(verifiedReport.coverage.provisionalReasons, []);
    assert.equal(verifiedReport.overallPosture, 'Low Risk');
    assert.ok(renderMarkdownReport(verifiedReport).includes('`VERIFIED COVERAGE`'));
    assert.ok(renderHtmlReport(verifiedReport).includes('VERIFIED COVERAGE'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('closed-loop audit-plan sharding -> worker COVERAGE execution -> report stitches split mega-file shards and gates provisional vs authoritative posture', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-closed-loop-cov-'));
  try {
    const buildExactBytes = (bytes, lines, tag) => {
      const base = Math.floor(bytes / lines);
      const rem = bytes - base * lines;
      const out = [];
      for (let i = 0; i < lines; i += 1) {
        const len = base + (i < rem ? 1 : 0);
        const prefix = `${tag}_${String(i + 1).padStart(5, '0')}=`;
        out.push(`${prefix}${'z'.repeat(len - prefix.length - 1)}`);
      }
      return `${out.join('\n')}\n`;
    };

    // 180 KB App.jsx + 148 KB app.py + trust-boundary Python bridges + small helper
    fs.writeFileSync(path.join(tmpDir, 'App.jsx'), buildExactBytes(180 * 1024, 2400, 'ui'), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'app.py'), buildExactBytes(148 * 1024, 1800, 'py'), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'sharepoint_pilot_production.py'),
      buildExactBytes(16 * 1024, 320, 'sp'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'shared_confirmation_production.py'),
      buildExactBytes(12 * 1024, 240, 'cf'),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'small_helper.js'), buildExactBytes(4 * 1024, 80, 'sm'), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, '.neckbeard.json'),
      JSON.stringify({
        trust_boundaries: [
          'app.py->sharepoint,mongodb',
          'sharepoint_pilot_production.py',
          'shared_confirmation_production.py',
        ],
      }),
      'utf8'
    );

    const plan = planFullCrewAudit({
      name: 'closed-loop-audit',
      host: 'antigravity',
      cwd: tmpDir,
      target: ['.'],
      personas: ['tinfoil', 'edgelord', 'neckbeard', 'hipster'],
      skillPaths: {},
    });
    assert.equal(plan.waveCount, 1);
    assert.ok(plan.coverageManifest);

    // Execute every assigned shard directly from `plan.waves[0].plan.members`:
    //   - Run A (shallow): Hipster greps its assigned App.jsx shard(s) and other workers skip app.py shards
    let shallowBoard = plan.waves[0].plan.board;
    for (const member of plan.waves[0].plan.members) {
      if (member.kind !== 'worker') continue;
      const lines = ['NO_FINDINGS'];
      for (const target of member.shardTargets || []) {
        const colonIdx = target.lastIndexOf(':');
        const file = colonIdx > 0 ? target.slice(0, colonIdx) : target;
        const range = colonIdx > 0 ? target.slice(colonIdx + 1) : 'all';
        if (file === 'App.jsx') {
          lines.push(`COVERAGE | file=${file} | lines=${range} | mode=grep | reason=rg skim`);
        } else if (file === 'sharepoint_pilot_production.py' || file === 'shared_confirmation_production.py') {
          lines.push(`COVERAGE | file=${file} | lines=${range} | mode=full`);
        } else {
          lines.push(`COVERAGE | file=${file} | lines=${range} | mode=skipped | reason=time cap`);
        }
      }
      shallowBoard = appendBoardPost(
        shallowBoard,
        plan.waves[0].flashmob,
        parseBoard(shallowBoard).posts.length + 1,
        member.handle,
        'coordinator',
        lines.join('\n')
      );
    }

    const shallowReport = aggregateCrewReport({ boards: [shallowBoard], cwd: tmpDir });
    assert.equal(shallowReport.coverage.isProvisional, true);
    assert.ok(shallowReport.coverage.byteCoveragePct < 50);
    assert.deepEqual(shallowReport.coverage.unreadTrustBoundaryFiles, ['app.py']);
    assert.deepEqual(shallowReport.coverage.grepOnlyFiles, ['App.jsx']);
    assert.ok(shallowReport.overallPosture.includes(PROVISIONAL_POSTURE_TAG));

    //   - Run B (authoritative): Every worker reads all assigned shards in full -> split app.py & App.jsx shards stitch to 100%
    let fullBoard = plan.waves[0].plan.board;
    for (const member of plan.waves[0].plan.members) {
      if (member.kind !== 'worker') continue;
      const lines = ['NO_FINDINGS'];
      for (const target of member.shardTargets || []) {
        const colonIdx = target.lastIndexOf(':');
        const file = colonIdx > 0 ? target.slice(0, colonIdx) : target;
        const range = colonIdx > 0 ? target.slice(colonIdx + 1) : 'all';
        lines.push(`COVERAGE | file=${file} | lines=${range} | mode=full`);
      }
      fullBoard = appendBoardPost(
        fullBoard,
        plan.waves[0].flashmob,
        parseBoard(fullBoard).posts.length + 1,
        member.handle,
        'coordinator',
        lines.join('\n')
      );
    }

    const authoritativeReport = aggregateCrewReport({ boards: [fullBoard], cwd: tmpDir });
    assert.equal(authoritativeReport.coverage.byteCoveragePct, 100);
    assert.equal(authoritativeReport.coverage.fileCoveragePct, 100);
    assert.equal(authoritativeReport.coverage.trustBoundaryTotal, 3);
    assert.equal(authoritativeReport.coverage.trustBoundaryRead, 3);
    assert.deepEqual(authoritativeReport.coverage.unreadTrustBoundaryFiles, []);
    assert.equal(authoritativeReport.coverage.isProvisional, false);
    assert.equal(authoritativeReport.overallPosture, 'Low Risk');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadBaselineFindings loads report JSON and multi-board Markdown deterministically with stable BASE-### IDs and fail-closed fs-safe guards', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-baseline-load-'));
  try {
    const { b1, b2 } = buildTwoWaveSampleBoards();
    const report = aggregateCrewReport({ boards: [b1, b2], title: 'Prior Run 1', target: 'src' });
    const capped = capAggregateReport(report);

    const realDir = path.join(tmpDir, 'prior');
    fs.mkdirSync(realDir, { recursive: true });
    const fullReportPath = path.join(realDir, 'prior-report-full.json');
    const cappedReportPath = path.join(realDir, 'prior-report-capped.json');
    const board1Path = path.join(realDir, 'w1-board.md');
    const board2Path = path.join(realDir, 'w2-board.md');
    fs.writeFileSync(fullReportPath, JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(cappedReportPath, JSON.stringify(capped, null, 2), 'utf8');
    fs.writeFileSync(board1Path, b1, 'utf8');
    fs.writeFileSync(board2Path, b2, 'utf8');

    // 1. Load from full report JSON -> deterministic BASE-001..BASE-008
    const fromFull = loadBaselineFindings(fullReportPath, { cwd: tmpDir });
    assert.equal(fromFull.length, 8);
    assert.equal(fromFull[0].baselineId, 'BASE-001');
    assert.equal(fromFull[0].priorId, 'F-01');
    assert.equal(fromFull[0].location, 'src/api/admin.js:42');
    assert.equal(fromFull[0].normPath, 'src/api/admin.js');
    assert.equal(fromFull[0].lineStart, 42);
    assert.equal(fromFull[0].lineEnd, 42);
    assert.equal(fromFull[7].baselineId, 'BASE-008');

    // 2. Load from capped `crew-flashmob report --json` output (string sources)
    const fromCapped = loadBaselineFindings([cappedReportPath], { cwd: tmpDir });
    assert.equal(fromCapped.length, capped.findings.length);
    assert.equal(fromCapped[0].baselineId, 'BASE-001');
    assert.ok(fromCapped[0].sources.some((s) => s.personaId === 'tinfoil'));

    // 3. Load from multiple board.md files -> deterministic regardless of input order
    const fromBoardsAB = loadBaselineFindings([board1Path, board2Path], { cwd: tmpDir });
    const fromBoardsBA = loadBaselineFindings([board2Path, board1Path], { cwd: tmpDir });
    assert.equal(fromBoardsAB.length, 8);
    assert.deepEqual(
      fromBoardsAB.map((f) => `${f.baselineId}:${f.title}:${f.location}`),
      fromBoardsBA.map((f) => `${f.baselineId}:${f.title}:${f.location}`)
    );

    // 4. Preserves existing baselineId values and avoids collisions with auto-allocated IDs
    const customJsonPath = path.join(realDir, 'custom-ids.json');
    fs.writeFileSync(
      customJsonPath,
      JSON.stringify({
        findings: [
          { title: 'First without explicit id', severity: 'high', bucket: 'security', location: 'src/a.js:10' },
          { baselineId: 'BASE-001', title: 'Pinned to BASE-001', severity: 'critical', bucket: 'security', location: 'src/b.js:20' },
          { baselineId: 'CUSTOM-9', title: 'Custom prefix id', severity: 'medium', bucket: 'usability', location: 'src/c.js:30' },
        ],
      }),
      'utf8'
    );
    const fromCustom = loadBaselineFindings(customJsonPath, { cwd: tmpDir });
    assert.deepEqual(
      fromCustom.map((f) => f.baselineId),
      ['BASE-002', 'BASE-001', 'CUSTOM-9']
    );

    // 5. Fail-closed on symlinked file, symlinked ancestor, `..` traversal, and > 8 MiB file
    const symlinkFile = path.join(tmpDir, 'baseline-link.json');
    const symlinkDir = path.join(tmpDir, 'dir-link');
    fs.symlinkSync(fullReportPath, symlinkFile);
    fs.symlinkSync(realDir, symlinkDir);

    assert.throws(() => loadBaselineFindings(symlinkFile, { cwd: tmpDir }), /symlink/i);
    assert.throws(
      () => loadBaselineFindings(path.join(symlinkDir, 'prior-report-full.json'), { cwd: tmpDir }),
      /symlink/i
    );
    assert.throws(
      () =>
        loadBaselineFindings(
          `${symlinkDir}${path.sep}..${path.sep}prior${path.sep}prior-report-full.json`,
          { cwd: tmpDir }
        ),
      /symlink/i
    );

    const oversizedPath = path.join(realDir, 'oversized.json');
    const fd = fs.openSync(oversizedPath, 'w');
    try {
      fs.ftruncateSync(fd, MAX_BASELINE_BYTES + 16);
    } finally {
      fs.closeSync(fd);
    }
    assert.throws(() => loadBaselineFindings(oversizedPath, { cwd: tmpDir }), /exceeds/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('planFullCrewAudit({ baseline }) and CLI audit-plan --baseline isolate baseline-verifier, keep discovery workers 100% blind, and pass board audit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-baseline-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src', 'api'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'api', 'admin.js'), 'export function adminExport() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), 'export const app = true;\n', 'utf8');

    const priorReportPath = path.join(tmpDir, 'prior-report.json');
    const priorFindings = [
      {
        id: 'F-01',
        title: 'SecretBaselineToken Unauthenticated Admin Export <!-- hostile -->',
        severity: 'critical',
        bucket: 'security',
        location: 'src/api/admin.js:42',
        evidence: 'Missing auth check',
      },
      {
        id: 'F-02',
        title: 'UniqueBaselineCORS Wildcard Origin',
        severity: 'high',
        bucket: 'security',
        location: 'src/app.js:12',
        evidence: 'allow_origins=["*"]',
      },
    ];
    fs.writeFileSync(priorReportPath, JSON.stringify({ findings: priorFindings }, null, 2), 'utf8');

    const auditPlan = planFullCrewAudit({
      name: 'reverify-run',
      host: 'antigravity',
      cwd: tmpDir,
      target: ['.'],
      personas: ['tinfoil', 'edgelord', 'neckbeard', 'hipster'],
      baseline: [priorReportPath],
      skillPaths: {},
    });

    assert.equal(auditPlan.totalAgents, 5);
    assert.equal(auditPlan.waveCount, 1);
    assert.equal(auditPlan.baselineCheckFormat, BASELINE_CHECK_FORMAT_TEMPLATE);
    assert.equal(auditPlan.baseline.verifierHandle, BASELINE_VERIFIER_HANDLE);
    assert.equal(auditPlan.baseline.findingCount, 2);
    assert.deepEqual(auditPlan.baseline.findingIds, ['BASE-001', 'BASE-002']);

    // Prior report stored in cwd must NOT leak into discovery shards
    assert.ok(auditPlan.coverageManifest);
    for (const shard of auditPlan.coverageManifest.shards) {
      assert.equal(shard.targets.some((t) => t.includes('prior-report.json')), false);
    }

    const workers = auditPlan.waves[0].plan.members.filter((m) => m.kind === 'worker');
    const verifier = workers.find((w) => w.handle === BASELINE_VERIFIER_HANDLE);
    const discoveryWorkers = workers.filter((w) => w.handle !== BASELINE_VERIFIER_HANDLE);

    assert.ok(verifier, 'expected dedicated baseline-verifier slice');
    assert.equal(verifier.writes, false);
    assert.equal(verifier.personaId, 'edgelord');
    assert.equal(verifier.role, 'audit');
    assert.equal(verifier.spawn, 'research');
    assert.equal(verifier.baselineVerifier, true);
    assert.deepEqual(verifier.baselineFindingIds, ['BASE-001', 'BASE-002']);
    assert.ok(verifier.brief.includes('BASE-001'));
    assert.ok(verifier.brief.includes('BASE-002'));
    assert.ok(verifier.brief.includes('BASELINE_CHECK | id=<BASE-###>'));
    assert.ok(verifier.brief.includes('UniqueBaselineCORS'));
    assert.equal(verifier.brief.includes('<!--'), false, 'hostile HTML comment must be neutralized in brief');

    assert.equal(discoveryWorkers.length, 4);
    for (const dw of discoveryWorkers) {
      assert.equal(dw.writes, false);
      assert.equal(dw.brief.includes('BASE-001'), false, `${dw.handle} brief leaked BASE-001`);
      assert.equal(dw.brief.includes('BASE-002'), false, `${dw.handle} brief leaked BASE-002`);
      assert.equal(dw.brief.includes('SecretBaselineToken'), false, `${dw.handle} brief leaked prior title`);
      assert.equal(dw.brief.includes('UniqueBaselineCORS'), false, `${dw.handle} brief leaked prior title`);
      assert.equal(dw.brief.includes('BASELINE_CHECK'), false, `${dw.handle} brief leaked BASELINE_CHECK`);
    }

    // Resulting seeded & completed wave board passes all 3 board audit gates (including disjointOwnership)
    assert.equal(
      auditBoard({ boardText: auditPlan.waves[0].plan.board, plan: auditPlan }).gates.disjointOwnership,
      true
    );
    let completedBoard = auditPlan.waves[0].plan.board;
    for (const dw of discoveryWorkers) {
      completedBoard = appendBoardPost(
        completedBoard,
        auditPlan.waves[0].flashmob,
        parseBoard(completedBoard).posts.length + 1,
        dw.handle,
        'coordinator',
        'NO_FINDINGS'
      );
    }
    completedBoard = appendBoardPost(
      completedBoard,
      auditPlan.waves[0].flashmob,
      parseBoard(completedBoard).posts.length + 1,
      BASELINE_VERIFIER_HANDLE,
      'coordinator',
      [
        'BASELINE_CHECK | id=BASE-001 | status=persisting | location=src/api/admin.js:42 | evidence=still unauthenticated',
        'BASELINE_CHECK | id=BASE-002 | status=fixed | location=src/app.js:12 | evidence=restricted origins list',
      ].join('\n')
    );
    for (const v of auditPlan.waves[0].plan.members.filter((m) => m.kind === 'verifier')) {
      completedBoard = appendBoardPost(
        completedBoard,
        auditPlan.waves[0].flashmob,
        parseBoard(completedBoard).posts.length + 1,
        v.handle,
        'coordinator',
        'PASS'
      );
    }

    const boardAuditReport = auditBoard({ boardText: completedBoard, plan: auditPlan });
    assert.equal(boardAuditReport.readyToLand, true);
    assert.deepEqual(boardAuditReport.gates, {
      disjointOwnership: true,
      verified1to4: true,
      idempotentBoard: true,
    });
    const boardOnlyReport = auditBoard({ boardText: completedBoard });
    assert.equal(boardOnlyReport.readyToLand, true);
    assert.equal(boardOnlyReport.gates.disjointOwnership, true);

    // CLI `audit-plan --baseline` wiring (JSON + human output)
    const cliJson = runCli(
      [
        'audit-plan',
        '--name',
        'cli-baseline-test',
        '--host',
        'antigravity',
        '--personas',
        'tinfoil,hipster',
        '--baseline',
        'prior-report.json',
        '--cwd',
        tmpDir,
        '--json',
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliJson.ok, true);
    const parsedCli = JSON.parse(cliJson.stdout);
    assert.equal(parsedCli.totalAgents, 3);
    assert.equal(parsedCli.baseline.verifierHandle, BASELINE_VERIFIER_HANDLE);
    assert.deepEqual(parsedCli.baseline.findingIds, ['BASE-001', 'BASE-002']);

    const cliHuman = runCli(
      [
        'audit-plan',
        '--name',
        'cli-baseline-test',
        '--host',
        'antigravity',
        '--personas',
        'tinfoil,hipster',
        '--baseline',
        'prior-report.json',
        '--cwd',
        tmpDir,
      ],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliHuman.ok, true);
    assert.match(cliHuman.stdout, /Baseline Re-Verification: 2 prior finding\(s\) -> @baseline-verifier/);
    assert.match(cliHuman.stdout, /Baseline Check Format: BASELINE_CHECK/);

    // Clean baseline with 0 findings does not append an idle baseline-verifier
    const emptyPath = path.join(tmpDir, 'empty-report.json');
    fs.writeFileSync(emptyPath, JSON.stringify({ findings: [] }), 'utf8');
    const emptyPlan = planFullCrewAudit({
      name: 'empty-baseline',
      host: 'claude',
      cwd: tmpDir,
      personas: ['tinfoil'],
      baseline: [emptyPath],
      skillPaths: {},
    });
    assert.equal(emptyPlan.totalAgents, 1);
    assert.equal(emptyPlan.baseline.verifierHandle, null);
    assert.equal(emptyPlan.baseline.findingCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseBaselineChecks, computeBaselineDelta, and report --baseline render 4-way Baseline Regression Delta safely within <= 8 KiB JSON', () => {
  const sampleBody = [
    'Baseline check format: BASELINE_CHECK | id=<BASE-###> | status=persisting|fixed|unable_to_verify | location=<path:lines> | evidence=<proof>',
    '```markdown',
    'BASELINE_CHECK | id=BASE-999 | status=fixed | location=ignored.js:1 | evidence=inside code fence',
    '```',
    'BASELINE_CHECK | id=BASE-001 | status=persisting | location=src/api/auth.js:42 | evidence=still allows a || b bypass',
    '- BASELINE_CHECK | id=BASE-002 | status=fixed | evidence=removed fallback in src/api/auth.js:90 <script>alert(1)</script>',
    '`BASELINE_CHECK | id=BASE-003 | status=fixed | location=src/ui.js:10 | evidence=`',
    'BASELINE_CHECK | id=BASE-004 | status=unable-to-verify | location=src/legacy.js:5 | evidence=file relocated',
    'BASELINE_CHECK | id=BASE-005 | status=bogus_status | location=src/x.js:1 | evidence=ignored',
  ].join('\n');

  const checks = parseBaselineChecks(sampleBody, { handle: BASELINE_VERIFIER_HANDLE, board: 'run2', postNumber: 3 });
  assert.equal(checks.length, 4);
  assert.deepEqual(
    checks.map((c) => [c.id, c.status]),
    [
      ['BASE-001', 'persisting'],
      ['BASE-002', 'fixed'],
      ['BASE-003', 'fixed'],
      ['BASE-004', 'unable_to_verify'],
    ]
  );
  assert.equal(checks[0].evidence, 'still allows a || b bypass');
  assert.equal(checks[1].location, '');
  assert.equal(checks[2].evidence, '');

  // O(N) adversarial resilience on huge malformed input
  const t0 = performance.now();
  const advChecks = parseBaselineChecks(`BASELINE_CHECK | id=${'A'.repeat(20000)} | status=fixed | evidence=${'|'.repeat(20000)}`);
  assert.equal(advChecks.length, 0);
  assert.ok(performance.now() - t0 < 50);

  // Edge cases in computeBaselineDelta:
  //   - BASE-001: persisting via BASELINE_CHECK
  //   - BASE-002: fixed with concrete evidence
  //   - BASE-003: status=fixed with EMPTY evidence -> notRechecked (file covered = true)
  //   - BASE-004: unable_to_verify -> notRechecked (file covered = false)
  //   - BASE-005: re-reported in Run 2 despite conflicting status=fixed check -> persisting (conflictingFixedCheck: true)
  const delta = computeBaselineDelta(
    [
      { baselineId: 'BASE-001', title: 'Auth bypass', severity: 'critical', bucket: 'security', location: 'src/api/auth.js:42' },
      { baselineId: 'BASE-002', title: 'Token fallback', severity: 'high', bucket: 'security', location: 'src/api/auth.js:90' },
      { baselineId: 'BASE-003', title: 'Missing aria label', severity: 'medium', bucket: 'usability', location: 'src/ui.js:10' },
      { baselineId: 'BASE-004', title: 'Legacy SQL concat', severity: 'high', bucket: 'security', location: 'src/legacy.js:5' },
      { baselineId: 'BASE-005', title: 'Open redirect in login', severity: 'high', bucket: 'security', location: 'src/login.js:15' },
    ],
    [
      { id: 'F-01', title: 'Open redirect in login', severity: 'high', bucket: 'security', location: 'src/login.js:15', evidence: 'unvalidated next param' },
      { id: 'F-02', title: 'Unbounded upload size', severity: 'medium', bucket: 'scalability', location: 'src/upload.js:22', evidence: 'no Content-Length cap' },
    ],
    [
      ...checks,
      { id: 'BASE-005', status: 'fixed', location: 'src/login.js:15', evidence: 'claimed fixed inaccurately' },
    ],
    {
      available: true,
      files: [
        { relPath: 'src/api/auth.js', status: 'full', intervals: [{ start: 1, end: 120 }] },
        { relPath: 'src/ui.js', status: 'full', intervals: [{ start: 1, end: 80 }] },
        { relPath: 'src/legacy.js', status: 'unread', intervals: [] },
      ],
    }
  );

  assert.equal(delta.available, true);
  assert.equal(delta.baselineCount, 5);
  assert.equal(delta.currentCount, 2);
  assert.deepEqual(
    delta.persisting.map((p) => [p.baselineId, p.matchedBy]),
    [
      ['BASE-001', 'baseline_check'],
      ['BASE-005', 'run2_match'],
    ]
  );
  assert.equal(delta.persisting[1].conflictingFixedCheck, true);
  assert.deepEqual(delta.fixed.map((f) => f.baselineId), ['BASE-002']);
  assert.deepEqual(delta.newFindings.map((n) => n.id), ['F-02']);
  assert.deepEqual(
    delta.notRechecked.map((nr) => [nr.baselineId, nr.fileWasCoveredInRun2]),
    [
      ['BASE-003', true],
      ['BASE-004', false],
    ]
  );
  assert.equal(delta.counts.coverageGapNotRechecked, 1);
  assert.equal(
    delta.counts.persisting + delta.counts.fixed + delta.counts.notRechecked,
    delta.baselineCount
  );

  // End-to-end report aggregation, rendering (Markdown/HTML/Human), and CLI `report --baseline`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-report-delta-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'auth.js'), 'line1\nline2\nline3\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'ui.jsx'), 'ui1\nui2\nui3\n', 'utf8');

    const priorPath = path.join(tmpDir, 'prior-report.json');
    fs.writeFileSync(
      priorPath,
      JSON.stringify({
        findings: [
          { id: 'F-01', title: 'Auth Fallback Bypass', severity: 'high', bucket: 'security', location: 'src/auth.js:2', evidence: 'fallback active' },
          { id: 'F-02', title: 'Keyboard Trap in Modal', severity: 'medium', bucket: 'usability', location: 'src/ui.jsx:2', evidence: 'focus stuck' },
        ],
      }),
      'utf8'
    );

    let run2Board = '';
    run2Board = appendBoardPost(run2Board, 'delta-run2', 1, 'coordinator', 'all', 'Run 2 started.');
    run2Board = appendBoardPost(
      run2Board,
      'delta-run2',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=critical | bucket=security | risk=breach | title=New SSRF in Webhook Fetcher | location=src/auth.js:3 | evidence=unvalidated callback URL | recommendation=Restrict egress',
        'COVERAGE | file=src/auth.js | lines=all | mode=full',
      ].join('\n')
    );
    run2Board = appendBoardPost(
      run2Board,
      'delta-run2',
      3,
      BASELINE_VERIFIER_HANDLE,
      'coordinator',
      'BASELINE_CHECK | id=BASE-001 | status=fixed | location=src/auth.js:2 | evidence=removed fallback <script>alert(1)</script>'
    );

    const run2BoardPath = path.join(tmpDir, 'run2-board.md');
    fs.writeFileSync(run2BoardPath, run2Board, 'utf8');

    const report = aggregateCrewReport({
      boards: ['run2-board.md'],
      baseline: ['prior-report.json'],
      cwd: tmpDir,
      title: 'Run 2 Baseline Delta Audit',
    });

    // Baseline file inside cwd must not inflate Run-2 file coverage inventory
    assert.equal(report.coverage.totalFiles, 2);
    assert.equal(report.baselineDelta.available, true);
    assert.equal(report.baselineDelta.counts.persisting, 0);
    assert.equal(report.baselineDelta.counts.fixed, 1);
    assert.equal(report.baselineDelta.counts.newFindings, 1);
    assert.equal(report.baselineDelta.counts.notRechecked, 1);
    assert.equal(report.baselineDelta.notRechecked[0].fileWasCoveredInRun2, false);

    const md = renderMarkdownReport(report);
    assert.ok(md.includes('## Baseline Regression Delta'));
    assert.ok(md.includes('Coverage-Gap Alert:'));
    assert.ok(md.includes('### Fixed (1)'));
    assert.ok(md.includes('### New Findings (1)'));
    assert.ok(md.includes('### Not Rechecked (1)'));
    assert.ok(md.includes('`no (coverage gap)`'));
    assert.ok(!md.includes('Built with The Crew'));

    const html = renderHtmlReport(report, { theme: 'dark' });
    assert.ok(html.includes('Baseline Regression Delta'));
    assert.ok(html.includes('No (Coverage Gap)'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(!html.includes('Built with The Crew'));

    const human = formatAggregateReportHuman(report);
    assert.ok(human.includes('Baseline Regression Delta: persisting=0, fixed=1, new=1, notRechecked=1 (coverageGap=1)'));
    assert.ok(human.includes('fileWasCoveredInRun2=false (COVERAGE GAP)'));

    const cliJson = runCli(
      ['report', '--cwd', tmpDir, '--boards', 'run2-board.md', '--baseline', 'prior-report.json', '--json'],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliJson.ok, true);
    assert.ok(Buffer.byteLength(cliJson.stdout, 'utf8') <= MAX_REPORT_OUTPUT_BYTES);
    const parsedCli = JSON.parse(cliJson.stdout);
    assert.equal(parsedCli.baselineDelta.counts.fixed, 1);
    assert.equal(parsedCli.baselineDelta.counts.notRechecked, 1);
    assert.equal(parsedCli.baselineDelta.notRechecked[0].fileWasCoveredInRun2, false);

    assert.throws(
      () => runCli(['report', '--cwd', tmpDir, '--boards', 'run2-board.md', '--baseline', ' , ', '--json'], { cwd: tmpDir, env: {} }),
      /Missing value for --baseline/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5.3.1: full-crew multi-wave planFullCrewAudit({ baseline }) isolates baseline-verifier, keeps all 15 discovery briefs blind, and passes board audit disjointOwnership', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-baseline-indep-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'dashboard', 'backend'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dashboard', 'frontend', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'dashboard', 'backend', 'app.py'),
      'from flask import Flask\napp = Flask(__name__)\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'dashboard', 'frontend', 'src', 'App.jsx'),
      'export default function App() { return <main />; }\n',
      'utf8'
    );

    // Multi-board prior run containing 5 distinct findings across app.py and App.jsx
    let priorW1 = '';
    priorW1 = appendBoardPost(priorW1, 'prior-w1', 1, 'coordinator', 'all', 'Prior Wave 1');
    priorW1 = appendBoardPost(
      priorW1,
      'prior-w1',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=high | bucket=security | risk=breach | title=SentinelPriorCorsWildcardOrigin | location=dashboard/backend/app.py:42 | evidence=allow_origins=["*"] | recommendation=Restrict CORS origins',
        'FINDING | severity=critical | bucket=security | risk=breach | title=SentinelPriorAuthFallbackBypass | location=dashboard/backend/app.py:980 | evidence=fallback returns admin user | recommendation=Remove fallback branch',
      ].join('\n')
    );

    let priorW2 = '';
    priorW2 = appendBoardPost(priorW2, 'prior-w2', 1, 'coordinator', 'all', 'Prior Wave 2');
    priorW2 = appendBoardPost(
      priorW2,
      'prior-w2',
      2,
      'hipster-audit',
      'coordinator',
      [
        'FINDING | severity=medium | bucket=usability | risk=churn | title=SentinelPriorAppJsxMissingAriaNav | location=dashboard/frontend/src/App.jsx:120 | evidence=nav lacks aria-label | recommendation=Add aria-label',
        'FINDING | severity=medium | bucket=usability | risk=churn | title=SentinelPriorAppJsxUnlabeledFilter | location=dashboard/frontend/src/App.jsx:480 | evidence=inputs lack labels | recommendation=Associate label elements',
        'FINDING | severity=high | bucket=usability | risk=churn | title=SentinelPriorAppJsxKeyboardTrap | location=dashboard/frontend/src/App.jsx:915 | evidence=Escape cannot close drawer | recommendation=Restore focus on Escape',
      ].join('\n')
    );

    const priorW1Path = path.join(tmpDir, 'prior-w1-board.md');
    const priorW2Path = path.join(tmpDir, 'prior-w2-board.md');
    fs.writeFileSync(priorW1Path, priorW1, 'utf8');
    fs.writeFileSync(priorW2Path, priorW2, 'utf8');

    const auditPlan = planFullCrewAudit({
      name: 'full-reverify',
      host: 'antigravity',
      cwd: tmpDir,
      target: ['dashboard'],
      baseline: [priorW1Path, priorW2Path],
      skillPaths: {},
    });

    // 15 discovery personas + 1 dedicated read-only baseline-verifier = 16 workers across 2 <=8-slice waves
    assert.equal(auditPlan.totalAgents, 16);
    assert.equal(auditPlan.waveCount, 2);
    assert.equal(auditPlan.waves[0].sliceCount, 8);
    assert.equal(auditPlan.waves[1].sliceCount, 8);
    assert.equal(auditPlan.baseline.verifierHandle, BASELINE_VERIFIER_HANDLE);
    assert.equal(auditPlan.baseline.findingCount, 5);
    assert.deepEqual(auditPlan.baseline.findingIds, ['BASE-001', 'BASE-002', 'BASE-003', 'BASE-004', 'BASE-005']);

    const sentinelTokens = [
      'BASE-001',
      'BASE-002',
      'BASE-003',
      'BASE-004',
      'BASE-005',
      'SentinelPriorCorsWildcardOrigin',
      'SentinelPriorAuthFallbackBypass',
      'SentinelPriorAppJsxMissingAriaNav',
      'SentinelPriorAppJsxUnlabeledFilter',
      'SentinelPriorAppJsxKeyboardTrap',
      'BASELINE_CHECK',
    ];

    const allWorkers = auditPlan.waves.flatMap((w) => w.plan.members.filter((m) => m.kind === 'worker'));
    const verifiers = allWorkers.filter((m) => m.handle === BASELINE_VERIFIER_HANDLE);
    const discoveryWorkers = allWorkers.filter((m) => m.handle !== BASELINE_VERIFIER_HANDLE);

    assert.equal(verifiers.length, 1, 'exactly one baseline-verifier slice must be scheduled');
    assert.equal(discoveryWorkers.length, 15, 'all 15 discovery workers must be preserved');

    const bv = verifiers[0];
    assert.equal(bv.writes, false);
    assert.equal(bv.baselineVerifier, true);
    assert.equal(bv.spawn, 'research');
    for (const id of ['BASE-001', 'BASE-002', 'BASE-003', 'BASE-004', 'BASE-005']) {
      assert.ok(bv.brief.includes(id), `baseline-verifier brief must include ${id}`);
    }

    // Strict independence: zero discovery persona briefs contain any baseline ID, title, or BASELINE_CHECK
    for (const dw of discoveryWorkers) {
      assert.equal(dw.writes, false);
      for (const token of sentinelTokens) {
        assert.equal(
          dw.brief.includes(token),
          false,
          `discovery worker @${dw.handle} brief leaked baseline token '${token}'`
        );
      }
    }

    // Wave 1 (pure discovery) board must contain zero baseline text anywhere
    for (const token of sentinelTokens) {
      assert.equal(
        auditPlan.waves[0].plan.board.includes(token),
        false,
        `wave 1 discovery board leaked baseline token '${token}'`
      );
    }

    // Every wave passes board audit `disjointOwnership: true` (plan-aware, wave-plan, and board-only)
    for (const wave of auditPlan.waves) {
      assert.equal(auditBoard({ boardText: wave.plan.board, plan: auditPlan }).gates.disjointOwnership, true);
      assert.equal(auditBoard({ boardText: wave.plan.board, plan: wave.plan }).gates.disjointOwnership, true);
      assert.equal(auditBoard({ boardText: wave.plan.board }).gates.disjointOwnership, true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5.3.2: computeBaselineDelta classifies CORS normalized-path match (persisting), BASELINE_CHECK auth fix (fixed), new SQLi (newFindings), and 3 unread App.jsx a11y defects (notRechecked)', () => {
  const baselineFindings = [
    {
      baselineId: 'BASE-001',
      title: 'Permissive CORS Wildcard Origin Policy',
      severity: 'high',
      bucket: 'security',
      location: '/Users/alice/proj/dashboard/backend/app.py:42',
      evidence: 'allow_origins=["*"] with credentials enabled',
    },
    {
      baselineId: 'BASE-002',
      title: 'Insecure Auth Fallback Bypass',
      severity: 'critical',
      bucket: 'security',
      location: 'dashboard/backend/app.py:980',
      evidence: 'Missing token falls back to default admin session',
    },
    {
      baselineId: 'BASE-003',
      title: 'Missing ARIA Label on Primary Navigation',
      severity: 'medium',
      bucket: 'usability',
      location: 'dashboard/frontend/src/App.jsx:120',
      evidence: '<nav> landmark has no accessible name',
    },
    {
      baselineId: 'BASE-004',
      title: 'Unlabeled Form Controls in Filter Modal',
      severity: 'medium',
      bucket: 'usability',
      location: 'dashboard/frontend/src/App.jsx:480',
      evidence: 'Search and date inputs omit htmlFor/aria-label',
    },
    {
      baselineId: 'BASE-005',
      title: 'Keyboard Focus Trap in Settings Drawer',
      severity: 'high',
      bucket: 'usability',
      location: 'dashboard/frontend/src/App.jsx:915',
      evidence: 'Tab loop cannot exit drawer and Escape is unhandled',
    },
  ];

  // Run-2 findings:
  //   - F-01 reports the prior CORS issue using a shortened relative path and a small line shift (42 -> 45)
  //   - F-02 reports a brand-new SQL injection vulnerability in app.py
  const currentFindings = [
    {
      id: 'F-01',
      title: 'Wildcard CORS Origin Policy Exposed',
      severity: 'high',
      bucket: 'security',
      location: 'backend/app.py:45',
      evidence: 'CORS middleware sets Access-Control-Allow-Origin: *',
    },
    {
      id: 'F-02',
      title: 'SQL Injection in Unparameterized Report Query',
      severity: 'critical',
      bucket: 'security',
      location: 'dashboard/backend/app.py:1210',
      evidence: 'User-controlled filter concatenated directly into SELECT query',
    },
  ];

  const baselineChecks = parseBaselineChecks(
    'BASELINE_CHECK | id=BASE-002 | status=fixed | evidence=removed fallback in app.py:980',
    { handle: BASELINE_VERIFIER_HANDLE, board: 'run2-board', postNumber: 4 }
  );
  assert.equal(baselineChecks.length, 1);

  const dedupeContext = {
    cwd: '/Users/alice/proj',
    repoFiles: ['dashboard/backend/app.py', 'dashboard/frontend/src/App.jsx'],
    scanDisk: false,
  };

  // Run 2 read app.py in full, but never opened App.jsx
  const unreadAppJsxCoverage = {
    available: true,
    files: [
      { relPath: 'dashboard/backend/app.py', status: 'full', intervals: [{ start: 1, end: 1400 }] },
      { relPath: 'dashboard/frontend/src/App.jsx', status: 'unread', intervals: [] },
    ],
  };

  const delta = computeBaselineDelta(
    baselineFindings,
    currentFindings,
    baselineChecks,
    unreadAppJsxCoverage,
    dedupeContext
  );

  assert.equal(delta.available, true);
  assert.equal(delta.baselineCount, 5);
  assert.equal(delta.currentCount, 2);
  assert.deepEqual(delta.counts, {
    persisting: 1,
    fixed: 1,
    newFindings: 1,
    notRechecked: 3,
    coverageGapNotRechecked: 3,
    coveredNotRechecked: 0,
  });

  // 1. Prior CORS issue matched via normalized path in Run 2 -> persisting
  assert.equal(delta.persisting.length, 1);
  assert.equal(delta.persisting[0].baselineId, 'BASE-001');
  assert.equal(delta.persisting[0].matchedBy, 'run2_match');
  assert.equal(delta.persisting[0].currentFindingId, 'F-01');
  assert.equal(delta.persisting[0].location, 'dashboard/backend/app.py:42');
  assert.equal(delta.persisting[0].currentLocation, 'dashboard/backend/app.py:45');

  // 2. Prior auth bug with BASELINE_CHECK status=fixed + evidence -> fixed
  assert.equal(delta.fixed.length, 1);
  assert.equal(delta.fixed[0].baselineId, 'BASE-002');
  assert.equal(delta.fixed[0].evidence, 'removed fallback in app.py:980');

  // 3. Brand-new Run-2 SQLi finding -> newFindings
  assert.equal(delta.newFindings.length, 1);
  assert.equal(delta.newFindings[0].id, 'F-02');
  assert.equal(delta.newFindings[0].title, 'SQL Injection in Unparameterized Report Query');

  // 4. All 3 prior App.jsx accessibility defects -> notRechecked with fileWasCoveredInRun2: false
  assert.deepEqual(
    delta.notRechecked.map((nr) => ({
      baselineId: nr.baselineId,
      location: nr.location,
      fileWasCoveredInRun2: nr.fileWasCoveredInRun2,
      coverageGap: nr.coverageGap,
      checkStatus: nr.checkStatus,
    })),
    [
      {
        baselineId: 'BASE-003',
        location: 'dashboard/frontend/src/App.jsx:120',
        fileWasCoveredInRun2: false,
        coverageGap: true,
        checkStatus: 'missing',
      },
      {
        baselineId: 'BASE-004',
        location: 'dashboard/frontend/src/App.jsx:480',
        fileWasCoveredInRun2: false,
        coverageGap: true,
        checkStatus: 'missing',
      },
      {
        baselineId: 'BASE-005',
        location: 'dashboard/frontend/src/App.jsx:915',
        fileWasCoveredInRun2: false,
        coverageGap: true,
        checkStatus: 'missing',
      },
    ]
  );

  // Disjoint partition invariant across all baseline and Run-2 findings
  assert.equal(
    delta.persisting.length + delta.fixed.length + delta.notRechecked.length,
    baselineFindings.length
  );

  // Grep-only coverage on App.jsx still marks all 3 as fileWasCoveredInRun2: false
  const grepOnlyDelta = computeBaselineDelta(
    baselineFindings,
    currentFindings,
    baselineChecks,
    {
      available: true,
      files: [
        { relPath: 'dashboard/backend/app.py', status: 'full', intervals: [{ start: 1, end: 1400 }] },
        { relPath: 'dashboard/frontend/src/App.jsx', status: 'grep', intervals: [] },
      ],
    },
    dedupeContext
  );
  assert.deepEqual(
    grepOnlyDelta.notRechecked.map((nr) => [nr.baselineId, nr.fileWasCoveredInRun2]),
    [
      ['BASE-003', false],
      ['BASE-004', false],
      ['BASE-005', false],
    ]
  );

  // Range-aware coverage: reading only lines 1-200 of App.jsx marks BASE-003 covered while BASE-004/BASE-005 stay coverage gaps
  const partialRangeDelta = computeBaselineDelta(
    baselineFindings,
    currentFindings,
    baselineChecks,
    {
      available: true,
      files: [
        { relPath: 'dashboard/backend/app.py', status: 'full', intervals: [{ start: 1, end: 1400 }] },
        { relPath: 'dashboard/frontend/src/App.jsx', status: 'partial', intervals: [{ start: 1, end: 200 }] },
      ],
    },
    dedupeContext
  );
  assert.deepEqual(
    partialRangeDelta.notRechecked.map((nr) => [nr.baselineId, nr.fileWasCoveredInRun2]),
    [
      ['BASE-003', true],
      ['BASE-004', false],
      ['BASE-005', false],
    ]
  );
  assert.equal(partialRangeDelta.counts.coverageGapNotRechecked, 2);
  assert.equal(partialRangeDelta.counts.coveredNotRechecked, 1);
});

test('5.3.3: CLI subprocess smoke test for bin/crew-flashmob.js audit-plan --baseline and report --boards --baseline exits 0 with valid JSON/Markdown/HTML delta sections', () => {
  const cliBin = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-cli-baseline-smoke-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'dashboard', 'backend'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dashboard', 'frontend', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'dashboard', 'backend', 'app.py'),
      `${Array.from({ length: 1250 }, (_, i) => `# line ${i + 1}`).join('\n')}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'dashboard', 'frontend', 'src', 'App.jsx'),
      `${Array.from({ length: 950 }, (_, i) => `// jsx line ${i + 1}`).join('\n')}\n`,
      'utf8'
    );

    const priorReportPath = path.join(tmpDir, 'prior-report.json');
    fs.writeFileSync(
      priorReportPath,
      JSON.stringify(
        {
          findings: [
            {
              id: 'F-01',
              title: 'Permissive CORS Wildcard Origin Policy',
              severity: 'high',
              bucket: 'security',
              location: `${path.join(tmpDir, 'dashboard', 'backend', 'app.py')}:42`,
              evidence: 'allow_origins=["*"]',
            },
            {
              id: 'F-02',
              title: 'Insecure Auth Fallback Bypass',
              severity: 'critical',
              bucket: 'security',
              location: 'dashboard/backend/app.py:980',
              evidence: 'Fallback branch grants admin session',
            },
            {
              id: 'F-03',
              title: 'Missing ARIA Label on Primary Navigation',
              severity: 'medium',
              bucket: 'usability',
              location: 'dashboard/frontend/src/App.jsx:120',
              evidence: 'nav lacks aria-label',
            },
            {
              id: 'F-04',
              title: 'Unlabeled Form Controls in Filter Modal',
              severity: 'medium',
              bucket: 'usability',
              location: 'dashboard/frontend/src/App.jsx:480',
              evidence: 'inputs omit htmlFor',
            },
            {
              id: 'F-05',
              title: 'Keyboard Focus Trap in Settings Drawer',
              severity: 'high',
              bucket: 'usability',
              location: 'dashboard/frontend/src/App.jsx:915',
              evidence: 'Escape cannot exit drawer',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    // 1. Subprocess `audit-plan --baseline ... --json`
    const planProc = spawnSync(
      process.execPath,
      [
        cliBin,
        'audit-plan',
        '--name',
        'cli-smoke-reverify',
        '--host',
        'antigravity',
        '--cwd',
        tmpDir,
        '--target',
        'dashboard',
        '--personas',
        'tinfoil,edgelord,hipster',
        '--baseline',
        'prior-report.json',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpDir } }
    );
    assert.equal(planProc.status, 0, `audit-plan failed: ${planProc.stderr}`);
    const planJson = JSON.parse(planProc.stdout);
    assert.equal(planJson.baseline.verifierHandle, BASELINE_VERIFIER_HANDLE);
    assert.equal(planJson.baseline.findingCount, 5);
    assert.deepEqual(planJson.baseline.findingIds, ['BASE-001', 'BASE-002', 'BASE-003', 'BASE-004', 'BASE-005']);

    const planWorkers = planJson.waves[0].plan.members.filter((m) => m.kind === 'worker');
    const planVerifier = planWorkers.find((m) => m.handle === BASELINE_VERIFIER_HANDLE);
    assert.ok(planVerifier);
    assert.equal(planVerifier.writes, false);
    for (const dw of planWorkers.filter((m) => m.handle !== BASELINE_VERIFIER_HANDLE)) {
      assert.equal(dw.brief.includes('BASE-001'), false);
      assert.equal(dw.brief.includes('Permissive CORS Wildcard Origin Policy'), false);
    }
    assert.equal(
      auditBoard({ boardText: planJson.waves[0].plan.board, plan: planJson }).gates.disjointOwnership,
      true
    );

    // 2. Run-2 board executing discovery + baseline-verifier (with App.jsx unread)
    let run2Board = planJson.waves[0].plan.board;
    run2Board = appendBoardPost(
      run2Board,
      planJson.waves[0].flashmob,
      parseBoard(run2Board).posts.length + 1,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=high | bucket=security | risk=breach | title=Wildcard CORS Origin Policy Exposed | location=backend/app.py:45 | evidence=CORS middleware sets Access-Control-Allow-Origin: * | recommendation=Pin trusted origins',
        'FINDING | severity=critical | bucket=security | risk=breach | title=SQL Injection in Unparameterized Report Query | location=dashboard/backend/app.py:1210 | evidence=String concatenation in SELECT query | recommendation=Use parameterized queries',
        'COVERAGE | file=dashboard/backend/app.py | lines=all | mode=full',
      ].join('\n')
    );
    run2Board = appendBoardPost(
      run2Board,
      planJson.waves[0].flashmob,
      parseBoard(run2Board).posts.length + 1,
      'edgelord-audit',
      'coordinator',
      'NO_FINDINGS'
    );
    run2Board = appendBoardPost(
      run2Board,
      planJson.waves[0].flashmob,
      parseBoard(run2Board).posts.length + 1,
      'hipster-audit',
      'coordinator',
      'NO_FINDINGS'
    );
    run2Board = appendBoardPost(
      run2Board,
      planJson.waves[0].flashmob,
      parseBoard(run2Board).posts.length + 1,
      BASELINE_VERIFIER_HANDLE,
      'coordinator',
      'BASELINE_CHECK | id=BASE-002 | status=fixed | location=dashboard/backend/app.py:980 | evidence=removed fallback in app.py:980'
    );
    const run2BoardPath = path.join(tmpDir, 'run2-board.md');
    fs.writeFileSync(run2BoardPath, run2Board, 'utf8');

    // 3. Subprocess `report --boards ... --baseline ... --out ... --html ... --json`
    const reportProc = spawnSync(
      process.execPath,
      [
        cliBin,
        'report',
        '--cwd',
        tmpDir,
        '--target',
        'dashboard',
        '--boards',
        'run2-board.md',
        '--baseline',
        'prior-report.json',
        '--out',
        'delta-report.md',
        '--html',
        'delta-report.html',
        '--assets-dir',
        'delta-charts',
        '--json',
      ],
      { cwd: tmpDir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpDir } }
    );
    assert.equal(reportProc.status, 0, `report failed: ${reportProc.stderr}`);
    assert.ok(Buffer.byteLength(reportProc.stdout, 'utf8') <= MAX_REPORT_OUTPUT_BYTES);

    const reportJson = JSON.parse(reportProc.stdout);
    assert.equal(reportJson.baselineDelta.available, true);
    assert.deepEqual(reportJson.baselineDelta.counts, {
      persisting: 1,
      fixed: 1,
      newFindings: 1,
      notRechecked: 3,
      coverageGapNotRechecked: 3,
      coveredNotRechecked: 0,
    });
    assert.deepEqual(
      reportJson.baselineDelta.persisting.map((p) => p.baselineId),
      ['BASE-001']
    );
    assert.deepEqual(
      reportJson.baselineDelta.fixed.map((f) => f.baselineId),
      ['BASE-002']
    );
    assert.equal(reportJson.baselineDelta.newFindings.length, 1);
    assert.deepEqual(
      reportJson.baselineDelta.notRechecked.map((nr) => [nr.baselineId, nr.fileWasCoveredInRun2]),
      [
        ['BASE-003', false],
        ['BASE-004', false],
        ['BASE-005', false],
      ]
    );

    // Validate written Markdown delta sections
    const mdOut = fs.readFileSync(path.join(tmpDir, 'delta-report.md'), 'utf8');
    assert.ok(mdOut.includes('## Baseline Regression Delta'));
    assert.ok(mdOut.includes('Coverage-Gap Alert:'));
    assert.ok(mdOut.includes('### Persisting (1)'));
    assert.ok(mdOut.includes('### Fixed (1)'));
    assert.ok(mdOut.includes('### New Findings (1)'));
    assert.ok(mdOut.includes('### Not Rechecked (3)'));
    assert.ok(mdOut.includes('removed fallback in app.py:980'));
    assert.ok(mdOut.includes('SQL Injection in Unparameterized Report Query'));
    assert.ok(mdOut.includes('`no (coverage gap)`'));
    assert.ok(!mdOut.includes('Built with The Crew'));

    // Validate written HTML delta sections
    const htmlOut = fs.readFileSync(path.join(tmpDir, 'delta-report.html'), 'utf8');
    assert.ok(htmlOut.startsWith('<!DOCTYPE html>'));
    assert.ok(htmlOut.includes('<h2>Baseline Regression Delta</h2>'));
    assert.ok(htmlOut.includes('<h3>Persisting (1)</h3>'));
    assert.ok(htmlOut.includes('<h3>Fixed (1)</h3>'));
    assert.ok(htmlOut.includes('<h3>New Findings (1)</h3>'));
    assert.ok(htmlOut.includes('<h3>Not Rechecked (3)</h3>'));
    assert.ok(htmlOut.includes('No (Coverage Gap)'));
    assert.ok(htmlOut.includes('removed fallback in app.py:980'));
    assert.ok(htmlOut.includes('SQL Injection in Unparameterized Report Query'));
    assert.ok(!htmlOut.includes('Built with The Crew'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Executive report puts dashboard at top, adds 4-vector Executive Summary & concise Agents/Waves view, and keeps Readiness Index synced to findings', () => {
  const { b1, b2 } = buildTwoWaveSampleBoards();
  const { archiveCrewReport, loadArchivedReport } = require('../lib/hq-reports');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-exec-layout-'));
  const cfgDir = path.join(tmpDir, 'crew-cfg');
  try {
    const b1Path = path.join(tmpDir, 'w1.md');
    const b2Path = path.join(tmpDir, 'w2.md');
    fs.writeFileSync(b1Path, b1, 'utf8');
    fs.writeFileSync(b2Path, b2, 'utf8');

    const agentSummary = {
      narrative: 'Two critical security & compliance gaps block launch; remediate admin RBAC and cookie consent before GA.',
      security: {
        whatWasFound: 'Unauthenticated admin export and premature GA cookies create immediate breach/compliance risk.',
        whatHappensNext: 'Enforce RBAC middleware on /api/admin/export and gate analytics behind explicit consent.',
      },
      scalability: 'Stream large CSV exports and enforce cursor pagination on ledger queries.',
    };
    const summaryFile = path.join(tmpDir, 'exec-summary.json');
    fs.writeFileSync(summaryFile, JSON.stringify(agentSummary, null, 2), 'utf8');

    const env = { ...process.env, HOME: tmpDir, CREW_CONFIG_DIR: cfgDir };
    const cliRes = runCli(
      [
        'report',
        '--cwd', tmpDir,
        '--boards', 'w1.md,w2.md',
        '--title', 'Acme Executive Readiness Briefing',
        '--summary-file', 'exec-summary.json',
        '--out', 'report.md',
        '--html', 'report.html',
        '--assets-dir', 'charts',
        '--json',
      ],
      { cwd: tmpDir, env }
    );
    assert.equal(cliRes.ok, true);
    const data = cliRes.data;

    // 1. Verify Readiness Index mathematically matches contextual-risk-v2 metrics (1 default-active sensitive Critical caps at 49 / Grade D)
    const report = aggregateCrewReport({ boards: [b1, b2], executiveSummary: agentSummary });
    const expectedMetrics = computeReadinessMetrics(
      report.findings.map((f) => ({ ...f, ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}) })),
      report.coverage,
      { applicationProfile: report.applicationProfile }
    );
    const expectedScore = expectedMetrics.readinessScore;
    assert.equal(data.scoringModel, 'contextual-risk-v2');
    assert.equal(data.readinessScore, expectedScore);
    assert.equal(data.riskGrade, expectedMetrics.riskGrade);
    assert.equal(data.riskGrade, 'D');
    assert.equal(data.waveSummary.totalWaves, 2);
    assert.equal(data.waveSummary.totalFindings, 8);
    assert.equal(data.executiveSummary.providedByAgent, true);

    // 2. Verify HQ archived report snapshot preserves real readinessScore and bucket counts (no longer stuck at 0)
    const archived = archiveCrewReport(report, { env, cwd: tmpDir, project: 'acme', forceNew: true });
    const loaded = loadArchivedReport(path.join(cfgDir, 'telemetry'), archived.report.reportId);
    assert.equal(loaded.readinessScore, expectedScore);
    assert.equal(loaded.overallRiskScore, 100 - expectedScore);
    assert.equal(loaded.bucketScores.security.count, 3);
    assert.ok(loaded.bucketScores.security.readinessScore > 0 && loaded.bucketScores.security.readinessScore < 100);
    assert.equal(loaded.bucketScores.security.riskScore, 100 - loaded.bucketScores.security.readinessScore);

    // 3. Verify HTML section ordering & table containment (Dashboard -> Exec Summary -> Agents & Waves -> Findings -> Audit Coverage at bottom)
    const html = fs.readFileSync(path.join(tmpDir, 'report.html'), 'utf8');
    const idxDashboard = html.indexOf('dashboard-top');
    const idxExecSummary = html.indexOf('exec-summary');
    const idxExecWaves = html.indexOf('exec-waves');
    const idxFindingsBucket = html.indexOf('<h2>Security &amp; Compliance');
    assert.ok(idxDashboard > 0, 'HTML must include top dashboard card');
    assert.ok(idxExecSummary > idxDashboard, 'Executive Summary must appear immediately after top dashboard');
    assert.ok(idxExecWaves > idxExecSummary, 'Agents & Waves overview must follow Executive Summary');
    assert.ok(idxFindingsBucket > idxExecWaves, 'Detailed bucket findings must appear after Execution Overview');
    // Table layout containment invariants (prevent Recommended Action column from overrunning card background in HTML & PDF)
    assert.ok(html.includes('table-layout: fixed;'), 'HTML tables must use fixed layout to stay within card bounds');
    assert.ok(html.includes('overflow-wrap: anywhere;'), 'Table cells & code blocks must wrap long tokens inside columns');
    assert.ok(html.includes('class="table-wrap"'), 'Tables must be enclosed in accessible .table-wrap scroll regions');
    assert.ok(html.includes('class="findings-table"><colgroup>'), 'Findings tables must declare proportional column widths');
    assert.ok(html.includes('thead { display: table-header-group; }'), 'Print/PDF pagination must repeat table headers cleanly');
    const findingsColMatch = html.match(/<table class="findings-table"><colgroup>(.*?)<\/colgroup>/);
    assert.ok(findingsColMatch, 'findings-table colgroup must be present');
    const colPercents = [...findingsColMatch[1].matchAll(/width:(\d+)%/g)].map((m) => Number(m[1]));
    assert.equal(colPercents.length, 7, 'findings-table must define widths for all 7 columns');
    assert.equal(colPercents.reduce((a, b) => a + b, 0), 100, 'findings-table colgroup widths must sum to 100%');
    assert.ok(html.includes('Two critical security &amp; compliance gaps block launch'));
    assert.ok(html.includes('Enforce RBAC middleware on /api/admin/export'));
    assert.ok(html.includes('Security &amp; Compliance'));
    assert.ok(html.includes('Scalability &amp; Architecture'));
    assert.ok(html.includes('Usability &amp; Experience'));
    assert.ok(html.includes('Product Value &amp; Delivery'));
    assert.ok(html.includes('Wave 1') && html.includes('Wave 2'));
    assert.ok(!html.includes('Built with The Crew'));

    // 4. Verify Markdown section ordering mirrors HTML
    const md = fs.readFileSync(path.join(tmpDir, 'report.md'), 'utf8');
    const mdDash = md.indexOf('## Executive Risk Dashboard');
    const mdExec = md.indexOf('## Executive Summary');
    const mdWaves = md.indexOf('## Execution Overview — Agents & Waves');
    const mdFindings = md.indexOf('## Findings by Bucket');
    assert.ok(mdDash > 0 && mdExec > mdDash && mdWaves > mdExec && mdFindings > mdWaves);
    assert.ok(md.includes('Two critical security & compliance gaps block launch'));

    // 5. Defensive renderer resync: if a caller mutates report.findings making readinessScore stale
    //    (including uppercase severities and stale overallRiskScore), SVG & HTML resync to actual findings
    const staleReport = {
      ...report,
      findings: report.findings.map((f) => ({ ...f, severity: String(f.severity).toUpperCase() })),
      readinessScore: 100,
      overallRiskScore: 0,
      riskGrade: 'A',
      severityCounts: { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 },
    };
    const resynced = ensureVisualReportConsistent(staleReport);
    assert.equal(resynced.readinessScore, expectedScore);
    assert.equal(resynced.overallRiskScore, 100 - expectedScore);
    assert.deepEqual(resynced.severityCounts, report.severityCounts);
    const resyncedSvg = renderExecutiveSvgBundle(staleReport, 'light')['risk-scorecard.svg'];
    assert.ok(resyncedSvg.includes(`${expectedScore} / 100`), 'Scorecard SVG must recompute readiness from findings when stale');
    assert.ok(!resyncedSvg.includes('100 / 100'), 'Scorecard SVG must not display stale 100/100 when 8 findings exist');

    // 6. Symlinked --summary-file must fail closed
    if (process.platform !== 'win32') {
      const outside = path.join(tmpDir, 'outside.txt');
      fs.writeFileSync(outside, 'evil', 'utf8');
      const symSummary = path.join(tmpDir, 'sym-summary.txt');
      fs.symlinkSync(outside, symSummary);
      assert.throws(
        () => runCli(['report', '--cwd', tmpDir, '--boards', 'w1.md', '--summary-file', 'sym-summary.txt', '--json'], { cwd: tmpDir, env }),
        /symlink/i
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('audit-plan exposes wave.members in both flat and funnel modes, raises audit turn limits, and surfaces turn-cap alerts across wave next & executive reports', () => {
  const { DEFAULT_AGENT_TURN_LIMITS, PROVIDER_BY_HOST } = require('../lib/harness');
  const { computeWaveNextAction } = require('../lib/wave-driver');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-members-turns-'));
  const cfgDir = path.join(tmpDir, 'crew-cfg');
  const env = { ...process.env, HOME: tmpDir, CREW_CONFIG_DIR: cfgDir };

  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'auth.js'), 'exports.login = () => true;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'billing.js'), 'exports.charge = () => 1;\n', 'utf8');

    // 1. Empirically calibrated work-volume-anchored harness turn limits (Small/Medium/Large/XL + solo + hardMax=500)
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.verifier, 40);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.worker, 80);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.solo, 100);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.audit, 60);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.auditMedium, 95);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.auditLarge, 140);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.auditXLarge, 190);
    assert.equal(DEFAULT_AGENT_TURN_LIMITS.hardMax, 500);
    assert.match(PROVIDER_BY_HOST.claude.readOnlyTier, /work-anchored maxTurns=40-500/);

    // 2. Flat `audit-plan --json` MUST include top-level `wave.members` (no KeyError: 'members') + recommendedMaxTurns
    const flatRes = runCli(
      ['audit-plan', '--cwd', tmpDir, '--host', 'claude', '--architecture', 'flat', '--personas', 'tinfoil,neckbeard,edgelord', '--json'],
      { cwd: tmpDir, env }
    );
    assert.equal(flatRes.ok, true);
    const flatPlan = JSON.parse(flatRes.stdout);
    assert.ok(flatPlan.waves.length >= 1);
    assert.ok(flatPlan.recommendedMaxTurns >= 60);
    assert.ok(flatPlan.workSizing && flatPlan.workSizing.tier === 'small' && flatPlan.workSizing.corpusKind === 'code');
    for (const w of flatPlan.waves) {
      assert.ok(Array.isArray(w.members) && w.members.length > 0, 'flat wave must expose top-level wave.members array');
      for (const m of w.members) {
        assert.ok(m.handle && m.brief);
        const minExpectedTurns = m.kind === 'verifier' ? DEFAULT_AGENT_TURN_LIMITS.verifier : DEFAULT_AGENT_TURN_LIMITS.audit;
        assert.ok(m.recommendedMaxTurns >= minExpectedTurns);
        assert.ok(m.brief.includes('TURN_CAP_HIT'), 'audit member brief must include TURN_CAP_HIT alert contract');
        assert.ok(m.brief.includes(`recommendedMaxTurns=${m.recommendedMaxTurns}`), 'audit member brief must state recommendedMaxTurns');
      }
    }

    // 3. Explicit --max-turns override works across flat audit-plan and funnel plan & rejects invalid bounds
    const customRes = runCli(
      ['audit-plan', '--cwd', tmpDir, '--host', 'claude', '--architecture', 'flat', '--personas', 'tinfoil', '--max-turns', '75', '--json'],
      { cwd: tmpDir, env }
    );
    const customPlan = JSON.parse(customRes.stdout);
    assert.equal(customPlan.recommendedMaxTurns, 75);
    assert.equal(customPlan.waves[0].members[0].recommendedMaxTurns, 75);
    assert.throws(
      () => runCli(['audit-plan', '--cwd', tmpDir, '--max-turns', '5', '--json'], { cwd: tmpDir, env }),
      /Invalid --max-turns/
    );
    const funnelCustomRes = runCli(
      ['funnel', 'plan', '--stage', '1', '--cwd', tmpDir, '--host', 'claude', '--max-turns', '85', '--json'],
      { cwd: tmpDir, env }
    );
    assert.equal(funnelCustomRes.ok, true);
    const funnelCustom = JSON.parse(funnelCustomRes.stdout);
    assert.equal(funnelCustom.waves[0].recommendedMaxTurns, 85);

    // 4. Funnel `audit-plan --architecture funnel --json` ALSO guarantees top-level `wave.members` array
    const funnelRes = runCli(
      ['audit-plan', '--cwd', tmpDir, '--host', 'claude', '--architecture', 'funnel', '--json'],
      { cwd: tmpDir, env }
    );
    assert.equal(funnelRes.ok, true);
    const funnelPlan = JSON.parse(funnelRes.stdout);
    assert.ok(Array.isArray(funnelPlan.waves));
    for (const w of funnelPlan.waves) {
      assert.ok(Array.isArray(w.members), 'funnel wave must always expose wave.members array');
    }

    // 5. Turn-cap alert detection in `board audit`, `wave next`, and executive reports (JSON + human + HTML + MD)
    let board = flatPlan.waves[0].plan.board;
    board = appendBoardPost(
      board,
      flatPlan.waves[0].flashmob,
      parseBoard(board).posts.length + 1,
      flatPlan.waves[0].members[0].handle,
      'coordinator',
      [
        'TURN_CAP_HIT | handle=' + flatPlan.waves[0].members[0].handle + ' | turns=60 | limit=60 | remaining=src/billing.js',
        'COVERAGE | file=src/auth.js | lines=1-1 | mode=full',
      ].join('\n')
    );
    const boardPath = path.join(tmpDir, 'turn-cap-board.md');
    const planPath = path.join(tmpDir, 'turn-cap-plan.json');
    fs.writeFileSync(boardPath, board, 'utf8');
    fs.writeFileSync(planPath, JSON.stringify(flatPlan.waves[0].plan, null, 2), 'utf8');

    const boardAuditJson = runCli(
      ['board', 'audit', '--cwd', tmpDir, '--file', boardPath, '--plan', planPath, '--json'],
      { cwd: tmpDir, env }
    );
    const boardAuditParsed = JSON.parse(boardAuditJson.stdout);
    assert.ok(Array.isArray(boardAuditParsed.turnCapAlerts) && boardAuditParsed.turnCapAlerts.length === 1);
    assert.equal(boardAuditParsed.turnCapAlerts[0].limit, 60);

    const boardAuditHuman = runCli(
      ['board', 'audit', '--cwd', tmpDir, '--file', boardPath, '--plan', planPath],
      { cwd: tmpDir, env }
    );
    assert.match(boardAuditHuman.stdout, /ALERT \[TURN CAP HIT\]/);

    const nextVerdict = computeWaveNextAction({
      boardPath,
      plan: flatPlan.waves[0].plan,
      cwd: tmpDir,
    });
    assert.ok(Array.isArray(nextVerdict.turnCapAlerts) && nextVerdict.turnCapAlerts.length === 1);
    assert.equal(nextVerdict.turnCapAlerts[0].limit, 60);
    assert.match(nextVerdict.turnCapAlerts[0].message, /hit turn cap \(60\/60\)/);

    const nextHuman = runCli(['wave', 'next', '--cwd', tmpDir, '--file', boardPath, '--plan', planPath], { cwd: tmpDir, env });
    assert.equal(nextHuman.ok, true);
    assert.match(nextHuman.stdout, /ALERT \[TURN CAP HIT\]/);

    const reportCli = runCli(
      ['report', '--cwd', tmpDir, '--boards', 'turn-cap-board.md', '--out', 'tc.md', '--html', 'tc.html', '--json'],
      { cwd: tmpDir, env }
    );
    assert.equal(reportCli.ok, true);
    const reportJson = JSON.parse(reportCli.stdout);
    assert.ok(Array.isArray(reportJson.turnCapAlerts) && reportJson.turnCapAlerts.length === 1, 'report --json must preserve turnCapAlerts');
    const html = fs.readFileSync(path.join(tmpDir, 'tc.html'), 'utf8');
    const md = fs.readFileSync(path.join(tmpDir, 'tc.md'), 'utf8');
    assert.ok(html.includes('AGENT TURN CAP HIT (1)'), 'HTML executive report must display turn-cap alert banner');
    assert.ok(md.includes('Agent Turn Cap Hit (1)'), 'Markdown executive report must display turn-cap alert warning');

    // 6. HTML + human report still display turn-cap alert even when agent hit turn cap before posting COVERAGE
    let noCovBoard = flatPlan.waves[0].plan.board;
    noCovBoard = appendBoardPost(
      noCovBoard,
      flatPlan.waves[0].flashmob,
      parseBoard(noCovBoard).posts.length + 1,
      flatPlan.waves[0].members[0].handle,
      'coordinator',
      'TURN_CAP_HIT | handle=' + flatPlan.waves[0].members[0].handle + ' | turns=60 | limit=60 | remaining=src/auth.js,src/billing.js'
    );
    fs.writeFileSync(path.join(tmpDir, 'no-cov-turn-cap.md'), noCovBoard, 'utf8');
    const noCovReport = runCli(
      ['report', '--cwd', tmpDir, '--boards', 'no-cov-turn-cap.md', '--html', 'nocov.html'],
      { cwd: tmpDir, env }
    );
    assert.equal(noCovReport.ok, true);
    assert.match(noCovReport.stdout, /ALERT \[TURN CAP HIT\]/);
    const noCovHtml = fs.readFileSync(path.join(tmpDir, 'nocov.html'), 'utf8');
    assert.ok(noCovHtml.includes('AGENT TURN CAP HIT (1)'), 'HTML report must display turn-cap alert even when COVERAGE is absent');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FINDING parsing supports optional activation= and sensitivity= fields, deterministic defaults, corroborated tag merging, and near-line/parent-child dedupe', () => {
  assert.ok(FINDING_FORMAT_TEMPLATE.includes('activation=default|conditional|opt_in|non_runtime'));
  assert.ok(FINDING_FORMAT_TEMPLATE.includes('sensitivity=regulated|sensitive|internal|none'));

  let board = '';
  board = appendBoardPost(board, 'cri-parse-test', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit @edgelord-audit @neckbeard-audit');
  board = appendBoardPost(
    board,
    'cri-parse-test',
    2,
    'tinfoil-audit',
    'coordinator',
    [
      // 1. Explicit activation + sensitivity (11-field format)
      'FINDING | severity=high | bucket=security | likelihood=medium | impact=high | risk=breach | activation=opt_in | sensitivity=regulated | title=Experimental Stripe Webhook Raw Payload Dump | location=src/webhooks/stripe-debug.js:42 | evidence=CREW_ENABLE_STRIPE_DEBUG=1 logs raw customer PII & card_number metadata | recommendation=Redact PCI/PII fields before logging',
      // 2. Legacy 9-field format without activation/sensitivity -> deterministic defaults from readiness-context
      'FINDING | severity=medium | bucket=usability | likelihood=low | impact=low | risk=churn | title=Hardcoded Demo Greeting in Example Script | location=examples/demo-ui.js:12 | evidence=Demo script renders static greeting banner | recommendation=Document demo-only banner',
      // 3. Explicit agent claim `activation=default` on `test/` file -> deterministically clamped to `non_runtime`
      'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=sensitive | title=Mock JWT Secret in Test Helper | location=test/helpers/jwt.test.js:8 | evidence=Uses static test secret | recommendation=None',
    ].join('\n')
  );
  board = appendBoardPost(
    board,
    'cri-parse-test',
    3,
    'edgelord-audit',
    'coordinator',
    [
      '```crew-finding',
      JSON.stringify({
        severity: 'high',
        bucket: 'security',
        likelihood: 'high',
        impact: 'high',
        risk: 'breach',
        activation: 'opt_in',
        sensitivity: 'regulated',
        title: 'Experimental Stripe Webhook Debug Payload Logger',
        location: 'src/webhooks/stripe-debug.js:68',
        evidence: 'CREW_ENABLE_STRIPE_DEBUG logs customer PII payload in stripe-debug.js',
        recommendation: 'Remove raw payload logging',
      }),
      '```',
    ].join('\n')
  );
  board = appendBoardPost(
    board,
    'cri-parse-test',
    4,
    'neckbeard-audit',
    'coordinator',
    // Parent directory variant (`src/webhooks`) corroborating the child file (`src/webhooks/stripe-debug.js`) with weaker inferred tags
    'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | title=Stripe Webhook Debug Payload Logger Unbounded Output | location=src/webhooks | evidence=CREW_ENABLE_STRIPE_DEBUG logs raw Stripe customer PII webhook payload | recommendation=Bound and redact debug logger'
  );

  const parsed = parseFindingsFromBoard(board);
  assert.equal(parsed.findings.length, 5);
  assert.equal(parsed.findings[0].activation, 'opt_in');
  assert.equal(parsed.findings[0].activationSource, 'explicit');
  assert.equal(parsed.findings[0].sensitivity, 'regulated');
  assert.equal(parsed.findings[0].sensitivitySource, 'explicit');

  // Legacy 9-field finding on `examples/` gets deterministic `non_runtime` + `none` (low impact)
  assert.equal(parsed.findings[1].activation, 'non_runtime');
  assert.equal(parsed.findings[1].activationSource, 'inferred');
  assert.equal(parsed.findings[1].sensitivity, 'none');
  assert.equal(parsed.findings[1].sensitivitySource, 'inferred');

  // Agent-claimed `activation=default` on `test/` is sanity-clamped to `non_runtime`
  assert.equal(parsed.findings[2].activation, 'non_runtime');

  // Deduplication collapses near-duplicate line ranges (:42 and :68, gap=26) AND parent/child path (`src/webhooks` -> `src/webhooks/stripe-debug.js:42`),
  // while preserving corroborated explicit `opt_in` + `regulated` tags!
  const deduped = dedupeFindings(parsed.findings);
  assert.equal(deduped.length, 3);
  const stripeMerged = deduped.find((f) => f.location.startsWith('src/webhooks/stripe-debug.js'));
  assert.ok(stripeMerged, 'expected near-line (:42, :68) and parent-dir (src/webhooks) findings to collapse');
  assert.equal(stripeMerged.sources.length, 3);
  assert.equal(stripeMerged.activation, 'opt_in');
  assert.equal(stripeMerged.activationSource, 'explicit');
  assert.equal(stripeMerged.sensitivity, 'regulated');
  assert.equal(stripeMerged.sensitivitySource, 'explicit');

  // Direct mergeFindingEntryInto tie-break & corroboration check
  const baseCluster = {
    title: 'Admin Endpoint Rate Limit',
    severity: 'medium',
    impact: 'medium',
    likelihood: 'medium',
    location: 'src/api',
    activation: 'conditional',
    activationSource: 'explicit',
    sensitivity: 'internal',
    sensitivitySource: 'explicit',
    sources: [{ handle: 'a1', displayName: 'Agent1' }],
  };
  mergeFindingEntryInto(baseCluster, {
    title: 'Admin Endpoint Rate Limit',
    severity: 'high',
    impact: 'high',
    likelihood: 'high',
    location: 'src/api/admin.js:24',
    activation: 'default',
    activationSource: 'explicit',
    sensitivity: 'sensitive',
    sensitivitySource: 'explicit',
    sources: [{ handle: 'a2', displayName: 'Agent2' }],
  });
  assert.equal(baseCluster.severity, 'high');
  assert.equal(baseCluster.location, 'src/api/admin.js:24');
  assert.equal(baseCluster.activation, 'default');
  assert.equal(baseCluster.sensitivity, 'sensitive');
});

test('computeReadinessMetrics implements contextual-risk-v2 calculus, pattern clustering, scale normalization, and real-risk grade ceilings', () => {
  // 1. 15 low-consequence Mediums (both distinct and repeated pattern) score >= 75 in their bucket and stay Moderate posture
  const distinct15 = Array.from({ length: 15 }, (_, i) => ({
    id: `F-${String(i + 1).padStart(2, '0')}`,
    title: `Minor internal hygiene issue ${i + 1}`,
    severity: 'medium',
    bucket: 'scalability',
    impact: 'low',
    likelihood: 'medium',
    orgRisk: 'outage',
    location: `src/module_${i + 1}.js:10`,
  }));
  const res15 = computeReadinessMetrics(distinct15);
  assert.equal(res15.scoringModel, 'contextual-risk-v2');
  const scaleBucket = res15.buckets.find((b) => b.id === 'scalability');
  assert.ok(scaleBucket.readinessScore >= 75, `expected >= 75, got ${scaleBucket.readinessScore}`);
  assert.equal(scaleBucket.posture, 'Moderate');
  assert.ok(distinct15.every((f) => typeof f.contextualPenalty === 'number' && f.scoringContext && f.scoringContext.effectivePenalty === f.contextualPenalty));

  const repeated15 = Array.from({ length: 15 }, (_, i) => ({
    id: `F-${String(i + 1).padStart(2, '0')}`,
    title: `Missing explicit aria-label on icon button in Btn${i + 1}.tsx`,
    severity: 'medium',
    bucket: 'usability',
    impact: 'medium',
    likelihood: 'medium',
    orgRisk: 'churn',
    location: `src/components/Btn${i + 1}.tsx:22`,
  }));
  const resRep = computeReadinessMetrics(repeated15);
  const uxBucket = resRep.buckets.find((b) => b.id === 'usability');
  assert.ok(uxBucket.readinessScore >= 75, `expected >= 75, got ${uxBucket.readinessScore}`);
  assert.equal(repeated15[0].scoringContext.patternMultiplier, 1.0);
  assert.equal(repeated15[1].scoringContext.patternMultiplier, 0.25);

  // 2. 3/6 opt_in findings drop totalPenalty by > 35%
  const buildSix = (halfOptIn) =>
    Array.from({ length: 6 }, (_, i) => ({
      id: `F-0${i + 1}`,
      title: `Endpoint validation gap on handler_${i + 1}`,
      severity: 'medium',
      bucket: 'security',
      impact: 'medium',
      likelihood: 'medium',
      orgRisk: 'breach',
      activation: halfOptIn && i >= 3 ? 'opt_in' : 'default',
      location: `src/handlers/h_${i + 1}.js:15`,
    }));
  const sixAllDefault = computeReadinessMetrics(buildSix(false));
  const sixHalfOptIn = computeReadinessMetrics(buildSix(true));
  const penaltyDropPct = ((sixAllDefault.totalPenalty - sixHalfOptIn.totalPenalty) / sixAllDefault.totalPenalty) * 100;
  assert.ok(penaltyDropPct > 35, `expected > 35% drop, got ${penaltyDropPct.toFixed(2)}%`);
  assert.ok(sixHalfOptIn.readinessScore > sixAllDefault.readinessScore);

  // 3. Stage 3 false_positive excluded (0.00 penalty); disputed attenuated (0.45x) and never triggers ceiling
  const fpAndDisputed = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'False Positive SQLi on Parameterized Query',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      location: 'src/db.js:12',
      adversarialVerification: { verdict: 'false_positive' },
    },
    {
      id: 'F-02',
      title: 'Disputed PII Exposure Behind Internal Proxy',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      location: 'src/proxy.js:44',
      adversarialVerification: { verdict: 'disputed' },
    },
  ]);
  assert.equal(fpAndDisputed.severityCounts.total, 1);
  assert.equal(fpAndDisputed.gradeCeiling.triggered, false);
  assert.ok(fpAndDisputed.readinessScore >= 80);

  // 4. Real-risk ceilings: 1 default-active PII Critical -> <= 49 (D); 2 -> <= 34 (F); 1 sensitive High -> <= 74 (C)
  const onePiiCrit = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'Unauthenticated Customer SSN Export',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      location: 'src/export.js:10',
      adversarialVerification: { verdict: 'confirmed' },
    },
  ]);
  assert.equal(onePiiCrit.riskGrade, 'D');
  assert.ok(onePiiCrit.readinessScore <= 49);
  assert.equal(onePiiCrit.gradeCeiling.applied, true);
  assert.match(onePiiCrit.gradeCeilingReason, /Capped at 49\/100 \(Grade D\)/);

  const twoPiiCrits = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'Unauthenticated Customer SSN Export',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      location: 'src/export.js:10',
    },
    {
      id: 'F-02',
      title: 'Stripe Card Number Logged Unredacted',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'compliance',
      location: 'src/billing.js:33',
    },
  ]);
  assert.equal(twoPiiCrits.riskGrade, 'F');
  assert.ok(twoPiiCrits.readinessScore <= 34);

  const oneSensHigh = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'JWT Session Token Missing Expiration Check',
      severity: 'high',
      bucket: 'security',
      impact: 'high',
      likelihood: 'high',
      orgRisk: 'breach',
      location: 'src/auth/jwt.js:55',
    },
  ]);
  assert.equal(oneSensHigh.riskGrade, 'C');
  assert.ok(oneSensHigh.readinessScore <= 74);

  // 5. Area with only opt_in Critical is NOT stamped Critical posture
  const optInAreaOnly = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'Experimental Opt-In Debug Dump',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      activation: 'opt_in',
      sensitivity: 'regulated',
      location: 'src/experimental/dump.js:4',
    },
  ]);
  assert.equal(optInAreaOnly.gradeCeiling.triggered, false);
  const secArea = optInAreaOnly.buckets.find((b) => b.id === 'security');
  assert.notEqual(secArea.posture, 'Critical');
  assert.ok(secArea.readinessScore >= 85);

  // 6. remediationRoi.projectedReadinessScore matches computeReadinessMetrics(remainingFindings) and lifts ceiling;
  //    ensureVisualReportConsistent preserves applicationProfile.scaleFactor without clobbering scaled scores
  const largeAppProfile = {
    repoContextAvailable: true,
    scaleTier: 'large',
    scaleFactor: 2.0,
    totalFiles: 400,
    totalBytes: 2400000,
    totalLines: 60000,
    subsystemCount: 8,
    scannedFiles: 100,
    dataSensitivity: { level: 'regulated', signals: ['pii:ssn'], hasSensitiveData: true, trustBoundaryCount: 3, chainCount: 1 },
    deploymentExposure: 'public_network',
    exposureSignals: ['server:express'],
  };
  let roiBoard = '';
  roiBoard = appendBoardPost(roiBoard, 'roi-sync', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit @neckbeard-audit');
  roiBoard = appendBoardPost(
    roiBoard,
    'roi-sync',
    2,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | sensitivity=regulated | title=Unauthenticated SSN Export | location=src/api/ssn.js:12 | evidence=Streams raw SSN rows without auth | recommendation=Enforce auth guard'
  );
  roiBoard = appendBoardPost(
    roiBoard,
    'roi-sync',
    3,
    'neckbeard-audit',
    'coordinator',
    Array.from(
      { length: 6 },
      (_, idx) =>
        `FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | title=Cache TTL Jitter Missing on Pool ${idx + 1} | location=src/cache/pool_${idx + 1}.js:20 | evidence=Fixed 60s TTL causes synchronized stampede | recommendation=Add 15% random TTL jitter`
    ).join('\n')
  );

  const scaledReport = aggregateCrewReport({
    boards: [roiBoard],
    applicationProfile: largeAppProfile,
  });
  // Capped at 49 (Grade D) due to 1 regulated PII Critical even on a large 2.0x scaleFactor app
  assert.equal(scaledReport.readinessScore, 49);
  assert.equal(scaledReport.riskGrade, 'D');
  assert.equal(scaledReport.gradeCeiling.applied, true);

  // Fixing top-3 items (led by F-01 SSN Critical) immediately lifts the D ceiling and matches computeReadinessMetrics(remaining)
  const topIds = new Set(scaledReport.riskSurface.remediationRoi.topFixes.map((tf) => tf.id));
  assert.ok(topIds.has('F-01'), 'topFixes must include ceiling-triggering PII Critical');
  const remaining = scaledReport.findings
    .filter((f) => !topIds.has(f.id))
    .map((f) => ({ ...f, scoringContext: { ...f.scoringContext } }));
  const expectedProjected = computeReadinessMetrics(remaining, scaledReport.coverage, {
    applicationProfile: largeAppProfile,
  });
  assert.equal(scaledReport.riskSurface.remediationRoi.projectedReadinessScore, expectedProjected.readinessScore);
  assert.equal(scaledReport.riskSurface.remediationRoi.projectedRiskGrade, expectedProjected.riskGrade);
  assert.ok(scaledReport.riskSurface.remediationRoi.projectedReadinessScore >= 85);

  // Visual consistency helper preserves 2.0x scaleFactor on remaining medium findings without clobbering to 1.0x
  const afterCritRemoved = aggregateCrewReport({
    boards: [
      appendBoardPost(
        appendBoardPost('', 'roi-rem', 1, 'coordinator', 'all', 'Roster: @neckbeard-audit'),
        'roi-rem',
        2,
        'neckbeard-audit',
        'coordinator',
        Array.from(
          { length: 8 },
          (_, idx) =>
            `FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | title=Cache TTL Jitter Missing on Pool ${idx + 1} | location=src/cache/pool_${idx + 1}.js:20 | evidence=Fixed 60s TTL | recommendation=Add jitter`
        ).join('\n')
      ),
    ],
    applicationProfile: largeAppProfile,
  });
  const unscaledComparison = computeReadinessMetrics(
    afterCritRemoved.findings.map((f) => ({ ...f, scoringContext: { ...f.scoringContext } })),
    null,
    { applicationProfile: { ...largeAppProfile, scaleFactor: 1.0 } }
  );
  assert.ok(
    afterCritRemoved.readinessScore > unscaledComparison.readinessScore,
    `expected 2.0x scaled score (${afterCritRemoved.readinessScore}) > 1.0x unscaled (${unscaledComparison.readinessScore})`
  );
  const visualValidated = ensureVisualReportConsistent(afterCritRemoved);
  assert.equal(visualValidated.readinessScore, afterCritRemoved.readinessScore);
});

test('Baseline comparison renders diverging 2D Gaussian risk-surface-delta.svg (reduced basins vs new peaks, XML/XSS safe, <= 8 KiB JSON cap)', () => {
  const baselineFindings = [
    {
      baselineId: 'BASE-001',
      title: 'SQL Injection in Login Query',
      severity: 'critical',
      bucket: 'security',
      orgRisk: 'breach',
      likelihood: 'high',
      impact: 'critical',
      location: 'src/auth/login.js:42',
    },
    {
      baselineId: 'BASE-002',
      title: 'Unbounded Connection Pool Exhaustion',
      severity: 'high',
      bucket: 'scalability',
      orgRisk: 'outage',
      likelihood: 'high',
      impact: 'high',
      location: 'src/db/pool.js:18',
    },
    {
      baselineId: 'BASE-003',
      title: 'Missing GDPR Audit Log Retention',
      severity: 'medium',
      bucket: 'security',
      orgRisk: 'compliance',
      likelihood: 'medium',
      impact: 'medium',
      location: 'src/audit/log.js:90',
    },
    {
      baselineId: 'BASE-004',
      title: 'Legacy Unverified Cache Race',
      severity: 'high',
      bucket: 'scalability',
      orgRisk: 'outage',
      likelihood: 'medium',
      impact: 'high',
      location: 'src/cache/race.js:12',
    },
  ];

  // Run 2: BASE-001 & BASE-002 verified FIXED; BASE-003 PERSISTING; BASE-004 NOT RECHECKED (must NOT count as reduced!);
  // PLUS a NEW high-severity trust/XSS finding introduced in Run 2!
  let run2Board = appendBoardPost('', 'delta-visual-run2', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit @hipster-audit @baseline-verifier');
  run2Board = appendBoardPost(
    run2Board,
    'delta-visual-run2',
    2,
    'baseline-verifier',
    'coordinator',
    [
      'BASELINE_CHECK | id=BASE-001 | status=fixed | location=src/auth/login.js:42 | evidence=Parameterized query verified in src/auth/login.js:42-55',
      'BASELINE_CHECK | id=BASE-002 | status=fixed | location=src/db/pool.js:18 | evidence=Bounded max=20 pool cap verified in src/db/pool.js:18-30',
      'BASELINE_CHECK | id=BASE-003 | status=persisting | location=src/audit/log.js:90 | evidence=Retention policy still missing',
    ].join('\n')
  );
  run2Board = appendBoardPost(
    run2Board,
    'delta-visual-run2',
    3,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=medium | bucket=security | risk=compliance | title=Missing GDPR Audit Log Retention | location=src/audit/log.js:90 | evidence=Retention config absent | recommendation=Add 90d policy'
  );
  run2Board = appendBoardPost(
    run2Board,
    'delta-visual-run2',
    4,
    'hipster-audit',
    'coordinator',
    'FINDING | severity=high | bucket=usability | likelihood=high | impact=high | risk=trust | title=Stored <script>XSS</script> in Profile Bio | location=src/ui/bio.tsx:24 | evidence=Unescaped innerHTML render | recommendation=Use textContent'
  );

  const report = aggregateCrewReport({
    boards: [run2Board],
    baseline: baselineFindings,
    title: 'Run-2 Delta Comparison <script>x</script>',
  });

  assert.ok(report.baselineDelta && report.baselineDelta.available === true);
  const rsd = report.baselineDelta.riskSurfaceDelta;
  assert.ok(rsd, 'baselineDelta must include riskSurfaceDelta calculus');
  assert.equal(report.baselineDelta.counts.fixed, 2);
  assert.equal(report.baselineDelta.counts.newFindings, 1);
  assert.equal(report.baselineDelta.counts.persisting, 1);
  assert.equal(report.baselineDelta.counts.notRechecked, 1);
  assert.ok(rsd.reducedVolume > 0, 'fixed findings must produce positive reducedVolume');
  assert.ok(rsd.newVolume > 0, 'new findings must produce positive newVolume');
  assert.ok(rsd.unverifiedVolume > 0, 'notRechecked finding must be accounted in unverifiedVolume, never reducedVolume');
  assert.ok(rsd.netVolumeDelta < 0, 'fixing Critical+High while adding 1 High should yield net negative risk delta');
  assert.ok(rsd.maxReducedZ > 0 && rsd.maxNewZ > 0, 'diverging grid must have both reduced basin and new peak elevations');

  // Verify grid separation: negGrid > 0 near fixed breach/outage; posGrid > 0 near new trust peak; notRechecked deltaMass === 0
  const nrPt = rsd.points.find((p) => p.status === 'notRechecked');
  assert.ok(nrPt && nrPt.deltaMass === 0, 'notRechecked point must have strictly 0 deltaMass');
  const grid = evaluateRiskSurfaceDeltaGrid(rsd.points);
  assert.ok(grid.maxNegZ > 0 && grid.maxPosZ > 0);

  // Verify 8-SVG bundle (light + dark), zero inline style="", zero external URLs, XSS-escaped, valid XML
  for (const theme of ['light', 'dark']) {
    const svgs = renderExecutiveSvgBundle(report, theme);
    assert.ok(Object.prototype.hasOwnProperty.call(svgs, 'risk-surface-delta.svg'));
    assert.equal(Object.keys(svgs).length, 8);
    const deltaSvg = svgs['risk-surface-delta.svg'];
    assert.ok(deltaSvg.startsWith('<svg '));
    assert.ok(deltaSvg.endsWith('</svg>'));
    assert.ok(!deltaSvg.includes('style="'), 'SVG must not use inline style=""');
    assert.ok(!deltaSvg.includes('<script>'), 'SVG must escape XSS payloads');
    const withoutXmlns = deltaSvg.replace('http://www.w3.org/2000/svg', '');
    assert.ok(!withoutXmlns.includes('http://') && !withoutXmlns.includes('https://'));
    assert.ok(deltaSvg.includes('Executive Risk Surface Delta'));
    assert.ok(deltaSvg.includes('REDUCED (−ΔZ)'));
    assert.ok(deltaSvg.includes('NEW PEAK (+ΔZ)'));
    assert.ok(deltaSvg.includes('<polygon '), 'new findings must render distinct diamond silhouettes');
    assert.ok(deltaSvg.includes('Unverified: 1 (excluded from −V)'));

    // Validate strict XML well-formedness via python3 ElementTree when available
    const pyCheck = spawnSync('python3', ['-c', 'import sys, xml.etree.ElementTree as ET; ET.fromstring(sys.stdin.read())'], {
      input: deltaSvg,
      encoding: 'utf8',
    });
    if (pyCheck.status !== null) {
      assert.equal(pyCheck.status, 0, `risk-surface-delta.svg (${theme}) failed XML parse: ${pyCheck.stderr}`);
    }
  }

  // Verify HTML & Markdown place delta visual AT THE TOP (before Executive Summary & all long item tables)
  // and place the long Baseline Regression Delta item tables strictly AFTER all visuals and summary analysis
  const html = renderExecutiveHtmlReport(report, { theme: 'light' });
  assert.ok(html.includes('aria-label="Executive Risk Surface Delta Diverging Topographic Map"'));
  assert.ok(!html.includes('<script>XSS</script>'));
  const htmlScorecardIdx = html.indexOf('dashboard-top');
  const htmlDeltaChartIdx = html.indexOf('delta-top');
  const htmlExecIdx = html.indexOf('exec-summary');
  const htmlLastVisualIdx = html.indexOf('aria-label="Crew Persona Source Attribution');
  const htmlDeltaTableIdx = html.indexOf('<h2>Baseline Regression Delta</h2>');
  const htmlFindingsIdx = html.indexOf('<h2>Security &amp; Compliance');
  assert.ok(htmlScorecardIdx > 0 && htmlDeltaChartIdx > htmlScorecardIdx, 'delta chart must appear right after top scorecard');
  assert.ok(htmlDeltaChartIdx < htmlExecIdx, 'delta visual must appear at the top before Executive Summary');
  assert.ok(htmlLastVisualIdx > htmlExecIdx && htmlDeltaTableIdx > htmlLastVisualIdx, 'Baseline Regression Delta item tables must appear after all visuals and summary analysis');
  assert.ok(htmlFindingsIdx > htmlDeltaTableIdx, 'Findings by Bucket tables must follow Baseline Regression Delta tables');

  const md = renderExecutiveMarkdownReport(report, { assetsRelDir: './charts' });
  assert.ok(md.includes('![Executive Risk Surface Delta — Reduced vs. New Exposure](./charts/risk-surface-delta.svg)'));
  assert.ok(md.includes('Risk Surface Volume Delta (ΔV)'));
  const mdDashIdx = md.indexOf('## Executive Risk Dashboard');
  const mdDeltaImgIdx = md.indexOf('![Executive Risk Surface Delta — Reduced vs. New Exposure]');
  const mdExecIdx = md.indexOf('## Executive Summary');
  const mdVizIdx = md.indexOf('## Detailed Risk Visualizations');
  const mdBucketSumIdx = md.indexOf('## Executive Bucket Summary');
  const mdDeltaSecIdx = md.indexOf('## Baseline Regression Delta');
  const mdFindingsIdx = md.indexOf('## Findings by Bucket');
  assert.ok(mdDashIdx > 0 && mdDeltaImgIdx > mdDashIdx && mdDeltaImgIdx < mdExecIdx, 'Markdown delta visual must appear at top under Executive Risk Dashboard');
  assert.ok(mdDeltaSecIdx > mdVizIdx && mdDeltaSecIdx > mdBucketSumIdx, 'Markdown Baseline Regression Delta long item tables must appear after all visuals and summary tables');
  assert.ok(mdFindingsIdx > mdDeltaSecIdx, 'Markdown Findings by Bucket must appear after Baseline Regression Delta');

  // Verify capAggregateReport keeps CLI JSON strictly <= 8 KiB while preserving compact riskSurfaceDelta stats
  const capped = capAggregateReport(report, MAX_REPORT_OUTPUT_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_REPORT_OUTPUT_BYTES);
  assert.ok(capped.baselineDelta.riskSurfaceDelta);
  assert.equal(capped.baselineDelta.riskSurfaceDelta.reducedVolume, rsd.reducedVolume);
  assert.equal(capped.baselineDelta.riskSurfaceDelta.newVolume, rsd.newVolume);

  // Zero-delta case renders clean unchanged banner without NaN
  const zeroSvg = renderRiskSurfaceDeltaSvg({
    baselineDelta: { available: true, counts: { persisting: 0, fixed: 0, newFindings: 0, notRechecked: 0 }, persisting: [], fixed: [], newFindings: [], notRechecked: [] },
  });
  assert.ok(zeroSvg.includes('Zero Surface Delta — Risk Topology Unchanged'));
  assert.equal(zeroSvg.includes('NaN'), false);

  // buildBaselineRiskSurfaceDelta standalone check
  const standalone = buildBaselineRiskSurfaceDelta({ fixed: baselineFindings.slice(0, 1), newFindings: [], persisting: [], notRechecked: [] });
  assert.ok(standalone.reducedVolume > 0 && standalone.newVolume === 0 && standalone.netDeltaPercent === -100);
});
