'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SESSION_VERSION,
  CREW_SITE_URL,
  CREW_STAMP_IMAGE_URL,
  BUILT_WITH_CREW_BADGE_MD,
  VALID_HOSTS,
  LANE_SPECS,
  FlashmobError,
  collectFlashmobRequestSkills,
  formatGitTrailer,
  planFlashmob,
  parseBoard,
  appendBoardPost,
} = require('../lib/flashmob');
const { auditBoard, parseRosterFromBoard } = require('../lib/board-audit');
const { planFullCrewAudit } = require('../lib/report-aggregate');
const { detectRuntimeHarness } = require('../lib/harness');
const {
  DARWIN_SYSTEM_SYMLINKS,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');
const {
  MAX_STDIN_BYTES,
  MAX_BOARD_BYTES,
  runCli,
  readStdinBounded,
} = require('../bin/crew-flashmob');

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
  assert.match(plan.hostRule, /built-in explorer helper/);
  assert.match(plan.hostRule, /fork_turns="none"/);
  assert.doesNotMatch(plan.hostRule, /lighter subagent model, low reasoning effort/);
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
  assert.equal(member.spawn, 'general-purpose');
  assert.match(member.sessionCard, /this flashmob only/);
  const verifier = plan.members.find((m) => m.kind === 'verifier');
  assert.equal(verifier.handle, 'neckbeard-reviewer');
  assert.equal(verifier.skill, 'neckbeard-review');
  assert.equal(verifier.spawn, 'explore');

  // Claude and Cursor fall back to `self` for ephemeral session personas and `persona-skill` for official verifiers
  for (const host of ['claude', 'cursor']) {
    const fallbackPlan = planFlashmob({
      name: 'custom-card',
      host,
      slices: [
        {
          id: 'sql-tuning',
          persona: { id: 'sql-tuning', name: 'SQL Tuner v1.2_beta-1', basis: 'neckbeard', role: 'implement' },
          summary: 'Optimize slow query index',
          owns: ['db/indexes.sql'],
          writes: true,
          doneWhen: 'EXPLAIN shows index scan',
        },
      ],
    });
    assert.equal(fallbackPlan.members.find((m) => m.handle === 'sql-tuning').spawn, 'self');
    assert.equal(fallbackPlan.members.find((m) => m.kind === 'verifier').spawn, 'persona-skill');
  }

  for (const badName of ['', '  ', 'SQL  Tuner', '-Tuner', 'Tuner!', 'A'.repeat(65)]) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'bad-display',
          host: 'claude',
          slices: [
            {
              id: 'sql-tuning',
              persona: { id: 'sql-tuning', name: badName, basis: 'neckbeard', role: 'implement' },
              summary: 'Invalid display name',
              owns: ['db/indexes.sql'],
              writes: true,
              doneWhen: 'done',
            },
          ],
        }),
      (err) => err instanceof FlashmobError && err.code === 'SessionName'
    );
  }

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
  assert.match(plan.hostRule, /fork_turns="none"/);
  assert.doesNotMatch(plan.hostRule, /lighter subagent model, low reasoning effort/);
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
      makeSlice('measureup-kpi', 'metrics', 'docs/metrics-kpi.md', true),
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-harness-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(detectRuntimeHarness({}).host, null);
  assert.equal(detectRuntimeHarness({ CLAUDECODE: '1' }).host, 'claude');
  assert.equal(detectRuntimeHarness({ CODEX_THREAD_ID: 't1' }).host, 'codex');
  assert.equal(detectRuntimeHarness({ GROK_SESSION_ID: 'g1' }).host, 'grok');
  assert.equal(detectRuntimeHarness({ AGY_SESSION_ID: 'a1' }).host, 'antigravity');
  assert.equal(detectRuntimeHarness({ ANTIGRAVITY_CONVERSATION_ID: 'c1' }).host, 'antigravity');
  assert.equal(detectRuntimeHarness({ ANTIGRAVITY_AGENT: '1' }).host, 'antigravity');
  assert.equal(detectRuntimeHarness({ AGY_CONFIG_DIR: '/tmp/agy' }).host, 'antigravity');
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

test('gitTrailer and provenanceBadge: constants, single-persona official plans, and formatGitTrailer edge cases', () => {
  assert.equal(CREW_SITE_URL, 'https://thecrewis.here');
  assert.equal(CREW_STAMP_IMAGE_URL, 'https://thecrewis.here/assets/crew/built-with-crew.svg');
  assert.equal(
    BUILT_WITH_CREW_BADGE_MD,
    '[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)'
  );

  // Single official persona with root skill only (no verifier)
  const rainmakerPlan = planFlashmob({
    name: 'roi-check',
    host: 'antigravity',
    slices: [makeSlice('value-pass', 'value', 'docs/spec.md', false)],
  });
  assert.equal(rainmakerPlan.gitTrailer, 'Crew: RainMaker <https://thecrewis.here/rainmaker>');
  assert.equal(rainmakerPlan.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);

  // Single official persona with worker + verifier (same personaId, verifier adds stripped sub-skill)
  const neckbeardPlan = planFlashmob({
    name: 'date-utils',
    host: 'antigravity',
    slices: [makeSlice('date-tests', 'implement', 'src/date.test.ts', true)],
  });
  assert.equal(neckbeardPlan.gitTrailer, 'Crew: NeckBeard (review) <https://thecrewis.here/neckbeard>');
  assert.equal(neckbeardPlan.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);
  assert.equal(neckbeardPlan.gitTrailer.includes('\n'), false);

  // Single official read-only persona with prefixed skill
  const edgelordPlan = planFlashmob({
    name: 'sec-pass',
    host: 'claude',
    slices: [makeSlice('threat-audit', 'audit', 'src/auth.ts', false)],
  });
  assert.equal(edgelordPlan.gitTrailer, 'Crew: EdgeLord (redteam) <https://thecrewis.here/edgelord>');
  assert.equal(edgelordPlan.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);

  // Direct formatGitTrailer: multiple sub-skills deduplicated & sorted, monitor ignored, empty -> null
  assert.equal(
    formatGitTrailer([
      { kind: 'worker', personaId: 'neckbeard', ephemeral: false, skill: 'neckbeard' },
      { kind: 'verifier', personaId: 'neckbeard', ephemeral: false, skill: 'neckbeard-review' },
      { kind: 'verifier', personaId: 'neckbeard', ephemeral: false, skill: 'neckbeard-debug' },
      { kind: 'verifier', personaId: 'neckbeard', ephemeral: false, skill: 'neckbeard-review' },
      { kind: 'monitor', personaId: 'coordinator', ephemeral: false, skill: 'coordinator' },
    ]),
    'Crew: NeckBeard (debug, review) <https://thecrewis.here/neckbeard>'
  );
  assert.equal(formatGitTrailer([]), null);
  assert.equal(
    formatGitTrailer([{ kind: 'monitor', personaId: 'coordinator', ephemeral: false, skill: 'coordinator' }]),
    null
  );
});

test('gitTrailer and provenanceBadge: multi-persona plans (workers + verifiers) use root site URL and lexicographical order', () => {
  const plan = planFlashmob({
    name: 'release-prep',
    host: 'codex',
    slices: [
      makeSlice('docs-copy', 'narrative', 'docs/release.md', true),
      makeSlice('api-fix', 'implement', 'src/api.ts', true),
      makeSlice('ui-polish', 'experience', 'src/ui.tsx', true),
      makeSlice('sec-audit', 'audit', 'src/auth.ts', false),
    ],
  });

  assert.equal(
    plan.gitTrailer,
    'Crew: EdgeLord (redteam), Hipster (verify), NeckBeard (review), StoryTeller <https://thecrewis.here>'
  );
  assert.equal(plan.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);
  assert.equal(plan.gitTrailer.includes('\n'), false);
});

test('gitTrailer and provenanceBadge: session-only plans omit URL and return null provenanceBadge', () => {
  const singleSession = planFlashmob({
    name: 'sql-audit',
    host: 'claude',
    slices: [
      {
        id: 'sql-auditor',
        persona: { id: 'sql-auditor', name: 'SQL Auditor', basis: 'edgelord', role: 'audit' },
        summary: 'Audit query plan regressions',
        owns: ['db/queries.sql'],
        writes: false,
        doneWhen: 'Audit report posted',
      },
    ],
  });

  assert.equal(singleSession.gitTrailer, 'Crew: sql-auditor');
  assert.equal(singleSession.provenanceBadge, null);

  const multiSession = planFlashmob({
    name: 'multi-session-check',
    host: 'antigravity',
    slices: [
      {
        id: 'zeta-review',
        persona: { id: 'zeta-review', name: 'Zeta Review', basis: 'neckbeard', role: 'review' },
        summary: 'Review module Z',
        owns: ['src/z.ts'],
        writes: false,
        doneWhen: 'Notes posted',
      },
      {
        id: 'alpha-audit',
        persona: { id: 'alpha-audit', name: 'Alpha Audit', basis: 'edgelord', role: 'audit' },
        summary: 'Audit module A',
        owns: ['src/a.ts'],
        writes: false,
        doneWhen: 'Notes posted',
      },
    ],
  });

  assert.equal(multiSession.gitTrailer, 'Crew: alpha-audit, zeta-review');
  assert.equal(multiSession.provenanceBadge, null);
});

test('gitTrailer and provenanceBadge: mixed official + session plans include root site URL and badge', () => {
  // Producing session persona gets an official verifier automatically
  const sessionWithVerifier = planFlashmob({
    name: 'sql-tuning',
    host: 'grok',
    slices: [
      {
        id: 'sql-tuning',
        persona: { id: 'sql-tuning', name: 'SQL Tuner', basis: 'neckbeard', role: 'implement' },
        summary: 'Optimize index scans',
        owns: ['db/indexes.sql'],
        writes: true,
        doneWhen: 'EXPLAIN shows index scan',
      },
    ],
  });

  assert.equal(
    sessionWithVerifier.gitTrailer,
    'Crew: NeckBeard (review), sql-tuning <https://thecrewis.here>'
  );
  assert.equal(sessionWithVerifier.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);

  // Official read-only worker + session read-only worker
  const mixedReadOnly = planFlashmob({
    name: 'mixed-check',
    host: 'antigravity',
    slices: [
      makeSlice('value-check', 'value', 'docs/plan.md', false),
      {
        id: 'perf-audit',
        persona: { id: 'perf-audit', name: 'Perf Audit', basis: 'measureup', role: 'audit' },
        summary: 'Inspect latency budget',
        owns: ['src/metrics.ts'],
        writes: false,
        doneWhen: 'Budget verified',
      },
    ],
  });

  assert.equal(mixedReadOnly.gitTrailer, 'Crew: perf-audit, RainMaker <https://thecrewis.here>');
  assert.equal(mixedReadOnly.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);
});

