'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const {
  SCHEMA_VERSION,
  MAX_SEMANTIC_OUTPUT_BYTES,
  MAX_GRAPH_BYTES,
  checkSemanticOverlap,
  parseRustyGraphifyGraph,
  extractFallbackImportsAndSymbols,
  capSemanticReport,
} = require('../lib/semantic-overlap');
const { runCli, MAX_STDIN_BYTES } = require('../bin/crew-flashmob');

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

function makeTempDir(prefix = 'crew-semantic-overlap-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsureDir(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function withTempDir(fn, prefix) {
  const tmp = makeTempDir(prefix);
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function makeLargeCoupledGraph(edgeCount) {
  const nodes = [];
  const edges = [];
  for (let i = 0; i < edgeCount; i += 1) {
    const srcPath = `lib/alpha/mod_${String(i).padStart(3, '0')}.js`;
    const dstPath = `lib/beta/dep_${String(i).padStart(3, '0')}.js`;
    const srcId = `v2:${srcPath}::caller_${i}`;
    const dstId = `v2:${dstPath}::callee_${i}`;
    nodes.push({
      id: srcId,
      label: `caller_${i}`,
      source_file: srcPath,
      community: i % 5,
    });
    nodes.push({
      id: dstId,
      label: `callee_${i}`,
      source_file: dstPath,
      community: i % 5,
    });
    edges.push({
      source: srcId,
      target: dstId,
      relation: i % 3 === 0 ? 'calls' : i % 3 === 1 ? 'method' : 'contains',
      confidence_score: 0.9,
      weight: 1 + (i % 4),
    });
  }
  return {
    identity_version: 2,
    nodes,
    edges,
    community_labels: {
      '0': 'cluster-zero',
      '1': 'cluster-one',
      '2': 'cluster-two',
      '3': 'cluster-three',
      '4': 'cluster-four',
    },
  };
}

test('1. rustygraphify-out/graph.json emits deterministic advisory warnings for cross-file calls and shared community without rejecting planFlashmob', () => {
  withTempDir((tmpDir) => {
    const req = {
      name: 'graph-coupling',
      host: 'antigravity',
      slices: [
        makeSlice('slice-a', 'implement', 'lib/a.js', true),
        makeSlice('slice-b', 'implement', 'lib/b.js', true),
        makeSlice('sec-audit', 'audit', 'lib/b.js', false),
      ],
    };

    // Disjoint writer slices MUST still be accepted by planFlashmob
    const plan = planFlashmob(req);
    assert.equal(plan.name, 'graph-coupling');
    assert.equal(plan.separateWorkingCopies, true);

    const graphData = {
      identity_version: 2,
      nodes: [
        {
          id: 'v2:lib/a.js::runTask',
          label: 'runTask',
          source_file: path.join(tmpDir, 'lib', 'a.js'),
          community: 4,
        },
        {
          id: 'v2:lib/b.js::helperFn',
          label: 'helperFn',
          source_file: path.join(tmpDir, 'lib', 'b.js'),
          community: 4,
        },
        {
          id: 'v2:lib/shared.js::sharedContract',
          label: 'sharedContract',
          source_file: path.join(tmpDir, 'lib', 'shared.js'),
          community: 9,
        },
      ],
      edges: [
        {
          source: 'v2:lib/a.js::runTask',
          target: 'v2:lib/b.js::helperFn',
          relation: 'calls',
          confidence_score: 0.95,
          weight: 2,
        },
        {
          source: 'v2:lib/a.js::runTask',
          target: 'v2:lib/shared.js::sharedContract',
          relation: 'calls',
          confidence_score: 0.85,
          weight: 1,
        },
        {
          source: 'v2:lib/b.js::helperFn',
          target: 'v2:lib/shared.js::sharedContract',
          relation: 'calls',
          confidence_score: 0.8,
          weight: 1,
        },
      ],
      community_labels: { '4': 'core-runtime' },
    };

    const graphFile = path.join(tmpDir, 'rustygraphify-out', 'graph.json');
    writeFileEnsureDir(graphFile, JSON.stringify(graphData, null, 2));

    const report1 = checkSemanticOverlap(plan, { cwd: tmpDir });
    const report2 = checkSemanticOverlap(plan, { cwd: tmpDir });

    assert.deepEqual(report1, report2);
    assert.equal(report1.schemaVersion, SCHEMA_VERSION);
    assert.equal(report1.source, 'rustygraphify');
    assert.equal(report1.writerSlicesChecked, 2);
    assert.equal(report1.truncated, false);
    assert.equal(report1.omittedCount, 0);
    assert.equal(report1.warningCount, report1.warnings.length);
    assert.equal(report1.warningCount, 3);

    // Must never leak absolute temp/home paths
    assert.equal(JSON.stringify(report1).includes(tmpDir), false);

    // Deterministic ordering: high direct-edge -> medium shared-symbol -> low shared-community
    const [directEdge, sharedSym, sharedComm] = report1.warnings;
    assert.equal(directEdge.severity, 'high');
    assert.equal(directEdge.kind, 'direct-edge');
    assert.equal(directEdge.leftSlice, 'slice-a');
    assert.equal(directEdge.rightSlice, 'slice-b');
    assert.equal(directEdge.leftPath, 'lib/a.js');
    assert.equal(directEdge.rightPath, 'lib/b.js');
    assert.equal(directEdge.relation, 'calls');
    assert.deepEqual(directEdge.symbols, ['helperFn', 'runTask']);
    assert.equal(directEdge.community, 4);
    assert.match(directEdge.advice, /slice-a/);

    assert.equal(sharedSym.severity, 'medium');
    assert.equal(sharedSym.kind, 'shared-symbol');
    assert.deepEqual(sharedSym.symbols, ['sharedContract']);

    assert.equal(sharedComm.severity, 'low');
    assert.equal(sharedComm.kind, 'shared-community');
    assert.equal(sharedComm.community, 4);
    assert.match(sharedComm.advice, /core-runtime/);

    // Reversed node/edge order in graph.json must produce identical warnings
    const reversedGraph = {
      ...graphData,
      nodes: [...graphData.nodes].reverse(),
      edges: [...graphData.edges].reverse(),
    };
    writeFileEnsureDir(graphFile, JSON.stringify(reversedGraph, null, 2));
    const reportReversed = checkSemanticOverlap(plan, { cwd: tmpDir });
    assert.deepEqual(reportReversed, report1);
  });
});

test('1b. stale rustygraphify-out/graph.json automatically falls back to fallback-ast scanner', () => {
  withTempDir((tmpDir) => {
    const graphFile = path.join(tmpDir, 'rustygraphify-out', 'graph.json');
    writeFileEnsureDir(
      graphFile,
      JSON.stringify({
        nodes: [
          { id: 'v2:lib/a.js::a', label: 'a', source_file: 'lib/a.js', community: 1 },
          { id: 'v2:lib/b.js::b', label: 'b', source_file: 'lib/b.js', community: 2 },
        ],
        edges: [],
      })
    );
    // Backdate graph.json so owned files are clearly newer (> STALE_MTIME_SKEW_MS)
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(graphFile, oldTime, oldTime);

    writeFileEnsureDir(path.join(tmpDir, 'lib', 'a.js'), "const { compute } = require('./b');\nmodule.exports = { run: compute };\n");
    writeFileEnsureDir(path.join(tmpDir, 'lib', 'b.js'), 'function compute() { return 1; }\nmodule.exports = { compute };\n');

    const plan = planFlashmob({
      name: 'stale-graph',
      host: 'claude',
      slices: [
        makeSlice('slice-a', 'implement', 'lib/a.js', true),
        makeSlice('slice-b', 'implement', 'lib/b.js', true),
      ],
    });

    const report = checkSemanticOverlap(plan, { cwd: tmpDir });
    assert.equal(report.source, 'fallback-ast');
    assert.equal(report.warningCount, 1);
    assert.equal(report.warnings[0].kind, 'direct-edge');
    assert.equal(report.warnings[0].relation, 'imports');
    assert.deepEqual(report.warnings[0].symbols, ['compute']);
  });
});

test('2. fallback parser detects JS require/import, Rust use, and SQL CREATE/ALTER TABLE coupling across disjoint writer slices', () => {
  withTempDir((tmpDir) => {
    // JS CommonJS require + ESM import
    writeFileEnsureDir(
      path.join(tmpDir, 'lib', 'a.js'),
      "const { formatOutput } = require('./b');\nmodule.exports = { run: () => formatOutput('ok') };\n"
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'lib', 'b.js'),
      'function formatOutput(v) { return String(v); }\nmodule.exports = { formatOutput };\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'src', 'app.ts'),
      "import { renderPanel } from './panel.js';\nexport function boot() { return renderPanel(); }\n"
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'src', 'panel.ts'),
      'export function renderPanel() { return "<div/>"; }\n'
    );

    // Rust `use crate::...`
    writeFileEnsureDir(
      path.join(tmpDir, 'crates', 'core', 'src', 'runner.rs'),
      'use crate::planner::{build_plan, PlanError};\npub fn execute() {}\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'crates', 'core', 'src', 'planner.rs'),
      'pub struct PlanError;\npub fn build_plan() {}\n'
    );

    // SQL migrations touching `users` table
    writeFileEnsureDir(
      path.join(tmpDir, 'db', 'migrations', '001_init.sql'),
      '-- Initial schema\nCREATE TABLE IF NOT EXISTS public.users (\n  id BIGSERIAL PRIMARY KEY\n);\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'db', 'migrations', '002_roles.sql'),
      '-- Add role column\nALTER TABLE "users" ADD COLUMN role TEXT NOT NULL DEFAULT \'member\';\n'
    );

    // Direct extractFallbackImportsAndSymbols verification
    const extracted = extractFallbackImportsAndSymbols(tmpDir, [
      'lib/a.js',
      'lib/b.js',
      'crates/core/src/runner.rs',
      'db/migrations/001_init.sql',
    ]);
    assert.equal(extracted.files.length, 4);
    const sqlMeta = extracted.files.find((f) => f.path === 'db/migrations/001_init.sql');
    assert.deepEqual(sqlMeta.tables, ['users']);

    // JS require coupling
    const jsPlan = planFlashmob({
      name: 'js-fallback',
      host: 'antigravity',
      slices: [
        makeSlice('js-a', 'implement', 'lib/a.js', true),
        makeSlice('js-b', 'implement', 'lib/b.js', true),
      ],
    });
    const jsReport = checkSemanticOverlap(jsPlan, { cwd: tmpDir });
    assert.equal(jsReport.source, 'fallback-ast');
    assert.equal(jsReport.warningCount, 1);
    assert.equal(jsReport.warnings[0].kind, 'direct-edge');
    assert.equal(jsReport.warnings[0].severity, 'high');
    assert.equal(jsReport.warnings[0].leftSlice, 'js-a');
    assert.equal(jsReport.warnings[0].rightSlice, 'js-b');
    assert.equal(jsReport.warnings[0].relation, 'imports');
    assert.deepEqual(jsReport.warnings[0].symbols, ['formatOutput']);

    // ESM import coupling (`.js` specifier resolving to `.ts` file)
    const esmPlan = planFlashmob({
      name: 'esm-fallback',
      host: 'antigravity',
      slices: [
        makeSlice('ts-app', 'implement', 'src/app.ts', true),
        makeSlice('ts-panel', 'implement', 'src/panel.ts', true),
      ],
    });
    const esmReport = checkSemanticOverlap(esmPlan, { cwd: tmpDir });
    assert.equal(esmReport.source, 'fallback-ast');
    assert.equal(esmReport.warningCount, 1);
    assert.equal(esmReport.warnings[0].kind, 'direct-edge');
    assert.equal(esmReport.warnings[0].leftSlice, 'ts-app');
    assert.equal(esmReport.warnings[0].rightSlice, 'ts-panel');
    assert.deepEqual(esmReport.warnings[0].symbols, ['renderPanel']);

    // Rust `use` coupling
    const rustPlan = planFlashmob({
      name: 'rust-fallback',
      host: 'codex',
      slices: [
        makeSlice('rust-runner', 'implement', 'crates/core/src/runner.rs', true),
        makeSlice('rust-planner', 'implement', 'crates/core/src/planner.rs', true),
      ],
    });
    const rustReport = checkSemanticOverlap(rustPlan, { cwd: tmpDir });
    assert.equal(rustReport.source, 'fallback-ast');
    assert.equal(rustReport.warningCount, 1);
    assert.equal(rustReport.warnings[0].kind, 'direct-edge');
    assert.equal(rustReport.warnings[0].leftSlice, 'rust-runner');
    assert.equal(rustReport.warnings[0].rightSlice, 'rust-planner');
    assert.equal(rustReport.warnings[0].relation, 'uses');
    assert.deepEqual(rustReport.warnings[0].symbols, ['PlanError', 'build_plan']);

    // SQL migration CREATE TABLE users / ALTER TABLE users coupling
    const sqlPlan = planFlashmob({
      name: 'sql-fallback',
      host: 'claude',
      slices: [
        makeSlice('mig-init', 'implement', 'db/migrations/001_init.sql', true),
        makeSlice('mig-roles', 'implement', 'db/migrations/002_roles.sql', true),
      ],
    });
    const sqlReport = checkSemanticOverlap(sqlPlan, { cwd: tmpDir });
    assert.equal(sqlReport.source, 'fallback-ast');
    assert.equal(sqlReport.warningCount, 1);
    assert.equal(sqlReport.warnings[0].kind, 'shared-schema-migration');
    assert.equal(sqlReport.warnings[0].severity, 'high');
    assert.equal(sqlReport.warnings[0].leftSlice, 'mig-init');
    assert.equal(sqlReport.warnings[0].rightSlice, 'mig-roles');
    assert.equal(sqlReport.warnings[0].relation, 'schema-table');
    assert.deepEqual(sqlReport.warnings[0].symbols, ['users']);
  });
});

