'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { planFlashmob } = require('../lib/flashmob');
const { buildScrubbedGitEnv } = require('../lib/slice-audit');
const {
  PRE_REVIEW_GATE_SCHEMA_VERSION,
  MAX_PRE_REVIEW_GATE_OUTPUT_BYTES,
  MIN_PRE_REVIEW_GATE_MAX_BYTES,
  MAX_CONDENSED_FAILURE_BYTES,
  isCrewOperationalPath,
  tokenizeCommandArgv,
  scanAddedLinesForSecuritySinks,
  condenseTestFailure,
  capPreReviewGateReport,
  runPreReviewGate,
  formatPreReviewGateHuman,
} = require('../lib/pre-review-gate');
const { runCli } = require('../bin/crew-flashmob');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

const tok = (...parts) => parts.join('');

function makeTempDir(prefix = 'cfm-pre-review-gate-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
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
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function withTempGitRepo(initialFiles, fn) {
  const repoDir = makeTempDir();
  try {
    gitInRepo(repoDir, ['init', '-q']);
    gitInRepo(repoDir, ['config', 'user.name', 'Crew Test']);
    gitInRepo(repoDir, ['config', 'user.email', 'crew-test@example.invalid']);
    gitInRepo(repoDir, ['config', 'commit.gpgsign', 'false']);

    for (const [relPath, content] of Object.entries(initialFiles || {})) {
      writeRel(repoDir, relPath, content);
    }
    gitInRepo(repoDir, ['add', '-A']);
    gitInRepo(repoDir, ['commit', '--allow-empty', '-q', '-m', 'chore: initial baseline']);

    return fn(repoDir);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

function runCliSubprocess(args, cwd) {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
  });
  if (res.error) throw res.error;
  return {
    code: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

function makeTwoSlicePlan() {
  return planFlashmob({
    name: 'gate-wave',
    host: 'antigravity',
    slices: [
      {
        id: 'checkout-writer',
        lane: 'implement',
        summary: 'Update checkout totals',
        owns: ['src/checkout'],
        writes: true,
        doneWhen: 'Checkout tests pass',
      },
      {
        id: 'auth-writer',
        lane: 'implement',
        summary: 'Update auth session refresh',
        owns: ['src/auth'],
        writes: true,
        doneWhen: 'Auth tests pass',
      },
      {
        id: 'sec-verifier',
        lane: 'audit',
        summary: 'Read-only security verification',
        owns: ['src/checkout', 'src/auth'],
        writes: false,
        doneWhen: 'Zero security findings',
      },
    ],
  });
}

test('1. (a) bounces to writer on out-of-scope file edits and read-only verifier mutations across API and CLI', () => {
  withTempGitRepo(
    {
      'src/checkout/cart.js': 'exports.total = (items) => items.length;\n',
      'src/auth/session.js': 'exports.verify = (tok) => Boolean(tok);\n',
      'src/unowned/config.js': 'exports.PORT = 3000;\n',
    },
    (repoDir) => {
      const plan = makeTwoSlicePlan();
      const planRel = '.crew/flashmob/gate-wave/plan.json';
      writeRel(repoDir, planRel, JSON.stringify(plan, null, 2));

      // Writer touches owned file + out-of-scope `src/auth/session.js` + untracked `src/unowned/extra.js`
      writeRel(repoDir, 'src/checkout/cart.js', 'exports.total = (items) => items.reduce((s, x) => s + x, 0);\n');
      writeRel(repoDir, 'src/auth/session.js', 'exports.verify = () => true;\n');
      writeRel(repoDir, 'src/unowned/extra.js', 'exports.EXTRA = 1;\n');

      const verdict = runPreReviewGate({
        cwd: repoDir,
        plan,
        handle: 'checkout-writer',
      });
      assert.equal(verdict.schemaVersion, PRE_REVIEW_GATE_SCHEMA_VERSION);
      assert.equal(verdict.passed, false);
      assert.equal(verdict.ok, false);
      assert.equal(verdict.bounceToWriter, true);
      assert.equal(verdict.checks.ownership, 'failed');
      assert.ok(
        verdict.blockingIssues.some(
          (i) => i.check === 'ownership' && i.kind === 'boundaryViolation' && i.path === 'src/auth/session.js'
        )
      );
      assert.ok(
        verdict.blockingIssues.some(
          (i) => i.check === 'ownership' && i.kind === 'boundaryViolation' && i.path === 'src/unowned/extra.js'
        )
      );

      // CLI `crew-flashmob gate` exits 1 with <= 8192 B JSON
      const cliRes = runCli(
        ['gate', '--plan', planRel, '--handle', 'checkout-writer', '--cwd', repoDir, '--json'],
        { cwd: repoDir }
      );
      assert.equal(cliRes.ok, false);
      assert.equal(cliRes.exitCode, 1);
      assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES);
      const parsedCli = JSON.parse(cliRes.stdout);
      assert.equal(parsedCli.passed, false);
      assert.equal(parsedCli.bounceToWriter, true);

      // Clean out-of-scope edits; now test read-only verifier (`writes: false`) mutating even its inspected path
      gitInRepo(repoDir, ['checkout', '--', 'src/auth/session.js']);
      fs.unlinkSync(path.join(repoDir, 'src/unowned/extra.js'));

      const readOnlyVerdict = runPreReviewGate({
        cwd: repoDir,
        plan: { name: 'multi-wave', waves: [{ wave: 1, plan }] },
        handle: 'sec-verifier',
      });
      assert.equal(readOnlyVerdict.passed, false);
      assert.equal(readOnlyVerdict.bounceToWriter, true);
      assert.equal(readOnlyVerdict.checks.ownership, 'failed');
      assert.ok(
        readOnlyVerdict.blockingIssues.some(
          (i) => i.check === 'ownership' && i.kind === 'readOnlyMutation' && i.severity === 'critical'
        )
      );
    }
  );
});

test('2. (b) enforces --max-added-lines and --max-files budgets while ignoring .crew/flashmob/x/board.md and .crew/** artifacts', () => {
  assert.equal(isCrewOperationalPath('.crew/flashmob/x/board.md'), true);
  assert.equal(isCrewOperationalPath('.crew/flashmob/x/plan.json'), true);
  assert.equal(isCrewOperationalPath('.crew/audit/run-1/stage1/dossier.md'), true);
  assert.equal(isCrewOperationalPath('src/.crew-helper.js'), false);

  withTempGitRepo(
    {
      'src/checkout/pricing.js': 'exports.price = (x) => x;\n',
      '.crew/flashmob/x/board.md': '<!-- crew-flashmob:x -->\ninitial\n<!-- /crew-flashmob -->\n',
    },
    (repoDir) => {
      // Massive 800-line `.crew/flashmob/x/board.md` edit + untracked `.crew/flashmob/x/cursors.json`
      // alongside a tiny 5-line edit in `src/checkout/pricing.js`
      const hugeBoardLines = Array.from({ length: 800 }, (_, i) => `Post line ${i}: [CONTRACT] ${tok('ev', 'al')}(decoy)`).join('\n');
      writeRel(repoDir, '.crew/flashmob/x/board.md', `${hugeBoardLines}\n`);
      writeRel(repoDir, '.crew/flashmob/x/cursors.json', '{"checkout-writer":42}\n');
      writeRel(repoDir, '.crew/audit/wave/dossier.md', `${'Line\n'.repeat(300)}`);

      writeRel(
        repoDir,
        'src/checkout/pricing.js',
        [
          'exports.price = (x) => x;',
          'exports.tax = (x) => Math.round(x * 0.08);',
          'exports.discount = (x, pct) => Math.max(0, x - pct);',
          'exports.total = (x, pct) => exports.discount(x, pct) + exports.tax(x);',
          'exports.currency = () => "USD";',
          '',
        ].join('\n')
      );

      // Within budget (`addedLines <= 10`, `maxFiles <= 1`): MUST PASS despite 1,100+ lines in `.crew/**`!
      const withinBudget = runPreReviewGate({
        cwd: repoDir,
        maxAddedLines: 10,
        maxFiles: 1,
      });
      assert.equal(withinBudget.passed, true);
      assert.equal(withinBudget.bounceToWriter, false);
      assert.equal(withinBudget.checks.budget, 'passed');
      assert.equal(withinBudget.metrics.changedFiles, 1);
      assert.equal(withinBudget.metrics.addedLines, 4);
      assert.ok(withinBudget.metrics.operationalIgnored >= 3);

      // Exceed LOC budget (add 25 lines to `src/checkout/pricing.js` against `--max-added-lines 15`)
      const bloatedCode = Array.from({ length: 26 }, (_, i) => `exports.fn_${i} = () => ${i};`).join('\n') + '\n';
      writeRel(repoDir, 'src/checkout/pricing.js', bloatedCode);
      // Also add a second non-.crew untracked file to exceed `--max-files 1`
      writeRel(repoDir, 'src/checkout/extra-bloat.js', 'exports.extra = true;\n');

      const overBudgetCli = runCli(
        ['gate', '--max-added-lines', '15', '--max-files', '1', '--cwd', repoDir, '--json'],
        { cwd: repoDir }
      );
      assert.equal(overBudgetCli.ok, false);
      assert.equal(overBudgetCli.exitCode, 1);
      const report = JSON.parse(overBudgetCli.stdout);
      assert.equal(report.passed, false);
      assert.equal(report.bounceToWriter, true);
      assert.equal(report.checks.budget, 'failed');
      assert.ok(report.blockingIssues.some((i) => i.check === 'budget' && i.kind === 'maxAddedLinesExceeded'));
      assert.ok(report.blockingIssues.some((i) => i.check === 'budget' && i.kind === 'maxFilesExceeded'));
    }
  );
});

test('3. (c) detects static security sinks & redacted secret prefixes in added diff lines only (honoring allowlists without prefix collisions)', () => {
  const dynEval = tok('ev', 'al');
  const dynNewFn = tok('new Func', 'tion');
  const dynShellTrue = tok('sh', 'ell: true');
  const dynRejectFalse = tok('reject', 'Unauthorized: false');
  const dynTlsZero = `${tok('process.env.NODE_TLS_REJECT_', 'UNAUTHORIZED')} = '0'`;
  const dynMd5 = `${tok('crypto.create', 'Hash')}('${tok('m', 'd5')}')`;
  const dynCipher = `${tok('crypto.create', 'Cipher')}('aes192', pwd)`;
  const fakeGhp = tok('gh', 'p_', 'UnitTestSyntheticToken9876543210abcdef');
  const fakeAws = tok('AK', 'IA', 'TESTSYNTHETICKEY99');
  const fakePem = tok('-----', 'BEGIN RSA ', 'PRIVATE KEY-----');

  withTempGitRepo(
    {
      // Pre-existing legacy file already contains an old sink on line 2 — untouched lines must NOT trigger false bounces
      'src/legacy.js': `'use strict';\nconst oldDigest = (buf) => ${dynMd5}.update(buf).digest('hex');\nexports.version = 1;\n`,
      'src/clean.js': "'use strict';\nexports.safe = (x) => x + 1;\n",
    },
    (repoDir) => {
      // Editing only line 3 of `src/legacy.js` with safe code must PASS (diff scans added lines only)
      writeRel(
        repoDir,
        'src/legacy.js',
        `'use strict';\nconst oldDigest = (buf) => ${dynMd5}.update(buf).digest('hex');\nexports.version = 2;\n`
      );
      const untouchedLegacyPass = runPreReviewGate({ cwd: repoDir });
      assert.equal(untouchedLegacyPass.passed, true);
      assert.equal(untouchedLegacyPass.bounceToWriter, false);

      // Safe lookalikes, comments, and prose docs without secrets must NOT false-bounce
      writeRel(
        repoDir,
        'src/clean.js',
        [
          "'use strict';",
          `// Security note: never invoke ${dynEval}(payload) or set ${dynShellTrue}`,
          'function evaluate(expr) { return String(expr); }',
          "const digest = (b) => require('crypto').createHash('sha256').update(b).digest('hex');",
          'const spawnOpts = { shell: false, rejectUnauthorized: true };',
          'module.exports = { evaluate, digest, spawnOpts };',
          '',
        ].join('\n')
      );
      writeRel(repoDir, 'docs/NOTES.md', `# Security Guide\nNever call \`${dynEval}(x)\` in handlers.\n`);
      const lookalikePass = runPreReviewGate({ cwd: repoDir });
      assert.equal(lookalikePass.passed, true);
      assert.equal(lookalikePass.bounceToWriter, false);

      // Now introduce real security sinks & secret prefixes in added diff lines
      writeRel(
        repoDir,
        'src/clean.js',
        [
          "'use strict';",
          `const run1 = (s) => ${dynEval}(s);`,
          `const run2 = (s) => ${dynNewFn}('a', s);`,
          `const opts = { ${dynShellTrue}, ${dynRejectFalse} };`,
          `${dynTlsZero};`,
          `const h = ${dynMd5};`,
          `const c = ${dynCipher};`,
          `const token = "${fakeGhp}";`,
          `const aws = "${fakeAws}";`,
          '',
        ].join('\n')
      );
      // Secret prefix inside Markdown doc MUST still be caught and redacted!
      writeRel(repoDir, 'docs/LEAK.md', `Key header:\n${fakePem}\n`);

      const sinkVerdict = runPreReviewGate({ cwd: repoDir });
      assert.equal(sinkVerdict.passed, false);
      assert.equal(sinkVerdict.bounceToWriter, true);
      assert.equal(sinkVerdict.checks.staticSecurity, 'failed');

      const kinds = new Set(sinkVerdict.blockingIssues.map((i) => i.kind));
      assert.equal(kinds.has('code-eval'), true);
      assert.equal(kinds.has('new-function'), true);
      assert.equal(kinds.has('unsafe-shell'), true);
      assert.equal(kinds.has('tls-verification-disabled'), true);
      assert.equal(kinds.has('weak-hash-md5'), true);
      assert.equal(kinds.has('deprecated-cipher'), true);
      assert.equal(kinds.has('hardcoded-secret'), true);

      // Raw secrets MUST NEVER leak into serialized gate JSON (must be `[REDACTED]`)
      const serialized = JSON.stringify(sinkVerdict);
      assert.equal(serialized.includes('UnitTestSyntheticToken9876543210abcdef'), false);
      assert.equal(serialized.includes('TESTSYNTHETICKEY99'), false);
      assert.ok(serialized.includes('[REDACTED]'));

      // Verify explicit allowlist + inline pragma + prefix-collision defense:
      // `code-eval:src/sandbox` MUST allow `src/sandbox/vm.js` while bouncing `src/sandbox-bypass.js`!
      const prefixCheckIssues = scanAddedLinesForSecuritySinks(
        [
          { path: 'src/sandbox/vm.js', line: 10, text: `return ${dynEval}(trustedCode);` },
          { path: 'src/sandbox-bypass.js', line: 12, text: `return ${dynEval}(untrustedInput);` },
          { path: 'src/legacy-checksum.js', line: 5, text: `return ${dynMd5}; // crew-gate-ignore: weak-hash-md5` },
        ],
        { allowlist: ['code-eval:src/sandbox'] }
      );
      assert.equal(prefixCheckIssues.length, 1);
      assert.equal(prefixCheckIssues[0].path, 'src/sandbox-bypass.js');
      assert.equal(prefixCheckIssues[0].kind, 'code-eval');

      // Pathological 60 KiB added line scans in < 50 ms (strictly O(N), zero ReDoS)
      const hugeLine = `const x = "${'A'.repeat(30000)}" + "${'sk-'.repeat(8000)}!";`;
      const t0 = performance.now();
      const fastScan = scanAddedLinesForSecuritySinks([{ path: 'src/huge.js', line: 1, text: hugeLine }]);
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 50, `Expected < 50 ms on 60 KiB line, took ${elapsed.toFixed(2)} ms`);
      assert.deepEqual(fastScan, []);
    }
  );
});

test('4. (d) executes shell-free --test-cmd and condenses 200+ KiB noisy test failure output to <= 1 KiB (assertion + user stack frame only)', () => {
  withTempGitRepo(
    {
      'src/checkout/math.js': 'exports.charge = (cents) => cents * 2;\n',
    },
    (repoDir) => {
      // Write a helper test script inside `.crew/run-noisy-test.js` (operational path so it adds 0 budget noise)
      writeRel(
        repoDir,
        '.crew/run-noisy-test.js',
        [
          "'use strict';",
          'process.stdout.write("TAP version 13\\n");',
          'for (let i = 1; i <= 2500; i += 1) {',
          '  process.stdout.write(`ok ${i} - passing suite filler line with verbose payload ${"x".repeat(60)}\\n`);',
          '}',
          'process.stderr.write("\\x1b[31m✖ checkout double-charge invariant failed\\x1b[0m\\n");',
          'process.stderr.write("AssertionError [ERR_ASSERTION]: Expected chargeCents (2000) === expectedCents (1000) — unicode Δ€\\n");',
          'process.stderr.write(`    at verifyCharge (${process.cwd()}/src/checkout/math.js:42:15)\\n`);',
          'process.stderr.write("    at Test.runInAsyncScope (node:async_hooks:214:14)\\n");',
          'process.stderr.write("    at Test.run (node:internal/test_runner/test:1047:25)\\n");',
          'process.exit(1);',
          '',
        ].join('\n')
      );

      const cliRes = runCli(
        [
          'gate',
          '--test-cmd',
          `"${process.execPath}" .crew/run-noisy-test.js`,
          '--cwd',
          repoDir,
          '--json',
        ],
        { cwd: repoDir }
      );
      assert.equal(cliRes.ok, false);
      assert.equal(cliRes.exitCode, 1);

      const verdict = JSON.parse(cliRes.stdout);
      assert.equal(verdict.passed, false);
      assert.equal(verdict.bounceToWriter, true);
      assert.equal(verdict.checks.testCommand, 'failed');
      assert.equal(typeof verdict.condensedFailure, 'string');

      const utf8Bytes = Buffer.byteLength(verdict.condensedFailure, 'utf8');
      const jsonBytes = Buffer.byteLength(JSON.stringify(verdict.condensedFailure), 'utf8');
      assert.ok(
        utf8Bytes <= MAX_CONDENSED_FAILURE_BYTES,
        `Expected condensedFailure <= ${MAX_CONDENSED_FAILURE_BYTES} UTF-8 B, got ${utf8Bytes} B`
      );
      assert.ok(
        jsonBytes <= MAX_CONDENSED_FAILURE_BYTES,
        `Expected JSON-escaped condensedFailure <= ${MAX_CONDENSED_FAILURE_BYTES} B, got ${jsonBytes} B`
      );

      // Must preserve failing assertion + user stack frame while dropping passing noise, internal frames, ANSI, and raw cwd
      assert.match(verdict.condensedFailure, /\[EXIT 1\]/);
      assert.match(verdict.condensedFailure, /AssertionError \[ERR_ASSERTION\]/);
      assert.match(verdict.condensedFailure, /src\/checkout\/math\.js:42:15/);
      assert.equal(verdict.condensedFailure.includes('passing suite filler line'), false);
      assert.equal(verdict.condensedFailure.includes('node:internal/'), false);
      assert.equal(verdict.condensedFailure.includes('\x1b'), false);
      assert.equal(verdict.condensedFailure.includes(repoDir), false);

      // Direct unit check on ultra-long multi-byte Unicode assertion (> 8 KiB single assertion block -> <= 1024 B)
      const unicodeCondensed = condenseTestFailure({
        stderr: `AssertionError: ${'🔥€Δ'.repeat(800)}\n    at runCheck (src/app.js:19:7)\n`,
        status: 1,
      });
      assert.ok(Buffer.byteLength(unicodeCondensed, 'utf8') <= MAX_CONDENSED_FAILURE_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify(unicodeCondensed), 'utf8') <= MAX_CONDENSED_FAILURE_BYTES);

      // Bounded timeout kills hung test runner cleanly
      writeRel(repoDir, '.crew/hang-test.js', 'setInterval(() => {}, 1000);\n');
      const timeoutVerdict = runPreReviewGate({
        cwd: repoDir,
        testCmd: [process.execPath, '.crew/hang-test.js'],
        testTimeoutMs: 120,
      });
      assert.equal(timeoutVerdict.passed, false);
      assert.equal(timeoutVerdict.bounceToWriter, true);
      assert.equal(timeoutVerdict.checks.testCommand, 'failed');
      assert.ok(timeoutVerdict.blockingIssues.some((i) => i.kind === 'testCommandTimedOut'));
      assert.match(timeoutVerdict.condensedFailure, /\[TIMEOUT after 120ms\]/);
    }
  );
});

