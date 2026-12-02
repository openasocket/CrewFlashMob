'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SESSION_VERSION,
  FlashmobError,
  planFlashmob,
  parseBoard,
  appendBoardPost,
} = require('../lib/flashmob');
const { runCli } = require('../bin/crew-flashmob');

function makeSlice(id, lane, owns, writes) {
  return {
    id,
    lane,
    summary: `Work ${id}`,
    owns: Array.isArray(owns) ? owns : [owns],
    writes,
    doneWhen: 'The check exits 0',
  };
}

test('Antigravity plan maps writers to self, readers/verifiers to research, and never creates custom agents', () => {
  const plan = planFlashmob({
    name: 'date-utils',
    host: 'antigravity',
    slices: [
      makeSlice('date-tests', 'implement', 'src/utils/date.test.ts', true),
      makeSlice('threat-check', 'audit', 'src/utils/date.ts', true),
    ],
  });

  assert.equal(plan.coordinatorDoesTheWork, false);
  assert.equal(plan.separateWorkingCopies, false);
  assert.match(plan.hostRule, /built-in self helper/);
  assert.match(plan.hostRule, /Do not create a custom agent/);

  const writer = plan.members.find((m) => m.handle === 'date-tests');
  assert.equal(writer.personaId, 'neckbeard');
  assert.equal(writer.skill, 'neckbeard');
  assert.equal(writer.writes, true);
  assert.equal(writer.spawn, 'self');
  assert.equal(writer.ephemeral, false);

  const auditor = plan.members.find((m) => m.handle === 'threat-check');
  assert.equal(auditor.personaId, 'edgelord');
  assert.equal(auditor.skill, 'edgelord-redteam');
  assert.equal(auditor.writes, false);
  assert.equal(auditor.writesForcedOff, true);
  assert.equal(auditor.spawn, 'research');

  const verifier = plan.members.find((m) => m.kind === 'verifier');
  assert.equal(verifier.handle, 'neckbeard-reviewer');
  assert.equal(verifier.skill, 'neckbeard-review');
  assert.match(verifier.brief, /Read the neckbeard-review skill/);
  assert.equal(verifier.writes, false);
  assert.equal(verifier.spawn, 'research');
  assert.deepEqual(verifier.checks, ['date-tests']);

  const monitor = plan.members.find((m) => m.kind === 'monitor');
  assert.equal(monitor.handle, 'monitor');
  assert.equal(monitor.spawn, 'coordinator');

  const parsed = parseBoard(plan.board);
  assert.equal(parsed.flashmob, 'date-utils');
  assert.equal(parsed.posts.length, 4);
});

