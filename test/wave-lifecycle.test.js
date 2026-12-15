'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { planFlashmob } = require('../lib/flashmob');
const { checkSemanticOverlap } = require('../lib/semantic-overlap');
const { listWaveEvents } = require('../lib/wave-telemetry');
const { runDoctor } = require('../lib/crew-infra');

const CLI = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

const GIT_FLAGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
];

function runCli(args, { cwd, input, env } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: cwd || process.cwd(),
    input,
    env: env || process.env,
    encoding: 'utf8',
    timeout: 20000,
    shell: false,
  });
}

function runGit(cwd, args) {
  const res = spawnSync('git', [...GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 10000,
    shell: false,
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

test('full multi-wave CLI lifecycle chains plan --semantic-check -> verify-diff -> board audit -> telemetry -> doctor', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-lifecycle-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src', 'billing'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'auth', 'token.js'), 'exports.sign = () => "ok";\n');
    fs.writeFileSync(path.join(tmpDir, 'src', 'billing', 'invoice.js'), 'exports.total = () => 42;\n');

    runGit(tmpDir, ['init', '-q']);
    runGit(tmpDir, ['config', 'user.name', 'Crew Lifecycle']);
    runGit(tmpDir, ['config', 'user.email', 'lifecycle@example.invalid']);
    runGit(tmpDir, ['add', '-A']);
    runGit(tmpDir, ['commit', '-q', '--no-gpg-sign', '--no-verify', '-m', 'init']);
    const baseSha = runGit(tmpDir, ['rev-parse', 'HEAD']);

    // 1. Validate plan with --semantic-check
    const req = {
      name: 'wave-lifecycle',
      host: 'antigravity',
      slices: [
        {
          id: 'auth-slice',
          lane: 'implement',
          summary: 'Harden auth token signing',
          owns: ['src/auth/'],
          writes: true,
          doneWhen: 'auth tests pass',
        },
        {
          id: 'billing-slice',
          lane: 'implement',
          summary: 'Add invoice rounding',
          owns: ['src/billing/'],
          writes: true,
          doneWhen: 'billing tests pass',
        },
      ],
    };
    const planRes = runCli(['plan', '--semantic-check', '--cwd', tmpDir, '--json'], {
      cwd: tmpDir,
      input: JSON.stringify(req),
    });
    assert.equal(planRes.status, 0, `plan failed: ${planRes.stderr}`);
    const planPayload = JSON.parse(planRes.stdout);
    assert.equal(planPayload.name, 'wave-lifecycle');
    assert.ok(planPayload.semanticWarnings, 'plan --semantic-check must attach semanticWarnings');
    assert.equal(planPayload.semanticWarnings.warnings.length, 0, 'disjoint slices must have 0 semantic warnings');

    const planFile = path.join(tmpDir, '.plan-meta.json');
    const boardFile = path.join(tmpDir, '.crew', 'flashmob', 'wave-lifecycle', 'board.md');
    fs.mkdirSync(path.dirname(boardFile), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.plan-meta.json\n.local/\n');
    runGit(tmpDir, ['add', '.gitignore']);
    runGit(tmpDir, ['commit', '-q', '--no-gpg-sign', '--no-verify', '-m', 'ignore meta']);
    const waveBaseSha = runGit(tmpDir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(planFile, JSON.stringify(planPayload, null, 2));
    fs.writeFileSync(boardFile, planPayload.board);

    // 2. Simulate workers modifying ONLY their owned paths
    fs.writeFileSync(path.join(tmpDir, 'src', 'auth', 'token.js'), 'exports.sign = () => "v2";\n');
    fs.writeFileSync(path.join(tmpDir, 'src', 'billing', 'invoice.js'), 'exports.total = () => 99;\n');

    // 3. Post-wave verify-diff across all handles
    const diffRes = runCli([
      'verify-diff', '--handle', 'all', '--base', waveBaseSha, '--cwd', tmpDir, '--plan', planFile, '--json',
    ], { cwd: tmpDir });
    assert.equal(diffRes.status, 0, `verify-diff failed: ${diffRes.stderr}`);
    const diffPayload = JSON.parse(diffRes.stdout);
    assert.equal(diffPayload.ok, true);
    assert.equal(diffPayload.violations.length, 0);

    const fakeHome = path.join(tmpDir, '.isolated-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const isolatedEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
      CREW_CONFIG_DIR: path.join(fakeHome, '.config', 'crew'),
    };

    // 4. Workers & verifier post to board, then audit all 3 landing gates
    const initialPosts = (planPayload.board.match(/<!-- post \d+ /g) || []).length;
    let nextNum = initialPosts + 1;
    const post = (from, to, body) => {
      const r = runCli([
        'board', 'post', '--file', boardFile, '--flashmob', 'wave-lifecycle',
        '--number', String(nextNum++), '--from', from, '--to', to, '--body', body,
      ], { cwd: tmpDir, env: isolatedEnv });
      assert.equal(r.status, 0, `board post from ${from} failed: ${r.stderr}`);
    };
    post('auth-slice', 'coordinator', 'Updated src/auth/token.js; tests pass.');
    post('billing-slice', 'coordinator', 'Updated src/billing/invoice.js; tests pass.');
    post('neckbeard-reviewer', 'coordinator', 'Verified auth-slice and billing-slice: PASS.');

    const auditRes = runCli(['board', 'audit', '--file', boardFile, '--plan', planFile, '--cwd', tmpDir, '--no-record', '--json'], { cwd: tmpDir, env: isolatedEnv });
    assert.equal(auditRes.status, 0, `board audit failed: ${auditRes.stderr}`);
    const auditPayload = JSON.parse(auditRes.stdout);
    assert.equal(auditPayload.readyToLand, true, `expected readyToLand: ${auditRes.stdout}`);
    assert.equal(auditPayload.gates.disjointOwnership, true);
    assert.equal(auditPayload.gates.verified1to4, true);
    assert.equal(auditPayload.gates.idempotentBoard, true);

    // 5. Verify board post auto-recorded both verifier PASS events, then test manual telemetry record -> summary -> recommend
    const dbPath = path.join(tmpDir, '.local', 'wave-telemetry.sqlite');
    const autoSumRes = runCli(['telemetry', 'summary', '--db', dbPath, '--flashmob', 'wave-lifecycle', '--cwd', tmpDir, '--json'], { cwd: tmpDir, env: isolatedEnv });
    assert.equal(autoSumRes.status, 0, `auto telemetry summary failed: ${autoSumRes.stderr}`);
    assert.equal(JSON.parse(autoSumRes.stdout).global.eventCount, 2, 'board post PASS must auto-record both slice verdicts');

    const events = [
      {
        flashmobSlug: 'wave-lifecycle',
        waveNumber: 1,
        sliceId: 'auth-slice',
        personaId: 'neckbeard',
        lane: 'implement',
        checkerHandle: 'neckbeard-reviewer',
        workerModelFamily: 'claude',
        checkerModelFamily: 'gemini',
        inputTokens: 1800,
        outputTokens: 450,
        latencyMs: 1200,
        retryCount: 0,
        checkerVerdict: 'pass',
        filesOwnedCount: 1,
      },
      {
        flashmobSlug: 'wave-lifecycle',
        waveNumber: 1,
        sliceId: 'billing-slice',
        personaId: 'neckbeard',
        lane: 'implement',
        checkerHandle: 'neckbeard-reviewer',
        workerModelFamily: 'claude',
        checkerModelFamily: 'gemini',
        inputTokens: 2100,
        outputTokens: 520,
        latencyMs: 1400,
        retryCount: 0,
        checkerVerdict: 'pass',
        filesOwnedCount: 1,
      },
    ];
    const recRes = runCli(['telemetry', 'record', '--db', dbPath, '--cwd', tmpDir, '--json'], {
      cwd: tmpDir,
      env: isolatedEnv,
      input: JSON.stringify(events),
    });
    assert.equal(recRes.status, 0, `telemetry record failed: ${recRes.stderr}`);

    const sumRes = runCli(['telemetry', 'summary', '--db', dbPath, '--flashmob', 'wave-lifecycle', '--cwd', tmpDir, '--json'], { cwd: tmpDir, env: isolatedEnv });
    assert.equal(sumRes.status, 0, `telemetry summary failed: ${sumRes.stderr}`);
    const sumPayload = JSON.parse(sumRes.stdout);
    assert.equal(sumPayload.global.eventCount, 4);

    const recoRes = runCli(['telemetry', 'recommend', '--db', dbPath, '--flashmob', 'wave-lifecycle', '--cwd', tmpDir, '--json'], { cwd: tmpDir });
    assert.equal(recoRes.status, 0, `telemetry recommend failed: ${recoRes.stderr}`);
    assert.ok(Buffer.byteLength(recoRes.stdout, 'utf8') <= 8192);

    // 6. Doctor check on the same workspace (hermetic HOME so host crew-home symlinks never leak in)
    const docRes = runCli(['doctor', '--cwd', tmpDir, '--json'], { cwd: tmpDir, env: isolatedEnv });
    assert.equal(docRes.status, 0, `doctor failed: ${docRes.stderr}`);
    const docPayload = JSON.parse(docRes.stdout);
    assert.equal(docPayload.schemaVersion, 1);
    assert.ok(Buffer.byteLength(docRes.stdout, 'utf8') <= 8192);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('concurrent SQLite telemetry record processes lose zero writes and corrupt DB fails closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-concurrent-sql-'));
  try {
    const dbPath = path.join(tmpDir, '.local', 'wave-telemetry.sqlite');
    const workers = 6;
    const spawns = Array.from({ length: workers }, (_, idx) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'telemetry', 'record', '--db', dbPath, '--cwd', tmpDir, '--json'], {
        cwd: tmpDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { err += c; });
      child.on('close', (code) => resolve({ idx, code, out, err }));
      child.stdin.end(JSON.stringify({
        flashmobSlug: 'concurrent-wave',
        waveNumber: 1,
        sliceId: `slice-${idx}`,
        personaId: 'neckbeard',
        lane: 'implement',
        workerModelFamily: 'claude',
        inputTokens: 500 + idx,
        outputTokens: 120 + idx,
        latencyMs: 300,
        retryCount: 0,
        checkerVerdict: 'pass',
        filesOwnedCount: 1,
      }));
    }));

    const results = await Promise.all(spawns);
    for (const r of results) {
      assert.equal(r.code, 0, `worker ${r.idx} failed (code=${r.code}): ${r.err}`);
    }
    const stored = listWaveEvents({ dbPath, cwd: tmpDir, flashmobSlug: 'concurrent-wave', limit: 50 });
    assert.equal(stored.events.length, workers, `expected all ${workers} concurrent writes to land, got ${stored.events.length}`);

    // Corrupt SQLite file header must fail closed cleanly (non-zero exit, no crash/hang)
    const corruptDb = path.join(tmpDir, '.local', 'corrupt.sqlite');
    fs.writeFileSync(corruptDb, 'NOT A VALID SQLITE DATABASE HEADER\x00\xff', 'utf8');
    const badRes = runCli(['telemetry', 'summary', '--db', corruptDb, '--cwd', tmpDir, '--json'], { cwd: tmpDir });
    assert.notEqual(badRes.status, 0, 'corrupt SQLite header must fail closed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('semantic-overlap fallback handles TS barrel re-exports, Python relative imports, Rust super::, and cyclic symlinks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-sem-edge-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'ts', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'ts', 'consumer'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'ts', 'shared', 'index.ts'), "export * from './types';\n");
    fs.writeFileSync(path.join(tmpDir, 'ts', 'shared', 'types.ts'), 'export interface Widget { id: string; }\n');
    fs.writeFileSync(path.join(tmpDir, 'ts', 'consumer', 'app.ts'), "import { Widget } from '../shared/index';\nexport const w: Widget = { id: '1' };\n");

    fs.mkdirSync(path.join(tmpDir, 'py', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'py', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'py', 'shared', 'util.py'), 'def helper(): return 1\n');
    fs.writeFileSync(path.join(tmpDir, 'py', 'worker', 'task.py'), 'from ..shared import util\nutil.helper()\n');

    fs.mkdirSync(path.join(tmpDir, 'rs', 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'rs', 'src', 'api'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'rs', 'src', 'core', 'mod.rs'), 'pub fn compute() -> u32 { 1 }\n');
    fs.writeFileSync(path.join(tmpDir, 'rs', 'src', 'api', 'mod.rs'), 'pub(crate) use super::core::compute;\n');

    if (process.platform !== 'win32') {
      fs.mkdirSync(path.join(tmpDir, 'loopdir'), { recursive: true });
      fs.symlinkSync(path.join(tmpDir, 'loopdir'), path.join(tmpDir, 'loopdir', 'self'));
    }

    const plan = planFlashmob({
      name: 'polyglot-coupling',
      host: 'antigravity',
      slices: [
        { id: 'ts-shared', lane: 'implement', summary: 'TS shared', owns: ['ts/shared/'], writes: true, doneWhen: 'ok' },
        { id: 'ts-consumer', lane: 'implement', summary: 'TS consumer', owns: ['ts/consumer/'], writes: true, doneWhen: 'ok' },
        { id: 'py-shared', lane: 'implement', summary: 'Py shared', owns: ['py/shared/'], writes: true, doneWhen: 'ok' },
        { id: 'py-worker', lane: 'implement', summary: 'Py worker', owns: ['py/worker/'], writes: true, doneWhen: 'ok' },
        { id: 'rs-core', lane: 'implement', summary: 'Rust core', owns: ['rs/src/core/'], writes: true, doneWhen: 'ok' },
        { id: 'rs-api', lane: 'implement', summary: 'Rust api', owns: ['rs/src/api/'], writes: true, doneWhen: 'ok' },
      ],
    });

    const report = checkSemanticOverlap(plan, { cwd: tmpDir });
    assert.equal(report.source, 'fallback-ast');
    assert.ok(report.warnings.length >= 2, `expected polyglot cross-slice warnings, got ${report.warnings.length}`);
    assert.ok(Buffer.byteLength(JSON.stringify(report), 'utf8') <= 8192);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDoctor transitions across synced vs tampered dataset, fresh vs stale graph, and --enclave mode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-doctor-trans-'));
  try {
    const fakeHome = path.join(tmpDir, 'home');
    const crewCfg = path.join(tmpDir, 'crew-cfg');
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const dsRoot = path.join(crewCfg, 'datasets', 'litellm-model-pricing');
    const verDir = path.join(dsRoot, 'v1');
    fs.mkdirSync(verDir, { recursive: true });
    const bundleText = JSON.stringify({ 'claude-sonnet-4-5': { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 } });
    const bundlePath = path.join(verDir, 'bundle.json');
    fs.writeFileSync(bundlePath, bundleText, 'utf8');
    const sha256 = crypto.createHash('sha256').update(bundleText).digest('hex');
    fs.writeFileSync(
      path.join(dsRoot, 'current.json'),
      JSON.stringify({ schemaVersion: 1, version: 'v1', bundleFile: 'bundle.json', sha256 }),
      'utf8'
    );

    const graphPath = path.join(repoDir, 'rustygraphify-out', 'graph.json');
    fs.mkdirSync(path.dirname(graphPath), { recursive: true });
    fs.writeFileSync(graphPath, JSON.stringify({ nodes: [], links: [] }), 'utf8');

    const env = { ...process.env, HOME: fakeHome, CREW_CONFIG_DIR: crewCfg };
    const clean = runDoctor({ cwd: repoDir, env, enclave: true });
    assert.equal(clean.enclaveMode, true);
    assert.equal(clean.datasets['litellm-model-pricing'].verified, true);
    assert.equal(clean.graph.present, true);
    assert.equal(clean.graph.stale, false);

    // Tamper 1 byte in bundle.json -> doctor must report unverified/tampered (fail-closed)
    fs.writeFileSync(bundlePath, `${bundleText} `, 'utf8');
    const oldTime = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    fs.utimesSync(graphPath, oldTime, oldTime);

    const degraded = runDoctor({ cwd: repoDir, env, enclave: false });
    assert.equal(degraded.datasets['litellm-model-pricing'].verified, false);
    assert.equal(degraded.graph.stale, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