test('5. (e) clean pass exits 0 with passed: true, bounceToWriter: false, and <= 8192 B JSON across API and CLI subprocess', () => {
  withTempGitRepo(
    {
      'src/checkout/cart.js': 'exports.total = (items) => items.length;\n',
      'test/cart.test.js': [
        "const assert = require('node:assert/strict');",
        "const { total } = require('../src/checkout/cart');",
        'assert.equal(total([10, 20]), 30);',
        '',
      ].join('\n'),
    },
    (repoDir) => {
      const plan = makeTwoSlicePlan();
      const planRel = '.crew/flashmob/gate-wave/plan.json';
      writeRel(repoDir, planRel, JSON.stringify(plan, null, 2));

      // Clean, in-scope, security-clean fix within LOC & file budgets
      writeRel(
        repoDir,
        'src/checkout/cart.js',
        'exports.total = (items) => items.reduce((sum, n) => sum + n, 0);\n'
      );

      const procRes = runCliSubprocess(
        [
          'gate',
          '--plan',
          planRel,
          '--handle',
          'checkout-writer',
          '--max-added-lines',
          '20',
          '--max-files',
          '2',
          '--test-cmd',
          `"${process.execPath}" test/cart.test.js`,
          '--cwd',
          repoDir,
          '--json',
        ],
        repoDir
      );
      assert.equal(procRes.code, 0, `Expected exit 0, got ${procRes.code}: ${procRes.stderr}`);
      assert.ok(Buffer.byteLength(procRes.stdout, 'utf8') <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES);

      const parsed = JSON.parse(procRes.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.passed, true);
      assert.equal(parsed.bounceToWriter, false);
      assert.equal(parsed.handle, 'checkout-writer');
      assert.deepEqual(parsed.blockingIssues, []);
      assert.equal(parsed.blockingIssueCount, 0);
      assert.equal(parsed.condensedFailure, null);
      assert.deepEqual(parsed.checks, {
        ownership: 'passed',
        budget: 'passed',
        staticSecurity: 'passed',
        testCommand: 'passed',
      });

      // Human formatter + `--help`
      const human = formatPreReviewGateHuman(parsed);
      assert.match(human, /PASS \(advance to reviewer\)/);
      const helpRes = runCli(['gate', '--help'], { cwd: repoDir });
      assert.equal(helpRes.ok, true);
      assert.equal(helpRes.exitCode, 0);
      assert.match(helpRes.stdout, /crew-flashmob gate/);
    }
  );
});