test('CLI plan output includes Git trailer line in human output and gitTrailer/provenanceBadge in JSON output', () => {
  const reqJson = JSON.stringify({
    name: 'cli-trailer',
    host: 'antigravity',
    slices: [
      makeSlice('api-fix', 'implement', 'src/api.ts', true),
      makeSlice('ui-fix', 'experience', 'src/ui.tsx', true),
    ],
  });

  const humanRes = runCli(['plan'], { readStdin: () => reqJson });
  assert.equal(humanRes.ok, true);
  assert.match(
    humanRes.stdout,
    /^Git trailer: Crew: Hipster \(verify\), NeckBeard \(review\) <https:\/\/thecrewis\.here>$/m
  );

  const jsonRes = runCli(['plan', '--json'], { readStdin: () => reqJson });
  assert.equal(jsonRes.ok, true);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.gitTrailer, 'Crew: Hipster (verify), NeckBeard (review) <https://thecrewis.here>');
  assert.equal(parsed.provenanceBadge, BUILT_WITH_CREW_BADGE_MD);
});

test('fs-safe: resolveCrewConfigDir, writeAtomicNoFollow .tmp cleanup on rename failure, and readRegularFileBounded limits', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fs-safe-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(DARWIN_SYSTEM_SYMLINKS.has('/var'), true);
  assert.equal(DARWIN_SYSTEM_SYMLINKS.has('/tmp'), true);
  assert.equal(DARWIN_SYSTEM_SYMLINKS.has('/etc'), true);

  // resolveCrewConfigDir precedence: CREW_CONFIG_DIR > XDG_CONFIG_HOME > HOME / USERPROFILE
  const customCrew = path.join(tmp, 'custom-crew');
  const xdgHome = path.join(tmp, 'xdg');
  const homeDir = path.join(tmp, 'home');
  assert.equal(
    resolveCrewConfigDir({ CREW_CONFIG_DIR: customCrew, XDG_CONFIG_HOME: xdgHome, HOME: homeDir }),
    path.resolve(customCrew)
  );
  assert.equal(
    resolveCrewConfigDir({ XDG_CONFIG_HOME: xdgHome, HOME: homeDir }),
    path.join(path.resolve(xdgHome), 'crew')
  );
  assert.equal(resolveCrewConfigDir({ HOME: homeDir }), path.join(homeDir, '.config', 'crew'));
  assert.equal(resolveCrewConfigDir({ USERPROFILE: homeDir }), path.join(homeDir, '.config', 'crew'));

  // Missing path returns null on assertNotSymlinkIfExists & assertNoSymlinksInTree
  assert.equal(assertNotSymlinkIfExists(path.join(tmp, 'missing.txt'), 'missing'), null);
  assert.equal(assertNoSymlinksInTree(path.join(tmp, 'missing-dir'), 'missing tree'), null);

  // Atomic write creates parent dirs, enforces mode, and leaves zero .tmp files
  const outFile = path.join(tmp, 'nested', 'atomic.txt');
  writeAtomicNoFollow(outFile, 'hello crew\n', 'atomic test', 0o600, tmp);
  assert.equal(readRegularFileBounded(outFile, 64, 'atomic test', tmp), 'hello crew\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.lstatSync(outFile).mode & 0o777, 0o600);
  }
  assert.deepEqual(
    fs.readdirSync(path.dirname(outFile)).filter((name) => name.endsWith('.tmp')),
    []
  );

  // Rename failure (target path is an existing directory) unlinks sibling .tmp file cleanly
  const dirCollision = path.join(tmp, 'collision-dir');
  fs.mkdirSync(dirCollision, { recursive: true });
  assert.throws(() => writeAtomicNoFollow(dirCollision, 'cannot overwrite dir', 'dir collision', 0o600, tmp));
  assert.deepEqual(
    fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp')),
    [],
    'failed atomic write must not leak sibling .tmp files'
  );

  // readRegularFileBounded accepts exact byte boundary and rejects oversized or directory targets
  const exactFile = path.join(tmp, 'exact-16.txt');
  fs.writeFileSync(exactFile, '0123456789abcdef', 'utf8');
  assert.equal(readRegularFileBounded(exactFile, 16, 'exact file', tmp), '0123456789abcdef');
  assert.throws(
    () => readRegularFileBounded(exactFile, 15, 'oversized file', tmp),
    /exceeds 15 byte limit/
  );
  const emptyFile = path.join(tmp, 'empty.txt');
  fs.writeFileSync(emptyFile, '', 'utf8');
  assert.equal(readRegularFileBounded(emptyFile, 0, 'empty file', tmp), '');
  assert.throws(
    () => readRegularFileBounded(exactFile, 0, 'non-empty against 0 limit', tmp),
    /exceeds 0 byte limit/
  );
  assert.throws(
    () => readRegularFileBounded(dirCollision, 1024, 'directory target', tmp),
    /must be a regular file/
  );
});

test('fs-safe: assertNoSymlinksInTree, readRegularFileBounded, and writeAtomicNoFollow fail closed on symlinks', (t) => {
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fs-safe-sym-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const victimFile = path.join(outsideDir, 'victim.txt');
  fs.writeFileSync(victimFile, 'untouched\n', 'utf8');

  // Clean nested directory tree passes assertNoSymlinksInTree
  const treeRoot = path.join(tmp, 'bundle');
  fs.mkdirSync(path.join(treeRoot, 'skills', 'crew'), { recursive: true });
  fs.writeFileSync(path.join(treeRoot, 'skills', 'crew', 'SKILL.md'), '# Crew\n', 'utf8');
  assert.ok(assertNoSymlinksInTree(treeRoot, 'bundle tree').isDirectory());

  // Nested file symlink inside directory tree fails closed immediately
  const nestedFileSym = path.join(treeRoot, 'skills', 'crew', 'sym-file.md');
  fs.symlinkSync(victimFile, nestedFileSym);
  assert.throws(() => assertNoSymlinksInTree(treeRoot, 'bundle tree'), /Refusing nested symlink/);
  fs.unlinkSync(nestedFileSym);

  // Nested subdirectory symlink inside directory tree fails closed immediately
  const nestedDirSym = path.join(treeRoot, 'skills', 'sym-subdir');
  fs.symlinkSync(outsideDir, nestedDirSym);
  assert.throws(() => assertNoSymlinksInTree(treeRoot, 'bundle tree'), /Refusing nested symlink/);
  fs.unlinkSync(nestedDirSym);

  // Dangling nested symlink fails closed via lstatSync (even though existsSync is false)
  const danglingSym = path.join(treeRoot, 'skills', 'dangling');
  fs.symlinkSync(path.join(tmp, 'does-not-exist'), danglingSym);
  assert.throws(() => assertNoSymlinksInTree(treeRoot, 'bundle tree'), /Refusing nested symlink/);
  fs.unlinkSync(danglingSym);

  // Root path itself being a symlink fails closed
  const rootSym = path.join(tmp, 'root-sym');
  fs.symlinkSync(treeRoot, rootSym);
  assert.throws(() => assertNoSymlinksInTree(rootSym, 'root symlink'), /Refusing symlink/);

  // readRegularFileBounded & writeAtomicNoFollow reject leaf and ancestor symlinks
  const leafFileSym = path.join(tmp, 'leaf-sym.txt');
  fs.symlinkSync(victimFile, leafFileSym);
  assert.throws(() => readRegularFileBounded(leafFileSym, 1024, 'leaf symlink', tmp), /Refusing symlink/);
  assert.throws(() => writeAtomicNoFollow(leafFileSym, 'pwned\n', 'leaf symlink', 0o600, tmp), /Refusing symlink/);

  const ancestorSym = path.join(tmp, 'sym-parent');
  fs.symlinkSync(outsideDir, ancestorSym);
  assert.throws(
    () => assertNoAncestorSymlinks(path.join(ancestorSym, 'victim.txt'), 'ancestor symlink', tmp),
    /Refusing symlink/
  );
  assert.throws(
    () => readRegularFileBounded(path.join(ancestorSym, 'victim.txt'), 1024, 'ancestor symlink', tmp),
    /Refusing symlink/
  );
  assert.throws(
    () => writeAtomicNoFollow(path.join(ancestorSym, 'victim.txt'), 'pwned\n', 'ancestor symlink', 0o600, tmp),
    /Refusing symlink/
  );
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'untouched\n');
  assert.deepEqual(
    fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp')),
    []
  );
});

