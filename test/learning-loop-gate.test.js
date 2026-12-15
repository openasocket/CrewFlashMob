'use strict';
/**
 * HARD RELEASE GATE: Continuous Learning Loop, Auto-Telemetry & Durable Lessons Gate
 * (`npm run test:learning-loop`, required by `npm run test:release`, `prepublishOnly`, and CI).
 *
 * Guarantees CrewFlashMob NEVER regresses into silent `events=0 / slices=0 / flashmobs=0`
 * or lost cross-wave lessons on Claude Code or any supported harness:
 *   1. Zero-opt-in automatic capture across every coordinator lifecycle entrypoint
 *      (`board post`, `wave ingest-output`, `wave next`, `board audit`) — never relying
 *      on manual `telemetry record` / `models record` / `wins record` calls.
 *   2. Claude Code (`Stop` + `SessionEnd`) and Codex (`notify`) hook installation wiring
 *      plus real subprocess execution of `hooks/crew-telemetry-hook.js` with >64 KiB
 *      multi-chunk stdin payloads (exit 0, 0 stdout bytes).
 *   3. Git worktree (absolute & relative `gitdir:`) and subdirectory resolution back to
 *      the canonical main repo root so ephemeral worktrees never orphan telemetry or lessons.
 *   4. Multi-format board discovery & `$0` idempotent `telemetry backfill` across standard
 *      XML, informal XML without `plan.json`, uppercase Markdown tables, and flat wave
 *      files — while strictly forbidding self-approval and rejecting self-contradictory
 *      verdicts.
 *   5. Closed-loop learning injection into future `planFlashmob()` briefs (0 B when empty,
 *      <= 512 B with both durable repo lessons AND live `recommendWavePolicy` sizing hints
 *      when present, neutralizing `<!--`/`-->`) + non-destructive durable coordinator
 *      templates under `.crew/flashmob/templates/`.
 *   6. Two-axis cap compliance (`<= 8 KiB` CLI JSON even under heavy stress, 4 MiB / 1000
 *      disk/count canonical mirrors) and fail-closed symlink defenses.
 *   7. Package scripts (`test:learning-loop` in `test:release` & `prepublishOnly`),
 *      CI workflow enforcement (blocking hard-gate job + Node 18/20/22 matrix), `AGENTS.md`,
 *      `docs/LIMITS-AND-CAPS.md`, and `skills/crew-flashmob/SKILL.md` lockstep.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { planFlashmob } = require('../lib/flashmob');
const { runCli } = require('../bin/crew-flashmob');
const { syncAllHarnesses } = require('../scripts/install-all');
const {
  classifyVerdictPostBody,
  discoverActiveFlashmobBoards,
  backfillTelemetryFromBoards,
  ingestHookEvent,
  readWinsFromFile,
} = require('../lib/hq-telemetry');
const {
  recordWaveEvents,
  summarizeTelemetry,
  recommendWavePolicy,
  MAX_TELEMETRY_OUTPUT_BYTES,
} = require('../lib/wave-telemetry');
const { listModelRuns } = require('../lib/model-profiles');
const {
  MAX_LESSONS_OUTPUT_BYTES,
  MAX_LESSONS_DIRECTIVE_BYTES,
  MAX_LESSONS_FILE_BYTES,
  MAX_LESSON_LINE_BYTES,
  MAX_LESSONS_COUNT,
  resolveCanonicalRepoRoot,
  recordLessons,
  listLessons,
  buildLessonsBriefDirective,
  createLessonsDirectiveResolver,
  writeFlashmobTemplates,
} = require('../lib/lessons-store');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'cfm-learning-gate-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIsolatedEnv(tmpRoot, extra = {}) {
  const cfg = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(cfg, { recursive: true, mode: 0o700 });
  return {
    ...process.env,
    HOME: tmpRoot,
    CREW_CONFIG_DIR: cfg,
    CREW_AUTO_UPDATE: '0',
    CREW_LESSONS: '1',
    ...extra,
  };
}

function makeSingleSliceReq(name, sliceId = 'api-slice', owns = ['src/api.js']) {
  return {
    name,
    host: 'claude',
    slices: [
      {
        id: sliceId,
        lane: 'implement',
        summary: `Implement ${sliceId}`,
        owns,
        writes: true,
        doneWhen: 'tests pass',
      },
    ],
  };
}

test('LEARNING LOOP GATE 1: Zero-opt-in auto-capture works across board post, wave ingest-output, wave next, and board audit without manual telemetry calls', () => {
  const tmp = makeTempDir('cfm-lg1-');
  try {
    const env = makeIsolatedEnv(tmp);

    // 1A. `board post` path (explicit LESSON + REJECTED + APPROVED)
    const repoA = path.join(tmp, 'repo-board-post');
    fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
    const reqA = makeSingleSliceReq('gate1-post', 'auth-slice', ['src/auth.js']);
    const planA = runCli(['plan', '--json', '--write-artifacts', '--cwd', repoA], {
      readStdin: () => JSON.stringify(reqA),
      env,
      cwd: repoA,
    });
    assert.equal(planA.ok, true);
    const boardA = path.join(repoA, '.crew', 'flashmob', 'gate1-post', 'board.md');
    const verifierA = planA.data.members.find((m) => m.kind === 'verifier').handle;

    assert.equal(
      runCli(
        [
          'board', 'post', '--file', boardA, '--flashmob', 'gate1-post', '--number', '4',
          '--from', 'auth-slice', '--to', verifierA,
          '--body', 'Implemented auth check.\nLESSON | category=security | Validate JWT issuer and audience before trusting claims.',
        ],
        { env, cwd: repoA }
      ).ok,
      true
    );
    assert.equal(
      runCli(
        [
          'board', 'post', '--file', boardA, '--flashmob', 'gate1-post', '--number', '5',
          '--from', verifierA, '--to', 'auth-slice',
          '--body', 'REJECTED: Missing expired-token regression test in src/auth.js.',
        ],
        { env, cwd: repoA }
      ).ok,
      true
    );
    assert.equal(
      runCli(
        [
          'board', 'post', '--file', boardA, '--flashmob', 'gate1-post', '--number', '6',
          '--from', 'auth-slice', '--to', verifierA,
          '--body', 'Added expired-token regression test.',
        ],
        { env, cwd: repoA }
      ).ok,
      true
    );
    assert.equal(
      runCli(
        [
          'board', 'post', '--file', boardA, '--flashmob', 'gate1-post', '--number', '7',
          '--from', verifierA, '--to', 'auth-slice',
          '--body', 'APPROVED: Expired-token test and issuer validation verified.',
        ],
        { env, cwd: repoA }
      ).ok,
      true
    );

    const sumA = summarizeTelemetry({ cwd: repoA, env });
    assert.equal(sumA.global.eventCount, 2, 'board post must auto-record both reject and pass wave_events');
    assert.equal(sumA.global.uniqueSliceCount, 1);
    assert.equal(sumA.global.flashmobCount, 1);
    assert.equal(sumA.global.rejectedCount, 1);
    assert.equal(sumA.global.acceptedCount, 1);
    assert.ok(listModelRuns({ env }).runs.length >= 1, 'board post must auto-record live model_runs');
    const winsA = readWinsFromFile(path.join(env.CREW_CONFIG_DIR, 'telemetry', 'wins.jsonl'), path.join(env.CREW_CONFIG_DIR, 'telemetry'));
    assert.ok(winsA.some((w) => w.verified && w.title.includes('auth-slice')), 'board post must auto-harvest verified delivery win');
    const lessonsA = listLessons({ cwd: repoA, env, scope: 'repo' });
    assert.ok(lessonsA.lessons.some((l) => l.lesson.includes('JWT issuer')), 'board post must auto-harvest explicit LESSON');
    assert.ok(lessonsA.lessons.some((l) => l.lesson.includes('expired-token')), 'board post must auto-harvest verifier REJECTED pushback');
    const globalLessonsA = listLessons({ cwd: repoA, env, scope: 'global' });
    assert.ok(globalLessonsA.totalCount >= 2, 'auto-harvested lessons must also persist to global store');

    // 1B. `wave ingest-output` + `wave next` + `board audit` path
    const envB = makeIsolatedEnv(path.join(tmp, 'env-b'));
    const repoB = path.join(tmp, 'repo-wave');
    fs.mkdirSync(path.join(repoB, '.git'), { recursive: true });
    const reqB = makeSingleSliceReq('gate1-wave', 'db-slice', ['src/db.js']);
    const planB = runCli(['plan', '--json', '--write-artifacts', '--cwd', repoB], {
      readStdin: () => JSON.stringify(reqB),
      env: envB,
      cwd: repoB,
    });
    assert.equal(planB.ok, true);
    const boardB = path.join(repoB, '.crew', 'flashmob', 'gate1-wave', 'board.md');
    const planBFile = path.join(repoB, '.crew', 'flashmob', 'gate1-wave', 'plan.json');
    const verifierB = planB.data.members.find((m) => m.kind === 'verifier').handle;

    // Worker posts LESSON via `wave ingest-output` (even WITHOUT --record-live!)
    assert.equal(
      runCli(
        [
          'wave', 'ingest-output', '--file', boardB, '--plan', planBFile, '--cwd', repoB,
          '--from', 'db-slice', '--to', verifierB,
          '--body', 'Migrated SQLite busy timeout.\nLESSON | category=infra | Always set busy_timeout >= 5000ms before WAL queries.',
        ],
        { env: envB, cwd: repoB }
      ).ok,
      true
    );
    assert.ok(
      listLessons({ cwd: repoB, env: envB, scope: 'repo' }).lessons.some((l) => l.lesson.includes('busy_timeout')),
      'wave ingest-output must auto-harvest worker LESSON lines even without --record-live'
    );

    // Verifier posts REJECTED via `wave ingest-output` -> records reject wave_event + pushback lesson
    assert.equal(
      runCli(
        [
          'wave', 'ingest-output', '--file', boardB, '--plan', planBFile, '--cwd', repoB,
          '--from', verifierB, '--to', 'db-slice',
          '--body', 'REJECTED: Missing busy_timeout negative test on locked DB handle.',
        ],
        { env: envB, cwd: repoB }
      ).ok,
      true
    );
    assert.equal(summarizeTelemetry({ cwd: repoB, env: envB }).global.rejectedCount, 1);
    assert.ok(
      listLessons({ cwd: repoB, env: envB, scope: 'repo' }).lessons.some((l) => l.lesson.includes('locked DB handle')),
      'wave ingest-output must auto-harvest verifier REJECTED lessons'
    );

    // Worker fixes + verifier approves -> `wave next` settles ready_to_land & auto-records full telemetry
    assert.equal(
      runCli(
        [
          'wave', 'ingest-output', '--file', boardB, '--plan', planBFile, '--cwd', repoB,
          '--from', 'db-slice', '--to', verifierB,
          '--body', 'Added locked DB busy_timeout test.',
        ],
        { env: envB, cwd: repoB }
      ).ok,
      true
    );
    assert.equal(
      runCli(
        [
          'wave', 'ingest-output', '--file', boardB, '--plan', planBFile, '--cwd', repoB,
          '--from', verifierB, '--to', 'db-slice',
          '--body', 'APPROVED: Locked DB test passes cleanly.',
        ],
        { env: envB, cwd: repoB }
      ).ok,
      true
    );
    const nextRes = runCli(['wave', 'next', '--file', boardB, '--plan', planBFile, '--cwd', repoB, '--json'], {
      env: envB,
      cwd: repoB,
    });
    assert.equal(nextRes.ok, true);
    assert.equal(nextRes.data.state, 'ready_to_land');
    assert.equal(summarizeTelemetry({ cwd: repoB, env: envB }).global.eventCount, 2);
    assert.ok(listModelRuns({ env: envB }).runs.length >= 1, 'wave next ready_to_land must auto-record model_runs');

    // 1C. `board audit` auto-records on fresh repo; `--no-record` cleanly opts out
    const envC = makeIsolatedEnv(path.join(tmp, 'env-c'));
    const repoC = path.join(tmp, 'repo-audit');
    fs.mkdirSync(path.join(repoC, '.git'), { recursive: true });
    const planC = planFlashmob(makeSingleSliceReq('gate1-audit', 'cli-slice', ['bin/cli.js']));
    const verC = planC.members.find((m) => m.kind === 'verifier').handle;
    const boardCText = planC.board.replace(
      '<!-- /crew-board -->',
      [
        `<!-- post 4 from=cli-slice to=${verC} -->`,
        'Wired CLI parser.\nLESSON | category=testing | Always cover unknown flag rejection.',
        '<!-- /post -->',
        `<!-- post 5 from=${verC} to=cli-slice -->`,
        'APPROVED: Flag parser and negative tests verified.',
        '<!-- /post -->',
        '<!-- /crew-board -->',
      ].join('\n')
    );
    const dirC = path.join(repoC, '.crew', 'flashmob', 'gate1-audit');
    fs.mkdirSync(dirC, { recursive: true });
    fs.writeFileSync(path.join(dirC, 'plan.json'), JSON.stringify(planC, null, 2));
    fs.writeFileSync(path.join(dirC, 'board.md'), boardCText);

    const noRecAudit = runCli(
      ['board', 'audit', '--file', path.join(dirC, 'board.md'), '--plan', path.join(dirC, 'plan.json'), '--no-record', '--cwd', repoC, '--json'],
      { env: envC, cwd: repoC }
    );
    assert.equal(noRecAudit.ok, true);
    assert.equal(summarizeTelemetry({ cwd: repoC, env: envC }).global.eventCount, 0, '--no-record must opt out cleanly');

    const recAudit = runCli(
      ['board', 'audit', '--file', path.join(dirC, 'board.md'), '--plan', path.join(dirC, 'plan.json'), '--cwd', repoC, '--json'],
      { env: envC, cwd: repoC }
    );
    assert.equal(recAudit.ok, true);
    assert.equal(summarizeTelemetry({ cwd: repoC, env: envC }).global.eventCount, 1, 'board audit must auto-record wave_events');
    assert.ok(listModelRuns({ env: envC }).runs.length >= 1, 'board audit must auto-record model_runs');
    assert.ok(listLessons({ cwd: repoC, env: envC, scope: 'repo' }).lessons.some((l) => l.lesson.includes('unknown flag')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LEARNING LOOP GATE 2: install-all wires Claude Stop/SessionEnd & Codex notify hooks cleanly and hook subprocess handles >64 KiB stdin EOF with 0 stdout', () => {
  const tmp = makeTempDir('cfm-lg2-');
  try {
    const fakeHome = path.join(tmp, 'home');
    const claudeDir = path.join(fakeHome, '.claude');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    // Seed custom user hook in Claude settings.json to verify non-destructive merge
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo user-custom-stop' }] }],
        },
      }, null, 2)
    );

    const env = makeIsolatedEnv(tmp, {
      HOME: fakeHome,
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexDir,
    });

    // Run installer twice to prove idempotency
    for (let pass = 0; pass < 2; pass += 1) {
      const report = syncAllHarnesses({
        home: fakeHome,
        env,
        harnesses: ['claude', 'codex'],
        linkBin: false,
      });
      assert.ok(Array.isArray(report.results) && report.results.length === 2, `install-all pass ${pass + 1} must report both harnesses`);
      for (const h of report.results) {
        assert.equal(h.detected, true, `${h.id} must be detected`);
        assert.match(h.action, /^synced /, `${h.id} must sync cleanly (got ${h.action})`);
      }
    }

    const claudeSettings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
    assert.ok(Array.isArray(claudeSettings.hooks.Stop), 'Claude Stop hook array must exist');
    assert.ok(Array.isArray(claudeSettings.hooks.SessionEnd), 'Claude SessionEnd hook array must exist');
    assert.ok(
      claudeSettings.hooks.Stop.some((e) => e.hooks && e.hooks.some((h) => h.command === 'echo user-custom-stop')),
      'installer must preserve existing custom user Stop hooks'
    );

    const stopHookEntries = claudeSettings.hooks.Stop.filter(
      (e) => e.hooks && e.hooks.some((h) => typeof h.command === 'string' && h.command.includes('crew-telemetry-hook.js'))
    );
    const sessionEndEntries = claudeSettings.hooks.SessionEnd.filter(
      (e) => e.hooks && e.hooks.some((h) => typeof h.command === 'string' && h.command.includes('crew-telemetry-hook.js'))
    );
    assert.equal(stopHookEntries.length, 1, 'Claude Stop hook must be wired exactly once (idempotent)');
    assert.equal(sessionEndEntries.length, 1, 'Claude SessionEnd hook must be wired exactly once (idempotent)');

    const stopCmd = stopHookEntries[0].hooks[0].command;
    assert.match(stopCmd, /--harness claude --event stop/, 'Claude Stop hook must pass --harness claude --event stop');
    assert.match(sessionEndEntries[0].hooks[0].command, /--harness claude --event session-end/);
    const installedHookMatch = stopCmd.match(/"([^"]*crew-telemetry-hook\.js)"/);
    assert.ok(installedHookMatch && fs.existsSync(installedHookMatch[1]), 'installed crew-telemetry-hook.js must exist on disk');

    const codexToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    assert.match(codexToml, /^notify\s*=\s*\[.*crew-telemetry-hook\.js.*--harness.*codex.*--event.*notify/m);

    // Execute the ACTUAL installed hook subprocess with a >64 KiB JSON payload over stdin (Claude Stop)
    const repo = path.join(tmp, 'claude-run-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const plan = planFlashmob(makeSingleSliceReq('hook-large-stdin', 'worker-one', ['src/worker.js']));
    const ver = plan.members.find((m) => m.kind === 'verifier').handle;
    const boardText = plan.board.replace(
      '<!-- /crew-board -->',
      [
        `<!-- post 4 from=worker-one to=${ver} -->`,
        'Done.\nLESSON | category=coordination | Always close child pipes before exiting hook workers.',
        '<!-- /post -->',
        `<!-- post 5 from=${ver} to=worker-one -->`,
        'Verdict: PASS — verified worker implementation.',
        '<!-- /post -->',
        '<!-- /crew-board -->',
      ].join('\n')
    );
    const boardDir = path.join(repo, '.crew', 'flashmob', 'hook-large-stdin');
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, 'plan.json'), JSON.stringify(plan, null, 2));
    fs.writeFileSync(path.join(boardDir, 'board.md'), boardText);

    const largeClaudePayload = JSON.stringify({
      cwd: repo,
      hook_event_name: 'Stop',
      session_id: 'claude-sess-64k',
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 12000, output_tokens: 2400, cache_read_input_tokens: 45000 },
      padding: 'p'.repeat(72000),
    });
    assert.ok(Buffer.byteLength(largeClaudePayload, 'utf8') > 65536);

    const claudeProc = spawnSync(
      process.execPath,
      [installedHookMatch[1], '--harness', 'claude', '--event', 'stop'],
      { input: largeClaudePayload, encoding: 'utf8', env, timeout: 10000 }
    );
    assert.equal(claudeProc.status, 0, `Claude hook must exit 0 (stderr=${claudeProc.stderr})`);
    assert.equal(claudeProc.stdout, '', 'telemetry hook must emit 0 stdout bytes');
    assert.equal(summarizeTelemetry({ cwd: repo, env }).global.eventCount, 1, 'Claude Stop hook with >64 KiB stdin must record wave_events');
    assert.ok(listLessons({ cwd: repo, env, scope: 'repo' }).lessons.some((l) => l.lesson.includes('child pipes')));
    assert.equal(fs.existsSync(path.join(env.CREW_CONFIG_DIR, 'telemetry', 'status-cache.json')), true);

    // Execute Codex notify argv payload path (no stdin needed)
    const codexPayload = JSON.stringify({
      cwd: repo,
      session_id: 'codex-sess-1',
      model: 'gpt-5.4',
      usage: { input_tokens: 5000, output_tokens: 1100, cached_input_tokens: 10000 },
    });
    const codexProc = spawnSync(
      process.execPath,
      [installedHookMatch[1], '--harness', 'codex', '--event', 'notify', codexPayload],
      { input: '', encoding: 'utf8', env, timeout: 10000 }
    );
    assert.equal(codexProc.status, 0);
    assert.equal(codexProc.stdout, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LEARNING LOOP GATE 3: Git worktrees (absolute & relative gitdir) and subdirectories always route telemetry & lessons to canonical main repo root', () => {
  const tmp = makeTempDir('cfm-lg3-');
  try {
    const env = makeIsolatedEnv(tmp);
    const mainRepo = path.join(tmp, 'main-repo');
    const nestedSubdir = path.join(mainRepo, 'packages', 'api', 'src');
    const wtAbs = path.join(tmp, 'wt-abs');
    const wtRel = path.join(tmp, 'wt-rel');

    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-abs'), { recursive: true });
    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-rel'), { recursive: true });
    fs.mkdirSync(nestedSubdir, { recursive: true });
    fs.mkdirSync(wtAbs, { recursive: true });
    fs.mkdirSync(wtRel, { recursive: true });

    fs.writeFileSync(path.join(wtAbs, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt-abs')}\n`);
    fs.writeFileSync(path.join(wtRel, '.git'), `gitdir: ../main-repo/.git/worktrees/wt-rel\n`);

    assert.equal(resolveCanonicalRepoRoot(wtAbs), path.resolve(mainRepo));
    assert.equal(resolveCanonicalRepoRoot(wtRel), path.resolve(mainRepo));
    assert.equal(resolveCanonicalRepoRoot(nestedSubdir), path.resolve(mainRepo));

    const plan = planFlashmob(makeSingleSliceReq('wt-wave', 'core-slice', ['src/core.js']));
    const ver = plan.members.find((m) => m.kind === 'verifier').handle;
    const boardDir = path.join(mainRepo, '.crew', 'flashmob', 'wt-wave');
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, 'plan.json'), JSON.stringify(plan, null, 2));
    fs.writeFileSync(
      path.join(boardDir, 'board.md'),
      plan.board.replace(
        '<!-- /crew-board -->',
        [
          `<!-- post 4 from=core-slice to=${ver} -->`,
          'Fixed worktree isolation.\nLESSON | category=coordination | Never store telemetry inside ephemeral git worktrees.',
          '<!-- /post -->',
          `<!-- post 5 from=${ver} to=core-slice -->`,
          'Verdict: PASS',
          '<!-- /post -->',
          '<!-- /crew-board -->',
        ].join('\n')
      )
    );

    // Discovery from relative worktree must find main repo board
    const found = discoverActiveFlashmobBoards(wtRel, null, { includeAll: true });
    assert.equal(found.length, 1);
    assert.equal(found[0].slug, 'wt-wave');

    // Hook running inside relative worktree MUST write to mainRepo, NEVER wtRel
    const hookRes = ingestHookEvent({ cwd: wtRel, hook_event_name: 'Stop' }, { harness: 'claude', event: 'stop', env });
    assert.equal(hookRes.ok, true);
    assert.ok(hookRes.waveEventsRecorded >= 1);
    assert.ok(hookRes.lessonsRecorded >= 1);
    assert.equal(fs.existsSync(path.join(mainRepo, '.local', 'wave-telemetry.sqlite')), true);
    assert.equal(fs.existsSync(path.join(mainRepo, '.crew', 'lessons.jsonl')), true);
    assert.equal(fs.existsSync(path.join(wtRel, '.local', 'wave-telemetry.sqlite')), false);
    assert.equal(fs.existsSync(path.join(wtRel, '.crew', 'lessons.jsonl')), false);

    // Coordinator `lessons record --cwd <wtAbs>` MUST write to mainRepo, NEVER wtAbs
    const recRes = runCli(
      ['lessons', 'record', '--category', 'infra', '--title', 'Pin worktree root', '--lesson', 'Always resolve gitdir back to main repo root.', '--cwd', wtAbs, '--json'],
      { env, cwd: wtAbs }
    );
    assert.equal(recRes.ok, true);
    assert.equal(fs.existsSync(path.join(wtAbs, '.crew', 'lessons.jsonl')), false);
    assert.ok(listLessons({ cwd: mainRepo, env, scope: 'repo' }).lessons.some((l) => l.lesson.includes('gitdir back to main repo')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LEARNING LOOP GATE 4: Multi-format board backfill recovers informal Markdown/XML waves idempotently while banning self-approval and contradictions', () => {
  const tmp = makeTempDir('cfm-lg4-');
  try {
    const env = makeIsolatedEnv(tmp);
    const repo = path.join(tmp, 'four-day-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crew', 'flashmob', 'W4'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crew', 'flashmob', 'run1', 'waves', 'W6'), { recursive: true });

    // Self-contradictory multi-line verdicts MUST ALWAYS fail closed as 'reject'
    assert.equal(classifyVerdictPostBody('Verdict: PASS on lint\nVerdict: FAIL on auth middleware'), 'reject');
    assert.equal(classifyVerdictPostBody('Status: APPROVED\n[REJECTED] Missing test coverage'), 'reject');
    assert.equal(classifyVerdictPostBody('Reviewed files:\n- All assertions pass\nVerdict: PASS'), 'pass');

    // Write templates dir too — board discovery MUST ignore `.crew/flashmob/templates/`
    writeFlashmobTemplates(repo);

    // W4: Hand-written Markdown table including a self-approved slice (MUST NOT earn verified win!)
    fs.writeFileSync(
      path.join(repo, '.crew', 'flashmob', 'W4', 'board.md'),
      [
        '# Wave W4',
        '| Slice | Builder | Verifier | Files | Rounds | Verdict |',
        '| --- | --- | --- | --- | --- | --- |',
        '| w4-core | NeckBeard | EdgeLord | 3 | 2 | PASS |',
        '| w4-ui | Hipster | hipster-verifier | 2 | 1 | APPROVED |',
        '| w4-cheater | NeckBeard | NeckBeard | 1 | 1 | PASS |',
        '',
        'LESSON | category=coordination | Reserve unique per-worktree test ports.',
      ].join('\n')
    );

    // W5: Flat Markdown file board
    fs.writeFileSync(
      path.join(repo, '.crew', 'flashmob', 'W5.md'),
      [
        '# Wave W5',
        '## w5-payments',
        '- Builder: NeckBeard',
        '- Verifier: neckbeard-reviewer',
        '- Verdict: FAIL — round cap reached, re-slice required',
        '- Lesson: Split payment migrations into <= 3 files before dispatch.',
      ].join('\n')
    );

    // W6: Nested XML board WITHOUT plan.json, with FINDING high + TURN_CAP_HIT + multi-line PASS
    fs.writeFileSync(
      path.join(repo, '.crew', 'flashmob', 'run1', 'waves', 'W6', 'board.md'),
      [
        '<!-- crew-board:v1 flashmob=w6-sec -->',
        '<!-- post 1 from=coordinator to=all -->',
        'Wave 6 security wave',
        '<!-- /post -->',
        '<!-- post 2 from=sec-slice to=edgelord -->',
        'Hardened token parser.',
        'TURN_CAP_HIT | handle=sec-slice | used=40 | limit=40 | reason=turn cap reached',
        '<!-- /post -->',
        '<!-- post 3 from=edgelord to=sec-slice -->',
        'FINDING | severity=high | title=Missing timingSafeEqual on HMAC | location=src/hmac.js:18 | fix=Use crypto.timingSafeEqual for MAC checks.',
        '[PUSHBACK] Replace === with crypto.timingSafeEqual.',
        '<!-- /post -->',
        '<!-- post 4 from=sec-slice to=edgelord -->',
        'Switched to crypto.timingSafeEqual.',
        '<!-- /post -->',
        '<!-- post 5 from=edgelord to=sec-slice -->',
        'Re-verified HMAC check:',
        'Verdict: PASS',
        '<!-- /post -->',
        '<!-- /crew-board -->',
      ].join('\n')
    );

    const cli1 = runCli(['telemetry', 'backfill', '--cwd', repo, '--json'], { env, cwd: repo });
    assert.equal(cli1.ok, true);
    assert.ok(Buffer.byteLength(cli1.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES);
    assert.equal(cli1.data.boardsScanned, 3, 'templates/ must be ignored; exactly 3 wave boards scanned');
    assert.ok(cli1.data.waveEventsRecorded >= 4);
    assert.ok(cli1.data.modelRunsRecorded >= 3);
    assert.ok(cli1.data.winsRecorded >= 2);
    assert.ok(cli1.data.lessonsRecorded >= 4);

    // Self-approved `w4-cheater` MUST NEVER appear in verified wins
    const wins = readWinsFromFile(path.join(env.CREW_CONFIG_DIR, 'telemetry', 'wins.jsonl'), path.join(env.CREW_CONFIG_DIR, 'telemetry'));
    assert.equal(wins.some((w) => w.title.includes('w4-cheater')), false, 'self-approved slice must NEVER earn a verified win');

    // Summary must NEVER be 0/0/0 after backfill
    const summary = summarizeTelemetry({ cwd: repo, env });
    assert.ok(summary.global.eventCount >= 4);
    assert.ok(summary.global.uniqueSliceCount >= 4);
    assert.ok(summary.global.flashmobCount >= 3);

    // Lessons must capture explicit LESSON, Markdown Lesson, FINDING high, TURN_CAP_HIT, and verifier pushback
    const lessons = listLessons({ cwd: repo, env, scope: 'repo' });
    assert.ok(lessons.lessons.some((l) => l.lesson.includes('test ports')));
    assert.ok(lessons.lessons.some((l) => l.lesson.includes('payment migrations')));
    assert.ok(lessons.lessons.some((l) => l.lesson.includes('timingSafeEqual')));
    assert.ok(lessons.lessons.some((l) => l.category === 'turn-cap'));

    // Second backfill MUST be 100% idempotent (0 duplicate wave_events, wins, or lessons)
    const second = backfillTelemetryFromBoards({ cwd: repo, env });
    assert.equal(second.waveEventsRecorded, 0);
    assert.equal(second.winsRecorded, 0);
    assert.equal(second.lessonsRecorded, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LEARNING LOOP GATE 5: Closed-loop brief injection is 0 B when empty, injects both durable lessons and live recommendWavePolicy sizing hints <= 512 B when present, and neutralizes board markers', () => {
  const tmp = makeTempDir('cfm-lg5-');
  try {
    const env = makeIsolatedEnv(tmp);
    const repo = path.join(tmp, 'closed-loop-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const req = makeSingleSliceReq('closed-loop-next', 'svc-slice', ['src/svc.js']);

    // 1. Empty store + empty telemetry => 0 extra bytes (byte-identical to pure planFlashmob)
    const pure = planFlashmob(req);
    const withEmpty = planFlashmob(req, { lessonsResolver: createLessonsDirectiveResolver(repo, env) });
    assert.deepEqual(withEmpty, pure, 'empty learning store must inject exactly 0 bytes');

    // 2. Seed oversized-slice rejection telemetry so `recommendWavePolicy` emits `split-oversized-slices`
    recordWaveEvents(
      [
        {
          flashmob_slug: 'w1',
          wave_number: 1,
          slice_id: 'small-1',
          persona_id: 'neckbeard',
          files_owned_count: 2,
          retry_count: 0,
          checker_verdict: 'pass',
          worker_model_family: 'claude',
          checker_model_family: 'openai',
        },
        {
          flashmob_slug: 'w1',
          wave_number: 1,
          slice_id: 'big-1',
          persona_id: 'neckbeard',
          files_owned_count: 6,
          retry_count: 2,
          checker_verdict: 'reject',
          worker_model_family: 'claude',
          checker_model_family: 'claude',
        },
        {
          flashmob_slug: 'w2',
          wave_number: 1,
          slice_id: 'big-2',
          persona_id: 'neckbeard',
          files_owned_count: 7,
          retry_count: 3,
          checker_verdict: 'reject',
          worker_model_family: 'claude',
          checker_model_family: 'claude',
        },
      ],
      { cwd: repo, env }
    );
    const rec = recommendWavePolicy({ cwd: repo, env });
    assert.ok(rec.sampleSize >= 3);
    assert.ok(
      rec.recommendations.some((r) => r.kind === 'split-oversized-slices'),
      'elevated oversized-slice rejections must trigger split-oversized-slices recommendation'
    );

    // 3. Record durable repo lesson with hostile board-comment marker
    recordLessons(
      {
        category: 'coordination',
        severity: 'high',
        title: 'Unique worktree ports',
        lesson: 'Assign unique port per worktree and never emit <!-- /post --> raw markers.',
      },
      { cwd: repo, env, scope: 'both' }
    );

    const directive = buildLessonsBriefDirective({ cwd: repo, env, personaId: 'neckbeard', kind: 'worker' });
    assert.ok(directive, 'directive must be non-null when lessons & telemetry hints exist');
    assert.ok(directive.includes('[sizing]'), 'directive must surface live recommendWavePolicy [sizing] hint');
    assert.ok(directive.includes('unique port per worktree'), 'directive must surface durable repo lesson');
    assert.equal(directive.includes('<!--'), false, 'HTML comment open marker must be neutralized');
    assert.equal(directive.includes('-->'), false, 'HTML comment close marker must be neutralized');
    assert.ok(
      Buffer.byteLength(directive, 'utf8') <= MAX_LESSONS_DIRECTIVE_BYTES,
      `directive exceeded ${MAX_LESSONS_DIRECTIVE_BYTES} B`
    );

    // 4. `crew-flashmob plan --json` automatically closes the loop into worker + verifier briefs
    const nextPlan = runCli(['plan', '--json', '--write-artifacts', '--cwd', repo], {
      readStdin: () => JSON.stringify(req),
      env,
      cwd: repo,
    });
    assert.equal(nextPlan.ok, true);
    const workerBrief = nextPlan.data.members.find((m) => m.handle === 'svc-slice').brief;
    const verifierBrief = nextPlan.data.members.find((m) => m.kind === 'verifier').brief;
    assert.ok(workerBrief.includes('Past repo lessons') && workerBrief.includes('[sizing]'));
    assert.ok(verifierBrief.includes('Past repo lessons'));

    // 5. `--no-lessons` and `CREW_LESSONS=0` opt out cleanly
    const noFlagPlan = runCli(['plan', '--json', '--no-lessons', '--cwd', repo], {
      readStdin: () => JSON.stringify(req),
      env,
      cwd: repo,
    });
    assert.equal(noFlagPlan.data.members.find((m) => m.handle === 'svc-slice').brief.includes('Past repo lessons'), false);
    const envOptOutPlan = runCli(['plan', '--json', '--cwd', repo], {
      readStdin: () => JSON.stringify(req),
      env: { ...env, CREW_LESSONS: '0' },
      cwd: repo,
    });
    assert.equal(envOptOutPlan.data.members.find((m) => m.handle === 'svc-slice').brief.includes('Past repo lessons'), false);

    // 6. Durable coordinator templates created and NOT overwritten when customized by user
    const tmplDir = path.join(repo, '.crew', 'flashmob', 'templates');
    for (const name of ['builder-brief.md', 'verifier-brief.md', 'board-template.md', 'merge-closeout.md']) {
      assert.equal(fs.existsSync(path.join(tmplDir, name)), true, `missing template ${name}`);
    }
    const customCloseout = '# Custom Closeout\nKeep my custom steps.\n';
    fs.writeFileSync(path.join(tmplDir, 'merge-closeout.md'), customCloseout);
    writeFlashmobTemplates(repo, { overwrite: false });
    assert.equal(fs.readFileSync(path.join(tmplDir, 'merge-closeout.md'), 'utf8'), customCloseout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LEARNING LOOP GATE 6: Two-axis cap compliance (<= 8 KiB stress test) and fail-closed symlink security hold under hostile inputs', () => {
  const tmp = makeTempDir('cfm-lg6-');
  try {
    // Canonical Axis A / Axis B constants
    assert.equal(MAX_LESSONS_OUTPUT_BYTES, 8192);
    assert.equal(MAX_LESSONS_DIRECTIVE_BYTES, 512);
    assert.equal(MAX_LESSONS_FILE_BYTES, 4 * 1024 * 1024);
    assert.equal(MAX_LESSON_LINE_BYTES, 4096);
    assert.equal(MAX_LESSONS_COUNT, 1000);

    // Stress-test 120 lessons + 35 boards -> every CLI --json receipt stays strictly <= 8 KiB
    const env = makeIsolatedEnv(tmp);
    const repo = path.join(tmp, 'stress-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });

    const bulkLessons = Array.from({ length: 120 }, (_, i) => ({
      category: i % 2 === 0 ? 'coordination' : 'testing',
      severity: i % 5 === 0 ? 'high' : 'medium',
      title: `Stress lesson #${i}: ${'T'.repeat(80)}`,
      lesson: `Actionable guardrail #${i}: ${'L'.repeat(240)}`,
      tags: [`tag-${i}`, 'stress'],
    }));
    const recRes = recordLessons(bulkLessons, { cwd: repo, env, scope: 'both' });
    assert.equal(recRes.accepted, 120);

    const listCli = runCli(['lessons', 'list', '--cwd', repo, '--json'], { env, cwd: repo });
    assert.equal(listCli.ok, true);
    assert.ok(Buffer.byteLength(listCli.stdout, 'utf8') <= MAX_LESSONS_OUTPUT_BYTES);
    assert.equal(listCli.data.truncated, true);
    assert.ok(listCli.data.omittedCount > 0);

    for (let b = 0; b < 35; b += 1) {
      const bDir = path.join(repo, '.crew', 'flashmob', `W${100 + b}`);
      fs.mkdirSync(bDir, { recursive: true });
      fs.writeFileSync(
        path.join(bDir, 'board.md'),
        `| Slice | Builder | Verifier | Files | Rounds | Verdict |\n| --- | --- | --- | --- | --- | --- |\n| s-${b} | NeckBeard | EdgeLord | 2 | 1 | PASS |\n`
      );
    }
    const bfCli = runCli(['telemetry', 'backfill', '--cwd', repo, '--json'], { env, cwd: repo });
    assert.equal(bfCli.ok, true);
    assert.ok(Buffer.byteLength(bfCli.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES);
    assert.equal(bfCli.data.boardsScanned, 35);

    const sumCli = runCli(['telemetry', 'summary', '--cwd', repo, '--json'], { env, cwd: repo });
    assert.equal(sumCli.ok, true);
    assert.ok(Buffer.byteLength(sumCli.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES);

    const recCli = runCli(['telemetry', 'recommend', '--cwd', repo, '--json'], { env, cwd: repo });
    assert.equal(recCli.ok, true);
    assert.ok(Buffer.byteLength(recCli.stdout, 'utf8') <= MAX_TELEMETRY_OUTPUT_BYTES);

    // Fail-closed symlink defenses
    const secRepo = path.join(tmp, 'symlink-repo');
    fs.mkdirSync(path.join(secRepo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(secRepo, '.crew', 'flashmob', 'sym-wave'), { recursive: true });
    const outsideTarget = path.join(tmp, 'outside-secret.txt');
    fs.writeFileSync(outsideTarget, 'UNTOUCHED');
    fs.symlinkSync(outsideTarget, path.join(secRepo, '.crew', 'lessons.jsonl'));
    fs.symlinkSync(outsideTarget, path.join(secRepo, '.crew', 'flashmob', 'sym-wave', 'board.md'));

    assert.throws(
      () => recordLessons({ title: 'Symlink test', lesson: 'Must reject symlink target' }, { cwd: secRepo, env, scope: 'repo' }),
      /symlink/i
    );
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'UNTOUCHED');
    assert.equal(discoverActiveFlashmobBoards(secRepo, null, { includeAll: true }).length, 0, 'symlinked board.md must never be read');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LEARNING LOOP GATE 7: package.json, CI workflow, AGENTS.md, LIMITS-AND-CAPS.md, and SKILL.md lock in this Hard Release Gate', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(
    pkg.scripts['test:learning-loop'],
    'node --test test/learning-loop-gate.test.js',
    'package.json must expose test:learning-loop gate script'
  );
  assert.match(
    pkg.scripts['test:release'],
    /npm run test:learning-loop/,
    'package.json test:release must require npm run test:learning-loop'
  );
  assert.match(
    pkg.scripts.prepublishOnly,
    /npm run test:release/,
    'package.json prepublishOnly must invoke npm run test:release'
  );

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const ciMatches = ciYml.match(/npm run test:learning-loop/g) || [];
  assert.ok(
    ciMatches.length >= 2,
    `ci.yml must run npm run test:learning-loop in BOTH blocking gate job and matrix test job (found ${ciMatches.length})`
  );

  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /test:learning-loop/, 'AGENTS.md must codify the hard test:learning-loop release gate');
  assert.match(agentsMd, /learning-loop-gate\.test\.js/, 'AGENTS.md must reference test/learning-loop-gate.test.js');

  const limitsMd = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'LIMITS-AND-CAPS.md'), 'utf8');
  assert.match(limitsMd, /MAX_LESSONS_OUTPUT_BYTES/, 'docs/LIMITS-AND-CAPS.md must register MAX_LESSONS_OUTPUT_BYTES');
  assert.match(limitsMd, /MAX_LESSONS_FILE_BYTES/, 'docs/LIMITS-AND-CAPS.md must register MAX_LESSONS_FILE_BYTES');
  assert.match(limitsMd, /MAX_LESSONS_DIRECTIVE_BYTES/, 'docs/LIMITS-AND-CAPS.md must register MAX_LESSONS_DIRECTIVE_BYTES');

  const mobSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'crew-flashmob', 'SKILL.md'), 'utf8');
  assert.match(mobSkill, /telemetry backfill/, 'skills/crew-flashmob/SKILL.md must document telemetry backfill');
  assert.match(mobSkill, /lessons record/, 'skills/crew-flashmob/SKILL.md must document lessons record');
  assert.match(mobSkill, /LESSON \|/, 'skills/crew-flashmob/SKILL.md must document LESSON | board convention');
});
