#!/usr/bin/env node
'use strict';
/**
 * CrewFlashMob Scenario Validation & Live Agent Sandbox Runner.
 *
 * Validates the 3 real-world FlashMob scenarios showcased on https://thecrewis.here/flashmob/:
 *   1. 01-product-page-privacy    (RainMaker, StoryTeller, Hipster, RedLine + Verifier)
 *   2. 02-customer-feature-safely (PropellerHead, NeckBeard, Hipster, EdgeLord + Verifier)
 *   3. 03-boardroom-sales-pack    (PaceMaker, DealMaker, CloutChaser, MeasureUp + Verifier)
 *
 * Usage:
 *   node scripts/run-scenarios.js --list
 *   node scripts/run-scenarios.js --all [--report <file>] [--json]
 *   node scripts/run-scenarios.js --init <1|2|3|id|slug> --out <dir> [--force]
 *   node scripts/run-scenarios.js --verify <dir> --scenario <1|2|3|id|slug> [--report <file>|--no-report] [--json]
 */

const fs = require('node:fs');
const path = require('node:path');
const { planFlashmob } = require('../lib/flashmob');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCENARIOS_DIR = path.join(REPO_ROOT, 'examples', 'scenarios');

const SCENARIO_IDS = Object.freeze([
  '01-product-page-privacy',
  '02-customer-feature-safely',
  '03-boardroom-sales-pack',
]);

function loadScenarios() {
  return SCENARIO_IDS.map((id) => {
    const dir = path.join(SCENARIOS_DIR, id);
    const mod = require(path.join(dir, 'verify.js'));
    const planPath = path.join(dir, 'plan.json');
    const planRequest = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    return {
      id,
      dir,
      planPath,
      planRequest,
      promptPath: path.join(dir, 'PROMPT.md'),
      starterDir: path.join(dir, 'starter'),
      referenceDir: path.join(dir, 'reference'),
      meta: mod.SCENARIO,
      verifyWorkspace: mod.verifyWorkspace,
    };
  });
}

function resolveScenario(scenarios, selector) {
  if (selector === undefined || selector === null || String(selector).trim() === '') {
    return null;
  }
  const needle = String(selector).trim().toLowerCase();
  return (
    scenarios.find(
      (s) =>
        String(s.meta.number) === needle ||
        `0${s.meta.number}` === needle ||
        s.id.toLowerCase() === needle ||
        String(s.meta.slug || '').toLowerCase() === needle
    ) || null
  );
}

function normalizeLane(lane) {
  const checks = Array.isArray(lane.checks) ? lane.checks : [];
  const passedCount = checks.filter((c) => c.passed).length;
  const totalCount = checks.length;
  return {
    agent: lane.persona || lane.agent || lane.id || 'Specialist',
    lane: lane.lane || '',
    role: lane.role || '',
    passed: Boolean(lane.passed),
    passedCount,
    totalCount,
    checks: checks.map((c) => {
      const id = String(c.id || c.name || '').trim();
      const label = String(c.label || c.name || c.id || 'check').trim();
      const evidence = String(c.evidence || c.detail || '').trim();
      return {
        id,
        label,
        passed: Boolean(c.passed),
        evidence,
      };
    }),
  };
}

function normalizeResult(scenario, raw) {
  const lanes = (Array.isArray(raw.lanes) ? raw.lanes : []).map(normalizeLane);
  const passedCount = lanes.reduce((sum, l) => sum + l.passedCount, 0);
  const totalCount = lanes.reduce((sum, l) => sum + l.totalCount, 0);
  const passed = Boolean(raw.passed) && lanes.length > 0 && lanes.every((l) => l.passed);
  return {
    scenarioId: scenario.id,
    number: scenario.meta.number,
    slug: scenario.meta.slug,
    title: scenario.meta.title,
    subtitle: scenario.meta.subtitle,
    agents: scenario.meta.agents,
    passed,
    passedCount,
    totalCount,
    lanes,
  };
}

