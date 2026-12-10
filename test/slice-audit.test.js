'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const {
  SCHEMA_VERSION,
  MAX_SLICE_AUDIT_OUTPUT_BYTES,
  HARDENED_GIT_FLAGS,
  buildScrubbedGitEnv,
  isFlashmobBoardPath,
  collectChangedPaths,
  capSliceAuditReport,
  auditSliceChanges,
} = require('../lib/slice-audit');
const { runCli, MAX_STDIN_BYTES } = require('../bin/crew-flashmob');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function makeSlice(id, lane, owns, writes = true) {
  return {
    id,
    lane,
    summary: `Work ${id}`,
    owns: Array.isArray(owns) ? owns : [owns],
    writes,
    doneWhen: 'The check exits 0',
  };
}

function makeTempDir(prefix = 'crew-slice-audit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsureDir(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function gitInRepo(repoDir, args) {
  const env = buildScrubbedGitEnv(process.env);
  env.GIT_AUTHOR_NAME = 'Crew Test';
  env.GIT_AUTHOR_EMAIL = 'crew-test@example.invalid';
  env.GIT_COMMITTER_NAME = 'Crew Test';
  env.GIT_COMMITTER_EMAIL = 'crew-test@example.invalid';
  const res = spawnSync(
    'git',
    [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.symlinks=false',
      '-c', 'commit.gpgsign=false',
      '-c', 'tag.gpgsign=false',
      ...args,
    ],
    {
      cwd: repoDir,
      env,
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function withTempGitRepo(initialFiles, fn, prefix = 'crew-slice-audit-repo-') {
  const repoDir = makeTempDir(prefix);
  try {
    gitInRepo(repoDir, ['init', '-q']);
    gitInRepo(repoDir, ['config', 'user.name', 'Crew Test']);
    gitInRepo(repoDir, ['config', 'user.email', 'crew-test@example.invalid']);
    gitInRepo(repoDir, ['config', 'commit.gpgsign', 'false']);

    for (const [relPath, content] of Object.entries(initialFiles || {})) {
      writeFileEnsureDir(path.join(repoDir, relPath), content);
    }
    gitInRepo(repoDir, ['add', '-A']);
    gitInRepo(repoDir, ['commit', '--allow-empty', '-q', '-m', 'chore: initial fixture']);

    return fn(repoDir);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

function makeStandardPlan() {
  return planFlashmob({
    name: 'slice-audit-wave',
    host: 'antigravity',
    slices: [
      makeSlice('writer-a', 'implement', ['lib/alpha'], true),
      makeSlice('writer-b', 'implement', ['lib/beta/core.js'], true),
      makeSlice('sec-audit', 'audit', ['lib/alpha', 'lib/beta/core.js'], false),
    ],
  });
}

test('1. writer modifying only files within member.owns passes with ok: true and violationCount: 0', () => {
  withTempGitRepo(
    {
      'lib/alpha/mod.js': 'module.exports = { a: 1 };\n',
      'lib/beta/core.js': 'module.exports = { b: 2 };\n',
      'README.md': '# Fixture\n',
    },
    (repoDir) => {
      const plan = makeStandardPlan();

      // Modify tracked file, stage a new file, and leave an untracked file — all within lib/alpha
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/mod.js'), 'module.exports = { a: 2 };\n');
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/staged.js'), 'module.exports = { s: true };\n');
      gitInRepo(repoDir, ['add', 'lib/alpha/staged.js']);
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/nested/helper.js'), 'module.exports = {};\n');

      const verdict = auditSliceChanges({
        plan,
        handle: 'writer-a',
        repoRoot: repoDir,
      });

      assert.equal(verdict.schemaVersion, SCHEMA_VERSION);
      assert.equal(verdict.ok, true);
      assert.equal(verdict.handle, 'writer-a');
      assert.equal(verdict.writesAllowed, true);
      assert.equal(verdict.checkedCount, 3);
      assert.equal(verdict.violationCount, 0);
      assert.equal(verdict.truncated, false);
      assert.equal(verdict.omittedCount, 0);
      assert.deepEqual(verdict.violations, []);

      // Also verify --handle all passes when both writers only touch their own files
      writeFileEnsureDir(path.join(repoDir, 'lib/beta/core.js'), 'module.exports = { b: 3 };\n');
      const allVerdict = auditSliceChanges({
        plan,
        handle: 'all',
        repoRoot: repoDir,
      });
      assert.equal(allVerdict.ok, true);
      assert.equal(allVerdict.writesAllowed, true);
      assert.equal(allVerdict.checkedCount, 4);
      assert.equal(allVerdict.violationCount, 0);

      // Commit writer-a changes and verify explicit baseRef passes cleanly
      const baseSha = gitInRepo(repoDir, ['rev-parse', 'HEAD']).trim();
      gitInRepo(repoDir, ['checkout', '--', 'lib/beta/core.js']);
      gitInRepo(repoDir, ['add', 'lib/alpha']);
      gitInRepo(repoDir, ['commit', '-q', '-m', 'feat(alpha): update alpha slice']);

      const baseRefVerdict = auditSliceChanges({
        plan,
        handle: 'writer-a',
        repoRoot: repoDir,
        baseRef: baseSha,
      });
      assert.equal(baseRefVerdict.ok, true);
      assert.equal(baseRefVerdict.checkedCount, 3);
      assert.equal(baseRefVerdict.violationCount, 0);
    }
  );
});

test('2. writer modifying a sibling slice file or an unowned file fails closed with boundaryViolation naming sibling handle', () => {
  withTempGitRepo(
    {
      'lib/alpha/mod.js': 'module.exports = { a: 1 };\n',
      'lib/beta/core.js': 'module.exports = { b: 2 };\n',
      'README.md': '# Fixture\n',
    },
    (repoDir) => {
      const plan = makeStandardPlan();

      // Own file (allowed) + sibling file (violation naming writer-b) + unowned file (violation with ownerHandle: null)
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/mod.js'), 'module.exports = { a: 99 };\n');
      writeFileEnsureDir(path.join(repoDir, 'lib/beta/core.js'), 'module.exports = { b: 99 };\n');
      writeFileEnsureDir(path.join(repoDir, 'README.md'), '# Modified outside slice\n');

      const verdict = auditSliceChanges({
        plan,
        handle: 'writer-a',
        repoRoot: repoDir,
      });

      assert.equal(verdict.ok, false);
      assert.equal(verdict.handle, 'writer-a');
      assert.equal(verdict.writesAllowed, true);
      assert.equal(verdict.checkedCount, 3);
      assert.equal(verdict.violationCount, 2);
      assert.equal(verdict.truncated, false);
      assert.equal(verdict.omittedCount, 0);

      // Deterministic sort: sibling-attributed boundaryViolation precedes unowned boundaryViolation
      const [siblingViolation, unownedViolation] = verdict.violations;
      assert.equal(siblingViolation.kind, 'boundaryViolation');
      assert.equal(siblingViolation.path, 'lib/beta/core.js');
      assert.equal(siblingViolation.ownerHandle, 'writer-b');
      assert.match(siblingViolation.reason, /@writer-b/);

      assert.equal(unownedViolation.kind, 'boundaryViolation');
      assert.equal(unownedViolation.path, 'README.md');
      assert.equal(unownedViolation.ownerHandle, null);
      assert.match(unownedViolation.reason, /@writer-a/);

      // `--handle all` flags both unowned files and forbidden untracked artifacts inside a writer slice
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/scratch.tmp'), 'temp junk\n');
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/.DS_Store'), 'mac junk\n');

      const allVerdict = auditSliceChanges({
        plan,
        handle: 'all',
        repoRoot: repoDir,
      });
      assert.equal(allVerdict.ok, false);
      assert.equal(allVerdict.violationCount, 3);
      assert.equal(allVerdict.violations[0].kind, 'boundaryViolation');
      assert.equal(allVerdict.violations[0].path, 'README.md');
      assert.equal(allVerdict.violations[0].ownerHandle, null);

      const forbiddenPaths = allVerdict.violations
        .filter((v) => v.kind === 'forbiddenArtifact')
        .map((v) => ({ path: v.path, ownerHandle: v.ownerHandle }));
      assert.deepEqual(forbiddenPaths, [
        { path: 'lib/alpha/.DS_Store', ownerHandle: 'writer-a' },
        { path: 'lib/alpha/scratch.tmp', ownerHandle: 'writer-a' },
      ]);
    }
  );
});

test('3. read-only verifiers (neckbeard-reviewer, edgelord-redteam) fail closed with readOnlyMutation on any file change', () => {
  withTempGitRepo(
    {
      'lib/alpha/mod.js': 'module.exports = { a: 1 };\n',
      'lib/beta/core.js': 'module.exports = { b: 2 };\n',
      'notes.txt': 'clean\n',
    },
    (repoDir) => {
      const basePlan = makeStandardPlan();
      // Confirm planFlashmob generated the read-only neckbeard-reviewer verifier
      const nbReviewer = basePlan.members.find((m) => m.handle === 'neckbeard-reviewer');
      assert.ok(nbReviewer, 'expected neckbeard-reviewer in plan');
      assert.equal(nbReviewer.writes, false);

      // Include explicit read-only edgelord-redteam verifier alongside neckbeard-reviewer
      const planWithBothVerifiers = {
        ...basePlan,
        members: [
          ...basePlan.members,
          {
            handle: 'edgelord-redteam',
            kind: 'verifier',
            personaId: 'edgelord',
            skill: 'edgelord-redteam',
            writes: false,
            owns: [],
            checks: ['writer-a', 'writer-b'],
          },
        ],
      };

      // Clean working tree passes for both read-only verifiers
      for (const verifierHandle of ['neckbeard-reviewer', 'edgelord-redteam']) {
        const cleanVerdict = auditSliceChanges({
          plan: planWithBothVerifiers,
          handle: verifierHandle,
          repoRoot: repoDir,
        });
        assert.equal(cleanVerdict.ok, true);
        assert.equal(cleanVerdict.writesAllowed, false);
        assert.equal(cleanVerdict.checkedCount, 0);
        assert.equal(cleanVerdict.violationCount, 0);
      }

      // Mutate a tracked writer file and add an untracked file
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/mod.js'), 'module.exports = { a: "tampered" };\n');
      writeFileEnsureDir(path.join(repoDir, 'untracked-leak.txt'), 'leaked\n');

      for (const verifierHandle of ['neckbeard-reviewer', 'edgelord-redteam']) {
        const failVerdict = auditSliceChanges({
          plan: planWithBothVerifiers,
          handle: verifierHandle,
          repoRoot: repoDir,
        });
        assert.equal(failVerdict.ok, false);
        assert.equal(failVerdict.handle, verifierHandle);
        assert.equal(failVerdict.writesAllowed, false);
        assert.equal(failVerdict.checkedCount, 2);
        assert.equal(failVerdict.violationCount, 2);
        assert.equal(failVerdict.violations[0].kind, 'readOnlyMutation');
        assert.equal(failVerdict.violations[0].path, 'lib/alpha/mod.js');
        assert.equal(failVerdict.violations[0].ownerHandle, 'writer-a');
        assert.match(failVerdict.violations[0].reason, new RegExp(`@${verifierHandle}`));

        assert.equal(failVerdict.violations[1].kind, 'readOnlyMutation');
        assert.equal(failVerdict.violations[1].path, 'untracked-leak.txt');
        assert.equal(failVerdict.violations[1].ownerHandle, null);
      }

      // Also verify read-only worker (`sec-audit`, writes: false) fails closed even on files listed in its read-only `owns`
      const secAuditVerdict = auditSliceChanges({
        plan: planWithBothVerifiers,
        handle: 'sec-audit',
        repoRoot: repoDir,
      });
      assert.equal(secAuditVerdict.ok, false);
      assert.equal(secAuditVerdict.writesAllowed, false);
      assert.equal(secAuditVerdict.violationCount, 2);
      assert.ok(secAuditVerdict.violations.every((v) => v.kind === 'readOnlyMutation'));
    }
  );
});

test('4. ASCII case-insensitive containment, paths with spaces, and .crew/flashmob/<slug>/board.md exclusions behave deterministically', () => {
  withTempGitRepo(
    {
      'Lib/Foo.js': 'module.exports = { foo: 1 };\n',
      'docs/my guide/notes v1.md': '# Guide\n',
      'docs/other folder/secret file.md': '# Sibling\n',
    },
    (repoDir) => {
      const plan = planFlashmob({
        name: 'edge-paths',
        host: 'antigravity',
        slices: [
          makeSlice('case-writer', 'implement', ['lib/foo.js'], true),
          makeSlice('docs-writer', 'implement', ['docs/my guide'], true),
          makeSlice('other-writer', 'implement', ['docs/other folder'], true),
        ],
      });

      // 4a. ASCII case-insensitive containment (`Lib/Foo.js` on disk vs `lib/foo.js` in member.owns)
      writeFileEnsureDir(path.join(repoDir, 'Lib/Foo.js'), 'module.exports = { foo: 2 };\n');
      const casePass = auditSliceChanges({
        plan,
        handle: 'case-writer',
        repoRoot: repoDir,
      });
      assert.equal(casePass.ok, true);
      assert.equal(casePass.checkedCount, 1);
      assert.equal(casePass.violationCount, 0);

      // Reverse case check via changedPaths + parent-path inversion rejection (`lib` must NOT match `lib/foo.js`)
      const reverseCasePlan = planFlashmob({
        name: 'reverse-case',
        host: 'antigravity',
        slices: [makeSlice('case-writer', 'implement', ['Lib/Foo.js'], true)],
      });
      const reversePass = auditSliceChanges({
        plan: reverseCasePlan,
        handle: 'case-writer',
        changedPaths: ['lib/foo.js'],
      });
      assert.equal(reversePass.ok, true);
      assert.equal(reversePass.violationCount, 0);

      const parentInversion = auditSliceChanges({
        plan: reverseCasePlan,
        handle: 'case-writer',
        changedPaths: ['lib'],
      });
      assert.equal(parentInversion.ok, false);
      assert.equal(parentInversion.violationCount, 1);
      assert.equal(parentInversion.violations[0].kind, 'boundaryViolation');

      // Reset Lib/Foo.js before testing paths with spaces
      gitInRepo(repoDir, ['checkout', '--', 'Lib/Foo.js']);

      // 4b. Paths with spaces (tracked modification + untracked file with spaces)
      writeFileEnsureDir(path.join(repoDir, 'docs/my guide/notes v1.md'), '# Updated Guide\n');
      writeFileEnsureDir(path.join(repoDir, 'docs/my guide/extra draft 2.md'), '# Draft\n');
      const collectedSpaces = collectChangedPaths(repoDir);
      assert.deepEqual(collectedSpaces, [
        'docs/my guide/extra draft 2.md',
        'docs/my guide/notes v1.md',
      ]);

      const spacePass = auditSliceChanges({
        plan,
        handle: 'docs-writer',
        repoRoot: repoDir,
      });
      assert.equal(spacePass.ok, true);
      assert.equal(spacePass.checkedCount, 2);
      assert.equal(spacePass.violationCount, 0);

      // Touch sibling path with spaces -> fails closed naming other-writer
      writeFileEnsureDir(path.join(repoDir, 'docs/other folder/secret file.md'), '# Tampered\n');
      const spaceFail = auditSliceChanges({
        plan,
        handle: 'docs-writer',
        repoRoot: repoDir,
      });
      assert.equal(spaceFail.ok, false);
      assert.equal(spaceFail.violationCount, 1);
      assert.equal(spaceFail.violations[0].kind, 'boundaryViolation');
      assert.equal(spaceFail.violations[0].path, 'docs/other folder/secret file.md');
      assert.equal(spaceFail.violations[0].ownerHandle, 'other-writer');

      // Clean working tree before board exclusion test
      gitInRepo(repoDir, ['checkout', '--', 'docs/my guide/notes v1.md', 'docs/other folder/secret file.md']);
      fs.unlinkSync(path.join(repoDir, 'docs/my guide/extra draft 2.md'));

      // 4c. `.crew/flashmob/<slug>/board.md` exclusions
      assert.equal(isFlashmobBoardPath('.crew/flashmob/cfm-tooling-p1/board.md'), true);
      assert.equal(isFlashmobBoardPath('.CREW/FlashMob/cfm-tooling-p1/Board.md'), true);
      assert.equal(isFlashmobBoardPath('.crew/flashmob/cfm-tooling-p1/context-pack.json'), true);
      assert.equal(isFlashmobBoardPath('.crew/flashmob/cfm-tooling-p1/gate.json'), true);
      assert.equal(isFlashmobBoardPath('.crew/flashmob/cfm-tooling-p1/notes.md'), false);
      assert.equal(isFlashmobBoardPath('.crew/flashmob/INVALID_SLUG/board.md'), false);

      writeFileEnsureDir(
        path.join(repoDir, '.crew/flashmob/cfm-tooling-p1/board.md'),
        '<!-- crew-board:v1 flashmob=cfm-tooling-p1 -->\n'
      );

      // Excluded by default for collectChangedPaths, writers, and read-only verifiers
      assert.deepEqual(collectChangedPaths(repoDir), []);
      const boardExcludedWriter = auditSliceChanges({
        plan,
        handle: 'case-writer',
        repoRoot: repoDir,
      });
      assert.equal(boardExcludedWriter.ok, true);
      assert.equal(boardExcludedWriter.checkedCount, 0);

      const boardExcludedVerifier = auditSliceChanges({
        plan,
        handle: 'neckbeard-reviewer',
        repoRoot: repoDir,
      });
      assert.equal(boardExcludedVerifier.ok, true);
      assert.equal(boardExcludedVerifier.checkedCount, 0);

      // Included when explicitly requested via includeBoardPaths: true
      assert.deepEqual(collectChangedPaths(repoDir, { includeBoardPaths: true }), [
        '.crew/flashmob/cfm-tooling-p1/board.md',
      ]);
      const boardIncludedVerifier = auditSliceChanges({
        plan,
        handle: 'neckbeard-reviewer',
        repoRoot: repoDir,
        includeBoardPaths: true,
      });
      assert.equal(boardIncludedVerifier.ok, false);
      assert.equal(boardIncludedVerifier.violationCount, 1);
      assert.equal(boardIncludedVerifier.violations[0].kind, 'readOnlyMutation');
      assert.equal(boardIncludedVerifier.violations[0].path, '.crew/flashmob/cfm-tooling-p1/board.md');

      // Non-board files inside `.crew/flashmob/<slug>/` are NOT excluded
      writeFileEnsureDir(
        path.join(repoDir, '.crew/flashmob/cfm-tooling-p1/rogue.txt'),
        'not a board\n'
      );
      const rogueFileVerdict = auditSliceChanges({
        plan,
        handle: 'neckbeard-reviewer',
        repoRoot: repoDir,
      });
      assert.equal(rogueFileVerdict.ok, false);
      assert.equal(rogueFileVerdict.violationCount, 1);
      assert.equal(rogueFileVerdict.violations[0].path, '.crew/flashmob/cfm-tooling-p1/rogue.txt');
    }
  );
});

test('5. large diff (260 out-of-scope paths) caps JSON strictly <= 8192 UTF-8 bytes and symlinked/adversarial inputs fail closed', () => {
  withTempGitRepo({ 'lib/alpha/mod.js': 'module.exports = {};\n' }, (repoDir) => {
    const outsideDir = makeTempDir('crew-slice-audit-outside-');
    try {
      const plan = makeStandardPlan();

      // 5a. Large diff (260 out-of-scope paths) -> strict <= 8192 byte cap + truncated: true
      for (let i = 0; i < 260; i += 1) {
        const rel = `out-of-scope/batch_${String(i).padStart(3, '0')}_overflow_file.js`;
        writeFileEnsureDir(path.join(repoDir, rel), `module.exports = ${i};\n`);
      }

      const verdict = auditSliceChanges({
        plan,
        handle: 'writer-a',
        repoRoot: repoDir,
      });
      const serialized = JSON.stringify(verdict);
      const byteLen = Buffer.byteLength(serialized, 'utf8');

      assert.equal(verdict.ok, false);
      assert.equal(verdict.checkedCount, 260);
      assert.equal(verdict.violationCount, 260);
      assert.equal(verdict.truncated, true);
      assert.ok(verdict.violations.length > 0 && verdict.violations.length < 260);
      assert.equal(verdict.omittedCount, 260 - verdict.violations.length);
      assert.ok(
        byteLen <= MAX_SLICE_AUDIT_OUTPUT_BYTES,
        `expected <= ${MAX_SLICE_AUDIT_OUTPUT_BYTES} bytes, got ${byteLen}`
      );

      // Direct capSliceAuditReport determinism check
      const recapped = capSliceAuditReport(verdict, MAX_SLICE_AUDIT_OUTPUT_BYTES);
      assert.deepEqual(recapped, verdict);

      // CLI JSON output (including trailing newline) is also strictly <= 8192 UTF-8 bytes
      const cliLarge = runCli(
        ['verify-diff', '--handle', 'writer-a', '--cwd', repoDir, '--json'],
        { readStdin: () => JSON.stringify(plan) }
      );
      assert.equal(cliLarge.ok, false);
      assert.equal(cliLarge.exitCode, 1);
      const cliBytes = Buffer.byteLength(cliLarge.stdout, 'utf8');
      assert.ok(
        cliBytes <= MAX_SLICE_AUDIT_OUTPUT_BYTES,
        `expected CLI stdout <= ${MAX_SLICE_AUDIT_OUTPUT_BYTES} bytes, got ${cliBytes}`
      );
      const cliParsed = JSON.parse(cliLarge.stdout);
      assert.equal(cliParsed.truncated, true);
      assert.equal(cliParsed.violationCount, 260);
      assert.equal(cliParsed.omittedCount, 260 - cliParsed.violations.length);

      // 5b. Symlinked `--plan` leaf file fails closed
      const outsidePlanFile = path.join(outsideDir, 'real-plan.json');
      writeFileEnsureDir(outsidePlanFile, JSON.stringify(plan));
      const symlinkPlan = path.join(repoDir, 'plan-link.json');
      fs.symlinkSync(outsidePlanFile, symlinkPlan);

      assert.throws(
        () =>
          runCli(['verify-diff', '--handle', 'writer-a', '--cwd', repoDir, '--plan', 'plan-link.json', '--json']),
        /Refusing symlink/
      );
      assert.throws(
        () =>
          runCli(['verify-diff', '--handle', 'writer-a', '--cwd', repoDir, '--plan', symlinkPlan, '--json']),
        /Refusing symlink/
      );

      // 5c. Symlinked `--plan` ancestor directory fails closed
      const symlinkDir = path.join(repoDir, 'linked-plans');
      fs.symlinkSync(outsideDir, symlinkDir);
      assert.throws(
        () =>
          runCli([
            'verify-diff',
            '--handle',
            'writer-a',
            '--cwd',
            repoDir,
            '--plan',
            'linked-plans/real-plan.json',
            '--json',
          ]),
        /Refusing symlink/
      );

      // 5d. Symlinked `--cwd` / `repoRoot` fails closed
      const symlinkRepo = path.join(outsideDir, 'repo-symlink');
      fs.symlinkSync(repoDir, symlinkRepo);
      assert.throws(
        () => auditSliceChanges({ plan, handle: 'writer-a', repoRoot: symlinkRepo }),
        /Refusing symlink/
      );
      assert.throws(
        () =>
          runCli(['verify-diff', '--handle', 'writer-a', '--cwd', symlinkRepo, '--json'], {
            readStdin: () => JSON.stringify(plan),
          }),
        /Refusing symlink/
      );

      // 5e. Hardened git flags, scrubbed child env, invalid baseRef, and oversized stdin fail closed
      assert.ok(HARDENED_GIT_FLAGS.includes('core.hooksPath=/dev/null'));
      assert.ok(HARDENED_GIT_FLAGS.includes('core.fsmonitor=false'));
      assert.ok(HARDENED_GIT_FLAGS.includes('core.symlinks=false'));

      const scrubbed = buildScrubbedGitEnv({
        PATH: process.env.PATH,
        NODE_OPTIONS: '--require /tmp/evil.js',
        LD_PRELOAD: '/tmp/evil.so',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        GIT_EXTERNAL_DIFF: '/tmp/evil-diff',
        GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/hooks'",
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: '/tmp/hooks',
        GIT_DIR: '/tmp/fake-git',
      });
      assert.equal(scrubbed.NODE_OPTIONS, undefined);
      assert.equal(scrubbed.LD_PRELOAD, undefined);
      assert.equal(scrubbed.DYLD_INSERT_LIBRARIES, undefined);
      assert.equal(scrubbed.GIT_EXTERNAL_DIFF, undefined);
      assert.equal(scrubbed.GIT_CONFIG_PARAMETERS, undefined);
      assert.equal(scrubbed.GIT_CONFIG_KEY_0, undefined);
      assert.equal(scrubbed.GIT_CONFIG_VALUE_0, undefined);
      assert.equal(scrubbed.GIT_DIR, undefined);
      assert.equal(scrubbed.GIT_TERMINAL_PROMPT, '0');
      assert.equal(scrubbed.GIT_CONFIG_NOSYSTEM, '1');

      for (const badRef of ['--exec=evil', '-HEAD', 'HEAD\nmain', 'main with space', 'does-not-exist-ref']) {
        assert.throws(
          () => auditSliceChanges({ plan, handle: 'writer-a', repoRoot: repoDir, baseRef: badRef }),
          /Invalid git base ref|Unable to resolve git base ref/
        );
      }

      assert.throws(
        () =>
          runCli(['verify-diff', '--handle', 'writer-a', '--cwd', repoDir, '--json'], {
            readStdin: () => 'x'.repeat(MAX_STDIN_BYTES + 1),
          }),
        /exceeds .* byte limit/
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('6. CLI integration: verify-diff returns deterministic JSON, supports --plan/--base/mob alias, and exits non-zero on failure', () => {
  withTempGitRepo(
    {
      'lib/alpha/mod.js': 'module.exports = { v: 1 };\n',
      'lib/beta/core.js': 'module.exports = { v: 1 };\n',
    },
    (repoDir) => {
      const req = {
        name: 'cli-verify-diff',
        host: 'antigravity',
        slices: [
          makeSlice('writer-a', 'implement', ['lib/alpha'], true),
          makeSlice('writer-b', 'implement', ['lib/beta/core.js'], true),
        ],
      };
      const plan = planFlashmob(req);
      const baseSha = gitInRepo(repoDir, ['rev-parse', 'HEAD']).trim();

      // 6a. Clean in-scope edit via stdin returns deterministic JSON and exitCode 0
      writeFileEnsureDir(path.join(repoDir, 'lib/alpha/mod.js'), 'module.exports = { v: 2 };\n');

      const res1 = runCli(['verify-diff', '--handle', 'writer-a', '--cwd', repoDir, '--json'], {
        readStdin: () => JSON.stringify(plan),
      });
      const res2 = runCli(['mob', 'verify-diff', '--handle', 'writer-a', '--cwd', repoDir, '--json'], {
        readStdin: () => JSON.stringify(req),
      });

      assert.equal(res1.ok, true);
      assert.equal(res1.exitCode, 0);
      assert.equal(res1.stdout, res2.stdout);

      const parsedPass = JSON.parse(res1.stdout);
      assert.equal(parsedPass.schemaVersion, SCHEMA_VERSION);
      assert.equal(parsedPass.ok, true);
      assert.equal(parsedPass.handle, 'writer-a');
      assert.equal(parsedPass.writesAllowed, true);
      assert.equal(parsedPass.checkedCount, 1);
      assert.equal(parsedPass.violationCount, 0);
      assert.deepEqual(parsedPass.violations, []);

      // Human-readable output check
      const humanPass = runCli(['verify-diff', '--handle', 'writer-a', '--cwd', repoDir], {
        readStdin: () => JSON.stringify(plan),
      });
      assert.equal(humanPass.ok, true);
      assert.match(humanPass.stdout, /^Slice Audit PASS:/);

      // 6b. `--plan <path>` (stored outside repoDir so it does not appear as untracked diff in repoDir) + `--base <ref>`
      const planDir = makeTempDir('crew-slice-audit-plan-');
      try {
        const planFile = path.join(planDir, 'plan.json');
        writeFileEnsureDir(planFile, JSON.stringify(plan, null, 2));

        // Commit an out-of-scope change to lib/beta/core.js and audit writer-a against baseSha
        writeFileEnsureDir(path.join(repoDir, 'lib/beta/core.js'), 'module.exports = { v: 2 };\n');
        gitInRepo(repoDir, ['add', 'lib/alpha/mod.js', 'lib/beta/core.js']);
        gitInRepo(repoDir, ['commit', '-q', '-m', 'feat: cross-slice commit']);

        const failRes = runCli([
          'verify-diff',
          '--handle',
          'writer-a',
          '--base',
          baseSha,
          '--cwd',
          repoDir,
          '--plan',
          planFile,
          '--json',
        ]);
        assert.equal(failRes.ok, false);
        assert.equal(failRes.exitCode, 1);
        const failData = JSON.parse(failRes.stdout);
        assert.equal(failData.ok, false);
        assert.equal(failData.checkedCount, 2);
        assert.equal(failData.violationCount, 1);
        assert.equal(failData.violations[0].kind, 'boundaryViolation');
        assert.equal(failData.violations[0].path, 'lib/beta/core.js');
        assert.equal(failData.violations[0].ownerHandle, 'writer-b');

        // Human-readable failure output
        const humanFail = runCli([
          'verify-diff',
          '--handle',
          'writer-a',
          '--base',
          baseSha,
          '--cwd',
          repoDir,
          '--plan',
          planFile,
        ]);
        assert.equal(humanFail.ok, false);
        assert.equal(humanFail.exitCode, 1);
        assert.match(humanFail.stdout, /^Slice Audit FAIL:/);
        assert.match(humanFail.stdout, /\[boundaryViolation\] lib\/beta\/core\.js owner=@writer-b/);

        // 6c. End-to-end subprocess check: real CLI exits 0 on pass and 1 on fail
        const procPass = spawnSync(
          process.execPath,
          [CLI_BIN, 'verify-diff', '--handle', 'all', '--base', baseSha, '--cwd', repoDir, '--plan', planFile, '--json'],
          { encoding: 'utf8', shell: false }
        );
        assert.equal(procPass.status, 0, `expected exit 0, stderr: ${procPass.stderr}`);
        assert.equal(JSON.parse(procPass.stdout).ok, true);

        const procFail = spawnSync(
          process.execPath,
          [CLI_BIN, 'verify-diff', '--handle', 'neckbeard-reviewer', '--base', baseSha, '--cwd', repoDir, '--plan', planFile, '--json'],
          { encoding: 'utf8', shell: false }
        );
        assert.equal(procFail.status, 1, `expected exit 1, stdout: ${procFail.stdout}`);
        const procFailData = JSON.parse(procFail.stdout);
        assert.equal(procFailData.ok, false);
        assert.equal(procFailData.violationCount, 2);
        assert.ok(procFailData.violations.every((v) => v.kind === 'readOnlyMutation'));
      } finally {
        fs.rmSync(planDir, { recursive: true, force: true });
      }

      // 6d. Missing --handle and unknown handle fail closed
      assert.throws(
        () =>
          runCli(['verify-diff', '--cwd', repoDir, '--json'], {
            readStdin: () => JSON.stringify(plan),
          }),
        /Missing required --handle/
      );
      assert.throws(
        () =>
          runCli(['verify-diff', '--handle', 'nonexistent-member', '--cwd', repoDir, '--json'], {
            readStdin: () => JSON.stringify(plan),
          }),
        /Unknown flashmob member handle/
      );
    }
  );
});

test('7. red-team & code-review regressions: git mv rename, case-insensitive env scrub, whitespace baseRef, board ownership, unborn HEAD, and strict cap', () => {
  // 7a. `git mv` across slice boundaries flags out-of-scope path (both old & new paths audited)
  withTempGitRepo(
    {
      'lib/alpha/mod.js': 'module.exports = { a: 1 };\n',
      'lib/beta/core.js': 'module.exports = { b: 2 };\n',
    },
    (repoDir) => {
      const plan = makeStandardPlan();
      gitInRepo(repoDir, ['mv', 'lib/alpha/mod.js', 'lib/beta/moved.js']);
      const verdict = auditSliceChanges({
        plan,
        handle: 'writer-a',
        repoRoot: repoDir,
      });
      assert.equal(verdict.ok, false);
      assert.ok(
        verdict.violations.some((v) => v.kind === 'boundaryViolation' && v.path === 'lib/beta/moved.js'),
        'expected renamed destination outside writer-a slice to trigger boundaryViolation'
      );

      // 7b. Whitespace-only baseRef fails closed instead of silently falling back to HEAD
      assert.throws(
        () =>
          auditSliceChanges({
            plan,
            handle: 'writer-a',
            repoRoot: repoDir,
            baseRef: '   ',
          }),
        /Invalid git base ref/
      );

      // 7c. CLI verify-diff rejects symlinked --cwd before resolving relative --plan
      const symParent = makeTempDir('crew-slice-audit-symcwd-');
      try {
        const linkToRepo = path.join(symParent, 'repo-link');
        fs.symlinkSync(repoDir, linkToRepo);
        writeFileEnsureDir(path.join(repoDir, 'plan.json'), JSON.stringify(plan));
        assert.throws(
          () =>
            runCli([
              'verify-diff',
              '--handle',
              'writer-a',
              '--cwd',
              `${linkToRepo}${path.sep}..${path.sep}${path.basename(linkToRepo)}`,
              '--plan',
              'plan.json',
              '--json',
            ]),
          /symlink/i
        );
      } finally {
        fs.rmSync(symParent, { recursive: true, force: true });
      }
    }
  );

  // 7d. Case-insensitive env scrubbing strips DYLD_*, LD_*, GIT_*, Node_Options, Bash_Env, Pager
  const scrubbed = buildScrubbedGitEnv({
    PATH: '/usr/bin',
    Git_Dir: '/tmp/evil',
    DYLD_FRAMEWORK_PATH: '/tmp/evil',
    dyld_fallback_library_path: '/tmp/evil',
    LD_LIBRARY_PATH: '/tmp/evil',
    ld_audit: '/tmp/evil',
    Node_Options: '--require /tmp/evil.js',
    Bash_Env: '/tmp/evil.sh',
    Pager: 'evil-pager',
  });
  assert.equal(scrubbed.Git_Dir, undefined);
  assert.equal(scrubbed.DYLD_FRAMEWORK_PATH, undefined);
  assert.equal(scrubbed.dyld_fallback_library_path, undefined);
  assert.equal(scrubbed.LD_LIBRARY_PATH, undefined);
  assert.equal(scrubbed.ld_audit, undefined);
  assert.equal(scrubbed.Node_Options, undefined);
  assert.equal(scrubbed.Bash_Env, undefined);
  assert.equal(scrubbed.Pager, undefined);
  assert.equal(scrubbed.GIT_TERMINAL_PROMPT, '0');
  assert.equal(scrubbed.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(scrubbed.NO_COLOR, '1');
  assert.ok(HARDENED_GIT_FLAGS.includes('core.pager=cat'));
  assert.ok(HARDENED_GIT_FLAGS.includes('diff.relative=false'));

  // 7e. Plan declaring ownership under `.crew/flashmob` auto-enables board auditing
  withTempGitRepo({ 'README.md': '# Init\n' }, (repoDir) => {
    const boardPlan = planFlashmob({
      name: 'board-owner-wave',
      host: 'antigravity',
      slices: [
        makeSlice('board-writer', 'implement', ['.crew/flashmob/board-owner-wave/board.md'], true),
        makeSlice('other-writer', 'implement', ['lib/other.js'], true),
      ],
    });
    writeFileEnsureDir(
      path.join(repoDir, '.crew', 'flashmob', 'board-owner-wave', 'board.md'),
      '<!-- board -->\n'
    );
    const otherVerdict = auditSliceChanges({
      plan: boardPlan,
      handle: 'other-writer',
      repoRoot: repoDir,
    });
    assert.equal(otherVerdict.ok, false);
    assert.equal(otherVerdict.violations[0].ownerHandle, 'board-writer');
  });

  // 7f. Unborn HEAD (0-commit repo) audits staged & untracked files cleanly
  const unbornRepo = makeTempDir('crew-slice-audit-unborn-');
  try {
    gitInRepo(unbornRepo, ['init', '-q']);
    writeFileEnsureDir(path.join(unbornRepo, 'lib', 'alpha', 'new.js'), 'module.exports = 1;\n');
    gitInRepo(unbornRepo, ['add', 'lib/alpha/new.js']);
    const plan = makeStandardPlan();
    const passVerdict = auditSliceChanges({ plan, handle: 'writer-a', repoRoot: unbornRepo });
    assert.equal(passVerdict.ok, true);
    assert.equal(passVerdict.checkedCount, 1);

    const failVerdict = auditSliceChanges({
      plan,
      handle: 'neckbeard-reviewer',
      repoRoot: unbornRepo,
    });
    assert.equal(failVerdict.ok, false);
    assert.equal(failVerdict.violations[0].kind, 'readOnlyMutation');
  } finally {
    fs.rmSync(unbornRepo, { recursive: true, force: true });
  }

  // 7g. Strict maxBytes enforcement in capSliceAuditReport (small maxBytes fails closed; huge handle bounded)
  assert.throws(
    () =>
      capSliceAuditReport(
        {
          schemaVersion: SCHEMA_VERSION,
          ok: true,
          handle: 'neckbeard-reviewer',
          writesAllowed: false,
          checkedCount: 0,
          violations: [],
        },
        128
      ),
    /too small to fit empty slice audit report envelope/
  );
  const boundedVerdict = capSliceAuditReport(
    {
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      handle: 'h'.repeat(10000),
      writesAllowed: true,
      checkedCount: 1,
      violations: [
        {
          kind: 'boundaryViolation',
          path: 'lib/beta/core.js',
          ownerHandle: 'o'.repeat(10000),
          reason: 'r'.repeat(10000),
        },
      ],
    },
    MAX_SLICE_AUDIT_OUTPUT_BYTES
  );
  assert.ok(Buffer.byteLength(JSON.stringify(boundedVerdict), 'utf8') <= MAX_SLICE_AUDIT_OUTPUT_BYTES);
  assert.ok(boundedVerdict.handle.length <= 64);
  assert.ok(boundedVerdict.violations[0].ownerHandle.length <= 64);
});
