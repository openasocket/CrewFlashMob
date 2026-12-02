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
  assert.equal(verifier.skill, 'neckbeard-reviewer');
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
  const api = plan.members.find((m) => m.handle === 'api-fix');
  const ui = plan.members.find((m) => m.handle === 'ui-polish');
  assert.deepEqual(api.mustNotTouch, ['src/ui.tsx']);
  assert.deepEqual(ui.mustNotTouch, ['src/api.ts']);
  const verifiers = plan.members.filter((m) => m.kind === 'verifier').map((m) => m.handle);
  assert.deepEqual(verifiers, ['neckbeard-reviewer', 'hipster-verifier']);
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

test('verifiers group 1 per 4 slices of the same checker skill', () => {
  const slices = [1, 2, 3, 4, 5].map((i) => makeSlice(`slice-${i}`, 'implement', `src/f${i}.ts`, true));
  const plan = planFlashmob({ name: 'five-slices', host: 'cursor', slices });
  const verifiers = plan.members.filter((m) => m.kind === 'verifier');
  assert.equal(verifiers.length, 2);
  assert.equal(verifiers[0].handle, 'neckbeard-reviewer');
  assert.equal(verifiers[0].checks.length, 4);
  assert.equal(verifiers[1].handle, 'neckbeard-reviewer-2');
  assert.equal(verifiers[1].checks.length, 1);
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
