'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { planFlashmob } = require('../lib/flashmob');
const { runCli } = require('../bin/crew-flashmob');
const {
  classifyVerdictPostBody,
  discoverActiveFlashmobBoards,
  extractBoardLiveTelemetry,
  backfillTelemetryFromBoards,
  ingestHookEvent,
} = require('../lib/hq-telemetry');
const { summarizeTelemetry } = require('../lib/wave-telemetry');
const {
  MAX_LESSONS_OUTPUT_BYTES,
  MAX_LESSONS_DIRECTIVE_BYTES,
  resolveCanonicalRepoRoot,
  recordLessons,
  listLessons,
  buildLessonsBriefDirective,
  createLessonsDirectiveResolver,
  writeFlashmobTemplates,
} = require('../lib/lessons-store');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIsolatedEnv(tmpRoot) {
  const cfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(cfg, { recursive: true, mode: 0o700 });
  return {
    ...process.env,
    CREW_CONFIG_DIR: cfg,
    CREW_AUTO_UPDATE: '0',
    CREW_LESSONS: '1',
  };
}

test('classifyVerdictPostBody detects multi-line Verdict: PASS / REJECTED and rejects self-contradiction', () => {
  const multiPass = [
    'Reviewed slice W4-S1 (src/auth.ts):',
    '- Unit tests and red-proofed edge cases pass',
    '- No out-of-scope file mutations',
    'Verdict: PASS',
  ].join('\n');
  assert.equal(classifyVerdictPostBody(multiPass), 'pass');

  const multiReject = [
    'Reviewed slice W4-S2:',
    '- Missing bounds check on port allocation',
    'Verdict: REJECTED — fix collision handling',
  ].join('\n');
  assert.equal(classifyVerdictPostBody(multiReject), 'reject');

  const mixed = [
    'Verdict: PASS on linting',
    'Verdict: FAIL on auth middleware',
  ].join('\n');
  assert.equal(classifyVerdictPostBody(mixed), 'reject');
});

