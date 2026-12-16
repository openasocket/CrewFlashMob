'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  collectFlashmobRequestPersonas,
  collectFlashmobRequestSkills,
  planFlashmob,
} = require('../lib/flashmob');
const { resolvePersonaSkillPaths, resolvePersonaPluginDirs } = require('../lib/crew-infra');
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
    const hermeticEnv = { HOME: tmpDir, USERPROFILE: tmpDir };
    const envSkillPaths = resolvePersonaSkillPaths(
      process.env,
      req.host,
      collectFlashmobRequestSkills(req)
    );
    const envPluginDirs = resolvePersonaPluginDirs(
      process.env,
      req.host,
      collectFlashmobRequestPersonas(req)
    );
    const expectedEnvPlan = planFlashmob(req, { skillPaths: envSkillPaths, pluginDirs: envPluginDirs });

    // 6a. `plan --json` without `--semantic-check` remains 100% parity-identical to planFlashmob
    const hermeticPlainRes = runCli(['plan', '--json', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
      env: hermeticEnv,
    });
    assert.equal(hermeticPlainRes.ok, true);
    assert.deepEqual(JSON.parse(hermeticPlainRes.stdout), corePlan);

    const isolatedEnv = { ...process.env, CREW_CONFIG_DIR: path.join(tmpDir, '.crew-config') };

    const plainRes = runCli(['plan', '--json', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
      env: isolatedEnv,
    });
    assert.equal(plainRes.ok, true);
    const plainParsed = JSON.parse(plainRes.stdout);
    assert.deepEqual(plainParsed, expectedEnvPlan);
    assert.equal(Object.prototype.hasOwnProperty.call(plainParsed, 'semanticWarnings'), false);

    // 6b. `plan --json --semantic-check --cwd <tmpDir>` preserves all core fields and attaches semanticWarnings
    const planRes = runCli(['plan', '--json', '--semantic-check', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
      env: isolatedEnv,
    });
    assert.equal(planRes.ok, true);
    const planParsed = JSON.parse(planRes.stdout);
    const { semanticWarnings, ...planWithoutSemantic } = planParsed;
    assert.deepEqual(planWithoutSemantic, expectedEnvPlan);
    assert.equal(semanticWarnings.schemaVersion, SCHEMA_VERSION);
    assert.equal(semanticWarnings.source, 'fallback-ast');
    assert.equal(semanticWarnings.writerSlicesChecked, 2);
    assert.equal(semanticWarnings.warningCount, 1);
    assert.equal(semanticWarnings.warnings[0].kind, 'direct-edge');
    assert.ok(Buffer.byteLength(JSON.stringify(semanticWarnings), 'utf8') <= MAX_SEMANTIC_OUTPUT_BYTES);

    // Human output includes concise Semantic Warnings section
    const humanRes = runCli(['plan', '--semantic-check', '--cwd', tmpDir], {
      readStdin: () => JSON.stringify(req),
      env: isolatedEnv,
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

test('7. red-team & code-review regressions: ReDoS, Python/Rust edge cases, false-positive guard, symlink .. bypass, path leak, and strict cap', () => {
  withTempDir((tmpDir) => {
    // 7a. Adversarial ReDoS payloads across JS, Rust, Python, Prisma complete linearly (< 500ms)
    writeFileEnsureDir(
      path.join(tmpDir, 'redos', 'a.js'),
      `import${' '.repeat(40000)}from\n${'\n'.repeat(60000)}`
    );
    writeFileEnsureDir(path.join(tmpDir, 'redos', 'b.rs'), `${'\n'.repeat(60000)}${'r##""'.repeat(10000)}`);
    writeFileEnsureDir(path.join(tmpDir, 'redos', 'c.py'), `from ${'.'.repeat(40000)} x\n`);
    writeFileEnsureDir(path.join(tmpDir, 'redos', 'd.prisma'), '\n'.repeat(60000));
    const t0 = Date.now();
    const scanRes = extractFallbackImportsAndSymbols(tmpDir, ['redos']);
    const elapsedMs = Date.now() - t0;
    assert.equal(scanRes.files.length, 4);
    assert.ok(elapsedMs < 500, `expected ReDoS regression scan < 500ms, took ${elapsedMs}ms`);

    // 7b. Python fallback detects relative `from .helper import` and `import pkg.shared`
    writeFileEnsureDir(
      path.join(tmpDir, 'pypkg', 'service.py'),
      'from .helper import compute_score\nimport pypkg.models as models\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'pypkg', 'helper.py'),
      'def compute_score(x):\n    return x + 1\n'
    );
    const pyPlan = planFlashmob({
      name: 'py-fallback-test',
      host: 'antigravity',
      slices: [
        makeSlice('py-service', 'implement', 'pypkg/service.py'),
        makeSlice('py-helper', 'implement', 'pypkg/helper.py'),
      ],
    });
    const pyReport = checkSemanticOverlap(pyPlan, { cwd: tmpDir });
    assert.equal(pyReport.source, 'fallback-ast');
    assert.ok(
      pyReport.warnings.some(
        (w) =>
          w.kind === 'direct-edge' &&
          w.leftSlice === 'py-service' &&
          w.rightSlice === 'py-helper' &&
          w.symbols.includes('compute_score')
      ),
      'expected Python relative import direct-edge warning'
    );

    // 7c. Rust lifetimes ('static, 'a) do not disable // comments, and `use super::` resolves from non-mod.rs files
    writeFileEnsureDir(
      path.join(tmpDir, 'crates', 'demo', 'src', 'alpha.rs'),
      [
        "pub const TAG: &'static str = \"v1\";",
        '// use crate::ghost::NeverImported;',
        'use super::beta::run_beta;',
        'pub fn run_alpha() { run_beta(); }',
      ].join('\n')
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'crates', 'demo', 'src', 'beta.rs'),
      'pub fn run_beta() {}\n'
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'crates', 'demo', 'src', 'ghost.rs'),
      'pub struct NeverImported;\n'
    );
    const rustPlan = planFlashmob({
      name: 'rust-super-lifetime-test',
      host: 'antigravity',
      slices: [
        makeSlice('rs-alpha', 'implement', 'crates/demo/src/alpha.rs'),
        makeSlice('rs-beta', 'implement', 'crates/demo/src/beta.rs'),
        makeSlice('rs-ghost', 'implement', 'crates/demo/src/ghost.rs'),
      ],
    });
    const rustReport = checkSemanticOverlap(rustPlan, { cwd: tmpDir });
    assert.equal(rustReport.source, 'fallback-ast');
    assert.ok(
      rustReport.warnings.some(
        (w) => w.kind === 'direct-edge' && w.leftSlice === 'rs-alpha' && w.rightSlice === 'rs-beta'
      ),
      'expected Rust `use super::beta` from src/alpha.rs to resolve to src/beta.rs'
    );
    assert.ok(
      !rustReport.warnings.some((w) => w.rightSlice === 'rs-ghost' || w.leftSlice === 'rs-ghost'),
      'commented-out `// use crate::ghost` after odd lifetime must not emit false positive'
    );

    // 7d. Extensionless JS import `./utils` does NOT falsely match unrelated sibling `src/utils/other.js`
    writeFileEnsureDir(
      path.join(tmpDir, 'src', 'app.js'),
      "import { format } from './utils';\nexport const out = format();\n"
    );
    writeFileEnsureDir(
      path.join(tmpDir, 'src', 'utils', 'other.js'),
      'export function unrelated() { return 42; }\n'
    );
    const noFalsePosPlan = planFlashmob({
      name: 'js-no-parent-inversion',
      host: 'antigravity',
      slices: [
        makeSlice('app-slice', 'implement', 'src/app.js'),
        makeSlice('other-slice', 'implement', 'src/utils/other.js'),
      ],
    });
    const noFalsePosReport = checkSemanticOverlap(noFalsePosPlan, { cwd: tmpDir });
    assert.equal(noFalsePosReport.warningCount, 0);

    // 7e. Relative `--graph symlinkDir/../graph.json` and symlinked repoRoot with external graphPath fail closed
    const realGraphPath = path.join(tmpDir, 'real-graph.json');
    const graphPayload = {
      nodes: [
        {
          id: 'v2:lib/a.js::fnA',
          label: '/var/private/path/leak.js',
          source_file: 'lib/a.js',
          community: 2,
        },
        {
          id: 'v2:lib/b.js::fnB',
          label: 'fnB',
          source_file: 'lib/b.js',
          community: 2,
        },
        {
          id: 'v2:lib/shared.js::SharedHelper',
          label: 'SharedHelper',
          source_file: 'lib/shared.js',
          community: 3,
        },
      ],
      edges: [
        { source: 'v2:lib/a.js::fnA', target: 'v2:lib/shared.js::SharedHelper', relation: 'calls', confidence_score: 0.9, weight: 1 },
        { source: 'v2:lib/b.js::fnB', target: 'v2:lib/shared.js::SharedHelper', relation: 'references', confidence_score: 0.9, weight: 1 },
      ],
    };
    writeFileEnsureDir(realGraphPath, JSON.stringify(graphPayload));
    const linkDir = path.join(tmpDir, 'sym-dir');
    fs.symlinkSync(tmpDir, linkDir);

    const abPlan = planFlashmob({
      name: 'sym-and-order-test',
      host: 'antigravity',
      slices: [
        makeSlice('slice-a', 'implement', 'lib/a.js'),
        makeSlice('slice-b', 'implement', 'lib/b.js'),
      ],
    });
    assert.throws(
      () => checkSemanticOverlap(abPlan, { cwd: tmpDir, graphPath: 'sym-dir/../real-graph.json' }),
      /symlink/i
    );
    assert.throws(
      () => checkSemanticOverlap(abPlan, { cwd: linkDir, graphPath: realGraphPath }),
      /symlink/i
    );

    // 7f. Path-like node.label never leaks into symbols/advice, and reversed edges yield identical output
    const reportForward = checkSemanticOverlap(abPlan, { cwd: tmpDir, graphPath: realGraphPath });
    assert.ok(!JSON.stringify(reportForward).includes('/var/private/path'));
    const reversedGraphPath = path.join(tmpDir, 'reversed-graph.json');
    writeFileEnsureDir(
      reversedGraphPath,
      JSON.stringify({ ...graphPayload, edges: [...graphPayload.edges].reverse() })
    );
    const reportReversed = checkSemanticOverlap(abPlan, { cwd: tmpDir, graphPath: reversedGraphPath });
    assert.equal(JSON.stringify(reportForward), JSON.stringify(reportReversed));

    // 7g. Strict maxBytes enforcement: small maxBytes that cannot fit empty envelope fails closed; oversized fields are bounded
    assert.throws(
      () =>
        capSemanticReport(
          { schemaVersion: 1, source: 'rustygraphify', writerSlicesChecked: 2, warnings: [] },
          128
        ),
      /too small to fit empty semantic report envelope/
    );
    assert.throws(
      () => checkSemanticOverlap(abPlan, { cwd: tmpDir, maxBytes: 10 }),
      /Invalid maxBytes/
    );
    const boundedReport = capSemanticReport(
      {
        schemaVersion: 1,
        source: 'x'.repeat(20000),
        writerSlicesChecked: 2,
        warnings: [
          {
            severity: 'high',
            kind: 'direct-edge',
            leftSlice: 'a'.repeat(5000),
            rightSlice: 'b'.repeat(5000),
            leftPath: 'p/'.repeat(5000),
            rightPath: 'q/'.repeat(5000),
            symbols: ['s'.repeat(5000)],
            relation: 'r'.repeat(5000),
            community: 'c'.repeat(5000),
            advice: 'm'.repeat(5000),
          },
        ],
      },
      MAX_SEMANTIC_OUTPUT_BYTES
    );
    assert.equal(boundedReport.source, 'none');
    assert.equal(boundedReport.warnings.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(boundedReport), 'utf8') <= MAX_SEMANTIC_OUTPUT_BYTES);
    assert.ok(boundedReport.warnings[0].symbols[0].length <= 80);
  });
});

