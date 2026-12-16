'use strict';
/**
 * Level 3 Unified ZTCP `pack-and-gate` & Auto-`hipster-verifier` UI Staging Tests
 * (`test/flashmob-pack-and-gate-ui.test.js` — `IMP-P0-02`, `IMP-P0-03`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  planFlashmob,
  collectFlashmobRequestPersonas,
  collectFlashmobRequestSkills,
} = require('../lib/flashmob');
const {
  PERSONA_PIPELINE_PRIORITY,
  validateAgentStageOrder,
} = require('../lib/roster');
const { MAX_WAVE_NEXT_OUTPUT_BYTES } = require('../lib/wave-driver');
const { runCli } = require('../bin/crew-flashmob');

function makeTempWorkspace(prefix = 'cfm-pack-gate-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}cfg-`));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, CREW_CONFIG_DIR: cfgDir };
  return {
    dir,
    cfgDir,
    env,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cfgDir, { recursive: true, force: true });
    },
  };
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

test('1. Level 3 (crew-rainmaker-gated & full RainMaker-cutline plans) automatically enables pack-and-gate, generates ZTCP context slices, and injects $0 pre-verifier gate before EdgeLord/Hipster', () => {
  const ws = makeTempWorkspace('cfm-l3-pack-gate-');
  try {
    writeRel(
      ws.dir,
      'src/auth/token.js',
      'function verifyToken(tok) { return Boolean(tok && tok.length > 8); }\nmodule.exports = { verifyToken };\n'
    );
    writeRel(
      ws.dir,
      'src/orders/checkout.js',
      "const { verifyToken } = require('../auth/token');\nfunction checkout(tok, cents) { return verifyToken(tok) ? cents : 0; }\nmodule.exports = { checkout };\n"
    );
    writeRel(
      ws.dir,
      'test/checkout.test.js',
      "const assert = require('node:assert/strict');\nconst { checkout } = require('../src/orders/checkout');\nassert.equal(checkout('valid-token-123', 500), 500);\n"
    );

    const gatedReq = {
      name: 'l3-checkout-gated',
      host: 'claude',
      slices: [
        {
          id: 'cutline',
          lane: 'value',
          summary: 'Define scope cutline and reject demo auth bypass',
          owns: ['src/orders/checkout.js'],
          writes: false,
          doneWhen: 'Cutline posted',
        },
        {
          id: 'orders-impl',
          lane: 'implement',
          summary: 'Implement atomic idempotent checkout handler',
          owns: ['src/orders/checkout.js'],
          writes: true,
          doneWhen: 'checkout tests exit 0',
        },
      ],
    };

    // (a) Pure planFlashmob auto-enables pack-and-gate whenever RainMaker cutline + writable slice or topology=crew-rainmaker-gated
    const pureGated = planFlashmob(gatedReq, {
      topology: 'crew-rainmaker-gated',
      maxAddedLines: 90,
      maxChangedFiles: 3,
    });
    assert.equal(pureGated.ztcpMode, 'pack-and-gate');
    assert.ok(pureGated.ztcp);
    assert.equal(pureGated.ztcp.packEnabled, true);
    assert.equal(pureGated.ztcp.gateEnabled, true);
    assert.equal(pureGated.ztcp.preVerifierGateRequired, true);
    assert.equal(pureGated.ztcp.slicePacks.length, 1);
    assert.equal(pureGated.ztcp.slicePacks[0].handle, 'orders-impl');
    assert.equal(
      pureGated.ztcp.slicePacks[0].packPath,
      '.crew/flashmob/l3-checkout-gated/packs/orders-impl.json'
    );
    assert.match(
      pureGated.ztcp.slicePacks[0].gateCommand,
      /crew-flashmob gate --plan \.crew\/flashmob\/l3-checkout-gated\/plan\.json --handle orders-impl --max-added-lines 90 --max-files 3 --json/
    );

    const writerMember = pureGated.members.find((m) => m.handle === 'orders-impl');
    const edgelordVerifier = pureGated.members.find((m) => m.handle === 'edgelord-redteam');
    const monitorMember = pureGated.members.find((m) => m.kind === 'monitor');
    assert.ok(writerMember);
    assert.ok(edgelordVerifier, 'crew-rainmaker-gated must stage edgelord-redteam verifier');
    assert.match(writerMember.brief, /ZTCP Context Pack/);
    assert.match(writerMember.brief, /Pre-Verifier Gate \(\$0 mandatory before waking EdgeLord\/Hipster verifiers\)/);
    assert.match(monitorMember.brief, /Before waking EdgeLord or Hipster read-only verifiers, enforce the \$0 pre-verifier gate/);

    // (b) CLI `plan --topology crew-rainmaker-gated --write-artifacts` generates real on-disk ZTCP context-pack JSON via lib/context-pack.js
    const cliPlanRes = runCli(
      [
        'plan',
        '--host',
        'claude',
        '--topology',
        'crew-rainmaker-gated',
        '--max-added-lines',
        '90',
        '--max-changed-files',
        '3',
        '--write-artifacts',
        '--cwd',
        ws.dir,
        '--json',
      ],
      {
        cwd: ws.dir,
        env: ws.env,
        readStdin: () => JSON.stringify(gatedReq),
      }
    );
    assert.equal(cliPlanRes.ok, true);
    const cliPlan = JSON.parse(cliPlanRes.stdout);
    assert.equal(cliPlan.ztcpMode, 'pack-and-gate');
    assert.equal(cliPlan.ztcp.slicePacks.length, 1);
    assert.match(cliPlan.ztcp.slicePacks[0].summary, /targets=\[src\/orders\/checkout\.js\]/);
    assert.match(cliPlan.ztcp.slicePacks[0].summary, /deps=\[src\/auth\/token\.js\]/);

    const onDiskPackPath = path.join(ws.dir, '.crew/flashmob/l3-checkout-gated/packs/orders-impl.json');
    assert.equal(fs.existsSync(onDiskPackPath), true, 'expected slice ZTCP context pack persisted to disk');
    const onDiskPack = JSON.parse(fs.readFileSync(onDiskPackPath, 'utf8'));
    assert.equal(onDiskPack.schemaVersion, 1);
    assert.equal(onDiskPack.targetCount, 1);
    assert.ok(Array.isArray(onDiskPack.deps) && onDiskPack.deps.includes('src/auth/token.js'));

    // (c) `wave next` surfaces `$0` preVerifierGate requirement before waking verifiers, and clears once `--gate-passed`
    const boardRel = '.crew/flashmob/l3-checkout-gated/board.md';
    const planRel = '.crew/flashmob/l3-checkout-gated/plan.json';
    for (const [handle, body] of [
      ['cutline', 'Cutline locked: checkout handler only, <= 90 LOC, <= 3 files.'],
      ['orders-impl', 'Implemented checkout handler and ran unit tests (exit 0).'],
    ]) {
      const ing = runCli(
        ['wave', 'ingest-output', '--file', boardRel, '--plan', planRel, '--from', handle, '--body', body, '--cwd', ws.dir, '--json'],
        { cwd: ws.dir, env: ws.env }
      );
      assert.equal(ing.ok, true);
    }

    const waveBeforeGate = runCli(
      ['wave', 'next', '--file', boardRel, '--plan', planRel, '--cwd', ws.dir, '--json'],
      { cwd: ws.dir, env: ws.env }
    );
    assert.equal(waveBeforeGate.ok, true);
    assert.ok(Buffer.byteLength(waveBeforeGate.stdout, 'utf8') <= MAX_WAVE_NEXT_OUTPUT_BYTES);
    const parsedWaveBefore = JSON.parse(waveBeforeGate.stdout);
    assert.equal(parsedWaveBefore.state, 'dispatch_verifiers');
    assert.ok(parsedWaveBefore.preVerifierGate, 'expected preVerifierGate metadata on L3 dispatch_verifiers');
    assert.equal(parsedWaveBefore.preVerifierGate.required, true);
    assert.match(parsedWaveBefore.preVerifierGate.command, /crew-flashmob gate/);
    assert.match(parsedWaveBefore.recommendedAction.summary, /pre-verifier gate/i);

    const waveAfterGate = runCli(
      ['wave', 'next', '--file', boardRel, '--plan', planRel, '--gate-passed', '--cwd', ws.dir, '--json'],
      { cwd: ws.dir, env: ws.env }
    );
    assert.equal(waveAfterGate.ok, true);
    const parsedWaveAfter = JSON.parse(waveAfterGate.stdout);
    assert.equal(parsedWaveAfter.state, 'dispatch_verifiers');
    assert.equal(parsedWaveAfter.preVerifierGate, undefined);
  } finally {
    ws.cleanup();
  }
});

test('2. UI workloads automatically stage hipster-verifier across flashmob-lean, crew-routed, and crew-rainmaker-gated (both by file extension and --ui / hasWebUi / attachHipsterVerifier)', () => {
  const ws = makeTempWorkspace('cfm-ui-hipster-');
  try {
    writeRel(ws.dir, 'index.html', '<!doctype html><html><body><h1>Shelf</h1></body></html>\n');
    writeRel(ws.dir, 'styles.css', ':root { --ink: #111111; } body { color: var(--ink); }\n');
    writeRel(ws.dir, 'server.mjs', 'export const ok = true;\n');

    // (a) `implement` (NeckBeard) slice owning `index.html` + `styles.css` auto-attaches `hipster-verifier` without needing `lane: 'experience'`
    const leanUiReq = {
      name: 'lean-financial-shelf',
      host: 'claude',
      slices: [
        {
          id: 'shelf-builder',
          lane: 'implement',
          summary: 'Build responsive financial shelf in index.html and styles.css',
          owns: ['index.html', 'styles.css', 'server.mjs'],
          writes: true,
          doneWhen: 'UI and unit tests exit 0',
        },
      ],
    };

    assert.ok(collectFlashmobRequestPersonas(leanUiReq).includes('hipster'));
    assert.ok(collectFlashmobRequestSkills(leanUiReq).includes('hipster-verify'));

    const leanUiPlan = planFlashmob(leanUiReq);
    const verifiers = leanUiPlan.members.filter((m) => m.kind === 'verifier');
    const hipsterVerifier = verifiers.find((m) => m.handle === 'hipster-verifier');
    assert.ok(hipsterVerifier, 'expected hipster-verifier auto-attached when owned paths include .html/.css');
    assert.equal(hipsterVerifier.writes, false);
    assert.equal(hipsterVerifier.personaId, 'hipster');
    assert.equal(hipsterVerifier.skill, 'hipster-verify');
    assert.deepEqual(hipsterVerifier.checks, ['shelf-builder']);
    assert.deepEqual(hipsterVerifier.activePersonas, ['hipster']);
    assert.match(hipsterVerifier.brief, /WCAG 2\.1 AA contrast/);
    assert.match(hipsterVerifier.brief, /1440x900/);
    assert.match(hipsterVerifier.brief, /390x844/);

    // Worker slice stays strictly scoped to ['neckbeard'] (never greedily mounts hipster on neckbeard worker)
    const builderMember = leanUiPlan.members.find((m) => m.handle === 'shelf-builder');
    assert.deepEqual(builderMember.activePersonas, ['neckbeard']);

    // (b) Directory-owned slice (`owns: ['src']`) with CLI `--ui` + `--pack-and-gate` auto-attaches `hipster-verifier`
    const dirOwnedReq = {
      name: 'routed-ui-dir',
      host: 'claude',
      slices: [
        {
          id: 'app-impl',
          lane: 'implement',
          summary: 'Build responsive dashboard app under src/',
          owns: ['src'],
          writes: true,
          doneWhen: 'dashboard renders cleanly',
        },
      ],
    };
    const cliUiPlanRes = runCli(
      ['plan', '--host', 'claude', '--ui', '--pack-and-gate', '--cwd', ws.dir, '--json'],
      {
        cwd: ws.dir,
        env: ws.env,
        readStdin: () => JSON.stringify(dirOwnedReq),
      }
    );
    assert.equal(cliUiPlanRes.ok, true);
    const cliUiPlan = JSON.parse(cliUiPlanRes.stdout);
    assert.equal(cliUiPlan.ztcpMode, 'pack-and-gate');
    assert.equal(cliUiPlan.ztcp.enableWcagPreCheck, true);
    const cliHipster = cliUiPlan.members.find((m) => m.handle === 'hipster-verifier');
    assert.ok(cliHipster, 'CLI --ui must auto-attach hipster-verifier even on directory-owned slices');
    assert.deepEqual(cliHipster.checks, ['app-impl']);

    // (c) Explicit `hasWebUi: false` (`--no-ui`) suppresses `hipster-verifier` auto-attachment
    const suppressedPlan = planFlashmob(leanUiReq, { hasWebUi: false });
    assert.equal(
      suppressedPlan.members.some((m) => m.handle === 'hipster-verifier'),
      false,
      'hasWebUi: false must suppress hipster-verifier'
    );

    // (d) Pure read-only audit waves with `hasWebUi: true` do NOT spuriously fabricate `hipster-verifier`
    // for non-hipster slices (preserving multi-wave `planFullCrewAudit` disjoint handles & lazy loading)
    const readOnlyAuditReq = {
      name: 'ro-audit-no-spurious-hipster',
      host: 'claude',
      slices: [
        {
          id: 'neckbeard-audit',
          lane: 'implement',
          summary: 'Inspect backend architecture (read-only)',
          owns: ['dashboard'],
          writes: false,
          doneWhen: 'Findings posted',
        },
      ],
    };
    const roAuditPlan = planFlashmob(readOnlyAuditReq, { hasWebUi: true });
    assert.equal(
      roAuditPlan.members.some((m) => m.handle === 'hipster-verifier'),
      false,
      'pure read-only audit wave with hasWebUi: true must not auto-attach hipster-verifier'
    );
    assert.equal(
      collectFlashmobRequestPersonas(readOnlyAuditReq, { hasWebUi: true }).includes('hipster'),
      false
    );
    // Explicit `attachHipsterVerifier: true` still opts in even on read-only plans
    const explicitRoHipster = planFlashmob(readOnlyAuditReq, { attachHipsterVerifier: true });
    assert.equal(
      explicitRoHipster.members.some((m) => m.handle === 'hipster-verifier'),
      true,
      'explicit attachHipsterVerifier: true must stage hipster-verifier'
    );

    // (e) CLI `--version` resolves cleanly with package version
    const verRes = runCli(['--version'], { cwd: ws.dir, env: ws.env });
    assert.equal(verRes.ok, true);
    assert.match(verRes.stdout, /^crew-flashmob \d+\.\d+\.\d+/);
  } finally {
    ws.cleanup();
  }
});

test('3. Canonical pipelinePriority ordering & lazy-plugin invariants hold even when caller supplies inverted slice order', () => {
  // Caller supplies slices in worst-case inverted order:
  // audit (EdgeLord: 60) -> experience (Hipster: 50) -> implement (NeckBeard: 40) -> decompose (PropellerHead: 30) -> value (RainMaker: 20)
  const invertedReq = {
    name: 'inverted-order-guard',
    host: 'claude',
    slices: [
      {
        id: 'sec-pass',
        lane: 'audit',
        summary: 'Read-only threat check',
        owns: ['src/api/server.js'],
        writes: false,
        doneWhen: 'threats checked',
      },
      {
        id: 'ui-builder',
        lane: 'experience',
        summary: 'Build checkout view',
        owns: ['src/ui/Checkout.tsx'],
        writes: true,
        doneWhen: 'UI green',
      },
      {
        id: 'api-builder',
        lane: 'implement',
        summary: 'Build checkout API',
        owns: ['src/api/server.js'],
        writes: true,
        doneWhen: 'API green',
      },
      {
        id: 'arch-seams',
        lane: 'decompose',
        summary: 'Define shared contract types',
        owns: ['src/contracts/types.ts'],
        writes: true,
        doneWhen: 'types compile',
      },
      {
        id: 'value-cutline',
        lane: 'value',
        summary: 'Lock MVP cutline',
        owns: ['src/api/server.js'],
        writes: false,
        doneWhen: 'cutline posted',
      },
    ],
  };

  const plan = planFlashmob(invertedReq, { topology: 'crew-rainmaker-gated', hasWebUi: true });
  const nonMonitor = plan.members.filter((m) => m.kind !== 'monitor');

  // Convert produced plan member sequence directly into stageOrder tokens and validate with roster.js gate
  const stageTokens = [
    'headhoncho',
    ...nonMonitor.map((m) => (m.kind === 'verifier' ? m.handle : m.basisPersona)),
  ];
  const orderVerdict = validateAgentStageOrder(stageTokens, {
    requireCoordinatorFirst: true,
    requireRainmaker: true,
    isBuildTask: true,
  });
  assert.equal(
    orderVerdict.ok,
    true,
    `expected zero pipelinePriority violations, got: ${orderVerdict.violations.join('; ')} (stageTokens=${JSON.stringify(stageTokens)})`
  );

  // Verify exact builder priority ordering: RainMaker (20) -> PropellerHead (30) -> NeckBeard (40) -> Hipster (50) -> EdgeLord/verifiers (60+)
  const workerHandles = nonMonitor.filter((m) => m.kind === 'worker').map((m) => m.handle);
  assert.deepEqual(workerHandles, [
    'value-cutline',
    'arch-seams',
    'api-builder',
    'ui-builder',
    'sec-pass',
  ]);
  assert.ok(PERSONA_PIPELINE_PRIORITY.neckbeard < PERSONA_PIPELINE_PRIORITY.hipster);
  assert.ok(PERSONA_PIPELINE_PRIORITY.hipster < PERSONA_PIPELINE_PRIORITY.edgelord);

  const firstVerifierIdx = nonMonitor.findIndex((m) => m.kind === 'verifier');
  const lastBuilderIdx = nonMonitor.findIndex((m) => m.handle === 'ui-builder');
  assert.ok(firstVerifierIdx > lastBuilderIdx, 'all read-only verifiers must stage after builders');
  assert.ok(
    nonMonitor.some((m) => m.kind === 'verifier' && m.handle === 'hipster-verifier'),
    'hipster-verifier must be staged in verification wave'
  );

  // Lazy-loading check: every non-monitor worker/verifier mounts strictly <= 1 owning persona
  for (const m of nonMonitor) {
    assert.ok(
      m.activePersonas.length <= 1,
      `member ${m.handle} greedily mounted multiple personas: ${JSON.stringify(m.activePersonas)}`
    );
  }
});
