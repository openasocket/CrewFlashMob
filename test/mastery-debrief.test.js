'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEBRIEF_SCHEMA,
  MAX_DEBRIEF_OUTPUT_BYTES,
  buildMasteryDebrief,
  renderDebriefMarkdown,
  renderDebriefStandaloneHtml,
  archiveMasteryDebrief,
  capDebriefCliOutput,
} = require('../lib/mastery-debrief');
const { appendBoardPost } = require('../lib/flashmob');
const { renderExecutiveHtmlReport, renderExecutiveMarkdownReport } = require('../lib/report-visuals');
const { aggregateCrewReport } = require('../lib/report-aggregate');
const { runCli } = require('../bin/crew-flashmob');

function buildSampleBoard() {
  let board = '';
  board = appendBoardPost(
    board,
    'auth-hardening',
    1,
    'infrasmith',
    'coordinator',
    'DECISION | title=Disable Global Persona Plugins & Wire 1 Shared JIT Dispatcher | domain=architecture | chosen=Set enabledPlugins:false and route /commands through 1 shared JIT dispatcher | rejected=Mutating cached plugin manifests in place | pros=Zero 16x hook storm; preserves TinFoil read-only verifier fence | cons=Requires mirroring 16 primary /command skills | invariant=Keep inactive capabilities in standby and enforce verifier fences at the harness boundary | location=scripts/managed-personas-mode.js'
  );
  board = appendBoardPost(
    board,
    'auth-hardening',
    2,
    'edgelord',
    'neckbeard',
    '[CREW-PUSHBACK] title=Symlink Ancestor Check Missing on Config Write | domain=security | location=lib/config.js:42 | fix=Use lstatSync on every ancestor and writeAtomicNoFollow | rejected=fs.statSync followed symlinks outside repo'
  );
  board = appendBoardPost(
    board,
    'auth-hardening',
    3,
    'rainmaker',
    'coordinator',
    'CUTLINE | title=Defer Cloud Sync Until v2 | kept=Local SQLite & JSONL archive ($0.00 offline) | cut=Multi-region cloud sync daemon | invariant=Ship the 20% core that solves 80% of user pain first'
  );
  board = appendBoardPost(
    board,
    'auth-hardening',
    4,
    'tinfoil',
    'coordinator',
    'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Shell Command Injection in Export Wrapper | location=lib/export.js:19 | evidence=execSync interpolated user filename directly into bash string | recommendation=Use spawnSync with argv array and shell: false'
  );
  return board;
}

test('buildMasteryDebrief extracts decisions, pushbacks, cutlines, findings, and plan slices into crew.debrief.v1 schema', () => {
  const boardText = buildSampleBoard();
  const plan = {
    name: 'auth-hardening',
    host: 'claude',
    members: [
      { handle: 'config-guard', kind: 'worker', personaId: 'neckbeard', owns: ['lib/config.js'], summary: 'Harden symlink config writes', doneWhen: 'lstatSync passes' },
      { handle: 'cli-export', kind: 'worker', personaId: 'infrasmith', owns: ['lib/export.js'], summary: 'Eliminate shell interpolation', doneWhen: 'shell:false verified' },
      { handle: 'security-checker', kind: 'checker', personaId: 'edgelord', owns: ['lib/config.js', 'lib/export.js'] },
    ],
  };

  const debrief = buildMasteryDebrief({
    boardText,
    plan,
    slug: 'auth-hardening',
    project: 'acme-service',
    kind: 'build',
    harness: 'claude',
  });

  assert.equal(debrief.schema, DEBRIEF_SCHEMA);
  assert.equal(debrief.schemaVersion, 1);
  assert.equal(debrief.slug, 'auth-hardening');
  assert.equal(debrief.project, 'acme-service');
  assert.equal(debrief.sourceMode, 'deterministic');
  assert.ok(debrief.summary.decisionsCount >= 2);
  assert.equal(debrief.summary.pushbacksCount, 1);
  assert.equal(debrief.summary.cutlinesCount, 1);
  assert.equal(debrief.summary.findingsCount, 1);
  assert.ok(debrief.summary.conceptsCovered.includes('symlink-safety'));
  assert.ok(debrief.summary.conceptsCovered.includes('auth-injection'));

  for (const card of debrief.cards) {
    assert.ok(card.id && card.title && card.chosen && card.invariant);
    assert.ok(card.tiers.foundations.why && card.tiers.foundations.analogy);
    assert.ok(Array.isArray(card.tiers.foundations.glossary) && card.tiers.foundations.glossary.length > 0);
    assert.ok(card.tiers.practitioner.why && card.tiers.practitioner.tradeoffs && card.tiers.practitioner.whenToChooseAlternative);
    assert.ok(card.tiers.principal.failureModel && Array.isArray(card.tiers.principal.edgeCases));
    assert.ok(card.validationTether.question && card.validationTether.answer);
  }

  // All 3 depth renderers produce distinct tailored views
  const mdFound = renderDebriefMarkdown(debrief, { depth: 'foundations' });
  const mdPract = renderDebriefMarkdown(debrief, { depth: 'practitioner' });
  const mdPrinc = renderDebriefMarkdown(debrief, { depth: 'principal' });
  assert.match(mdFound, /\*\*Analogy:\*\*/);
  assert.match(mdFound, /\*\*Key Terms:\*\*/);
  assert.match(mdPract, /\*\*When to Choose the Alternative:\*\*/);
  assert.match(mdPrinc, /\*\*Failure Model:\*\*/);

  const html = renderDebriefStandaloneHtml(debrief, { theme: 'dark' });
  assert.match(html, /Why &amp; Learn — Mastery Debrief/);
  assert.match(html, /data-set-depth="foundations"/);
  assert.match(html, /data-set-depth="practitioner"/);
  assert.match(html, /data-set-depth="principal"/);
  assert.match(html, /Validation Tether Check/);
});

