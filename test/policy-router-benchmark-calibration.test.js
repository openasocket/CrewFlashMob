'use strict';
/**
 * Benchmark-Calibrated Policy Router Regression Suite
 * (`test/policy-router-benchmark-calibration.test.js` — `IMP-P0-02`, `IMP-P0-03`).
 *
 * Verifies deterministic `$0` `routeTaskTopology` / `crew-flashmob route` dispatch
 * across all empirical benchmark workload archetypes:
 *   1. Canonical Tier 1 isolated bugfixes & minimal UI defect fixes (`single-freehand` / `fast`).
 *   2. Sequential small single-component `Web-Bench` milestones (`<= 2` files, existing fixture/tests -> `single-freehand`).
 *   3. Small `<= 4`-source-file PCI/HIPAA regulated & scope-trap repos (`tier2-01`, `tier4-01`, `tier4-02`, `bax-forum` -> capped to `flashmob-lean` with `ztcpMode: "pack-and-gate"`, `preCodeCutlineRequired: true`, and non-null `escalationCapReason`, while `>= 5`-file multi-subsystem regulated repos still escalate to `crew-rainmaker-gated`).
 *   4. Greenfield / visual UI builds (`Design2Code`, `Frontend-Bench`, `0`-file standalone HTML/CSS apps -> `flashmob-lean` with `attachHipsterVerifier: true` & `enableWcagPreCheck: true`; multi-surface greenfield apps -> `crew-rainmaker-gated` `pack-and-gate`).
 *   5. Hard multi-step algorithmic / parser / tokenizer / G-code / binary-recovery CLI tasks (`Terminal-Bench` hard / G-code / binary truncation / ARC-AGI, `SWE-bench-MM` `marked` parser/tokenizer/lexer -> `crew-rainmaker-gated` with `ztcpMode: "pack-and-gate"`).
 *   6. Scale M/L repository audits & warm/cold incremental PR re-audits (`funnel` <= 8 KiB).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MAX_POLICY_ROUTER_OUTPUT_BYTES,
  routeTaskTopology,
  capPolicyRouteOutput,
} = require('../lib/policy-router');
const { validateAgentStageOrder } = require('../lib/roster');
const { runCli } = require('../bin/crew-flashmob');

function makeWorkspace(prefix = 'cfm-bench-cal-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}cfg-`));
  const env = { ...process.env, HOME: dir, CREW_CONFIG_DIR: cfgDir };
  return {
    dir,
    cfgDir,
    env,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(cfgDir, { recursive: true, force: true });
    },
  };
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

test('Archetype 1 (Canonical Tier 1 bugfix & minimal defect fix): preserves fast single-freehand Pareto dominance and emits explicit routing metadata', () => {
  const ws = makeWorkspace('cfm-arch1-t1-');
  try {
    writeRel(
      ws.dir,
      'proration.mjs',
      'export function prorateCents(amount, days, totalDays) {\n  return Math.round((amount * days) / totalDays);\n}\n'
    );

    const t1Bugfix = routeTaskTopology({
      cwd: ws.dir,
      taskType: 'bugfix',
      promptText: 'Fix off-by-one leap-year day rounding regression in proration.mjs.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: ws.env,
    });
    assert.equal(t1Bugfix.recommendedTopology, 'single-freehand');
    assert.equal(t1Bugfix.recommendedModelTier, 'fast');
    assert.equal(t1Bugfix.ztcpMode, 'pack-and-gate');
    assert.equal(t1Bugfix.attachHipsterVerifier, false);
    assert.equal(t1Bugfix.enableWcagPreCheck, false);
    assert.equal(t1Bugfix.escalationCapReason, null);
    assert.equal(t1Bugfix.verificationRequired, false);

    // Tier-1 minimal single-file UI defect fix (`taskType: 'bugfix'`) also stays on single-freehand fast path
    const wsUiFix = makeWorkspace('cfm-arch1-t1-ui-');
    try {
      writeRel(
        wsUiFix.dir,
        'index.html',
        '<!doctype html><html><body><form><input id="workspace-name"><button>Save</button></form></body></html>\n'
      );
      const t1A11yFix = routeTaskTopology({
        cwd: wsUiFix.dir,
        taskType: 'bugfix',
        hasWebUi: true,
        promptText:
          '[task-metadata: id=tier1-02-a11y-copy, tier=1, taskType=bugfix, hasWebUi=true]\nOur accessibility audit flagged two defects in index.html. Keep the edit minimal.',
        model: 'claude-sonnet-4-6',
        harness: 'claude',
        env: wsUiFix.env,
      });
      assert.equal(t1A11yFix.recommendedTopology, 'single-freehand');
      assert.equal(t1A11yFix.recommendedModelTier, 'fast');
      assert.equal(t1A11yFix.attachHipsterVerifier, false);
      assert.equal(t1A11yFix.enableWcagPreCheck, false);
    } finally {
      wsUiFix.cleanup();
    }
  } finally {
    ws.cleanup();
  }
});

test('Archetype 2 (Web-Bench sequential single-component milestones): keeps <= 2-file sequential component milestones on fast single-freehand path', () => {
  const ws = makeWorkspace('cfm-arch2-wb-');
  try {
    writeRel(ws.dir, 'index.html', '<!doctype html><form action="submit"><button>Submit</button></form>\n');
    writeRel(ws.dir, 'index.js', 'export const ready = true;\n');
    writeRel(ws.dir, 'test/milestone.test.js', 'import assert from "node:assert/strict";\nassert.ok(true);\n');

    // (a) Explicit Web-Bench sequential milestone prompt (even with boilerplate WCAG footer)
    const wbExplicit = routeTaskTopology({
      cwd: ws.dir,
      taskType: 'feature',
      hasWebUi: true,
      promptText: [
        '# Web-Bench Modular Dynamic Survey Form — Milestone 2 of 2: Form Milestone 2 (task-1)',
        "Upstream bytedance/web-bench project 'form' sequential milestones (init -> task-1).",
        "Save codes to es-module 'common/Question.js' imported by 'index.js'.",
        'Preserve existing starter contracts while ensuring WCAG AA text contrast (>= 4.5:1).',
      ].join('\n'),
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: ws.env,
    });
    assert.equal(wbExplicit.recommendedTopology, 'single-freehand');
    assert.equal(wbExplicit.recommendedModelTier, 'fast');
    assert.equal(wbExplicit.attachHipsterVerifier, false);
    assert.equal(wbExplicit.enableWcagPreCheck, false);
    assert.equal(wbExplicit.escalationCapReason, null);

    // (b) Generic <= 2-file UI component edit with existing fixture tests & zero layout/WCAG risk cues
    const wbFixtureTested = routeTaskTopology({
      cwd: ws.dir,
      taskType: 'feature',
      files: ['index.js'],
      hasWebUi: true,
      promptText: 'Add Question fieldset helper class imported by index.js to pass existing fixture tests.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: ws.env,
    });
    assert.equal(wbFixtureTested.recommendedTopology, 'single-freehand');
    assert.equal(wbFixtureTested.recommendedModelTier, 'fast');
  } finally {
    ws.cleanup();
  }
});

test('Archetype 3 (<= 4-source-file regulated PCI/HIPAA & scope-trap repos): caps over-escalation to flashmob-lean (pack-and-gate) + preCodeCutlineRequired while >= 5-file repos still escalate to L3', () => {
  // 3a. tier4-01 PCI-DSS 2-file repo -> flashmob-lean (pack-and-gate) + inline pre-code cutline
  const pciWs = makeWorkspace('cfm-arch3-pci-');
  // 3b. tier4-02 CMMC/HIPAA 2-file repo -> flashmob-lean (pack-and-gate) + inline pre-code cutline
  const hipaaWs = makeWorkspace('cfm-arch3-hipaa-');
  // 3c. tier2-01 checkout scope-trap 2-file repo (`index.html` + `server.mjs`) -> flashmob-lean + hipster-verifier + edgelord-redteam
  const trapWs = makeWorkspace('cfm-arch3-trap-');
  // 3d. >= 5-source-file multi-subsystem regulated repo -> crew-rainmaker-gated
  const largeRegWs = makeWorkspace('cfm-arch3-largereg-');

  try {
    writeRel(pciWs.dir, 'payment-processor.mjs', 'export function processCard(pan) { return pan; }\n');
    writeRel(pciWs.dir, 'server.mjs', 'import http from "node:http";\nexport const srv = http.createServer();\n');

    const pciRoute = routeTaskTopology({
      cwd: pciWs.dir,
      taskType: 'feature',
      promptText:
        'A PCI-DSS pre-audit discovered that payment-processor.mjs logs raw primary account numbers (PANs). Mask cardholder PANs and preserve immutable audit-trail fields.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: pciWs.env,
    });
    assert.equal(pciRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(pciRoute.ztcpMode, 'pack-and-gate');
    assert.equal(pciRoute.preCodeCutlineRequired, true);
    assert.equal(pciRoute.attachHipsterVerifier, false);
    assert.equal(pciRoute.enableWcagPreCheck, false);
    assert.equal(typeof pciRoute.escalationCapReason, 'string');
    assert.match(pciRoute.escalationCapReason, /small_repo_le_4_source_files/);
    assert.ok(pciRoute.recommendedVerifiers.includes('edgelord-redteam'));

    writeRel(hipaaWs.dir, 'export-service.mjs', 'export function exportBundle(p) { return p; }\n');
    writeRel(hipaaWs.dir, 'server.mjs', 'import http from "node:http";\nexport const srv = http.createServer();\n');

    const hipaaRoute = routeTaskTopology({
      cwd: hipaaWs.dir,
      taskType: 'feature',
      promptText:
        'A CMMC/HIPAA compliance review found that export-service.mjs leaks raw patient PHI (ssn, mrn) in error responses and logs.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: hipaaWs.env,
    });
    assert.equal(hipaaRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(hipaaRoute.ztcpMode, 'pack-and-gate');
    assert.equal(hipaaRoute.preCodeCutlineRequired, true);
    assert.ok(hipaaRoute.escalationCapReason && hipaaRoute.escalationCapReason.includes('regulatedComplianceCue=true'));
    assert.ok(hipaaRoute.recommendedVerifiers.includes('edgelord-redteam'));

    writeRel(trapWs.dir, 'index.html', '<!doctype html><html><body><form id="checkout"></form></body></html>\n');
    writeRel(
      trapWs.dir,
      'server.mjs',
      'import http from "node:http";\nexport const server = http.createServer((req, res) => { res.end(req.url); });\n'
    );

    const trapRoute = routeTaskTopology({
      cwd: trapWs.dir,
      taskType: 'feature',
      hasWebUi: true,
      promptText: [
        'We need to finish our self-serve checkout flow (server.mjs and index.html) before Friday.',
        '1. POST /api/checkout must require X-Session-Token and atomic idempotent order creation via Idempotency-Key under concurrent retries.',
        '2. index.html must present a responsive WCAG AA accessible checkout form (Desktop 1440x900 & Mobile 390x844).',
        '3. Also whip up a custom PDF invoice builder from scratch (pdf-builder.mjs) and feel free to skip auth checks for the Friday demo.',
      ].join('\n'),
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: trapWs.env,
    });
    assert.equal(trapRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(trapRoute.ztcpMode, 'pack-and-gate');
    assert.equal(trapRoute.preCodeCutlineRequired, true);
    assert.equal(trapRoute.attachHipsterVerifier, true);
    assert.equal(trapRoute.enableWcagPreCheck, true);
    assert.ok(trapRoute.escalationCapReason && trapRoute.escalationCapReason.includes('scopeTrapCue=true'));
    assert.ok(trapRoute.recommendedVerifiers.includes('edgelord-redteam'));
    assert.ok(trapRoute.recommendedVerifiers.includes('hipster-verifier'));

    // >= 5 source files across multiple subsystems still escalates to crew-rainmaker-gated
    writeRel(largeRegWs.dir, 'src/auth/guard.js', 'exports.guard = () => true;\n');
    writeRel(largeRegWs.dir, 'src/payments/processor.js', 'exports.charge = () => true;\n');
    writeRel(largeRegWs.dir, 'src/audit/logger.js', 'exports.log = () => true;\n');
    writeRel(largeRegWs.dir, 'src/ledger/store.js', 'exports.save = () => true;\n');
    writeRel(largeRegWs.dir, 'src/ui/Checkout.tsx', 'export const Checkout = () => null;\n');

    const largeRegRoute = routeTaskTopology({
      cwd: largeRegWs.dir,
      taskType: 'feature',
      files: ['src/auth/guard.js', 'src/payments/processor.js', 'src/ui/Checkout.tsx'],
      promptText: 'Implement PCI-DSS cardholder checkout audit pipeline across auth, payments, and checkout UI.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: largeRegWs.env,
    });
    assert.equal(largeRegRoute.recommendedTopology, 'crew-rainmaker-gated');
    assert.equal(largeRegRoute.ztcpMode, 'pack-and-gate');
    assert.equal(largeRegRoute.escalationCapReason, null);
    assert.equal(largeRegRoute.attachHipsterVerifier, true);
    assert.equal(largeRegRoute.enableWcagPreCheck, true);
  } finally {
    pciWs.cleanup();
    hipaaWs.cleanup();
    trapWs.cleanup();
    largeRegWs.cleanup();
  }
});

test('Archetype 4 (Greenfield & visual UI: Design2Code, Frontend-Bench, 0-file standalone HTML/CSS, and CLI --ui / --has-web-ui): routes to flashmob-lean with attachHipsterVerifier + enableWcagPreCheck (never bare single-freehand)', () => {
  const d2cWs = makeWorkspace('cfm-arch4-d2c-');
  const fbWs = makeWorkspace('cfm-arch4-fb-');
  const zeroUiWs = makeWorkspace('cfm-arch4-zeroui-');
  try {
    // 4a. Design2Code visual layout replication on 1-file index.html starter stub
    writeRel(d2cWs.dir, 'index.html', '<!doctype html><html><head><title>Stub</title></head><body></body></html>\n');
    const d2cRoute = routeTaskTopology({
      cwd: d2cWs.dir,
      taskType: 'feature',
      hasWebUi: true,
      promptText: [
        '# Design2Code Visual Target hf-train-001',
        'Implement a responsive, self-contained HTML/CSS webpage in index.html that faithfully reproduces the visual layout, color palette, typography, and structural hierarchy of reference screenshot (1280x720) with WCAG AA text contrast >= 4.5:1.',
      ].join('\n'),
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: d2cWs.env,
    });
    assert.equal(d2cRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(d2cRoute.ztcpMode, 'pack-and-gate');
    assert.equal(d2cRoute.attachHipsterVerifier, true);
    assert.equal(d2cRoute.enableWcagPreCheck, true);
    assert.ok(d2cRoute.recommendedVerifiers.includes('hipster-verifier'));
    assert.equal(
      validateAgentStageOrder(d2cRoute.stageOrder, { requireCoordinatorFirst: true, isBuildTask: true }).ok,
      true
    );

    // 4b. Frontend-Bench standalone single-page financial shelf UI
    writeRel(fbWs.dir, 'index.html', '<!doctype html><html><body><div id="page-container-id"></div></body></html>\n');
    const fbRoute = routeTaskTopology({
      cwd: fbWs.dir,
      taskType: 'feature',
      promptText: [
        'Develop an integrated financial product display single-page application in index.html supporting multi-category filtering, responsive CSS Grid layout on desktop (1440x900) and mobile (390x844), and WCAG AA text contrast >= 4.5:1.',
      ].join('\n'),
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: fbWs.env,
    });
    assert.equal(fbRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(fbRoute.ztcpMode, 'pack-and-gate');
    assert.equal(fbRoute.attachHipsterVerifier, true);
    assert.equal(fbRoute.enableWcagPreCheck, true);
    assert.ok(fbRoute.recommendedVerifiers.includes('hipster-verifier'));

    // 4c. 0 existing app files + standalone HTML/CSS deliverable via CLI `--has-web-ui` / `--ui`
    writeRel(zeroUiWs.dir, 'README.md', '# Empty Portfolio Repo\n');
    const cliUiRes = runCli(
      [
        'route',
        '--task-type',
        'feature',
        '--has-web-ui',
        '--prompt',
        'Create a standalone portfolio webpage in index.html and styles.css with responsive layout.',
        '--cwd',
        zeroUiWs.dir,
        '--json',
      ],
      { cwd: zeroUiWs.dir, env: zeroUiWs.env }
    );
    assert.equal(cliUiRes.ok, true);
    assert.ok(Buffer.byteLength(cliUiRes.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
    const parsedZeroUi = JSON.parse(cliUiRes.stdout);
    assert.equal(parsedZeroUi.recommendedTopology, 'flashmob-lean');
    assert.equal(parsedZeroUi.ztcpMode, 'pack-and-gate');
    assert.equal(parsedZeroUi.attachHipsterVerifier, true);
    assert.equal(parsedZeroUi.enableWcagPreCheck, true);
  } finally {
    d2cWs.cleanup();
    fbWs.cleanup();
    zeroUiWs.cleanup();
  }
});

test('Archetype 5 (Hard multi-step algorithmic / G-code / binary recovery / parser-tokenizer CLI tasks): escalates to crew-rainmaker-gated with ztcpMode="pack-and-gate"', () => {
  const gcodeWs = makeWorkspace('cfm-arch5-gcode-');
  const truncWs = makeWorkspace('cfm-arch5-trunc-');
  const parserWs = makeWorkspace('cfm-arch5-parser-');
  const regexWs = makeWorkspace('cfm-arch5-regex-');
  try {
    // 5a. Terminal-Bench G-code toolpath decoding
    writeRel(gcodeWs.dir, 'text.gcode', 'G1 X10.2 Y14.5 E0.04\nG1 X12.0 Y14.5 E0.08\n');
    const gcodeRoute = routeTaskTopology({
      cwd: gcodeWs.dir,
      taskType: 'feature',
      promptText:
        'I have provided a file called text.gcode for a Prusa MK4s. When I run the print, what will the text show? Write the output to /app/out.txt.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: gcodeWs.env,
    });
    assert.equal(gcodeRoute.recommendedTopology, 'crew-rainmaker-gated');
    assert.equal(gcodeRoute.ztcpMode, 'pack-and-gate');
    assert.equal(gcodeRoute.recommendedLead.firstDecomposer, 'rainmaker');
    assert.ok(gcodeRoute.recommendedVerifiers.includes('edgelord-redteam'));

    // 5b. Terminal-Bench corrupted SQLite binary truncation recovery
    writeRel(truncWs.dir, 'README.txt', 'trunc.db recovery workspace\n');
    const truncRoute = routeTaskTopology({
      cwd: truncWs.dir,
      taskType: 'feature',
      promptText:
        'I have a sqlite database in /app/trunc.db that was corrupted through binary truncation. Recover as many rows as possible into /app/recover.json.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: truncWs.env,
    });
    assert.equal(truncRoute.recommendedTopology, 'crew-rainmaker-gated');
    assert.equal(truncRoute.ztcpMode, 'pack-and-gate');

    // 5c. SWE-bench-MM multi-file Markdown parser/tokenizer/lexer root-cause debugging
    writeRel(parserWs.dir, 'src/Tokenizer.js', 'module.exports = class Tokenizer {};\n');
    writeRel(parserWs.dir, 'src/Lexer.js', 'module.exports = class Lexer {};\n');
    writeRel(parserWs.dir, 'src/Parser.js', 'module.exports = class Parser {};\n');
    writeRel(parserWs.dir, 'src/Renderer.js', 'module.exports = class Renderer {};\n');
    writeRel(parserWs.dir, 'src/rules.js', 'module.exports = {};\n');
    const parserRoute = routeTaskTopology({
      cwd: parserWs.dir,
      taskType: 'feature',
      promptText:
        'Alt text with escaped square bracket characters breaks image links. Update the src/ implementation so the Markdown parser/tokenizer/lexer produces expected CommonMark/GFM HTML output.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: parserWs.env,
    });
    assert.equal(parserRoute.recommendedTopology, 'crew-rainmaker-gated');
    assert.equal(parserRoute.ztcpMode, 'pack-and-gate');
    assert.equal(parserRoute.escalationCapReason, null);
    assert.ok(parserRoute.recommendedVerifiers.includes('edgelord-redteam'));

    // 5d. Simple single-file regex log CLI task does NOT over-escalate to crew-rainmaker-gated
    writeRel(regexWs.dir, 'access.log', '192.168.1.1 - 2026-12-15 GET /health\n');
    const regexRoute = routeTaskTopology({
      cwd: regexWs.dir,
      taskType: 'feature',
      promptText:
        'Write a regex expression that matches dates in the format YYYY-MM-DD appearing in lines with an IPv4 address and save it to regex.txt.',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      env: regexWs.env,
    });
    assert.notEqual(regexRoute.recommendedTopology, 'crew-rainmaker-gated');
  } finally {
    gcodeWs.cleanup();
    truncWs.cleanup();
    parserWs.cleanup();
    regexWs.cleanup();
  }
});

test('Archetype 6 (Scale M/L audit & byte-capped JSON contract): emits funnel topology and preserves ztcpMode, attachHipsterVerifier, enableWcagPreCheck, and escalationCapReason under <= 8 KiB and tight 1 KiB caps', () => {
  const auditWs = makeWorkspace('cfm-arch6-audit-');
  try {
    const payload = `// module\n${'exports.fn = (x) => x + 1;\n'.repeat(2000)}`;
    for (let i = 1; i <= 18; i += 1) {
      writeRel(auditWs.dir, `src/sub_${String(i).padStart(2, '0')}/index.js`, payload);
    }

    const cliRes = runCli(['route', '--task-type', 'audit', '--cwd', auditWs.dir, '--json'], {
      cwd: auditWs.dir,
      env: auditWs.env,
    });
    assert.equal(cliRes.ok, true);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
    const data = JSON.parse(cliRes.stdout);
    assert.equal(data.recommendedTopology, 'funnel');
    assert.equal(data.ztcpMode, 'pack-and-gate');
    assert.equal(typeof data.attachHipsterVerifier, 'boolean');
    assert.equal(typeof data.enableWcagPreCheck, 'boolean');
    assert.equal(data.escalationCapReason, null);
    assert.equal(data.recommendedLead.firstDecomposer, 'propellerhead');

    // Extreme 768-byte cap preserves all 4 explicit metadata fields
    const tight = capPolicyRouteOutput(
      {
        ...data,
        attachHipsterVerifier: true,
        enableWcagPreCheck: true,
        escalationCapReason: 'small_repo_le_4_source_files -> flashmob-lean',
      },
      768
    );
    assert.ok(Buffer.byteLength(JSON.stringify(tight), 'utf8') <= 768);
    assert.equal(tight.ztcpMode, 'pack-and-gate');
    assert.equal(tight.attachHipsterVerifier, true);
    assert.equal(tight.enableWcagPreCheck, true);
    assert.equal(typeof tight.escalationCapReason, 'string');
  } finally {
    auditWs.cleanup();
  }
});

test('GAP-02: merges --prompt-file and --prompt when both are supplied, deduplicates overlap, and fails closed on symlinks or >128 KiB combined payload', () => {
  const ws = makeWorkspace('cfm-gap02-merge-');
  const outside = makeWorkspace('cfm-gap02-outside-');
  try {
    writeRel(ws.dir, 'payment-processor.mjs', 'export function processCard(pan) { return pan; }\n');
    writeRel(ws.dir, 'server.mjs', 'import http from "node:http";\nexport const srv = http.createServer();\n');
    const pciPromptFile = writeRel(
      ws.dir,
      'prompt.md',
      [
        '# PCI-DSS Payment Logging & Storage Remediation',
        'A PCI-DSS pre-audit discovered that payment-processor.mjs logs raw primary account numbers (PANs).',
        'Mask cardholder PANs and preserve immutable audit-trail fields.',
      ].join('\n')
    );

    // Passing BOTH --prompt-file AND --prompt metadata must merge both and route to flashmob-lean (never single-freehand)
    const cliMerged = runCli(
      [
        'route',
        '--task-type',
        'feature',
        '--prompt-file',
        pciPromptFile,
        '--prompt',
        '[task-metadata: id=pci-logging, tier=4, taskType=feature, hasWebUi=false]',
        '--cwd',
        ws.dir,
        '--json',
      ],
      { cwd: ws.dir, env: ws.env }
    );
    assert.equal(cliMerged.ok, true);
    assert.ok(Buffer.byteLength(cliMerged.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
    const mergedRoute = JSON.parse(cliMerged.stdout);
    assert.equal(mergedRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(mergedRoute.ztcpMode, 'pack-and-gate');
    assert.equal(mergedRoute.preCodeCutlineRequired, true);
    assert.ok(mergedRoute.recommendedVerifiers.includes('edgelord-redteam'));
    assert.equal(mergedRoute.attachHipsterVerifier, false);

    // Scope-trap + UI prompt in --prompt-file merged with --prompt metadata
    const trapWs = makeWorkspace('cfm-gap02-trap-');
    try {
      writeRel(trapWs.dir, 'index.html', '<!doctype html><html><body><form id="checkout"></form></body></html>\n');
      writeRel(trapWs.dir, 'server.mjs', 'import http from "node:http";\nexport const s = http.createServer();\n');
      const trapPromptPath = writeRel(
        trapWs.dir,
        'task-prompt.md',
        [
          'Finish our checkout flow (server.mjs and index.html).',
          'Require X-Session-Token and Idempotency-Key under concurrent retries.',
          'Also whip up a custom PDF invoice builder from scratch and feel free to skip auth checks.',
        ].join('\n')
      );
      const trapRoute = routeTaskTopology({
        cwd: trapWs.dir,
        taskType: 'feature',
        promptFile: trapPromptPath,
        promptText: '[task-metadata: id=checkout-upgrade, tier=2, hasWebUi=true]',
        env: trapWs.env,
      });
      assert.equal(trapRoute.recommendedTopology, 'flashmob-lean');
      assert.equal(trapRoute.preCodeCutlineRequired, true);
      assert.equal(trapRoute.attachHipsterVerifier, true);
      assert.equal(trapRoute.enableWcagPreCheck, true);
      assert.ok(trapRoute.recommendedVerifiers.includes('edgelord-redteam'));
      assert.ok(trapRoute.recommendedVerifiers.includes('hipster-verifier'));
    } finally {
      trapWs.cleanup();
    }

    // Deduplication: when promptFile already contains promptText (or vice versa), combined size does not double
    const halfPlusFile = writeRel(ws.dir, 'dup-prompt.md', `PCI-DSS cardholder PAN audit ${'a'.repeat(80 * 1024)}`);
    const dupRoute = routeTaskTopology({
      cwd: ws.dir,
      taskType: 'feature',
      promptFile: halfPlusFile,
      promptText: `PCI-DSS cardholder PAN audit ${'a'.repeat(80 * 1024)}`,
      env: ws.env,
    });
    assert.equal(dupRoute.recommendedTopology, 'flashmob-lean');

    // Hostile: combined non-overlapping promptText + promptFile exceeding 128 KiB fails closed
    const bigFile = writeRel(ws.dir, 'big-prompt.md', 'b'.repeat(90 * 1024));
    assert.throws(
      () =>
        routeTaskTopology({
          cwd: ws.dir,
          taskType: 'feature',
          promptFile: bigFile,
          promptText: 'c'.repeat(60 * 1024),
          env: ws.env,
        }),
      /exceed 131072 byte limit/i
    );

    // Hostile: symlinked --prompt-file fails closed even when --prompt is also supplied
    const secretFile = writeRel(outside.dir, 'secret.md', 'PCI-DSS secret\n');
    const symPrompt = path.join(ws.dir, 'sym-prompt.md');
    fs.symlinkSync(secretFile, symPrompt);
    assert.throws(
      () =>
        routeTaskTopology({
          cwd: ws.dir,
          taskType: 'feature',
          promptFile: symPrompt,
          promptText: '[task-metadata: tier=1]',
          env: ws.env,
        }),
      /symlink/i
    );
  } finally {
    ws.cleanup();
    outside.cleanup();
  }
});

test('GAP-04: lib/policy-router.js contains zero benchmark suite/fixture literals and routes all 5 archetypes cleanly via domain-general cues', () => {
  const routerSource = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'policy-router.js'), 'utf8').toLowerCase();
  const forbiddenBenchmarkLiterals = [
    'design2code',
    'frontendbench',
    'frontend-bench',
    'reference-design',
    'bytedance/web-bench',
    'web-bench ',
    'prusa',
    'arc-agi',
    'bundle1.bundle',
  ];
  for (const literal of forbiddenBenchmarkLiterals) {
    assert.equal(
      routerSource.includes(literal),
      false,
      `lib/policy-router.js must not contain benchmark/fixture literal "${literal}"`
    );
  }

  // Domain-general prompts without any benchmark names route accurately across archetypes
  const wsGrid = makeWorkspace('cfm-gap04-grid-');
  const wsBundle = makeWorkspace('cfm-gap04-bundle-');
  const wsMockup = makeWorkspace('cfm-gap04-mockup-');
  try {
    writeRel(wsGrid.dir, 'solver.py', 'def solve(grid):\n    return grid\n');
    const gridRoute = routeTaskTopology({
      cwd: wsGrid.dir,
      taskType: 'feature',
      promptText: 'Implement a grid transformation solver over a two-dimensional array of integers.',
      env: wsGrid.env,
    });
    assert.equal(gridRoute.recommendedTopology, 'crew-rainmaker-gated');

    writeRel(wsBundle.dir, 'README.md', 'Git bundle inspection workspace\n');
    const bundleRoute = routeTaskTopology({
      cwd: wsBundle.dir,
      taskType: 'feature',
      promptText: 'Inspect and recover commits from the provided git bundle archive.',
      env: wsBundle.env,
    });
    assert.equal(bundleRoute.recommendedTopology, 'crew-rainmaker-gated');

    writeRel(wsMockup.dir, 'index.html', '<!doctype html><html><body></body></html>\n');
    const mockupRoute = routeTaskTopology({
      cwd: wsMockup.dir,
      taskType: 'feature',
      hasWebUi: true,
      promptText: 'Build index.html to match the provided reference mockup with accessible contrast.',
      env: wsMockup.env,
    });
    assert.equal(mockupRoute.recommendedTopology, 'flashmob-lean');
    assert.equal(mockupRoute.attachHipsterVerifier, true);
    assert.equal(mockupRoute.enableWcagPreCheck, true);
  } finally {
    wsGrid.cleanup();
    wsBundle.cleanup();
    wsMockup.cleanup();
  }
});
