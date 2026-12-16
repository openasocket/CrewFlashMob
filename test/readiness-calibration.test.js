'use strict';
/**
 * Contextual Readiness Index (`contextual-risk-v2`) Calibration Matrix Suite.
 *
 * Locks all 6 end-to-end readiness invariants offline and deterministically ($0.00):
 *   1. Final/Deduped & Verified Basis (10 raw dupes across 4 agents == 1 corroborated
 *      finding at 1.10x; Stage 3 false_positive = 0.00; disputed = 0.45x < confirmed).
 *   2. Real-Risk Anchored Grading vs. Legacy Penalty-100 Wall (1 default-active PII
 *      Critical -> Grade D <= 49; 2+ -> Grade F <= 34; 17 low-consequence Mediums or
 *      50 Low hygiene items stay >= 65/100 without hitting an automatic F wall).
 *   3. Application Scale Normalization (identical 12 Medium runtime findings score
 *      higher on a large 400-file app [scaleFactor ~ 2.0] than on a micro 10-file
 *      script [scaleFactor ~ 0.85], while a default-active PII Critical still enforces
 *      the hard Grade D ceiling regardless of repo size).
 *   4. Default-Install Context Attenuation (3-of-6 opt_in / non_runtime scan scores
 *      materially higher than 6-of-6 default-active while keeping all 6 findings in
 *      report.findings with explicit activation pills in HTML & Markdown reports).
 *   5. Area Score Resilience Across All 4 Executive Areas (15 low-consequence Mediums
 *      stay in 70-90/100 across security, scalability, usability, and product, whereas
 *      15 default-active High/Critical consequential defects drive area score & posture
 *      sharply downward).
 *   6. Remediation ROI & Funnel Stage 3 Consistency (remediationRoi.projectedReadinessScore
 *      equals computeReadinessMetrics(remainingFindings, ...) verbatim, and fixing a
 *      ceiling-triggering PII Critical immediately lifts the grade ceiling).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendBoardPost } = require('../lib/flashmob');
const { analyzeApplicationProfile } = require('../lib/readiness-context');
const {
  EXECUTIVE_BUCKETS,
  computeReadinessMetrics,
  aggregateCrewReport,
  recomputeReportMetricsFromFindings,
} = require('../lib/report-aggregate');
const { aggregateFunnelReport } = require('../lib/funnel-audit');
const {
  renderExecutiveHtmlReport,
  renderExecutiveMarkdownReport,
} = require('../lib/report-visuals');

test('1. Final/Deduped & Verified Basis: 10 raw duplicates across 4 agents match 1 corroborated finding (1.10x, never 10x); false_positive = 0.00; disputed = 0.45x < confirmed', () => {
  // 10 raw FINDING lines across 4 Crew agents (TinFoil, EdgeLord, NeckBeard, InfraSmith)
  // describing the same underlying defect across slight title / line-range variants.
  let tenRawBoard = '';
  tenRawBoard = appendBoardPost(
    tenRawBoard,
    'calib-dedupe-10',
    1,
    'coordinator',
    'all',
    'Roster: @tinfoil-audit @edgelord-audit @neckbeard-audit @infrasmith-audit'
  );
  const agentPosts = [
    [
      'tinfoil-audit',
      [
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=POST handler processes payload without verifying X-Hub-Signature-256 | recommendation=Verify HMAC-SHA256 with timingSafeEqual',
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=./src/webhooks/ingest.js:40-45 | evidence=Webhook ingest skips X-Hub-Signature-256 validation | recommendation=Verify HMAC-SHA256 signature',
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:43 | evidence=No HMAC check on incoming webhook body | recommendation=Require valid HMAC digest',
      ],
    ],
    [
      'edgelord-audit',
      [
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=Unsigned curl POST accepted with 200 OK | recommendation=Fail closed with 401 on invalid HMAC',
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js#L41-L44 | evidence=Forged webhook event bypasses missing HMAC check | recommendation=Reject unsigned payloads',
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42:5 | evidence=Empty signature header still accepted | recommendation=Enforce constant-time HMAC check',
      ],
    ],
    [
      'neckbeard-audit',
      [
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=Raw JSON parsed before HMAC authentication | recommendation=Authenticate raw buffer with HMAC-SHA256',
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:39-46 | evidence=Missing cryptographic signature guard on ingest route | recommendation=Validate HMAC header before JSON.parse',
      ],
    ],
    [
      'infrasmith-audit',
      [
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=Public webhook endpoint lacks signature check | recommendation=Configure webhook secret and HMAC verifier',
        'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js | evidence=Webhook ingest module omits HMAC validation | recommendation=Enforce HMAC verification middleware',
      ],
    ],
  ];
  let postIdx = 2;
  for (const [handle, lines] of agentPosts) {
    tenRawBoard = appendBoardPost(tenRawBoard, 'calib-dedupe-10', postIdx++, handle, 'coordinator', lines.join('\n'));
  }

  // Reference board: 1 corroborated finding (2 agents reporting once each on the exact same defect)
  let oneCorroboratedBoard = '';
  oneCorroboratedBoard = appendBoardPost(
    oneCorroboratedBoard,
    'calib-dedupe-1',
    1,
    'coordinator',
    'all',
    'Roster: @tinfoil-audit @edgelord-audit'
  );
  oneCorroboratedBoard = appendBoardPost(
    oneCorroboratedBoard,
    'calib-dedupe-1',
    2,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=POST handler processes payload without verifying X-Hub-Signature-256 | recommendation=Verify HMAC-SHA256 with timingSafeEqual'
  );
  oneCorroboratedBoard = appendBoardPost(
    oneCorroboratedBoard,
    'calib-dedupe-1',
    3,
    'edgelord-audit',
    'coordinator',
    'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=Unsigned curl POST accepted with 200 OK | recommendation=Fail closed with 401 on invalid HMAC'
  );

  // Single uncorroborated finding (1 agent only -> 0.85x unverified vs 1.10x corroborated)
  let singleAgentBoard = '';
  singleAgentBoard = appendBoardPost(singleAgentBoard, 'calib-single', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit');
  singleAgentBoard = appendBoardPost(
    singleAgentBoard,
    'calib-single',
    2,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | activation=default | sensitivity=internal | title=Missing Webhook HMAC Signature Verification | location=src/webhooks/ingest.js:42 | evidence=POST handler processes payload without verifying X-Hub-Signature-256 | recommendation=Verify HMAC-SHA256 with timingSafeEqual'
  );

  const tenRawReport = aggregateCrewReport({ boards: [tenRawBoard], scanDisk: false });
  const oneCorroboratedReport = aggregateCrewReport({ boards: [oneCorroboratedBoard], scanDisk: false });
  const singleAgentReport = aggregateCrewReport({ boards: [singleAgentBoard], scanDisk: false });

  assert.equal(tenRawReport.rawFindingCount, 10);
  assert.equal(tenRawReport.findings.length, 1);
  assert.equal(tenRawReport.findings[0].corroborated, true);
  assert.equal(tenRawReport.findings[0].scoringContext.evidenceMultiplier, 1.1);
  assert.equal(tenRawReport.totalPenalty, oneCorroboratedReport.totalPenalty);
  assert.equal(tenRawReport.readinessScore, oneCorroboratedReport.readinessScore);
  // Corroboration applies 1.10x confidence (vs 0.85x single unverified), never 10x linear penalty
  assert.ok(
    tenRawReport.totalPenalty < singleAgentReport.totalPenalty * 1.4,
    `expected 1.10x/0.85x (~1.29x) corroboration ratio, never 10x (got ${tenRawReport.totalPenalty} vs ${singleAgentReport.totalPenalty})`
  );

  // Stage 3 verdicts: false_positive = 0.00, disputed = 0.45x < confirmed (1.10x)
  const makeFindingWithVerdict = (verdict) => ({
    id: 'F-01',
    title: 'Potential SQL Injection in Account Search Filter',
    severity: 'high',
    bucket: 'security',
    impact: 'high',
    likelihood: 'high',
    orgRisk: 'breach',
    activation: 'default',
    sensitivity: 'internal',
    location: 'src/accounts/search.js:77',
    adversarialVerification: { verdict },
  });

  const fpFinding = makeFindingWithVerdict('false_positive');
  const disputedFinding = makeFindingWithVerdict('disputed');
  const confirmedFinding = makeFindingWithVerdict('confirmed');

  const fpMetrics = computeReadinessMetrics([fpFinding]);
  const disputedMetrics = computeReadinessMetrics([disputedFinding]);
  const confirmedMetrics = computeReadinessMetrics([confirmedFinding]);

  assert.equal(fpFinding.contextualPenalty, 0);
  assert.equal(fpFinding.scoringContext.evidenceMultiplier, 0);
  assert.equal(fpMetrics.totalPenalty, 0);
  assert.equal(fpMetrics.readinessScore, 100);
  assert.equal(fpMetrics.severityCounts.total, 0);

  assert.equal(disputedFinding.scoringContext.evidenceMultiplier, 0.45);
  assert.equal(confirmedFinding.scoringContext.evidenceMultiplier, 1.1);
  assert.ok(disputedMetrics.totalPenalty < confirmedMetrics.totalPenalty);
  assert.ok(disputedMetrics.readinessScore > confirmedMetrics.readinessScore);
});

test('2. Real-Risk Anchored Grading vs. Penalty-100 Wall: PII Criticals cap at D (<= 49) / F (<= 34), while 17 low-consequence Mediums or 50 Low hygiene items stay >= 65/100', () => {
  // 2a. 1 confirmed default-active Critical touching regulated/PII data caps overall grade at D (<= 49)
  const onePiiCritical = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'Unauthenticated Customer SSN & Card Export on Trust Boundary',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      activation: 'default',
      sensitivity: 'regulated',
      location: 'src/api/pii-export.js:18',
      adversarialVerification: { verdict: 'confirmed' },
    },
  ]);
  assert.equal(onePiiCritical.riskGrade, 'D');
  assert.ok(onePiiCritical.readinessScore <= 49, `expected <= 49, got ${onePiiCritical.readinessScore}`);
  assert.equal(onePiiCritical.gradeCeiling.applied, true);
  assert.equal(onePiiCritical.gradeCeiling.maxGrade, 'D');

  // 2b. 2+ confirmed default-active Criticals touching regulated/PII data cap overall grade at F (<= 34)
  const twoPiiCriticals = computeReadinessMetrics([
    {
      id: 'F-01',
      title: 'Unauthenticated Customer SSN Export on Trust Boundary',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'breach',
      activation: 'default',
      sensitivity: 'regulated',
      location: 'src/api/pii-export.js:18',
      adversarialVerification: { verdict: 'confirmed' },
    },
    {
      id: 'F-02',
      title: 'Raw Stripe Card Number & CVV Written to Public Error Response',
      severity: 'critical',
      bucket: 'security',
      impact: 'critical',
      likelihood: 'high',
      orgRisk: 'compliance',
      activation: 'default',
      sensitivity: 'regulated',
      location: 'src/billing/charge.js:94',
      adversarialVerification: { verdict: 'confirmed' },
    },
  ]);
  assert.equal(twoPiiCriticals.riskGrade, 'F');
  assert.ok(twoPiiCriticals.readinessScore <= 34, `expected <= 34, got ${twoPiiCriticals.readinessScore}`);
  assert.equal(twoPiiCriticals.gradeCeiling.applied, true);
  assert.equal(twoPiiCriticals.gradeCeiling.maxGrade, 'F');

  // 2c. 17 non-consequential Mediums (impact=low, non-sensitive) do NOT hit an automatic F (stay >= 65/100)
  const buckets = ['scalability', 'usability', 'product', 'security'];
  const seventeenLowConseqMediums = Array.from({ length: 17 }, (_, i) => ({
    id: `F-${String(i + 1).padStart(2, '0')}`,
    title: `Non-consequential internal refactor note ${i + 1} variant_${i * 13}`,
    severity: 'medium',
    bucket: buckets[i % buckets.length],
    impact: 'low',
    likelihood: 'medium',
    activation: 'default',
    sensitivity: 'none',
    location: `src/internal/helper_${i + 1}.js:20`,
  }));
  const med17Metrics = computeReadinessMetrics(seventeenLowConseqMediums);
  assert.equal(med17Metrics.gradeCeiling.triggered, false);
  assert.notEqual(med17Metrics.riskGrade, 'F');
  assert.notEqual(med17Metrics.riskGrade, 'D');
  assert.ok(
    med17Metrics.readinessScore >= 65,
    `expected 17 low-consequence Mediums >= 65/100, got ${med17Metrics.readinessScore}/100 (Grade ${med17Metrics.riskGrade})`
  );

  // 2d. 50 Low hygiene items do NOT get an automatic F (stay >= 65/100)
  const fiftyLowHygiene = Array.from({ length: 50 }, (_, i) => ({
    id: `F-${String(i + 1).padStart(2, '0')}`,
    title: `Minor style & dead-comment hygiene cleanup ${i + 1} sym_${i * 7}`,
    severity: 'low',
    bucket: buckets[i % buckets.length],
    impact: 'low',
    likelihood: 'low',
    activation: 'default',
    sensitivity: 'none',
    location: `src/utils/util_${i + 1}.js:${(i % 40) + 1}`,
  }));
  const low50Metrics = computeReadinessMetrics(fiftyLowHygiene);
  assert.equal(low50Metrics.gradeCeiling.triggered, false);
  assert.notEqual(low50Metrics.riskGrade, 'F');
  assert.notEqual(low50Metrics.riskGrade, 'D');
  assert.ok(
    low50Metrics.readinessScore >= 65,
    `expected 50 Low hygiene items >= 65/100, got ${low50Metrics.readinessScore}/100 (Grade ${low50Metrics.riskGrade})`
  );
});

test('3. Application Scale Normalization: 12 identical Medium runtime findings score higher on a 400-file large app (scaleFactor ~ 2.0) than a 10-file micro script (scaleFactor ~ 0.85), while PII Critical still caps at D', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-calib-scale-'));
  try {
    const microDir = path.join(tmpRoot, 'micro-script');
    const largeDir = path.join(tmpRoot, 'large-platform');
    fs.mkdirSync(path.join(microDir, 'src'), { recursive: true });
    fs.mkdirSync(largeDir, { recursive: true });

    // Seed 10-file micro repository
    for (let i = 1; i <= 10; i += 1) {
      fs.writeFileSync(path.join(microDir, 'src', `mod_${i}.js`), `module.exports = { id: ${i} };\n`, 'utf8');
    }

    // Seed 400-file large multi-subsystem repository
    for (let i = 1; i <= 400; i += 1) {
      const sub = `sub_${(i % 8) + 1}`;
      const subDir = path.join(largeDir, 'src', sub);
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, `service_${i}.js`), `exports.run${i} = () => ${i};\n`, 'utf8');
    }

    const microProfile = analyzeApplicationProfile({ cwd: microDir });
    const largeProfile = analyzeApplicationProfile({ cwd: largeDir });

    assert.equal(microProfile.scaleTier, 'micro');
    assert.equal(microProfile.totalFiles, 10);
    assert.equal(microProfile.scaleFactor, 0.85);

    assert.equal(largeProfile.scaleTier, 'large');
    assert.equal(largeProfile.totalFiles, 400);
    assert.equal(largeProfile.scaleFactor, 2.0);

    // Identical board of 12 Medium runtime findings (with full-read COVERAGE records so scores are not suppressed)
    const twelveMediumLines = Array.from(
      { length: 12 },
      (_, idx) =>
        `FINDING | severity=medium | bucket=${EXECUTIVE_BUCKETS[idx % 4].id} | likelihood=medium | impact=medium | activation=default | sensitivity=internal | title=Unbounded Retry Backoff on Client_${idx + 1} | location=src/mod_${(idx % 10) + 1}.js:${idx + 5} | evidence=Fixed 100ms retry loop under upstream 503 | recommendation=Add exponential backoff with jitter`
    );
    const microCovLines = Array.from({ length: 10 }, (_, i) => `COVERAGE | file=src/mod_${i + 1}.js | lines=all | mode=full`);
    const largeCovLines = Array.from(
      { length: 400 },
      (_, i) => `COVERAGE | file=src/sub_${((i + 1) % 8) + 1}/service_${i + 1}.js | lines=all | mode=full`
    );
    let microMed12Board = appendBoardPost('', 'scale-calib', 1, 'coordinator', 'all', 'Roster: @neckbeard-audit');
    microMed12Board = appendBoardPost(
      microMed12Board,
      'scale-calib',
      2,
      'neckbeard-audit',
      'coordinator',
      [...twelveMediumLines, ...microCovLines].join('\n')
    );
    let largeMed12Board = appendBoardPost('', 'scale-calib', 1, 'coordinator', 'all', 'Roster: @neckbeard-audit');
    largeMed12Board = appendBoardPost(
      largeMed12Board,
      'scale-calib',
      2,
      'neckbeard-audit',
      'coordinator',
      [...twelveMediumLines, ...largeCovLines].join('\n')
    );

    const microReport = aggregateCrewReport({ boards: [microMed12Board], cwd: microDir });
    const largeReport = aggregateCrewReport({ boards: [largeMed12Board], cwd: largeDir });

    assert.equal(microReport.applicationProfile.scaleTier, 'micro');
    assert.equal(microReport.applicationProfile.scaleFactor, 0.85);
    assert.equal(largeReport.applicationProfile.scaleTier, 'large');
    assert.equal(largeReport.applicationProfile.scaleFactor, 2.0);
    assert.ok(
      largeReport.readinessScore > microReport.readinessScore,
      `expected large 400-file app (${largeReport.readinessScore}) > micro 10-file script (${microReport.readinessScore}) for identical 12 Medium findings`
    );

    // Adding 1 confirmed default-active PII Critical STILL triggers the hard Grade D (<= 49) ceiling on the 400-file large app!
    let critOnLargeBoard = appendBoardPost(
      largeMed12Board,
      'scale-calib',
      3,
      'tinfoil-audit',
      'coordinator',
      'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | activation=default | sensitivity=regulated | title=Unauthenticated Customer SSN Dump | location=src/sub_1/service_1.js:1 | evidence=Public route returns raw SSN records | recommendation=Enforce auth and field-level redaction'
    );
    const largeWithPiiCrit = aggregateCrewReport({ boards: [critOnLargeBoard], cwd: largeDir });
    assert.equal(largeWithPiiCrit.applicationProfile.scaleTier, 'large');
    assert.equal(largeWithPiiCrit.applicationProfile.scaleFactor, 2.0);
    assert.equal(largeWithPiiCrit.gradeCeiling.applied, true);
    assert.equal(largeWithPiiCrit.riskGrade, 'D');
    assert.ok(largeWithPiiCrit.readinessScore <= 49);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('4. Default-Install Context Attenuation (3-of-6 Scenario): 3 inactive (opt_in / non_runtime) findings score materially higher than 6 default-active while all 6 remain in report.findings with HTML/Markdown pills', () => {
  const buildSixFindingsBoard = (attenuateHalf) => {
    const specs = [
      { bucket: 'security', act: 'default', loc: 'src/auth/session.js:30', title: 'Session Cookie Missing SameSite=Lax Explicit Attribute' },
      { bucket: 'scalability', act: 'default', loc: 'src/db/query.js:52', title: 'Missing Composite Index on Audit Events Timestamp Column' },
      { bucket: 'usability', act: 'default', loc: 'src/ui/Modal.tsx:74', title: 'Dialog Escape Key Handler Missing Focus Return to Trigger' },
      {
        bucket: 'security',
        act: attenuateHalf ? 'opt_in' : 'default',
        loc: 'src/http/headerTrace.js:19',
        title: 'Verbose Request Header Echo on Diagnostic Route',
      },
      {
        bucket: 'scalability',
        act: attenuateHalf ? 'opt_in' : 'default',
        loc: 'src/plugins/extensionLoader.js:41',
        title: 'Synchronous Manifest Parse During Plugin Bootstrap',
      },
      {
        bucket: 'product',
        act: attenuateHalf ? 'non_runtime' : 'default',
        loc: attenuateHalf ? 'examples/sandbox-demo.js:15' : 'src/billing/planBanner.js:15',
        title: 'Hardcoded Legacy Trial Banner Copy in Checkout Preview',
      },
    ];
    let b = appendBoardPost('', attenuateHalf ? 'six-half' : 'six-default', 1, 'coordinator', 'all', 'Roster: @neckbeard-audit');
    const lines = specs.map(
      (s) =>
        `FINDING | severity=high | bucket=${s.bucket} | likelihood=medium | impact=high | activation=${s.act} | sensitivity=internal | title=${s.title} | location=${s.loc} | evidence=Verified in static inspection | recommendation=Apply targeted fix`
    );
    b = appendBoardPost(b, attenuateHalf ? 'six-half' : 'six-default', 2, 'neckbeard-audit', 'coordinator', lines.join('\n'));
    return b;
  };

  const allDefaultReport = aggregateCrewReport({ boards: [buildSixFindingsBoard(false)], scanDisk: false });
  const halfInactiveReport = aggregateCrewReport({ boards: [buildSixFindingsBoard(true)], scanDisk: false });

  // Zero silent suppression: all 6 findings remain in report.findings
  assert.equal(allDefaultReport.findings.length, 6);
  assert.equal(halfInactiveReport.findings.length, 6);

  // Materially lower penalty & higher readiness score when 3 of 6 are inactive in default install
  assert.ok(
    halfInactiveReport.totalPenalty < allDefaultReport.totalPenalty * 0.65,
    `expected > 35% penalty reduction, got ${halfInactiveReport.totalPenalty} vs ${allDefaultReport.totalPenalty}`
  );
  assert.ok(
    halfInactiveReport.readinessScore >= allDefaultReport.readinessScore + 5,
    `expected materially higher readinessScore (${halfInactiveReport.readinessScore} vs ${allDefaultReport.readinessScore})`
  );

  // Explicit activation pills & tooltips rendered across both HTML (light/dark) and Markdown outputs
  for (const theme of ['light', 'dark']) {
    const html = renderExecutiveHtmlReport(halfInactiveReport, { theme });
    assert.ok(html.includes('Opt-In · 0.25×'), `missing Opt-In pill in ${theme} HTML`);
    assert.ok(html.includes('Non-Runtime · 0.10×'), `missing Non-Runtime pill in ${theme} HTML`);
    for (const f of halfInactiveReport.findings) {
      assert.ok(html.includes(f.title), `finding '${f.title}' must remain visible in ${theme} HTML`);
    }
  }
  const md = renderExecutiveMarkdownReport(halfInactiveReport);
  assert.ok(md.includes('`Opt-In · 0.25×`'));
  assert.ok(md.includes('`Non-Runtime · 0.10×`'));
  for (const f of halfInactiveReport.findings) {
    assert.ok(md.includes(f.title), `finding '${f.title}' must remain visible in Markdown`);
  }
});

test('5. Area Score Resilience Across All 4 Areas: 15 low-consequence Mediums stay in 70-90/100 across security, scalability, usability, and product, whereas 15 consequential High/Critical defects drive area score & posture down', () => {
  for (const bucketMeta of EXECUTIVE_BUCKETS) {
    const areaId = bucketMeta.id;

    // 5a. 15 low-consequence Mediums in this area stay in sensible 70-90/100 range (never collapsing to 0-15/100)
    const lowConseq15 = Array.from({ length: 15 }, (_, i) => ({
      id: `F-${String(i + 1).padStart(2, '0')}`,
      title: `Low-consequence ${areaId} code hygiene observation ${i + 1} ref_${i * 23}`,
      severity: 'medium',
      bucket: areaId,
      impact: 'low',
      likelihood: 'medium',
      activation: 'default',
      sensitivity: 'none',
      location: `src/${areaId}/item_${i + 1}.js:${i + 10}`,
    }));
    const lowRes = computeReadinessMetrics(lowConseq15);
    const lowArea = lowRes.buckets.find((b) => b.id === areaId);
    assert.ok(lowArea, `missing bucket ${areaId}`);
    assert.ok(
      lowArea.readinessScore >= 70 && lowArea.readinessScore <= 90,
      `expected ${areaId} with 15 low-consequence Mediums in [70, 90], got ${lowArea.readinessScore}/100`
    );
    assert.notEqual(lowArea.posture, 'Critical');
    assert.notEqual(lowArea.posture, 'High Risk');

    // 5b. 15 default-active High/Critical consequential defects in this area drive area score & posture sharply downward
    const consequential15 = Array.from({ length: 15 }, (_, i) => ({
      id: `C-${String(i + 1).padStart(2, '0')}`,
      title: `Consequential ${areaId} production failure vector ${i + 1} mode_${i * 31}`,
      severity: i < 3 ? 'critical' : 'high',
      bucket: areaId,
      impact: i < 3 ? 'critical' : 'high',
      likelihood: 'high',
      orgRisk: areaId === 'security' ? 'breach' : 'outage',
      activation: 'default',
      sensitivity: i < 3 ? 'sensitive' : 'internal',
      location: `src/${areaId}/core_${i + 1}.js:${i + 20}`,
      adversarialVerification: { verdict: 'confirmed' },
    }));
    const highRes = computeReadinessMetrics(consequential15);
    const highArea = highRes.buckets.find((b) => b.id === areaId);
    assert.ok(
      highArea.readinessScore <= 34,
      `expected ${areaId} with 15 default-active High/Critical consequential defects <= 34/100, got ${highArea.readinessScore}/100`
    );
    assert.ok(
      lowArea.readinessScore - highArea.readinessScore >= 40,
      `expected >= 40-pt separation in ${areaId}, got ${lowArea.readinessScore} vs ${highArea.readinessScore}`
    );
    assert.equal(highArea.posture, 'Critical');
  }
});

test('6. ROI & Funnel Stage 3 Consistency: remediationRoi.projectedReadinessScore matches computeReadinessMetrics(remainingFindings) verbatim and lifts PII Critical ceiling; Stage 3 recomputation stays 100% synced', () => {
  const appProfile = {
    repoContextAvailable: true,
    scaleTier: 'medium',
    scaleFactor: 1.5,
    totalFiles: 100,
    totalBytes: 1200000,
    totalLines: 22000,
    subsystemCount: 5,
    scannedFiles: 100,
    dataSensitivity: {
      level: 'regulated',
      signals: ['pii:ssn', 'payment:stripe'],
      hasSensitiveData: true,
      trustBoundaryCount: 4,
      chainCount: 1,
    },
    deploymentExposure: 'public_network',
    exposureSignals: ['server:express'],
  };

  let board = appendBoardPost('', 'calib-roi', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit @neckbeard-audit @hipster-audit');
  board = appendBoardPost(
    board,
    'calib-roi',
    2,
    'tinfoil-audit',
    'coordinator',
    'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | activation=default | sensitivity=regulated | title=Unauthenticated Customer SSN Export | location=src/api/ssn.js:14 | evidence=Direct GET dumps raw SSN table | recommendation=Require authenticated admin session'
  );
  board = appendBoardPost(
    board,
    'calib-roi',
    3,
    'neckbeard-audit',
    'coordinator',
    [
      'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=internal | title=Missing Query Timeout on Reporting Endpoint | location=src/reports/run.js:51 | evidence=Long analytical query holds pool slot | recommendation=Set 5s statement_timeout',
      'FINDING | severity=medium | bucket=scalability | likelihood=low | impact=low | risk=outage | activation=opt_in | sensitivity=none | title=Experimental CSV Stream High-Watermark Unset | location=src/experimental/csv.js:22 | evidence=Uses default 16 KiB chunk size | recommendation=Tune stream highWaterMark',
    ].join('\n')
  );
  board = appendBoardPost(
    board,
    'calib-roi',
    4,
    'hipster-audit',
    'coordinator',
    'FINDING | severity=low | bucket=usability | likelihood=low | impact=low | risk=churn | activation=default | sensitivity=none | title=Subtle Secondary Tooltip Delay on Hover | location=src/ui/Tooltip.tsx:18 | evidence=300ms hover delay feels slightly sluggish | recommendation=Reduce delay to 150ms'
  );

  const report = aggregateCrewReport({ boards: [board], applicationProfile: appProfile, scanDisk: false });
  assert.equal(report.readinessScore, 49);
  assert.equal(report.riskGrade, 'D');
  assert.equal(report.gradeCeiling.applied, true);

  const roi = report.riskSurface.remediationRoi;
  const topFixIds = new Set(roi.topFixes.map((tf) => tf.id));
  assert.ok(topFixIds.has('F-01'), 'topFixes must prioritize ceiling-triggering PII Critical F-01');

  const remainingFindings = report.findings
    .filter((f) => !topFixIds.has(f.id))
    .map((f) => ({ ...f, ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}) }));
  const directRemaining = computeReadinessMetrics(remainingFindings, report.coverage, {
    applicationProfile: report.applicationProfile,
  });

  // Exact parity between remediationRoi projection and computeReadinessMetrics(remainingFindings, ...)
  assert.equal(roi.projectedReadinessScore, directRemaining.readinessScore);
  assert.equal(roi.projectedRiskGrade, directRemaining.riskGrade);
  assert.equal(roi.projectedGradeCeiling.applied, false);
  assert.ok(roi.projectedReadinessScore >= 90, `expected ceiling lift to >= 90/100, got ${roi.projectedReadinessScore}`);

  // Stage 3 recomputation consistency via recomputeReportMetricsFromFindings & aggregateFunnelReport
  const postStage3Findings = report.findings
    .filter((f) => f.id !== 'F-01')
    .map((f) =>
      f.id === 'F-02'
        ? { ...f, adversarialVerification: { verdict: 'disputed' } }
        : { ...f }
    );
  const recomputed = recomputeReportMetricsFromFindings(report, postStage3Findings, {
    applicationProfile: appProfile,
  });
  const directStage3 = computeReadinessMetrics(
    recomputed.findings.map((f) => ({ ...f, ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}) })),
    recomputed.coverage,
    { applicationProfile: appProfile }
  );
  assert.equal(recomputed.readinessScore, directStage3.readinessScore);
  assert.equal(recomputed.gradeCeiling.applied, false);

  // End-to-end Funnel Stage 2 -> Stage 3 quarantine & disputed attenuation parity
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-calib-funnel-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src', 'api'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'api', 'ssn.js'), 'exports.handler = () => {};\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'api', 'cache.js'), 'exports.cache = () => {};\n', 'utf8');

    let s2Board = appendBoardPost('', 'funnel-s2-w1', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit @neckbeard-audit');
    s2Board = appendBoardPost(
      s2Board,
      'funnel-s2-w1',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | activation=default | sensitivity=regulated | title=Alleged SSN SQLi on Parameterized Endpoint | location=src/api/ssn.js:1 | evidence=Suspected raw interpolation | recommendation=Use parameterized query',
        'COVERAGE | file=src/api/ssn.js | lines=all | mode=full',
      ].join('\n')
    );
    s2Board = appendBoardPost(
      s2Board,
      'funnel-s2-w1',
      3,
      'neckbeard-audit',
      'coordinator',
      [
        'FINDING | severity=high | bucket=scalability | likelihood=medium | impact=high | risk=outage | activation=default | sensitivity=sensitive | title=Disputed Cache Eviction Contention Under Burst | location=src/api/cache.js:1 | evidence=Mutex contention suspected | recommendation=Shard LRU map',
        'COVERAGE | file=src/api/cache.js | lines=all | mode=full',
      ].join('\n')
    );

    let s3Board = appendBoardPost('', 'funnel-s3-w1', 1, 'coordinator', 'all', 'Roster: @edgelord-verifier');
    s3Board = appendBoardPost(
      s3Board,
      'funnel-s3-w1',
      2,
      'edgelord-verifier',
      'coordinator',
      [
        'VERIFY_FINDING | id=V-1 | verdict=false_positive | location=src/api/ssn.js:1 | evidence=Verified prepared placeholder $1 is strictly parameterized',
        'VERIFY_FINDING | id=V-2 | verdict=disputed | location=src/api/cache.js:1 | evidence=Synchronous map is bounded to 64 entries in default config',
      ].join('\n')
    );

    const boardDir = path.join(tmpDir, '.crew', 'audit', 'funnel');
    fs.mkdirSync(boardDir, { recursive: true });
    const s2Path = path.join(boardDir, 's2.md');
    const s3Path = path.join(boardDir, 's3.md');
    fs.writeFileSync(s2Path, s2Board, 'utf8');
    fs.writeFileSync(s3Path, s3Board, 'utf8');

    const funnelReport = aggregateFunnelReport({
      name: 'funnel',
      cwd: tmpDir,
      stage2Boards: [s2Path],
      stage3Boards: [s3Path],
    });
    assert.equal(funnelReport.scoringModel, 'contextual-risk-v2');
    assert.equal(funnelReport.funnel.verification.falsePositiveCount, 1);
    assert.equal(funnelReport.funnel.verification.disputedCount, 1);
    assert.equal(funnelReport.findings.length, 1);
    assert.equal(funnelReport.findings[0].scoringContext.evidenceMultiplier, 0.45);
    // Neither quarantined false_positive nor disputed High may trigger a hard grade ceiling
    assert.equal(funnelReport.gradeCeiling.applied, false);
    assert.ok(funnelReport.readinessScore >= 80, `expected >= 80 after FP quarantine + disputed attenuation, got ${funnelReport.readinessScore}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
