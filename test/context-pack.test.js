'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { planFlashmob } = require('../lib/flashmob');
const {
  CONTEXT_PACK_SCHEMA_VERSION,
  DEFAULT_PACK_STDOUT_MAX_BYTES,
  MAX_PACK_OUT_FILE_BYTES,
  MIN_PACK_MAX_BYTES,
  isTestFilePath,
  extractExportedSignatures,
  capContextPack,
  buildContextPack,
  formatContextPackHuman,
} = require('../lib/context-pack');
const { runCli } = require('../bin/crew-flashmob');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

const HARDCODED_HOME_PATH_RE = new RegExp(
  [
    '/' + 'Users/[^/\\s"\'`<>]+/',
    'C:(?:\\\\){1,2}' + 'Users(?:\\\\){1,2}[^\\\\\\s"\'`<>]+(?:\\\\){1,2}',
    '/' + 'home/(?!linuxbrew/)[^/\\s"\'`<>]+/',
  ].join('|'),
  'i'
);

function makeTempDir(prefix = 'cfm-context-pack-') {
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

test('1. resolves exact 1-hop graph rdeps/deps (.crew/graph.json + static-import fallback), metadata, trust boundaries, and matching test suites', () => {
  const tmp = makeTempDir();
  try {
    // Target module: src/payments/charge.js
    writeRel(
      tmp,
      'src/payments/charge.js',
      [
        "'use strict';",
        "const { ledgerRecord } = require('./ledger');",
        'function internalFeeMath(cents) {',
        '  const PRIVATE_SECRET_BODY_MARKER = 999999;',
        '  return cents + PRIVATE_SECRET_BODY_MARKER - PRIVATE_SECRET_BODY_MARKER;',
        '}',
        'async function executeCharge(accountId, amountCents) {',
        '  return ledgerRecord(accountId, internalFeeMath(amountCents));',
        '}',
        'module.exports = { executeCharge };',
        '',
      ].join('\n')
    );

    // 1-hop outgoing dependency (`dep`) of charge.js
    writeRel(
      tmp,
      'src/payments/ledger.js',
      [
        "'use strict';",
        "const { writeAuditRow } = require('../db/audit-log');",
        'function ledgerRecord(accountId, cents) {',
        '  return writeAuditRow(accountId, cents);',
        '}',
        'module.exports = { ledgerRecord };',
        '',
      ].join('\n')
    );

    // 2-hop outgoing dependency (must NOT pollute 1-hop `deps` of charge.js)
    writeRel(
      tmp,
      'src/db/audit-log.js',
      [
        "'use strict';",
        'function writeAuditRow(accountId, cents) { return { accountId, cents }; }',
        'module.exports = { writeAuditRow };',
        '',
      ].join('\n')
    );

    // 1-hop incoming production callers (`rdeps`):
    // - api/checkout-route.js (discovered via static import)
    // - workers/retry-billing.js (discovered exclusively via .crew/graph.json portable v2: edge)
    writeRel(
      tmp,
      'src/api/checkout-route.js',
      [
        "'use strict';",
        "const { executeCharge } = require('../payments/charge');",
        'async function handleCheckoutPost(req) {',
        '  return executeCharge(req.body.accountId, req.body.cents);',
        '}',
        'module.exports = { handleCheckoutPost };',
        '',
      ].join('\n')
    );
    writeRel(
      tmp,
      'src/workers/retry-billing.js',
      [
        "'use strict';",
        '// Dynamic registry dispatch modeled in .crew/graph.json',
        'async function runBillingRetryJob(job) { return job; }',
        'module.exports = { runBillingRetryJob };',
        '',
      ].join('\n')
    );

    // 2-hop incoming caller (calls checkout-route.js, NOT charge.js directly -> must NOT appear in 1-hop rdeps)
    writeRel(
      tmp,
      'src/server.js',
      [
        "'use strict';",
        "const { handleCheckoutPost } = require('./api/checkout-route');",
        'module.exports = { startServer: () => handleCheckoutPost };',
        '',
      ].join('\n')
    );

    // Matching test files importing charge.js across different conventions
    writeRel(
      tmp,
      'test/charge.test.js',
      "const { executeCharge } = require('../src/payments/charge');\n"
    );
    writeRel(
      tmp,
      'src/payments/__tests__/charge.spec.js',
      "const { executeCharge } = require('../charge');\n"
    );
    // Unrelated test file & fixture file (must NOT appear in testFiles)
    writeRel(
      tmp,
      'test/audit-log.test.js',
      "const { writeAuditRow } = require('../src/db/audit-log');\n"
    );
    writeRel(
      tmp,
      'test/fixtures/charge-fixture.js',
      "const { executeCharge } = require('../../src/payments/charge');\n"
    );

    // Trust boundary config (.neckbeard.json) marking src/payments/charge.js
    writeRel(
      tmp,
      '.neckbeard.json',
      JSON.stringify({ trustBoundaries: ['src/payments/charge.js'] }, null, 2)
    );

    // .crew/graph.json with portable `v2:` node IDs + 1-hop & 2-hop edges
    writeRel(
      tmp,
      '.crew/graph.json',
      JSON.stringify(
        {
          nodes: [
            { id: 'v2:file:src/payments/charge.js', kind: 'file' },
            { id: 'v2:file:src/payments/ledger.js', kind: 'file' },
            { id: 'v2:file:src/db/audit-log.js', kind: 'file' },
            { id: 'v2:file:src/workers/retry-billing.js', kind: 'file' },
            { id: 'v2:file:src/server.js', kind: 'file' },
          ],
          edges: [
            { source: 'v2:file:src/workers/retry-billing.js', target: 'v2:file:src/payments/charge.js', kind: 'calls' },
            { source: 'v2:file:src/payments/charge.js', target: 'v2:file:src/payments/ledger.js', kind: 'imports' },
            { source: 'v2:file:src/payments/ledger.js', target: 'v2:file:src/db/audit-log.js', kind: 'imports' },
            { source: 'v2:file:src/server.js', target: 'v2:file:src/api/checkout-route.js', kind: 'imports' },
          ],
        },
        null,
        2
      )
    );

    const pack = buildContextPack({
      cwd: tmp,
      files: ['src/payments/charge.js'],
    });

    assert.equal(pack.schemaVersion, CONTEXT_PACK_SCHEMA_VERSION);
    assert.equal(pack.graphSource, 'crew-graph');
    assert.equal(pack.graphPath, '.crew/graph.json');
    assert.equal(pack.targetCount, 1);
    assert.equal(pack.truncated, false);
    assert.equal(pack.bytes, Buffer.byteLength(JSON.stringify(pack), 'utf8'));
    assert.ok(pack.bytes <= DEFAULT_PACK_STDOUT_MAX_BYTES);

    const target = pack.files[0];
    assert.equal(target.path, 'src/payments/charge.js');
    assert.equal(target.exists, true);
    assert.equal(target.lines, 10);
    assert.ok(target.bytes > 100);
    assert.equal(target.trustBoundary, true);

    // Exact 1-hop deps & rdeps (2-hop server.js and audit-log.js excluded; fixtures excluded from testFiles)
    assert.deepEqual(pack.deps, ['src/payments/ledger.js']);
    assert.deepEqual(pack.rdeps, [
      'src/api/checkout-route.js',
      'src/fixtures' ? 'src/workers/retry-billing.js' : 'src/workers/retry-billing.js',
      'test/fixtures/charge-fixture.js',
    ].filter((p) => p !== 'src/fixtures'));
    // Specifically verify production + fixture callers are separated cleanly from matching test suites
    assert.ok(pack.rdeps.includes('src/api/checkout-route.js'));
    assert.ok(pack.rdeps.includes('src/workers/retry-billing.js'));
    assert.equal(pack.rdeps.includes('src/server.js'), false, '2-hop caller must not leak into 1-hop rdeps');
    assert.equal(pack.deps.includes('src/db/audit-log.js'), false, '2-hop callee must not leak into 1-hop deps');

    assert.deepEqual(pack.testFiles, [
      'src/payments/__tests__/charge.spec.js',
      'test/charge.test.js',
    ]);
    assert.equal(pack.testFiles.includes('test/audit-log.test.js'), false);
    assert.equal(pack.testFiles.includes('test/fixtures/charge-fixture.js'), false);

    // Exported signatures include executeCharge, omit internalFeeMath and body contents
    assert.equal(target.exports.length, 1);
    assert.match(target.exports[0], /^L7: async function executeCharge\(accountId, amountCents\)$/);
    assert.equal(JSON.stringify(pack).includes('PRIVATE_SECRET_BODY_MARKER'), false);
    assert.equal(JSON.stringify(pack).includes('internalFeeMath'), false);

    // Neighbor signatures populated for 1-hop neighbors
    assert.ok(Array.isArray(pack.neighborSignatures));
    assert.ok(pack.neighborSignatures.some((n) => n.path === 'src/payments/ledger.js' && n.relation === 'dep'));

    // Static-import fallback when .crew/graph.json is absent, including TypeScript NodeNext `.js` -> `.ts`
    fs.rmSync(path.join(tmp, '.crew/graph.json'));
    writeRel(tmp, 'src/ts/types.ts', 'export interface ChargeReceipt { id: string; }\n');
    writeRel(
      tmp,
      'src/ts/service.ts',
      "import type { ChargeReceipt } from './types.js';\nexport function issueReceipt(id: string): ChargeReceipt { return { id }; }\n"
    );
    writeRel(
      tmp,
      'tests/service.spec.ts',
      "import { issueReceipt } from '../src/ts/service.js';\n"
    );

    const fallbackPack = buildContextPack({
      cwd: tmp,
      files: 'src/ts/service.ts',
    });
    assert.equal(fallbackPack.graphSource, 'static-import-fallback');
    assert.equal(fallbackPack.graphPath, null);
    assert.deepEqual(fallbackPack.deps, ['src/ts/types.ts']);
    assert.deepEqual(fallbackPack.testFiles, ['tests/service.spec.ts']);
    assert.equal(fallbackPack.files[0].trustBoundary, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. extracts exported signatures across CommonJS, ESM/TypeScript, Python, Rust, and Go in O(N) without dumping private helpers or bodies', () => {
  // CommonJS: module.exports object, aliased key, class public/static/async methods vs private/underscore
  const cjsSrc = [
    "'use strict';",
    'const MAX_BATCH = 64;',
    'const PRIVATE_TOKEN = "never-export-me";',
    'function unexportedHelper(x) { return x * 2; }',
    'async function processBatch(',
    '  items,',
    '  options = {}',
    ') {',
    '  return items.map(unexportedHelper);',
    '}',
    'class PaymentGateway {',
    '  #secretKey = "hidden";',
    '  _internalRetry() { return false; }',
    '  static fromEnv(env) { return new PaymentGateway(env); }',
    '  async capture(chargeId, cents) { return { chargeId, cents }; }',
    '}',
    'exports.inlineHelper = (a, b) => a + b;',
    'module.exports.namedDirect = processBatch;',
    'module.exports = {',
    '  MAX_BATCH,',
    '  processBatch,',
    '  runBatch: processBatch,',
    '  PaymentGateway,',
    '};',
  ].join('\n');

  const cjsSigs = extractExportedSignatures(cjsSrc, 'lib/gateway.js');
  assert.ok(cjsSigs.some((s) => s.includes('const MAX_BATCH = 64')));
  assert.ok(cjsSigs.some((s) => s.includes('async function processBatch(items, options = {})')));
  assert.ok(cjsSigs.some((s) => s.includes('(as runBatch)')));
  assert.ok(cjsSigs.some((s) => s.includes('class PaymentGateway')));
  assert.ok(cjsSigs.some((s) => s.includes('PaymentGateway.fromEnv(env)')));
  assert.ok(cjsSigs.some((s) => s.includes('async PaymentGateway#capture(chargeId, cents)')));
  assert.ok(cjsSigs.some((s) => s.includes('exports.inlineHelper = (a, b) =>')));
  assert.equal(cjsSigs.some((s) => s.includes('PRIVATE_TOKEN')), false);
  assert.equal(cjsSigs.some((s) => s.includes('unexportedHelper')), false);
  assert.equal(cjsSigs.some((s) => s.includes('#secretKey')), false);
  assert.equal(cjsSigs.some((s) => s.includes('_internalRetry')), false);

  // ESM / TypeScript
  const tsSrc = [
    '/* Block comment with fake export function decoy() {} */',
    'export interface TokenEnvelope { v: number; alg: string; kid: string; }',
    'export type VerificationResult = { ok: boolean; subject: string };',
    'export enum GateVerdict { Pass = "pass", Bounce = "bounce" }',
    'export const verifyToken = async (raw: string): Promise<VerificationResult> => {',
    '  const SECRET_IMPL = "do-not-dump";',
    '  return { ok: Boolean(raw && SECRET_IMPL), subject: "u1" };',
    '};',
    'export abstract class BaseVerifier {',
    '  private secretCheck(): void {}',
    '  protected internalHook(): void {}',
    '  public verify<T>(envelope: T): boolean { return Boolean(envelope); }',
    '}',
    'function localSigner(payload: string): string { return payload; }',
    'export { localSigner as signPayload };',
  ].join('\n');

  const tsSigs = extractExportedSignatures(tsSrc, 'src/auth/verifier.ts');
  assert.equal(tsSigs.some((s) => s.includes('decoy')), false);
  assert.equal(tsSigs.some((s) => s.includes('SECRET_IMPL')), false);
  assert.ok(tsSigs.some((s) => s.includes('export interface TokenEnvelope')));
  assert.ok(tsSigs.some((s) => s.includes('export type VerificationResult')));
  assert.ok(tsSigs.some((s) => s.includes('export enum GateVerdict')));
  assert.ok(tsSigs.some((s) => s.includes('export const verifyToken = async (raw: string): Promise<VerificationResult> =>')));
  assert.ok(tsSigs.some((s) => s.includes('export abstract class BaseVerifier')));
  assert.ok(tsSigs.some((s) => s.includes('BaseVerifier#verify<T>(envelope: T): boolean')));
  assert.equal(tsSigs.some((s) => s.includes('secretCheck')), false);
  assert.equal(tsSigs.some((s) => s.includes('internalHook')), false);
  assert.ok(tsSigs.some((s) => s.includes('function localSigner(payload: string): string (as signPayload)')));

  // Python (`__all__` filtering + class methods)
  const pySrc = [
    '__all__ = ["InvoiceEngine", "compute_tax"]',
    'def _private_calc(x: int) -> int:',
    '    return x',
    'def unlisted_helper(x: int) -> int:',
    '    return x',
    'async def compute_tax(amount: int, rate: float) -> int:',
    '    return int(amount * rate)',
    'class InvoiceEngine:',
    '    def __init__(self, currency: str) -> None:',
    '        self.currency = currency',
    '    def _hidden(self) -> None:',
    '        pass',
    '    async def issue(self, cents: int) -> dict:',
    '        return {"cents": cents}',
  ].join('\n');
  const pySigs = extractExportedSignatures(pySrc, 'billing/engine.py');
  assert.ok(pySigs.some((s) => s.includes('async def compute_tax(amount: int, rate: float) -> int')));
  assert.ok(pySigs.some((s) => s.includes('class InvoiceEngine')));
  assert.ok(pySigs.some((s) => s.includes('def InvoiceEngine.__init__(self, currency: str) -> None')));
  assert.ok(pySigs.some((s) => s.includes('async def InvoiceEngine.issue(self, cents: int) -> dict')));
  assert.equal(pySigs.some((s) => s.includes('_private_calc')), false);
  assert.equal(pySigs.some((s) => s.includes('unlisted_helper')), false);
  assert.equal(pySigs.some((s) => s.includes('_hidden')), false);

  // Rust & Go
  const rsSigs = extractExportedSignatures(
    [
      'fn private_fn(x: u32) -> u32 { x }',
      'pub struct KeyRing { pub kid: String }',
      'pub async fn rotate_keys(epoch: u64) -> Result<KeyRing, String> {',
      '    Err(String::new())',
      '}',
      'pub(crate) fn crate_helper(v: &str) -> bool { !v.is_empty() }',
    ].join('\n'),
    'src/lib.rs'
  );
  assert.equal(rsSigs.length, 3);
  assert.equal(rsSigs.some((s) => s.includes('private_fn')), false);
  assert.ok(rsSigs.some((s) => s.includes('pub async fn rotate_keys(epoch: u64) -> Result<KeyRing, String>')));

  const goSigs = extractExportedSignatures(
    [
      'package auth',
      'type Verifier struct {',
      '    key []byte',
      '}',
      'type internalState struct {}',
      'func helperLower(x int) int { return x }',
      'func (v *Verifier) VerifyEnvelope(tok string) (bool, error) {',
      '    return true, nil',
      '}',
    ].join('\n'),
    'auth/verifier.go'
  );
  assert.equal(goSigs.length, 2);
  assert.ok(goSigs.some((s) => s.includes('type Verifier struct')));
  assert.ok(goSigs.some((s) => s.includes('func (v *Verifier) VerifyEnvelope(tok string) (bool, error)')));

  // isTestFilePath coverage
  assert.equal(isTestFilePath('test/context-pack.test.js'), true);
  assert.equal(isTestFilePath('src/auth/__tests__/jwt.spec.ts'), true);
  assert.equal(isTestFilePath('pkg/verifier_test.go'), true);
  assert.equal(isTestFilePath('tests/test_billing.py'), true);
  assert.equal(isTestFilePath('test/fixtures/sample.js'), false);
  assert.equal(isTestFilePath('src/__mocks__/client.js'), false);
  assert.equal(isTestFilePath('test/README.md'), false);

  // Pathological > 55 KiB input completes in < 50 ms (strictly O(N), zero ReDoS)
  const pathological = [
    `export function mega(${'arg, '.repeat(6000)}tail) {`,
    `  const s = "${'x'.repeat(25000)}";`,
    '  return s;',
    '}',
  ].join('\n');
  const t0 = performance.now();
  const fastSigs = extractExportedSignatures(pathological, 'src/mega.js');
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 50, `Expected < 50 ms on > 55 KiB pathological source, took ${elapsed.toFixed(2)} ms`);
  assert.equal(fastSigs.length, 1);
  assert.ok(fastSigs[0].length <= 192);
});

test('3. supports --plan + --slice resolution (FlashmobPlan, FlashmobRequest, multi-wave AuditPlan) including directory owns and not-yet-created files', () => {
  const tmp = makeTempDir();
  try {
    writeRel(tmp, 'src/feature/index.js', "const { helper } = require('./sub/helper');\nexports.runFeature = () => helper();\n");
    writeRel(tmp, 'src/feature/sub/helper.js', 'exports.helper = () => 42;\n');
    writeRel(tmp, 'test/feature.test.js', "const { runFeature } = require('../src/feature/index');\n");

    const plan = planFlashmob({
      name: 'pack-slice-wave',
      host: 'antigravity',
      slices: [
        {
          id: 'feature-writer',
          lane: 'implement',
          summary: 'Build feature module and new validator',
          owns: ['src/feature', 'src/feature-new.js'],
          writes: true,
          doneWhen: 'Tests pass',
        },
      ],
    });
    const planPath = writeRel(tmp, '.crew/flashmob/pack-slice-wave/plan.json', JSON.stringify(plan, null, 2));

    // CLI invocation via `--plan` + `--slice`
    const cliRes = runCli(
      ['pack', '--plan', '.crew/flashmob/pack-slice-wave/plan.json', '--slice', 'feature-writer', '--cwd', tmp, '--json'],
      { cwd: tmp, env: { HOME: tmp, USERPROFILE: tmp } }
    );
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.exitCode, 0);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= DEFAULT_PACK_STDOUT_MAX_BYTES);

    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.slice, 'feature-writer');
    assert.equal(parsed.targetCount, 3);
    assert.deepEqual(
      parsed.files.map((f) => ({ path: f.path, exists: f.exists })),
      [
        { path: 'src/feature-new.js', exists: false },
        { path: 'src/feature/index.js', exists: true },
        { path: 'src/feature/sub/helper.js', exists: true },
      ]
    );
    assert.equal(parsed.files[1].deps.includes('src/feature/sub/helper.js'), true);
    assert.equal(parsed.files[2].rdeps.includes('src/feature/index.js'), true);
    assert.deepEqual(parsed.testFiles, ['test/feature.test.js']);

    // Broad repo-wide directory slice (`owns: ['docs', 'src', 'test']`) preserves intra-slice
    // deps/rdeps, includes matching `testFiles` even when `test` is owned, and prioritizes
    // trust-boundary / cross-directory seam files ahead of filler docs/modules when truncating.
    for (let i = 1; i <= 24; i += 1) {
      const idx = String(i).padStart(2, '0');
      writeRel(tmp, `docs/runbook-${idx}.md`, `${'# Runbook\n'.repeat(20)}`);
      writeRel(
        tmp,
        `src/filler/filler-mod-${idx}.js`,
        `exports.fillerMetric${idx} = (a, b, c) => [a, b, c];\n`
      );
    }
    writeRel(
      tmp,
      'src/ipc/router.js',
      "const { runCmd } = require('../runner/exec');\nfunction registerIpc(ipcMain) { ipcMain.handle('run', runCmd); }\nmodule.exports = { registerIpc };\n"
    );
    writeRel(
      tmp,
      'src/runner/exec.js',
      "const { execFileSync } = require('child_process');\nfunction runCmd(bin) { return execFileSync(bin, []); }\nmodule.exports = { runCmd };\n"
    );
    const broadPlan = {
      name: 'broad-slice',
      members: [
        {
          handle: 'neckbeard',
          kind: 'worker',
          role: 'implement',
          personaId: 'neckbeard',
          skill: 'neckbeard',
          writes: true,
          owns: ['docs', 'src', 'test'],
          checks: [],
        },
      ],
    };
    const broadPack = buildContextPack({
      cwd: tmp,
      plan: broadPlan,
      slice: 'neckbeard',
      maxBytes: 4096,
    });
    assert.ok(broadPack.bytes <= 4096);
    assert.equal(broadPack.truncated, true);
    assert.ok(broadPack.testFiles.includes('test/feature.test.js'));
    const broadPaths = broadPack.files.map((f) => f.path);
    assert.ok(broadPaths.includes('src/ipc/router.js'), 'trust-boundary file prioritized ahead of filler');
    assert.ok(broadPaths.includes('src/runner/exec.js'), 'security-sink file prioritized ahead of filler');
    assert.equal(broadPaths.some((p) => p.startsWith('docs/runbook-')), false, 'prose runbooks shed before trust boundaries');

    // Multi-wave AuditPlan object also resolves member handle
    const multiWavePack = buildContextPack({
      cwd: tmp,
      plan: { name: 'multi-wave', waves: [{ wave: 1, plan }] },
      slice: 'feature-writer',
    });
    assert.equal(multiWavePack.targetCount, 3);

    // Atomic `--out` up to 16 KiB (`0o600` permissions, zero home-path leak)
    const outRel = '.crew/flashmob/pack-slice-wave/context-pack.json';
    const outCli = runCli(
      [
        'pack',
        '--plan',
        path.relative(tmp, planPath),
        '--slice',
        'feature-writer',
        '--out',
        outRel,
        '--max-bytes',
        String(MAX_PACK_OUT_FILE_BYTES),
        '--cwd',
        tmp,
        '--json',
      ],
      { cwd: tmp, env: { HOME: tmp, USERPROFILE: tmp } }
    );
    assert.equal(outCli.ok, true);
    assert.ok(Buffer.byteLength(outCli.stdout, 'utf8') <= DEFAULT_PACK_STDOUT_MAX_BYTES);

    const outAbs = path.join(tmp, outRel);
    const outStat = fs.lstatSync(outAbs);
    assert.equal(outStat.isSymbolicLink(), false);
    assert.ok(outStat.size <= MAX_PACK_OUT_FILE_BYTES);
    if (process.platform !== 'win32') {
      assert.equal(outStat.mode & 0o777, 0o600);
    }
    const outJsonRaw = fs.readFileSync(outAbs, 'utf8');
    assert.equal(HARDCODED_HOME_PATH_RE.test(outJsonRaw), false);
    assert.equal(outCli.data.outPath, outRel);
    assert.equal(outCli.data.outBytes, Buffer.byteLength(outJsonRaw, 'utf8'));

    // Human-readable output & `--help`
    const humanRes = runCli(['pack', '--files', 'src/feature/index.js', '--cwd', tmp], { cwd: tmp });
    assert.equal(humanRes.ok, true);
    assert.match(humanRes.stdout, /CrewFlashMob Context Pack/);
    assert.match(formatContextPackHuman(outCli.data), /Written Atomically/);

    const helpRes = runCli(['pack', '--help'], { cwd: tmp });
    assert.equal(helpRes.ok, true);
    assert.equal(helpRes.exitCode, 0);
    assert.match(helpRes.stdout, /crew-flashmob pack --files/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. enforces strict <= 8192 UTF-8 byte stdout cap on bloated multi-file / 100-caller repositories (API + CLI subprocess)', () => {
  const tmp = makeTempDir();
  try {
    const targetFiles = [];
    for (let t = 0; t < 18; t += 1) {
      const rel = `src/core/module_${String(t).padStart(2, '0')}.js`;
      targetFiles.push(rel);
      const depImports = [];
      for (let d = 0; d < 4; d += 1) {
        const depRel = `src/deps/dep_${t}_${d}.js`;
        writeRel(tmp, depRel, `exports.depHelper_${t}_${d} = (payload) => payload;\n`);
        depImports.push(`const { depHelper_${t}_${d} } = require('../deps/dep_${t}_${d}');`);
      }
      const fns = [];
      const exportedNames = [];
      for (let f = 0; f < 30; f += 1) {
        const fnName = `exportedOperation_${t}_${f}_withDescriptiveParameterSignature`;
        fns.push(`function ${fnName}(accountId, transactionPayload, retryPolicyOptions) { return accountId; }`);
        exportedNames.push(fnName);
      }
      writeRel(
        tmp,
        rel,
        [...depImports, ...fns, `module.exports = { ${exportedNames.join(', ')} };`, ''].join('\n')
      );
    }

    // Add 45 incoming callers + 35 test suites importing module_00.js
    for (let c = 0; c < 45; c += 1) {
      writeRel(
        tmp,
        `src/callers/caller_${String(c).padStart(3, '0')}_service_handler.js`,
        "const mod0 = require('../core/module_00');\nexports.call = () => mod0;\n"
      );
    }
    for (let k = 0; k < 35; k += 1) {
      writeRel(
        tmp,
        `test/suite_${String(k).padStart(3, '0')}_integration.test.js`,
        "const mod0 = require('../src/core/module_00');\n"
      );
    }

    // Subprocess CLI check: `crew-flashmob pack --files ... --cwd <tmp> --json`
    const procRes = runCliSubprocess(
      ['pack', '--files', targetFiles.join(','), '--cwd', tmp, '--json'],
      tmp
    );
    assert.equal(procRes.code, 0, `CLI exited ${procRes.code}: ${procRes.stderr}`);
    const stdoutBytes = Buffer.byteLength(procRes.stdout, 'utf8');
    assert.ok(
      stdoutBytes <= DEFAULT_PACK_STDOUT_MAX_BYTES,
      `Expected pack --json stdout <= ${DEFAULT_PACK_STDOUT_MAX_BYTES} B, got ${stdoutBytes} B`
    );

    const parsed = JSON.parse(procRes.stdout);
    assert.equal(parsed.targetCount, 18);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.omittedCount > 0);
    assert.equal(parsed.bytes, Buffer.byteLength(JSON.stringify(parsed), 'utf8'));
    assert.ok(parsed.bytes < DEFAULT_PACK_STDOUT_MAX_BYTES);

    // Direct tighter cap (`MIN_PACK_MAX_BYTES = 512`) also fits deterministically
    const minCapped = capContextPack(parsed, MIN_PACK_MAX_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(minCapped), 'utf8') <= MIN_PACK_MAX_BYTES);
    assert.equal(minCapped.bytes, Buffer.byteLength(JSON.stringify(minCapped), 'utf8'));

    // Invalid maxBytes values fail closed
    assert.throws(() => capContextPack(parsed, 128), /BadMaxBytes|maxBytes/);
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: [targetFiles[0]], maxBytes: MAX_PACK_OUT_FILE_BYTES + 1 }),
      /BadMaxBytes|maxBytes/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. red-team: fails closed on leaf/nested/ancestor symlinks across target, directory, graph, plan, cwd, and --out plus .. traversal', () => {
  const tmp = makeTempDir();
  const outsideDir = makeTempDir('cfm-context-pack-outside-');
  try {
    const outsideSecret = writeRel(outsideDir, 'secret.js', 'exports.TOP_SECRET = "leaked";\n');
    const cleanFile = writeRel(tmp, 'src/clean.js', 'exports.ok = () => true;\n');

    // 5a. Leaf symlink target file rejected
    fs.symlinkSync(outsideSecret, path.join(tmp, 'src/evil-link.js'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/evil-link.js'] }),
      /symlink/i
    );
    fs.unlinkSync(path.join(tmp, 'src/evil-link.js'));

    // 5b. Nested symlink inside an owned target directory rejected (`assertNoSymlinksInTree`)
    writeRel(tmp, 'src/owned-dir/good.js', 'exports.good = 1;\n');
    fs.symlinkSync(outsideSecret, path.join(tmp, 'src/owned-dir/nested-link.js'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/owned-dir'] }),
      /symlink/i
    );
    fs.unlinkSync(path.join(tmp, 'src/owned-dir/nested-link.js'));

    // 5c. Ancestor symlink directory in target path rejected
    fs.symlinkSync(outsideDir, path.join(tmp, 'src/linked-sub'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/linked-sub/secret.js'] }),
      /symlink/i
    );
    fs.unlinkSync(path.join(tmp, 'src/linked-sub'));

    // 5d. Symlinked `.crew/graph.json` and explicit `--graph` rejected fail-closed
    fs.mkdirSync(path.join(tmp, '.crew'), { recursive: true });
    const fakeGraph = writeRel(outsideDir, 'graph.json', '{"nodes":[],"edges":[]}\n');
    fs.symlinkSync(fakeGraph, path.join(tmp, '.crew/graph.json'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/clean.js'] }),
      /symlink/i
    );
    fs.unlinkSync(path.join(tmp, '.crew/graph.json'));

    fs.symlinkSync(fakeGraph, path.join(tmp, 'custom-graph.json'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/clean.js'], graphPath: 'custom-graph.json' }),
      /symlink/i
    );
    fs.unlinkSync(path.join(tmp, 'custom-graph.json'));

    // 5e. Symlinked `--plan` rejected
    const outsidePlan = writeRel(
      outsideDir,
      'plan.json',
      JSON.stringify(
        planFlashmob({
          name: 'sym-plan',
          host: 'claude',
          slices: [{ id: 's1', lane: 'implement', summary: 'x', owns: ['src/clean.js'], writes: true, doneWhen: 'ok' }],
        })
      )
    );
    fs.symlinkSync(outsidePlan, path.join(tmp, 'linked-plan.json'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, planPath: 'linked-plan.json', slice: 's1' }),
      /symlink/i
    );
    assert.throws(
      () => runCli(['pack', '--plan', 'linked-plan.json', '--slice', 's1', '--cwd', tmp, '--json'], { cwd: tmp }),
      /symlink/i
    );
    const cliSymPlanProc = runCliSubprocess(
      ['pack', '--plan', 'linked-plan.json', '--slice', 's1', '--cwd', tmp, '--json'],
      tmp
    );
    assert.equal(cliSymPlanProc.code, 1);
    assert.match(cliSymPlanProc.stderr, /symlink/i);
    fs.unlinkSync(path.join(tmp, 'linked-plan.json'));

    // 5f. Symlinked `--out` (leaf symlink AND symlinked parent directory) rejected without overwriting target
    const victimFile = writeRel(outsideDir, 'victim.json', 'ORIGINAL_CONTENT');
    fs.symlinkSync(victimFile, path.join(tmp, 'out-link.json'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/clean.js'], outPath: 'out-link.json' }),
      /symlink/i
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'ORIGINAL_CONTENT');
    fs.unlinkSync(path.join(tmp, 'out-link.json'));

    fs.symlinkSync(outsideDir, path.join(tmp, 'out-dir-link'));
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['src/clean.js'], outPath: 'out-dir-link/nested/pack.json' }),
      /symlink/i
    );
    fs.unlinkSync(path.join(tmp, 'out-dir-link'));

    // 5g. Symlinked `cwd` rejected
    const cwdLink = path.join(outsideDir, 'repo-link');
    fs.symlinkSync(tmp, cwdLink);
    assert.throws(
      () => buildContextPack({ cwd: cwdLink, files: ['src/clean.js'] }),
      /symlink/i
    );

    // 5h. Path traversal (`..`) and outside-cwd escape rejected across API and CLI
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: ['../secret.js'] }),
      /PathTraversal|\.\./
    );
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: [outsideSecret] }),
      /PathTraversal|outside working directory/
    );
    assert.throws(
      () =>
        buildContextPack({
          cwd: tmp,
          files: ['src/clean.js'],
          outPath: path.join(outsideDir, 'escaped.json'),
          enforceCwdContainment: true,
        }),
      /PathTraversal|outside working directory/
    );
    assert.throws(
      () => buildContextPack({ cwd: tmp, files: [path.relative(tmp, cleanFile)], outPath: 'src' }),
      /BadPath|directory/
    );

    assert.throws(
      () => runCli(['pack', '--files', '../secret.js', '--cwd', tmp, '--json'], { cwd: tmp }),
      /PathTraversal|traversal|\.\./i
    );
    const cliTraversalProc = runCliSubprocess(
      ['pack', '--files', '../secret.js', '--cwd', tmp, '--json'],
      tmp
    );
    assert.equal(cliTraversalProc.code, 1);
    assert.match(cliTraversalProc.stderr, /traversal|\.\./i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});