test('parseBoard and board validate reject gaps, duplicates, missing #1, marker injection, and >200 posts, while accepting CRLF boards', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-board-hostile-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const writeAndValidateCli = (name, content) => {
    const filePath = path.join(tmp, `${name}.md`);
    fs.writeFileSync(filePath, content, 'utf8');
    return runCli(['board', 'validate', '--file', filePath, '--json']);
  };

  // 1. Gap (#1, #3)
  const gapBoard = [
    '<!-- crew-board:v1 flashmob=date-utils -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @worker-a implement',
    '<!-- /post -->',
    '<!-- post 3 from=worker-a to=coordinator -->',
    'Skipped #2',
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');
  assert.throws(
    () => parseBoard(gapBoard),
    (err) => err instanceof FlashmobError && err.code === 'PostGap' && err.details.number === 3
  );
  assert.throws(() => writeAndValidateCli('gap', gapBoard), /skips a number/);

  // 2. Duplicate (#1, #1) and backwards (#1, #2, #1)
  const dupBoard = [
    '<!-- crew-board:v1 flashmob=date-utils -->',
    '<!-- post 1 from=coordinator to=all -->',
    'First post',
    '<!-- /post -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Duplicate post',
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');
  assert.throws(
    () => parseBoard(dupBoard),
    (err) => err instanceof FlashmobError && err.code === 'PostExists' && err.details.number === 1
  );
  assert.throws(() => writeAndValidateCli('dup', dupBoard), /already exists/);

  const backwardsBoard = [
    '<!-- crew-board:v1 flashmob=date-utils -->',
    '<!-- post 1 from=coordinator to=all -->',
    'First post',
    '<!-- /post -->',
    '<!-- post 2 from=worker-a to=coordinator -->',
    'Second post',
    '<!-- /post -->',
    '<!-- post 1 from=worker-a to=coordinator -->',
    'Backwards post',
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');
  assert.throws(
    () => parseBoard(backwardsBoard),
    (err) => err instanceof FlashmobError && err.code === 'PostExists' && err.details.number === 1
  );
  assert.throws(() => writeAndValidateCli('backwards', backwardsBoard), /already exists/);

  // 3. Missing #1 (starts at #2)
  const missingOneBoard = [
    '<!-- crew-board:v1 flashmob=date-utils -->',
    '<!-- post 2 from=coordinator to=all -->',
    'Started at two',
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');
  assert.throws(
    () => parseBoard(missingOneBoard),
    (err) => err instanceof FlashmobError && err.code === 'PostGap' && err.details.number === 2
  );
  assert.throws(() => writeAndValidateCli('missing-one', missingOneBoard), /skips a number/);

  // 4. Body with `<!-- injected -->`, empty/whitespace bodies, inline/concatenated close markers, bad numerals, and `from=all`
  const injectedBoard = [
    '<!-- crew-board:v1 flashmob=date-utils -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Clean text <!-- injected --> spoofed marker',
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');
  assert.throws(
    () => parseBoard(injectedBoard),
    (err) => err instanceof FlashmobError && err.code === 'PostShape'
  );
  assert.throws(() => writeAndValidateCli('injected', injectedBoard), /empty or contains a marker/);

  for (const emptyBody of ['', '   ']) {
    const emptyBoard = [
      '<!-- crew-board:v1 flashmob=date-utils -->',
      '<!-- post 1 from=coordinator to=all -->',
      ...(emptyBody ? [emptyBody] : []),
      '<!-- /post -->',
      '<!-- /crew-board -->',
      '',
    ].join('\n');
    assert.throws(
      () => parseBoard(emptyBoard),
      (err) => err instanceof FlashmobError && err.code === 'PostShape'
    );
  }

  for (const malformed of [
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 1 from=coordinator to=all -->\nfoo<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 1 from=coordinator to=all -->\none\n<!-- /post --><!-- post 2 from=coordinator to=all -->\ntwo\n<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 1 from=coordinator to=all -->\none\n<!-- /post --><!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 0 from=coordinator to=all -->\nBody\n<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 01 from=coordinator to=all -->\nBody\n<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post +1 from=coordinator to=all -->\nBody\n<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post  1 from=coordinator to=all -->\nBody\n<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 1\tfrom=coordinator to=all -->\nBody\n<!-- /post -->\n<!-- /crew-board -->\n',
    '<!-- crew-board:v1 flashmob=date-utils -->\n<!-- post 1 from=all to=coordinator -->\nSpoofed broadcast sender\n<!-- /post -->\n<!-- /crew-board -->\n',
  ]) {
    assert.throws(
      () => parseBoard(malformed),
      (err) => err instanceof FlashmobError && err.code === 'HalfOpenBoard'
    );
  }
  assert.throws(
    () => appendBoardPost('', 'date-utils', 1, 'all', 'coordinator', 'Spoofed'),
    (err) => err instanceof FlashmobError && err.code === 'PostShape'
  );
  assert.throws(
    () => appendBoardPost('', 'BAD_SLUG', 1, 'coordinator', 'all', 'Body'),
    (err) => err instanceof FlashmobError && err.code === 'BadName'
  );

  // 5. >200 posts rejected (`TooManyPosts`), exact 200 posts accepted
  const makeBoardWithCount = (count) => {
    const lines = ['<!-- crew-board:v1 flashmob=date-utils -->'];
    for (let n = 1; n <= count; n += 1) {
      lines.push(`<!-- post ${n} from=coordinator to=all -->`, `Post ${n}`, '<!-- /post -->');
    }
    lines.push('<!-- /crew-board -->', '');
    return lines.join('\n');
  };
  const exact200 = makeBoardWithCount(200);
  assert.equal(parseBoard(exact200).posts.length, 200);
  assert.equal(writeAndValidateCli('exact-200', exact200).data.postCount, 200);

  const over200 = makeBoardWithCount(201);
  assert.throws(
    () => parseBoard(over200),
    (err) => err instanceof FlashmobError && err.code === 'TooManyPosts'
  );
  assert.throws(() => writeAndValidateCli('over-200', over200), /too many posts/);

  // 6. Valid Windows CRLF (`\r\n`) and stray CR (`\r`) boards parse and replay to canonical LF
  const lfBoard = appendBoardPost(
    appendBoardPost('', 'date-utils', 1, 'coordinator', 'all', 'Roster: @worker-a implement'),
    'date-utils',
    2,
    'worker-a',
    'coordinator',
    'Line 1\nLine 2'
  );
  const crlfBoard = lfBoard.replace(/\n/g, '\r\n');
  const parsedCrlf = parseBoard(crlfBoard);
  assert.equal(parsedCrlf.flashmob, 'date-utils');
  assert.equal(parsedCrlf.posts.length, 2);
  assert.equal(parsedCrlf.posts[1].body, 'Line 1\nLine 2');

  const cliCrlf = writeAndValidateCli('valid-crlf', crlfBoard);
  assert.deepEqual(cliCrlf.data, { ok: true, flashmob: 'date-utils', postCount: 2 });

  const replayedFromCrlf = appendBoardPost(
    crlfBoard,
    'date-utils',
    2,
    'worker-a',
    'coordinator',
    '  Line 1\r\nLine 2  \r\n'
  );
  assert.equal(replayedFromCrlf, lfBoard);
  assert.equal(replayedFromCrlf.includes('\r'), false);

  const parsedCr = parseBoard(lfBoard.replace(/\n/g, '\r'));
  assert.equal(parsedCr.posts.length, 2);
  assert.equal(parsedCr.posts[1].body, 'Line 1\nLine 2');
});

test('Grok spawn policy parity: detectRuntimeHarness({}, "grok") matches planFlashmob and CLI across all hosts', () => {
  const grokPolicy = detectRuntimeHarness({}, 'grok');
  assert.equal(grokPolicy.host, 'grok');
  assert.equal(grokPolicy.writerSpawn, 'general-purpose');
  assert.equal(grokPolicy.verifierSpawn, 'explore');

  const grokPlan = planFlashmob({
    name: 'grok-parity',
    host: 'grok',
    slices: [
      makeSlice('api-fix', 'implement', 'src/api.ts', true),
      makeSlice('sec-audit', 'audit', 'src/api.ts', false),
      makeSlice('policy-check', 'policy', 'docs/policy.md', false),
    ],
  });

  const writer = grokPlan.members.find((m) => m.handle === 'api-fix');
  const audit = grokPlan.members.find((m) => m.handle === 'sec-audit');
  const policy = grokPlan.members.find((m) => m.handle === 'policy-check');
  const verifier = grokPlan.members.find((m) => m.kind === 'verifier');

  assert.equal(writer.spawn, grokPolicy.writerSpawn);
  assert.equal(audit.spawn, grokPolicy.verifierSpawn);
  assert.equal(policy.spawn, grokPolicy.verifierSpawn);
  assert.equal(verifier.spawn, grokPolicy.verifierSpawn);
  assert.match(grokPlan.hostRule, /general-purpose/);
  assert.match(grokPlan.hostRule, /explore/);
  assert.match(grokPlan.hostRule, /read-only, no shell, no edits; max_depth = 1, max_concurrent <= 4/);
  assert.match(grokPlan.hostRule, /session card/);

  // CLI parity: `crew-flashmob harness --host grok` vs `crew-flashmob plan --host grok`
  const cliHarness = runCli(['harness', '--json', '--host', 'grok'], { env: {} }).data;
  const cliPlan = runCli(['plan', '--json', '--host', 'grok'], {
    env: {},
    readStdin: () =>
      JSON.stringify({
        name: 'grok-cli-parity',
        slices: [makeSlice('api-fix', 'implement', 'src/api.ts', true)],
      }),
  }).data;
  assert.equal(cliPlan.members.find((m) => m.kind === 'worker').spawn, cliHarness.writerSpawn);
  assert.equal(cliPlan.members.find((m) => m.kind === 'verifier').spawn, cliHarness.verifierSpawn);

  // Full 10-host agreement check between lib/harness.js and lib/flashmob.js for official slices
  for (const host of VALID_HOSTS) {
    const hostInfo = detectRuntimeHarness({}, host);
    const hostPlan = planFlashmob({
      name: 'all-host-parity',
      host,
      slices: [makeSlice('code-slice', 'implement', 'src/index.js', true)],
    });
    assert.equal(hostPlan.members.find((m) => m.kind === 'worker').spawn, hostInfo.writerSpawn, `writer mismatch on ${host}`);
    assert.equal(hostPlan.members.find((m) => m.kind === 'verifier').spawn, hostInfo.verifierSpawn, `verifier mismatch on ${host}`);
  }
});

test('CLI hardening: strict single-pass flag parser rejects --number 1abc, missing flag values, and unknown flags', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cli-strict-flags-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const boardPath = path.join(tmp, 'board.md');
  const validReqJson = JSON.stringify({
    name: 'flag-check',
    host: 'antigravity',
    slices: [makeSlice('auth-fix', 'implement', 'src/auth.ts', true)],
  });

  // 1. Non-integer --number values fail closed without creating or touching board file
  for (const badNum of ['1abc', '01x', '-1', '+1', '1.5', 'NaN', '9007199254740993']) {
    assert.throws(
      () =>
        runCli([
          'board', 'post',
          '--file', boardPath,
          '--flashmob', 'flag-check',
          '--number', badNum,
          '--from', 'coordinator',
          '--to', 'all',
          '--body', 'Hello',
        ]),
      /Invalid --number/
    );
  }
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        `--file=${boardPath}`,
        '--flashmob=flag-check',
        '--number=1abc',
        '--from=coordinator',
        '--to=all',
        '--body=Hello',
      ]),
    /Invalid --number/
  );
  assert.equal(fs.existsSync(boardPath), false);

  // 2. Missing flag values (e.g. `board validate --file --json`, trailing `--host` or `--body`, empty `=`)
  assert.throws(
    () => runCli(['board', 'validate', '--file', '--json']),
    /Missing value for --file/
  );
  assert.throws(
    () => runCli(['board', 'validate', '--file=']),
    /Missing value for --file/
  );
  assert.throws(
    () => runCli(['board', 'validate', '--json']),
    /Missing required --file/
  );
  assert.throws(
    () => runCli(['plan', '--host'], { readStdin: () => validReqJson }),
    /Missing value for --host/
  );
  assert.throws(
    () => runCli(['plan', '--host', '--json'], { readStdin: () => validReqJson }),
    /Missing value for --host/
  );
  assert.throws(
    () => runCli(['plan', '--host='], { readStdin: () => validReqJson }),
    /Missing value for --host/
  );
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', boardPath,
        '--flashmob', 'flag-check',
        '--number', '1',
        '--from', 'coordinator',
        '--to', 'all',
        '--body',
      ]),
    /Missing value for --body/
  );
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', boardPath,
        '--flashmob', 'flag-check',
        '--number', '1',
        '--from', 'coordinator',
        '--to', 'all',
        '--body', '--json',
      ]),
    /Missing value for --body/
  );

  // 3. Unknown flags, boolean flags with `=`, duplicate flags, and unexpected positional args
  assert.throws(
    () => runCli(['plan', '--josn'], { readStdin: () => validReqJson }),
    /Unknown flag for plan: --josn/
  );
  assert.throws(
    () => runCli(['mob', 'plan', '--josn'], { readStdin: () => validReqJson }),
    /Unknown flag for plan: --josn/
  );
  assert.throws(
    () => runCli(['harness', '--bogus']),
    /Unknown flag for harness: --bogus/
  );
  assert.throws(
    () => runCli(['status', '--unknown']),
    /Unknown flag for status: --unknown/
  );
  assert.throws(
    () => runCli(['board', 'validate', '--file', boardPath, '--wat']),
    /Unknown flag for board validate: --wat/
  );
  assert.throws(
    () => runCli(['plan', '--json=true'], { readStdin: () => validReqJson }),
    /Flag --json does not take a value/
  );
  assert.throws(
    () => runCli(['board', 'validate', '--file', boardPath, '--file', boardPath]),
    /Duplicate flag for board validate: --file/
  );
  assert.throws(
    () => runCli(['status', 'extra-arg']),
    /Unexpected argument for status: extra-arg/
  );
  assert.throws(
    () => runCli(['mob']),
    /Missing subcommand after mob/
  );

  // 4. Valid inline `--flag=value` and Markdown bullet `--body "- ..."` still succeed cleanly
  const postRes = runCli([
    'board', 'post',
    `--file=${boardPath}`,
    '--flashmob=flag-check',
    '--number=1',
    '--from=coordinator',
    '--to=all',
    '--body', '- Roster initialized\n- Verified strict flags',
    '--json',
  ]);
  assert.equal(postRes.ok, true);
  assert.equal(postRes.data.number, 1);
  const valRes = runCli(['board', 'validate', `--file=${boardPath}`, '--json']);
  assert.deepEqual(valRes.data, { ok: true, flashmob: 'flag-check', postCount: 1 });
});

