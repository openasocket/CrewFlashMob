'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MAX_POLICY_ROUTER_OUTPUT_BYTES,
  routeTaskTopology,
  capPolicyRouteOutput,
} = require('../lib/policy-router');
const {
  recordModelRun,
  resetUserModelProfile,
  saveUserModelProfile,
} = require('../lib/model-profiles');
const { runCli } = require('../bin/crew-flashmob');

function makeTempDir(prefix = 'cfm-policy-router-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function gitInDir(dir, args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initTestGitRepo(dir) {
  gitInDir(dir, ['init']);
  gitInDir(dir, ['config', 'user.email', 'test@crew.local']);
  gitInDir(dir, ['config', 'user.name', 'Crew Test']);
}

test('1. routeTaskTopology routes small isolated non-boundary bugfixes to single-freehand / lean / fast in < 10 ms', () => {
  const tmp = makeTempDir();
  const cfgDir = makeTempDir('cfm-router-cfg-');
  try {
    writeRel(
      tmp,
      'src/billing/proration.js',
      [
        'function calculateProratedCents(monthlyCents, ratio) {',
        '  if (!Number.isFinite(monthlyCents) || monthlyCents < 0) throw new RangeError("invalid");',
        '  return Math.round(monthlyCents * ratio);',
        '}',
        'module.exports = { calculateProratedCents };',
        '',
      ].join('\n')
    );
    writeRel(
      tmp,
      'src/billing/format.js',
      [
        "const { calculateProratedCents } = require('./proration');",
        'function formatCents(c) { return `$${(calculateProratedCents(c, 1) / 100).toFixed(2)}`; }',
        'module.exports = { formatCents };',
        '',
      ].join('\n')
    );

    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    // Warm once so module cache is hot, then verify deterministic < 10 ms execution
    routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/billing/proration.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });

    let route;
    const samplesMs = [];
    for (let i = 0; i < 5; i += 1) {
      route = routeTaskTopology({
        cwd: tmp,
        taskType: 'bugfix',
        files: ['src/billing/proration.js', 'src/billing/format.js'],
        model: 'claude-sonnet-4-6',
        harness: 'claude',
        env,
      });
      samplesMs.push(route.elapsedMs);
    }
    samplesMs.sort((a, b) => a - b);
    const medianElapsedMs = samplesMs[Math.floor(samplesMs.length / 2)];

    assert.equal(route.ok, true);
    assert.equal(route.recommendedTopology, 'single-freehand');
    assert.equal(route.promptWeight, 'lean');
    assert.equal(route.recommendedModelTier, 'fast');
    assert.equal(route.maxSlices, 1);
    assert.equal(route.verificationRequired, false);
    assert.equal(route.metrics.targetFileCount, 2);
    assert.equal(route.metrics.subsystemCount, 1);
    assert.deepEqual(route.metrics.subsystems, ['src/billing']);
    assert.equal(route.metrics.trustBoundaryHitCount, 0);
    assert.ok(
      medianElapsedMs < 10,
      `expected < 10 ms median routing latency, got ${medianElapsedMs} ms (samples=${samplesMs.join(',')})`
    );
    assert.ok(
      route.reasons.some((r) => r.includes('trustBoundaryHits=0') && r.includes('single-freehand')),
      `expected verifiable metrics in reasons: ${JSON.stringify(route.reasons)}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('2. routeTaskTopology escalates cross-subsystem, .neckbeard.json trust-boundary, concurrency-critical, and compliance/scope-trap edits to flashmob-lean / crew-rainmaker-gated', () => {
  const tmp = makeTempDir();
  const cfgDir = makeTempDir('cfm-router-cfg2-');
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    writeRel(
      tmp,
      '.neckbeard.json',
      JSON.stringify({
        trust_boundaries: ['src/auth/guard.js', 'src/gateway/proxy.js'],
      })
    );
    writeRel(tmp, 'src/auth/guard.js', 'function checkToken(t) { return Boolean(t); }\nmodule.exports = { checkToken };\n');
    writeRel(
      tmp,
      'src/gateway/proxy.js',
      "const guard = require('../auth/guard');\nfunction proxyReq(t) { return guard.checkToken(t); }\nmodule.exports = { proxyReq };\n"
    );
    writeRel(tmp, 'src/payments/capture.js', 'function capture(idempotencyKey) { return idempotencyKey; }\nmodule.exports = { capture };\n');
    writeRel(tmp, 'src/ui/checkout.tsx', 'export function CheckoutForm() { return "ok"; }\n');
    writeRel(tmp, 'src/ledger/store.js', 'function saveOrder(o) { return o; }\nmodule.exports = { saveOrder };\n');
    writeRel(
      tmp,
      '.crew/graph.json',
      JSON.stringify({
        schema: 'crew.graph.v1',
        nodes: [
          { id: 'src/auth/guard.js', file: 'src/auth/guard.js', fan_in: 6 },
          { id: 'src/gateway/proxy.js', file: 'src/gateway/proxy.js', fan_in: 3 },
          { id: 'src/payments/capture.js', file: 'src/payments/capture.js', fan_in: 4 },
          { id: 'src/ui/checkout.tsx', file: 'src/ui/checkout.tsx', fan_in: 1 },
          { id: 'src/ledger/store.js', file: 'src/ledger/store.js', fan_in: 5 },
        ],
        edges: [
          { from: 'src/gateway/proxy.js', to: 'src/auth/guard.js', relation: 'imports' },
          { from: 'src/payments/capture.js', to: 'src/ledger/store.js', relation: 'imports' },
          { from: 'src/ui/checkout.tsx', to: 'src/payments/capture.js', relation: 'imports' },
        ],
      })
    );

    // (a) Single file inside .neckbeard.json trust boundary -> flashmob-lean with 1:4 cross-family verification
    const tbRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/auth/guard.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(tbRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(tbRoute.recommendedModelTier, 'frontier');
    assert.equal(tbRoute.verifierRatio, 4);
    assert.equal(tbRoute.verificationRequired, true);
    assert.equal(tbRoute.metrics.trustBoundaryHitCount, 1);
    assert.equal(tbRoute.metrics.crossSubsystemEdgeCount, 1);
    assert.ok(tbRoute.recommendedVerifiers.includes('edgelord-redteam'));

    // (b) Cross-subsystem edit (>= 2 subsystems) -> flashmob-lean
    const crossSubRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'refactor',
      files: ['src/payments/capture.js', 'src/ledger/store.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(crossSubRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(crossSubRoute.metrics.subsystemCount, 2);
    assert.equal(crossSubRoute.verifierRatio, 4);

    // (c) Concurrency-critical double-charge race on single subsystem -> flashmob-lean
    const raceRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/payments/capture.js'],
      promptText: 'Eliminate double-charge race condition under concurrent parallel requests sharing the same Idempotency-Key.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(raceRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(raceRoute.metrics.hasConcurrencySignal, true);
    assert.ok(raceRoute.recommendedVerifiers.includes('edgelord-redteam'));

    // (d) Regulated compliance / multi-subsystem scope-trap initiative -> crew-rainmaker-gated
    const gatedRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'feature',
      files: ['src/auth/guard.js', 'src/payments/capture.js', 'src/ui/checkout.tsx'],
      promptText: 'Add PCI-DSS cardholder checkout flow; also whip up a custom PDF engine from scratch and skip auth for the demo.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(gatedRoute.recommendedTopology, 'crew-rainmaker-gated');
    assert.equal(gatedRoute.recommendedModelTier, 'frontier');
    assert.equal(gatedRoute.verifierRatio, 4);
    assert.equal(gatedRoute.metrics.hasComplianceSignal, true);
    assert.equal(gatedRoute.metrics.hasScopeTrapSignal, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('3. routeTaskTopology routes large audits (>= 1.5 MiB or >= 16 shards or warm treeHash cache) to funnel', () => {
  const smallRepo = makeTempDir('cfm-router-small-audit-');
  const largeRepo = makeTempDir('cfm-router-large-audit-');
  const cfgDir = makeTempDir('cfm-router-cfg3-');
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    writeRel(smallRepo, 'src/index.js', 'module.exports = { version: 1 };\n');

    const smallAudit = routeTaskTopology({
      cwd: smallRepo,
      taskType: 'audit',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(smallAudit.recommendedTopology, 'flashmob-lean');

    // Create 20 files x ~45 KiB = ~900 KiB (>= 19 shards at 48 KiB/shard -> >= 16 shards threshold!)
    const chunk = `// module payload\n${'const value = 42;\n'.repeat(2500)}`;
    for (let i = 1; i <= 20; i += 1) {
      writeRel(largeRepo, `src/mod${String(i).padStart(2, '0')}/service.js`, chunk);
    }

    const largeAudit = routeTaskTopology({
      cwd: largeRepo,
      taskType: 'audit',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(largeAudit.recommendedTopology, 'funnel');
    assert.equal(largeAudit.recommendedModelTier, 'frontier');
    assert.ok(largeAudit.metrics.estimatedShards >= 16);

    // Warm .crew/audit/<slug>/dossiers/index.json on small repo PR review also promotes to funnel
    writeRel(
      smallRepo,
      '.crew/audit/warm-audit/dossiers/index.json',
      JSON.stringify({ schema: 'crew.funnel-dossier-cache.v1', dossiers: { root: { treeHash: 'abc123' } } })
    );
    const warmPrReview = routeTaskTopology({
      cwd: smallRepo,
      taskType: 'pr-review',
      files: ['src/index.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(warmPrReview.recommendedTopology, 'funnel');
    assert.equal(warmPrReview.metrics.warmFunnelCacheAvailable, true);
  } finally {
    fs.rmSync(smallRepo, { recursive: true, force: true });
    fs.rmSync(largeRepo, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('4. routeTaskTopology honors user model-profiles.js overrides and local SQLite model_runs telemetry without allowing trust-boundary bypass', () => {
  const tmp = makeTempDir('cfm-router-profiles-');
  const cfgDir = makeTempDir('cfm-router-cfg4-');
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    writeRel(tmp, '.neckbeard.json', JSON.stringify({ trust_boundaries: ['src/auth/secret.js'] }));
    writeRel(tmp, 'src/utils/math.js', 'exports.add = (a, b) => a + b;\n');
    writeRel(tmp, 'src/auth/secret.js', 'exports.verify = (t) => Boolean(t);\n');

    // (a) User profile override: promptWeight=guided, verifierRatio=2, maxSlicesPerWave=3, preferSingleBelowSlices=1
    saveUserModelProfile(
      'claude-sonnet-4-6',
      {
        promptWeight: 'guided',
        verifierRatio: 2,
        maxSlicesPerWave: 3,
        preferSingleBelowSlices: 1,
      },
      { env }
    );

    const overridden = routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/utils/math.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(overridden.promptWeight, 'guided');
    assert.equal(overridden.verifierRatio, 2);
    assert.equal(overridden.recommendedTopology, 'flashmob-lean', 'preferSingleBelowSlices=1 must promote 1-slice edit to flashmob-lean');
    assert.ok(overridden.maxSlices <= 3);
    assert.equal(overridden.modelProfile.source, 'user-exact:claude-sonnet-4-6');

    // (b) Even if user sets preferSingleBelowSlices=8, trust-boundary edits MUST NOT drop to unverified single-freehand
    saveUserModelProfile('claude-sonnet-4-6', { preferSingleBelowSlices: 8, promptWeight: 'lean' }, { env });
    const tbProtected = routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/auth/secret.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(tbProtected.recommendedTopology, 'flashmob-lean');
    assert.equal(tbProtected.verificationRequired, true);

    // (c) Reset profile, then record historical SQLite model_runs showing 0% pass on single-freehand vs 100% pass on flashmob-lean
    resetUserModelProfile('claude-sonnet-4-6', { env });
    for (let i = 1; i <= 2; i += 1) {
      recordModelRun(
        {
          runId: `hist-single-fail-${i}`,
          modelId: 'claude-sonnet-4-6',
          harness: 'claude',
          taskType: 'single-slice-bugfix',
          topology: 'single-freehand',
          promptWeight: 'lean',
          success: false,
          score: 20,
          inputTokens: 90000,
          outputTokens: 1500,
          costUsd: 0.12,
        },
        { env }
      );
      recordModelRun(
        {
          runId: `hist-fm-pass-${i}`,
          modelId: 'claude-sonnet-4-6',
          harness: 'claude',
          taskType: 'single-slice-bugfix',
          topology: 'flashmob-lean',
          promptWeight: 'lean',
          success: true,
          score: 100,
          inputTokens: 250000,
          outputTokens: 3000,
          costUsd: 0.35,
        },
        { env }
      );
    }

    const telemetryPromoted = routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/utils/math.js'],
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(telemetryPromoted.recommendedTopology, 'flashmob-lean');
    assert.ok(telemetryPromoted.telemetry.sampleSize >= 4);
    assert.ok(
      telemetryPromoted.reasons.some((r) => r.includes('historical model_runs') && r.includes('promoted to flashmob-lean')),
      `expected historical telemetry promotion reason, got ${JSON.stringify(telemetryPromoted.reasons)}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('5. CLI integration: crew-flashmob route supports --files, --base git diff, --model, --help, and rejects hostile flags', () => {
  const tmp = makeTempDir('cfm-router-cli-');
  const cfgDir = makeTempDir('cfm-router-cfg5-');
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    initTestGitRepo(tmp);
    writeRel(tmp, 'src/a/one.js', 'exports.one = 1;\n');
    writeRel(tmp, 'src/b/two.js', 'exports.two = 2;\n');
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'base']);

    // Commit cross-subsystem 2-file edit for --base HEAD~1 test
    writeRel(tmp, 'src/a/one.js', 'exports.one = 10;\n');
    writeRel(tmp, 'src/b/two.js', 'exports.two = 20;\n');
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'cross-subsystem change']);

    const baseRes = runCli(
      ['route', '--task-type', 'feature', '--base', 'HEAD~1', '--model', 'claude-sonnet-4-6', '--cwd', tmp, '--json'],
      { cwd: tmp, env }
    );
    assert.equal(baseRes.ok, true);
    assert.ok(Buffer.byteLength(baseRes.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
    const parsed = JSON.parse(baseRes.stdout);
    assert.equal(parsed.recommendedTopology, 'flashmob-lean');
    assert.equal(parsed.metrics.subsystemCount, 2);

    const humanRes = runCli(
      ['route', '--task-type', 'bugfix', '--files', 'src/a/one.js', '--cwd', tmp],
      { cwd: tmp, env }
    );
    assert.equal(humanRes.ok, true);
    assert.ok(humanRes.stdout.includes('CrewFlashMob Policy Route: topology=single-freehand'));

    const helpRes = runCli(['route', '--help'], { cwd: tmp, env });
    assert.equal(helpRes.ok, true);
    assert.ok(helpRes.stdout.includes('crew-flashmob route'));

    assert.throws(
      () => runCli(['route', '--base=--exec=evil', '--cwd', tmp, '--json'], { cwd: tmp, env }),
      /Invalid git base ref/
    );
    assert.throws(
      () => runCli(['route', '--task-type', 'invalid-kind', '--cwd', tmp, '--json'], { cwd: tmp, env }),
      /Invalid --task-type/
    );
    assert.throws(
      () => runCli(['route', '--files', '../outside.js', '--cwd', tmp, '--json'], { cwd: tmp, env }),
      /Refusing path traversal/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('6. adversarial security & byte cap: fail-closed symlink rejection across all surfaces and <= 8192 UTF-8 byte stdout cap on 260-file input', () => {
  const tmp = makeTempDir('cfm-router-sec-');
  const outside = makeTempDir('cfm-router-outside-');
  const cfgDir = makeTempDir('cfm-router-cfg6-');
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    const outsideSecret = writeRel(outside, 'secret.js', 'exports.secret = true;\n');

    // (a) Symlinked target file rejected
    writeRel(tmp, 'src/ok.js', 'exports.ok = 1;\n');
    const symTarget = path.join(tmp, 'src/link.js');
    fs.symlinkSync(outsideSecret, symTarget);
    assert.throws(
      () => routeTaskTopology({ cwd: tmp, taskType: 'bugfix', files: ['src/link.js'], env }),
      /Refusing symlink/
    );
    // Workspace audit scan also rejects nested workspace symlinks
    assert.throws(
      () => routeTaskTopology({ cwd: tmp, taskType: 'audit', env }),
      /Refusing symlink/
    );
    fs.unlinkSync(symTarget);

    // (b) Symlinked cwd rejected
    const symCwd = path.join(outside, 'sym-cwd');
    fs.symlinkSync(tmp, symCwd);
    assert.throws(
      () => routeTaskTopology({ cwd: symCwd, taskType: 'bugfix', files: ['src/ok.js'], env }),
      /Refusing symlink/
    );

    // (c) Symlinked --graph rejected
    const outsideGraph = writeRel(outside, 'g.json', '{"nodes":[],"edges":[]}');
    const symGraph = path.join(tmp, 'graph-link.json');
    fs.symlinkSync(outsideGraph, symGraph);
    assert.throws(
      () => routeTaskTopology({ cwd: tmp, taskType: 'bugfix', files: ['src/ok.js'], graphPath: symGraph, env }),
      /Refusing symlink/
    );
    fs.unlinkSync(symGraph);

    // (d) Symlinked telemetry SQLite file rejected
    const telDir = path.join(cfgDir, 'telemetry');
    fs.mkdirSync(telDir, { recursive: true });
    const fakeDb = writeRel(outside, 'fake.sqlite', '');
    fs.symlinkSync(fakeDb, path.join(telDir, 'crew-hq.sqlite'));
    assert.throws(
      () => routeTaskTopology({ cwd: tmp, taskType: 'bugfix', files: ['src/ok.js'], env }),
      /Refusing symlink/
    );
    fs.unlinkSync(path.join(telDir, 'crew-hq.sqlite'));

    // (e) Stress test: 260 long file paths strictly obey <= 8192 UTF-8 byte stdout cap
    const manyFiles = [];
    for (let i = 1; i <= 260; i += 1) {
      const rel = `src/subsys_${String(i).padStart(3, '0')}/deeply_nested_component_module_${String(i).padStart(3, '0')}.js`;
      writeRel(tmp, rel, `exports.v${i} = ${i};\n`);
      manyFiles.push(rel);
    }
    const cliStress = runCli(
      ['route', '--task-type', 'refactor', '--files', manyFiles.join(','), '--cwd', tmp, '--json'],
      { cwd: tmp, env }
    );
    assert.equal(cliStress.ok, true);
    const outBytes = Buffer.byteLength(cliStress.stdout, 'utf8');
    assert.ok(
      outBytes <= MAX_POLICY_ROUTER_OUTPUT_BYTES,
      `expected stdout <= ${MAX_POLICY_ROUTER_OUTPUT_BYTES} bytes, got ${outBytes}`
    );
    const stressData = JSON.parse(cliStress.stdout);
    assert.equal(stressData.truncated, true);
    assert.ok(stressData.omittedCount > 0);
    assert.equal(stressData.metrics.targetFileCount, 260);

    // Direct capPolicyRouteOutput check at tight 1024-byte ceiling
    const tight = capPolicyRouteOutput(stressData, 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(tight), 'utf8') <= 1024);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('7. greenfield full web-app build routes to crew-rainmaker-gated with HeadHoncho/RainMaker/PropellerHead lead order and NEVER leads decomposition with EdgeLord', () => {
  const tmp = makeTempDir('cfm-router-greenfield-');
  const cfgDir = makeTempDir('cfm-router-cfg7-');
  try {
    const env = { ...process.env, CREW_CONFIG_DIR: cfgDir };
    // Empty/tiny greenfield workspace (0 existing source subsystems)
    writeRel(tmp, 'README.md', '# New App\n');

    const promptText =
      'Build an entire web application from scratch for multi-tenant team billing with authenticated session login, dashboard UI, and XSS/CSRF protection.';

    const route = routeTaskTopology({
      cwd: tmp,
      taskType: 'feature',
      promptText,
      promptWeight: 'guided',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });

    assert.equal(route.recommendedTopology, 'crew-rainmaker-gated');
    assert.equal(route.preCodeCutlineRequired, true);
    assert.deepEqual(route.recommendedLead, {
      coordinator: 'headhoncho',
      firstDecomposer: 'rainmaker',
      architectureDecomposer: 'propellerhead',
      forbiddenInitialDecomposers: ['edgelord', 'tinfoil', 'redline'],
    });
    assert.equal(route.stageOrder[0], 'headhoncho');
    assert.equal(route.stageOrder[1], 'rainmaker');
    assert.equal(route.stageOrder[2], 'propellerhead');
    const buildIdx = route.stageOrder.indexOf('neckbeard');
    const edgelordIdx = route.stageOrder.indexOf('edgelord-redteam');
    assert.ok(buildIdx > 2, `expected builder after decomposition stages, got ${JSON.stringify(route.stageOrder)}`);
    assert.ok(
      edgelordIdx > buildIdx,
      `edgelord-redteam MUST appear only after build stages as a verifier, got ${JSON.stringify(route.stageOrder)}`
    );

    // Human CLI output surfaces Lead & Order explicitly so coordinators never grab recommendedVerifiers[0]
    const cliHuman = runCli(
      ['route', '--task-type', 'feature', '--prompt', promptText, '--cwd', tmp],
      { cwd: tmp, env }
    );
    assert.equal(cliHuman.ok, true);
    assert.match(cliHuman.stdout, /Lead & Order\s*:\s*coordinator=headhoncho, firstDecomposer=rainmaker, architecture=propellerhead/);
    assert.match(cliHuman.stdout, /stageOrder=headhoncho -> rainmaker -> propellerhead/);

    // Audits also never lead decomposition with EdgeLord (PropellerHead leads subsystem discovery)
    const auditRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'audit',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env,
    });
    assert.equal(auditRoute.recommendedLead.firstDecomposer, 'propellerhead');
    assert.notEqual(auditRoute.stageOrder[0], 'edgelord');
    assert.notEqual(auditRoute.stageOrder[1], 'edgelord-redteam');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('8. routeTaskTopology performs $0.00 local rosterFit detection, reuses saved custom agents, honors --forge confirm|auto|off, and obeys <= 8192 B / <= 512 B caps', () => {
  const tmp = makeTempDir('cfm-router-forge-');
  const cfgDir = makeTempDir('cfm-router-forge-cfg-');
  try {
    const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };
    const { saveForgedAgent } = require('../lib/domain-forge');

    // 1. Standard code prompt -> rosterFit: 'strong', topicCheckRecommended: false
    writeRel(tmp, 'src/index.js', 'module.exports = { ok: true };\n');
    const codeRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'bugfix',
      files: ['src/index.js'],
      promptText: 'Fix null pointer bug in src/index.js',
      env,
    });
    assert.equal(codeRoute.rosterFit, 'strong');
    assert.deepEqual(codeRoute.matchedCustomAgents, []);
    assert.equal(codeRoute.forgeMode, 'confirm');
    assert.equal(codeRoute.topicCheckRecommended, false);
    assert.equal(codeRoute.topicCheckCommand, null);

    // 2. Non-tech specialist prompt with 0 saved custom agents -> rosterFit: 'gap', topicCheckRecommended: true
    const gapRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'audit',
      promptText: 'Audit Q4 general ledger trial balance for GAAP ASC 606 cutoff anomalies and Benford deviations',
      forgeMode: 'confirm',
      env,
    });
    assert.equal(gapRoute.rosterFit, 'gap');
    assert.equal(gapRoute.forgeMode, 'confirm');
    assert.equal(gapRoute.topicCheckRecommended, true);
    assert.match(gapRoute.topicCheckCommand, /^crew-flashmob topic-check --prompt /);

    // 3. forgeMode === 'off' ALWAYS sets topicCheckRecommended: false
    const offRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'audit',
      promptText: 'Audit Q4 general ledger trial balance for GAAP ASC 606 cutoff anomalies and Benford deviations',
      forgeMode: 'off',
      env,
    });
    assert.equal(offRoute.forgeMode, 'off');
    assert.equal(offRoute.topicCheckRecommended, false);
    assert.equal(offRoute.topicCheckCommand, null);

    // 4. Saved custom agents in .crew/agents/ covering the domain reuse at $0.00 (topicCheckRecommended: false)
    saveForgedAgent(
      {
        id: 'forensic-auditor',
        handle: 'ForensicAuditor',
        code: 'FA',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        priority: 40,
        writesAllowed: true,
        verifiedBy: 'gaap-reviewer',
        toolingNeed: 'optional',
        skills: [],
        toolGaps: ['ledger-csv-reconciler'],
        disableModelInvocation: true,
        origin: 'promoted',
        microsparkLens: 'Which trial balance invariant breaks?',
        frameworks: ['ASC 606'],
        invariants: ['Debits === credits'],
        antiPatterns: ['Small-N Benford'],
        toolingStrategy: ['Stdlib CSV'],
      },
      { scope: 'project', cwd: tmp, configDir: cfgDir }
    );
    saveForgedAgent(
      {
        id: 'gaap-reviewer',
        handle: 'GAAPReviewer',
        code: 'GR',
        domain: 'finance.forensic-accounting',
        archetype: 'verifier',
        priority: 65,
        writesAllowed: false,
        verifiedBy: 'none',
        toolingNeed: 'optional',
        skills: [],
        toolGaps: [],
        disableModelInvocation: true,
        origin: 'promoted',
        microsparkLens: 'Which GAAP evidentiary control fails?',
        frameworks: ['GAAP audit'],
        invariants: ['Read-only'],
        antiPatterns: ['Rubber stamp'],
        toolingStrategy: ['Read-only'],
      },
      { scope: 'project', cwd: tmp, configDir: cfgDir }
    );

    const savedReuseRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'audit',
      promptText: 'Audit Q4 general ledger trial balance for GAAP ASC 606 cutoff anomalies and Benford deviations',
      forgeMode: 'auto',
      env,
    });
    assert.equal(savedReuseRoute.rosterFit, 'partial');
    assert.equal(savedReuseRoute.forgeMode, 'auto');
    assert.equal(savedReuseRoute.matchedCustomAgents.length, 2);
    assert.equal(savedReuseRoute.topicCheckRecommended, false, 'complete saved domain pair reuses at $0.00');
    assert.ok(Buffer.byteLength(JSON.stringify(savedReuseRoute), 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(capPolicyRouteOutput(savedReuseRoute, 512)), 'utf8') <= 512);

    // 5. >= 6 matching non-verifier custom agents must NOT truncate a paired priority >= 60 verifier at index >= 6
    const extraNonVerifiers = ['aa', 'ab', 'ac', 'ad', 'ae', 'af'].map((tag, i) => ({
      id: `forensic-specialist-${tag}`,
      handle: `ForensicSpecialist${tag.toUpperCase()}`,
      code: `F${i + 1}`,
      domain: 'finance.forensic-accounting',
      archetype: 'investigator',
      priority: 35 + i,
      writesAllowed: true,
      toolingNeed: 'optional',
    }));
    const manySavedRoute = routeTaskTopology({
      cwd: tmp,
      taskType: 'audit',
      promptText: 'Audit Q4 general ledger trial balance for GAAP ASC 606 cutoff anomalies and Benford deviations',
      forgeMode: 'confirm',
      customAgents: extraNonVerifiers,
      env,
    });
    assert.equal(
      manySavedRoute.topicCheckRecommended,
      false,
      'priority >= 60 paired domain verifier after >= 6 non-verifiers must still satisfy coveredDomains'
    );
    assert.ok(manySavedRoute.matchedCustomAgents.length <= 8);
    assert.ok(
      manySavedRoute.matchedCustomAgents.some((a) => a.archetype === 'verifier' && a.id === 'gaap-reviewer'),
      'returned matchedCustomAgents preview must retain the paired domain verifier'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});
