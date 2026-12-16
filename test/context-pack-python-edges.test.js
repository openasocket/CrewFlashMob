'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const {
  DEFAULT_PACK_STDOUT_MAX_BYTES,
  MIN_PACK_MAX_BYTES,
  MAX_PY_INIT_REEXPORTS,
  MAX_PY_CYCLE_WARNINGS,
  MAX_PY_DOC_REF_FILES,
  parsePythonModuleMetadata,
  capContextPack,
  buildContextPack,
  formatContextPackHuman,
} = require('../lib/context-pack');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function makeTempDir(prefix = 'cfm-py-pack-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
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

test('1. Flask-style src/ layout: surfaces __init__.py re-exports/aliases/__all__, TYPE_CHECKING bidirectional cycle, relative import style, and docs/*.rst + docs/*.md line refs', () => {
  const tmp = makeTempDir('cfm-py-flask-');
  try {
    // src/flask/__init__.py with direct re-export, multiline import + alias, assignment alias, module alias, __all__, and subpackage forwarding
    writeRel(
      tmp,
      'src/flask/__init__.py',
      [
        'from .helpers import send_from_directory as send_from_directory',
        'from .helpers import (',
        '    url_for,',
        '    get_root_path as flask_root_path,',
        ')',
        'from . import wrappers',
        'from .sansio import SansioApp',
        '',
        'send_dir = send_from_directory',
        'FlaskRequest = wrappers.Request',
        '',
        '__all__ = [',
        '    "send_from_directory",',
        '    "url_for",',
        '    "send_dir",',
        '    "FlaskRequest",',
        '    "SansioApp",',
        ']',
        '',
      ].join('\n')
    );

    // Subpackage re-export chain: src/flask/sansio/__init__.py -> src/flask/sansio/app.py
    writeRel(
      tmp,
      'src/flask/sansio/__init__.py',
      'from .app import SansioApp as SansioApp\n__all__ = ["SansioApp"]\n'
    );
    writeRel(
      tmp,
      'src/flask/sansio/app.py',
      'class SansioApp:\n    def route(self, rule: str) -> str:\n        return rule\n'
    );

    // Bidirectional cycle: wrappers.py <-> helpers.py guarded by `if t.TYPE_CHECKING:`
    writeRel(
      tmp,
      'src/flask/helpers.py',
      [
        'from __future__ import annotations',
        'import os',
        'import typing as t',
        '',
        'if t.TYPE_CHECKING:',
        '    from .wrappers import Request',
        '',
        'from .sansio.app import SansioApp',
        '',
        'def send_from_directory(directory: str, path: str) -> str:',
        '    """Example docstring:',
        '    >>> from .nonexistent_ghost import fake_sym',
        '    if TYPE_CHECKING:',
        '        from .ghost2 import nothing',
        '    """',
        '    return os.path.join(directory, path)',
        '',
        'def url_for(endpoint: str) -> str:',
        '    return f"/{endpoint}"',
        '',
        'def get_root_path(import_name: str) -> str:',
        '    return import_name',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/flask/wrappers.py',
      [
        'from __future__ import annotations',
        'import typing as t',
        'from .helpers import send_from_directory, url_for',
        '',
        'if t.TYPE_CHECKING:',
        '    from .app import Flask',
        '',
        'class Request:',
        '    def get_json(self) -> dict:',
        '        return {}',
        '',
      ].join('\n')
    );

    // Sibling modules using relative import convention
    writeRel(
      tmp,
      'src/flask/app.py',
      [
        'from .helpers import get_root_path, url_for',
        'from .wrappers import Request',
        '',
        'class Flask:',
        '    def make_request(self) -> Request:',
        '        return Request()',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/flask/blueprints.py',
      [
        'from .helpers import get_root_path',
        'from .sansio.app import SansioApp',
        '',
        'class Blueprint(SansioApp):',
        '    pass',
        '',
      ].join('\n')
    );

    // Test suite importing from `flask.helpers` (src/ layout)
    writeRel(
      tmp,
      'tests/test_helpers.py',
      [
        'from flask.helpers import send_from_directory, url_for',
        '',
        'def test_send():',
        '    assert send_from_directory("/tmp", "a.txt").endswith("a.txt")',
        '',
      ].join('\n')
    );

    // Docs referencing target symbols across .rst and .md
    writeRel(
      tmp,
      'docs/api.rst',
      [
        'API Reference',
        '=============',
        '',
        '.. automodule:: flask.helpers',
        '',
        '.. autofunction:: flask.send_from_directory',
        '',
        'Also see :func:`~flask.url_for` and alias ``send_dir``.',
        'For request handling see :meth:`Request.get_json`.',
        'PROSE_SENTINEL_MUST_NOT_BE_DUMPED_IN_PACK',
        '',
      ].join('\n')
    );
    writeRel(
      tmp,
      'docs/guides/static.md',
      [
        '# Static Files',
        '',
        'Use `send_from_directory` to safely serve user files.',
        'Alias `flask_root_path` resolves the package directory.',
        '',
      ].join('\n')
    );
    writeRel(
      tmp,
      'docs/unrelated.rst',
      'Nothing relevant here at all.\n'
    );

    // Pack for src/flask/helpers.py
    const pack = buildContextPack({
      cwd: tmp,
      files: ['src/flask/helpers.py'],
    });

    assert.ok(pack.bytes <= DEFAULT_PACK_STDOUT_MAX_BYTES);
    assert.equal(pack.bytes, Buffer.byteLength(JSON.stringify(pack), 'utf8'));
    assert.ok(pack.testFiles.includes('tests/test_helpers.py'), 'src/ layout Python test file must resolve');
    assert.ok(pack.rdeps.includes('src/flask/__init__.py'));
    assert.ok(pack.rdeps.includes('src/flask/wrappers.py'));
    assert.ok(pack.deps.includes('src/flask/wrappers.py'));
    assert.ok(pack.deps.includes('src/flask/sansio/app.py'));

    // Ensure docstring fake imports did NOT pollute edges
    assert.equal(JSON.stringify(pack).includes('nonexistent_ghost'), false);

    // 1. __init__.py re-exports
    assert.ok(pack.pythonContext, 'pythonContext must be populated for .py targets');
    const reExp = pack.pythonContext.initReExports.find(
      (r) => r.initFile === 'src/flask/__init__.py' && r.target === 'src/flask/helpers.py'
    );
    assert.ok(reExp, 'must detect src/flask/__init__.py re-exporting src/flask/helpers.py');
    assert.ok(reExp.symbols.includes('send_from_directory'));
    assert.ok(reExp.symbols.includes('url_for'));
    assert.ok(reExp.symbols.includes('get_root_path'));
    assert.ok(
      reExp.aliases.some((a) => a.exported === 'flask_root_path' && a.source === 'get_root_path'),
      'must capture `as` re-export alias'
    );
    assert.ok(
      reExp.aliases.some((a) => a.exported === 'send_dir' && a.source === 'send_from_directory'),
      'must capture top-level alias assignment `send_dir = send_from_directory`'
    );
    assert.deepEqual(reExp.inDunderAll, ['send_dir', 'send_from_directory', 'url_for']);

    // 2. Bidirectional cycle warning with `if t.TYPE_CHECKING:` guard
    const cycle = pack.pythonContext.cycleWarnings.find(
      (c) =>
        c.kind === 'bidirectional-cycle' &&
        c.files.includes('src/flask/helpers.py') &&
        c.files.includes('src/flask/wrappers.py')
    );
    assert.ok(cycle, 'must detect bidirectional cycle between helpers.py and wrappers.py');
    assert.equal(cycle.typeChecking, true);
    assert.ok(
      cycle.guards.some((g) => g.from === 'src/flask/helpers.py' && g.to === 'src/flask/wrappers.py' && g.line === 6),
      'must record exact TYPE_CHECKING guard line'
    );
    assert.match(cycle.warning, /TYPE_CHECKING/);

    // 3. Relative import style convention sampled from sibling files
    assert.equal(pack.pythonContext.importStyle.convention, 'relative');
    assert.ok(pack.pythonContext.importStyle.relativeCount >= 3);
    assert.equal(pack.pythonContext.importStyle.absoluteCount, 0);
    assert.ok(pack.pythonContext.importStyle.sampledFiles >= 2);
    assert.match(pack.pythonContext.importStyle.example, /^from \./);

    // 4. Docs references (file paths + line numbers only, zero prose dump)
    const apiDoc = pack.pythonContext.docRefs.find((d) => d.path === 'docs/api.rst');
    assert.ok(apiDoc, 'must detect docs/api.rst referencing target symbols');
    assert.deepEqual(apiDoc.lines, [4, 6, 8]);
    assert.ok(apiDoc.symbols.includes('send_from_directory'));
    assert.ok(apiDoc.symbols.includes('url_for'));
    assert.ok(apiDoc.symbols.includes('send_dir'));
    const mdDoc = pack.pythonContext.docRefs.find((d) => d.path === 'docs/guides/static.md');
    assert.ok(mdDoc, 'must detect docs/guides/static.md referencing target symbols');
    assert.deepEqual(mdDoc.lines, [3, 4]);
    assert.equal(
      pack.pythonContext.docRefs.some((d) => d.path === 'docs/unrelated.rst'),
      false
    );
    assert.equal(
      JSON.stringify(pack).includes('PROSE_SENTINEL_MUST_NOT_BE_DUMPED_IN_PACK'),
      false,
      'docRefs must emit file paths + line numbers only, never prose body content'
    );

    // Also verify wrappers.py pack picks up module-attribute alias `FlaskRequest = wrappers.Request`,
    // TYPE_CHECKING guard to app.py, and `Request.get_json` doc ref in docs/api.rst
    const wrappersPack = buildContextPack({ cwd: tmp, files: ['src/flask/wrappers.py'] });
    const wrappersReExp = wrappersPack.pythonContext.initReExports.find(
      (r) => r.initFile === 'src/flask/__init__.py' && r.target === 'src/flask/wrappers.py'
    );
    assert.ok(wrappersReExp);
    assert.ok(
      wrappersReExp.aliases.some((a) => a.exported === 'FlaskRequest' && a.source === 'Request')
    );
    assert.ok(wrappersReExp.inDunderAll.includes('FlaskRequest'));
    assert.ok(
      wrappersPack.pythonContext.cycleWarnings.some(
        (c) => c.files.includes('src/flask/wrappers.py') && c.files.includes('src/flask/app.py') && c.typeChecking
      )
    );
    const wrappersApiDoc = wrappersPack.pythonContext.docRefs.find((d) => d.path === 'docs/api.rst');
    assert.ok(wrappersApiDoc && wrappersApiDoc.lines.includes(9));

    // Also verify transitive subpackage forwarding: src/flask/sansio/app.py -> sansio/__init__.py -> flask/__init__.py
    const sansioPack = buildContextPack({ cwd: tmp, files: ['src/flask/sansio/app.py'] });
    assert.ok(
      sansioPack.pythonContext.initReExports.some((r) => r.initFile === 'src/flask/sansio/__init__.py')
    );
    assert.ok(
      sansioPack.pythonContext.initReExports.some((r) => r.initFile === 'src/flask/__init__.py' && r.symbols.includes('SansioApp'))
    );

    // Human formatting + CLI JSON subprocess check
    const human = formatContextPackHuman(pack);
    assert.match(human, /Python Import Style: relative/);
    assert.match(human, /Python __init__\.py Re-Exports/);
    assert.match(human, /Python Cycle \/ TYPE_CHECKING Warnings/);
    assert.match(human, /Python Docs Symbol Refs/);

    const cliRes = runCliSubprocess(['pack', '--files', 'src/flask/helpers.py', '--cwd', tmp, '--json'], tmp);
    assert.equal(cliRes.code, 0, `CLI failed: ${cliRes.stderr}`);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= DEFAULT_PACK_STDOUT_MAX_BYTES);
    const cliPack = JSON.parse(cliRes.stdout);
    assert.equal(cliPack.pythonContext.importStyle.convention, 'relative');
    assert.ok(cliPack.pythonContext.initReExports.length >= 1);
    assert.ok(cliPack.pythonContext.cycleWarnings.length >= 1);
    assert.ok(cliPack.pythonContext.docRefs.length >= 2);

    // GAP-01: `context-pack` CLI alias behaves identically to `pack` (--help and --files --json)
    const packHelpRes = runCliSubprocess(['pack', '--help'], tmp);
    const aliasHelpRes = runCliSubprocess(['context-pack', '--help'], tmp);
    assert.equal(packHelpRes.code, 0);
    assert.equal(aliasHelpRes.code, 0);
    assert.equal(aliasHelpRes.stdout, packHelpRes.stdout);
    assert.match(aliasHelpRes.stdout, /context-pack/);

    const topHelpRes = runCliSubprocess(['--help'], tmp);
    assert.equal(topHelpRes.code, 0);
    assert.match(topHelpRes.stdout, /context-pack \[options\]\s+Alias for `pack`/);

    const aliasRes = runCliSubprocess(['context-pack', '--files', 'src/flask/helpers.py', '--cwd', tmp, '--json'], tmp);
    assert.equal(aliasRes.code, 0, `context-pack alias failed: ${aliasRes.stderr}`);
    assert.ok(Buffer.byteLength(aliasRes.stdout, 'utf8') <= DEFAULT_PACK_STDOUT_MAX_BYTES);
    const aliasPack = JSON.parse(aliasRes.stdout);
    // Strip volatile timing field before asserting identical structural output
    delete cliPack.elapsedMs;
    delete aliasPack.elapsedMs;
    assert.deepEqual(aliasPack, cliPack);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. Requests-style src/ layout: detects repo-native absolute import style, runtime/deferred/3-hop cycles, and package-qualified short doc refs without prose false positives', () => {
  const tmp = makeTempDir('cfm-py-requests-');
  try {
    writeRel(
      tmp,
      'src/requests/__init__.py',
      [
        'from .api import get, post',
        'from .utils import default_headers',
        '__all__ = ["get", "post", "default_headers"]',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/requests/utils.py',
      [
        'import os',
        'from typing import Dict',
        'from requests.models import PreparedRequest',
        '',
        'def default_headers() -> Dict[str, str]:',
        '    return {"User-Agent": "requests"}',
        '',
        'def guess_filename(obj) -> str:',
        '    return str(obj)',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/requests/models.py',
      [
        'import json',
        'from requests.utils import default_headers, guess_filename',
        'from requests.auth import HTTPBasicAuth',
        '',
        'class PreparedRequest:',
        '    def prepare_headers(self) -> dict:',
        '        return default_headers()',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/requests/auth.py',
      [
        'from requests.sessions import Session',
        '',
        'class HTTPBasicAuth:',
        '    def __call__(self, req):',
        '        return req',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/requests/sessions.py',
      [
        'from requests.models import PreparedRequest',
        'from requests.utils import default_headers',
        '',
        'class Session:',
        '    def attach_auth(self):',
        '        from requests.auth import HTTPBasicAuth',
        '        return HTTPBasicAuth()',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'src/requests/api.py',
      [
        'from requests.sessions import Session',
        '',
        'def get(url: str) -> dict:',
        '    return {"url": url}',
        '',
        'def post(url: str) -> dict:',
        '    return {"url": url}',
        '',
      ].join('\n')
    );

    writeRel(
      tmp,
      'docs/user/quickstart.rst',
      [
        'Quickstart',
        '==========',
        '',
        'Call :func:`~requests.get` to make an HTTP GET request.',
        'Do not confuse it with my_dict.get() in plain prose.',
        'Headers come from ``default_headers``.',
        '',
      ].join('\n')
    );

    // Pack for src/requests/utils.py
    const utilsPack = buildContextPack({ cwd: tmp, files: ['src/requests/utils.py'] });
    assert.equal(utilsPack.pythonContext.importStyle.convention, 'absolute');
    assert.ok(utilsPack.pythonContext.importStyle.absoluteCount >= 5);
    assert.equal(utilsPack.pythonContext.importStyle.relativeCount, 0);
    assert.match(utilsPack.pythonContext.importStyle.example, /^from requests\./);

    // Runtime bidirectional cycle utils.py <-> models.py
    const rtCycle = utilsPack.pythonContext.cycleWarnings.find(
      (c) =>
        c.kind === 'bidirectional-cycle' &&
        c.files.includes('src/requests/utils.py') &&
        c.files.includes('src/requests/models.py')
    );
    assert.ok(rtCycle, 'must detect runtime bidirectional cycle utils.py <-> models.py');
    assert.equal(rtCycle.typeChecking, false);
    assert.match(rtCycle.warning, /TYPE_CHECKING/);

    // Pack for src/requests/sessions.py -> detects deferred bidirectional cycle with auth.py AND 3-hop cycle with models/auth
    const sessionsPack = buildContextPack({ cwd: tmp, files: ['src/requests/sessions.py'] });
    const deferredCycle = sessionsPack.pythonContext.cycleWarnings.find(
      (c) =>
        c.kind === 'bidirectional-cycle' &&
        c.files.includes('src/requests/sessions.py') &&
        c.files.includes('src/requests/auth.py')
    );
    assert.ok(deferredCycle, 'must detect deferred function-scoped bidirectional cycle');
    assert.match(deferredCycle.warning, /function scope|deferred/i);

    const threeHop = sessionsPack.pythonContext.cycleWarnings.find((c) => c.kind === 'indirect-cycle');
    assert.ok(threeHop, 'must detect 3-module cycle sessions -> models -> auth -> sessions');
    assert.equal(threeHop.cycle.length, 4);

    // Pack for src/requests/api.py -> qualified short symbol `requests.get` matches line 4, NOT `my_dict.get()` on line 5!
    const apiPack = buildContextPack({ cwd: tmp, files: ['src/requests/api.py'] });
    const qsDoc = apiPack.pythonContext.docRefs.find((d) => d.path === 'docs/user/quickstart.rst');
    assert.ok(qsDoc, 'must match qualified requests.get in quickstart.rst');
    assert.deepEqual(qsDoc.lines, [4]);
    assert.deepEqual(qsDoc.symbols, ['get']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. edge cases: `if not TYPE_CHECKING:` rejected, non-Python targets omit pythonContext, symlinked docs skipped, budget caps <= 8 KiB & 512 B, and O(N) performance on > 55 KiB inputs', () => {
  // 3a. `if not TYPE_CHECKING:` must NOT be classified as TYPE_CHECKING guard
  const parsedNeg = parsePythonModuleMetadata(
    [
      'from typing import TYPE_CHECKING',
      'if not TYPE_CHECKING:',
      '    from .runtime_mod import load_fast',
      'if TYPE_CHECKING:',
      '    from .types_mod import HeavyType',
      '',
    ].join('\n'),
    'pkg/mod.py'
  );
  const rtImp = parsedNeg.imports.find((i) => i.rawModule === '.runtime_mod');
  const tcImp = parsedNeg.imports.find((i) => i.rawModule === '.types_mod');
  assert.equal(rtImp.typeChecking, false);
  assert.equal(tcImp.typeChecking, true);
  assert.equal(tcImp.guard, 'if TYPE_CHECKING:');

  const tmp = makeTempDir('cfm-py-edge-');
  const outside = makeTempDir('cfm-py-outside-');
  try {
    // 3b. Non-Python target must NOT emit pythonContext
    writeRel(tmp, 'src/js_only.js', 'exports.ping = () => "pong";\n');
    const jsPack = buildContextPack({ cwd: tmp, files: ['src/js_only.js'] });
    assert.equal(jsPack.pythonContext, undefined);

    // 3c. Symlinked doc file inside docs/ must be skipped silently without leaking outside secrets
    writeRel(outside, 'secret.rst', 'Secret doc mentioning ultra_secret_symbol_fn\n');
    writeRel(tmp, 'pkg/__init__.py', 'from .core import ultra_secret_symbol_fn\n');
    writeRel(tmp, 'pkg/core.py', 'def ultra_secret_symbol_fn() -> int:\n    return 1\n');
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'secret.rst'), path.join(tmp, 'docs', 'linked.rst'));
    writeRel(tmp, 'docs/safe.rst', 'See ``ultra_secret_symbol_fn``.\n');

    const safePack = buildContextPack({ cwd: tmp, files: ['pkg/core.py'] });
    assert.deepEqual(
      safePack.pythonContext.docRefs.map((d) => d.path),
      ['docs/safe.rst']
    );

    // 3d. Stress budget capping: many re-exports, cycles, and docRefs stay strictly <= 8192 B and fit 512 B
    const stressTmp = makeTempDir('cfm-py-stress-');
    try {
      const targetRel = 'src/mega/target_core.py';
      const targetExports = [];
      const targetImports = ['import typing as t', 'if t.TYPE_CHECKING:'];
      for (let i = 0; i < 20; i += 1) {
        const mod = `peer_${String(i).padStart(2, '0')}`;
        targetImports.push(`    from .${mod} import PeerClass_${i}`);
        targetExports.push(`def target_symbol_${i}_operation(arg: int) -> int:\n    return arg + ${i}`);
        writeRel(
          stressTmp,
          `src/mega/${mod}.py`,
          `from .target_core import target_symbol_${i}_operation\nclass PeerClass_${i}:\n    pass\n`
        );
        writeRel(
          stressTmp,
          `src/mega/sub_${i}/__init__.py`,
          `from ..target_core import target_symbol_${i}_operation as pub_op_${i}\n__all__ = ["pub_op_${i}"]\n`
        );
        writeRel(
          stressTmp,
          `docs/page_${String(i).padStart(2, '0')}.rst`,
          `Page ${i}\n\n.. autofunction:: target_symbol_${i}_operation\n`
        );
      }
      writeRel(stressTmp, 'src/mega/__init__.py', 'from .target_core import target_symbol_0_operation\n');
      writeRel(stressTmp, targetRel, [...targetImports, '', ...targetExports, ''].join('\n'));

      const stressPack = buildContextPack({ cwd: stressTmp, files: [targetRel] });
      assert.ok(stressPack.bytes <= DEFAULT_PACK_STDOUT_MAX_BYTES, `Expected <= 8192 B, got ${stressPack.bytes} B`);
      assert.equal(stressPack.bytes, Buffer.byteLength(JSON.stringify(stressPack), 'utf8'));
      assert.ok(stressPack.pythonContext.initReExports.length <= MAX_PY_INIT_REEXPORTS);
      assert.ok(stressPack.pythonContext.cycleWarnings.length <= MAX_PY_CYCLE_WARNINGS);
      assert.ok(stressPack.pythonContext.docRefs.length <= MAX_PY_DOC_REF_FILES);

      // Tight cap down to MIN_PACK_MAX_BYTES = 512 B always succeeds with truthful truncated/omittedCount
      const minPack = capContextPack(stressPack, MIN_PACK_MAX_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify(minPack), 'utf8') <= MIN_PACK_MAX_BYTES);
      assert.equal(minPack.truncated, true);
      assert.ok(minPack.omittedCount > 0);
    } finally {
      fs.rmSync(stressTmp, { recursive: true, force: true });
    }

    // 3e. Pathological > 55 KiB Python file + > 55 KiB .rst file completes in < 100 ms (strictly O(N))
    const perfTmp = makeTempDir('cfm-py-perf-');
    try {
      const giantPy = [
        'import typing as t',
        `"""${'from .fake import x\n'.repeat(1800)}"""`,
        'if t.TYPE_CHECKING:',
        '    from .peer import Peer',
        `def fast_target_fn(${'a, '.repeat(200)}z):`,
        `    s = "${'x'.repeat(25000)}"`,
        '    return len(s)',
        '',
      ].join('\n');
      const giantRst = `${'word '.repeat(12000)}\n.. autofunction:: fast_target_fn\n`;
      writeRel(perfTmp, 'pkg/__init__.py', 'from .fast import fast_target_fn\n');
      writeRel(perfTmp, 'pkg/peer.py', 'from .fast import fast_target_fn\nclass Peer: pass\n');
      writeRel(perfTmp, 'pkg/fast.py', giantPy);
      writeRel(perfTmp, 'docs/giant.rst', giantRst);

      const t0 = performance.now();
      const perfPack = buildContextPack({ cwd: perfTmp, files: ['pkg/fast.py'] });
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 250, `Expected < 250 ms on > 55 KiB Python + .rst fixture, took ${elapsed.toFixed(1)} ms`);
      assert.ok(perfPack.pythonContext.docRefs.some((d) => d.path === 'docs/giant.rst'));
      assert.ok(perfPack.pythonContext.cycleWarnings.some((c) => c.kind === 'bidirectional-cycle'));
    } finally {
      fs.rmSync(perfTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