test('overlapping writer paths (including ASCII case-insensitive parent/child) fail closed', () => {
  assert.throws(
    () =>
      planFlashmob({
        name: 'overlap-case',
        host: 'claude',
        slices: [
          makeSlice('slice-a', 'implement', 'src/Utils', true),
          makeSlice('slice-b', 'implement', 'src/utils/date.ts', true),
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'Overlap'
  );
});

test('multiple disjoint writers set separateWorkingCopies=true and populate mustNotTouch fences', () => {
  const plan = planFlashmob({
    name: 'multi-writer',
    host: 'codex',
    slices: [
      makeSlice('api-fix', 'implement', 'src/api.ts', true),
      makeSlice('ui-polish', 'experience', 'src/ui.tsx', true),
    ],
  });
  assert.equal(plan.separateWorkingCopies, true);
  assert.match(plan.hostRule, /built-in worker helper/);
  assert.match(plan.hostRule, /built-in explorer helper \(lighter subagent model, low reasoning effort\)/);
  const api = plan.members.find((m) => m.handle === 'api-fix');
  const ui = plan.members.find((m) => m.handle === 'ui-polish');
  assert.equal(api.spawn, 'worker');
  assert.equal(ui.spawn, 'worker');
  assert.deepEqual(api.mustNotTouch, ['src/ui.tsx']);
  assert.deepEqual(ui.mustNotTouch, ['src/api.ts']);
  const verifiers = plan.members.filter((m) => m.kind === 'verifier');
  assert.deepEqual(
    verifiers.map((m) => [m.handle, m.skill, m.spawn]),
    [
      ['neckbeard-reviewer', 'neckbeard-review', 'explorer'],
      ['hipster-verifier', 'hipster-verify', 'explorer'],
    ]
  );
});

test('session persona validates basis (excluding headhoncho), assigns 0.0.0-session, and generates card', () => {
  const plan = planFlashmob({
    name: 'custom-card',
    host: 'grok',
    slices: [
      {
        id: 'sql-tuning',
        persona: { id: 'sql-tuning', name: 'SQL Tuner', basis: 'neckbeard', role: 'implement' },
        summary: 'Optimize slow query index',
        owns: ['db/indexes.sql'],
        writes: true,
        doneWhen: 'EXPLAIN shows index scan',
      },
    ],
  });
  const member = plan.members.find((m) => m.handle === 'sql-tuning');
  assert.equal(member.ephemeral, true);
  assert.equal(member.version, SESSION_VERSION);
  assert.equal(member.spawn, 'self');
  assert.match(member.sessionCard, /this flashmob only/);
  const verifier = plan.members.find((m) => m.kind === 'verifier');
  assert.equal(verifier.handle, 'neckbeard-reviewer');
  assert.equal(verifier.skill, 'neckbeard-review');

  assert.throws(
    () =>
      planFlashmob({
        name: 'bad-basis',
        host: 'crew',
        slices: [
          {
            id: 'chief',
            persona: { id: 'chief', name: 'Chief', basis: 'headhoncho', role: 'implement' },
            summary: 'Invalid basis',
            owns: ['a.ts'],
            writes: true,
            doneWhen: 'done',
          },
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'SessionBasis'
  );
});

test('verifiers group 1 per 4 slices by checker handle and load real checker skill', () => {
  const slices = [1, 2, 3, 4, 5].map((i) => makeSlice(`slice-${i}`, 'implement', `src/f${i}.ts`, true));
  const plan = planFlashmob({ name: 'five-slices', host: 'cursor', slices });
  const verifiers = plan.members.filter((m) => m.kind === 'verifier');
  assert.equal(verifiers.length, 2);
  assert.equal(verifiers[0].handle, 'neckbeard-reviewer');
  assert.equal(verifiers[0].skill, 'neckbeard-review');
  assert.equal(verifiers[0].checks.length, 4);
  assert.equal(verifiers[1].handle, 'neckbeard-reviewer-2');
  assert.equal(verifiers[1].skill, 'neckbeard-review');
  assert.equal(verifiers[1].checks.length, 1);
  assert.equal(verifiers[0].spawn, 'persona-skill');

  const narrativeSlices = [1, 2, 3, 4, 5].map((i) => makeSlice(`fix-${i}`, 'narrative', `docs/n${i}.md`, true));
  const narrativePlan = planFlashmob({ name: 'five-narrative', host: 'cursor', slices: narrativeSlices });
  const narrativeVerifiers = narrativePlan.members.filter((m) => m.kind === 'verifier');
  assert.equal(narrativeVerifiers.length, 2);
  assert.equal(narrativeVerifiers[0].personaId, 'storyteller');
  assert.equal(narrativeVerifiers[0].handle, 'storyteller-auditor');
  assert.equal(narrativeVerifiers[0].skill, 'storyteller');
  assert.equal(narrativeVerifiers[0].checks.length, 4);
  assert.equal(narrativeVerifiers[1].handle, 'storyteller-auditor-2');
  assert.equal(narrativeVerifiers[1].skill, 'storyteller');
  assert.deepEqual(narrativeVerifiers[1].checks, ['fix-5']);
});

test('S2 parity: each lane keeps its checker handle vs real installed skill and Codex maps worker/explorer', () => {
  const plan = planFlashmob({
    name: 'date-utils',
    host: 'codex',
    slices: [
      makeSlice('api', 'implement', 'src/api.rs', true),
      makeSlice('copy', 'narrative', 'docs/api.md', true),
      makeSlice('screen', 'experience', 'src/ui/screen.tsx', true),
      makeSlice('launch', 'growth', 'docs/launch.md', true),
      makeSlice('quota', 'sales', 'docs/quota.md', true),
      makeSlice('help', 'support', 'docs/help.md', true),
    ],
  });

  const checkerForWorker = (worker) =>
    plan.members.find((m) => m.kind === 'verifier' && m.checks.includes(worker));

  assert.equal(checkerForWorker('api').handle, 'neckbeard-reviewer');
  assert.equal(checkerForWorker('api').skill, 'neckbeard-review');
  assert.equal(checkerForWorker('copy').handle, 'storyteller-auditor');
  assert.equal(checkerForWorker('copy').skill, 'storyteller');
  assert.equal(checkerForWorker('screen').handle, 'hipster-verifier');
  assert.equal(checkerForWorker('screen').skill, 'hipster-verify');
  assert.equal(checkerForWorker('launch').handle, 'cloutchaser-reviewer');
  assert.equal(checkerForWorker('launch').skill, 'cloutchaser');
  assert.equal(checkerForWorker('quota').handle, 'dealmaker-reviewer');
  assert.equal(checkerForWorker('quota').skill, 'dealmaker');
  assert.equal(checkerForWorker('help').handle, 'userchamp-triage');
  assert.equal(checkerForWorker('help').skill, 'userchamp-triage');

  const verifiers = plan.members.filter((m) => m.kind === 'verifier');
  const workers = plan.members.filter((m) => m.kind === 'worker');
  assert.equal(verifiers.length, 6);
  assert.ok(workers.every((m) => m.spawn === 'worker'));
  assert.ok(verifiers.every((m) => m.spawn === 'explorer'));
  assert.match(plan.hostRule, /built-in worker helper/);
  assert.match(plan.hostRule, /built-in explorer helper/);
  assert.match(plan.hostRule, /lighter subagent model, low reasoning effort/);
  for (const v of verifiers) {
    assert.ok(v.brief.includes(`Read the ${v.skill} skill and follow it.`));
  }
});

test('S2 parity: policy lane uses redline-review, persona-prefixed slices are allowed, and checker handles remain reserved', () => {
  const plan = planFlashmob({
    name: 'date-utils',
    host: 'codex',
    slices: [
      makeSlice('policy-check', 'policy', 'docs/privacy.md', false),
      makeSlice('infrasmith-ci', 'infra', '.github/workflows/ci.yml', true),
      makeSlice('storyteller-docs', 'narrative', 'docs/launch.md', true),
      makeSlice('measureup-kpi', 'metrics', 'src/metrics.ts', true),
    ],
  });

  const policy = plan.members.find((m) => m.handle === 'policy-check');
  assert.equal(policy.skill, 'redline-review');
  assert.equal(policy.spawn, 'explorer');
  assert.equal(policy.writes, false);

  const infraVerifier = plan.members.find((m) => m.handle === 'infrasmith-auditor');
  assert.equal(infraVerifier.skill, 'infrasmith');
  const storytellerVerifier = plan.members.find((m) => m.handle === 'storyteller-auditor');
  assert.equal(storytellerVerifier.skill, 'storyteller');
  const metricsVerifier = plan.members.find((m) => m.handle === 'measureup-auditor');
  assert.equal(metricsVerifier.skill, 'measureup');

  for (const reservedId of ['neckbeard-reviewer', 'storyteller-auditor', 'redline-auditor-2']) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'reserved-check',
          host: 'codex',
          slices: [makeSlice(reservedId, 'implement', 'src/a.ts', true)],
        }),
      (err) => err instanceof FlashmobError && err.code === 'ReservedHandle'
    );
  }
});

test('board codec enforces idempotent replay, rejects conflicts, gaps, marker injection, and half-open boards', () => {
  const b1 = appendBoardPost('', 'demo-mob', 1, 'coordinator', 'all', 'Roster: @worker-a implement');
  const b1Replay = appendBoardPost(b1, 'demo-mob', 1, 'coordinator', 'all', 'Roster: @worker-a implement');
  assert.equal(b1Replay, b1);

  assert.throws(
    () => appendBoardPost(b1, 'demo-mob', 1, 'coordinator', 'all', 'Different body'),
    (err) => err instanceof FlashmobError && err.code === 'PostExists'
  );
  assert.throws(
    () => appendBoardPost(b1, 'demo-mob', 3, 'worker-a', 'coordinator', 'Skipped #2'),
    (err) => err instanceof FlashmobError && err.code === 'PostGap'
  );
  assert.throws(
    () => appendBoardPost(b1, 'demo-mob', 2, 'worker-a', 'coordinator', 'Inject <!-- /post -->'),
    (err) => err instanceof FlashmobError && err.code === 'PostShape'
  );
  assert.throws(
    () => parseBoard('<!-- crew-board:v1 flashmob=demo-mob -->\n<!-- post 1 from=coordinator to=all -->\nUnclosed\n'),
    (err) => err instanceof FlashmobError && err.code === 'HalfOpenBoard'
  );
});

test('CLI supports plan, mob plan alias, board post/validate, status, and symlink rejection', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const reqJson = JSON.stringify({
    name: 'cli-check',
    host: 'antigravity',
    slices: [makeSlice('auth-fix', 'implement', 'src/auth.ts', true)],
  });

  const planRes = runCli(['mob', 'plan', '--json'], { readStdin: () => reqJson });
  assert.equal(planRes.ok, true);
  assert.equal(planRes.data.name, 'cli-check');

  const boardPath = path.join(tmp, '.crew', 'flashmob', 'cli-check', 'board.md');
  runCli([
    'board', 'post',
    '--file', boardPath,
    '--flashmob', 'cli-check',
    '--number', '1',
    '--from', 'coordinator',
    '--to', 'all',
    '--body', 'Roster: @auth-fix implement',
  ]);
  const valRes = runCli(['board', 'validate', '--file', boardPath, '--json']);
  assert.equal(valRes.data.postCount, 1);

  const statusRes = runCli(['status', '--json', '--cwd', tmp], { env: { HOME: tmp } });
  assert.equal(statusRes.data.boards.length, 1);
  assert.equal(statusRes.data.boards[0].flashmob, 'cli-check');

  if (process.platform !== 'win32') {
    const outside = path.join(tmp, 'outside.md');
    fs.writeFileSync(outside, 'secret', 'utf8');
    const symBoard = path.join(tmp, 'sym-board.md');
    fs.symlinkSync(outside, symBoard);
    assert.throws(
      () =>
        runCli([
          'board', 'post',
          '--file', symBoard,
          '--flashmob', 'cli-check',
          '--number', '1',
          '--from', 'coordinator',
          '--to', 'all',
          '--body', 'Blocked',
        ]),
      /symlink/i
    );
  }
});

test('runtime harness detector honors precedence, fails closed on bogus CREW_HARNESS, and powers plan auto-host & status', (t) => {
  const { detectRuntimeHarness } = require('../lib/harness');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-harness-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(detectRuntimeHarness({}).host, null);
  assert.equal(detectRuntimeHarness({ CLAUDECODE: '1' }).host, 'claude');
  assert.equal(detectRuntimeHarness({ CODEX_THREAD_ID: 't1' }).host, 'codex');
  assert.equal(detectRuntimeHarness({ GROK_SESSION_ID: 'g1' }).host, 'grok');
  assert.equal(detectRuntimeHarness({ AGY_SESSION_ID: 'a1' }).host, 'antigravity');
  assert.equal(detectRuntimeHarness({ CLAUDECODE: '1', CREW_HARNESS: 'codex' }).host, 'codex');
  assert.throws(() => detectRuntimeHarness({ CREW_HARNESS: 'evil-host' }), /Invalid CREW_HARNESS/);

  // Auto-detect host in `plan` when omitted in JSON
  const noHostReq = JSON.stringify({
    name: 'auto-host',
    slices: [makeSlice('api-tests', 'implement', 'src/api.test.ts', true)],
  });
  const autoPlan = runCli(['plan', '--json'], {
    readStdin: () => noHostReq,
    env: { GROK_SESSION_ID: 's-123' },
  });
  assert.equal(autoPlan.data.host, 'grok');

  // Explicit --host flag overrides env
  const flagPlan = runCli(['plan', '--json', '--host', 'antigravity'], {
    readStdin: () => noHostReq,
    env: { GROK_SESSION_ID: 's-123' },
  });
  assert.equal(flagPlan.data.host, 'antigravity');
  assert.equal(flagPlan.data.members[0].spawn, 'self');

  // Undetected host fails closed cleanly
  assert.throws(
    () => runCli(['plan', '--json'], { readStdin: () => noHostReq, env: {} }),
    /Could not auto-detect flashmob host/
  );

  // `harness` command returns provider policy
  const hRes = runCli(['harness', '--json'], { env: { CODEX_THREAD_ID: 'thr-1' } });
  assert.equal(hRes.data.host, 'codex');
  assert.equal(hRes.data.provider, 'openai');
  assert.equal(hRes.data.verifierSpawn, 'explorer');

  // `status` detects bare Grok dirs (redline) + $CREW_CONFIG_DIR/registry/personas + rejects symlinked descriptors
  fs.mkdirSync(path.join(tmp, '.grok', 'installed-plugins', 'redline'), { recursive: true });
  const regDir = path.join(tmp, '.config', 'crew', 'registry', 'personas');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'custombot.json'), JSON.stringify({ id: 'custombot', handle: 'CustomBot' }), 'utf8');
  if (process.platform !== 'win32') {
    const extJson = path.join(tmp, 'evil.json');
    fs.writeFileSync(extJson, JSON.stringify({ id: 'evilbot', handle: 'EvilBot' }), 'utf8');
    fs.symlinkSync(extJson, path.join(regDir, 'evilbot.json'));
  }

  const stRes = runCli(['status', '--json', '--cwd', tmp], {
    env: { HOME: tmp, USERPROFILE: tmp, CREW_CONFIG_DIR: path.join(tmp, '.config', 'crew'), AGY_SESSION_ID: 'a1' },
  });
  assert.equal(stRes.data.detectedHarness.host, 'antigravity');
  const redline = stRes.data.personas.find((p) => p.id === 'redline');
  assert.ok(redline && redline.harnesses.includes('grok'));
  const custom = stRes.data.personas.find((p) => p.id === 'custombot');
  assert.ok(custom && custom.harnesses.includes('crew-registry'));
  assert.equal(stRes.data.personas.some((p) => p.id === 'evilbot'), false);
});

test('all 4 CrewFlashMob skills set disable-model-invocation: true, <=140B descriptions, and Codex agents/openai.yaml', () => {
  const repoRoot = path.resolve(__dirname, '..');
  for (const slug of ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob']) {
    const skillText = fs.readFileSync(path.join(repoRoot, 'skills', slug, 'SKILL.md'), 'utf8');
    assert.match(skillText, /^disable-model-invocation:\s*true$/m, `${slug} missing disable-model-invocation: true`);
    const descMatch = skillText.match(/^description:\s*(.+)$/m);
    assert.ok(descMatch, `${slug} must have single-line description`);
    assert.ok(Buffer.byteLength(descMatch[1].trim(), 'utf8') <= 140, `${slug} description exceeds 140 bytes`);

    const openAiYaml = fs.readFileSync(path.join(repoRoot, 'skills', slug, 'agents', 'openai.yaml'), 'utf8');
    assert.match(openAiYaml, /allow_implicit_invocation:\s*false/, `${slug} openai.yaml must disable implicit invocation`);
  }
});