test('CLI hardening: oversized board rejection on board post and chunk-bounded readStdinBounded', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cli-bounded-io-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Existing oversized (> 512 KB) board file rejected on BOTH `board validate` and `board post`
  const oversizedBoard = path.join(tmp, 'oversized-board.md');
  const oversizedContent = [
    '<!-- crew-board:v1 flashmob=big-mob -->',
    '<!-- post 1 from=coordinator to=all -->',
    'x'.repeat(MAX_BOARD_BYTES),
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');
  fs.writeFileSync(oversizedBoard, oversizedContent, 'utf8');
  assert.ok(fs.statSync(oversizedBoard).size > MAX_BOARD_BYTES);

  assert.throws(
    () => runCli(['board', 'validate', '--file', oversizedBoard]),
    /exceeds 524288 byte limit/
  );
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', oversizedBoard,
        '--flashmob', 'big-mob',
        '--number', '2',
        '--from', 'worker-a',
        '--to', 'coordinator',
        '--body', 'Should fail before parsing or writing',
      ]),
    /exceeds 524288 byte limit/
  );
  assert.equal(fs.statSync(oversizedBoard).size, Buffer.byteLength(oversizedContent, 'utf8'));

  // Directory at `--file` rejected as non-regular file on `board post`
  const dirTarget = path.join(tmp, 'board-dir');
  fs.mkdirSync(dirTarget, { recursive: true });
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', dirTarget,
        '--flashmob', 'big-mob',
        '--number', '1',
        '--from', 'coordinator',
        '--to', 'all',
        '--body', 'Cannot write to dir',
      ]),
    /must be a regular file/
  );

  // Near-limit board where new post would push updated content over MAX_BOARD_BYTES fails closed
  const nearLimitBoard = path.join(tmp, 'near-limit-board.md');
  const nearLimitContent = appendBoardPost(
    '',
    'near-limit',
    1,
    'coordinator',
    'all',
    'y'.repeat(MAX_BOARD_BYTES - 160)
  );
  fs.writeFileSync(nearLimitBoard, nearLimitContent, 'utf8');
  assert.ok(fs.statSync(nearLimitBoard).size <= MAX_BOARD_BYTES);
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', nearLimitBoard,
        '--flashmob', 'near-limit',
        '--number', '2',
        '--from', 'worker-a',
        '--to', 'coordinator',
        '--body', 'z'.repeat(512),
      ]),
    /exceeds 524288 byte limit/
  );
  assert.equal(fs.readFileSync(nearLimitBoard, 'utf8'), nearLimitContent);

  // 2. readStdinBounded aborts immediately once total bytes > maxBytes without reading entire stream
  let bytesPulledFromKernel = 0;
  let readCalls = 0;
  const simulatedStreamSize = 10 * 1024 * 1024; // 10 MB stream
  assert.throws(
    () =>
      readStdinBounded(1024, 0, (_fd, buf, offset, length) => {
        readCalls += 1;
        const remaining = simulatedStreamSize - bytesPulledFromKernel;
        if (remaining <= 0) return 0;
        const n = Math.min(length, remaining);
        buf.fill(0x61, offset, offset + n);
        bytesPulledFromKernel += n;
        return n;
      }),
    /Input exceeds 1024 byte limit/
  );
  assert.equal(bytesPulledFromKernel, 1025, 'must stop immediately at maxBytes + 1 bytes');
  assert.equal(readCalls, 1);

  let defaultPulled = 0;
  let defaultCalls = 0;
  assert.throws(
    () =>
      readStdinBounded(MAX_STDIN_BYTES, 0, (_fd, buf, offset, length) => {
        defaultCalls += 1;
        const n = Math.min(length, simulatedStreamSize - defaultPulled);
        buf.fill(0x62, offset, offset + n);
        defaultPulled += n;
        return n;
      }),
    /Input exceeds 262144 byte limit/
  );
  assert.equal(defaultPulled, MAX_STDIN_BYTES + 1);
  assert.equal(defaultCalls, 17);

  // Handles transient EINTR / EAGAIN and multi-byte UTF-8 split across chunk boundaries
  const utf8Payload = Buffer.from('{"note":"1× quota 🚀 — safe across chunks"}', 'utf8');
  let cursor = 0;
  let transientStep = 0;
  const decoded = readStdinBounded(1024, 0, (_fd, buf, offset, length) => {
    transientStep += 1;
    if (transientStep === 1) {
      const eintr = new Error('interrupted');
      eintr.code = 'EINTR';
      throw eintr;
    }
    if (transientStep === 3) {
      const eagain = new Error('try again');
      eagain.code = 'EAGAIN';
      throw eagain;
    }
    if (cursor >= utf8Payload.length) return 0;
    // Deliberately return 5 bytes at a time to split multi-byte UTF-8 sequences (`×`, `🚀`, `—`)
    const n = Math.min(5, length, utf8Payload.length - cursor);
    utf8Payload.copy(buf, offset, cursor, cursor + n);
    cursor += n;
    return n;
  });
  assert.equal(decoded, utf8Payload.toString('utf8'));

  // 3. End-to-end subprocess check: piping > MAX_STDIN_BYTES (256 KB) to `bin/crew-flashmob.js` fails closed
  const cliScript = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');
  const proc = spawnSync(process.execPath, [cliScript, 'plan', '--host', 'antigravity'], {
    input: Buffer.alloc(MAX_STDIN_BYTES + 2048, 0x61),
    encoding: 'utf8',
  });
  assert.equal(proc.status, 1);
  assert.match(proc.stderr, /Input exceeds 262144 byte limit/);
});

test('symdir/.. kernel-vs-lexical bypass fails closed and multi-word --body accepts flag-like prose', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-symdir-dotdot-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outsideDir = path.join(tmp, 'outside');
  const outsideSub = path.join(outsideDir, 'sub');
  fs.mkdirSync(outsideSub, { recursive: true });
  fs.symlinkSync(outsideSub, path.join(tmp, 'symdir'), 'dir');

  const lexicalBoard = path.join(tmp, 'board.md');
  const lexicalSentinel = appendBoardPost('', 'safe-mob', 1, 'coordinator', 'all', 'Lexical board untouched');
  fs.writeFileSync(lexicalBoard, lexicalSentinel, 'utf8');

  const kernelBoard = path.join(outsideDir, 'board.md');
  const kernelSentinel = appendBoardPost('', 'safe-mob', 1, 'coordinator', 'all', 'Kernel board untouched');
  fs.writeFileSync(kernelBoard, kernelSentinel, 'utf8');

  const dotdotViaSym = `${tmp}${path.sep}symdir${path.sep}..${path.sep}board.md`;

  assert.throws(
    () => assertNoAncestorSymlinks(dotdotViaSym, 'board file'),
    /Refusing symlink at board file/
  );
  assert.throws(
    () => readRegularFileBounded(dotdotViaSym, MAX_BOARD_BYTES, 'board file'),
    /Refusing symlink at board file/
  );
  assert.throws(
    () => writeAtomicNoFollow(dotdotViaSym, 'overwrite attempt', 'board file'),
    /Refusing symlink at board file/
  );
  assert.throws(
    () => runCli(['board', 'validate', '--file', dotdotViaSym]),
    /Refusing symlink at board file/
  );
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', dotdotViaSym,
        '--flashmob', 'safe-mob',
        '--number', '2',
        '--from', 'worker-a',
        '--to', 'coordinator',
        '--body', 'Should fail closed',
      ]),
    /Refusing symlink at board file/
  );
  assert.equal(fs.readFileSync(lexicalBoard, 'utf8'), lexicalSentinel);
  assert.equal(fs.readFileSync(kernelBoard, 'utf8'), kernelSentinel);

  const multiWordBody = '--number 1abc and --file --json fail closed';
  const postRes = runCli([
    'board', 'post',
    '--file', lexicalBoard,
    '--flashmob', 'safe-mob',
    '--number', '2',
    '--from', 'neckbeard-reviewer',
    '--to', 'coordinator',
    '--body', multiWordBody,
  ]);
  assert.equal(postRes.ok, true);
  const parsed = parseBoard(fs.readFileSync(lexicalBoard, 'utf8'));
  assert.equal(parsed.posts.length, 2);
  assert.equal(parsed.posts[1].body, multiWordBody);

  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', lexicalBoard,
        '--flashmob', 'safe-mob',
        '--number', '3',
        '--from', 'neckbeard-reviewer',
        '--to', 'coordinator',
        '--body', '--json',
      ]),
    /Missing value for --body/
  );
});

test('strict slice schema rejects non-boolean writes and non-string lane with InvalidShape (#8)', () => {
  for (const badWrites of ['false', 'true', 1, 0, null, {}, []]) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'strict-writes',
          host: 'antigravity',
          slices: [
            {
              id: 'api-fix',
              lane: 'implement',
              summary: 'Fix API handler',
              owns: ['src/api.ts'],
              writes: badWrites,
              doneWhen: 'Tests pass',
            },
          ],
        }),
      (err) => err instanceof FlashmobError && err.code === 'InvalidShape' && err.details.field === 'writes',
      `expected InvalidShape for writes=${JSON.stringify(badWrites)}`
    );
  }

  // Omitted `writes` (undefined) defaults to false cleanly
  const omittedWritesPlan = planFlashmob({
    name: 'omitted-writes',
    host: 'antigravity',
    slices: [
      {
        id: 'api-read',
        lane: 'implement',
        summary: 'Inspect API handler',
        owns: ['src/api.ts'],
        doneWhen: 'Notes posted',
      },
    ],
  });
  assert.equal(omittedWritesPlan.members.find((m) => m.handle === 'api-read').writes, false);

  for (const badLane of [['implement'], 123, true, { toString: () => 'implement' }]) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'strict-lane',
          host: 'antigravity',
          slices: [
            {
              id: 'api-fix',
              lane: badLane,
              summary: 'Fix API handler',
              owns: ['src/api.ts'],
              writes: true,
              doneWhen: 'Tests pass',
            },
          ],
        }),
      (err) => err instanceof FlashmobError && err.code === 'InvalidShape' && err.details.field === 'lane',
      `expected InvalidShape for lane=${JSON.stringify(badLane)}`
    );
  }

  // Explicitly null lane with valid session persona remains allowed
  const nullLanePlan = planFlashmob({
    name: 'null-lane-session',
    host: 'antigravity',
    slices: [
      {
        id: 'sql-tuning',
        lane: null,
        persona: { id: 'sql-tuning', name: 'SQL Tuner', basis: 'neckbeard', role: 'implement' },
        summary: 'Optimize query plan',
        owns: ['db/indexes.sql'],
        writes: true,
        doneWhen: 'EXPLAIN shows index scan',
      },
    ],
  });
  assert.equal(nullLanePlan.members.find((m) => m.handle === 'sql-tuning').writes, true);

  // Non-object entries in request.slices fail closed with InvalidShape (not BadHandle)
  for (const badSlice of [null, [], 'not-an-object', 42]) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'bad-slice-entry',
          host: 'antigravity',
          slices: [badSlice],
        }),
      (err) => err instanceof FlashmobError && err.code === 'InvalidShape',
      `expected InvalidShape for slice=${JSON.stringify(badSlice)}`
    );
  }
});