test('3. disjoint uncoupled slices produce warningCount: 0 and zero false positives across graph, fallback, and empty modes', () => {
  withTempDir((tmpDir) => {
    // Independent JS + SQL files with comments mentioning the other slice/table (must be ignored)
    writeFileEnsureDir(
      path.join(tmpDir, 'lib', 'alpha.js'),
      "// const x = require('./beta');\nconst fs = require('node:fs');\nmodule.exports = { alpha: () => fs.constants };\n"
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'lib', 'beta.js'),
      '/* import { alpha } from "./alpha"; */\nconst path = require("node:path");\nmodule.exports = { beta: () => path.sep };\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'db', '001_orders.sql'),
      '-- ALTER TABLE invoices ADD COLUMN note TEXT;\nCREATE TABLE orders (id INT PRIMARY KEY);\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'db', '002_invoices.sql'),
      '/* CREATE TABLE orders (id INT); */\nCREATE TABLE invoices (id INT PRIMARY KEY);\n'
    );

    const fallbackPlan = planFlashmob({
      name: 'clean-slices',
      host: 'antigravity',
      slices: [
        makeSlice('alpha', 'implement', 'lib/alpha.js', true),
        makeSlice('beta', 'implement', 'lib/beta.js', true),
        makeSlice('orders-sql', 'implement', 'db/001_orders.sql', true),
        makeSlice('invoices-sql', 'implement', 'db/002_invoices.sql', true),
      ],
    });

    const fallbackReport = checkSemanticOverlap(fallbackPlan, { cwd: tmpDir });
    assert.equal(fallbackReport.source, 'fallback-ast');
    assert.equal(fallbackReport.writerSlicesChecked, 4);
    assert.equal(fallbackReport.warningCount, 0);
    assert.equal(fallbackReport.truncated, false);
    assert.equal(fallbackReport.omittedCount, 0);
    assert.deepEqual(fallbackReport.warnings, []);

    // Graph mode with distinct communities and no cross-slice edges
    const graphFile = path.join(tmpDir, 'rustygraphify-out', 'graph.json');
    writeFileEnsureDir(
      graphFile,
      JSON.stringify({
        nodes: [
          { id: 'v2:lib/alpha.js::alpha', label: 'alpha', source_file: 'lib/alpha.js', community: 1 },
          { id: 'v2:lib/beta.js::beta', label: 'beta', source_file: 'lib/beta.js', community: 2 },
        ],
        edges: [],
      })
    );
    const graphReport = checkSemanticOverlap(fallbackPlan, {
      cwd: tmpDir,
      graphPath: graphFile,
    });
    assert.equal(graphReport.source, 'rustygraphify');
    assert.equal(graphReport.warningCount, 0);
    assert.deepEqual(graphReport.warnings, []);

    // Non-existent files + no graph -> source='none', 0 warnings
    const emptyDir = path.join(tmpDir, 'empty-repo');
    fs.mkdirSync(emptyDir, { recursive: true });
    const noneReport = checkSemanticOverlap(fallbackPlan, { cwd: emptyDir });
    assert.equal(noneReport.source, 'none');
    assert.equal(noneReport.warningCount, 0);
    assert.deepEqual(noneReport.warnings, []);
  });
});

