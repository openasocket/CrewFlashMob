'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { buildScrubbedGitEnv } = require('../lib/slice-audit');
const {
  MAX_PRE_REVIEW_GATE_OUTPUT_BYTES,
  evaluatePreReviewGate,
  runPreReviewGate,
  formatPreReviewGateHuman,
} = require('../lib/pre-review-gate');
const { findChromeExecutable } = require('../lib/wcag-cdp-check');
const { runCli } = require('../bin/crew-flashmob');

const tok = (...parts) => parts.join('');

function makeTempDir(prefix = 'cfm-gate-hygiene-') {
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

async function withTempGitRepoAsync(initialFiles, fn) {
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

    return await fn(repoDir);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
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

test('1. Static SQL template-literal interpolation check flags db.prepare/query/exec CWE-89 (single & multiline) while passing static parameterized branches and RegExp.exec', () => {
  assert.equal(evaluatePreReviewGate, runPreReviewGate);

  withTempGitRepo(
    {
      'src/forum.js': "'use strict';\nexports.listPosts = () => [];\n",
    },
    (repoDir) => {
      const interp = tok('$', '{');
      // 1a. Vulnerable CWE-89 single-line + multiline SQL template interpolations
      writeRel(
        repoDir,
        'src/forum.js',
        [
          "'use strict';",
          'exports.listPosts = (db, pool, sortDir, userId) => {',
          `  const s1 = db.${tok('pre', 'pare')}(\`SELECT * FROM posts ORDER BY created_at ${interp}sortDir}\`);`,
          `  const s2 = pool.${tok('qu', 'ery')}(\``,
          '    SELECT id, title FROM threads',
          `    WHERE author_id = ${interp}userId}`,
          '  `);',
          `  db.${tok('ex', 'ec')}(\`DELETE FROM sessions WHERE id = '${interp}userId}'\`);`,
          '  return [s1, s2];',
          '};',
          '',
        ].join('\n')
      );

      const badRes = runCli(['gate', '--cwd', repoDir, '--json'], { cwd: repoDir });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.exitCode, 1);
      assert.ok(Buffer.byteLength(badRes.stdout, 'utf8') <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES);
      const badVerdict = JSON.parse(badRes.stdout);
      assert.equal(badVerdict.passed, false);
      assert.equal(badVerdict.checks.staticSecurity, 'failed');
      const sqlIssues = badVerdict.blockingIssues.filter((i) => i.kind === 'sql-template-interpolation');
      assert.equal(sqlIssues.length, 3);
      assert.match(sqlIssues[0].reason, /stmtAsc\s*\/\s*stmtDesc/);
      assert.match(sqlIssues[0].reason, /CWE-89/);

      // 1b. Safe static pre-compiled branches (`stmtAsc` / `stmtDesc`) + `RegExp.exec` + `querySelector` MUST PASS
      writeRel(
        repoDir,
        'src/forum.js',
        [
          "'use strict';",
          'exports.listPosts = (db, sortDir, slug) => {',
          "  const stmtAsc = db.prepare(`SELECT * FROM posts WHERE slug = ? ORDER BY created_at ASC`);",
          "  const stmtDesc = db.prepare(`SELECT * FROM posts WHERE slug = ? ORDER BY created_at DESC`);",
          `  const re = /^[a-z0-9-]+$/; const ok = re.exec(\`post-${interp}slug}\`);`,
          '  return ok ? (sortDir === "asc" ? stmtAsc.all(slug) : stmtDesc.all(slug)) : [];',
          '};',
          '',
        ].join('\n')
      );

      const goodVerdict = evaluatePreReviewGate({ cwd: repoDir });
      assert.equal(goodVerdict.passed, true);
      assert.equal(goodVerdict.checks.staticSecurity, 'passed');
      assert.equal(goodVerdict.blockingIssues.length, 0);
    }
  );
});

test('2. Workspace symlink & polyglot cache hygiene catches gitignored data/symlink_to_etc, untracked .venv/uv.lock/__pycache__/.pytest_cache, and untracked scratch *.test.mjs', () => {
  const outsideDir = makeTempDir('cfm-outside-etc-');
  try {
    writeRel(outsideDir, 'passwd', 'nobody:*:-2:-2:Unprivileged User:/var/empty:/usr/bin/false\n');

    withTempGitRepo(
      {
        '.gitignore': 'data/\n',
        'src/search.py': 'def find_files(root):\n    return []\n',
        'tests/test_search.py': 'def test_ok():\n    assert True\n',
      },
      (repoDir) => {
        // 2a. Leftover symlink inside gitignored `data/symlink_to_etc` (bax-filesearch regression)
        fs.mkdirSync(path.join(repoDir, 'data'), { recursive: true });
        fs.symlinkSync(outsideDir, path.join(repoDir, 'data', 'symlink_to_etc'));

        const symVerdict = evaluatePreReviewGate({ cwd: repoDir });
        assert.equal(symVerdict.passed, false);
        assert.equal(symVerdict.checks.staticSecurity, 'failed');
        assert.ok(
          symVerdict.blockingIssues.some(
            (i) => i.kind === 'symlink-in-diff' && i.path === 'data/symlink_to_etc'
          )
        );
        fs.unlinkSync(path.join(repoDir, 'data', 'symlink_to_etc'));

        // 2b. Untracked `.venv/`, `uv.lock`, `__pycache__/`, and `.pytest_cache/` (RefactorBench regression)
        writeRel(repoDir, '.venv/pyvenv.cfg', 'home = /usr/bin\n');
        writeRel(repoDir, '.venv/lib/python3.12/site-packages/pkg.py', 'x = 1\n');
        writeRel(repoDir, 'uv.lock', 'version = 1\n');
        writeRel(repoDir, 'src/__pycache__/search.cpython-312.pyc', 'cache\n');
        writeRel(repoDir, '.pytest_cache/v/cache/nodeids', '[]\n');

        const polyVerdict = evaluatePreReviewGate({ cwd: repoDir });
        assert.equal(polyVerdict.passed, false);
        assert.equal(polyVerdict.checks.staticSecurity, 'failed');
        const polyPaths = new Set(
          polyVerdict.blockingIssues
            .filter((i) => i.kind === 'polyglot-cache-artifact')
            .map((i) => i.path)
        );
        assert.equal(polyPaths.has('.venv/'), true);
        assert.equal(polyPaths.has('uv.lock'), true);
        assert.equal(polyPaths.has('src/__pycache__/'), true);
        assert.equal(polyPaths.has('.pytest_cache/'), true);

        fs.rmSync(path.join(repoDir, '.venv'), { recursive: true, force: true });
        fs.unlinkSync(path.join(repoDir, 'uv.lock'));
        fs.rmSync(path.join(repoDir, 'src', '__pycache__'), { recursive: true, force: true });
        fs.rmSync(path.join(repoDir, '.pytest_cache'), { recursive: true, force: true });

        // 2c. Untracked scratch `*.test.mjs` outside allowed test dirs when `--max-changed-files` is active
        writeRel(repoDir, 'scratch-repro.test.mjs', "import assert from 'node:assert'; assert.ok(true);\n");
        writeRel(repoDir, 'tests/legit.test.mjs', "import assert from 'node:assert'; assert.ok(true);\n");

        const scratchRes = runCli(
          ['gate', '--max-changed-files', '5', '--cwd', repoDir, '--json'],
          { cwd: repoDir }
        );
        assert.equal(scratchRes.ok, false);
        const scratchVerdict = JSON.parse(scratchRes.stdout);
        assert.equal(scratchVerdict.checks.budget, 'failed');
        assert.ok(
          scratchVerdict.blockingIssues.some(
            (i) => i.kind === 'untracked-scratch-test' && i.path === 'scratch-repro.test.mjs'
          )
        );
        assert.equal(
          scratchVerdict.blockingIssues.some(
            (i) => i.kind === 'untracked-scratch-test' && i.path === 'tests/legit.test.mjs'
          ),
          false
        );

        fs.unlinkSync(path.join(repoDir, 'scratch-repro.test.mjs'));
        const cleanAfterScratch = runCli(
          ['gate', '--max-changed-files', '5', '--cwd', repoDir, '--json'],
          { cwd: repoDir }
        );
        assert.equal(cleanAfterScratch.ok, true);
      }
    );
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('3. Unintentional lockfile & dist/UMD bundle bloat check surfaces targeted bounce reason when --max-added-lines is set and source diff <= 200 lines', () => {
  withTempGitRepo(
    {
      'src/widget.js': 'exports.render = () => "v1";\n',
      'package-lock.json': '{\n  "name": "demo",\n  "lockfileVersion": 3\n}\n',
      'lib/widget.umd.js': '// compiled v1\n',
    },
    (repoDir) => {
      // Small 4-line source fix accompanied by +650-line package-lock.json and +550-line lib/widget.umd.js churn
      writeRel(
        repoDir,
        'src/widget.js',
        [
          'exports.render = (label = "v2") => {',
          '  const clean = String(label).trim();',
          '  return clean || "v2";',
          '};',
          '',
        ].join('\n')
      );
      const lockLines = ['{', '  "name": "demo",', '  "lockfileVersion": 3,', '  "packages": {'];
      for (let i = 0; i < 650; i += 1) {
        lockLines.push(`    "node_modules/pkg-${i}": { "version": "1.0.${i}" }${i < 649 ? ',' : ''}`);
      }
      lockLines.push('  }', '}', '');
      writeRel(repoDir, 'package-lock.json', lockLines.join('\n'));

      const umdLines = ['(function (root) {'];
      for (let i = 0; i < 550; i += 1) {
        umdLines.push(`  root["sym_${i}"] = ${i};`);
      }
      umdLines.push('})(globalThis);', '');
      writeRel(repoDir, 'lib/widget.umd.js', umdLines.join('\n'));

      const cliRes = runCli(
        ['gate', '--max-added-lines', '300', '--cwd', repoDir, '--json'],
        { cwd: repoDir }
      );
      assert.equal(cliRes.ok, false);
      assert.equal(cliRes.exitCode, 1);
      assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES);

      const verdict = JSON.parse(cliRes.stdout);
      assert.equal(verdict.checks.budget, 'failed');
      const bloatIssues = verdict.blockingIssues.filter((i) => i.kind === 'unintendedLockfileOrDistBloat');
      assert.equal(bloatIssues.length, 2);
      // High-severity targeted bloat reasons sort ahead of generic medium maxAddedLinesExceeded
      assert.equal(verdict.blockingIssues[0].kind, 'unintendedLockfileOrDistBloat');
      assert.ok(bloatIssues.some((i) => i.path === 'package-lock.json' && /git checkout -- package-lock\.json/.test(i.reason)));
      assert.ok(bloatIssues.some((i) => i.path === 'lib/widget.umd.js' && /compiled bundle\/dist churn/.test(i.reason)));
    }
  );
});

test('4. Computed WCAG 2.1 AA contrast & 390x844 mobile overflow pre-check catches 3.46:1 amber badge + overflow, skips gracefully without browser, and rejects non-loopback URLs', async () => {
  await withTempGitRepoAsync(
    {
      'src/backend.py': 'x = 1\n',
    },
    async (repoDir) => {
      // 4a. Non-loopback `--wcag-url` and path traversal `--wcag-html` fail closed immediately
      assert.throws(
        () => evaluatePreReviewGate({ cwd: repoDir, wcagUrl: 'https://example.com/app' }),
        (err) => err.code === 'UnsafeWcagTarget' && /non-loopback/i.test(err.message)
      );
      assert.throws(
        () => evaluatePreReviewGate({ cwd: repoDir, wcagHtml: '../outside.html' }),
        (err) => err.code === 'PathTraversal'
      );

      // 4b. When only backend `.py` changed (no `.html`/`.css` modified), wcag check skips cleanly
      writeRel(repoDir, 'public/index.html', '<!doctype html><html><body><p>Hello</p></body></html>\n');
      gitInRepo(repoDir, ['add', 'public/index.html']);
      gitInRepo(repoDir, ['commit', '-q', '-m', 'add baseline html']);
      writeRel(repoDir, 'src/backend.py', 'x = 2\n');

      const noUiDiffVerdict = evaluatePreReviewGate({
        cwd: repoDir,
        wcagHtml: 'public/index.html',
      });
      assert.equal(noUiDiffVerdict.passed, true);
      assert.equal(noUiDiffVerdict.checks.wcag, 'skipped');
      assert.equal(noUiDiffVerdict.wcagAudit.reason, 'no-ui-files-modified');

      // 4c. Modify HTML/CSS with Frontend-Bench <4.5:1 amber badge AND 520px mobile overflow box
      writeRel(
        repoDir,
        'public/index.html',
        [
          '<!doctype html>',
          '<html lang="en"><head><meta charset="utf-8">',
          '<meta name="viewport" content="width=device-width, initial-scale=1">',
          '<style>',
          '  :root { --bg: #ffffff; --ink: #111827; }',
          '  body { margin: 0; background: var(--bg); color: var(--ink); font-family: sans-serif; }',
          '  .amber-badge { display: inline-block; padding: 4px 10px; font-size: 14px; background: #fef3c7; color: #d97706; }',
          '  .wide-banner { width: 520px; padding: 12px; background: #1e293b; color: #ffffff; }',
          '</style></head><body>',
          '  <h1>Dashboard</h1>',
          '  <span class="amber-badge">Pending Approval</span>',
          '  <div class="wide-banner">Fixed 520px desktop banner causing mobile overflow</div>',
          '</body></html>',
          '',
        ].join('\n')
      );

      // Graceful skip when no browser binary is installed (`CREW_WCAG_CHROME_BIN=none`)
      const noBrowserRes = runCli(
        ['gate', '--wcag-html', 'public/index.html', '--cwd', repoDir, '--json'],
        { cwd: repoDir, env: { ...process.env, CREW_WCAG_CHROME_BIN: 'none' } }
      );
      assert.equal(noBrowserRes.ok, true);
      const noBrowserVerdict = JSON.parse(noBrowserRes.stdout);
      assert.equal(noBrowserVerdict.passed, true);
      assert.equal(noBrowserVerdict.checks.wcag, 'skipped');
      assert.equal(noBrowserVerdict.wcagAudit.status, 'skipped');
      assert.equal(noBrowserVerdict.wcagAudit.reason, 'browser-unavailable');

      // When Chrome/Chromium is available on the host, execute real headless CDP contrast + 390x844 overflow check
      const chromeBin = findChromeExecutable(null, process.env);
      if (!chromeBin) {
        return;
      }

      const failWcagRes = runCli(
        ['gate', '--wcag-html', 'public/index.html', '--cwd', repoDir, '--json'],
        { cwd: repoDir }
      );
      assert.equal(failWcagRes.ok, false);
      assert.ok(Buffer.byteLength(failWcagRes.stdout, 'utf8') <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES);
      const failWcag = JSON.parse(failWcagRes.stdout);
      assert.equal(failWcag.passed, false);
      assert.equal(failWcag.checks.wcag, 'failed');
      assert.ok(
        failWcag.blockingIssues.some(
          (i) => i.check === 'wcag' && i.kind === 'wcagContrastViolation' && /amber-badge/.test(i.reason)
        )
      );
      assert.ok(
        failWcag.blockingIssues.some(
          (i) => i.check === 'wcag' && i.kind === 'mobileHorizontalOverflow' && /390x844/.test(i.reason)
        )
      );

      // Fix contrast (#92400e on #fef3c7 >= 5.9:1) and responsive width (`max-width: 100%; box-sizing: border-box;`)
      const accessibleHtml = [
        '<!doctype html>',
        '<html lang="en"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<style>',
        '  :root { --bg: #ffffff; --ink: #111827; }',
        '  *, *::before, *::after { box-sizing: border-box; }',
        '  body { margin: 0; background: var(--bg); color: var(--ink); font-family: sans-serif; }',
        '  .amber-badge { display: inline-block; padding: 4px 10px; font-size: 14px; background: #fef3c7; color: #92400e; }',
        '  .wide-banner { width: 100%; max-width: 520px; padding: 12px; background: #1e293b; color: #ffffff; }',
        '</style></head><body>',
        '  <h1>Dashboard</h1>',
        '  <span class="amber-badge">Pending Approval</span>',
        '  <div class="wide-banner">Responsive banner</div>',
        '</body></html>',
        '',
      ].join('\n');
      writeRel(repoDir, 'public/index.html', accessibleHtml);

      // Spawn out-of-process loopback HTTP server so synchronous `evaluatePreReviewGate` does not block the server's event loop
      const serverChild = spawn(
        process.execPath,
        [
          '-e',
          `const http = require('node:http');
           const html = process.argv[1];
           const srv = http.createServer((_req, res) => {
             res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
             res.end(html);
           });
           srv.listen(0, '127.0.0.1', () => {
             process.stdout.write(String(srv.address().port) + '\\n');
           });`,
          accessibleHtml,
        ],
        { shell: false, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      try {
        const port = await new Promise((resPort, rejPort) => {
          let buf = '';
          serverChild.on('error', rejPort);
          serverChild.stdout.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) resPort(Number(buf.slice(0, nl).trim()));
          });
        });
        const passUrlVerdict = evaluatePreReviewGate({
          cwd: repoDir,
          wcagUrl: `http://127.0.0.1:${port}/`,
        });
        assert.equal(passUrlVerdict.passed, true);
        assert.equal(passUrlVerdict.checks.wcag, 'passed');
        assert.equal(passUrlVerdict.wcagAudit.contrastFailures, 0);
        assert.equal(passUrlVerdict.wcagAudit.mobileOverflowPx, 0);
      } finally {
        try {
          serverChild.kill('SIGKILL');
        } catch {}
      }
    }
  );
});

test('5. Non-blocking structural (>50 lines / complexity >12) and greenfield CSS token advisories keep passed: true and fit <= 8192 B', () => {
  withTempGitRepo(
    {
      'src/small.js': 'exports.ok = (x) => x + 1;\n',
    },
    (repoDir) => {
      // 5a. Add a 62-line handler monolith with cyclomatic complexity > 12 + greenfield CSS with 5 hex colors and 0 :root custom properties
      const handlerBody = ['function handleMonolithRequest(req, res) {'];
      for (let i = 1; i <= 15; i += 1) {
        handlerBody.push(`  if (req.mode === ${i} && req.flag_${i}) {`);
        handlerBody.push(`    res.step_${i} = ${i};`);
        handlerBody.push('  }');
      }
      for (let i = 0; i < 16; i += 1) {
        handlerBody.push(`  const extraLine_${i} = ${i}; void extraLine_${i};`);
      }
      handlerBody.push('  return res;', '}', 'module.exports = { handleMonolithRequest };', '');
      writeRel(repoDir, 'src/monolith.js', handlerBody.join('\n'));

      writeRel(
        repoDir,
        'src/styles.css',
        [
          '.card { background: #ffffff; color: #1f2937; border: 1px solid #e5e7eb; }',
          '.badge { background: #fef3c7; color: #92400e; }',
          '',
        ].join('\n')
      );

      const cliRes = runCli(['gate', '--cwd', repoDir, '--json'], { cwd: repoDir });
      assert.equal(cliRes.ok, true);
      assert.equal(cliRes.exitCode, 0);
      assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_PRE_REVIEW_GATE_OUTPUT_BYTES);

      const verdict = JSON.parse(cliRes.stdout);
      assert.equal(verdict.passed, true);
      assert.equal(verdict.bounceToWriter, false);
      assert.equal(verdict.blockingIssueCount, 0);
      assert.ok(verdict.advisoryCount >= 2);
      assert.ok(
        verdict.advisories.some(
          (a) => a.kind === 'functionLengthAdvisory' && a.path === 'src/monolith.js'
        )
      );
      assert.ok(
        verdict.advisories.some(
          (a) => a.kind === 'cssDesignTokensAdvisory' && a.path === 'src/styles.css'
        )
      );

      const human = formatPreReviewGateHuman(verdict);
      assert.match(human, /Advisories \(non-blocking/);
    }
  );
});

test('6. GAP-03: catches and bounces gitignored .venv/, .venv*/, __pycache__/, .pytest_cache/, and uv.lock without symlink flood while sparing pre-existing committed uv.lock', () => {
  withTempGitRepo(
    {
      '.gitignore': ['.venv/', '.venv*/', '__pycache__/', '.pytest_cache/', 'uv.lock', ''].join('\n'),
      'src/app.py': 'def hello():\n    return "hi"\n',
      'tests/test_app.py': 'def test_hello():\n    assert True\n',
    },
    (repoDir) => {
      // Create gitignored virtualenv (including an internal symlink like real venvs), cache dirs, and uv.lock
      writeRel(repoDir, '.venv/pyvenv.cfg', 'home = /usr/bin\n');
      fs.mkdirSync(path.join(repoDir, '.venv', 'bin'), { recursive: true });
      fs.symlinkSync(process.execPath, path.join(repoDir, '.venv', 'bin', 'python'));
      writeRel(repoDir, '.venv-py312/pyvenv.cfg', 'home = /usr/bin\n');
      writeRel(repoDir, 'src/__pycache__/app.cpython-312.pyc', 'bytecode\n');
      writeRel(repoDir, '.pytest_cache/v/cache/nodeids', '[]\n');
      writeRel(repoDir, 'uv.lock', 'version = 1\n');

      // Confirm git status truly ignores all of them
      const statusOut = gitInRepo(repoDir, ['status', '--porcelain=v1', '--untracked-files=all']);
      assert.equal(statusOut.trim(), '', 'fixture .gitignore must hide all polyglot artifacts from git status');

      const verdict = evaluatePreReviewGate({ cwd: repoDir });
      assert.equal(verdict.passed, false);
      assert.equal(verdict.bounceToWriter, true);
      assert.equal(verdict.checks.staticSecurity, 'failed');

      const polyIssues = verdict.blockingIssues.filter((i) => i.kind === 'polyglot-cache-artifact');
      const polyPaths = new Set(polyIssues.map((i) => i.path));
      assert.equal(polyPaths.has('.venv/'), true);
      assert.equal(polyPaths.has('.venv-py312/'), true);
      assert.equal(polyPaths.has('src/__pycache__/'), true);
      assert.equal(polyPaths.has('.pytest_cache/'), true);
      assert.equal(polyPaths.has('uv.lock'), true);

      // Must NOT recurse into .venv/ to emit symlink-in-diff noise for .venv/bin/python
      const venvSymlinkNoise = verdict.blockingIssues.filter(
        (i) => i.kind === 'symlink-in-diff' && String(i.path || '').startsWith('.venv/')
      );
      assert.equal(venvSymlinkNoise.length, 0);

      // Cleaning all gitignored polyglot artifacts lets the gate pass
      fs.rmSync(path.join(repoDir, '.venv'), { recursive: true, force: true });
      fs.rmSync(path.join(repoDir, '.venv-py312'), { recursive: true, force: true });
      fs.rmSync(path.join(repoDir, 'src', '__pycache__'), { recursive: true, force: true });
      fs.rmSync(path.join(repoDir, '.pytest_cache'), { recursive: true, force: true });
      fs.unlinkSync(path.join(repoDir, 'uv.lock'));

      const cleanVerdict = evaluatePreReviewGate({ cwd: repoDir });
      assert.equal(cleanVerdict.passed, true);
      assert.equal(cleanVerdict.checks.staticSecurity, 'passed');
    }
  );

  // Pre-existing committed uv.lock in HEAD must NOT be falsely flagged
  withTempGitRepo(
    {
      '.gitignore': '.venv/\n__pycache__/\n',
      'uv.lock': 'version = 1\n',
      'src/app.py': 'def hello():\n    return "hi"\n',
    },
    (repoDir) => {
      writeRel(repoDir, 'src/app.py', 'def hello():\n    return "hello"\n');
      const verdict = evaluatePreReviewGate({ cwd: repoDir });
      assert.equal(verdict.passed, true);
      assert.equal(
        verdict.blockingIssues.some((i) => i.kind === 'polyglot-cache-artifact'),
        false
      );
    }
  );
});