test('producing rainmaker session personas fail closed so no writer ships with 0 verifiers (#9)', () => {
  for (const role of ['implement', 'decompose']) {
    for (const writes of [true, false]) {
      assert.throws(
        () =>
          planFlashmob({
            name: 'rainmaker-prod',
            host: 'antigravity',
            slices: [
              {
                id: 'roi-builder',
                persona: { id: 'roi-builder', name: 'ROI Builder', basis: 'rainmaker', role },
                summary: 'Implement pricing table',
                owns: ['src/pricing.ts'],
                writes,
                doneWhen: 'Pricing verified',
              },
            ],
          }),
        (err) =>
          err instanceof FlashmobError &&
          err.code === 'SessionBasis' &&
          err.details.basis === 'rainmaker' &&
          err.details.role === role,
        `expected SessionBasis rejection for rainmaker role=${role} writes=${writes}`
      );
    }
  }

  // Read-only rainmaker session roles remain allowed and always force writes: false
  for (const role of ['value', 'review', 'audit']) {
    const plan = planFlashmob({
      name: 'rainmaker-ro',
      host: 'antigravity',
      slices: [
        {
          id: 'roi-check',
          persona: { id: 'roi-check', name: 'ROI Check', basis: 'rainmaker', role },
          summary: 'Evaluate value impact',
          owns: ['docs/spec.md'],
          writes: true,
          doneWhen: 'Assessment posted',
        },
      ],
    });
    const member = plan.members.find((m) => m.handle === 'roi-check');
    assert.equal(member.writes, false);
    assert.equal(member.writesForcedOff, true);
    assert.equal(member.skill, 'rainmaker');
  }
});

test('concurrent crew-flashmob board post racers serialize via exclusive lock with strictly 1 winner and PostExists losers (#4)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-board-race-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cliScript = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');
  const spawnBoardPost = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliScript, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
    });

  // 1. Seed #1, then race 8 concurrent child processes (named load) on --number 2 with distinct bodies
  const boardPath = path.join(tmp, 'board.md');
  const seedRes = await spawnBoardPost([
    'board', 'post',
    '--file', boardPath,
    '--flashmob', 'race-mob',
    '--number', '1',
    '--from', 'coordinator',
    '--to', 'all',
    '--body', 'Roster: @worker-a implement',
  ]);
  assert.equal(seedRes.exitCode, 0, seedRes.stderr);

  const racerCount = 8;
  const racers = Array.from({ length: racerCount }, (_, idx) => {
    const body = `Unique racer payload #${idx}`;
    return spawnBoardPost([
      'board', 'post',
      '--file', boardPath,
      '--flashmob', 'race-mob',
      '--number', '2',
      '--from', `worker-${idx}`,
      '--to', 'coordinator',
      '--body', body,
    ]).then((res) => ({ idx, body, ...res }));
  });

  const results = await Promise.all(racers);
  const winners = results.filter((r) => r.exitCode === 0);
  const losers = results.filter((r) => r.exitCode !== 0);

  assert.equal(winners.length, 1, `expected strictly 1 winner, got ${winners.length}: ${JSON.stringify(results)}`);
  assert.equal(losers.length, racerCount - 1);
  for (const loser of losers) {
    assert.equal(loser.exitCode, 1);
    assert.match(loser.stderr, /\[PostExists\]/, `expected PostExists tag in stderr: ${loser.stderr}`);
    assert.match(loser.stderr, /board post 2 already exists/);
  }

  const parsed = parseBoard(fs.readFileSync(boardPath, 'utf8'));
  assert.equal(parsed.posts.length, 2);
  assert.equal(parsed.posts[1].from, `worker-${winners[0].idx}`);
  assert.equal(parsed.posts[1].body, winners[0].body);

  const leftovers = fs
    .readdirSync(tmp)
    .filter((name) => name.endsWith('.lock') || name.endsWith('.recover') || name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], `unexpected lock/tmp leftovers: ${leftovers.join(', ')}`);

  // 1b. Concurrent idempotent replay (8 identical racers on --number 3) -> all 8 succeed cleanly
  const idempotentBody = 'Idempotent wave verdict: Ship.';
  const idempotentResults = await Promise.all(
    Array.from({ length: 8 }, () =>
      spawnBoardPost([
        'board', 'post',
        '--file', boardPath,
        '--flashmob', 'race-mob',
        '--number', '3',
        '--from', 'neckbeard-reviewer',
        '--to', 'coordinator',
        '--body', idempotentBody,
      ])
    )
  );
  for (const res of idempotentResults) {
    assert.equal(res.exitCode, 0, `idempotent replay failed: ${res.stderr}`);
  }
  const parsedAfterReplay = parseBoard(fs.readFileSync(boardPath, 'utf8'));
  assert.equal(parsedAfterReplay.posts.length, 3);
  assert.equal(parsedAfterReplay.posts[2].body, idempotentBody);
  assert.deepEqual(
    fs.readdirSync(tmp).filter((name) => name.endsWith('.lock') || name.endsWith('.recover') || name.endsWith('.tmp')),
    []
  );

  // 1c. Invalid stateless fields fail before creating parent dirs or .lock; programmatic stdin enforces MAX_STDIN_BYTES
  const untouchedDir = path.join(tmp, 'never-created-dir');
  const untouchedBoard = path.join(untouchedDir, 'board.md');
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', untouchedBoard,
        '--flashmob', 'BAD_SLUG',
        '--number', '1',
        '--from', 'coordinator',
        '--to', 'all',
        '--body', 'Hello',
      ]),
    (err) => err instanceof FlashmobError && err.code === 'BadName'
  );
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', untouchedBoard,
        '--flashmob', 'race-mob',
        '--number', '0',
        '--from', 'coordinator',
        '--to', 'all',
        '--body', 'Zero rejected',
      ]),
    (err) => err instanceof FlashmobError && err.code === 'PostGap'
  );
  assert.throws(
    () =>
      runCli([
        'board', 'post',
        '--file', untouchedBoard,
        '--flashmob', 'race-mob',
        '--number', '1',
        '--from', 'coordinator',
        '--to', 'all',
        '--body', 'Injected <!-- /post -->',
      ]),
    (err) => err instanceof FlashmobError && err.code === 'PostShape'
  );
  assert.equal(fs.existsSync(untouchedDir), false, 'invalid board post must not create parent directory');

  assert.throws(
    () =>
      runCli(
        [
          'board', 'post',
          '--file', untouchedBoard,
          '--flashmob', 'race-mob',
          '--number', '1',
          '--from', 'coordinator',
          '--to', 'all',
        ],
        { readStdin: () => 'x'.repeat(MAX_STDIN_BYTES + 1) }
      ),
    /Input exceeds 262144 byte limit/
  );
  assert.equal(fs.existsSync(untouchedDir), false);

  // 2. Race 2 concurrent child processes creating a brand-new board file on --number 1
  const freshDir = path.join(tmp, 'fresh');
  const freshBoardPath = path.join(freshDir, 'board.md');
  const createRace = await Promise.all([
    spawnBoardPost([
      'board', 'post',
      '--file', freshBoardPath,
      '--flashmob', 'fresh-mob',
      '--number', '1',
      '--from', 'coordinator',
      '--to', 'all',
      '--body', 'Creator A',
    ]).then((res) => ({ body: 'Creator A', ...res })),
    spawnBoardPost([
      'board', 'post',
      '--file', freshBoardPath,
      '--flashmob', 'fresh-mob',
      '--number', '1',
      '--from', 'coordinator',
      '--to', 'all',
      '--body', 'Creator B',
    ]).then((res) => ({ body: 'Creator B', ...res })),
  ]);
  const createWinners = createRace.filter((r) => r.exitCode === 0);
  const createLosers = createRace.filter((r) => r.exitCode !== 0);
  assert.equal(createWinners.length, 1);
  assert.equal(createLosers.length, 1);
  assert.match(createLosers[0].stderr, /\[PostExists\]/);
  const parsedFresh = parseBoard(fs.readFileSync(freshBoardPath, 'utf8'));
  assert.equal(parsedFresh.posts.length, 1);
  assert.equal(parsedFresh.posts[0].body, createWinners[0].body);
  assert.deepEqual(
    fs.readdirSync(freshDir).filter((name) => name.endsWith('.lock') || name.endsWith('.recover') || name.endsWith('.tmp')),
    []
  );

  // 3. Pre-existing symlink at <board>.lock fails closed without modifying board or symlink target
  if (process.platform !== 'win32') {
    const victim = path.join(tmp, 'victim-lock-target.txt');
    fs.writeFileSync(victim, 'untouched\n', 'utf8');
    fs.symlinkSync(victim, `${boardPath}.lock`);
    const beforeBoard = fs.readFileSync(boardPath, 'utf8');
    const symLockRes = await spawnBoardPost([
      'board', 'post',
      '--file', boardPath,
      '--flashmob', 'race-mob',
      '--number', '4',
      '--from', 'worker-0',
      '--to', 'coordinator',
      '--body', 'Blocked by symlink lock',
    ]);
    assert.equal(symLockRes.exitCode, 1);
    assert.match(symLockRes.stderr, /Refusing symlink/i);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched\n');
    assert.equal(fs.readFileSync(boardPath, 'utf8'), beforeBoard);
    fs.unlinkSync(`${boardPath}.lock`);
  }
});

