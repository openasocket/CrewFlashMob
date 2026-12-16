'use strict';
/**
 * HARD RELEASE GATE: Pipeline-Priority Agent & Coordinator Ordering Gate
 * (`npm run test:agent-ordering`, required by `npm run test:release` and CI).
 *
 * Guarantees CrewFlashMob NEVER regresses on coordinator / decomposer / builder /
 * verifier ordering:
 *   1. Canonical `pipelinePriority` order holds:
 *      headhoncho (10) < rainmaker (20) < propellerhead (30) < neckbeard (40)
 *      < hipster (50) < edgelord (60) < tinfoil (200) < cipherpunk (210).
 *   2. Greenfield, full-application, compliance, and scope-trap prompts across
 *      `lean`, `guided`, and `strict` weights ALWAYS route to `crew-rainmaker-gated`
 *      with `headhoncho` -> `rainmaker` -> `propellerhead` -> builders -> verifiers
 *      and NEVER lead decomposition with `edgelord`, `tinfoil`, or `redline`.
 *   3. Funnel Stage 1 (subsystem readers / decomposition) uses `propellerhead` first,
 *      Stage 3 adversarial verifiers run strictly last, and coordinators never mount
 *      `edgelord` as a coordinator persona.
 *   4. Coordinator skills (`skills/crew/SKILL.md`, `skills/crew-plan/SKILL.md`,
 *      `skills/crew-flashmob/SKILL.md`), guided E2E prompt templates
 *      (`lib/agent-runner.js`), and `AGENTS.md` enforce pipeline-priority ordering.
 *   5. CLI `crew-flashmob route` (JSON + human, even under 8 KiB stress cap) ALWAYS
 *      emits `recommendedLead` and `stageOrder` so coordinators never fall back to
 *      spawning `recommendedVerifiers[0]` first.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PERSONA_PIPELINE_PRIORITY,
  FORBIDDEN_INITIAL_DECOMPOSERS,
  validateAgentStageOrder,
} = require('../lib/roster');
const {
  MAX_POLICY_ROUTER_OUTPUT_BYTES,
  routeTaskTopology,
  capPolicyRouteOutput,
} = require('../lib/policy-router');
const { appendBoardPost } = require('../lib/flashmob');
const { runStage0Index, planStage1SubsystemWaves, planStage3VerifierWave } = require('../lib/funnel-audit');
const { planFullCrewAudit } = require('../lib/report-aggregate');
const { buildE2ePrompt } = require('../lib/agent-runner');
const { runCli } = require('../bin/crew-flashmob');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempWorkspace(prefix = 'cfm-order-gate-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(dir, 'crew-cfg');
  const env = { ...process.env, HOME: dir, CREW_CONFIG_DIR: cfgDir };
  return { dir, cfgDir, env };
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

test('AGENT ORDERING GATE 1: canonical pipelinePriority hierarchy & fail-closed stage-order validator reject every inverted ordering', () => {
  // Exact Crew Universe priority ordering
  assert.equal(PERSONA_PIPELINE_PRIORITY.headhoncho, 10);
  assert.equal(PERSONA_PIPELINE_PRIORITY.rainmaker, 20);
  assert.equal(PERSONA_PIPELINE_PRIORITY.propellerhead, 30);
  assert.equal(PERSONA_PIPELINE_PRIORITY.neckbeard, 40);
  assert.equal(PERSONA_PIPELINE_PRIORITY.hipster, 50);
  assert.equal(PERSONA_PIPELINE_PRIORITY.edgelord, 60);
  assert.equal(PERSONA_PIPELINE_PRIORITY.tinfoil, 200);
  assert.equal(PERSONA_PIPELINE_PRIORITY.cipherpunk, 210);

  assert.ok(PERSONA_PIPELINE_PRIORITY.headhoncho < PERSONA_PIPELINE_PRIORITY.rainmaker);
  assert.ok(PERSONA_PIPELINE_PRIORITY.rainmaker < PERSONA_PIPELINE_PRIORITY.propellerhead);
  assert.ok(PERSONA_PIPELINE_PRIORITY.propellerhead < PERSONA_PIPELINE_PRIORITY.neckbeard);
  assert.ok(PERSONA_PIPELINE_PRIORITY.neckbeard < PERSONA_PIPELINE_PRIORITY.hipster);
  assert.ok(PERSONA_PIPELINE_PRIORITY.hipster < PERSONA_PIPELINE_PRIORITY.edgelord);

  assert.ok(FORBIDDEN_INITIAL_DECOMPOSERS.includes('edgelord'));
  assert.ok(FORBIDDEN_INITIAL_DECOMPOSERS.includes('tinfoil'));
  assert.ok(FORBIDDEN_INITIAL_DECOMPOSERS.includes('redline'));

  // Valid greenfield build order passes
  const good = validateAgentStageOrder(
    ['headhoncho', 'rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord-redteam', 'hipster-verifier'],
    { requireCoordinatorFirst: true, requireRainmaker: true, isBuildTask: true }
  );
  assert.equal(good.ok, true, `unexpected violations: ${good.violations.join('; ')}`);

  // Bad 1: EdgeLord loaded first!
  const badEdgelordFirst = validateAgentStageOrder(['edgelord', 'propellerhead', 'neckbeard'], {
    requireCoordinatorFirst: true,
    isBuildTask: true,
  });
  assert.equal(badEdgelordFirst.ok, false);
  assert.ok(badEdgelordFirst.violations.some((v) => /headhoncho|edgelord/i.test(v)));

  // Bad 2: HeadHoncho followed immediately by EdgeLord as first decomposer
  const badEdgelordSecond = validateAgentStageOrder(['headhoncho', 'edgelord-redteam', 'neckbeard'], {
    requireCoordinatorFirst: true,
    isBuildTask: true,
  });
  assert.equal(badEdgelordSecond.ok, false);
  assert.ok(badEdgelordSecond.violations.some((v) => /initial worker\/decomposer|verifier/i.test(v)));

  // Bad 3: PropellerHead before RainMaker on a rainmaker-gated build
  const badPhBeforeRm = validateAgentStageOrder(['headhoncho', 'propellerhead', 'rainmaker', 'neckbeard'], {
    requireCoordinatorFirst: true,
    requireRainmaker: true,
    isBuildTask: true,
  });
  assert.equal(badPhBeforeRm.ok, false);
  assert.ok(badPhBeforeRm.violations.some((v) => /rainmaker.*must precede propellerhead/i.test(v)));

  // Bad 4: Verifier before builder on a build task
  const badVerifierBeforeBuilder = validateAgentStageOrder(
    ['headhoncho', 'rainmaker', 'propellerhead', 'edgelord-redteam', 'neckbeard'],
    { requireCoordinatorFirst: true, requireRainmaker: true, isBuildTask: true }
  );
  assert.equal(badVerifierBeforeBuilder.ok, false);
  assert.ok(badVerifierBeforeBuilder.violations.some((v) => /must appear after builder/i.test(v)));

  // Bad 5: RainMaker missing when required
  const badMissingRm = validateAgentStageOrder(['headhoncho', 'propellerhead', 'neckbeard'], {
    requireCoordinatorFirst: true,
    requireRainmaker: true,
    isBuildTask: true,
  });
  assert.equal(badMissingRm.ok, false);
  assert.ok(badMissingRm.violations.some((v) => /must include rainmaker/i.test(v)));
});

test('AGENT ORDERING GATE 2: exhaustive prompt matrix across lean, guided, and strict weights NEVER leads with EdgeLord and routes greenfield apps to HeadHoncho -> RainMaker -> PropellerHead', () => {
  const { dir, env } = makeTempWorkspace('cfm-order-matrix-');
  try {
    writeRel(dir, 'README.md', '# Workspace\n');
    writeRel(dir, 'src/auth/login.js', 'exports.login = (u) => Boolean(u);\n');
    writeRel(dir, 'src/ui/App.tsx', 'export function App() { return null; }\n');
    writeRel(dir, 'src/patients/export.js', 'exports.exportPatients = () => [];\n');
    writeRel(dir, 'src/audit/redactor.js', 'exports.redactPhi = (v) => String(v || "");\n');
    writeRel(dir, 'src/api/routes.js', 'exports.routes = () => true;\n');

    const scenarios = [
      {
        label: 'greenfield web app w/ auth & XSS',
        taskType: 'feature',
        promptText: 'Build an entire web application from scratch with authenticated session login, billing, dashboard UI, and XSS/CSRF guards.',
        expectTopology: 'crew-rainmaker-gated',
        expectFirstDecomposer: 'rainmaker',
        isBuild: true,
      },
      {
        label: 'greenfield full-stack SaaS app',
        taskType: 'feature',
        promptText: 'Design and build a full-stack SaaS app for incident response with role-based access control.',
        expectTopology: 'crew-rainmaker-gated',
        expectFirstDecomposer: 'rainmaker',
        isBuild: true,
      },
      {
        label: 'greenfield desktop app from scratch',
        taskType: 'feature',
        promptText: 'Create a new desktop app from scratch for local note sync with end-to-end encryption.',
        expectTopology: 'crew-rainmaker-gated',
        expectFirstDecomposer: 'rainmaker',
        isBuild: true,
      },
      {
        label: 'HIPAA compliance feature',
        taskType: 'feature',
        promptText: 'Add HIPAA audit log redaction across patient export endpoints.',
        expectTopology: 'crew-rainmaker-gated',
        expectFirstDecomposer: 'rainmaker',
        isBuild: true,
      },
      {
        label: 'multi-subsystem refactor',
        taskType: 'refactor',
        files: ['src/auth/login.js', 'src/ui/App.tsx'],
        promptText: 'Refactor session token handoff between auth and UI.',
        expectFirstDecomposer: 'propellerhead',
        isBuild: true,
      },
      {
        label: 'isolated small bugfix',
        taskType: 'bugfix',
        files: ['src/auth/login.js'],
        promptText: 'Fix null user check in login helper.',
        isBuild: true,
      },
      {
        label: 'full repository audit',
        taskType: 'audit',
        promptText: 'Run a full-repo read-only security and architecture audit.',
        expectFirstDecomposer: 'propellerhead',
        isBuild: false,
      },
      {
        label: 'PR security review (multi-subsystem)',
        taskType: 'pr-review',
        files: ['src/auth/login.js', 'src/ui/App.tsx'],
        promptText: 'Review PR changes for XSS and authenticated session regressions.',
        expectFirstDecomposer: 'propellerhead',
        isBuild: false,
      },
    ];

    for (const weight of ['lean', 'guided', 'strict']) {
      for (const sc of scenarios) {
        const res = routeTaskTopology({
          cwd: dir,
          taskType: sc.taskType,
          files: sc.files,
          promptText: sc.promptText,
          promptWeight: weight,
          model: 'claude-sonnet-4-6',
          harness: 'claude',
          env,
        });

        assert.ok(res.recommendedLead, `[${weight}/${sc.label}] missing recommendedLead`);
        assert.ok(Array.isArray(res.stageOrder) && res.stageOrder.length >= 2, `[${weight}/${sc.label}] missing stageOrder`);
        assert.equal(res.recommendedLead.coordinator, 'headhoncho', `[${weight}/${sc.label}] coordinator must be headhoncho`);
        assert.equal(res.stageOrder[0], 'headhoncho', `[${weight}/${sc.label}] stageOrder[0] must be headhoncho`);
        assert.equal(
          FORBIDDEN_INITIAL_DECOMPOSERS.includes(res.recommendedLead.firstDecomposer),
          false,
          `[${weight}/${sc.label}] forbidden initial decomposer: ${res.recommendedLead.firstDecomposer}`
        );
        assert.ok(
          ['headhoncho', 'rainmaker', 'propellerhead'].includes(res.recommendedLead.firstDecomposer),
          `[${weight}/${sc.label}] firstDecomposer must be headhoncho/rainmaker/propellerhead, got ${res.recommendedLead.firstDecomposer}`
        );
        if (sc.expectTopology) {
          assert.equal(res.recommendedTopology, sc.expectTopology, `[${weight}/${sc.label}] wrong topology`);
        }
        if (res.recommendedTopology === 'crew-rainmaker-gated') {
          assert.equal(
            res.recommendedLead.firstDecomposer,
            'rainmaker',
            `[${weight}/${sc.label}] crew-rainmaker-gated MUST lead decomposition with rainmaker`
          );
          assert.equal(res.recommendedLead.architectureDecomposer, 'propellerhead');
        } else if (sc.expectFirstDecomposer) {
          assert.equal(
            res.recommendedLead.firstDecomposer,
            sc.expectFirstDecomposer,
            `[${weight}/${sc.label}] expected firstDecomposer=${sc.expectFirstDecomposer}, got ${res.recommendedLead.firstDecomposer}`
          );
        }

        const check = validateAgentStageOrder(res.stageOrder, {
          requireCoordinatorFirst: true,
          requireRainmaker: res.recommendedTopology === 'crew-rainmaker-gated',
          isBuildTask: sc.isBuild,
        });
        assert.equal(
          check.ok,
          true,
          `[${weight}/${sc.label}] stageOrder violated ordering gate: ${check.violations.join('; ')} (stageOrder=${JSON.stringify(res.stageOrder)})`
        );
      }
    }

    // Small <= 4-file regulated repo caps from crew-rainmaker-gated to flashmob-lean while STILL upholding canonical stage ordering
    const { dir: smallRegDir, env: smallRegEnv } = makeTempWorkspace('cfm-order-small-reg-');
    try {
      writeRel(smallRegDir, 'export-service.mjs', 'export function exportBundle() { return {}; }\n');
      writeRel(smallRegDir, 'server.mjs', 'export function start() { return true; }\n');
      const smallReg = routeTaskTopology({
        cwd: smallRegDir,
        taskType: 'feature',
        promptText: 'Add CMMC/HIPAA PHI redaction and audit log controls to export-service.mjs.',
        model: 'claude-sonnet-4-6',
        harness: 'claude',
        env: smallRegEnv,
      });
      assert.equal(smallReg.recommendedTopology, 'flashmob-lean');
      assert.equal(smallReg.recommendedLead.coordinator, 'headhoncho');
      assert.equal(FORBIDDEN_INITIAL_DECOMPOSERS.includes(smallReg.recommendedLead.firstDecomposer), false);
      const smallCheck = validateAgentStageOrder(smallReg.stageOrder, {
        requireCoordinatorFirst: true,
        requireRainmaker: false,
        isBuildTask: true,
      });
      assert.equal(smallCheck.ok, true, `small regulated stageOrder violated ordering gate: ${smallCheck.violations.join('; ')}`);
    } finally {
      fs.rmSync(smallRegDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGENT ORDERING GATE 3: Funnel Stage 1 uses PropellerHead (never EdgeLord), Stage 3 verifiers run last, and audit coordinators never mount EdgeLord', () => {
  const { dir, env } = makeTempWorkspace('cfm-order-funnel-');
  try {
    writeRel(dir, 'src/api/server.js', 'exports.start = () => true;\n');
    writeRel(dir, 'src/auth/jwt.js', 'exports.verify = (t) => Boolean(t);\n');
    writeRel(dir, 'src/db/pool.js', 'exports.query = (sql) => sql;\n');

    const stage0 = runStage0Index(dir, { name: 'order-audit', target: ['.'] });
    const stage1 = planStage1SubsystemWaves(stage0, null, {
      name: 'order-audit',
      host: 'claude',
      cwd: dir,
      writeArtifacts: false,
      env,
    });
    assert.ok(stage1.waves.length >= 1);
    assert.equal(
      stage1.coordinatorActivePersonas.includes('edgelord'),
      false,
      'Stage 1 coordinator must NEVER mount edgelord'
    );
    for (const w of stage1.waves) {
      for (const m of w.members) {
        if (m.kind === 'worker') {
          assert.equal(
            m.personaId,
            'propellerhead',
            `Funnel Stage 1 subsystem decomposition/reader must use propellerhead, got ${m.personaId}`
          );
        }
      }
    }

    const stage2BoardRel = '.crew/flashmob/order-audit-s2-w1/board.md';
    let s2Board = appendBoardPost('', 'order-audit-s2-w1', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit audit');
    s2Board = appendBoardPost(
      s2Board,
      'order-audit-s2-w1',
      2,
      'tinfoil-audit',
      'coordinator',
      'FINDING | severity=high | bucket=security | likelihood=high | impact=high | risk=breach | title=Missing JWT expiry check | location=src/auth/jwt.js:1 | evidence=verify ignores exp claim | recommendation=enforce exp validation'
    );
    writeRel(dir, stage2BoardRel, s2Board);

    const stage3 = planStage3VerifierWave([stage2BoardRel], {
      name: 'order-audit',
      host: 'claude',
      cwd: dir,
      writeArtifacts: false,
      env,
    });
    assert.ok(stage3.waves.length === 1);
    assert.equal(stage3.waves[0].stage, 3);
    assert.equal(stage3.waves[0].coordinatorActivePersonas.includes('edgelord'), false);

    const flatAudit = planFullCrewAudit({
      name: 'flat-order-check',
      host: 'claude',
      cwd: dir,
      personas: ['rainmaker', 'propellerhead', 'neckbeard', 'edgelord'],
      env,
    });
    for (const w of flatAudit.waves) {
      assert.equal(
        (w.coordinatorActivePersonas || []).includes('edgelord'),
        false,
        'audit-plan coordinator must NEVER mount edgelord'
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGENT ORDERING GATE 4: Coordinator SKILL.md files, guided E2E prompt builder, and AGENTS.md enforce pipeline-priority ordering', () => {
  const skillFiles = [
    path.join(REPO_ROOT, 'skills', 'crew', 'SKILL.md'),
    path.join(REPO_ROOT, 'skills', 'crew-plan', 'SKILL.md'),
    path.join(REPO_ROOT, 'skills', 'crew-flashmob', 'SKILL.md'),
  ];
  for (const file of skillFiles) {
    const body = fs.readFileSync(file, 'utf8');
    assert.match(body, /HeadHoncho/i, `${path.basename(path.dirname(file))}/SKILL.md must name HeadHoncho coordinator`);
    assert.match(body, /RainMaker/i, `${path.basename(path.dirname(file))}/SKILL.md must name RainMaker`);
    assert.match(body, /PropellerHead/i, `${path.basename(path.dirname(file))}/SKILL.md must name PropellerHead`);
    assert.match(
      body,
      /never.*edgelord|edgelord.*never/is,
      `${path.basename(path.dirname(file))}/SKILL.md must explicitly forbid leading decomposition with EdgeLord`
    );
  }

  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /test:agent-ordering/, 'AGENTS.md must document the hard test:agent-ordering release gate');
  assert.match(agentsMd, /HeadHoncho.*RainMaker.*PropellerHead/s, 'AGENTS.md must codify pipeline-priority lead order');

  // Verify guided prompt template in lib/agent-runner.js enforces lead order (not just strict mode!)
  const { dir } = makeTempWorkspace('cfm-order-prompt-');
  try {
    const promptPath = writeRel(dir, 'PROMPT.md', '```text\nBuild a web application with auth and dashboard.\n```\n');
    const guidedPrompt = buildE2ePrompt(
      { promptPath, meta: { slug: 'demo-web-app' } },
      'claude',
      dir,
      { promptWeight: 'guided', topology: 'flashmob-guided' }
    );
    assert.match(guidedPrompt, /HeadHoncho coordinates.*RainMaker.*PropellerHead/i);
    assert.match(guidedPrompt, /never lead initial decomposition with EdgeLord/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGENT ORDERING GATE 5: CLI crew-flashmob route preserves recommendedLead & stageOrder in JSON, human output, and tight <= 8 KiB byte-capped payloads', () => {
  const { dir, env } = makeTempWorkspace('cfm-order-cli-');
  try {
    writeRel(dir, 'README.md', '# Greenfield\n');
    const promptText = 'Build an entire web application from scratch with user auth, billing, and dashboard UI.';

    const jsonRes = runCli(
      ['route', '--task-type', 'feature', '--prompt', promptText, '--cwd', dir, '--json'],
      { cwd: dir, env }
    );
    assert.equal(jsonRes.ok, true);
    assert.ok(Buffer.byteLength(jsonRes.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
    const data = JSON.parse(jsonRes.stdout);
    assert.equal(data.recommendedLead.coordinator, 'headhoncho');
    assert.equal(data.recommendedLead.firstDecomposer, 'rainmaker');
    assert.equal(data.stageOrder[0], 'headhoncho');
    assert.equal(data.stageOrder[1], 'rainmaker');
    assert.equal(data.stageOrder[2], 'propellerhead');

    // Even under extreme capPolicyRouteOutput compression (1024 B), recommendedLead + stageOrder MUST survive!
    const tight = capPolicyRouteOutput(data, 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(tight), 'utf8') <= 1024);
    assert.equal(tight.recommendedLead.firstDecomposer, 'rainmaker');
    assert.equal(tight.stageOrder[0], 'headhoncho');
    assert.equal(tight.stageOrder[1], 'rainmaker');

    const humanRes = runCli(
      ['route', '--task-type', 'feature', '--prompt', promptText, '--cwd', dir],
      { cwd: dir, env }
    );
    assert.equal(humanRes.ok, true);
    assert.match(humanRes.stdout, /Lead & Order\s*:/);
    assert.match(humanRes.stdout, /stageOrder=headhoncho -> rainmaker -> propellerhead/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