function copyTreeNoSymlinks(srcDir, dstDir) {
  assertNotSymlinkIfExists(dstDir, 'scenario destination directory');
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink: ${srcPath}`);
    }
    const dstSt = assertNotSymlinkIfExists(dstPath, 'scenario destination path');
    if (st.isDirectory()) {
      if (dstSt && !dstSt.isDirectory()) {
        throw new Error(`Destination path exists and is not a directory: ${dstPath}`);
      }
      copyTreeNoSymlinks(srcPath, dstPath);
    } else if (st.isFile()) {
      if (dstSt && dstSt.isDirectory()) {
        throw new Error(`Destination path exists and is a directory: ${dstPath}`);
      }
      writeAtomicNoFollow(dstPath, fs.readFileSync(srcPath), 'scenario file');
    }
  }
}

function initScenarioSandbox(scenario, outDir, { force = false } = {}) {
  assertNoAncestorSymlinks(outDir, 'scenario output directory');
  const resolvedOut = path.resolve(outDir);
  const existing = assertNotSymlinkIfExists(resolvedOut, 'scenario output directory');
  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(`Target exists and is not a directory: ${resolvedOut}`);
    }
    const entries = fs.readdirSync(resolvedOut);
    if (entries.length > 0 && !force) {
      throw new Error(
        `Target directory is not empty: ${resolvedOut} (pass --force or choose a fresh directory)`
      );
    }
    assertNoSymlinksInTree(resolvedOut, 'scenario output directory');
  }
  fs.mkdirSync(resolvedOut, { recursive: true });
  copyTreeNoSymlinks(scenario.starterDir, resolvedOut);
  writeAtomicNoFollow(path.join(resolvedOut, 'PROMPT.md'), fs.readFileSync(scenario.promptPath), 'PROMPT.md');
  writeAtomicNoFollow(path.join(resolvedOut, 'plan.json'), fs.readFileSync(scenario.planPath), 'plan.json');
  return resolvedOut;
}

function writeReportSafe(rawReportPath, content) {
  assertNoAncestorSymlinks(rawReportPath, 'verification report path');
  const resolved = path.resolve(rawReportPath);
  const parent = path.dirname(resolved);
  assertNoAncestorSymlinks(parent, 'verification report directory');
  assertNotSymlinkIfExists(parent, 'verification report directory');
  fs.mkdirSync(parent, { recursive: true });
  writeAtomicNoFollow(resolved, content, 'verification report');
  return resolved;
}

function renderSingleMarkdownReport(result, workspaceDir) {
  const lines = [];
  const overall = result.passed ? 'PASS' : 'FAIL';
  lines.push(`# CrewFlashMob Verification Report — Scenario 0${result.number}: ${result.title}`);
  lines.push('');
  lines.push(`- **Scenario:** \`${result.scenarioId}\` (${result.subtitle})`);
  lines.push(`- **Workspace:** \`${workspaceDir}\``);
  lines.push(`- **Overall Result:** **${overall}** (${result.passedCount}/${result.totalCount} checks passed)`);
  lines.push(`- **Specialists:** ${result.agents.join(', ')} + Independent Read-Only Verifier`);
  lines.push('');
  lines.push('## Lane Summary');
  lines.push('');
  lines.push('| Specialist | Lane | Status | Checks |');
  lines.push('| :--- | :--- | :---: | :---: |');
  for (const lane of result.lanes) {
    lines.push(
      `| **${lane.agent}** | \`${lane.lane}\` | ${lane.passed ? 'PASS' : 'FAIL'} | ${lane.passedCount}/${lane.totalCount} |`
    );
  }
  lines.push('');
  lines.push('## Detailed Checks & Evidence');
  lines.push('');
  for (const lane of result.lanes) {
    const roleSuffix = lane.role ? ` — ${lane.role}` : '';
    lines.push(`### ${lane.agent} (\`${lane.lane}\`${roleSuffix}) — ${lane.passed ? 'PASS' : 'FAIL'}`);
    lines.push('');
    for (const check of lane.checks) {
      const mark = check.passed ? '[x]' : '[ ]';
      const status = check.passed ? 'PASS' : 'FAIL';
      lines.push(`- ${mark} **${status}** \`${check.id}\` — ${check.label}`);
      if (check.evidence) {
        lines.push(`  - Evidence: ${check.evidence}`);
      }
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function renderSuiteMarkdownReport(suiteRuns) {
  const lines = [];
  const allOk = suiteRuns.every((r) => r.ok);
  const totalRefPassed = suiteRuns.reduce((s, r) => s + r.reference.passedCount, 0);
  const totalRefChecks = suiteRuns.reduce((s, r) => s + r.reference.totalCount, 0);

  lines.push('# CrewFlashMob Scenario Validation Report');
  lines.push('');
  lines.push(
    'Automated end-to-end validation of the three real-world CrewFlashMob scenarios showcased on `https://thecrewis.here/flashmob/`.'
  );
  lines.push('');
  lines.push(`- **Suite Status:** **${allOk ? 'ALL PASSED' : 'FAILED'}**`);
  lines.push(`- **Reference Checks:** **${totalRefPassed}/${totalRefChecks}** passed across 3 scenarios`);
  lines.push(
    '- **Negative Controls:** Every `starter/` fixture is verified to fail all 5 lanes (confirming checks catch real defects)'
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Scenario | Specialists | Plan Validation | Starter (Negative Control) | Reference (Positive Control) |');
  lines.push('| :--- | :--- | :---: | :---: | :---: |');
  for (const run of suiteRuns) {
    const starterStatus = run.starterAllLanesFailed
      ? `FAIL as expected (${run.starter.passedCount}/${run.starter.totalCount})`
      : `UNEXPECTED PASS (${run.starter.passedCount}/${run.starter.totalCount})`;
    const refStatus = run.reference.passed
      ? `PASS (${run.reference.passedCount}/${run.reference.totalCount})`
      : `FAIL (${run.reference.passedCount}/${run.reference.totalCount})`;
    lines.push(
      `| **0${run.scenario.meta.number}. ${run.scenario.meta.title}** (\`${run.scenario.id}\`) | ${run.scenario.meta.agents.join(', ')} | ${run.planOk ? 'PASS' : 'FAIL'} (${run.planSliceCount} lanes + ${run.planVerifierCount} verifier${run.planVerifierCount === 1 ? '' : 's'}) | ${starterStatus} | ${refStatus} |`
    );
  }
  lines.push('');

  for (const run of suiteRuns) {
    lines.push(`---`);
    lines.push('');
    lines.push(`## Scenario 0${run.scenario.meta.number}: ${run.scenario.meta.title}`);
    lines.push('');
    lines.push(`- **Plan Slug:** \`${run.scenario.meta.slug}\` (disjoint ownership fences validated via \`planFlashmob()\`)`);
    lines.push(`- **Git Trailer:** \`${run.planGitTrailer}\``);
    lines.push(`- **Prompt for Live Agent Runs:** \`examples/scenarios/${run.scenario.id}/PROMPT.md\``);
    lines.push('');
    lines.push('| Specialist | Lane | Starter (`starter/`) | Reference (`reference/`) |');
    lines.push('| :--- | :--- | :---: | :---: |');
    for (let i = 0; i < run.reference.lanes.length; i += 1) {
      const refLane = run.reference.lanes[i];
      const staLane = run.starter.lanes[i];
      lines.push(
        `| **${refLane.agent}** | \`${refLane.lane}\` | ${staLane.passed ? 'UNEXPECTED PASS' : 'FAIL'} (${staLane.passedCount}/${staLane.totalCount}) | ${refLane.passed ? 'PASS' : 'FAIL'} (${refLane.passedCount}/${refLane.totalCount}) |`
      );
    }
    lines.push('');
    lines.push('### Verified Reference Evidence');
    lines.push('');
    for (const lane of run.reference.lanes) {
      lines.push(`- **${lane.agent}** (\`${lane.lane}\`):`);
      for (const check of lane.checks) {
        const idTag = check.id && check.id !== check.label ? `\`${check.id}\` — ` : '';
        const evidenceSuffix = check.evidence ? ` (${check.evidence})` : '';
        lines.push(`  - [${check.passed ? 'x' : ' '}] ${idTag}${check.label}${evidenceSuffix}`);
      }
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

async function runFullSuite(scenarios) {
  const runs = [];
  for (const scenario of scenarios) {
    let planOk = false;
    let planError = null;
    let planSliceCount = 0;
    let planVerifierCount = 0;
    let planGitTrailer = '';
    try {
      const planned = planFlashmob(scenario.planRequest);
      planOk = true;
      planSliceCount = planned.members.filter((m) => m.kind === 'worker').length;
      planVerifierCount = planned.members.filter((m) => m.kind === 'verifier').length;
      planGitTrailer = planned.gitTrailer || '';
    } catch (err) {
      planError = err && err.message ? err.message : String(err);
    }

    const starterRaw = await scenario.verifyWorkspace(scenario.starterDir);
    const referenceRaw = await scenario.verifyWorkspace(scenario.referenceDir);
    const starter = normalizeResult(scenario, starterRaw);
    const reference = normalizeResult(scenario, referenceRaw);
    const starterAllLanesFailed = !starter.passed && starter.lanes.every((l) => !l.passed);
    const ok = planOk && starterAllLanesFailed && reference.passed;

    runs.push({
      scenario,
      ok,
      planOk,
      planError,
      planSliceCount,
      planVerifierCount,
      planGitTrailer,
      starter,
      reference,
      starterAllLanesFailed,
    });
  }
  return runs;
}

function parseArgs(argv) {
  const opts = {
    mode: 'all',
    scenario: null,
    outDir: null,
    verifyDir: null,
    reportPath: null,
    noReport: false,
    force: false,
    json: false,
    help: false,
  };

  function requireValue(flag, index) {
    if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[index + 1];
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--list') {
      opts.mode = 'list';
    } else if (arg === '--all') {
      opts.mode = 'all';
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--no-report') {
      opts.noReport = true;
    } else if (arg === '--init') {
      opts.mode = 'init';
      opts.scenario = requireValue(arg, i);
      i += 1;
    } else if (arg === '--out') {
      opts.outDir = requireValue(arg, i);
      i += 1;
    } else if (arg === '--verify') {
      opts.mode = 'verify';
      opts.verifyDir = requireValue(arg, i);
      i += 1;
    } else if (arg === '--scenario' || arg === '-s') {
      opts.scenario = requireValue(arg, i);
      i += 1;
    } else if (arg === '--report' || arg === '-r') {
      opts.reportPath = requireValue(arg, i);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage(stream = process.stdout) {
  stream.write(
    [
      'CrewFlashMob Scenario Validation & Sandbox Runner',
      '',
      'Usage:',
      '  node scripts/run-scenarios.js --list',
      '  node scripts/run-scenarios.js --all [--report <path>] [--json]',
      '  node scripts/run-scenarios.js --init <1|2|3|slug> --out <dir> [--force]',
      '  node scripts/run-scenarios.js --verify <dir> --scenario <1|2|3|slug> [--report <path>|--no-report] [--json]',
      '',
    ].join('\n')
  );
}

async function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr.write(`Error: ${err.message}\n`);
    printUsage(io.stderr);
    return 1;
  }

  if (opts.help) {
    printUsage(io.stdout);
    return 0;
  }

  const scenarios = loadScenarios();

  if (opts.mode === 'list') {
    if (opts.json) {
      io.stdout.write(`${JSON.stringify(scenarios.map((s) => s.meta), null, 2)}\n`);
      return 0;
    }
    io.stdout.write('CrewFlashMob Verified Real-World Scenarios:\n\n');
    for (const s of scenarios) {
      io.stdout.write(`  ${s.meta.number}. ${s.meta.title} (${s.id})\n`);
      io.stdout.write(`     Specialists: ${s.meta.agents.join(', ')} + Independent Read-Only Verifier\n`);
      io.stdout.write(`     Prompt:      examples/scenarios/${s.id}/PROMPT.md\n\n`);
    }
    return 0;
  }

  if (opts.mode === 'init') {
    const scenario = resolveScenario(scenarios, opts.scenario);
    if (!scenario) {
      io.stderr.write(`Error: Unknown scenario '${opts.scenario || ''}'. Use 1, 2, or 3.\n`);
      return 1;
    }
    if (!opts.outDir) {
      io.stderr.write('Error: --init requires --out <directory>.\n');
      return 1;
    }
    try {
      const target = initScenarioSandbox(scenario, opts.outDir, { force: opts.force });
      io.stdout.write(`Initialized Scenario 0${scenario.meta.number} (${scenario.meta.title}) in:\n  ${target}\n\n`);
      io.stdout.write('Next steps:\n');
      io.stdout.write(`  1. Open ${path.join(target, 'PROMPT.md')} and paste the /crew-flashmob prompt into your AI tool.\n`);
      io.stdout.write(
        `  2. After the agents finish, verify and review their output with:\n     node scripts/run-scenarios.js --verify "${target}" --scenario ${scenario.meta.number}\n`
      );
      return 0;
    } catch (err) {
      io.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }
  }

  if (opts.mode === 'verify') {
    const scenario = resolveScenario(scenarios, opts.scenario);
    if (!scenario) {
      io.stderr.write(`Error: --verify requires --scenario <1|2|3|slug>.\n`);
      return 1;
    }
    if (!opts.verifyDir) {
      io.stderr.write('Error: --verify requires a workspace directory.\n');
      return 1;
    }
    let targetDir;
    try {
      assertNoAncestorSymlinks(opts.verifyDir, 'workspace directory');
      targetDir = path.resolve(opts.verifyDir);
      const st = assertNotSymlinkIfExists(targetDir, 'workspace directory');
      if (!st || !st.isDirectory()) {
        io.stderr.write(`Error: Workspace directory not found: ${targetDir}\n`);
        return 1;
      }
    } catch (err) {
      io.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }
    const raw = await scenario.verifyWorkspace(targetDir);
    const result = normalizeResult(scenario, raw);

    let writtenReport = null;
    if (!opts.noReport) {
      try {
        const rawReport = opts.reportPath || path.join(targetDir, 'VERIFICATION_REPORT.md');
        writtenReport = writeReportSafe(rawReport, renderSingleMarkdownReport(result, targetDir));
      } catch (err) {
        io.stderr.write(`Error: ${err.message}\n`);
        return 1;
      }
    }

    if (opts.json) {
      io.stdout.write(`${JSON.stringify({ ...result, reportFile: writtenReport }, null, 2)}\n`);
    } else {
      const badge = result.passed ? 'PASS' : 'FAIL';
      io.stdout.write(
        `\nScenario 0${result.number}: ${result.title} — ${badge} (${result.passedCount}/${result.totalCount} checks)\n`
      );
      io.stdout.write(`Workspace: ${targetDir}\n\n`);
      for (const lane of result.lanes) {
        io.stdout.write(
          `  [${lane.passed ? 'PASS' : 'FAIL'}] ${lane.agent} (${lane.lane}) — ${lane.passedCount}/${lane.totalCount}\n`
        );
        for (const check of lane.checks) {
          io.stdout.write(`    ${check.passed ? '✓' : '✗'} ${check.label}\n`);
          if (check.evidence) {
            io.stdout.write(`      ${check.evidence}\n`);
          }
        }
      }
      if (writtenReport) {
        io.stdout.write(`\nReviewable Markdown report written to: ${writtenReport}\n`);
      }
    }
    return result.passed ? 0 : 1;
  }

  // Default: --all
  const runs = await runFullSuite(scenarios);
  const allOk = runs.every((r) => r.ok);

  let writtenReport = null;
  if (opts.reportPath) {
    try {
      writtenReport = writeReportSafe(opts.reportPath, renderSuiteMarkdownReport(runs));
    } catch (err) {
      io.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }
  }

  if (opts.json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          ok: allOk,
          reportFile: writtenReport,
          scenarios: runs.map((r) => ({
            id: r.scenario.id,
            title: r.scenario.meta.title,
            ok: r.ok,
            planOk: r.planOk,
            starterAllLanesFailed: r.starterAllLanesFailed,
            starter: { passed: r.starter.passed, passedCount: r.starter.passedCount, totalCount: r.starter.totalCount },
            reference: {
              passed: r.reference.passed,
              passedCount: r.reference.passedCount,
              totalCount: r.reference.totalCount,
            },
          })),
        },
        null,
        2
      )}\n`
    );
  } else {
    io.stdout.write('\nCrewFlashMob Scenario Validation Suite\n');
    io.stdout.write('======================================\n\n');
    for (const run of runs) {
      io.stdout.write(
        `[${run.ok ? 'PASS' : 'FAIL'}] Scenario 0${run.scenario.meta.number}: ${run.scenario.meta.title} (${run.scenario.id})\n`
      );
      io.stdout.write(
        `       Plan:      ${run.planOk ? 'OK' : `FAIL (${run.planError})`} (${run.planSliceCount} lanes + ${run.planVerifierCount} verifier${run.planVerifierCount === 1 ? '' : 's'})\n`
      );
      io.stdout.write(
        `       Starter:   ${run.starterAllLanesFailed ? 'FAIL as expected (all 5 lanes catch defects)' : 'UNEXPECTED PASS'} (${run.starter.passedCount}/${run.starter.totalCount})\n`
      );
      io.stdout.write(
        `       Reference: ${run.reference.passed ? 'PASS' : 'FAIL'} (${run.reference.passedCount}/${run.reference.totalCount})\n`
      );
      for (const lane of run.reference.lanes) {
        io.stdout.write(`         - ${lane.agent} (${lane.lane}): ${lane.passed ? 'PASS' : 'FAIL'} ${lane.passedCount}/${lane.totalCount}\n`);
      }
      io.stdout.write('\n');
    }
    const totalRefPassed = runs.reduce((s, r) => s + r.reference.passedCount, 0);
    const totalRefChecks = runs.reduce((s, r) => s + r.reference.totalCount, 0);
    io.stdout.write(
      `Summary: ${allOk ? 'ALL 3 SCENARIOS VERIFIED' : 'SCENARIO VALIDATION FAILED'} (${totalRefPassed}/${totalRefChecks} reference checks passed)\n`
    );
    if (writtenReport) {
      io.stdout.write(`Reviewable Markdown report written to: ${writtenReport}\n`);
    }
  }
  return allOk ? 0 : 1;
}

if (require.main === module) {
  runCli().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`Fatal error: ${err && err.stack ? err.stack : String(err)}\n`);
      process.exit(1);
    }
  );
}

module.exports = {
  SCENARIO_IDS,
  loadScenarios,
  resolveScenario,
  initScenarioSandbox,
  runFullSuite,
  renderSingleMarkdownReport,
  renderSuiteMarkdownReport,
  runCli,
};
