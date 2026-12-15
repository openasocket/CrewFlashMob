'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const {
  SCALE_TIERS,
  DATA_SENSITIVITY_LEVELS,
  DEPLOYMENT_EXPOSURES,
  ACTIVATION_STATES,
  ACTIVATION_MULTIPLIERS,
  SENSITIVITY_MULTIPLIERS,
  classifyScaleTier,
  computeScaleFactor,
  parseFindingLocationLinear,
  analyzeApplicationProfile,
  classifyFindingActivation,
  classifyFindingSensitivity,
} = require('../lib/readiness-context');

function withTempDir(prefix, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function writeRel(rootDir, relPath, content) {
  const full = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

test('1. scaleTier boundaries and logarithmic scaleFactor stay strictly within [0.85, 2.0]', () => {
  assert.deepEqual(SCALE_TIERS, ['micro', 'small', 'medium', 'large', 'monorepo']);
  assert.deepEqual(DATA_SENSITIVITY_LEVELS, ['regulated', 'sensitive', 'internal', 'none']);
  assert.deepEqual(DEPLOYMENT_EXPOSURES, ['public_network', 'local_loopback', 'cli_library', 'static_client']);
  assert.deepEqual(ACTIVATION_STATES, ['default', 'conditional', 'opt_in', 'non_runtime']);

  // Exact tier boundary transitions
  assert.equal(classifyScaleTier(0), 'micro');
  assert.equal(classifyScaleTier(1), 'micro');
  assert.equal(classifyScaleTier(10), 'micro');
  assert.equal(classifyScaleTier(11), 'small');
  assert.equal(classifyScaleTier(25), 'small');
  assert.equal(classifyScaleTier(35), 'small');
  assert.equal(classifyScaleTier(36), 'medium');
  assert.equal(classifyScaleTier(150), 'medium');
  assert.equal(classifyScaleTier(151), 'large');
  assert.equal(classifyScaleTier(500), 'large');
  assert.equal(classifyScaleTier(501), 'monorepo');
  assert.equal(classifyScaleTier(5000), 'monorepo');

  // Logarithmic K_scale bounds and anchor points
  assert.equal(computeScaleFactor(1), 0.85);
  assert.equal(computeScaleFactor(10), 0.85);
  assert.equal(computeScaleFactor(25), 1.0);
  assert.equal(computeScaleFactor(50), 1.25);
  assert.equal(computeScaleFactor(142), 1.626);
  assert.equal(computeScaleFactor(400), 2.0);
  assert.equal(computeScaleFactor(2500), 2.0);
  assert.equal(computeScaleFactor(0, false), 1.0);

  for (const n of [0, 1, 5, 10, 11, 18, 25, 35, 36, 75, 150, 151, 300, 500, 501, 10000]) {
    const k = computeScaleFactor(n, true);
    assert.ok(k >= 0.85 && k <= 2.0, `scaleFactor(${n}) = ${k} escaped [0.85, 2.0]`);
  }

  // Absent repo context defaults scaleFactor to 1.0 cleanly
  const noCtx = analyzeApplicationProfile();
  assert.equal(noCtx.repoContextAvailable, false);
  assert.equal(noCtx.scaleFactor, 1.0);

  // Precedence: stage0 -> coverage (totalRepoFiles & totalFiles) -> graphIndex.nodeCount -> cwd scan
  const fromStage0 = analyzeApplicationProfile({
    stage0: { totalFiles: 620, totalBytes: 4_200_000, totalLines: 95_000, subsystemCount: 14 },
    coverage: { totalRepoFiles: 20, totalRepoBytes: 10_000 },
    graphIndex: { nodeCount: 12 },
  });
  assert.equal(fromStage0.scaleTier, 'monorepo');
  assert.equal(fromStage0.scaleFactor, 2.0);
  assert.equal(fromStage0.totalFiles, 620);
  assert.equal(fromStage0.subsystemCount, 14);

  const fromCoverage = analyzeApplicationProfile({
    coverage: { totalRepoFiles: 8, totalRepoBytes: 4096, totalRepoLines: 120 },
  });
  assert.equal(fromCoverage.scaleTier, 'micro');
  assert.equal(fromCoverage.scaleFactor, 0.85);
  assert.equal(fromCoverage.totalFiles, 8);

  const fromGraph = analyzeApplicationProfile({
    graphIndex: { nodeCount: 100 },
  });
  assert.equal(fromGraph.scaleTier, 'medium');
  assert.equal(fromGraph.scaleFactor, 1.5);

  // Fallback cwd walk accurately counts > 500 monorepo files even when maxScanFiles = 25
  withTempDir('cfm-rc-monorepo-', (tmpDir) => {
    for (let i = 0; i < 505; i += 1) {
      writeRel(tmpDir, `packages/pkg-${i % 10}/mod-${i}.js`, `exports.v${i} = ${i};\n`);
    }
    const mono = analyzeApplicationProfile({ cwd: tmpDir, maxScanFiles: 25 });
    assert.equal(mono.totalFiles, 505);
    assert.equal(mono.scaleTier, 'monorepo');
    assert.equal(mono.scaleFactor, 2.0);
    assert.equal(mono.scannedFiles, 25);
  });
});

test('2. synthetic fixtures classify dataSensitivity and deploymentExposure accurately without substring false positives', () => {
  // (a) PII / Stripe / Express public API -> regulated + public_network
  withTempDir('cfm-rc-public-pii-', (tmpDir) => {
    writeRel(
      tmpDir,
      'package.json',
      JSON.stringify({
        name: 'billing-public-api',
        version: '1.0.0',
        dependencies: {
          express: '^4.19.0',
          stripe: '^15.0.0',
        },
      })
    );
    writeRel(tmpDir, 'Dockerfile', 'FROM node:20-alpine\nEXPOSE 3000\nCMD ["node", "src/server.js"]\n');
    writeRel(
      tmpDir,
      'src/server.js',
      [
        "const express = require('express');",
        "const Stripe = require('stripe');",
        'const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);',
        'const app = express();',
        "app.post('/checkout', (req, res) => {",
        '  const { ssn, card_number, cvv, date_of_birth } = req.body;',
        '  res.json({ ok: Boolean(ssn && card_number && cvv && date_of_birth && stripe) });',
        '});',
        "app.listen(3000, '0.0.0.0');",
      ].join('\n')
    );

    const profile = analyzeApplicationProfile({ cwd: tmpDir });
    assert.equal(profile.dataSensitivity.level, 'regulated');
    assert.equal(profile.dataSensitivity.hasSensitiveData, true);
    assert.ok(profile.dataSensitivity.signals.includes('payment:stripe'));
    assert.ok(profile.dataSensitivity.signals.includes('pii:ssn'));
    assert.ok(profile.dataSensitivity.signals.includes('pci:card_number'));
    assert.equal(profile.deploymentExposure, 'public_network');
    assert.ok(profile.exposureSignals.includes('server:express'));
    assert.ok(profile.exposureSignals.includes('container:dockerfile-expose'));
  });

  // (b) Auth / JWT local daemon -> sensitive + local_loopback
  withTempDir('cfm-rc-local-auth-', (tmpDir) => {
    writeRel(
      tmpDir,
      'package.json',
      JSON.stringify({
        name: 'local-auth-daemon',
        version: '1.0.0',
        dependencies: {
          jsonwebtoken: '^9.0.0',
          bcrypt: '^5.1.1',
        },
      })
    );
    writeRel(
      tmpDir,
      'src/daemon.js',
      [
        "const http = require('http');",
        "const jwt = require('jsonwebtoken');",
        "const bcrypt = require('bcrypt');",
        'const sessionSecret = process.env.SESSION_SECRET;',
        '// Never bind to 0.0.0.0 on developer workstations',
        'const server = http.createServer((req, res) => {',
        '  const token = jwt.sign({ sub: "local" }, sessionSecret);',
        '  res.end(String(Boolean(token && bcrypt)));',
        '});',
        "server.listen(4545, '127.0.0.1');",
      ].join('\n')
    );

    const profile = analyzeApplicationProfile({ cwd: tmpDir });
    assert.equal(profile.dataSensitivity.level, 'sensitive');
    assert.equal(profile.dataSensitivity.hasSensitiveData, true);
    assert.ok(profile.dataSensitivity.signals.includes('auth:jwt'));
    assert.ok(profile.dataSensitivity.signals.includes('crypto:bcrypt'));
    assert.ok(profile.dataSensitivity.signals.includes('secrets:session_secret'));
    assert.equal(profile.deploymentExposure, 'local_loopback');
  });

  // (c) Pure CLI utility (stateless + false-positive traps: className, rustygraphify, regular expression) -> none + cli_library
  withTempDir('cfm-rc-pure-cli-', (tmpDir) => {
    writeRel(
      tmpDir,
      'package.json',
      JSON.stringify({
        name: 'pure-text-cli',
        version: '1.0.0',
        bin: { 'pure-cli': './bin/cli.js' },
      })
    );
    writeRel(
      tmpDir,
      'bin/cli.js',
      [
        '#!/usr/bin/env node',
        "const { formatClassName } = require('../lib/format');",
        'console.log(formatClassName(process.argv[2] || "box"));',
      ].join('\n')
    );
    writeRel(
      tmpDir,
      'lib/format.js',
      [
        '// Formats CSS className tokens and rustygraphify labels using a simple expression',
        'function formatClassName(className) {',
        '  const rustygraphifyLabel = "regular expression helper";',
        '  return `${className}-${rustygraphifyLabel.length}`;',
        '}',
        'module.exports = { formatClassName };',
      ].join('\n')
    );

    const profile = analyzeApplicationProfile({ cwd: tmpDir });
    assert.equal(profile.dataSensitivity.level, 'none');
    assert.equal(profile.dataSensitivity.hasSensitiveData, false);
    assert.equal(profile.deploymentExposure, 'cli_library');
    assert.ok(profile.exposureSignals.includes('package:bin'));
  });

  // (d) Static client bundle -> static_client
  withTempDir('cfm-rc-static-ui-', (tmpDir) => {
    writeRel(tmpDir, 'index.html', '<!doctype html><html><body><div id="app"></div></body></html>\n');
    writeRel(tmpDir, 'styles.css', 'body { margin: 0; font-family: sans-serif; }\n');
    writeRel(tmpDir, 'src/App.tsx', 'export function App() { return <main>Hello</main>; }\n');

    const profile = analyzeApplicationProfile({ cwd: tmpDir });
    assert.equal(profile.dataSensitivity.level, 'none');
    assert.equal(profile.deploymentExposure, 'static_client');
  });
});

test('3. .crew/graph.json entrypoint BFS reachability, opt-in/conditional classification, sanity clamping, and finding sensitivity', () => {
  withTempDir('cfm-rc-graph-bfs-', (tmpDir) => {
    writeRel(
      tmpDir,
      'package.json',
      JSON.stringify({
        name: 'bfs-app',
        version: '1.0.0',
        bin: { 'bfs-app': './bin/cli.js' },
        main: './src/index.js',
      })
    );
    writeRel(tmpDir, 'bin/cli.js', "require('../src/index');\n");
    writeRel(
      tmpDir,
      'src/index.js',
      "const svc = require('./service');\nconst opt = require('./optin-feature');\nconst adm = require('./admin-loopback');\nmodule.exports = { svc, opt, adm };\n"
    );
    writeRel(tmpDir, 'src/service.js', 'exports.handleOrder = (order) => order.total;\n');
    writeRel(tmpDir, 'src/dead-orphan.js', 'exports.neverCalled = () => "dead";\n');
    writeRel(
      tmpDir,
      'src/optin-feature.js',
      [
        "if (process.env.CREW_ENABLE_EXPERIMENTAL_SYNC !== '1') {",
        '  module.exports = { sync: () => null };',
        '  return;',
        '}',
        'exports.sync = (x) => x;',
      ].join('\n')
    );
    writeRel(tmpDir, 'hooks/claude-band.json', JSON.stringify({ hooks: {} }, null, 2));
    writeRel(
      tmpDir,
      'src/admin-loopback.js',
      [
        'function handleAdmin(req, res) {',
        "  if (!req.user || req.user.role !== 'admin') return res.end('forbidden');",
        "  if (req.socket.remoteAddress !== '127.0.0.1') return res.end('loopback');",
        '  return res.end("ok");',
        '}',
        'module.exports = { handleAdmin };',
      ].join('\n')
    );
    writeRel(tmpDir, 'test/service.test.js', "const svc = require('../src/service');\n");
    writeRel(tmpDir, 'examples/demo.js', 'console.log("demo");\n');

    writeRel(
      tmpDir,
      '.crew/graph.json',
      JSON.stringify({
        schema: 'crew.code-graph.v1',
        nodes: [
          { id: 'bin/cli.js', file: 'bin/cli.js' },
          { id: 'src/index.js', file: 'src/index.js' },
          { id: 'src/service.js', file: 'src/service.js' },
          { id: 'src/optin-feature.js', file: 'src/optin-feature.js' },
          { id: 'src/admin-loopback.js', file: 'src/admin-loopback.js' },
          { id: 'src/dead-orphan.js', file: 'src/dead-orphan.js' },
        ],
        edges: [
          { from: 'bin/cli.js', to: 'src/index.js', relation: 'imports' },
          { from: 'src/index.js', to: 'src/service.js', relation: 'imports' },
          { from: 'src/index.js', to: 'src/optin-feature.js', relation: 'imports' },
          { from: 'src/index.js', to: 'src/admin-loopback.js', relation: 'imports' },
        ],
      })
    );

    // 3a. Default entrypoint -> default (1.0)
    const entryAct = classifyFindingActivation(
      { location: 'src/index.js:2', title: 'Uncaught startup error' },
      { cwd: tmpDir }
    );
    assert.equal(entryAct.activation, 'default');
    assert.equal(entryAct.activationMultiplier, ACTIVATION_MULTIPLIERS.default);
    assert.equal(entryAct.reachableFromEntrypoints, true);

    // 3b. 1-hop imported runtime module -> default (1.0)
    const hop1Act = classifyFindingActivation(
      { location: 'src/service.js:1', title: 'Order rounding bug' },
      { cwd: tmpDir }
    );
    assert.equal(hop1Act.activation, 'default');
    assert.equal(hop1Act.activationMultiplier, 1.0);
    assert.equal(hop1Act.reachableFromEntrypoints, true);
    assert.equal(hop1Act.fanIn, 1);

    // 3c. Disconnected dead module (fanIn === 0 & unreachable from entrypoints) -> non_runtime (0.10), even if agent claims default
    const deadAct = classifyFindingActivation(
      { location: 'src/dead-orphan.js:1', title: 'Unused parser flaw', activation: 'default' },
      { cwd: tmpDir }
    );
    assert.equal(deadAct.activation, 'non_runtime');
    assert.equal(deadAct.activationMultiplier, 0.1);
    assert.equal(deadAct.clamped, true);
    assert.equal(deadAct.reachableFromEntrypoints, false);
    assert.equal(deadAct.fanIn, 0);

    // 3d. Opt-in flag-gated module & empty default hook manifest -> opt_in (0.25), clamped even if agent claims default
    const optInAct = classifyFindingActivation(
      { location: 'src/optin-feature.js:5', title: 'Experimental sync retry bug', activation: 'default' },
      { cwd: tmpDir }
    );
    assert.equal(optInAct.activation, 'opt_in');
    assert.equal(optInAct.activationMultiplier, 0.25);
    assert.equal(optInAct.clamped, true);

    const emptyHookAct = classifyFindingActivation(
      { location: 'hooks/claude-band.json:1', title: 'Hook manifest schema', activation: 'default' },
      { cwd: tmpDir }
    );
    assert.equal(emptyHookAct.activation, 'opt_in');
    assert.equal(emptyHookAct.activationMultiplier, 0.25);
    assert.equal(emptyHookAct.clamped, true);

    // 3e. Loopback / admin-gated module -> conditional (0.55), UNLESS finding itself is an auth bypass
    const condAct = classifyFindingActivation(
      { location: 'src/admin-loopback.js:4', title: 'Verbose error stack on admin action' },
      { cwd: tmpDir }
    );
    assert.equal(condAct.activation, 'conditional');
    assert.equal(condAct.activationMultiplier, 0.55);

    const bypassAct = classifyFindingActivation(
      {
        location: 'src/admin-loopback.js:2',
        title: 'Authentication bypass on admin endpoint',
        evidence: 'Unauthenticated request bypasses auth check via header spoofing',
      },
      { cwd: tmpDir }
    );
    assert.equal(bypassAct.activation, 'default');
    assert.equal(bypassAct.activationMultiplier, 1.0);

    // 3f. test/ & examples/ paths -> non_runtime (0.10) even when agent claims default
    for (const nonRuntimeLoc of ['test/service.test.js:1', 'examples/demo.js:1']) {
      const res = classifyFindingActivation(
        { location: nonRuntimeLoc, title: 'Hardcoded fixture token', activation: 'default' },
        { cwd: tmpDir }
      );
      assert.equal(res.activation, 'non_runtime');
      assert.equal(res.activationMultiplier, 0.1);
      assert.equal(res.clamped, true);
    }

    // 3g. classifyFindingSensitivity covers regulated (1.45), sensitive (1.25), internal (1.00), and none (0.65)
    const regSens = classifyFindingSensitivity(
      {
        severity: 'critical',
        impact: 'critical',
        orgRisk: 'breach',
        location: 'src/billing/stripe.js:44',
        title: 'Customer SSN and card_number leaked in logs',
      },
      { coverage: { trustBoundaryFiles: ['src/auth/guard.js'] } }
    );
    assert.equal(regSens.sensitivity, 'regulated');
    assert.equal(regSens.sensitivityMultiplier, SENSITIVITY_MULTIPLIERS.regulated);

    const tbSens = classifyFindingSensitivity(
      {
        severity: 'high',
        impact: 'high',
        orgRisk: 'breach',
        location: 'src/auth/guard.js:10',
        title: 'Boundary validation gap',
      },
      { coverage: { trustBoundaryFiles: ['src/auth/guard.js'] } }
    );
    assert.equal(tbSens.sensitivity, 'regulated');
    assert.equal(tbSens.sensitivityMultiplier, 1.45);

    const authSens = classifyFindingSensitivity({
      severity: 'high',
      impact: 'high',
      orgRisk: 'breach',
      location: 'src/session.js:19',
      title: 'Weak JWT signature verification',
    });
    assert.equal(authSens.sensitivity, 'sensitive');
    assert.equal(authSens.sensitivityMultiplier, 1.25);

    const hubOutageSens = classifyFindingSensitivity(
      {
        severity: 'high',
        impact: 'high',
        orgRisk: 'outage',
        fanIn: 14,
        location: 'src/core/router.js:88',
        title: 'Unhandled promise rejection stalls request router',
      },
      {}
    );
    assert.equal(hubOutageSens.sensitivity, 'sensitive');
    assert.equal(hubOutageSens.sensitivityMultiplier, 1.25);

    const internalSens = classifyFindingSensitivity({
      severity: 'medium',
      impact: 'medium',
      orgRisk: 'churn',
      location: 'src/ui/OnboardingFlow.tsx:52',
      title: 'Missing empty-state recovery CTA on step 2',
    });
    assert.equal(internalSens.sensitivity, 'internal');
    assert.equal(internalSens.sensitivityMultiplier, 1.0);

    const noneSens = classifyFindingSensitivity({
      severity: 'medium',
      impact: 'low',
      orgRisk: 'churn',
      location: 'src/utils/string-helper.js:8',
      title: 'Minor helper naming inconsistency',
    });
    assert.equal(noneSens.sensitivity, 'none');
    assert.equal(noneSens.sensitivityMultiplier, 0.65);
  });
});

test('4. fail-closed symlink rejection on cwd, manifests, graph files, entrypoints, and finding target files', () => {
  withTempDir('cfm-rc-symlinks-', (tmpDir) => {
    const repoDir = path.join(tmpDir, 'repo');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = writeRel(outsideDir, 'secret.json', '{"name":"secret"}\n');
    writeRel(repoDir, 'src/clean.js', 'exports.ok = 1;\n');

    // 4a. Symlinked cwd rejected
    const symCwd = path.join(tmpDir, 'sym-cwd');
    fs.symlinkSync(repoDir, symCwd);
    assert.throws(() => analyzeApplicationProfile({ cwd: symCwd }), /symlink/i);
    assert.throws(
      () => classifyFindingActivation({ location: 'src/clean.js', title: 'test' }, { cwd: symCwd }),
      /symlink/i
    );

    // 4b. Symlinked package.json, Dockerfile, .neckbeard.json, hooks/claude-band.json, and .crew/graph.json rejected
    for (const relManifest of [
      'package.json',
      'Dockerfile',
      '.neckbeard.json',
      'hooks/claude-band.json',
      '.crew/graph.json',
    ]) {
      const targetPath = path.join(repoDir, relManifest);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.symlinkSync(outsideSecret, targetPath);
      assert.throws(
        () => analyzeApplicationProfile({ cwd: repoDir }),
        /symlink/i,
        `Expected analyzeApplicationProfile to fail closed on symlinked ${relManifest}`
      );
      if (relManifest === 'package.json' || relManifest === '.crew/graph.json') {
        assert.throws(
          () => classifyFindingActivation({ location: 'src/clean.js', title: 't' }, { cwd: repoDir }),
          /symlink/i,
          `Expected classifyFindingActivation to fail closed on symlinked ${relManifest}`
        );
      }
      fs.unlinkSync(targetPath);
    }

    // 4c. Symlinked package.json declared main entrypoint rejected
    const symMain = path.join(repoDir, 'src/sym-entry.js');
    fs.symlinkSync(outsideSecret, symMain);
    writeRel(repoDir, 'package.json', JSON.stringify({ name: 'sym-entry-test', main: './src/sym-entry.js' }));
    assert.throws(() => analyzeApplicationProfile({ cwd: repoDir }), /symlink/i);
    assert.throws(
      () => classifyFindingActivation({ location: 'src/clean.js', title: 't' }, { cwd: repoDir }),
      /symlink/i
    );
    fs.unlinkSync(symMain);
    fs.unlinkSync(path.join(repoDir, 'package.json'));

    // 4d. Symlinked repo source file & symlinked parent directory in finding.location rejected
    const symSource = path.join(repoDir, 'src/evil-link.js');
    fs.symlinkSync(outsideSecret, symSource);
    assert.throws(
      () => classifyFindingActivation({ location: 'src/evil-link.js:1', title: 'evil' }, { cwd: repoDir }),
      /symlink/i
    );
    fs.unlinkSync(symSource);

    const danglingSym = path.join(repoDir, 'src/dangling-link.js');
    fs.symlinkSync(path.join(outsideDir, 'nonexistent.js'), danglingSym);
    assert.throws(
      () => classifyFindingActivation({ location: 'src/dangling-link.js:1', title: 'dangling' }, { cwd: repoDir }),
      /symlink/i
    );
    fs.unlinkSync(danglingSym);

    const symSubdir = path.join(repoDir, 'src/linked-sub');
    writeRel(outsideDir, 'nested.js', 'exports.x = 1;\n');
    fs.symlinkSync(outsideDir, symSubdir);
    assert.throws(
      () => classifyFindingActivation({ location: 'src/linked-sub/nested.js:1', title: 'sub' }, { cwd: repoDir }),
      /symlink/i
    );
    fs.unlinkSync(symSubdir);
  });
});

test('5. adversarial 50 KiB pathological inputs complete in < 50 ms each (strictly O(N))', () => {
  const pathologicalPayloads = [
    ['camel_50k', 'aB'.repeat(25600)],
    ['spaces_50k', ' '.repeat(51200) + '!'],
    ['slashes_50k', '/'.repeat(51200) + 'file.js:12-34'],
    ['colons_dashes_50k', 'src/app.js' + ':1-2'.repeat(12800)],
    ['unclosed_quotes_50k', '"' + 'stripe_ssn_'.repeat(4700)],
    ['template_backtick_50k', '`' + 'hipaa gdpr pii\n'.repeat(3400)],
    ['code_lines_50k', 'const x = process.env.FOO;\n'.repeat(1900)],
  ];

  for (const [label, payload] of pathologicalPayloads) {
    const tLoc = performance.now();
    parseFindingLocationLinear(payload, '/tmp');
    const dtLoc = performance.now() - tLoc;
    assert.ok(dtLoc < 50, `parseFindingLocationLinear [${label}] took ${dtLoc.toFixed(2)}ms (>= 50ms)`);

    const tSens = performance.now();
    classifyFindingSensitivity({
      severity: 'medium',
      impact: 'medium',
      orgRisk: 'breach',
      location: 'src/app.js:10',
      title: payload,
      evidence: payload,
    });
    const dtSens = performance.now() - tSens;
    assert.ok(dtSens < 50, `classifyFindingSensitivity [${label}] took ${dtSens.toFixed(2)}ms (>= 50ms)`);
  }

  withTempDir('cfm-rc-perf-50k-', (tmpDir) => {
    const hugeSource =
      'const userToken = "safe";\n' +
      `const blob = "${'x'.repeat(25600)}";\n` +
      'function runCheck(aB'.repeat(800) +
      ')\n';
    writeRel(tmpDir, 'src/adversarial.js', hugeSource);

    const tProf = performance.now();
    const prof = analyzeApplicationProfile({ cwd: tmpDir });
    const dtProf = performance.now() - tProf;
    assert.ok(dtProf < 50, `analyzeApplicationProfile on 50 KiB file took ${dtProf.toFixed(2)}ms (>= 50ms)`);
    assert.equal(prof.totalFiles, 1);

    const tAct = performance.now();
    const act = classifyFindingActivation(
      {
        location: 'src/adversarial.js:2',
        title: ' '.repeat(25600) + 'perf check',
        evidence: 'a-'.repeat(25600),
      },
      { cwd: tmpDir, appProfile: prof }
    );
    const dtAct = performance.now() - tAct;
    assert.ok(dtAct < 50, `classifyFindingActivation on 50 KiB payload took ${dtAct.toFixed(2)}ms (>= 50ms)`);
    assert.equal(act.activation, 'default');
    assert.equal(act.activationMultiplier, 1.0);
  });
});