test('8. propeller-graph (.propellerhead-graph/graph.json) takes priority over rustygraphify and parses from/to edges', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-pg-overlap-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src', 'billing'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'auth', 'session.go'), 'package auth\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'billing', 'invoice.go'), 'package billing\n', 'utf8');

    // Seed both rustygraphify-out/graph.json AND .propellerhead-graph/graph.json
    fs.mkdirSync(path.join(tmpDir, 'rustygraphify-out'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'rustygraphify-out', 'graph.json'),
      JSON.stringify({ nodes: [], edges: [] }),
      'utf8'
    );

    fs.mkdirSync(path.join(tmpDir, '.propellerhead-graph'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.propellerhead-graph', 'graph.json'),
      JSON.stringify({
        schema: 'propellerhead.code-graph.v1',
        nodes: [
          { id: 'src/auth/session.go', file: 'src/auth/session.go', language: 'go', fan_in: 4, fan_out: 1 },
          { id: 'src/billing/invoice.go', file: 'src/billing/invoice.go', language: 'go', fan_in: 1, fan_out: 2 },
        ],
        edges: [
          { from: 'src/billing/invoice.go', to: 'src/auth/session.go', relation: 'imports', weight: 2 },
        ],
      }),
      'utf8'
    );

    const plan = planFlashmob({
      name: 'pg-coupling-check',
      host: 'claude',
      slices: [
        { id: 'auth-work', lane: 'implement', summary: 'Update session.go', owns: ['src/auth'], writes: true, doneWhen: 'pass' },
        { id: 'billing-work', lane: 'implement', summary: 'Update invoice.go', owns: ['src/billing'], writes: true, doneWhen: 'pass' },
      ],
    });

    const report = checkSemanticOverlap(plan, { cwd: tmpDir });
    assert.equal(report.source, 'propeller-graph');
    assert.equal(report.warningCount, 1);
    assert.equal(report.warnings[0].kind, 'direct-edge');
    assert.equal(report.warnings[0].severity, 'high');
    assert.equal(report.warnings[0].relation, 'imports');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