test('planFlashmob(req, { skillPaths }) emits skillPath and direct-Read briefs while pure planFlashmob(req) preserves ALLOWED_REQUEST_KEYS parity', () => {
  const baseReq = {
    name: 'skillpath-briefs',
    host: 'claude',
    slices: [
      makeSlice('impl-auth', 'implement', 'src/auth.ts', true),
      makeSlice('sec-audit', 'audit', 'src/auth.ts', false),
      makeSlice('ui-polish', 'experience', 'src/ui/Login.tsx', true),
      {
        id: 'sql-tuning',
        persona: { id: 'sql-tuning', name: 'SQL Tuner', basis: 'neckbeard', role: 'implement' },
        summary: 'Tune auth query index',
        owns: ['db/indexes.sql'],
        writes: true,
        doneWhen: 'EXPLAIN shows index scan',
      },
    ],
  };

  // 1. collectFlashmobRequestSkills deterministically gathers worker + paired checker skills
  assert.deepEqual(collectFlashmobRequestSkills(baseReq), [
    'edgelord-redteam',
    'hipster',
    'hipster-verify',
    'neckbeard',
    'neckbeard-review',
  ]);

  // 2. Pure planFlashmob(req) without options emits zero skillPath properties and rejects unknown keys inside req
  const purePlan = planFlashmob(baseReq);
  for (const member of purePlan.members) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(member, 'skillPath'),
      false,
      `pure planFlashmob(req) must not attach skillPath on ${member.handle}`
    );
  }
  // Claude fallback without resolved skillPath still instructs direct file Read and forbids Skill tool
  const pureClaudeWorker = purePlan.members.find((m) => m.handle === 'impl-auth');
  assert.match(pureClaudeWorker.brief, /reading that file directly with your file Read tool/);
  assert.match(pureClaudeWorker.brief, /do NOT invoke the Skill tool/);

  const pureAgyPlan = planFlashmob({ ...baseReq, host: 'antigravity' });
  const pureAgyWorker = pureAgyPlan.members.find((m) => m.handle === 'impl-auth');
  assert.match(pureAgyWorker.brief, /\.gemini\/config\/plugins\/neckbeard\/skills\/neckbeard\/SKILL\.md/);
  assert.match(pureAgyWorker.brief, /do NOT invoke the Skill tool/);

  // ALLOWED_REQUEST_KEYS remains strictly locked to ['name', 'host', 'slices']
  assert.throws(
    () =>
      planFlashmob({
        ...baseReq,
        skillPaths: { neckbeard: '/opt/plugins/neckbeard/skills/neckbeard/SKILL.md' },
      }),
    (err) =>
      err instanceof FlashmobError &&
      err.code === 'UnknownField' &&
      err.details.field === 'skillPaths'
  );
  assert.throws(
    () => planFlashmob({ ...baseReq, extraField: true }),
    (err) =>
      err instanceof FlashmobError &&
      err.code === 'UnknownField' &&
      err.details.field === 'extraField'
  );

  // 3. planFlashmob(req, { skillPaths }) attaches skillPath on matching workers & verifiers and emits exact direct-Read brief
  const neckbeardPath = '/opt/crew-test/plugins/neckbeard/0.6.0/skills/neckbeard/SKILL.md';
  const neckbeardReviewPath = '/opt/crew-test/plugins/neckbeard/0.6.0/skills/neckbeard-review/SKILL.md';
  const edgelordPath = '/opt/crew-test/plugins/edgelord/0.6.0/skills/edgelord-redteam/SKILL.md';

  const resolvedPlan = planFlashmob(baseReq, {
    skillPaths: {
      neckbeard: neckbeardPath,
      'neckbeard-review': neckbeardReviewPath,
      'edgelord-redteam': edgelordPath,
      // Intentionally omit `hipster` and `hipster-verify` to verify mixed resolved/unresolved handling
    },
  });

  const expectDirectReadBrief = (member, expectedPath) => {
    assert.equal(member.skillPath, expectedPath);
    assert.ok(
      member.brief.includes(
        `Load your persona methodology by reading ${expectedPath} directly with your file Read tool (do NOT invoke the Skill tool — standby Crew skills set disable-model-invocation: true to keep idle context lean). Follow that SKILL.md verbatim. Use the installed persona version. Do not invent a version or a link.`
      ),
      `expected direct-Read directive in brief for ${member.handle}, got:\n${member.brief}`
    );
  };

  expectDirectReadBrief(
    resolvedPlan.members.find((m) => m.handle === 'impl-auth'),
    neckbeardPath
  );
  expectDirectReadBrief(
    resolvedPlan.members.find((m) => m.handle === 'sql-tuning'),
    neckbeardPath
  );
  expectDirectReadBrief(
    resolvedPlan.members.find((m) => m.handle === 'sec-audit'),
    edgelordPath
  );
  expectDirectReadBrief(
    resolvedPlan.members.find((m) => m.handle === 'neckbeard-reviewer'),
    neckbeardReviewPath
  );

  // Unmatched worker & verifier omit skillPath cleanly and fall back to host direct-Read guidance
  const unmatchedWorker = resolvedPlan.members.find((m) => m.handle === 'ui-polish');
  const unmatchedVerifier = resolvedPlan.members.find((m) => m.handle === 'hipster-verifier');
  const monitor = resolvedPlan.members.find((m) => m.kind === 'monitor');
  assert.equal(Object.prototype.hasOwnProperty.call(unmatchedWorker, 'skillPath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(unmatchedVerifier, 'skillPath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(monitor, 'skillPath'), false);
  assert.match(unmatchedWorker.brief, /do NOT invoke the Skill tool/);
  assert.match(unmatchedVerifier.brief, /do NOT invoke the Skill tool/);

  // Map instance is also accepted for options.skillPaths
  const mapPlan = planFlashmob(
    {
      name: 'map-skillpaths',
      host: 'codex',
      slices: [makeSlice('impl-auth', 'implement', 'src/auth.ts', true)],
    },
    {
      skillPaths: new Map([
        ['neckbeard', neckbeardPath],
        ['neckbeard-review', neckbeardReviewPath],
      ]),
    }
  );
  assert.equal(mapPlan.members.find((m) => m.handle === 'impl-auth').skillPath, neckbeardPath);
  assert.equal(mapPlan.members.find((m) => m.handle === 'neckbeard-reviewer').skillPath, neckbeardReviewPath);

  // Seeded board carries direct-Read briefs and round-trips through board-audit without external plan JSON
  const parsedSeeded = parseBoard(resolvedPlan.board);
  const implBriefPost = parsedSeeded.posts.find((p) => p.to === 'impl-auth');
  assert.ok(implBriefPost && implBriefPost.body.includes(neckbeardPath));
  assert.ok(implBriefPost.body.includes('do NOT invoke the Skill tool'));
  const parsedRoster = parseRosterFromBoard(parsedSeeded);
  assert.equal(parsedRoster.valid, true);
  assert.equal(parsedRoster.members.find((m) => m.handle === 'impl-auth').skill, 'neckbeard');
  assert.equal(parsedRoster.members.find((m) => m.handle === 'sec-audit').skill, 'edgelord-redteam');
  assert.equal(parsedRoster.members.find((m) => m.handle === 'neckbeard-reviewer').skill, 'neckbeard-review');
  const boardAudit = auditBoard({ boardText: resolvedPlan.board });
  assert.equal(boardAudit.gates.idempotentBoard, true);
  assert.equal(boardAudit.gates.disjointOwnership, true);
  assert.equal(boardAudit.recommendedGitTrailer, resolvedPlan.gitTrailer);

  // 4. Options & skillPath validation fails closed on unknown option keys, bad types, or board-marker/control injection
  assert.throws(
    () => planFlashmob(baseReq, { unknownOption: true }),
    (err) => err instanceof FlashmobError && err.code === 'UnknownField' && err.details.field === 'unknownOption'
  );
  assert.throws(
    () => planFlashmob(baseReq, { skillPaths: ['not-a-map'] }),
    (err) => err instanceof FlashmobError && err.code === 'InvalidShape'
  );
  assert.throws(
    () => planFlashmob(baseReq, { skillPaths: { neckbeard: 123 } }),
    (err) => err instanceof FlashmobError && err.code === 'InvalidShape'
  );
  for (const badPath of [
    '/opt/evil/<!-- /post -->/skills/neckbeard/SKILL.md',
    '/opt/evil/\ninjected/skills/neckbeard/SKILL.md',
    `/${'a'.repeat(1030)}/SKILL.md`,
  ]) {
    assert.throws(
      () => planFlashmob(baseReq, { skillPaths: { neckbeard: badPath } }),
      (err) => err instanceof FlashmobError && err.code === 'BadPath'
    );
  }
});

test('planFullCrewAudit and CLI plan/audit-plan propagate resolved skillPath and direct-Read briefs across every wave', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-audit-skillpath-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };

  // Populate hermetic Claude plugin cache for all 15 official worker lanes + all paired verifier skills
  const allAuditSlices = Object.entries(LANE_SPECS).map(([lane, spec]) =>
    makeSlice(`${spec.persona}-audit`, lane, 'src', false)
  );
  const allNeededSkills = collectFlashmobRequestSkills({ slices: allAuditSlices });
  assert.ok(allNeededSkills.length >= 15);

  const expectedPaths = {};
  for (const skillName of allNeededSkills) {
    const personaId = skillName.split('-')[0];
    const skillFile = path.join(
      fakeHome,
      '.claude',
      'plugins',
      'cache',
      personaId,
      personaId,
      '0.6.0',
      'skills',
      skillName,
      'SKILL.md'
    );
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.writeFileSync(skillFile, `---\nname: ${skillName}\ndisable-model-invocation: true\n---\n# ${skillName}\n`, 'utf8');
    expectedPaths[skillName] = path.resolve(skillFile);
  }

  // 1. Multi-wave planFullCrewAudit (all 15 personas across 2 waves: 8 + 7)
  const auditPlan = planFullCrewAudit({
    name: 'hermetic-full-audit',
    host: 'claude',
    target: ['lib', 'bin'],
    env,
    stopDir: tmp,
  });
  assert.equal(auditPlan.totalAgents, 15);
  assert.equal(auditPlan.waveCount, 2);
  assert.equal(auditPlan.waves[0].sliceCount, 8);
  assert.equal(auditPlan.waves[1].sliceCount, 7);

  let checkedWorkers = 0;
  let checkedVerifiers = 0;
  for (const wave of auditPlan.waves) {
    for (const member of wave.plan.members) {
      if (member.kind === 'monitor') {
        assert.equal(Object.prototype.hasOwnProperty.call(member, 'skillPath'), false);
        continue;
      }
      const expectedPath = expectedPaths[member.skill];
      assert.ok(expectedPath, `expected fixture path for skill ${member.skill}`);
      assert.equal(
        member.skillPath,
        expectedPath,
        `wave ${wave.wave} ${member.kind} ${member.handle} missing resolved skillPath`
      );
      assert.ok(
        member.brief.includes(
          `Load your persona methodology by reading ${expectedPath} directly with your file Read tool`
        ),
        `wave ${wave.wave} ${member.handle} brief missing direct-Read path`
      );
      assert.match(member.brief, /do NOT invoke the Skill tool/);
      assert.ok(
        wave.plan.board.includes(expectedPath),
        `wave ${wave.wave} seeded board missing direct-Read path for ${member.handle}`
      );
      if (member.kind === 'worker') checkedWorkers += 1;
      if (member.kind === 'verifier') checkedVerifiers += 1;
    }
  }
  assert.equal(checkedWorkers, 15);
  assert.ok(checkedVerifiers > 0);

  // 2. End-to-end CLI `plan --json` and `audit-plan --json` also resolve and attach skillPath from isolated HOME
  const cliPlanRes = runCli(['plan', '--host', 'claude', '--json'], {
    env,
    readStdin: () =>
      JSON.stringify({
        name: 'cli-skillpath-check',
        slices: [makeSlice('auth-fix', 'implement', 'src/auth.ts', true)],
      }),
  });
  assert.equal(cliPlanRes.ok, true);
  const cliWorker = cliPlanRes.data.members.find((m) => m.handle === 'auth-fix');
  const cliVerifier = cliPlanRes.data.members.find((m) => m.handle === 'neckbeard-reviewer');
  assert.equal(cliWorker.skillPath, expectedPaths.neckbeard);
  assert.equal(cliVerifier.skillPath, expectedPaths['neckbeard-review']);
  assert.match(cliWorker.brief, /do NOT invoke the Skill tool/);
  assert.match(cliVerifier.brief, /do NOT invoke the Skill tool/);

  const cliAuditRes = runCli(
    ['audit-plan', '--name', 'cli-sec-audit', '--host', 'claude', '--buckets', 'security', '--json'],
    { env, cwd: tmp }
  );
  assert.equal(cliAuditRes.ok, true);
  assert.equal(cliAuditRes.data.waveCount, 1);
  const secWorkers = cliAuditRes.data.waves[0].plan.members.filter((m) => m.kind === 'worker');
  assert.equal(secWorkers.length, 4);
  for (const w of secWorkers) {
    assert.equal(w.skillPath, expectedPaths[w.skill]);
    assert.match(w.brief, /do NOT invoke the Skill tool/);
  }
});

