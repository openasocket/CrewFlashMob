'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendBoardPost } = require('../lib/flashmob');
const {
  COVERAGE_FORMAT_TEMPLATE,
  DEFAULT_MAX_AUDIT_FILES,
  DEFAULT_MAX_NECKBEARD_JSON_BYTES,
  DEFAULT_MAX_SHARD_BYTES,
  DEFAULT_LARGE_FILE_SPLIT_BYTES,
  DEFAULT_LOW_COVERAGE_THRESHOLD_PCT,
  scanAuditTargetFiles,
  loadTrustBoundaryFiles,
  buildCoverageShards,
  parseCoverageEntries,
  parseCoverageFromBoard,
  mergeLineIntervals,
  computeCoverageSummary,
  isFileLocationCovered,
} = require('../lib/audit-coverage');
const {
  PROVISIONAL_POSTURE_TAG,
  AUDIT_COVERAGE_FLOOR_INSTRUCTION,
  planFullCrewAudit,
  aggregateCrewReport,
  renderMarkdownReport,
} = require('../lib/report-aggregate');
const { renderHtmlReport } = require('../lib/report-visuals');
const { runCli, formatAggregateReportHuman } = require('../bin/crew-flashmob');

/**
 * Build a deterministic multi-line source fixture with exact UTF-8 byte length
 * and exact `\n`-terminated line count (`totalBytes >= lineCount * 8`).
 */
function buildExactSizedSource(totalBytes, lineCount, prefix = 'row') {
  assert.ok(Number.isInteger(totalBytes) && totalBytes > 0);
  assert.ok(Number.isInteger(lineCount) && lineCount > 0);
  const baseLineBytes = Math.floor(totalBytes / lineCount);
  const extraBytes = totalBytes - baseLineBytes * lineCount;
  assert.ok(baseLineBytes >= 12, `baseLineBytes (${baseLineBytes}) must be >= 12`);

  const lines = new Array(lineCount);
  for (let i = 0; i < lineCount; i += 1) {
    const targetLineBytes = baseLineBytes + (i < extraBytes ? 1 : 0);
    const head = `${prefix}_${String(i + 1).padStart(5, '0')}=`;
    const bodyLen = targetLineBytes - head.length - 1; // minus trailing '\n'
    assert.ok(bodyLen >= 0, `line header '${head}' exceeds targetLineBytes (${targetLineBytes})`);
    lines[i] = `${head}${'x'.repeat(bodyLen)}`;
  }
  const content = `${lines.join('\n')}\n`;
  assert.equal(Buffer.byteLength(content, 'utf8'), totalBytes);
  return content;
}