test('renderExecutiveHtmlReport and renderExecutiveMarkdownReport embed Why & Learn above Audit Coverage & Confidence', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-debrief-vis-'));
  try {
    const boardPath = path.join(tmp, 'board.md');
    fs.writeFileSync(boardPath, buildSampleBoard(), 'utf8');
    const report = aggregateCrewReport({
      boards: [boardPath],
      cwd: tmp,
      title: 'Acme Security Audit',
      target: 'acme-service',
    });
    report.coverage = {
      available: true,
      totalFiles: 20,
      fullReadFiles: 20,
      fileCoveragePct: 100,
      totalBytes: 50000,
      fullReadBytes: 50000,
      byteCoveragePct: 100,
      trustBoundaryTotal: 4,
      trustBoundaryRead: 4,
      byAgent: [],
    };

    const html = renderExecutiveHtmlReport(report, { theme: 'dark' });
    const debriefIdx = html.indexOf('Why &amp; Learn — Mastery Debrief');
    const covIdx = html.indexOf('Audit Coverage &amp; Confidence');
    assert.ok(debriefIdx > 0, 'HTML report must include Why & Learn Mastery Debrief');
    assert.ok(covIdx > debriefIdx, 'Audit Coverage & Confidence must remain below Mastery Debrief at bottom');

    const md = renderExecutiveMarkdownReport(report);
    const mdDebriefIdx = md.indexOf('Crew Mastery Debrief');
    const mdCovIdx = md.indexOf('## Audit Coverage & Confidence');
    assert.ok(mdDebriefIdx > 0, 'Markdown report must include Mastery Debrief');
    assert.ok(mdCovIdx > mdDebriefIdx, 'Markdown Audit Coverage must remain below Mastery Debrief');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('archiveMasteryDebrief, CLI crew-flashmob debrief, <= 8 KiB cap, and symlink fail-closed work end-to-end', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-debrief-cli-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const crewCfg = path.join(tmp, 'crew-cfg');
    const runDir = path.join(repoDir, '.crew', 'flashmob', 'auth-hardening');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'board.md'), buildSampleBoard(), 'utf8');

    const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: crewCfg };
    const outHtml = path.join(repoDir, 'debrief.html');

    const cliJson = runCli(
      ['debrief', '--run', 'auth-hardening', '--depth', 'foundations', '--out', 'debrief.html', '--json'],
      { cwd: repoDir, env }
    );
    assert.equal(cliJson.ok, true);
    assert.ok(Buffer.byteLength(cliJson.stdout, 'utf8') <= MAX_DEBRIEF_OUTPUT_BYTES, 'CLI --json must stay <= 8 KiB');
    const parsed = JSON.parse(cliJson.stdout);
    assert.equal(parsed.schema, DEBRIEF_SCHEMA);
    assert.equal(parsed.archived, true);
    assert.ok(fs.existsSync(outHtml), 'HTML debrief must be written to --out');

    // Archived crew.debrief.v1 JSON & index.jsonl exist for Crew Desktop ingestion
    const debriefsDir = path.join(crewCfg, 'telemetry', 'debriefs');
    const indexPath = path.join(debriefsDir, 'index.jsonl');
    assert.ok(fs.existsSync(indexPath));
    const indexLines = fs.readFileSync(indexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(indexLines.length, 1);
    assert.equal(indexLines[0].schema, DEBRIEF_SCHEMA);
    assert.ok(fs.existsSync(path.join(debriefsDir, indexLines[0].file)));

    // Stress cap with 24 rich cards stays strictly <= 8192 bytes
    const huge = buildMasteryDebrief({
      slug: 'mega-run',
      project: 'mega-repo',
      report: {
        findings: Array.from({ length: 24 }, (_, i) => ({
          severity: 'high',
          bucket: 'security',
          title: `Finding ${i + 1}: Unbounded symlink traversal and shell injection across module ${i}`,
          location: `src/module-${i}/handler.js:${i + 10}`,
          evidence: 'Detailed adversarial proof demonstrating unsafe command execution and path escape '.repeat(4),
          recommendation: 'Replace with spawnSync shell:false and lstatSync ancestor verification '.repeat(3),
        })),
      },
    });
    const capped = capDebriefCliOutput(huge, MAX_DEBRIEF_OUTPUT_BYTES);
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_DEBRIEF_OUTPUT_BYTES);
    assert.equal(capped.truncated, true);

    // Symlink fail-closed on archive index.jsonl
    const evilTarget = path.join(tmp, 'evil.jsonl');
    fs.writeFileSync(evilTarget, '', 'utf8');
    fs.unlinkSync(indexPath);
    fs.symlinkSync(evilTarget, indexPath);
    assert.throws(() => archiveMasteryDebrief(huge, { env }), /symlink/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