test('planFlashmob emits minimal per-slice activePersonas & pluginDirs, excludes TinFoil on writable slices, and gates Hipster via hasWebUi', () => {
  const pluginDirsMap = {
    flashmob: '/opt/plugins/crew-flashmob/0.6.0',
    rainmaker: '/opt/plugins/rainmaker/0.2.2',
    neckbeard: '/opt/plugins/neckbeard/0.4.2',
    edgelord: '/opt/plugins/edgelord/0.2.2',
    hipster: '/opt/plugins/hipster/0.3.2',
    tinfoil: '/opt/plugins/tinfoil/0.2.3',
  };

  // 1. Writable implementation + security review plan: coordinator mounts flashmob only, each slice mounts only its own persona
  const implPlan = planFlashmob(
    {
      name: 'scoped-impl',
      host: 'claude',
      slices: [
        makeSlice('auth-impl', 'implement', 'src/auth.js', true),
        makeSlice('sec-check', 'audit', 'src/auth.js', false),
      ],
    },
    { pluginDirs: pluginDirsMap, hasWebUi: false }
  );
  const monitor = implPlan.members.find((m) => m.kind === 'monitor');
  const authWorker = implPlan.members.find((m) => m.handle === 'auth-impl');
  const secWorker = implPlan.members.find((m) => m.handle === 'sec-check');
  const reviewer = implPlan.members.find((m) => m.handle === 'neckbeard-reviewer');

  assert.deepEqual(monitor.activePersonas, ['flashmob']);
  assert.deepEqual(monitor.pluginDirs, [pluginDirsMap.flashmob]);
  assert.deepEqual(authWorker.activePersonas, ['neckbeard']);
  assert.deepEqual(authWorker.pluginDirs, [pluginDirsMap.neckbeard]);
  assert.deepEqual(secWorker.activePersonas, ['edgelord']);
  assert.deepEqual(secWorker.pluginDirs, [pluginDirsMap.edgelord]);
  assert.deepEqual(reviewer.activePersonas, ['neckbeard']);
  assert.deepEqual(reviewer.pluginDirs, [pluginDirsMap.neckbeard]);
  assert.deepEqual(implPlan.activePersonas, ['flashmob', 'neckbeard', 'edgelord']);
  assert.deepEqual(implPlan.pluginDirs, [pluginDirsMap.flashmob, pluginDirsMap.neckbeard, pluginDirsMap.edgelord]);

  // 2. TinFoil is excluded from writable session slices & plan-level mounts when any slice writes,
  //    while allowed on purely read-only appsec slices
  const mixedWritable = planFlashmob(
    {
      name: 'mixed-tinfoil',
      host: 'claude',
      slices: [
        makeSlice('core-edit', 'implement', 'src/core.js', true),
        makeSlice('appsec-ro', 'appsec', 'src/core.js', false),
        {
          id: 'tinfoil-writer',
          persona: { id: 'tinfoil-writer', name: 'TinFoil Patcher', basis: 'tinfoil', role: 'implement' },
          summary: 'Attempt writable slice based on tinfoil',
          owns: ['src/sec.js'],
          writes: true,
          doneWhen: 'done',
        },
      ],
    },
    { pluginDirs: pluginDirsMap }
  );
  const tfWriter = mixedWritable.members.find((m) => m.handle === 'tinfoil-writer');
  const tfRo = mixedWritable.members.find((m) => m.handle === 'appsec-ro');
  assert.deepEqual(tfWriter.activePersonas, [], 'writable slice must never mount tinfoil');
  assert.deepEqual(tfWriter.pluginDirs, []);
  assert.deepEqual(tfRo.activePersonas, ['tinfoil'], 'explicit read-only appsec slice retains tinfoil');
  assert.equal(mixedWritable.activePersonas.includes('tinfoil'), false, 'plan with writable slices must exclude tinfoil');
  assert.equal(mixedWritable.pluginDirs.includes(pluginDirsMap.tinfoil), false);

  const pureReadOnlyTinfoil = planFlashmob(
    {
      name: 'ro-tinfoil',
      host: 'claude',
      slices: [makeSlice('appsec-ro', 'appsec', 'src/core.js', false)],
    },
    { pluginDirs: pluginDirsMap }
  );
  assert.deepEqual(pureReadOnlyTinfoil.activePersonas, ['flashmob', 'tinfoil']);
  assert.deepEqual(pureReadOnlyTinfoil.pluginDirs, [pluginDirsMap.flashmob, pluginDirsMap.tinfoil]);

  // 3. Coordinator includes rainmaker when cutline-gated via coordinatorPersonas or value lane; hasWebUi: false strips hipster
  const gatedNonUi = planFlashmob(
    {
      name: 'cutline-non-ui',
      host: 'claude',
      slices: [makeSlice('ui-try', 'experience', 'src/cli.js', true)],
    },
    { pluginDirs: pluginDirsMap, coordinatorPersonas: ['flashmob', 'rainmaker'], hasWebUi: false }
  );
  assert.deepEqual(gatedNonUi.members.find((m) => m.kind === 'monitor').activePersonas, ['flashmob', 'rainmaker']);
  assert.deepEqual(gatedNonUi.members.find((m) => m.handle === 'ui-try').activePersonas, []);
  assert.equal(gatedNonUi.activePersonas.includes('hipster'), false);
});

