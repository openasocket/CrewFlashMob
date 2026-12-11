'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const {
  MAX_AUTOFIX_OUTPUT_BYTES,
  runSliceAutofix,
  checkCrewPluginManifests,
  capAutofixOutput,
} = require('../lib/autofix-hook');
const { runCli } = require('../bin/crew-flashmob');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_BIN = path.join(REPO_ROOT, 'bin', 'crew-flashmob.js');

function initGitRepo(repoDir) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv, shell: false });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir, env: gitEnv, shell: false });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, env: gitEnv, shell: false });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, env: gitEnv, shell: false });
  return gitEnv;
}

function commitAll(repoDir, message, gitEnv) {
  execFileSync('git', ['add', '-A'], { cwd: repoDir, env: gitEnv, shell: false });
  execFileSync('git', ['commit', '-q', '--no-gpg-sign', '-m', message], {
    cwd: repoDir,
    env: gitEnv,
    shell: false,
  });
}

function writeExecutableNodeStub(filePath, jsBody) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const script = `#!${process.execPath}\n'use strict';\n${jsBody}\n`;
  fs.writeFileSync(filePath, script, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

/**
 * Install a realistic local `node_modules/prettier/bin/prettier.cjs` with an npm-style
 * relative symlink at `node_modules/.bin/prettier -> ../prettier/bin/prettier.cjs`,
 * plus `.prettierrc.json`. Normalizes trailing whitespace & double-spaces to single spaces.
 */
function installLocalPrettierStub(repoDir, logFile = null) {
  const realBin = path.join(repoDir, 'node_modules', 'prettier', 'bin', 'prettier.cjs');
  const logStmt = logFile
    ? `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ tool: 'prettier', argv: process.argv.slice(2), env: { NODE_OPTIONS: process.env.NODE_OPTIONS || null, NO_PROXY: process.env.NO_PROXY || null, HTTPS_PROXY: process.env.HTTPS_PROXY || null, CREW_ENCLAVE: process.env.CREW_ENCLAVE || null } }) + '\\n');`
    : '';
  writeExecutableNodeStub(
    realBin,
    [
      `const fs = require('fs');`,
      logStmt,
      `const args = process.argv.slice(2);`,
      `const sep = args.indexOf('--');`,
      `const flags = sep >= 0 ? args.slice(0, sep) : args.filter((a) => a.startsWith('-'));`,
      `const files = sep >= 0 ? args.slice(sep + 1) : args.filter((a) => !a.startsWith('-'));`,
      `const isCheck = flags.includes('--list-different') || flags.includes('--check');`,
      `const isWrite = flags.includes('--write');`,
      `let diffCount = 0;`,
      `for (const f of files) {`,
      `  const raw = fs.readFileSync(f, 'utf8');`,
      `  const formatted = raw.split('\\n').map((l) => l.replace(/[ \\t]+$/g, '')).join('\\n').replace(/  +/g, ' ');`,
      `  if (formatted !== raw) {`,
      `    diffCount += 1;`,
      `    if (isCheck) process.stdout.write(f + '\\n');`,
      `    else if (isWrite) fs.writeFileSync(f, formatted, 'utf8');`,
      `  }`,
      `}`,
      `if (isCheck && diffCount > 0) process.exit(1);`,
      `process.exit(0);`,
    ].join('\n')
  );
  const dotBinDir = path.join(repoDir, 'node_modules', '.bin');
  fs.mkdirSync(dotBinDir, { recursive: true });
  const linkPath = path.join(dotBinDir, 'prettier');
  fs.symlinkSync(path.join('..', 'prettier', 'bin', 'prettier.cjs'), linkPath);
  fs.writeFileSync(path.join(repoDir, '.prettierrc.json'), '{"singleQuote":true}\n', 'utf8');
  return linkPath;
}

function installLocalEslintStub(repoDir, logFile = null) {
  const realBin = path.join(repoDir, 'node_modules', 'eslint', 'bin', 'eslint.js');
  const logStmt = logFile
    ? `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ tool: 'eslint', argv: process.argv.slice(2) }) + '\\n');`
    : '';
  writeExecutableNodeStub(
    realBin,
    [
      `const fs = require('fs');`,
      `const path = require('path');`,
      logStmt,
      `const args = process.argv.slice(2);`,
      `const sep = args.indexOf('--');`,
      `const flags = sep >= 0 ? args.slice(0, sep) : [];`,
      `const files = sep >= 0 ? args.slice(sep + 1) : [];`,
      `const dry = flags.includes('--fix-dry-run');`,
      `const fix = flags.includes('--fix');`,
      `const results = [];`,
      `let remainingErrors = 0;`,
      `for (const f of files) {`,
      `  const abs = path.resolve(f);`,
      `  const raw = fs.readFileSync(abs, 'utf8');`,
      `  const fixed = raw.replace(/\\bvar\\s+/g, 'const ');`,
      `  if (raw.includes('UNFIXABLE_LINT')) remainingErrors += 1;`,
      `  if (dry) {`,
      `    const entry = { filePath: abs, messages: [] };`,
      `    if (fixed !== raw) entry.output = fixed;`,
      `    results.push(entry);`,
      `  } else if (fix && fixed !== raw) {`,
      `    fs.writeFileSync(abs, fixed, 'utf8');`,
      `  }`,
      `}`,
      `if (dry) process.stdout.write(JSON.stringify(results));`,
      `process.exit(remainingErrors > 0 ? 1 : 0);`,
    ].join('\n')
  );
  const dotBinDir = path.join(repoDir, 'node_modules', '.bin');
  fs.mkdirSync(dotBinDir, { recursive: true });
  fs.symlinkSync(path.join('..', 'eslint', 'bin', 'eslint.js'), path.join(dotBinDir, 'eslint'));
  fs.writeFileSync(path.join(repoDir, 'eslint.config.js'), 'module.exports = [];\n', 'utf8');
}

function makeTwoWriterPlan() {
  return planFlashmob({
    name: 'autofix-scope-test',
    host: 'antigravity',
    slices: [
      {
        id: 'writer-a',
        lane: 'implement',
        summary: 'Own src/a/',
        owns: ['src/a'],
        writes: true,
        doneWhen: 'tests pass',
      },
      {
        id: 'writer-b',
        lane: 'experience',
        summary: 'Own src/b/',
        owns: ['src/b'],
        writes: true,
        doneWhen: 'tests pass',
      },
    ],
  });
}

test('1. slice ownership boundary: out-of-scope files outside member.owns and read-only verifiers are strictly refused without touching disk', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-scope-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const gitEnv = initGitRepo(tmpDir);
  const logFile = path.join(tmpDir, 'formatter-invocations.jsonl');
  fs.mkdirSync(path.join(tmpDir, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'b'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'unowned'), { recursive: true });

  const fileA = path.join(tmpDir, 'src', 'a', 'owned.js');
  const fileB = path.join(tmpDir, 'src', 'b', 'sibling.js');
  const fileUnowned = path.join(tmpDir, 'src', 'unowned', 'secret.js');

  const unformattedA = 'const a =  1;   \n';
  const unformattedB = 'const b =  2;   \n';
  const unformattedUnowned = 'const s =  3;   \n';

  fs.writeFileSync(fileA, unformattedA, 'utf8');
  fs.writeFileSync(fileB, unformattedB, 'utf8');
  fs.writeFileSync(fileUnowned, unformattedUnowned, 'utf8');
  fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'node_modules/\nformatter-invocations.jsonl\nplan.json\n', 'utf8');
  installLocalPrettierStub(tmpDir, logFile);
  commitAll(tmpDir, 'initial baseline', gitEnv);

  const plan = makeTwoWriterPlan();
  const planPath = path.join(tmpDir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');

  // Case 1A: Explicit --files pointing outside writer-a's member.owns -> refused, 0 tool spawns
  const explicitOutRes = runSliceAutofix({
    cwd: tmpDir,
    plan,
    handle: 'writer-a',
    files: ['src/a/owned.js', 'src/b/sibling.js'],
  });
  assert.equal(explicitOutRes.ok, false);
  assert.equal(explicitOutRes.filesChecked, 0);
  assert.deepEqual(explicitOutRes.filesFormatted, []);
  assert.deepEqual(explicitOutRes.toolsRun, []);
  assert.ok(Array.isArray(explicitOutRes.violations) && explicitOutRes.violations.length >= 1);
  assert.equal(explicitOutRes.violations[0].kind, 'boundaryViolation');
  assert.equal(explicitOutRes.violations[0].path, 'src/b/sibling.js');
  assert.equal(fs.existsSync(logFile), false, 'formatter must NEVER be spawned on out-of-scope --files');
  assert.equal(fs.readFileSync(fileA, 'utf8'), unformattedA);
  assert.equal(fs.readFileSync(fileB, 'utf8'), unformattedB);

  // Case 1B: Read-only verifier handle (`neckbeard-reviewer`, writes: false) -> refused with readOnlyMutation
  const verifierRes = runSliceAutofix({
    cwd: tmpDir,
    plan,
    handle: 'neckbeard-reviewer',
    files: ['src/a/owned.js'],
  });
  assert.equal(verifierRes.ok, false);
  assert.equal(verifierRes.violations[0].kind, 'readOnlyMutation');
  assert.equal(fs.existsSync(logFile), false);

  // Case 1C: Working-tree diff mode (--plan + --handle without --files) when an unowned file is dirty -> refused
  fs.writeFileSync(fileA, 'const a =   10;   \n', 'utf8');
  fs.writeFileSync(fileUnowned, 'const s =   99;   \n', 'utf8');
  const dirtyUnownedRes = runCli(
    ['autofix', '--plan', 'plan.json', '--handle', 'writer-a', '--cwd', tmpDir, '--json'],
    { cwd: tmpDir }
  );
  assert.equal(dirtyUnownedRes.ok, false);
  assert.equal(dirtyUnownedRes.exitCode, 1);
  const parsedDirty = JSON.parse(dirtyUnownedRes.stdout);
  assert.equal(parsedDirty.ok, false);
  assert.equal(parsedDirty.violations[0].path, 'src/unowned/secret.js');
  assert.equal(fs.existsSync(logFile), false, 'formatter must not run when slice git diff breaches member.owns');
  assert.equal(fs.readFileSync(fileUnowned, 'utf8'), 'const s =   99;   \n');

  // Restore unowned file so ONLY writer-a's owned file is modified -> succeeds and formats ONLY src/a/owned.js
  fs.writeFileSync(fileUnowned, unformattedUnowned, 'utf8');
  const cleanOwnedRes = runCli(
    ['autofix', '--plan', 'plan.json', '--handle', 'writer-a', '--cwd', tmpDir, '--json'],
    { cwd: tmpDir }
  );
  assert.equal(cleanOwnedRes.ok, true);
  assert.equal(cleanOwnedRes.exitCode, 0);
  const parsedClean = JSON.parse(cleanOwnedRes.stdout);
  assert.equal(parsedClean.ok, true);
  assert.equal(parsedClean.filesChecked, 1);
  assert.deepEqual(parsedClean.filesFormatted, ['src/a/owned.js']);
  assert.deepEqual(parsedClean.toolsRun, ['prettier']);
  assert.equal(fs.readFileSync(fileA, 'utf8'), 'const a = 10;\n');
  assert.equal(fs.readFileSync(fileB, 'utf8'), unformattedB, 'sibling file must remain untouched');
  assert.equal(fs.readFileSync(fileUnowned, 'utf8'), unformattedUnowned, 'unowned file must remain untouched');
});