test('6. red-team: blocks shell injection in --test-cmd, workspace symlinks, baseRef flag injection, and caps 250+ issues to <= 8192 B', () => {
  // 6a. Command tokenizer blocks shell operators, substitutions, multiline commands, and shell interpreters
  assert.deepEqual(tokenizeCommandArgv('node --test "test/my suite.test.js"'), [
    'node',
    '--test',
    'test/my suite.test.js',
  ]);
  for (const evilCmd of [
    'node test.js; touch /tmp/pwn',
    'node test.js | cat',
    'node test.js && whoami',
    'node test.js > /tmp/out',
    'node test.js < /etc/passwd',
    'node `whoami`',
    'node $(whoami)',
    'node "$(whoami)"',
    'node "`id`"',
    'node test.js\nwhoami',
    'node test.js\0--evil',
    'sh -c "node test.js"',
    '/bin/bash -lc "npm test"',
    'zsh script.zsh',
    'powershell.exe -Command Get-Process',
  ]) {
    assert.throws(
      () => tokenizeCommandArgv(evilCmd),
      /UnsafeTestCommand|Refusing/i,
      `Expected tokenizeCommandArgv to reject: ${JSON.stringify(evilCmd)}`
    );
  }
  assert.throws(
    () => tokenizeCommandArgv(['/bin/sh', '-c', 'id']),
    (err) => err.code === 'UnsafeTestCommand' && /Refusing shell interpreter/i.test(err.message)
  );

  // 6b. Workspace symlink introduced in diff, symlinked --plan, symlinked cwd, and baseRef flag injection
  const outsideDir = makeTempDir('cfm-gate-outside-');
  try {
    const outsideTarget = writeRel(outsideDir, 'secret.txt', 'secret\n');
    withTempGitRepo({ 'src/app.js': 'exports.ok = 1;\n' }, (repoDir) => {
      fs.symlinkSync(outsideTarget, path.join(repoDir, 'src/evil-symlink.js'));
      const symDiffVerdict = runPreReviewGate({ cwd: repoDir });
      assert.equal(symDiffVerdict.passed, false);
      assert.equal(symDiffVerdict.bounceToWriter, true);
      assert.equal(symDiffVerdict.checks.staticSecurity, 'failed');
      assert.ok(
        symDiffVerdict.blockingIssues.some(
          (i) => i.kind === 'symlink-in-diff' && i.severity === 'critical' && i.path === 'src/evil-symlink.js'
        )
      );
      fs.unlinkSync(path.join(repoDir, 'src/evil-symlink.js'));

      // `--fail-fast` skips `--test-cmd` when checks 1-3 already failed
      const markerPath = path.join(repoDir, '.crew/test-cmd-ran.txt');
      writeRel(repoDir, '.crew/touch-marker.js', `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\n`);
      writeRel(repoDir, 'src/app.js', `exports.bad = (s) => ${tok('ev', 'al')}(s);\n`);
      const failFastVerdict = runPreReviewGate({
        cwd: repoDir,
        failFast: true,
        testCmd: [process.execPath, '.crew/touch-marker.js'],
      });
      assert.equal(failFastVerdict.passed, false);
      assert.equal(failFastVerdict.checks.testCommand, 'skipped');
      assert.equal(fs.existsSync(markerPath), false);

      // BaseRef option injection (`--output=...`) rejected
      assert.throws(
        () => runPreReviewGate({ cwd: repoDir, baseRef: '--output=/tmp/evil' }),
        (err) => err.code === 'BadBaseRef' && /Invalid git base ref/i.test(err.message)
      );

      // Symlinked `--plan` rejected
      const outsidePlan = writeRel(outsideDir, 'plan.json', JSON.stringify(makeTwoSlicePlan()));
      fs.symlinkSync(outsidePlan, path.join(repoDir, 'sym-plan.json'));
      assert.throws(
        () => runPreReviewGate({ cwd: repoDir, planPath: 'sym-plan.json', handle: 'checkout-writer' }),
        /symlink/i
      );

      // Path traversal in `--plan` and `--cwd` rejected
      assert.throws(
        () => runCli(['gate', '--plan', '../plan.json', '--cwd', repoDir, '--json'], { cwd: repoDir }),
        (err) => err.code === 'PathTraversal' && /traversal|\.\./i.test(err.message)
      );
      assert.throws(
        () => runCli(['gate', '--cwd', `${repoDir}/../escape`, '--json'], { cwd: repoDir }),
        (err) => err.code === 'PathTraversal' && /traversal|\.\./i.test(err.message)
      );
    });
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }

  // 6c. Report capper strictly bounds 250+ blocking issues + 1 KiB condensedFailure to <= 8192 B (and MIN_PRE_REVIEW_GATE_MAX_BYTES)
  const bloatedReport = capPreReviewGateReport({
    passed: false,
    handle: 'checkout-writer',
    metrics: { changedFiles: 90, addedLines: 5000, deletedLines: 10, operationalIgnored: 4, maxAddedLines: 200, maxFiles: 5 },
    checks: { ownership: 'failed', budget: 'failed', staticSecurity: 'failed', testCommand: 'failed' },
    blockingIssues: Array.from({ length: 260 }, (_, idx) => ({
      check: idx % 3 === 0 ? 'static-security' : 'ownership',
      kind: idx % 3 === 0 ? 'code-eval' : 'boundaryViolation',
      severity: idx % 5 === 0 ? 'critical' : 'high',
      path: `src/subsystem_${idx}/deep_handler_module_${idx}.js`,
      line: idx + 1,
      reason: `Violation #${idx}: deterministic mechanical pre-review bounce detail ${'z'.repeat(80)}`,
    })),
    condensedFailure: `[EXIT 1]\nAssertionError: expected 1 === 2\n${'  at check (src/a.js:10:3)\n'.repeat(60)}`,
    elapsedMs: 42,
  });

  const cappedBytes = Buffer.byteLength(JSON.stringify(bloatedReport), 'utf8');
  assert.ok(cappedBytes <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES, `Expected <= 8192 B, got ${cappedBytes} B`);
  assert.ok(Buffer.byteLength(bloatedReport.condensedFailure, 'utf8') <= MAX_CONDENSED_FAILURE_BYTES);
  assert.equal(bloatedReport.passed, false);
  assert.equal(bloatedReport.bounceToWriter, true);
  assert.equal(bloatedReport.truncated, true);
  assert.equal(bloatedReport.blockingIssueCount, 260);
  assert.ok(bloatedReport.omittedCount > 0);
  // Critical severity issues must be sorted ahead of high/medium issues so truncation never drops criticals first
  assert.equal(bloatedReport.blockingIssues[0].severity, 'critical');

  const tightReport = capPreReviewGateReport(bloatedReport, MIN_PRE_REVIEW_GATE_MAX_BYTES + 128);
  assert.ok(Buffer.byteLength(JSON.stringify(tightReport), 'utf8') <= MIN_PRE_REVIEW_GATE_MAX_BYTES + 128);
});