test('forged .md personas plan cleanly on Antigravity 1x (self/research), enforce verifier & nonCodeOnly fences, inherit resolvers, and render custom HUD codes in roster.js', () => {
  const roster = require('../lib/roster');
  const seenResolvers = [];

  // 1. High-stakes / investigator forged slice + paired forged verifier
  const forensicPlan = planFlashmob(
    {
      name: 'q4-ledger-audit',
      host: 'antigravity',
      slices: [
        {
          id: 'forensic-auditor',
          persona: {
            id: 'forensic-auditor',
            name: 'ForensicAuditor',
            code: 'FA',
            agentPath: '.crew/flashmob/q4-ledger-audit/forged/forensic-auditor.md',
            domain: 'finance.forensic-accounting',
            archetype: 'investigator',
            priority: 40,
            writesAllowed: true,
            verifiedBy: 'gaap-reviewer',
            toolingNeed: 'optional',
            skills: [],
          },
          summary: 'Reconcile Q4 journal entries and test Benford distribution',
          owns: ['reports/q4-reconciliation.md'],
          writes: true,
          doneWhen: 'Control totals balance and anomalies cite voucher IDs',
        },
      ],
    },
    {
      customAgents: [
        {
          id: 'gaap-reviewer',
          handle: 'GAAPReviewer',
          code: 'GR',
          path: '.crew/flashmob/q4-ledger-audit/forged/gaap-reviewer.md',
          domain: 'finance.forensic-accounting',
          archetype: 'verifier',
          priority: 65,
          writesAllowed: false,
          verifiedBy: 'none',
          toolingNeed: 'optional',
          skills: [],
        },
      ],
      lessonsResolver: (personaId, kind, meta) => {
        seenResolvers.push({ hook: 'lessons', personaId, kind, domain: meta && meta.domain });
        return `Past repo lessons: check period cutoff (${personaId})`;
      },
      userStyleResolver: (personaId, kind, meta) => {
        seenResolvers.push({ hook: 'style', personaId, kind, archetype: meta && meta.archetype });
        return `User style: BLUF (${personaId})`;
      },
      microSparkResolver: (personaId, kind, meta) => {
        seenResolvers.push({ hook: 'spark', personaId, kind, forged: Boolean(meta && meta.forged) });
        return `Micro-Spark: ${meta && meta.microsparkLens}`;
      },
    }
  );

  const worker = forensicPlan.members.find((m) => m.handle === 'forensic-auditor');
  const verifier = forensicPlan.members.find((m) => m.handle === 'gaap-reviewer');
  assert.ok(worker && verifier);
  assert.equal(worker.writes, true);
  assert.equal(worker.spawn, 'self');
  assert.deepEqual(worker.activePersonas, []);
  assert.deepEqual(worker.pluginDirs, []);
  assert.match(worker.brief, /reading \.crew\/flashmob\/q4-ledger-audit\/forged\/forensic-auditor\.md directly/);
  assert.match(worker.brief, /DOMAIN CONTRACT ForensicAuditor/);
  assert.match(worker.brief, /Past repo lessons: check period cutoff \(forensic-auditor\)/);
  assert.match(worker.brief, /User style: BLUF \(forensic-auditor\)/);

  assert.equal(verifier.kind, 'verifier');
  assert.equal(verifier.writes, false);
  assert.equal(verifier.spawn, 'research');
  assert.deepEqual(verifier.checks, ['forensic-auditor']);
  assert.deepEqual(verifier.activePersonas, []);
  assert.deepEqual(verifier.pluginDirs, []);
  assert.match(verifier.brief, /reading \.crew\/flashmob\/q4-ledger-audit\/forged\/gaap-reviewer\.md directly/);
  assert.equal(seenResolvers.length, 6);

  // Board audit validates forged worker + forged verifier end-to-end
  let liveBoard = appendBoardPost(
    forensicPlan.board,
    'q4-ledger-audit',
    4,
    'forensic-auditor',
    'coordinator',
    '[FORENSICAUDITOR-DONE] Reconciled 1,240 Q4 vouchers.'
  );
  liveBoard = appendBoardPost(
    liveBoard,
    'q4-ledger-audit',
    5,
    'gaap-reviewer',
    'forensic-auditor',
    '[APPROVED] Verified all 1,240 vouchers and ASC 606 cutoff controls.'
  );
  const auditRes = auditBoard({ boardText: liveBoard, plan: forensicPlan });
  assert.equal(auditRes.readyToLand, true);
  const auditWithoutPlan = auditBoard({ boardText: liveBoard });
  assert.equal(auditWithoutPlan.readyToLand, true);

  // Roster recognizes custom handles and 2-3 char HUD codes on plan & board
  const customList = [
    { id: 'forensic-auditor', handle: 'ForensicAuditor', code: 'FA', domain: 'finance.forensic-accounting', archetype: 'investigator', priority: 40 },
    { id: 'gaap-reviewer', handle: 'GAAPReviewer', code: 'GR', domain: 'finance.forensic-accounting', archetype: 'verifier', priority: 65 },
  ];
  assert.equal(roster.resolveRosterEntry('FA', { customAgents: customList }).id, 'forensic-auditor');
  assert.equal(roster.resolveRosterEntry('@gaap-reviewer', { customAgents: customList }).code, 'GR');
  const fromPlan = roster.formatEngagedRoster(roster.parseRosterFromPlanObject(forensicPlan), { customAgents: customList });
  assert.deepEqual(fromPlan.codes, ['FA', 'GR']);
  const fromBoard = roster.formatEngagedRoster(roster.parseRosterFromBoardText(liveBoard, { customAgents: customList }), { customAgents: customList });
  assert.deepEqual(fromBoard.codes, ['FA', 'GR']);

  // Stage-order validator blocks forged verifier from leading decomposition
  const badOrder = roster.validateAgentStageOrder(['headhoncho', 'gaap-reviewer', 'forensic-auditor'], {
    customAgents: customList,
    isBuildTask: true,
  });
  assert.equal(badOrder.ok, false);

  // 2. Light/advisory non-tool strategist pairs with built-in edgelord-redteam
  const cfoPlan = planFlashmob({
    name: 'cfo-board-prep',
    host: 'antigravity',
    slices: [
      {
        id: 'cfo-strategist',
        persona: {
          id: 'cfo-strategist',
          name: 'CFOStrategist',
          code: 'CF',
          domain: 'finance.cfo-fpa',
          archetype: 'strategist',
          toolingNeed: 'none',
        },
        summary: 'Draft Q4 SaaS unit-economics board memo',
        owns: ['docs/q4-board-memo.md'],
        writes: true,
        doneWhen: 'ARR bridge and Rule of 40 cohorts reconcile cleanly',
      },
    ],
  });
  assert.ok(cfoPlan.members.some((m) => m.kind === 'verifier' && m.handle === 'edgelord-redteam'));

  // 3. Fail-closed guards: verifier writes, strategist code writes, self-approval, forgeMode=off
  assert.throws(
    () =>
      planFlashmob({
        name: 'bad-v',
        host: 'antigravity',
        slices: [
          {
            id: 'bad-v',
            persona: { id: 'bad-v', name: 'BadV', domain: 'finance.cfo-fpa', archetype: 'verifier' },
            summary: 'Attempt write as verifier',
            owns: ['docs/memo.md'],
            writes: true,
            doneWhen: 'never',
          },
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'VerifierWriteForbidden'
  );
  assert.throws(
    () =>
      planFlashmob({
        name: 'bad-code',
        host: 'antigravity',
        slices: [
          {
            id: 'cfo-coder',
            persona: { id: 'cfo-coder', name: 'CFOCoder', domain: 'finance.cfo-fpa', archetype: 'strategist', toolingNeed: 'none' },
            summary: 'Attempt code write as strategist',
            owns: ['src/billing.ts'],
            writes: true,
            doneWhen: 'never',
          },
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'NonCodeLaneCodeWrite'
  );
  assert.throws(
    () =>
      planFlashmob({
        name: 'self-app',
        host: 'antigravity',
        slices: [
          {
            id: 'auditor-a',
            persona: { id: 'auditor-a', name: 'AuditorA', domain: 'finance.cfo-fpa', archetype: 'investigator', verifiedBy: 'auditor-a' },
            summary: 'Attempt self approval',
            owns: ['docs/memo.md'],
            writes: true,
            doneWhen: 'never',
          },
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'SelfApproval'
  );
  assert.throws(
    () =>
      planFlashmob(
        {
          name: 'forge-off',
          host: 'antigravity',
          slices: [
            {
              id: 'cfo-strategist',
              persona: { id: 'cfo-strategist', name: 'CFOStrategist', domain: 'finance.cfo-fpa', archetype: 'strategist', toolingNeed: 'none' },
              summary: 'Blocked by forgeMode=off',
              owns: ['docs/memo.md'],
              writes: true,
              doneWhen: 'never',
            },
          ],
        },
        { forgeMode: 'off' }
      ),
    (err) => err instanceof FlashmobError && err.code === 'ForgeDisabled'
  );

  // 4. Reviewer Round-1 regressions:
  // 4a. Read-only (writes: false) forged non-verifier slice compiles READ-ONLY brief without crashing
  const roInvestigatorPlan = planFlashmob({
    name: 'ro-forensic',
    host: 'antigravity',
    slices: [
      {
        id: 'forensic-auditor',
        persona: {
          id: 'forensic-auditor',
          name: 'ForensicAuditor',
          code: 'FA',
          domain: 'finance.forensic-accounting',
          archetype: 'investigator',
          toolingNeed: 'optional',
        },
        summary: 'Read-only scan of Q4 journal entries',
        owns: ['ledgers/q4.csv'],
        writes: false,
        doneWhen: 'Findings posted read-only',
      },
    ],
  });
  const roMember = roInvestigatorPlan.members.find((m) => m.handle === 'forensic-auditor');
  assert.equal(roMember.writes, false);
  assert.equal(roMember.spawn, 'research');
  assert.match(roMember.brief, /READ-ONLY/);
  assert.equal(roInvestigatorPlan.members.some((m) => m.kind === 'verifier'), false);

  // 4b. Fail-closed verifiedBy validation on invalid/reserved/traversal targets & writesAllowed=false non-'none'
  for (const badVb of ['headhoncho', 'rainmaker', 'coordinator', 'verifier-1', '../evil', 'foo --> bar', 'implement']) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'bad-vb',
          host: 'antigravity',
          slices: [
            {
              id: 'auditor-x',
              persona: {
                id: 'auditor-x',
                name: 'AuditorX',
                domain: 'finance.forensic-accounting',
                archetype: 'investigator',
                verifiedBy: badVb,
              },
              summary: 'Test invalid verifiedBy',
              owns: ['docs/x.md'],
              writes: true,
              doneWhen: 'never',
            },
          ],
        }),
      (err) => err instanceof FlashmobError
    );
  }
  assert.throws(
    () =>
      planFlashmob({
        name: 'ro-bad-vb',
        host: 'antigravity',
        slices: [
          {
            id: 'ro-auditor',
            persona: {
              id: 'ro-auditor',
              name: 'RoAuditor',
              domain: 'finance.forensic-accounting',
              archetype: 'verifier',
              writesAllowed: false,
              verifiedBy: 'edgelord-redteam',
            },
            summary: 'Read-only verifier cannot set verifiedBy!=none',
            owns: ['docs/x.md'],
            writes: false,
            doneWhen: 'never',
          },
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'InvalidVerifierTarget'
  );

  // 4c. Inline forged verifier with slice.id !== persona.id absorbs cleanly & syncs worker verified_by in lean brief
  const inlineAbsorbPlan = planFlashmob(
    {
      name: 'inline-absorb',
      host: 'antigravity',
      slices: [
        {
          id: 'audit-ledger',
          persona: {
            id: 'forensic-auditor',
            name: 'ForensicAuditor',
            domain: 'finance.forensic-accounting',
            archetype: 'investigator',
            verifiedBy: 'gaap-reviewer',
          },
          summary: 'Audit ledger',
          owns: ['reports/ledger.md'],
          writes: true,
          doneWhen: 'Balanced',
        },
        {
          id: 'review-ledger',
          persona: {
            id: 'gaap-reviewer',
            name: 'GAAPReviewer',
            domain: 'finance.forensic-accounting',
            archetype: 'verifier',
            agentPath: '.crew/agents/gaap-reviewer.md',
          },
          summary: 'Verify ledger audit',
          owns: ['reports/ledger.md'],
          writes: false,
          doneWhen: 'Verified',
        },
      ],
    },
    { promptWeight: 'lean' }
  );
  assert.equal(inlineAbsorbPlan.members.some((m) => m.handle === 'review-ledger'), false);
  const absorbedVerifier = inlineAbsorbPlan.members.find((m) => m.kind === 'verifier' && m.handle === 'gaap-reviewer');
  assert.ok(absorbedVerifier);
  assert.equal(absorbedVerifier.agentPath, '.crew/agents/gaap-reviewer.md');
  const writerLean = inlineAbsorbPlan.members.find((m) => m.handle === 'audit-ledger');
  assert.match(writerLean.brief, /verified_by=gaap-reviewer/);

  // 4d. String slice.persona resolves builtin checker skills & saved verifier ID collision disambiguates cleanly
  const stringPersonaReq = {
    name: 'reg-memo',
    host: 'antigravity',
    slices: [
      {
        id: 'draft-memo',
        persona: 'reg-strategist',
        summary: 'Draft regulatory memo',
        owns: ['docs/reg.md'],
        writes: true,
        doneWhen: 'Done',
      },
    ],
  };
  const regCustom = [
    {
      id: 'reg-strategist',
      handle: 'RegStrategist',
      code: 'RS',
      domain: 'regulatory.fda-dossier',
      archetype: 'strategist',
      toolingNeed: 'none',
    },
  ];
  assert.deepEqual(collectFlashmobRequestSkills(stringPersonaReq, { customAgents: regCustom }), ['redline-review']);

  // 4e. Roster guards: collapsed handle collision, lane-named forged slice ID, deduplicated derived HUD codes, strategist < verifier
  assert.equal(
    roster.resolveRosterEntry('Neck Beard', {
      customAgents: [{ id: 'custom-nb', handle: 'Neck Beard', code: 'CN' }],
    }),
    null
  );
  const laneNamedForgedPlan = planFlashmob({
    name: 'lane-id-forged',
    host: 'antigravity',
    slices: [
      {
        id: 'metrics',
        persona: {
          id: 'cfo-strategist',
          name: 'CFOStrategist',
          code: 'CF',
          domain: 'finance.cfo-fpa',
          archetype: 'strategist',
          toolingNeed: 'none',
        },
        summary: 'Draft SaaS metrics memo',
        owns: ['docs/metrics.md'],
        writes: true,
        doneWhen: 'Done',
      },
    ],
  });
  const laneNamedCodes = roster.formatEngagedRoster(roster.parseRosterFromPlanObject(laneNamedForgedPlan)).codes;
  assert.equal(laneNamedCodes.includes('MU'), false);
  assert.ok(laneNamedCodes.includes('CF'));

  const dedupCodes = roster.formatEngagedRoster(['forensic-auditor', 'financial-analyst'], {
    customAgents: [
      { id: 'forensic-auditor', handle: 'ForensicAuditor' },
      { id: 'financial-analyst', handle: 'FinancialAnalyst' },
    ],
  }).codes;
  assert.equal(new Set(dedupCodes).size, 2);

  const badStrategistOrder = roster.validateAgentStageOrder(
    ['headhoncho', 'propellerhead', 'gaap-reviewer', 'cfo-strategist'],
    {
      customAgents: [
        ...customList,
        { id: 'cfo-strategist', handle: 'CFOStrategist', code: 'CF', domain: 'finance.cfo-fpa', archetype: 'strategist', priority: 25 },
      ],
      isBuildTask: true,
    }
  );
  assert.equal(badStrategistOrder.ok, false);
});