test('1. large-file sharding splits 180 KB App.jsx and 148 KB app.py into balanced contiguous line-range shards while small files stay whole', () => {
  assert.equal(DEFAULT_MAX_AUDIT_FILES, 5000);
  assert.equal(DEFAULT_MAX_SHARD_BYTES, 96 * 1024);
  assert.equal(DEFAULT_LARGE_FILE_SPLIT_BYTES, 64 * 1024);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-cov-shard-'));
  try {
    // 180 KB App.jsx (2,400 lines) and 148 KB app.py (1,800 lines)
    const appJsxBytes = 180 * 1024;
    const appPyBytes = 148 * 1024;
    fs.writeFileSync(
      path.join(tmpDir, 'App.jsx'),
      buildExactSizedSource(appJsxBytes, 2400, 'ui'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'app.py'),
      buildExactSizedSource(appPyBytes, 1800, 'py'),
      'utf8'
    );

    // Small source files (<= 64 KB) that must remain whole
    fs.mkdirSync(path.join(tmpDir, 'components'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'components', 'Header.jsx'),
      buildExactSizedSource(6 * 1024, 120, 'hdr'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'utils', 'format.js'),
      buildExactSizedSource(4 * 1024, 80, 'fmt'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'utils', 'constants.js'),
      buildExactSizedSource(2 * 1024, 40, 'cst'),
      'utf8'
    );

    // Ignored directories, binary files, metadata, and symlinks must be skipped safely
    for (const skippedDir of ['.git', 'node_modules', 'target', 'dist', '.next', 'build', '__pycache__']) {
      fs.mkdirSync(path.join(tmpDir, skippedDir), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, skippedDir, 'ignored.js'), 'export const x = 1;\n', 'utf8');
    }
    fs.writeFileSync(path.join(tmpDir, 'banner.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(tmpDir, 'nul-binary.txt'), Buffer.from([0x61, 0x00, 0x62, 0x0a]));
    fs.writeFileSync(path.join(tmpDir, '.neckbeard.json'), '{"trust_boundaries":[]}\n', 'utf8');
    fs.symlinkSync(path.join(tmpDir, 'app.py'), path.join(tmpDir, 'symlinked-app.py'));

    const scan = scanAuditTargetFiles(tmpDir, ['.']);
    assert.equal(scan.truncated, false);
    assert.equal(scan.skippedSymlinks, 1);
    assert.deepEqual(
      scan.inventory.map((f) => ({ relPath: f.relPath, bytes: f.bytes, lines: f.lines })),
      [
        { relPath: 'App.jsx', bytes: appJsxBytes, lines: 2400 },
        { relPath: 'app.py', bytes: appPyBytes, lines: 1800 },
        { relPath: 'components/Header.jsx', bytes: 6 * 1024, lines: 120 },
        { relPath: 'utils/constants.js', bytes: 2 * 1024, lines: 40 },
        { relPath: 'utils/format.js', bytes: 4 * 1024, lines: 80 },
      ]
    );
    assert.equal(scan.totalBytes, appJsxBytes + appPyBytes + 12 * 1024);

    // Target traversal outside cwd fails closed; maxFiles cap truncates cleanly
    assert.throws(() => scanAuditTargetFiles(tmpDir, ['../outside']), /escapes cwd/i);
    const cappedScan = scanAuditTargetFiles(tmpDir, ['.'], { maxFiles: 2 });
    assert.equal(cappedScan.totalFiles, 2);
    assert.equal(cappedScan.truncated, true);

    const shards = buildCoverageShards(scan.inventory, [], { workerCount: 4 });
    assert.ok(Array.isArray(shards) && shards.length >= 7);

    // 148 KB app.py (1,800 lines) -> 3 contiguous balanced line-range shards: 1-600, 601-1200, 1201-1800
    const appPyShards = shards.filter((s) => s.relPath === 'app.py');
    assert.equal(appPyShards.length, 3);
    assert.deepEqual(
      appPyShards.map((s) => s.target),
      ['app.py:1-600', 'app.py:601-1200', 'app.py:1201-1800']
    );
    assert.ok(appPyShards.every((s) => s.isSplit === true && s.bytes <= DEFAULT_LARGE_FILE_SPLIT_BYTES));
    assert.equal(appPyShards.reduce((sum, s) => sum + s.bytes, 0), appPyBytes);
    assert.equal(appPyShards.reduce((sum, s) => sum + s.lines, 0), 1800);

    // 180 KB App.jsx (2,400 lines) -> 3 contiguous balanced line-range shards: 1-800, 801-1600, 1601-2400
    const appJsxShards = shards.filter((s) => s.relPath === 'App.jsx');
    assert.equal(appJsxShards.length, 3);
    assert.deepEqual(
      appJsxShards.map((s) => s.target),
      ['App.jsx:1-800', 'App.jsx:801-1600', 'App.jsx:1601-2400']
    );
    assert.ok(appJsxShards.every((s) => s.isSplit === true && s.bytes <= DEFAULT_LARGE_FILE_SPLIT_BYTES));
    assert.equal(appJsxShards.reduce((sum, s) => sum + s.bytes, 0), appJsxBytes);
    assert.equal(appJsxShards.reduce((sum, s) => sum + s.lines, 0), 2400);

    // Small files remain whole (isSplit: false, linesSpec: 'all', no line-range suffix)
    const smallUnits = shards
      .filter((s) => s.relPath !== 'app.py' && s.relPath !== 'App.jsx')
      .flatMap((s) => s.files);
    assert.deepEqual(
      smallUnits.map((u) => u.relPath).sort(),
      ['components/Header.jsx', 'utils/constants.js', 'utils/format.js']
    );
    for (const unit of smallUnits) {
      assert.equal(unit.isSplit, false);
      assert.equal(unit.linesSpec, 'all');
      assert.equal(unit.target, unit.relPath);
    }

    // Anti-same-file collision spreads split chunks across distinct workers when workerCount (4) >= chunkCount (3)
    assert.equal(new Set(appPyShards.map((s) => s.assignedWorkerIndex)).size, 3);
    assert.equal(new Set(appJsxShards.map((s) => s.assignedWorkerIndex)).size, 3);
    assert.equal(shards.workerAssignments.length, 4);
    assert.equal(
      shards.workerAssignments.reduce((sum, w) => sum + w.totalBytes, 0),
      scan.totalBytes
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. .neckbeard.json trust boundaries mark app.py, sharepoint_pilot_production.py, and shared_confirmation_production.py requiredFullRead: true and prioritize them in audit-plan', () => {
  assert.equal(DEFAULT_MAX_NECKBEARD_JSON_BYTES, 512 * 1024);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-cov-nb-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'App.jsx'), buildExactSizedSource(180 * 1024, 2400, 'ui'), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'app.py'), buildExactSizedSource(148 * 1024, 1800, 'api'), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'sharepoint_pilot_production.py'),
      buildExactSizedSource(14 * 1024, 280, 'sp'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'shared_confirmation_production.py'),
      buildExactSizedSource(10 * 1024, 200, 'cfm'),
      'utf8'
    );
    fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'utils', 'helpers.py'),
      buildExactSizedSource(5 * 1024, 100, 'hlp'),
      'utf8'
    );

    // .neckbeard.json with sink arrows, line-suffixed paths, object items, and rejected traversal/placeholder noise
    fs.writeFileSync(
      path.join(tmpDir, '.neckbeard.json'),
      JSON.stringify({
        trust_boundaries: ['app.py->sharepoint,mongodb', '../../etc/passwd'],
        critical_files: ['./sharepoint_pilot_production.py:1-120', '<template-placeholder>'],
        entry_points: [{ file: 'shared_confirmation_production.py' }, { path: '/etc/shadow' }],
      }),
      'utf8'
    );

    const trustBoundaries = loadTrustBoundaryFiles(tmpDir);
    assert.deepEqual([...trustBoundaries].sort(), [
      'app.py',
      'shared_confirmation_production.py',
      'sharepoint_pilot_production.py',
    ]);

    const scan = scanAuditTargetFiles(tmpDir, ['.']);
    const shards = buildCoverageShards(scan.inventory, trustBoundaries, { workerCount: 4 });

    const tbShardFiles = new Set();
    for (const shard of shards) {
      const fileSet = new Set(shard.files.map((f) => f.relPath));
      if (
        fileSet.has('app.py') ||
        fileSet.has('sharepoint_pilot_production.py') ||
        fileSet.has('shared_confirmation_production.py')
      ) {
        assert.equal(shard.requiredFullRead, true, `expected requiredFullRead: true on ${shard.target}`);
        assert.equal(shard.trustBoundary, true);
        for (const f of fileSet) tbShardFiles.add(f);
      } else {
        assert.equal(shard.requiredFullRead, false, `expected requiredFullRead: false on ${shard.target}`);
        assert.equal(shard.trustBoundary, false);
      }
    }
    assert.deepEqual([...tbShardFiles].sort(), [
      'app.py',
      'shared_confirmation_production.py',
      'sharepoint_pilot_production.py',
    ]);

    // Every requiredFullRead trust-boundary shard precedes non-boundary shards
    const lastTbIdx = shards.map((s) => s.requiredFullRead).lastIndexOf(true);
    const firstNonTbIdx = shards.findIndex((s) => !s.requiredFullRead);
    assert.ok(lastTbIdx >= 0 && firstNonTbIdx > lastTbIdx);

    // End-to-end integration with planFullCrewAudit & CLI audit-plan
    const auditPlan = planFullCrewAudit({
      name: 'nb-priority-audit',
      host: 'antigravity',
      cwd: tmpDir,
      target: ['.'],
      buckets: ['security'],
      skillPaths: {},
    });
    assert.ok(auditPlan.coverageManifest);
    assert.deepEqual(auditPlan.coverageManifest.trustBoundaryFiles, [
      'app.py',
      'shared_confirmation_production.py',
      'sharepoint_pilot_production.py',
    ]);

    const planShards = auditPlan.coverageManifest.shards;
    const planLastTb = planShards.map((s) => s.requiredFullRead).lastIndexOf(true);
    const planFirstNonTb = planShards.findIndex((s) => !s.requiredFullRead);
    assert.ok(planFirstNonTb > planLastTb);

    // Every trust-boundary target is assigned as a requiredFullReadTarget to at least one security worker
    const assignedRequiredTargets = new Set();
    for (const wave of auditPlan.waves) {
      for (const member of wave.plan.members) {
        if (member.kind !== 'worker') continue;
        assert.ok(member.brief.includes(COVERAGE_FORMAT_TEMPLATE));
        assert.ok(member.brief.includes(AUDIT_COVERAGE_FLOOR_INSTRUCTION));
        for (const req of member.requiredFullReadTargets || []) {
          assignedRequiredTargets.add(req);
          assert.ok(member.brief.includes(req));
        }
      }
    }
    assert.deepEqual([...assignedRequiredTargets].sort(), [
      'app.py:1-600',
      'app.py:1201-1800',
      'app.py:601-1200',
      'shared_confirmation_production.py',
      'sharepoint_pilot_production.py',
    ]);

    // Symlinked .neckbeard.json fails closed
    const realNb = path.join(tmpDir, 'real-nb.json');
    fs.renameSync(path.join(tmpDir, '.neckbeard.json'), realNb);
    fs.symlinkSync(realNb, path.join(tmpDir, '.neckbeard.json'));
    assert.throws(() => loadTrustBoundaryFiles(tmpDir), /symlink/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. COVERAGE and legacy NOT CHECKED parsing enforce exact line-interval union math (1-100 + 80-200 -> 1-200) without double-counting bytes and distinguish full vs grep vs skipped', () => {
  // Direct interval union math: overlapping (1-100 + 80-200 -> 1-200) and adjacent (201-300 -> 1-300)
  assert.deepEqual(
    mergeLineIntervals([
      { start: 1, end: 100 },
      { start: 80, end: 200 },
    ]),
    [{ start: 1, end: 200 }]
  );
  assert.deepEqual(
    mergeLineIntervals(
      [
        { start: 80, end: 200 },
        { start: 1, end: 100 },
        { start: 201, end: 350 },
      ],
      300
    ),
    [{ start: 1, end: 300 }]
  );

  const inventory = [
    { relPath: 'app.py', bytes: 40000, lines: 400 },
    { relPath: 'App.jsx', bytes: 60000, lines: 600 },
    { relPath: 'sharepoint_pilot_production.py', bytes: 20000, lines: 200 },
    { relPath: 'shared_confirmation_production.py', bytes: 10000, lines: 100 },
    { relPath: 'utils/legacy.py', bytes: 10000, lines: 100 },
  ];
  const trustBoundaries = [
    'app.py',
    'sharepoint_pilot_production.py',
    'shared_confirmation_production.py',
  ];

  const tinfoilPost = [
    'Quoted contract template must be ignored:',
    `> ${COVERAGE_FORMAT_TEMPLATE}`,
    '```js',
    '// Code-fence example must also be ignored:',
    'COVERAGE | file=utils/legacy.py | lines=all | mode=full',
    '```',
    'COVERAGE | file=app.py | lines=1-100 | mode=full | reason=inspected auth & CORS setup',
    '- COVERAGE | file=app.py | lines=80-200 | mode=full | reason=inspected session middleware',
    'COVERAGE | file=App.jsx | lines=1-250 | mode=grep | reason=rg dangerouslySetInnerHTML check',
    'COVERAGE | file=utils/legacy.py | lines=none | mode=skipped | reason=deprecated CLI wrapper',
    '',
    '## NOT CHECKED',
    '- `sharepoint_pilot_production.py` — deferred due to token budget',
    '- `shared_confirmation_production.py:1-100` (not opened in Wave 1)',
  ].join('\n');

  const parsedEntries = parseCoverageEntries(tinfoilPost, {
    handle: 'tinfoil-audit',
    displayName: 'TinFoil',
  });
  assert.equal(parsedEntries.length, 6);
  assert.deepEqual(
    parsedEntries.map((e) => ({ file: e.file, lines: e.lines, mode: e.mode, source: e.source })),
    [
      { file: 'app.py', lines: '1-100', mode: 'full', source: 'coverage' },
      { file: 'app.py', lines: '80-200', mode: 'full', source: 'coverage' },
      { file: 'App.jsx', lines: '1-250', mode: 'grep', source: 'coverage' },
      { file: 'utils/legacy.py', lines: 'none', mode: 'skipped', source: 'coverage' },
      { file: 'sharepoint_pilot_production.py', lines: 'all', mode: 'skipped', source: 'not_checked' },
      { file: 'shared_confirmation_production.py', lines: '1-100', mode: 'skipped', source: 'not_checked' },
    ]
  );

  // Also test board-level parsing with overlapping cross-agent range (120-200) to confirm zero cross-agent double-counting
  let board = '';
  board = appendBoardPost(board, 'union-audit', 1, 'coordinator', 'all', 'Wave started.');
  board = appendBoardPost(board, 'union-audit', 2, 'tinfoil-audit', 'coordinator', tinfoilPost);
  board = appendBoardPost(
    board,
    'union-audit',
    3,
    'edgelord-audit',
    'coordinator',
    [
      '```crew-coverage',
      'COVERAGE | file=app.py:120-200 | mode=full | reason=re-verified middleware range',
      '```',
      '**Not checked:** None.',
    ].join('\n')
  );

  const boardEntries = parseCoverageFromBoard(board);
  assert.equal(boardEntries.length, 7);

  const summary = computeCoverageSummary(boardEntries, inventory, trustBoundaries);
  // app.py has 400 lines (40,000 B). 1-100 U 80-200 U 120-200 = 1-200 (200 lines = 50% = 20,000 B, never 22,100 B or 28,100 B!)
  const appPyDetail = summary.files.find((f) => f.relPath === 'app.py');
  assert.deepEqual(appPyDetail.intervals, [{ start: 1, end: 200 }]);
  assert.equal(appPyDetail.fullReadLines, 200);
  assert.equal(appPyDetail.fullReadBytes, 20000);
  assert.equal(appPyDetail.lineCoveragePct, 50);
  assert.equal(appPyDetail.status, 'partial');

  // Total bytes = 140,000; only 20,000 B from app.py:1-200 count toward fullReadBytes (grep and skipped contribute 0 B)
  assert.equal(summary.totalBytes, 140000);
  assert.equal(summary.fullReadBytes, 20000);
  assert.equal(summary.fullReadLines, 200);
  assert.equal(summary.fullReadFiles, 0);
  assert.equal(summary.partialReadFiles, 1);
  assert.deepEqual(summary.partialReadFilePaths, ['app.py']);
  assert.deepEqual(summary.grepOnlyFiles, ['App.jsx']);
  assert.deepEqual(summary.skippedFiles, [
    'shared_confirmation_production.py',
    'sharepoint_pilot_production.py',
    'utils/legacy.py',
  ]);
  // Partial read (50%) on trust-boundary app.py is NOT a full read, so all 3 trust boundaries remain unread in declaration priority order!
  assert.deepEqual(summary.unreadTrustBoundaryFiles, [
    'app.py',
    'sharepoint_pilot_production.py',
    'shared_confirmation_production.py',
  ]);

  // Per-agent union math also prevents self-overlap double-counting on TinFoil (1-100 + 80-200 -> 200 lines / 20,000 B)
  const tinfoilAgent = summary.byAgent.find((a) => a.handle === 'tinfoil-audit');
  assert.equal(tinfoilAgent.fullReadLines, 200);
  assert.equal(tinfoilAgent.fullReadBytes, 20000);
  assert.equal(tinfoilAgent.grepCount, 1);
  assert.equal(tinfoilAgent.skippedCount, 3);

  // Location coverage queries distinguish covered intervals from uncovered lines and grep/skipped files
  assert.equal(isFileLocationCovered(summary, 'app.py', 1, 200), true);
  assert.equal(isFileLocationCovered(summary, 'app.py', 95, 110), true);
  assert.equal(isFileLocationCovered(summary, 'app.py', 180, 205), false);
  assert.equal(isFileLocationCovered(summary, 'app.py'), false);
  assert.equal(isFileLocationCovered(summary, 'App.jsx', 10, 20), false);
  assert.equal(isFileLocationCovered(summary, 'sharepoint_pilot_production.py', 1, 10), false);
});