test('4. stress test (240+ warnings) enforces <= 8192 UTF-8 byte cap with accurate omittedCount while --out writes full report atomically', () => {
  withTempDir((tmpDir) => {
    // 4a. Direct capSemanticReport stress test with 250 synthetic warnings
    const syntheticWarnings = [];
    for (let i = 0; i < 250; i += 1) {
      syntheticWarnings.push({
        severity: i < 50 ? 'high' : i < 150 ? 'medium' : 'low',
        kind: i < 50 ? 'direct-edge' : i < 150 ? 'shared-symbol' : 'shared-community',
        leftSlice: 'slice-alpha',
        rightSlice: 'slice-beta',
        leftPath: `lib/alpha/file_${String(i).padStart(3, '0')}.js`,
        rightPath: `lib/beta/file_${String(i).padStart(3, '0')}.js`,
        symbols: [`sym_${i}`],
        relation: i < 50 ? 'calls' : 'references',
        community: i % 7,
        advice: `Coordinate contract between slice-alpha and slice-beta for symbol sym_${i}.`,
        _score: 250 - i,
      });
    }

    const capped = capSemanticReport({
      schemaVersion: 1,
      source: 'rustygraphify',
      writerSlicesChecked: 2,
      warningCount: syntheticWarnings.length,
      truncated: false,
      omittedCount: 0,
      warnings: syntheticWarnings,
    });

    const cappedBytes = Buffer.byteLength(JSON.stringify(capped), 'utf8');
    assert.ok(cappedBytes <= MAX_SEMANTIC_OUTPUT_BYTES, `expected <= 8192 bytes, got ${cappedBytes}`);
    assert.equal(capped.warningCount, 250);
    assert.equal(capped.truncated, true);
    assert.ok(capped.warnings.length > 0 && capped.warnings.length < 250);
    assert.equal(capped.omittedCount, 250 - capped.warnings.length);
    // High-severity warnings must sort before lower severities
    assert.equal(capped.warnings[0].severity, 'high');
    assert.equal(capped.warnings[0].kind, 'direct-edge');

    // 4b. End-to-end checkSemanticOverlap with 240+ graph edges + atomic outPath write
    const graphFile = path.join(tmpDir, 'rustygraphify-out', 'graph.json');
    writeFileEnsureDir(graphFile, JSON.stringify(makeLargeCoupledGraph(240)));

    const plan = planFlashmob({
      name: 'stress-cap',
      host: 'antigravity',
      slices: [
        makeSlice('slice-alpha', 'implement', 'lib/alpha', true),
        makeSlice('slice-beta', 'implement', 'lib/beta', true),
      ],
    });

    const outRel = path.join('.local', 'full-semantic-report.json');
    const outAbs = path.join(tmpDir, outRel);
    const compactReport = checkSemanticOverlap(plan, {
      cwd: tmpDir,
      graphPath: graphFile,
      outPath: outRel,
    });

    const compactBytes = Buffer.byteLength(JSON.stringify(compactReport), 'utf8');
    assert.ok(compactBytes <= MAX_SEMANTIC_OUTPUT_BYTES, `expected compact <= 8192 bytes, got ${compactBytes}`);
    assert.ok(compactReport.warningCount >= 240, `expected >= 240 warnings, got ${compactReport.warningCount}`);
    assert.equal(compactReport.truncated, true);
    assert.equal(compactReport.omittedCount, compactReport.warningCount - compactReport.warnings.length);
    assert.ok(compactReport.omittedCount > 0);

    // Full unpruned report written atomically to outPath with 0o600 permissions and no leftover .tmp files
    const outStat = fs.lstatSync(outAbs);
    assert.equal(outStat.isFile(), true);
    assert.equal(outStat.isSymbolicLink(), false);
    if (process.platform !== 'win32') {
      assert.equal(outStat.mode & 0o777, 0o600);
    }
    const localEntries = fs.readdirSync(path.join(tmpDir, '.local'));
    assert.deepEqual(localEntries, ['full-semantic-report.json']);

    const fullReport = JSON.parse(fs.readFileSync(outAbs, 'utf8'));
    assert.equal(fullReport.truncated, false);
    assert.equal(fullReport.omittedCount, 0);
    assert.equal(fullReport.warningCount, compactReport.warningCount);
    assert.equal(fullReport.warnings.length, compactReport.warningCount);
    assert.ok(Buffer.byteLength(JSON.stringify(fullReport), 'utf8') > MAX_SEMANTIC_OUTPUT_BYTES);
  });
});

