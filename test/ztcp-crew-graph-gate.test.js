'use strict';

/**
 * HARD RELEASE GATE: Zero-Token Control Plane (ZTCP) & `crew-graph` Usage Gate
 *
 * Ensures CrewFlashMob ALWAYS uses `.crew/graph.json` (`crew-graph`) ahead of
 * legacy fallbacks across every graph consumer, exercises all 6 default-on ZTCP
 * token-saving primitives end-to-end under hard <= 8192 B stdout caps, verifies
 * real `crew-graph` binary schema compatibility when installed, enforces zero
 * stdout token injection in out-of-band hooks, keeps Idea #7 (`autofix`) strictly
 * opt-in, and guards coordinator skill instructions against token-overhead drift.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { runCli } = require('../bin/crew-flashmob');
const { planFlashmob, parseBoard, appendBoardPost } = require('../lib/flashmob');
const {
  findCrewGraphBinary,
  runFlashmobGraphBuild,
  getGraphOwnershipStatus,
} = require('../lib/graph-owner');
const { checkSemanticOverlap } = require('../lib/semantic-overlap');
const { buildContextPack } = require('../lib/context-pack');
const { routeTaskTopology } = require('../lib/policy-router');
const { buildGraphIndex, buildAgentFeed } = require('../lib/board-feed');
const { loadStage0Graph, runStage0Index, planIncrementalPrReview } = require('../lib/funnel-audit');
const { loadGraphBlastIndex } = require('../lib/report-aggregate');
const { syncAllHarnesses } = require('../scripts/install-all');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_CLI_JSON_BYTES = 8192;

const HARDENED_GIT_FLAGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
];

function git(cwd, args) {
  return execFileSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'ZTCP Gate',
      GIT_AUTHOR_EMAIL: 'ztcp-gate@example.test',
      GIT_COMMITTER_NAME: 'ZTCP Gate',
      GIT_COMMITTER_EMAIL: 'ztcp-gate@example.test',
    },
  });
}

function writeFileRel(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function writePortableCrewGraph(root, { nodes, edges }) {
  writeFileRel(
    root,
    '.crew/graph.json',
    JSON.stringify(
      {
        schema: 'crew-graph.v2',
        version: '0.5.0',
        owner: 'crew-flashmob',
        builtAt: new Date().toISOString(),
        nodes,
        edges,
        stats: { nodes: nodes.length, edges: edges.length },
      },
      null,
      2
    )
  );
}

function writeConflictingRustyGraph(root, { nodes, links }) {
  writeFileRel(
    root,
    'rustygraphify-out/graph.json',
    JSON.stringify({ directed: true, nodes, links }, null, 2)
  );
}

function assertBoundedJsonOutput(res, label, maxBytes = MAX_CLI_JSON_BYTES) {
  assert.equal(res.ok, true, `${label} must succeed (stderr=${res.stderr || ''})`);
  const bytes = Buffer.byteLength(res.stdout || '', 'utf8');
  assert.ok(
    bytes > 0 && bytes <= maxBytes,
    `${label} stdout must be 1..${maxBytes} UTF-8 bytes to prevent context bloat, got ${bytes} B`
  );
  return JSON.parse(res.stdout);
}

test('ZTCP GATE 1: .crew/graph.json strictly takes precedence over rustygraphify-out/graph.json across ALL 6 graph consumers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-ztcp-gate1-'));
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };

  try {
    // Source files deliberately have NO static import between auth/token.js and workers/webhook.js
    // so only `.crew/graph.json` knows that edge, while `rustygraphify-out/graph.json` points elsewhere.
    writeFileRel(repo, 'src/auth/token.js', 'exports.verifyToken = function verifyToken(raw) { return Boolean(raw); };\n');
    writeFileRel(repo, 'src/workers/webhook.js', '// Dynamic dispatch edge represented ONLY in .crew/graph.json\nexports.dispatch = function dispatch(evt) { return evt; };\n');
    writeFileRel(repo, 'src/docs/readme-helper.js', 'exports.formatNote = function formatNote(s) { return String(s); };\n');
    writeFileRel(repo, 'test/auth-token.test.js', 'const assert = require("node:assert/strict");\nassert.ok(true);\n');

    writePortableCrewGraph(repo, {
      nodes: [
        { id: 'v2:src/auth/token.js', source_file: 'src/auth/token.js', community: 1 },
        { id: 'v2:src/workers/webhook.js', source_file: 'src/workers/webhook.js', community: 1 },
        { id: 'v2:src/docs/readme-helper.js', source_file: 'src/docs/readme-helper.js', community: 2 },
      ],
      edges: [
        { source: 'v2:src/workers/webhook.js', target: 'v2:src/auth/token.js', relation: 'calls' },
      ],
    });

    // Conflicting legacy rustygraphify graph pointing to a completely different file
    writeConflictingRustyGraph(repo, {
      nodes: [
        { id: 'src/auth/token.js', source_file: 'src/auth/token.js', community: 9 },
        { id: 'src/docs/readme-helper.js', source_file: 'src/docs/readme-helper.js', community: 9 },
      ],
      links: [
        { source: 'src/docs/readme-helper.js', target: 'src/auth/token.js', relation: 'imports' },
      ],
    });

    // 1. lib/semantic-overlap.js
    const overlap = checkSemanticOverlap(
      {
        name: 'gate1-overlap',
        members: [
          { handle: 'neckbeard', role: 'auth', writes: true, owns: ['src/auth/token.js'] },
          { handle: 'infrasmith', role: 'workers', writes: true, owns: ['src/workers/webhook.js'] },
        ],
      },
      { cwd: repo }
    );
    assert.equal(overlap.source, 'crew-graph', 'semantic-overlap must prefer .crew/graph.json over rustygraphify');
    assert.ok(overlap.warningCount >= 1, 'semantic-overlap must observe the .crew/graph.json cross-slice edge');
    assert.ok(
      overlap.warnings.some((w) => w.leftPath === 'src/workers/webhook.js' && w.rightPath === 'src/auth/token.js'),
      'semantic-overlap must report the exact .crew/graph.json edge (not stale rustygraphify)'
    );

    // 2. lib/context-pack.js + CLI `pack`
    const pack = buildContextPack({ cwd: repo, files: ['src/auth/token.js'] });
    assert.equal(pack.graphSource, 'crew-graph', 'context-pack must use .crew/graph.json');
    assert.equal(pack.graphPath, '.crew/graph.json');
    assert.ok(
      pack.rdeps.includes('src/workers/webhook.js'),
      `context-pack must resolve 1-hop rdep from .crew/graph.json, got ${JSON.stringify(pack.rdeps)}`
    );
    assert.equal(
      pack.rdeps.includes('src/docs/readme-helper.js'),
      false,
      'context-pack must NOT mix stale rustygraphify edges when .crew/graph.json exists'
    );
    const packCli = assertBoundedJsonOutput(
      runCli(['pack', '--cwd', repo, '--files', 'src/auth/token.js', '--json'], { cwd: repo, env }),
      'crew-flashmob pack --json'
    );
    assert.equal(packCli.graphSource, 'crew-graph');

    // 3. lib/policy-router.js + CLI `route`
    const route = routeTaskTopology({
      cwd: repo,
      taskType: 'feature',
      files: ['src/auth/token.js'],
      model: 'claude-sonnet-4-6',
      env,
    });
    assert.equal(route.metrics.graphSource, 'crew-graph', 'policy-router must prefer .crew/graph.json');
    assert.ok(route.metrics.maxFanIn >= 1, 'policy-router must read fan-in from .crew/graph.json');
    const routeCli = assertBoundedJsonOutput(
      runCli(['route', '--cwd', repo, '--task-type', 'feature', '--files', 'src/auth/token.js', '--json'], { cwd: repo, env }),
      'crew-flashmob route --json'
    );
    assert.equal(routeCli.metrics.graphSource, 'crew-graph');

    // 4. lib/board-feed.js
    const feedGraph = buildGraphIndex({ cwd: repo });
    assert.equal(feedGraph.source, 'crew-graph', 'board-feed must prefer .crew/graph.json');
    assert.ok(
      feedGraph.neighborsByFile.get('src/auth/token.js')?.has('src/workers/webhook.js'),
      'board-feed must index 1-hop neighbor from .crew/graph.json'
    );

    // 5. lib/funnel-audit.js Stage 0 graph loader
    const stage0Graph = loadStage0Graph(repo);
    assert.equal(stage0Graph.source, 'crew-graph', 'funnel Stage 0 must prefer .crew/graph.json');

    // 6. lib/report-aggregate.js blast index loader
    const blastIndex = loadGraphBlastIndex({ cwd: repo });
    assert.equal(blastIndex.source, 'crew-graph', 'report-aggregate blast index must prefer .crew/graph.json');
    assert.ok(blastIndex.nodeCount >= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZTCP GATE 2: real crew-graph binary build produces .crew/graph.json consumed end-to-end by all ZTCP tools', (t) => {
  const bin = findCrewGraphBinary(process.env, { allowLegacy: false });
  if (!bin.found) {
    t.skip('crew-graph binary not installed on PATH in this CI environment');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-ztcp-gate2-real-'));
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };

  try {
    writeFileRel(repo, 'src/auth/jwt.js', 'exports.verifyJwt = function verifyJwt(tok) { return tok && tok.length > 8; };\n');
    writeFileRel(repo, 'src/billing/checkout.js', 'const { verifyJwt } = require("../auth/jwt");\nexports.checkout = function checkout(tok) { return verifyJwt(tok); };\n');
    writeFileRel(repo, 'src/ui/banner.js', 'exports.renderBanner = function renderBanner() { return "ok"; };\n');

    const buildRes = runFlashmobGraphBuild({ cwd: repo, env, version: '0.8.3' });
    assert.equal(buildRes.ok, true, `real crew-graph build failed: ${buildRes.error || ''}`);
    assert.equal(buildRes.owner, 'crew-flashmob');
    assert.equal(buildRes.graphPath, '.crew/graph.json');
    assert.ok(fs.existsSync(path.join(repo, '.crew', 'graph.json')), '.crew/graph.json must exist after build');
    assert.ok(buildRes.nodeCount >= 3, `expected >= 3 nodes, got ${buildRes.nodeCount}`);
    assert.ok(buildRes.edgeCount >= 1, `expected >= 1 edge, got ${buildRes.edgeCount}`);

    // Verify graph status CLI stays <= 8 KiB and reports crew-graph ownership
    const status = getGraphOwnershipStatus({ cwd: repo, env });
    assert.equal(status.ownedByFlashmob, true);
    assert.equal(status.repoGraph.present, true);
    assert.equal(status.repoGraph.source, 'crew-graph');

    const statusCli = assertBoundedJsonOutput(
      runCli(['graph', 'status', '--cwd', repo, '--json'], { cwd: repo, env }),
      'crew-flashmob graph status --json'
    );
    assert.equal(statusCli.repoGraph.source, 'crew-graph');

    // Feed the REAL crew-graph binary output directly into pack, route, board-feed, semantic-overlap, and report blast
    const pack = buildContextPack({ cwd: repo, files: ['src/auth/jwt.js'] });
    assert.equal(pack.graphSource, 'crew-graph');
    assert.ok(pack.rdeps.includes('src/billing/checkout.js'), 'real crew-graph rdep must resolve in context-pack');

    const route = routeTaskTopology({
      cwd: repo,
      taskType: 'bugfix',
      files: ['src/auth/jwt.js'],
      model: 'claude-sonnet-4-6',
      env,
    });
    assert.equal(route.metrics.graphSource, 'crew-graph');

    const feedGraph = buildGraphIndex({ cwd: repo });
    assert.equal(feedGraph.source, 'crew-graph');
    assert.ok(feedGraph.neighborsByFile.get('src/auth/jwt.js')?.has('src/billing/checkout.js'));

    const overlap = checkSemanticOverlap(
      {
        name: 'real-cg-overlap',
        members: [
          { handle: 'neckbeard', role: 'auth', writes: true, owns: ['src/auth/jwt.js'] },
          { handle: 'propellerhead', role: 'billing', writes: true, owns: ['src/billing/checkout.js'] },
        ],
      },
      { cwd: repo }
    );
    assert.equal(overlap.source, 'crew-graph');
    assert.ok(overlap.warningCount >= 1);

    const blast = loadGraphBlastIndex({ cwd: repo });
    assert.equal(blast.source, 'crew-graph');
    assert.ok(blast.nodeCount >= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZTCP GATE 3: all 6 default-on Zero-Token Control Plane primitives work together under <= 8 KiB budgets', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-ztcp-gate3-e2e-'));
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };

  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);

    // Multi-subsystem repo (4 subsystems: auth, billing, catalog, notifications)
    writeFileRel(repo, 'src/auth/session.js', 'exports.checkSession = function checkSession(s) { return Boolean(s && s.id); };\n');
    writeFileRel(repo, 'src/billing/invoice.js', 'const { checkSession } = require("../auth/session");\nexports.bill = function bill(s, amt) { return checkSession(s) ? amt : 0; };\n');
    writeFileRel(repo, 'src/catalog/items.js', 'exports.listItems = function listItems() { return ["a", "b"]; };\n');
    writeFileRel(repo, 'src/notifications/email.js', 'exports.sendMail = function sendMail(to) { return Boolean(to); };\n');
    writeFileRel(repo, 'test/billing.test.js', 'const assert = require("node:assert/strict");\nassert.ok(true);\n');

    writePortableCrewGraph(repo, {
      nodes: [
        { id: 'v2:src/auth/session.js', source_file: 'src/auth/session.js', community: 1 },
        { id: 'v2:src/billing/invoice.js', source_file: 'src/billing/invoice.js', community: 2 },
        { id: 'v2:src/catalog/items.js', source_file: 'src/catalog/items.js', community: 3 },
        { id: 'v2:src/notifications/email.js', source_file: 'src/notifications/email.js', community: 4 },
      ],
      edges: [
        { source: 'v2:src/billing/invoice.js', target: 'v2:src/auth/session.js', relation: 'imports' },
      ],
    });

    git(repo, ['add', 'src', 'test']);
    git(repo, ['commit', '-m', 'base commit']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']).trim();

    // --- Idea #6: policy-router ---
    // (a) Small isolated non-boundary bugfix -> single-freehand (saves multi-agent ceremony tokens)
    const smallRoute = assertBoundedJsonOutput(
      runCli(['route', '--cwd', repo, '--task-type', 'bugfix', '--files', 'src/catalog/items.js', '--model', 'claude-sonnet-4-6', '--json'], { cwd: repo, env }),
      'ZTCP #6 route (isolated bugfix)'
    );
    assert.equal(smallRoute.recommendedTopology, 'single-freehand');
    assert.equal(smallRoute.maxSlices, 1);
    assert.equal(smallRoute.metrics.graphSource, 'crew-graph');

    // (b) Cross-subsystem auth+billing feature -> escalates out of single-freehand
    const multiRoute = assertBoundedJsonOutput(
      runCli(['route', '--cwd', repo, '--task-type', 'feature', '--files', 'src/auth/session.js,src/billing/invoice.js', '--model', 'claude-sonnet-4-6', '--json'], { cwd: repo, env }),
      'ZTCP #6 route (multi-subsystem)'
    );
    assert.notEqual(multiRoute.recommendedTopology, 'single-freehand');
    assert.equal(multiRoute.verificationRequired, true);

    // --- Idea #3: context-pack ---
    const pack = assertBoundedJsonOutput(
      runCli(['pack', '--cwd', repo, '--files', 'src/auth/session.js', '--json'], { cwd: repo, env }),
      'ZTCP #3 pack'
    );
    assert.equal(pack.graphSource, 'crew-graph');
    assert.ok(pack.rdeps.includes('src/billing/invoice.js'), 'pack must include 1-hop rdep from .crew/graph.json');

    // --- Idea #4: pre-review-gate ---
    const slug = 'ztcp-e2e';
    const planPath = path.join(repo, '.crew', 'flashmob', slug, 'plan.json');
    const boardPath = path.join(repo, '.crew', 'flashmob', slug, 'board.md');
    const plan = planFlashmob({
      name: slug,
      host: 'claude',
      slices: [
        {
          id: 'billing-fix',
          lane: 'implement',
          summary: 'Fix billing invoice check',
          owns: ['src/billing/invoice.js'],
          writes: true,
          doneWhen: 'billing invoice check passes',
        },
      ],
    });
    const workerHandle = plan.members.find((m) => m.writes).handle;
    const verifierHandle = plan.members.find((m) => !m.writes).handle;
    writeFileRel(repo, `.crew/flashmob/${slug}/plan.json`, JSON.stringify(plan, null, 2));
    writeFileRel(repo, `.crew/flashmob/${slug}/board.md`, plan.board);

    // Introduce out-of-scope edit + static eval() sink -> gate MUST fail at $0 before reviewer turn
    writeFileRel(repo, 'src/billing/invoice.js', 'const { checkSession } = require("../auth/session");\nexports.bill = function bill(s, amt) { return checkSession(s) ? eval(String(amt)) : 0; };\n');
    writeFileRel(repo, 'src/catalog/items.js', 'exports.listItems = function listItems() { return ["out-of-scope"]; };\n');

    const badGate = runCli(
      ['gate', '--cwd', repo, '--plan', planPath, '--handle', workerHandle, '--json'],
      { cwd: repo, env }
    );
    const badGateJson = JSON.parse(badGate.stdout);
    assert.equal(badGateJson.passed, false, 'gate must block out-of-scope + eval() sink before spending reviewer tokens');
    assert.ok(Buffer.byteLength(badGate.stdout, 'utf8') <= MAX_CLI_JSON_BYTES);

    // Fix out-of-scope edit & remove eval() -> gate passes cleanly
    git(repo, ['checkout', '--', 'src/catalog/items.js']);
    writeFileRel(repo, 'src/billing/invoice.js', 'const { checkSession } = require("../auth/session");\nexports.bill = function bill(s, amt) { return checkSession(s) ? Number(amt) : 0; };\n');

    const goodGate = assertBoundedJsonOutput(
      runCli(['gate', '--cwd', repo, '--plan', planPath, '--handle', workerHandle, '--json'], { cwd: repo, env }),
      'ZTCP #4 gate (clean)'
    );
    assert.equal(goodGate.passed, true);

    // --- Idea #1: wave-driver (`wave next` + `wave ingest-output`) ---
    const w0 = assertBoundedJsonOutput(
      runCli(['wave', 'next', '--cwd', repo, '--plan', planPath, '--file', boardPath, '--json'], { cwd: repo, env }),
      'ZTCP #1 wave next (initial)'
    );
    assert.equal(w0.state, 'dispatch_workers');

    assertBoundedJsonOutput(
      runCli(
        ['wave', 'ingest-output', '--cwd', repo, '--plan', planPath, '--file', boardPath, '--from', workerHandle, '--to', 'all', '--body', 'Completed billing rounding fix in src/billing/invoice.js. Ready for verification.', '--json'],
        { cwd: repo, env }
      ),
      'ZTCP #1 wave ingest worker'
    );

    const w1 = assertBoundedJsonOutput(
      runCli(['wave', 'next', '--cwd', repo, '--plan', planPath, '--file', boardPath, '--json'], { cwd: repo, env }),
      'ZTCP #1 wave next (after worker)'
    );
    assert.equal(w1.state, 'dispatch_verifiers');

    assertBoundedJsonOutput(
      runCli(
        ['wave', 'ingest-output', '--cwd', repo, '--plan', planPath, '--file', boardPath, '--from', verifierHandle, '--to', workerHandle, '--body', 'APPROVED: Verified src/billing/invoice.js cleanly.', '--json'],
        { cwd: repo, env }
      ),
      'ZTCP #1 wave ingest verifier'
    );

    const w2 = assertBoundedJsonOutput(
      runCli(['wave', 'next', '--cwd', repo, '--plan', planPath, '--file', boardPath, '--json'], { cwd: repo, env }),
      'ZTCP #1 wave next (ready_to_land)'
    );
    assert.equal(w2.state, 'ready_to_land');
    assert.equal(w2.readyToLand, true);

    // --- Idea #2: board-feed (personalized digest < full board size) ---
    let noisyBoard = fs.readFileSync(boardPath, 'utf8');
    const existingPosts = parseBoard(noisyBoard).posts;
    let seq = (existingPosts.length > 0 ? Math.max(...existingPosts.map((p) => p.number)) : 0) + 1;
    for (let i = 0; i < 16; i += 1) {
      noisyBoard = appendBoardPost(
        noisyBoard,
        slug,
        seq++,
        'storyteller',
        'all',
        `Unrelated catalog/docs update #${i} touching src/catalog/items.js and src/notifications/email.js. ${'context '.repeat(45)}`
      );
    }
    noisyBoard = appendBoardPost(
      noisyBoard,
      slug,
      seq++,
      'tinfoil',
      'all',
      'Direct 1-hop auth contract update in src/auth/session.js affecting checkSession signature.'
    );
    fs.writeFileSync(boardPath, noisyBoard, 'utf8');
    const fullBoardBytes = Buffer.byteLength(noisyBoard, 'utf8');

    const feedRes = assertBoundedJsonOutput(
      runCli(
        ['board', 'feed', '--cwd', repo, '--file', boardPath, '--plan', planPath, '--for', workerHandle, '--max-bytes', '2048', '--json'],
        { cwd: repo, env }
      ),
      'ZTCP #2 board feed',
      2048
    );
    assert.ok(feedRes.droppedCount > 0, 'board feed must drop unrelated noise posts to save context tokens');
    assert.ok(feedRes.bytes < fullBoardBytes, 'feed must be smaller than full board.md');
    const keptFeedItems = [...(feedRes.urgent || []), ...(feedRes.digest || [])];
    assert.ok(
      keptFeedItems.some(
        (p) =>
          String(p.summary || '').includes('src/auth/session.js') ||
          (Array.isArray(p.citedPaths) && p.citedPaths.includes('src/auth/session.js'))
      ),
      'board feed must retain 1-hop .crew/graph.json neighbor post'
    );

    // --- Idea #5: funnel pr-plan (`treeHash` warm cache skips unchanged subsystems) ---
    // Commit billing change so git diff touches ONLY src/billing/invoice.js
    git(repo, ['add', 'src/billing/invoice.js']);
    git(repo, ['commit', '-m', 'update billing invoice']);

    // Build initial stage0 index (verify bounded CLI JSON) and seed warm dossier cache with full treeHashes
    const warmFunnelCli = assertBoundedJsonOutput(
      runCli(['funnel', 'index', '--cwd', repo, '--name', 'pr-gate', '--json'], { cwd: repo, env }),
      'ZTCP #5 funnel index'
    );
    assert.equal(warmFunnelCli.graphSource, 'crew-graph');
    assert.ok(Array.isArray(warmFunnelCli.subsystems) && warmFunnelCli.subsystems.length >= 2);

    const fullStage0 = runStage0Index(repo);
    assert.equal(fullStage0.graphSource, 'crew-graph');
    const dossierDir = path.join(repo, '.crew', 'audit', 'pr-gate', 'dossiers');
    fs.mkdirSync(dossierDir, { recursive: true });
    const dossiers = {};
    for (const sub of fullStage0.subsystems) {
      dossiers[sub.id] = {
        subsystem: sub.id,
        treeHash: sub.treeHash,
        fileCount: sub.fileCount,
        totalBytes: sub.totalBytes,
        summary: `Cached dossier for ${sub.id}`,
        findings: [],
      };
    }
    fs.writeFileSync(
      path.join(dossierDir, 'index.json'),
      JSON.stringify(
        {
          schema: 'crew.funnel-dossier-cache.v1',
          auditName: 'pr-gate',
          updatedAt: new Date().toISOString(),
          dossiers,
          coverageEntries: [],
          sourceBoards: [],
        },
        null,
        2
      ),
      'utf8'
    );

    // Now make a second PR commit touching ONLY src/billing/invoice.js so catalog & notifications stay treeHash-cached
    const prBase = git(repo, ['rev-parse', 'HEAD']).trim();
    writeFileRel(repo, 'src/billing/invoice.js', 'const { checkSession } = require("../auth/session");\nexports.bill = function bill(s, amt) { return checkSession(s) ? Math.max(0, Number(amt)) : 0; };\n');
    git(repo, ['add', 'src/billing/invoice.js']);
    git(repo, ['commit', '-m', 'clamp billing amount']);

    const prPlan = planIncrementalPrReview(repo, {
      baseRef: prBase,
      name: 'pr-gate',
      env,
    });
    assert.equal(prPlan.stage, 'pr-plan');
    assert.equal(prPlan.cacheSummary.warmCachePresent, true);
    assert.ok(
      prPlan.cacheSummary.unchangedCacheHitCount >= 1,
      `funnel pr-plan must reuse unchanged treeHash-cached subsystems (got unchangedCacheHitCount=${prPlan.cacheSummary.unchangedCacheHitCount})`
    );
    assert.ok(
      prPlan.cacheSummary.skippedSubsystemCount >= 1,
      `funnel pr-plan must skip unchanged subsystems (got skippedSubsystemCount=${prPlan.cacheSummary.skippedSubsystemCount})`
    );
    const prCli = assertBoundedJsonOutput(
      runCli(['funnel', 'pr-plan', '--cwd', repo, '--base', prBase, '--name', 'pr-gate', '--json'], { cwd: repo, env }),
      'ZTCP #5 funnel pr-plan'
    );
    assert.ok(prCli.cacheSummary.unchangedCacheHitCount >= 1);
    assert.ok(prCli.cacheSummary.skippedSubsystemCount >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZTCP GATE 4: out-of-band telemetry hook emits 0 stdout bytes and Idea #7 autofix stays strictly opt-in', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-ztcp-gate4-'));
  const cfgDir = path.join(tmp, 'crew-cfg');

  try {
    // 1. Out-of-band telemetry hook MUST emit exactly 0 stdout bytes (never injects prompt/context tokens)
    const hookPath = path.join(REPO_ROOT, 'hooks', 'crew-telemetry-hook.js');
    const hookRes = spawnSync(process.execPath, [hookPath, '--event', 'Stop'], {
      input: JSON.stringify({ session_id: 'ztcp-zero-stdout-check', cwd: tmp }),
      encoding: 'utf8',
      env: { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir },
      timeout: 15000,
    });
    assert.equal(hookRes.status, 0, `telemetry hook exited ${hookRes.status}: ${hookRes.stderr}`);
    assert.equal(hookRes.stdout, '', 'out-of-band telemetry hook MUST emit 0 bytes to stdout (0 LLM token overhead)');

    // 2. Idea #7 (autofix) MUST remain opt-in only (zero default autofix hooks in claude-band.json or install-all)
    const claudeBand = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'claude-band.json'), 'utf8'));
    assert.deepEqual(claudeBand.hooks, {}, 'hooks/claude-band.json must keep hooks empty (no default autofix hook)');

    const fakeHome = path.join(tmp, 'fake-home');
    fs.mkdirSync(path.join(fakeHome, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), '{}\n', 'utf8');
    syncAllHarnesses({
      env: { HOME: fakeHome, CREW_CONFIG_DIR: cfgDir, PATH: '' },
      autoPull: false,
      linkBin: false,
      skipDashboard: true,
      harnesses: ['claude'],
    });
    const settingsRaw = fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8');
    assert.equal(settingsRaw.includes('autofix'), false, 'install-all must NOT wire opt-in autofix hooks by default');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZTCP GATE 5: coordinator SKILL.md files enforce crew-graph + all 6 ZTCP primitives and stay within standby token budgets', () => {
  const crewSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'crew', 'SKILL.md'), 'utf8');
  const mobSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'crew-flashmob', 'SKILL.md'), 'utf8');

  // Coordinator skills MUST instruct agents to use crew-graph / .crew/graph.json + all 6 ZTCP primitives
  assert.match(crewSkill, /crew-graph/, 'skills/crew/SKILL.md must reference crew-graph');
  assert.match(mobSkill, /\.crew\/graph\.json/, 'skills/crew-flashmob/SKILL.md must reference .crew/graph.json');
  assert.match(mobSkill, /crew-flashmob route\b/, 'skills/crew-flashmob/SKILL.md must document #6 policy-router');
  assert.match(mobSkill, /crew-flashmob pack\b/, 'skills/crew-flashmob/SKILL.md must document #3 context-pack');
  assert.match(mobSkill, /crew-flashmob gate\b/, 'skills/crew-flashmob/SKILL.md must document #4 pre-review-gate');
  assert.match(mobSkill, /wave (?:next|ingest-output)/, 'skills/crew-flashmob/SKILL.md must document #1 wave-driver');
  assert.match(mobSkill, /board feed\b/, 'skills/crew-flashmob/SKILL.md must document #2 board-feed');
  assert.match(mobSkill, /funnel pr-plan\b/, 'skills/crew-flashmob/SKILL.md must document #5 funnel pr-plan');
  assert.match(mobSkill, /autofix.*opt-in|\(opt-in\).*autofix/is, 'skills/crew-flashmob/SKILL.md must mark #7 autofix opt-in');

  // Guard total skill bytes so standby / JIT skill reads cannot silently bloat context
  const skillDirs = ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob', 'crew-brainstorm', 'crew-teams'];
  for (const slug of skillDirs) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, 'skills', slug, 'SKILL.md'), 'utf8');
    assert.match(raw, /^---\r?\n[\s\S]*?disable-model-invocation:\s*true/m, `${slug}/SKILL.md must stay in standby`);
    const bytes = Buffer.byteLength(raw, 'utf8');
    assert.ok(bytes <= 20480, `${slug}/SKILL.md exceeded 20 KiB JIT context budget (${bytes} B)`);
  }
});

test('ZTCP GATE 6: crew-graph v0.3.0 powers pack (--pattern/--include-sinks), gate (--graph-pattern/--graph-sinks), and slice-fenced autofix (--in-blast-radius) under <= 8 KiB', (t) => {
  const bin = findCrewGraphBinary(process.env, { allowLegacy: false });
  if (!bin.found) {
    t.skip('crew-graph binary not installed on PATH in this CI environment');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-ztcp-gate6-v03-'));
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };

  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);

    writeFileRel(
      repo,
      'src/auth/token.js',
      'const fs = require("fs");\nexports.verifyTok = function verifyTok(t) { fs.writeFileSync("/tmp/audit.log", String(t)); return Boolean(t); };\n'
    );
    writeFileRel(
      repo,
      'src/billing/charge.js',
      'const { verifyTok } = require("../auth/token");\nexports.charge = function charge(tok) { return verifyTok(tok); };\n'
    );
    writeFileRel(
      repo,
      'src/other/notes.js',
      'exports.note = function note() { return "verifyTok(ignored-in-string)"; };\n'
    );

    git(repo, ['add', 'src']);
    git(repo, ['commit', '-m', 'base commit']);

    const buildRes = runFlashmobGraphBuild({ cwd: repo, jobs: 2, env });
    assert.equal(buildRes.ok, true, buildRes.error);
    assert.equal(buildRes.jobs, 2);

    // 1. pack --pattern + --include-sinks enriches context pack via single batch call (<= 8 KiB)
    const packCli = assertBoundedJsonOutput(
      runCli(
        ['pack', '--cwd', repo, '--files', 'src/auth/token.js', '--pattern', 'verifyTok($A)', '--include-sinks', '--jobs', '2', '--json'],
        { cwd: repo, env }
      ),
      'ZTCP v0.3 pack (--pattern + --include-sinks)'
    );
    assert.ok(packCli.structuralMatches, 'pack must attach structuralMatches when --pattern is passed');
    assert.ok(
      packCli.structuralMatches.matches.some((m) => m.file === 'src/billing/charge.js' && m.fn === 'charge'),
      'pack structuralMatches must include blast-radius caller match with enclosing fn'
    );
    assert.ok(packCli.graphSinks && packCli.graphSinks.totalSinks >= 1, 'pack must attach graphSinks when --include-sinks is passed');

    // 2. gate --graph-pattern + --graph-sinks catches structural match in blast radius at $0 (<= 8 KiB)
    writeFileRel(
      repo,
      'src/auth/token.js',
      'const fs = require("fs");\nexports.verifyTok = function verifyTok(t) { fs.writeFileSync("/tmp/audit.log", String(t)); return Boolean(t && t.length > 0); };\n'
    );
    const gateRes = runCli(
      ['gate', '--cwd', repo, '--graph-pattern', 'verifyTok($A)', '--graph-sinks', '--jobs', '2', '--json'],
      { cwd: repo, env }
    );
    assert.ok(Buffer.byteLength(gateRes.stdout, 'utf8') <= MAX_CLI_JSON_BYTES);
    const gateData = JSON.parse(gateRes.stdout);
    assert.equal(gateData.passed, false, 'gate --graph-pattern must fail when blast-radius structural pattern matches');
    assert.equal(gateData.checks.graphMatch, 'failed');
    assert.ok(gateData.blockingIssues.some((i) => i.check === 'graph-match' && i.path === 'src/billing/charge.js'));
    assert.ok(gateData.graphSinks && gateData.graphSinks.totalSinks >= 1);

    // 3. autofix --in-blast-radius intersects crew-graph -0 blast radius with member.owns slice fence
    const slug = 'ztcp-v03-autofix';
    const planPath = path.join(repo, '.crew', 'flashmob', slug, 'plan.json');
    const plan = planFlashmob({
      name: slug,
      host: 'claude',
      slices: [
        {
          id: 'auth-only',
          lane: 'implement',
          summary: 'Own only src/auth/token.js',
          owns: ['src/auth/token.js'],
          writes: true,
          doneWhen: 'auth formatted',
        },
      ],
    });
    const workerHandle = plan.members.find((m) => m.writes).handle;
    writeFileRel(repo, `.crew/flashmob/${slug}/plan.json`, JSON.stringify(plan, null, 2));

    const autofixCli = assertBoundedJsonOutput(
      runCli(
        ['autofix', '--cwd', repo, '--in-blast-radius', 'src/auth/token.js', '--plan', planPath, '--handle', workerHandle, '--dry-run', '--jobs', '2', '--json'],
        { cwd: repo, env }
      ),
      'ZTCP v0.3 autofix (--in-blast-radius slice-fenced)'
    );
    assert.equal(autofixCli.filesChecked, 1, 'autofix --in-blast-radius must intersect graph blast radius with member.owns (exclude src/billing/charge.js)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