test('4. provisional readiness gating flags 15% shallow runs when Hipster greps or omits App.jsx as PROVISIONAL (LOW COVERAGE), and clears isProvisional when trust boundaries are full-read at >= 50% bytes', () => {
  assert.equal(DEFAULT_LOW_COVERAGE_THRESHOLD_PCT, 50);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-audit-cov-gate-'));
  try {
    // Exact 400,000-byte target repository:
    //   - App.jsx: 180,000 B (1,800 lines) [UI entry-point trust boundary]
    //   - app.py: 148,000 B (1,480 lines) [API trust boundary]
    //   - sharepoint_pilot_production.py: 36,000 B (360 lines) [trust boundary]
    //   - shared_confirmation_production.py: 24,000 B (240 lines) [trust boundary]
    //   - utils/format.js: 12,000 B (120 lines) [non-boundary helper]
    // Reading sharepoint (36,000 B) + shared_confirmation (24,000 B) = 60,000 / 400,000 = exact 15% byte coverage!
    fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'App.jsx'), buildExactSizedSource(180000, 1800, 'jsx'), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'app.py'), buildExactSizedSource(148000, 1480, 'api'), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'sharepoint_pilot_production.py'),
      buildExactSizedSource(36000, 360, 'sp'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'shared_confirmation_production.py'),
      buildExactSizedSource(24000, 240, 'cfm'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'utils', 'format.js'),
      buildExactSizedSource(12000, 120, 'fmt'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, '.neckbeard.json'),
      JSON.stringify({
        trust_boundaries: [
          'app.py->sharepoint,mongodb',
          'sharepoint_pilot_production.py',
          'shared_confirmation_production.py',
        ],
        entry_points: ['App.jsx'],
      }),
      'utf8'
    );

    // Case 4A: Hipster skims App.jsx with mode=grep while TinFoil full-reads 60,000 / 400,000 B (15%)
    let grepBoard = '';
    grepBoard = appendBoardPost(grepBoard, 'gate-grep', 1, 'coordinator', 'all', 'Audit started.');
    grepBoard = appendBoardPost(
      grepBoard,
      'gate-grep',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=medium | bucket=security | risk=breach | title=Missing SharePoint Webhook Nonce Check | location=sharepoint_pilot_production.py:44 | evidence=Replay token accepted twice | recommendation=Track nonce TTL',
        'COVERAGE | file=sharepoint_pilot_production.py | lines=all | mode=full',
        'COVERAGE | file=shared_confirmation_production.py | lines=all | mode=full',
      ].join('\n')
    );
    grepBoard = appendBoardPost(
      grepBoard,
      'gate-grep',
      3,
      'hipster-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=App.jsx | lines=all | mode=grep | reason=rg search for aria- attributes only',
      ].join('\n')
    );

    const grepBoardPath = path.join(tmpDir, 'grep-board.md');
    fs.writeFileSync(grepBoardPath, grepBoard, 'utf8');

    const provisionalGrepReport = aggregateCrewReport({
      boards: ['grep-board.md'],
      cwd: tmpDir,
      title: 'Shallow Grep Audit',
    });
    assert.equal(provisionalGrepReport.coverage.available, true);
    assert.equal(provisionalGrepReport.coverage.totalBytes, 400000);
    assert.equal(provisionalGrepReport.coverage.fullReadBytes, 60000);
    assert.equal(provisionalGrepReport.coverage.byteCoveragePct, 15);
    assert.equal(provisionalGrepReport.coverage.isProvisional, true);
    assert.ok(provisionalGrepReport.coverage.grepOnlyFiles.includes('App.jsx'));
    assert.ok(provisionalGrepReport.coverage.unreadTrustBoundaryFiles.includes('App.jsx'));
    assert.ok(provisionalGrepReport.coverage.unreadTrustBoundaryFiles.includes('app.py'));
    assert.ok(provisionalGrepReport.overallPosture.includes(PROVISIONAL_POSTURE_TAG));

    const mdProvisional = renderMarkdownReport(provisionalGrepReport);
    const htmlProvisional = renderHtmlReport(provisionalGrepReport);
    const humanProvisional = formatAggregateReportHuman(provisionalGrepReport);
    assert.ok(mdProvisional.includes('PROVISIONAL (LOW COVERAGE)'));
    assert.ok(mdProvisional.includes('`App.jsx`'));
    assert.ok(htmlProvisional.includes('PROVISIONAL (LOW COVERAGE)'));
    assert.ok(humanProvisional.includes('PROVISIONAL (LOW COVERAGE)'));
    assert.ok(humanProvisional.includes('App.jsx'));

    // CLI `report --json` also enforces provisional gating cleanly
    const cliProvisional = runCli(
      ['report', '--cwd', tmpDir, '--boards', 'grep-board.md', '--json'],
      { cwd: tmpDir, env: {} }
    );
    assert.equal(cliProvisional.ok, true);
    assert.equal(cliProvisional.data.coverage.byteCoveragePct, 15);
    assert.equal(cliProvisional.data.coverage.isProvisional, true);
    assert.ok(cliProvisional.data.coverage.grepOnlyFiles.includes('App.jsx'));
    assert.ok(cliProvisional.data.coverage.unreadTrustBoundaryFiles.includes('App.jsx'));
    assert.ok(cliProvisional.data.overallPosture.includes('PROVISIONAL (LOW COVERAGE)'));

    // Case 4B: Hipster leaves App.jsx completely unread (omitted) at 15% byte coverage -> still provisional & unreadTrustBoundaryFiles includes App.jsx
    let unreadBoard = '';
    unreadBoard = appendBoardPost(unreadBoard, 'gate-unread', 1, 'coordinator', 'all', 'Audit started.');
    unreadBoard = appendBoardPost(
      unreadBoard,
      'gate-unread',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=sharepoint_pilot_production.py | lines=all | mode=full',
        'COVERAGE | file=shared_confirmation_production.py | lines=all | mode=full',
      ].join('\n')
    );
    unreadBoard = appendBoardPost(unreadBoard, 'gate-unread', 3, 'hipster-audit', 'coordinator', 'NO_FINDINGS');

    const provisionalUnreadReport = aggregateCrewReport({
      boards: [unreadBoard],
      cwd: tmpDir,
      excludePaths: ['grep-board.md'],
    });
    assert.equal(provisionalUnreadReport.coverage.byteCoveragePct, 15);
    assert.equal(provisionalUnreadReport.coverage.isProvisional, true);
    assert.ok(provisionalUnreadReport.coverage.unreadTrustBoundaryFiles.includes('App.jsx'));
    assert.deepEqual(provisionalUnreadReport.coverage.grepOnlyFiles, []);
    assert.ok(provisionalUnreadReport.overallPosture.includes(PROVISIONAL_POSTURE_TAG));

    // Case 4C: All trust-boundary files are mode=full (across split line-range shards) and byte coverage >= 50% -> isProvisional === false
    let verifiedBoard = '';
    verifiedBoard = appendBoardPost(verifiedBoard, 'gate-full', 1, 'coordinator', 'all', 'Full audit started.');
    verifiedBoard = appendBoardPost(
      verifiedBoard,
      'gate-full',
      2,
      'tinfoil-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=app.py | lines=1-740 | mode=full',
        'COVERAGE | file=sharepoint_pilot_production.py | lines=all | mode=full',
        'COVERAGE | file=shared_confirmation_production.py | lines=all | mode=full',
      ].join('\n')
    );
    verifiedBoard = appendBoardPost(
      verifiedBoard,
      'gate-full',
      3,
      'neckbeard-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=app.py | lines=700-1480 | mode=full',
      ].join('\n')
    );
    verifiedBoard = appendBoardPost(
      verifiedBoard,
      'gate-full',
      4,
      'hipster-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=App.jsx | lines=1-900 | mode=full',
      ].join('\n')
    );
    verifiedBoard = appendBoardPost(
      verifiedBoard,
      'gate-full',
      5,
      'userchamp-audit',
      'coordinator',
      [
        'NO_FINDINGS',
        'COVERAGE | file=App.jsx | lines=901-1800 | mode=full',
      ].join('\n')
    );

    const verifiedReport = aggregateCrewReport({
      boards: [verifiedBoard],
      cwd: tmpDir,
      excludePaths: ['grep-board.md'],
    });
    // 180,000 + 148,000 + 36,000 + 24,000 = 388,000 / 400,000 = 97% (>= 50%), 4/4 trust boundaries full-read
    assert.equal(verifiedReport.coverage.byteCoveragePct, 97);
    assert.equal(verifiedReport.coverage.trustBoundaryTotal, 4);
    assert.equal(verifiedReport.coverage.trustBoundaryRead, 4);
    assert.deepEqual(verifiedReport.coverage.unreadTrustBoundaryFiles, []);
    assert.equal(verifiedReport.coverage.isProvisional, false);
    assert.deepEqual(verifiedReport.coverage.provisionalReasons, []);
    assert.ok(!verifiedReport.overallPosture.includes('PROVISIONAL'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