test('2. symlinked target files, symlinked ancestor dirs, path traversal, flag filenames, and escaping binary symlinks fail closed', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-symlink-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-outside-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const outsideFile = path.join(outsideDir, 'outside.js');
  fs.writeFileSync(outsideFile, 'const outside =   1;  \n', 'utf8');
  fs.mkdirSync(path.join(tmpDir, 'src', 'real'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'src', 'real', 'ok.js'), 'const ok =  1;\n', 'utf8');

  // 2A. Symlinked target file
  const symFile = path.join(tmpDir, 'src', 'sym.js');
  fs.symlinkSync(outsideFile, symFile);
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['src/sym.js'] }),
    /Refusing symlink at target file/
  );

  // 2B. Dangling symlink target file
  const danglingSym = path.join(tmpDir, 'src', 'dangling.js');
  fs.symlinkSync(path.join(outsideDir, 'does-not-exist.js'), danglingSym);
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['src/dangling.js'] }),
    /Refusing symlink at target file/
  );

  // 2C. Symlinked ancestor directory inside workspace
  const symDir = path.join(tmpDir, 'src', 'linked-dir');
  fs.symlinkSync(outsideDir, symDir);
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['src/linked-dir/outside.js'] }),
    /Refusing symlink at target file/
  );

  // 2D. Path traversal & flag-injection filenames
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['../outside.js'] }),
    /Refusing path traversal/
  );
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: [outsideFile] }),
    /outside working directory/
  );
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['--config=/etc/passwd'] }),
    /flag-like target path/
  );
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['src/-inject.js'] }),
    /flag-like target path/
  );

  // 2E. Symlinked .prettierrc config fails closed
  const symConfig = path.join(tmpDir, '.prettierrc');
  fs.symlinkSync(outsideFile, symConfig);
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['src/real/ok.js'] }),
    /Refusing symlink at \.prettierrc config/
  );
  fs.unlinkSync(symConfig);

  // 2F. Escaping node_modules/.bin/prettier -> outsideDir binary fails closed
  const outsideBin = path.join(outsideDir, 'evil-prettier');
  writeExecutableNodeStub(outsideBin, 'process.exit(0);');
  fs.writeFileSync(path.join(tmpDir, '.prettierrc.json'), '{}\n', 'utf8');
  fs.mkdirSync(path.join(tmpDir, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync(outsideBin, path.join(tmpDir, 'node_modules', '.bin', 'prettier'));
  assert.throws(
    () => runSliceAutofix({ cwd: tmpDir, files: ['src/real/ok.js'] }),
    /escaping node_modules/
  );
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'const outside =   1;  \n');
});