test('5. adversarial security: symlinked graph.json, symlinked ancestor dir, oversized graph (> 8 MiB), malformed JSON, and path-traversal/symlink --out fail closed', () => {
  withTempDir((tmpDir) => {
    const outsideDir = makeTempDir('crew-semantic-outside-');
    try {
      const plan = planFlashmob({
        name: 'sec-tests',
        host: 'antigravity',
        slices: [
          makeSlice('slice-a', 'implement', 'lib/a.js', true),
          makeSlice('slice-b', 'implement', 'lib/b.js', true),
        ],
      });

      const validGraph = path.join(outsideDir, 'real-graph.json');
      writeFileEnsureDir(validGraph, JSON.stringify({ nodes: [], edges: [] }));

      // 5a. Symlinked graph.json (default location & explicit graphPath)
      const defaultGraphDir = path.join(tmpDir, 'rustygraphify-out');
      fs.mkdirSync(defaultGraphDir, { recursive: true });
      const symlinkGraph = path.join(defaultGraphDir, 'graph.json');
      fs.symlinkSync(validGraph, symlinkGraph);

      assert.throws(
        () => checkSemanticOverlap(plan, { cwd: tmpDir }),
        /Refusing symlink/
      );
      assert.throws(
        () => parseRustyGraphifyGraph(symlinkGraph, { repoRoot: tmpDir }),
        /Refusing symlink/
      );
      fs.unlinkSync(symlinkGraph);
      fs.rmdirSync(defaultGraphDir);

      // 5b. Symlinked ancestor directory (`rustygraphify-out` -> outsideDir)
      const realDir = path.join(outsideDir, 'graph-dir');
      writeFileEnsureDir(path.join(realDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [] }));
      fs.symlinkSync(realDir, defaultGraphDir);

      assert.throws(
        () => checkSemanticOverlap(plan, { cwd: tmpDir }),
        /Refusing symlink/
      );
      assert.throws(
        () => parseRustyGraphifyGraph(path.join(defaultGraphDir, 'graph.json'), { repoRoot: tmpDir }),
        /Refusing symlink/
      );
      fs.unlinkSync(defaultGraphDir);

      // 5c. Oversized graph.json (> 8 MiB)
      const oversizedPath = path.join(tmpDir, 'rustygraphify-out', 'oversized.json');
      fs.mkdirSync(path.dirname(oversizedPath), { recursive: true });
      // Write a > 8 MiB file (8 MiB + 128 bytes)
      const pad = ' '.repeat(MAX_GRAPH_BYTES + 128);
      fs.writeFileSync(oversizedPath, `{"nodes":[],"edges":[]}${pad}`, 'utf8');

      assert.throws(
        () => parseRustyGraphifyGraph(oversizedPath, { repoRoot: tmpDir }),
        /exceeds 8388608 byte limit/
      );
      assert.throws(
        () => checkSemanticOverlap(plan, { cwd: tmpDir, graphPath: oversizedPath }),
        /exceeds 8388608 byte limit/
      );
      fs.unlinkSync(oversizedPath);

      // 5d. Malformed JSON and invalid graph schemas
      const brokenJsonPath = path.join(tmpDir, 'rustygraphify-out', 'broken.json');
      writeFileEnsureDir(brokenJsonPath, '{not valid json');
      assert.throws(
        () => parseRustyGraphifyGraph(brokenJsonPath, { repoRoot: tmpDir }),
        /Invalid graph JSON/
      );

      const arrayRootPath = path.join(tmpDir, 'rustygraphify-out', 'array.json');
      writeFileEnsureDir(arrayRootPath, '[]');
      assert.throws(
        () => parseRustyGraphifyGraph(arrayRootPath, { repoRoot: tmpDir }),
        /root must be a JSON object/
      );

      const missingNodesPath = path.join(tmpDir, 'rustygraphify-out', 'no-nodes.json');
      writeFileEnsureDir(missingNodesPath, '{"edges":[]}');
      assert.throws(
        () => parseRustyGraphifyGraph(missingNodesPath, { repoRoot: tmpDir }),
        /missing nodes array/
      );

      // 5e. Path-traversal and out-of-repo `--out` targets fail closed
      const escapeTarget = path.join(outsideDir, 'escaped.json');
      for (const badOut of [
        '../escaped.json',
        'nested/../../escaped.json',
        escapeTarget,
        'bad\0name.json',
        'bad\nname.json',
      ]) {
        assert.throws(
          () => checkSemanticOverlap(plan, { cwd: tmpDir, outPath: badOut }),
          /Refusing|Invalid --out path/
        );
      }
      assert.equal(fs.existsSync(escapeTarget), false);

      // 5f. Symlinked `--out` leaf and symlinked `--out` parent directory fail closed
      const secretFile = path.join(outsideDir, 'secret.txt');
      writeFileEnsureDir(secretFile, 'do-not-overwrite');
      const symlinkOut = path.join(tmpDir, 'report-link.json');
      fs.symlinkSync(secretFile, symlinkOut);
      assert.throws(
        () => checkSemanticOverlap(plan, { cwd: tmpDir, outPath: 'report-link.json' }),
        /Refusing symlink/
      );
      assert.equal(fs.readFileSync(secretFile, 'utf8'), 'do-not-overwrite');

      const symlinkOutDir = path.join(tmpDir, 'out-dir-link');
      fs.symlinkSync(outsideDir, symlinkOutDir);
      assert.throws(
        () => checkSemanticOverlap(plan, { cwd: tmpDir, outPath: 'out-dir-link/report.json' }),
        /Refusing symlink/
      );

      // 5g. Symlinked source file inside writer slice fails closed during fallback scan
      const symSourceRepo = makeTempDir('crew-semantic-sym-src-');
      try {
        fs.mkdirSync(path.join(symSourceRepo, 'lib'), { recursive: true });
        fs.symlinkSync(secretFile, path.join(symSourceRepo, 'lib', 'a.js'));
        writeFileEnsureDir(path.join(symSourceRepo, 'lib', 'b.js'), 'module.exports = {};\n');
        assert.throws(
          () => checkSemanticOverlap(plan, { cwd: symSourceRepo }),
          /Refusing symlink/
        );
      } finally {
        fs.rmSync(symSourceRepo, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('6. CLI integration: plan --json --semantic-check and semantic-check --json preserve planFlashmob parity and <= 8 KiB cap', () => {
  withTempDir((tmpDir) => {
    writeFileEnsureDir(
      path.join(tmpDir, 'lib', 'a.js'),
      "const { compute } = require('./b');\nmodule.exports = { run: compute };\n"
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'lib', 'b.js'),
      'function compute() { return 42; }\nmodule.exports = { compute };\n'
    );

    const req = {
      name: 'cli-semantic',
      host: 'antigravity',
      slices: [
        makeSlice('slice-a', 'implement', 'lib/a.js', true),
        makeSlice('slice-b', 'implement', 'lib/b.js', true),
      ],
    };
    const corePlan = planFlashmob(req);

    // 6a. `plan --json` without `--semantic-check` remains 100% parity-identical to planFlashmob
    const plainRes = runCli(['plan', '--json', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
    });
    assert.equal(plainRes.ok, true);
    const plainParsed = JSON.parse(plainRes.stdout);
    assert.deepEqual(plainParsed, corePlan);
    assert.equal(Object.prototype.hasOwnProperty.call(plainParsed, 'semanticWarnings'), false);

    // 6b. `plan --json --semantic-check --cwd <tmpDir>` preserves all core fields and attaches semanticWarnings
    const planRes = runCli(['plan', '--json', '--semantic-check', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
    });
    assert.equal(planRes.ok, true);
    const planParsed = JSON.parse(planRes.stdout);
    const { semanticWarnings, ...planWithoutSemantic } = planParsed;
    assert.deepEqual(planWithoutSemantic, corePlan);
    assert.equal(semanticWarnings.schemaVersion, SCHEMA_VERSION);
    assert.equal(semanticWarnings.source, 'fallback-ast');
    assert.equal(semanticWarnings.writerSlicesChecked, 2);
    assert.equal(semanticWarnings.warningCount, 1);
    assert.equal(semanticWarnings.warnings[0].kind, 'direct-edge');
    assert.ok(Buffer.byteLength(JSON.stringify(semanticWarnings), 'utf8') <= MAX_SEMANTIC_OUTPUT_BYTES);

    // Human output includes concise Semantic Warnings section
    const humanRes = runCli(['plan', '--semantic-check', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
    });
    assert.equal(humanRes.ok, true);
    assert.match(humanRes.stdout, /Semantic Warnings:/);
    assert.match(humanRes.stdout, /@slice-a \(lib\/a\.js\) -> @slice-b \(lib\/b\.js\)/);

    // `--out` without `--semantic-check` or `--graph` fails closed
    assert.throws(
      () =>
        runCli(['plan', '--json', '--cwd', tmpDir, '--out', '.local/out.json'], {
          readStdin: () => JSON.stringify(req),
        }),
      /--out for plan requires --semantic-check or --graph/
    );

    // 6c. `semantic-check --json --cwd <tmpDir>` accepts both FlashmobRequest and validated plan
    const checkFromReq = runCli(['semantic-check', '--json', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
    });
    assert.equal(checkFromReq.ok, true);
    assert.ok(Buffer.byteLength(checkFromReq.stdout, 'utf8') <= MAX_SEMANTIC_OUTPUT_BYTES);
    const reqReport = JSON.parse(checkFromReq.stdout);
    assert.deepEqual(reqReport, semanticWarnings);

    const checkFromPlan = runCli(['mob', 'semantic-check', '--json', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(corePlan),
    });
    assert.equal(checkFromPlan.ok, true);
    assert.deepEqual(JSON.parse(checkFromPlan.stdout), semanticWarnings);

    // 6d. CLI stress test: `semantic-check --json --graph ... --out ...` keeps stdout <= 8192 bytes while writing full report
    const stressGraphPath = path.join(tmpDir, 'rustygraphify-out', 'stress.json');
    writeFileEnsureDir(stressGraphPath, JSON.stringify(makeLargeCoupledGraph(220)));
    const stressPlan = planFlashmob({
      name: 'cli-stress',
      host: 'antigravity',
      slices: [
        makeSlice('slice-alpha', 'implement', 'lib/alpha', true),
        makeSlice('slice-beta', 'implement', 'lib/beta', true),
      ],
    });
    const cliStressRes = runCli(
      [
        'semantic-check',
        '--json',
        '--cwd',
        tmpDir,
        '--graph',
        stressGraphPath,
        '--out',
        '.local/cli-full.json',
      ],
      { readStdin: () => JSON.stringify(stressPlan) }
    );
    assert.equal(cliStressRes.ok, true);
    assert.ok(
      Buffer.byteLength(cliStressRes.stdout, 'utf8') <= MAX_SEMANTIC_OUTPUT_BYTES,
      `expected CLI stdout <= 8192 bytes, got ${Buffer.byteLength(cliStressRes.stdout, 'utf8')}`
    );
    const cliStressData = JSON.parse(cliStressRes.stdout);
    assert.equal(cliStressData.truncated, true);
    assert.ok(cliStressData.warningCount >= 220);
    assert.equal(cliStressData.omittedCount, cliStressData.warningCount - cliStressData.warnings.length);

    const cliFullFile = JSON.parse(fs.readFileSync(path.join(tmpDir, '.local', 'cli-full.json'), 'utf8'));
    assert.equal(cliFullFile.truncated, false);
    assert.equal(cliFullFile.warnings.length, cliStressData.warningCount);

    // 6e. CLI fail-closed validation on bad stdin / oversized stdin / path traversal --out
    assert.throws(
      () =>
        runCli(['semantic-check', '--json', '--cwd', tmpDir], {
          readStdin: () => JSON.stringify({ members: corePlan.members, slices: req.slices }),
        }),
      /not both/
    );
    assert.throws(
      () =>
        runCli(['semantic-check', '--json', '--cwd', tmpDir], {
          readStdin: () => 'x'.repeat(MAX_STDIN_BYTES + 1),
        }),
      /exceeds .* byte limit/
    );
    assert.throws(
      () =>
        runCli(['semantic-check', '--json', '--cwd', tmpDir, '--out', '../escape.json'], {
          readStdin: () => JSON.stringify(corePlan),
        }),
      /Refusing path traversal/
    );
  });
});