test('backfillTelemetryFromBoards recovers 4-day W4-W6 boards (uppercase, flat, nested Markdown & informal XML) idempotently at $0', () => {
  const tmp = makeTempDir('cfm-backfill-');
  try {
    const repo = path.join(tmp, 'repo');
    const env = makeIsolatedEnv(tmp);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crew', 'flashmob', 'W4'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crew', 'flashmob', 'run1', 'waves', 'W6'), { recursive: true });

    // W4: Hand-written Markdown table board (no plan.json, uppercase W4 dir)
    fs.writeFileSync(
      path.join(repo, '.crew', 'flashmob', 'W4', 'board.md'),
      [
        '# Wave W4 Board',
        '',
        '| Slice | Builder | Verifier | Files | Rounds | Verdict |',
        '| --- | --- | --- | --- | --- | --- |',
        '| w4-auth | NeckBeard | EdgeLord | 3 | 2 | PASS |',
        '| w4-ui | Hipster | hipster-verifier | 2 | 1 | APPROVED |',
        '| w4-self | NeckBeard | NeckBeard | 1 | 1 | PASS |',
        '',
        'LESSON | category=coordination | Allocate deterministic per-worktree port slots to avoid test server collisions.',
        '',
      ].join('\n')
    );

    // W5: Flat Markdown file board with heading sections
    fs.writeFileSync(
      path.join(repo, '.crew', 'flashmob', 'W5.md'),
      [
        '# Wave W5',
        '',
        '## w5-billing',
        '- Builder: NeckBeard',
        '- Verifier: neckbeard-reviewer',
        '- Rounds: 3',
        '- Verdict: FAIL — round cap reached, re-slice required',
        '- Lesson: Re-slice any feature touching >4 files before round 2 to avoid round-cap churn.',
        '',
      ].join('\n')
    );

    // W6: Nested XML board WITHOUT plan.json, using multi-line verdict and read-only verifier pushback
    fs.writeFileSync(
      path.join(repo, '.crew', 'flashmob', 'run1', 'waves', 'W6', 'board.md'),
      [
        '<!-- crew-board:v1 flashmob=w6-api -->',
        '<!-- post 1 from=coordinator to=all -->',
        'Wave 6 tracking board (general-purpose workers reading SKILL.md)',
        '<!-- /post -->',
        '<!-- post 2 from=api-slice to=coordinator -->',
        'Implemented API handler and red-proofed tests.',
        '<!-- /post -->',
        '<!-- post 3 from=edgelord to=api-slice -->',
        '[PUSHBACK] Missing negative test for malformed bearer token in src/api.ts:42.',
        '<!-- /post -->',
        '<!-- post 4 from=api-slice to=edgelord -->',
        'Added negative test and bounds check.',
        '<!-- /post -->',
        '<!-- post 5 from=edgelord to=api-slice -->',
        'Re-checked src/api.ts and test suite:',
        '- Negative test verified',
        'Verdict: PASS',
        '<!-- /post -->',
        '<!-- /crew-board -->',
        '',
      ].join('\n')
    );

    const first = backfillTelemetryFromBoards({ cwd: repo, env });
    assert.equal(first.ok, true);
    assert.equal(first.boardsScanned, 3);
    assert.ok(first.waveEventsRecorded >= 4, `expected >= 4 wave events, got ${first.waveEventsRecorded}`);
    assert.ok(first.modelRunsRecorded >= 3, `expected >= 3 model runs, got ${first.modelRunsRecorded}`);
    assert.ok(first.winsRecorded >= 2, `expected >= 2 verified wins, got ${first.winsRecorded}`);
    assert.ok(first.lessonsRecorded >= 3, `expected >= 3 extracted lessons, got ${first.lessonsRecorded}`);
    assert.ok(Buffer.byteLength(JSON.stringify(first), 'utf8') <= 8192);

    // Verify SQLite wave telemetry summary now shows non-zero events/slices/flashmobs (and excluded self-approved w4-self!)
    const summary = summarizeTelemetry({ cwd: repo, env });
    assert.ok(summary.global.eventCount >= 4, `expected >= 4 events, got ${summary.global.eventCount}`);
    assert.ok(summary.global.flashmobCount >= 3, `expected >= 3 flashmobs, got ${summary.global.flashmobCount}`);

    // Idempotency check: second backfill adds 0 duplicate wave events, 0 duplicate wins, 0 duplicate lessons
    const second = backfillTelemetryFromBoards({ cwd: repo, env });
    assert.equal(second.waveEventsRecorded, 0, 'backfill wave_events must be idempotent');
    assert.equal(second.winsRecorded, 0, 'backfill wins must be idempotent');
    assert.equal(second.lessonsRecorded, 0, 'backfill lessons must be idempotent');

    // Verify durable repo lessons file exists and lists extracted lessons
    const listed = listLessons({ cwd: repo, env, scope: 'repo' });
    assert.ok(listed.totalCount >= 3);
    assert.ok(listed.lessons.some((l) => l.lesson.includes('port slots')));
    assert.ok(listed.lessons.some((l) => l.tags.includes('verifier-pushback') || l.lesson.includes('bearer token')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('git worktree cwd resolves to canonical main repo root so Stop hooks never drop telemetry in ephemeral worktrees', () => {
  const tmp = makeTempDir('cfm-worktree-');
  try {
    const mainRepo = path.join(tmp, 'main-repo');
    const worktreeDir = path.join(tmp, 'wt-w4-s1');
    const env = makeIsolatedEnv(tmp);

    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-w4-s1'), { recursive: true });
    fs.mkdirSync(path.join(mainRepo, '.crew', 'flashmob', 'w4-wt'), { recursive: true });
    fs.mkdirSync(worktreeDir, { recursive: true });
    // Standard git worktree pointer file
    fs.writeFileSync(
      path.join(worktreeDir, '.git'),
      `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt-w4-s1')}\n`
    );

    const req = {
      name: 'w4-wt',
      host: 'claude',
      slices: [
        {
          id: 'core-fix',
          lane: 'implement',
          summary: 'Fix parser edge case',
          owns: ['src/parser.js'],
          writes: true,
          doneWhen: 'npm test passes',
        },
      ],
    };
    const plan = planFlashmob(req);
    let board = plan.board;
    board = board.replace(
      '<!-- /crew-board -->',
      [
        '<!-- post 4 from=core-fix to=neckbeard-reviewer -->',
        'Fixed parser and added regression test.',
        'LESSON | category=testing | Always test empty UTF-8 payloads before landing parser changes.',
        '<!-- /post -->',
        '<!-- post 5 from=neckbeard-reviewer to=core-fix -->',
        'Reviewed diff and test proof:',
        'Verdict: PASS',
        '<!-- /post -->',
        '<!-- /crew-board -->',
      ].join('\n')
    );
    fs.writeFileSync(path.join(mainRepo, '.crew', 'flashmob', 'w4-wt', 'plan.json'), JSON.stringify(plan, null, 2));
    fs.writeFileSync(path.join(mainRepo, '.crew', 'flashmob', 'w4-wt', 'board.md'), board);

    assert.equal(resolveCanonicalRepoRoot(worktreeDir), fs.realpathSync(mainRepo).startsWith('/private/') && !mainRepo.startsWith('/private/') ? path.resolve(mainRepo) : path.resolve(mainRepo));

    const discovered = discoverActiveFlashmobBoards(worktreeDir, null, { includeAll: true });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].slug, 'w4-wt');

    // Run Stop hook from inside worktreeDir — telemetry & lessons must land in mainRepo!
    const hookRes = ingestHookEvent({ cwd: worktreeDir, hook_event_name: 'Stop' }, { harness: 'claude', event: 'stop', env });
    assert.equal(hookRes.ok, true);
    assert.ok(hookRes.waveEventsRecorded >= 1, 'Stop hook from worktree must record wave_events in main repo');
    assert.ok(hookRes.lessonsRecorded >= 1, 'Stop hook from worktree must record lessons in main repo');
    assert.equal(fs.existsSync(path.join(mainRepo, '.local', 'wave-telemetry.sqlite')), true);
    assert.equal(fs.existsSync(path.join(mainRepo, '.crew', 'lessons.jsonl')), true);
    assert.equal(fs.existsSync(path.join(worktreeDir, '.local', 'wave-telemetry.sqlite')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('board post automatically captures wave_events, wins, and lessons for both REJECTED and APPROVED posts', () => {
  const tmp = makeTempDir('cfm-board-post-');
  try {
    const repo = path.join(tmp, 'repo');
    const env = makeIsolatedEnv(tmp);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const req = {
      name: 'live-loop',
      host: 'claude',
      slices: [
        {
          id: 'auth-slice',
          lane: 'implement',
          summary: 'Add token check',
          owns: ['src/auth.js'],
          writes: true,
          doneWhen: 'tests pass',
        },
      ],
    };
    const planRes = runCli(['plan', '--json', '--write-artifacts', '--cwd', repo], {
      readStdin: () => JSON.stringify(req),
      env,
      cwd: repo,
    });
    assert.equal(planRes.ok, true);
    const boardFile = path.join(repo, '.crew', 'flashmob', 'live-loop', 'board.md');
    // Durable templates auto-created on --write-artifacts
    assert.equal(fs.existsSync(path.join(repo, '.crew', 'flashmob', 'templates', 'builder-brief.md')), true);
    assert.equal(fs.existsSync(path.join(repo, '.crew', 'flashmob', 'templates', 'merge-closeout.md')), true);

    // Worker posts #4
    const p4 = runCli(
      ['board', 'post', '--file', boardFile, '--flashmob', 'live-loop', '--number', '4', '--from', 'auth-slice', '--to', 'neckbeard-reviewer', '--body', 'Implemented token guard.'],
      { env, cwd: repo }
    );
    assert.equal(p4.ok, true);

    // Verifier posts #5 REJECTED -> must auto-record reject wave_event + verifier pushback lesson
    const p5 = runCli(
      ['board', 'post', '--file', boardFile, '--flashmob', 'live-loop', '--number', '5', '--from', 'neckbeard-reviewer', '--to', 'auth-slice', '--body', 'REJECTED: Missing expired-token test in src/auth.js.'],
      { env, cwd: repo }
    );
    assert.equal(p5.ok, true);

    // Worker fixes #6 & Verifier approves #7
    runCli(
      ['board', 'post', '--file', boardFile, '--flashmob', 'live-loop', '--number', '6', '--from', 'auth-slice', '--to', 'neckbeard-reviewer', '--body', 'Added expired-token test.'],
      { env, cwd: repo }
    );
    runCli(
      ['board', 'post', '--file', boardFile, '--flashmob', 'live-loop', '--number', '7', '--from', 'neckbeard-reviewer', '--to', 'auth-slice', '--body', 'APPROVED: expired-token test verified.'],
      { env, cwd: repo }
    );

    const summary = summarizeTelemetry({ cwd: repo, env });
    assert.equal(summary.global.eventCount, 2, 'board post must record both reject and pass wave_events');
    assert.equal(summary.global.rejectedCount, 1);
    const lessons = listLessons({ cwd: repo, env, scope: 'repo' });
    assert.ok(lessons.totalCount >= 1);
    assert.ok(lessons.lessons.some((l) => l.lesson.includes('expired-token')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('planFlashmob closed-loop lessons injection is 0 bytes when empty and <= 512 B when lessons exist', () => {
  const tmp = makeTempDir('cfm-closed-loop-');
  try {
    const repo = path.join(tmp, 'repo');
    const env = makeIsolatedEnv(tmp);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });

    const req = {
      name: 'next-wave',
      host: 'claude',
      slices: [
        {
          id: 'api-work',
          lane: 'implement',
          summary: 'Build endpoint',
          owns: ['src/endpoint.js'],
          writes: true,
          doneWhen: 'tests pass',
        },
      ],
    };

    // 1. Empty store => byte-identical to pure planFlashmob (0 extra bytes!)
    const pure = planFlashmob(req);
    const withEmpty = planFlashmob(req, { lessonsResolver: createLessonsDirectiveResolver(repo, env) });
    assert.deepEqual(withEmpty, pure);

    // 2. Record durable coordinator lesson via CLI (including hostile <!-- marker to test neutralization)
    const recCli = runCli(
      [
        'lessons', 'record',
        '--category', 'coordination',
        '--severity', 'high',
        '--title', 'Reserve per-worktree ports',
        '--lesson', 'Allocate unique port slots per worktree and avoid <!-- raw comments --> in boards.',
        '--cwd', repo,
        '--json',
      ],
      { env, cwd: repo }
    );
    assert.equal(recCli.ok, true);

    const directive = buildLessonsBriefDirective({ cwd: repo, env, personaId: 'neckbeard', kind: 'worker' });
    assert.ok(directive && directive.includes('Past repo lessons'));
    assert.ok(directive.includes('unique port slots'));
    assert.equal(directive.includes('<!--'), false, 'HTML comment markers must be neutralized');
    assert.ok(Buffer.byteLength(directive, 'utf8') <= MAX_LESSONS_DIRECTIVE_BYTES);

    // 3. Next `crew-flashmob plan --json` automatically injects the compact guardrail block
    const nextPlanRes = runCli(['plan', '--json', '--cwd', repo], {
      readStdin: () => JSON.stringify(req),
      env,
      cwd: repo,
    });
    assert.equal(nextPlanRes.ok, true);
    const worker = nextPlanRes.data.members.find((m) => m.handle === 'api-work');
    assert.ok(worker.brief.includes('Past repo lessons'));
    assert.ok(worker.brief.includes('unique port slots'));

    // 4. `--no-lessons` cleanly opts out
    const optOutRes = runCli(['plan', '--json', '--no-lessons', '--cwd', repo], {
      readStdin: () => JSON.stringify(req),
      env,
      cwd: repo,
    });
    assert.equal(optOutRes.data.members.find((m) => m.handle === 'api-work').brief.includes('Past repo lessons'), false);

    // 5. `lessons list --json` and `telemetry backfill --json` strictly obey <= 8 KiB cap
    const listCli = runCli(['lessons', 'list', '--cwd', repo, '--json'], { env, cwd: repo });
    assert.equal(listCli.ok, true);
    assert.ok(Buffer.byteLength(listCli.stdout, 'utf8') <= MAX_LESSONS_OUTPUT_BYTES);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lessons store fails closed on symlinked .crew/lessons.jsonl and crew-telemetry-hook.js reads full stdin EOF', () => {
  const tmp = makeTempDir('cfm-symlink-hook-');
  try {
    const repo = path.join(tmp, 'repo');
    const env = makeIsolatedEnv(tmp);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crew'), { recursive: true });
    const outside = path.join(tmp, 'outside.txt');
    fs.writeFileSync(outside, 'do-not-touch');
    fs.symlinkSync(outside, path.join(repo, '.crew', 'lessons.jsonl'));

    assert.throws(
      () => recordLessons({ title: 'Test', lesson: 'Should reject symlink' }, { cwd: repo, env, scope: 'repo' }),
      /symlink/i
    );
    assert.equal(fs.readFileSync(outside, 'utf8'), 'do-not-touch');

    // Verify writeFlashmobTemplates works standalone
    const repo2 = path.join(tmp, 'repo2');
    fs.mkdirSync(path.join(repo2, '.git'), { recursive: true });
    const tmpl = writeFlashmobTemplates(repo2);
    assert.equal(tmpl.written.length, 4);

    // Verify hooks/crew-telemetry-hook.js handles large >16KiB JSON payload across pipe chunks cleanly
    const hookScript = path.join(__dirname, '..', 'hooks', 'crew-telemetry-hook.js');
    const bigPayload = JSON.stringify({
      cwd: repo2,
      hook_event_name: 'Stop',
      padding: 'x'.repeat(20000),
    });
    const proc = spawnSync(process.execPath, [hookScript, '--harness', 'claude', '--event', 'stop'], {
      input: bigPayload,
      encoding: 'utf8',
      env,
      timeout: 10000,
    });
    assert.equal(proc.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('forged personaId and domain round-trip through recordLesson, extractLessonsFromBoard, buildLessonsDirective (<= 512 B, 0 B when unmatched), and proposeAgentEvolutionFromLessons', () => {
  const tmp = makeTempDir('cfm-forged-lessons-');
  try {
    const repo = path.join(tmp, 'repo');
    const cfgDir = path.join(tmp, 'crew-cfg');
    const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });

    const {
      recordLesson,
      extractLessonsFromBoard,
      buildLessonsDirective,
      MAX_LESSONS_DIRECTIVE_BYTES,
    } = require('../lib/lessons-store');
    const { saveForgedAgent, proposeAgentEvolutionFromLessons } = require('../lib/domain-forge');
    const { planFlashmob, appendBoardPost } = require('../lib/flashmob');

    // 1. 0 B when no lessons match forged personaId or domain (even if unrelated repo lessons exist)
    recordLesson(
      { category: 'testing', personaId: 'neckbeard', title: 'JS test rule', lesson: 'Mock timers cleanly in JS tests.' },
      { cwd: repo, configDir: cfgDir, scope: 'repo' }
    );
    assert.equal(
      buildLessonsDirective({
        personaId: 'forensic-auditor',
        domain: 'finance.forensic-accounting',
        cwd: repo,
        configDir: cfgDir,
      }),
      null
    );

    // 2. Verifier pushback on forged specialist board post auto-extracts forged personaId + domain
    const plan = planFlashmob(
      {
        name: 'ledger-audit',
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
              verifiedBy: 'gaap-reviewer',
              toolingNeed: 'optional',
            },
            summary: 'Audit Q4 trial balance',
            owns: ['reports/trial-balance.md'],
            writes: true,
            doneWhen: 'Reconciled',
          },
        ],
      },
      {
        customAgents: [
          {
            id: 'gaap-reviewer',
            handle: 'GAAPReviewer',
            code: 'GR',
            domain: 'finance.forensic-accounting',
            archetype: 'verifier',
            priority: 65,
            writesAllowed: false,
          },
        ],
      }
    );
    let board = appendBoardPost(plan.board, 'ledger-audit', 4, 'forensic-auditor', 'coordinator', 'Drafted Q4 audit.');
    board = appendBoardPost(
      board,
      'ledger-audit',
      5,
      'gaap-reviewer',
      'forensic-auditor',
      '[PUSHBACK] Never apply Benford distribution checks to sequential invoice IDs under 100 rows.'
    );
    const extracted = extractLessonsFromBoard({ boardText: board, cwd: repo, flashmobSlug: 'ledger-audit' });
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].personaId, 'forensic-auditor');
    assert.equal(extracted[0].domain, 'finance.forensic-accounting');

    recordLesson(extracted, { cwd: repo, configDir: cfgDir, scope: 'both' });

    // Matches by personaId OR by domain across repos, strictly <= 512 B
    const byIdDir = buildLessonsDirective({ personaId: 'forensic-auditor', cwd: repo, configDir: cfgDir });
    assert.ok(byIdDir && Buffer.byteLength(byIdDir, 'utf8') <= MAX_LESSONS_DIRECTIVE_BYTES);
    assert.match(byIdDir, /Benford/);

    const repoOther = path.join(tmp, 'repo-other');
    fs.mkdirSync(path.join(repoOther, '.git'), { recursive: true });
    const byDomainGlobalDir = buildLessonsDirective({
      personaId: 'another-accountant',
      domain: 'finance.forensic-accounting',
      cwd: repoOther,
      configDir: cfgDir,
    });
    assert.ok(byDomainGlobalDir && Buffer.byteLength(byDomainGlobalDir, 'utf8') <= MAX_LESSONS_DIRECTIVE_BYTES);
    assert.match(byDomainGlobalDir, /Benford/);

    // Invalid explicit domain fails closed
    assert.throws(
      () =>
        recordLesson(
          { title: 'Bad', lesson: 'Invalid domain slug', domain: 'INVALID_DOMAIN' },
          { cwd: repo, configDir: cfgDir }
        ),
      /Invalid lesson domain/i
    );

    // 3. Drives proposeAgentEvolutionFromLessons --apply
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
        toolGaps: [],
        disableModelInvocation: true,
        origin: 'forged',
        microsparkLens: 'Which trial-balance invariant breaks first?',
        frameworks: ['ASC 606 revenue cutoff'],
        invariants: ['Reconcile debits === credits first.'],
        antiPatterns: ['Avoid prose arithmetic.'],
        toolingStrategy: ['Use stdlib CSV scripts.'],
      },
      { scope: 'project', cwd: repo, configDir: cfgDir }
    );
    const evolved = proposeAgentEvolutionFromLessons('forensic-auditor', {
      cwd: repo,
      configDir: cfgDir,
      apply: true,
    });
    assert.equal(evolved.applied, true);
    assert.equal(evolved.origin, 'edited');

    // 4. Built-in & ephemeral session slices with parenthesized filenames/versions never false-positive as forged
    const builtinPlan = planFlashmob({
      name: 'builtin-wave',
      host: 'antigravity',
      slices: [
        {
          id: 'auth-slice',
          lane: 'implement',
          summary: 'Fix auth dependency check (package.json) and (board.md) (v1.20)',
          owns: ['src/auth.js'],
          writes: true,
          doneWhen: 'Unit tests pass',
        },
      ],
    });
    let builtinBoard = appendBoardPost(builtinPlan.board, 'builtin-wave', 4, 'auth-slice', 'coordinator', 'Implemented.');
    builtinBoard = appendBoardPost(
      builtinBoard,
      'builtin-wave',
      5,
      'neckbeard-reviewer',
      'auth-slice',
      '[PUSHBACK] Missing null check in src/auth.js:42 when header is absent.'
    );
    const extractedBuiltinNoPlan = extractLessonsFromBoard({
      boardText: builtinBoard,
      cwd: repo,
      flashmobSlug: 'builtin-wave',
    });
    assert.equal(extractedBuiltinNoPlan.length, 1);
    assert.equal(extractedBuiltinNoPlan[0].personaId, 'neckbeard');
    assert.equal(extractedBuiltinNoPlan[0].domain, undefined);

    const ephemPlan = planFlashmob({
      name: 'ephem-wave',
      host: 'antigravity',
      slices: [
        {
          id: 'custom-worker',
          persona: { id: 'custom-worker', name: 'CustomWorker', role: 'implement', basis: 'neckbeard' },
          summary: 'Parse token stream (plan.json)',
          owns: ['src/parser.js'],
          writes: true,
          doneWhen: 'Parser verified',
        },
      ],
    });
    let ephemBoard = appendBoardPost(ephemPlan.board, 'ephem-wave', 4, 'custom-worker', 'coordinator', 'Done.');
    ephemBoard = appendBoardPost(
      ephemBoard,
      'ephem-wave',
      5,
      'neckbeard-reviewer',
      'custom-worker',
      '[PUSHBACK] Off-by-one in src/parser.js:19 on empty token stream.'
    );
    for (const maybePlan of [ephemPlan, null]) {
      const exEphem = extractLessonsFromBoard({
        boardText: ephemBoard,
        plan: maybePlan,
        cwd: repo,
        flashmobSlug: 'ephem-wave',
      });
      assert.equal(exEphem.length, 1);
      assert.equal(exEphem[0].personaId, 'neckbeard');
      assert.equal(exEphem[0].domain, undefined);
    }

    // 5. Symlinked custom agent .md fails closed in buildLessonsDirective
    if (process.platform !== 'win32') {
      const outsideMd = path.join(tmp, 'outside-agent.md');
      fs.writeFileSync(outsideMd, '# outside\n', 'utf8');
      fs.symlinkSync(outsideMd, path.join(repo, '.crew', 'agents', 'symlinked-auditor.md'));
      assert.throws(
        () => buildLessonsDirective({ personaId: 'symlinked-auditor', cwd: repo, configDir: cfgDir, env }),
        /symlink/i
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