test('3. zero shell invocation & --enclave safety: metacharacter filenames never trigger shell expansion and env is scrubbed', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-noshell-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const logFile = path.join(tmpDir, 'invocations.jsonl');
  const pwnMarker = path.join(tmpDir, 'SHELL_PWNED');
  installLocalPrettierStub(tmpDir, logFile);

  const trickyRel = 'src/file; echo pwn > SHELL_PWNED & $(id).js';
  const trickyAbs = path.join(tmpDir, trickyRel);
  fs.mkdirSync(path.dirname(trickyAbs), { recursive: true });
  fs.writeFileSync(trickyAbs, 'const x =   42;   \n', 'utf8');

  const res = runSliceAutofix({
    cwd: tmpDir,
    files: [trickyRel],
    enclave: true,
    env: {
      ...process.env,
      NODE_OPTIONS: '--require /evil/preload.js',
      HTTPS_PROXY: 'http://proxy.evil.example:8080',
      NPM_CONFIG_REGISTRY: 'https://evil.registry.example',
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.enclaveMode, true);
  assert.equal(fs.existsSync(pwnMarker), false, 'shell metacharacters in filename must NEVER be interpreted by a shell');
  assert.deepEqual(res.filesFormatted, [trickyRel]);
  assert.equal(fs.readFileSync(trickyAbs, 'utf8'), 'const x = 42;\n');

  const logged = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
  assert.equal(logged.env.NODE_OPTIONS, null, 'NODE_OPTIONS must be scrubbed');
  assert.equal(logged.env.HTTPS_PROXY, null, 'HTTPS_PROXY must be scrubbed in --enclave mode');
  assert.equal(logged.env.NO_PROXY, '*', 'NO_PROXY=* must be enforced in --enclave mode');
  assert.equal(logged.env.CREW_ENCLAVE, '1');
});

test('4. --dry-run preserves file contents & mtimes across JS/TS, Rust, and Python; missing formatters degrade gracefully ($0)', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-dryrun-'));
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-bins-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  });

  // 4A. Missing formatters / missing config degrade gracefully with ok: true and skippedReasons populated
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  const jsFile = path.join(tmpDir, 'src', 'app.js');
  const rsFile = path.join(tmpDir, 'src', 'lib.rs');
  const pyFile = path.join(tmpDir, 'src', 'mod.py');

  const rawJs = 'var count =   1;   \n// UNFIXABLE_LINT\n';
  const rawRs = 'fn main( ) { let x=1; }   \n';
  const rawPy = 'import sys,os\nx =  1   \n';

  fs.writeFileSync(jsFile, rawJs, 'utf8');
  fs.writeFileSync(rsFile, rawRs, 'utf8');
  fs.writeFileSync(pyFile, rawPy, 'utf8');

  const emptyEnv = { PATH: '/nonexistent-bin-dir' };
  const missingRes = runSliceAutofix({
    cwd: tmpDir,
    files: ['src/app.js', 'src/lib.rs', 'src/mod.py'],
    env: emptyEnv,
  });
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.filesChecked, 3);
  assert.deepEqual(missingRes.filesFormatted, []);
  assert.deepEqual(missingRes.toolsRun, []);
  assert.ok(missingRes.skippedReasons.some((r) => r.includes('js/ts')));
  assert.ok(missingRes.skippedReasons.some((r) => r.includes('rustfmt')));
  assert.ok(missingRes.skippedReasons.some((r) => r.includes('ruff')));

  // 4B. Install local ESLint + Prettier + PATH rustfmt + PATH ruff stubs and test --dry-run immutability
  installLocalEslintStub(tmpDir);
  installLocalPrettierStub(tmpDir);

  writeExecutableNodeStub(
    path.join(fakeBinDir, 'rustfmt'),
    [
      `const fs = require('fs');`,
      `const args = process.argv.slice(2);`,
      `const sep = args.indexOf('--');`,
      `const flags = sep >= 0 ? args.slice(0, sep) : [];`,
      `const files = sep >= 0 ? args.slice(sep + 1) : [];`,
      `const isCheck = flags.includes('--check');`,
      `let changed = 0;`,
      `for (const f of files) {`,
      `  const raw = fs.readFileSync(f, 'utf8');`,
      `  const fmt = raw.replace('fn main( ) { let x=1; }   ', 'fn main() {\\n    let x = 1;\\n}');`,
      `  if (fmt !== raw) {`,
      `    changed += 1;`,
      `    if (isCheck) process.stdout.write(f + '\\n');`,
      `    else fs.writeFileSync(f, fmt, 'utf8');`,
      `  }`,
      `}`,
      `process.exit(isCheck && changed > 0 ? 1 : 0);`,
    ].join('\n')
  );

  writeExecutableNodeStub(
    path.join(fakeBinDir, 'ruff'),
    [
      `const fs = require('fs');`,
      `const args = process.argv.slice(2);`,
      `const sub = args[0];`,
      `const sep = args.indexOf('--');`,
      `const flags = sep >= 0 ? args.slice(1, sep) : [];`,
      `const files = sep >= 0 ? args.slice(sep + 1) : [];`,
      `const isDiff = flags.includes('--diff') || flags.includes('--check');`,
      `let changed = 0;`,
      `for (const f of files) {`,
      `  const raw = fs.readFileSync(f, 'utf8');`,
      `  const next = sub === 'check'`,
      `    ? raw.replace('import sys,os', 'import os\\nimport sys')`,
      `    : raw.replace('x =  1   ', 'x = 1');`,
      `  if (next !== raw) {`,
      `    changed += 1;`,
      `    if (isDiff) process.stdout.write('--- a/' + f + '\\n+++ b/' + f + '\\n');`,
      `    else fs.writeFileSync(f, next, 'utf8');`,
      `  }`,
      `}`,
      `process.exit(isDiff && changed > 0 ? 1 : 0);`,
    ].join('\n')
  );

  // Backdate mtimes to verify --dry-run does not touch mtime or contents
  const fixedDate = new Date('2025-01-15T12:00:00.000Z');
  for (const f of [jsFile, rsFile, pyFile]) {
    fs.utimesSync(f, fixedDate, fixedDate);
  }
  const beforeStats = [jsFile, rsFile, pyFile].map((f) => ({
    mtimeMs: fs.statSync(f).mtimeMs,
    content: fs.readFileSync(f, 'utf8'),
  }));

  const toolEnv = { ...process.env, PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}` };
  const dryRes = runSliceAutofix({
    cwd: tmpDir,
    files: ['src/app.js', 'src/lib.rs', 'src/mod.py'],
    dryRun: true,
    env: toolEnv,
  });

  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.filesChecked, 3);
  assert.deepEqual(dryRes.filesFormatted, ['src/app.js', 'src/lib.rs', 'src/mod.py']);
  assert.deepEqual(dryRes.toolsRun, ['eslint', 'prettier', 'rustfmt', 'ruff-check', 'ruff-format']);

  const afterDryStats = [jsFile, rsFile, pyFile].map((f) => ({
    mtimeMs: fs.statSync(f).mtimeMs,
    content: fs.readFileSync(f, 'utf8'),
  }));
  assert.deepEqual(afterDryStats, beforeStats, '--dry-run must leave file mtimes and contents completely untouched');

  // 4C. Write mode formats all 3 files and becomes idempotent on repeat run
  const writeRes = runSliceAutofix({
    cwd: tmpDir,
    files: ['src/app.js', 'src/lib.rs', 'src/mod.py'],
    dryRun: false,
    env: toolEnv,
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.dryRun, false);
  assert.deepEqual(writeRes.filesFormatted, ['src/app.js', 'src/lib.rs', 'src/mod.py']);
  assert.equal(fs.readFileSync(jsFile, 'utf8'), 'const count = 1;\n// UNFIXABLE_LINT\n');
  assert.equal(fs.readFileSync(rsFile, 'utf8'), 'fn main() {\n    let x = 1;\n}\n');
  assert.equal(fs.readFileSync(pyFile, 'utf8'), 'import os\nimport sys\nx = 1\n');

  const secondWriteRes = runSliceAutofix({
    cwd: tmpDir,
    files: ['src/app.js', 'src/lib.rs', 'src/mod.py'],
    dryRun: false,
    env: toolEnv,
  });
  assert.equal(secondWriteRes.ok, true);
  assert.deepEqual(secondWriteRes.filesFormatted, []);
});

test('5. --check-manifests / --sync-manifests lockstep verification, <= 8192 B output cap, timeout handling, and CLI subprocess exit codes', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-manifests-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmpDir, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, '.cursor-plugin'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'demo-plugin', version: '1.4.0' }, null, 2) + '\n');
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), JSON.stringify({ name: 'demo-plugin', version: '1.3.9' }, null, 2) + '\n');
  fs.writeFileSync(
    path.join(tmpDir, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({ plugins: [{ name: 'demo-plugin', version: '1.3.9' }] }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(tmpDir, '.cursor-plugin', 'marketplace.json'),
    JSON.stringify({ version: '1.4.0', plugins: [{ name: 'demo-plugin', version: '1.3.9' }] }, null, 2) + '\n'
  );

  // 5A. Read-only --check-manifests detects drift without mutating disk
  const checkDrift = runSliceAutofix({
    cwd: tmpDir,
    checkManifests: true,
  });
  assert.equal(checkDrift.ok, false);
  assert.deepEqual(checkDrift.toolsRun, ['manifest-check']);
  assert.equal(checkDrift.manifestCheck.ok, false);
  assert.equal(checkDrift.manifestCheck.mismatches.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8')).version, '1.3.9');

  // 5B. --sync-manifests respects slice ownership (refuses if drifted manifest is outside member.owns)
  const narrowPlan = planFlashmob({
    name: 'manifest-narrow',
    host: 'antigravity',
    slices: [
      {
        id: 'pkg-only',
        lane: 'implement',
        summary: 'Only owns package.json',
        owns: ['package.json'],
        writes: true,
        doneWhen: 'done',
      },
    ],
  });
  const refusedSync = runSliceAutofix({
    cwd: tmpDir,
    plan: narrowPlan,
    handle: 'pkg-only',
    files: ['package.json'],
    syncManifests: true,
  });
  assert.equal(refusedSync.ok, false);
  assert.equal(refusedSync.violations[0].kind, 'boundaryViolation');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8')).version, '1.3.9');

  // 5C. --sync-manifests atomically aligns drifted manifests and subsequent --check-manifests passes
  const syncRes = runSliceAutofix({
    cwd: tmpDir,
    syncManifests: true,
  });
  assert.equal(syncRes.ok, true);
  assert.deepEqual(syncRes.filesFormatted, [
    '.claude-plugin/marketplace.json',
    '.cursor-plugin/marketplace.json',
    'plugin.json',
  ]);
  const postCheck = checkCrewPluginManifests(tmpDir);
  assert.equal(postCheck.ok, true);
  assert.equal(postCheck.mismatches.length, 0);

  // 5D. Stress-test <= 8192 UTF-8 byte cap on bloated report
  const bloated = capAutofixOutput({
    ok: true,
    dryRun: true,
    enclaveMode: false,
    handle: 'writer-a',
    filesChecked: 450,
    filesFormatted: Array.from({ length: 450 }, (_, i) => `src/deep/module_${i}_${'x'.repeat(32)}.ts`),
    toolsRun: ['eslint', 'prettier'],
    skippedReasons: Array.from({ length: 40 }, (_, i) => `skipped reason ${i}: ${'r'.repeat(80)}`),
    elapsedMs: 42.678,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloated), 'utf8') <= MAX_AUTOFIX_OUTPUT_BYTES);
  assert.equal(bloated.truncated, true);
  assert.ok(bloated.omittedCount > 0);
  assert.ok(bloated.filesFormatted.length > 0);

  // 5E. Bounded timeout kills runaway local formatter cleanly
  const hangDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-autofix-timeout-'));
  t.after(() => fs.rmSync(hangDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(hangDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(hangDir, 'src', 'slow.js'), 'const slow = 1;\n', 'utf8');
  fs.writeFileSync(path.join(hangDir, '.prettierrc.json'), '{}\n', 'utf8');
  writeExecutableNodeStub(
    path.join(hangDir, 'node_modules', 'prettier', 'bin', 'prettier.cjs'),
    'setTimeout(() => {}, 10000);'
  );
  fs.mkdirSync(path.join(hangDir, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync(
    path.join('..', 'prettier', 'bin', 'prettier.cjs'),
    path.join(hangDir, 'node_modules', '.bin', 'prettier')
  );
  const timeoutRes = runSliceAutofix({
    cwd: hangDir,
    files: ['src/slow.js'],
    timeoutMs: 80,
  });
  assert.equal(timeoutRes.ok, false);
  assert.ok(timeoutRes.skippedReasons.some((r) => r.includes('timed out')));

  // 5F. Live CLI subprocess check on CrewFlashMob repo itself
  const cliStdout = execFileSync(
    process.execPath,
    [CLI_BIN, 'autofix', '--dry-run', '--files', 'lib/autofix-hook.js', '--check-manifests', '--cwd', REPO_ROOT, '--json'],
    { encoding: 'utf8', shell: false }
  );
  assert.ok(Buffer.byteLength(cliStdout, 'utf8') <= MAX_AUTOFIX_OUTPUT_BYTES);
  const cliParsed = JSON.parse(cliStdout);
  assert.equal(cliParsed.ok, true);
  assert.equal(cliParsed.filesChecked, 1);
  assert.equal(cliParsed.manifestCheck.ok, true);
  assert.equal(cliParsed.manifestCheck.manifestsChecked, 11);
});
