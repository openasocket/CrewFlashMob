#!/usr/bin/env node
'use strict';
/**
 * CrewFlashMob Real E2E Local-Agent Scenario Test Harness & Fixture Verifier.
 *
 * Drives real local AI agent CLI harnesses (Codex, Claude Code, Gemini CLI,
 * Grok CLI, Antigravity/agy, Cursor Agent, GitHub Copilot CLI, OpenCode, Pi)
 * to build the 6 CrewFlashMob showcase scenarios FROM SCRATCH inside isolated
 * sandboxes seeded strictly from `starter/` (never `reference/`), then grades
 * the agent-produced artifacts deterministically and writes reviewable reports:
 *   1. 01-product-page-privacy         (RainMaker, StoryTeller, Hipster, RedLine + 2 Verifiers)
 *   2. 02-customer-feature-safely      (PropellerHead, NeckBeard, Hipster, EdgeLord + 3 Verifiers)
 *   3. 03-boardroom-sales-pack         (PaceMaker, DealMaker, CloutChaser, MeasureUp + 4 Verifiers)
 *   4. 04-executive-ppt-deck           (RainMaker, StoryTeller, MeasureUp, Hipster + 3 Verifiers; rotating/custom topic)
 *   5. 05-maestro-cue-social-marketing (CloutChaser, InfraSmith, MeasureUp, RedLine + 3 Verifiers; Maestro Cue social bot)
 *   6. 06-maestro-cue-email-support    (UserChamp, InfraSmith, NeckBeard, EdgeLord + 3 Verifiers; Maestro Cue email bot)
 *
 * Usage:
 *   node scripts/run-scenarios.js --harnesses [--json]
 *   node scripts/run-scenarios.js --list-topics [--json]
 *   node scripts/run-scenarios.js --e2e <1..6|all|slug> [--harness <auto|codex|claude|gemini|grok|antigravity|cursor|copilot|opencode|pi>] [--watch] [--topic <1..5|slug|rotate|custom>] [--non-interactive] [--model <m>] [--effort <e>] [--timeout <sec>] [--out <dir>] [--dry-run] [--stream] [--cleanup] [--report <path>|--no-report] [--json]
 *   node scripts/run-scenarios.js --watch <dir> --scenario <1..6|slug> [--interval <ms>] [--once]
 *   node scripts/run-scenarios.js --list [--json]
 *   node scripts/run-scenarios.js --fixtures [--report <file>] [--json]
 *   node scripts/run-scenarios.js --init <1..6|slug> --out <dir> [--topic <1..5|slug|rotate|custom>] [--harness <id>] [--force]
 *   node scripts/run-scenarios.js --verify <dir> --scenario <1..6|slug> [--report <file>|--no-report] [--json]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planFlashmob, VALID_HOSTS } = require('../lib/flashmob');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const {
  DEFAULT_TIMEOUT_MS,
  validateSafeOptionString,
  parseTimeoutSeconds,
  detectAvailableHarnesses,
  resolveHarnessList,
  buildE2ePrompt,
  initSandboxGitRepo,
  collectSandboxArtifactChanges,
  invokeLocalHarness,
} = require('../lib/agent-runner');
const {
  loadExecutiveTopics,
  resolveDefaultRotationStatePath,
  readRotationIndex,
  resolveTopicSelection,
  formatTopicBriefForWorkspace,
  promptForTopicInteractive,
} = require('../lib/scenario-topics');
const {
  startLiveScenarioMonitor,
  renderWatchFrame,
  readBoardSnapshot,
  listWorkspaceFiles,
} = require('../lib/live-monitor');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCENARIOS_DIR = path.join(REPO_ROOT, 'examples', 'scenarios');

const SCENARIO_IDS = Object.freeze([
  '01-product-page-privacy',
  '02-customer-feature-safely',
  '03-boardroom-sales-pack',
  '04-executive-ppt-deck',
  '05-maestro-cue-social-marketing',
  '06-maestro-cue-email-support',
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

function resolveScenarioSelection(scenarios, selector) {
  if (selector === undefined || selector === null || String(selector).trim() === '') {
    return [];
  }
  const raw = String(selector).trim().toLowerCase();
  if (raw === 'all') return [...scenarios];
  const out = [];
  for (const token of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const found = resolveScenario(scenarios, token);
    if (!found) {
      throw new Error(`Unknown scenario '${token}'. Use 1..${scenarios.length}, all, or a scenario slug.`);
    }
    if (!out.includes(found)) out.push(found);
  }
  return out;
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
    ...(raw && raw.activeTopic ? { activeTopic: raw.activeTopic } : {}),
  };
}

const MAX_COPY_DEPTH = 64;
const CEILING_COPY_DEPTH = 256;

function resolveCopyMaxDepth(env = process.env) {
  if (env && env.CREW_MAX_TREE_DEPTH !== undefined && String(env.CREW_MAX_TREE_DEPTH).trim() !== '') {
    const parsed = Number(String(env.CREW_MAX_TREE_DEPTH).trim());
    if (Number.isInteger(parsed) && parsed > 0) {
      return Math.min(parsed, CEILING_COPY_DEPTH);
    }
  }
  return MAX_COPY_DEPTH;
}

function copyTreeNoSymlinks(srcDir, dstDir, depth = 0, visitedDirs = new Set(), maxDepth = resolveCopyMaxDepth()) {
  if (depth > maxDepth) {
    throw new Error(
      `Refusing scenario copy beyond safe depth (${maxDepth}): ${srcDir} (raise via CREW_MAX_TREE_DEPTH, max ${CEILING_COPY_DEPTH})`
    );
  }
  const srcRootSt = fs.lstatSync(srcDir);
  if (srcRootSt.isSymbolicLink() || !srcRootSt.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink scenario source: ${srcDir}`);
  }
  if (typeof srcRootSt.ino === 'number' && srcRootSt.ino !== 0) {
    const dirId = `${srcRootSt.dev}:${srcRootSt.ino}`;
    if (visitedDirs.has(dirId)) {
      throw new Error(`Refusing directory cycle during scenario copy: ${srcDir}`);
    }
    visitedDirs.add(dirId);
  }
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
      copyTreeNoSymlinks(srcPath, dstPath, depth + 1, visitedDirs, maxDepth);
    } else if (st.isFile()) {
      if (dstSt && dstSt.isDirectory()) {
        throw new Error(`Destination path exists and is a directory: ${dstPath}`);
      }
      writeAtomicNoFollow(dstPath, fs.readFileSync(srcPath), 'scenario file');
    }
  }
}

function initScenarioSandbox(scenario, outDir, { force = false, host = null, topicBrief = null } = {}) {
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
  // Strictly copy starter/ only — NEVER reference/
  copyTreeNoSymlinks(scenario.starterDir, resolvedOut);
  writeAtomicNoFollow(path.join(resolvedOut, 'PROMPT.md'), fs.readFileSync(scenario.promptPath), 'PROMPT.md');

  if (topicBrief && scenario.meta && scenario.meta.supportsTopics) {
    const formatted = formatTopicBriefForWorkspace(topicBrief);
    writeAtomicNoFollow(
      path.join(resolvedOut, 'topic-brief.json'),
      `${JSON.stringify(formatted, null, 2)}\n`,
      'topic-brief.json'
    );
  }

  const planObj = { ...scenario.planRequest };
  if (host && VALID_HOSTS.has(host)) {
    planObj.host = host;
  }
  writeAtomicNoFollow(path.join(resolvedOut, 'plan.json'), `${JSON.stringify(planObj, null, 2)}\n`, 'plan.json');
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

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0.0s';
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatRunTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function resolveDefaultE2eOutRoot(cwd, harnessTag) {
  const baseDir = path.join(path.resolve(cwd), 'crew-flashmob-e2e-runs');
  const safeTag =
    String(harnessTag || 'auto')
      .replace(/[^a-z0-9_-]+/gi, '-')
      .replace(/^-+/, '')
      .replace(/(?<!-)-+$/, '') || 'run';
  const stamp = `${formatRunTimestamp()}-${safeTag}`;
  let candidate = path.join(baseDir, stamp);
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(baseDir, `${stamp}-${suffix}`);
    suffix += 1;
  }
  return candidate;
}

function renderSingleMarkdownReport(result, workspaceDir, e2eMeta = null) {
  const lines = [];
  const overall = result.passed ? 'PASS' : 'FAIL';
  lines.push(`# CrewFlashMob Verification Report — Scenario 0${result.number}: ${result.title}`);
  lines.push('');
  lines.push(`- **Scenario:** \`${result.scenarioId}\` (${result.subtitle})`);
  if (result.activeTopic && result.activeTopic.title) {
    lines.push(`- **Active Topic:** **${result.activeTopic.title}** (\`${result.activeTopic.id || 'custom'}\` · mode=\`${result.activeTopic.selectionMode || 'default'}\`)`);
  }
  lines.push(`- **Workspace:** \`${workspaceDir}\``);
  lines.push(`- **Overall Result:** **${overall}** (${result.passedCount}/${result.totalCount} checks passed)`);
  lines.push(`- **Specialists:** ${result.agents.join(', ')} + Independent Read-Only Verifier`);
  lines.push('');

  if (e2eMeta) {
    lines.push('## Live Local Agent E2E Execution Metadata');
    lines.push('');
    lines.push(`- **Execution Mode:** Live from-scratch local agent run (seeded strictly from \`starter/\`; zero \`reference/\` access)`);
    lines.push(`- **Local Agent Harness:** **${e2eMeta.harness.name}** (\`${e2eMeta.harness.id}\` · \`${e2eMeta.harness.binaryPath}\`${e2eMeta.model ? ` · model=\`${e2eMeta.model}\`` : ''})`);
    lines.push(`- **Agent Exit / Duration:** exit=\`${e2eMeta.execution.exitCode}\`${e2eMeta.execution.timedOut ? ' (**TIMED OUT**)' : ''} · elapsed=\`${formatDuration(e2eMeta.execution.durationMs)}\``);
    lines.push(`- **Pre-Run Baseline (\`starter/\`):** **${e2eMeta.baselineFailedAsExpected ? 'FAIL as expected' : 'UNEXPECTED PASS'}** (${e2eMeta.baseline.passedCount}/${e2eMeta.baseline.totalCount} checks)`);
    lines.push(`- **Artifacts Developed From Scratch:** ${e2eMeta.artifacts.all.length} file(s) changed (${e2eMeta.artifacts.created.length} created, ${e2eMeta.artifacts.modified.length} modified)`);
    lines.push(`- **Transcript:** \`${e2eMeta.execution.transcriptPath}\``);
    if (e2eMeta.diffFile) {
      lines.push(`- **Workspace Diff:** \`${e2eMeta.diffFile}\``);
    }
    lines.push('');
    if (e2eMeta.artifacts.all.length > 0) {
      lines.push('### Artifacts Developed From Scratch (`git status`)');
      lines.push('');
      for (const item of e2eMeta.artifacts.all) {
        lines.push(`- \`${item.status}\` \`${item.path}\``);
      }
      lines.push('');
    }
  }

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

function renderE2eSuiteMarkdownReport(e2eRuns) {
  const lines = [];
  const allOk = e2eRuns.every((r) => r.ok);
  const totalPassed = e2eRuns.reduce((s, r) => s + r.result.passedCount, 0);
  const totalChecks = e2eRuns.reduce((s, r) => s + r.result.totalCount, 0);

  lines.push('# CrewFlashMob Live E2E Agent Scenario Summary Report');
  lines.push('');
  lines.push(
    'Live end-to-end execution using real local AI agent harnesses developing all deliverables from scratch inside isolated `starter/` sandboxes (no `reference/` fixtures exposed).'
  );
  lines.push('');
  lines.push(`- **Overall E2E Status:** **${allOk ? 'ALL PASSED' : 'FAILED'}** (${e2eRuns.filter((r) => r.ok).length}/${e2eRuns.length} runs passed, ${totalPassed}/${totalChecks} checks)`);
  lines.push('');
  lines.push('## Run Matrix');
  lines.push('');
  lines.push('| Scenario | Harness | Pre-Run Baseline | Agent Exit / Time | Artifacts Changed | Post-Run Score | Status |');
  lines.push('| :--- | :--- | :---: | :---: | :---: | :---: | :---: |');
  for (const run of e2eRuns) {
    const baseStr = run.baselineFailedAsExpected
      ? `FAIL (${run.baseline.passedCount}/${run.baseline.totalCount})`
      : 'UNEXPECTED PASS';
    const exitStr = `${run.execution.timedOut ? 'TIMEOUT' : `exit ${run.execution.exitCode}`} · ${formatDuration(run.execution.durationMs)}`;
    const scoreStr = `${run.result.passedCount}/${run.result.totalCount}`;
    lines.push(
      `| **0${run.scenario.meta.number}. ${run.scenario.meta.title}** | ${run.harness.name} (\`${run.harness.id}\`) | ${baseStr} | ${exitStr} | ${run.artifacts.all.length} | ${scoreStr} | **${run.ok ? 'PASS' : 'FAIL'}** |`
    );
  }
  lines.push('');

  for (const run of e2eRuns) {
    lines.push('---');
    lines.push('');
    lines.push(`## Scenario 0${run.scenario.meta.number}: ${run.scenario.meta.title} — ${run.harness.name} (\`${run.harness.id}\`)`);
    lines.push('');
    if (run.topicBrief && run.topicBrief.title) {
      lines.push(`- **Active Topic:** **${run.topicBrief.title}** (\`${run.topicBrief.id}\` · mode=\`${run.topicBrief.selectionMode || 'default'}\`)`);
    }
    lines.push(`- **Sandbox:** \`${run.sandboxDir}\`${run.cleanedUp ? ' *(cleaned up)*' : ''}`);
    lines.push(`- **Binary:** \`${run.harness.binaryPath}\``);
    lines.push(`- **Transcript:** \`${run.execution.transcriptPath}\``);
    if (run.diffFile) {
      lines.push(`- **Diff:** \`${run.diffFile}\``);
    }
    if (run.artifacts.all.length > 0) {
      lines.push(`- **Files Developed:** ${run.artifacts.all.map((a) => `\`${a.path}\``).join(', ')}`);
    } else {
      lines.push('- **Files Developed:** *(none — agent made 0 workspace changes)*');
    }
    lines.push('');
    lines.push('| Specialist | Lane | Status | Checks |');
    lines.push('| :--- | :--- | :---: | :---: |');
    for (const lane of run.result.lanes) {
      lines.push(`| **${lane.agent}** | \`${lane.lane}\` | ${lane.passed ? 'PASS' : 'FAIL'} | ${lane.passedCount}/${lane.totalCount} |`);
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

  lines.push('# CrewFlashMob Scenario Fixture Self-Test Report');
  lines.push('');
  lines.push(
    `Static fixture self-test validating \`plan.json\`, negative \`starter/\` controls, and positive \`reference/\` controls for the ${suiteRuns.length} showcase scenarios (no live LLM execution — use \`node scripts/run-scenarios.js --e2e <1|2|3|4|all>\` for live local-agent E2E runs).`
  );
  lines.push('');
  lines.push(`- **Fixture Self-Test Status:** **${allOk ? 'ALL PASSED' : 'FAILED'}**`);
  lines.push(`- **Reference Controls:** **${totalRefPassed}/${totalRefChecks}** passed across ${suiteRuns.length} scenarios`);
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
    lines.push('---');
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

async function runLiveE2eScenario({
  scenario,
  harness,
  sandboxDir,
  topicBrief = null,
  force = false,
  dryRun = false,
  timeoutSec = DEFAULT_TIMEOUT_MS / 1000,
  model = null,
  effort = null,
  team = null,
  env = process.env,
  streamOutput = false,
  watch = false,
  watchIntervalMs = 2000,
  fullAuto = false,
  cleanup = false,
  createdTempRoot = false,
  writeReport = true,
  reportPath = null,
  io = { stdout: process.stdout, stderr: process.stderr },
}) {
  const resolvedSandbox = initScenarioSandbox(scenario, sandboxDir, { force, host: harness.id, topicBrief });
  const artifactsDir = path.join(resolvedSandbox, '.e2e-artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });

  // 1. Validate plan.json for this harness and record clean git baseline
  const sandboxPlan = JSON.parse(fs.readFileSync(path.join(resolvedSandbox, 'plan.json'), 'utf8'));
  const planned = planFlashmob(sandboxPlan);
  const gitInit = initSandboxGitRepo(resolvedSandbox, env);

  // 2. Pre-run negative baseline verification (must fail before agent develops artifacts)
  const baselineRaw = await scenario.verifyWorkspace(resolvedSandbox);
  const baseline = normalizeResult(scenario, baselineRaw);
  const baselineFailedAsExpected = !baseline.passed && baseline.lanes.every((l) => !l.passed);

  // 3. Build zero-leakage E2E prompt and save to .e2e-artifacts/prompt.txt
  const prompt = buildE2ePrompt(scenario, harness.id, resolvedSandbox, { fullAuto });
  const promptFile = path.join(artifactsDir, 'prompt.txt');
  writeAtomicNoFollow(promptFile, prompt, 'E2E prompt file');

  if (dryRun) {
    return {
      scenario,
      harness,
      topicBrief,
      sandboxDir: resolvedSandbox,
      cleanedUp: false,
      dryRun: true,
      ok: baselineFailedAsExpected,
      baseline,
      baselineFailedAsExpected,
      promptFile,
      execution: null,
      artifacts: { gitTracked: gitInit.initialized, created: [], modified: [], deleted: [], all: [], diffText: '' },
      diffFile: null,
      result: baseline,
      reportFile: null,
    };
  }

  // 4. Spawn the real local agent harness non-interactively (with optional live CLI monitor)
  const transcriptPath = path.join(artifactsDir, 'agent-transcript.log');
  const monitor = watch
    ? startLiveScenarioMonitor({
        scenario,
        harnessName: `${harness.name} (${harness.id})`,
        sandboxDir: resolvedSandbox,
        transcriptPath,
        topicTitle: topicBrief ? topicBrief.title : null,
        normalizeResult,
        stdout: io.stdout,
        intervalMs: watchIntervalMs,
      })
    : null;
  if (monitor) {
    await monitor.renderNow('STARTING');
  }

  let execution;
  try {
    const hasWritableWorker = planned.members.some((m) => m && m.kind === 'worker' && m.writes);
    execution = await invokeLocalHarness({
      harnessId: harness.id,
      binaryPath: harness.binaryPath,
      prompt,
      cwd: resolvedSandbox,
      artifactsDir,
      timeoutMs: timeoutSec * 1000,
      model,
      effort,
      team,
      activePersonas: team ? undefined : planned.activePersonas,
      writes: hasWritableWorker,
      env,
      streamTo: streamOutput && !watch ? io.stdout : null,
    });
  } finally {
    if (monitor) {
      await monitor.stop('VERIFYING');
    }
  }

  // 5. Capture actual workspace diff & artifacts developed from scratch, then grade deterministically
  const artifacts = collectSandboxArtifactChanges(resolvedSandbox, env);
  const diffFile = path.join(artifactsDir, 'workspace.diff');
  const changedFilesFile = path.join(artifactsDir, 'changed-files.json');
  writeAtomicNoFollow(diffFile, artifacts.diffText, 'E2E workspace diff');
  writeAtomicNoFollow(
    changedFilesFile,
    `${JSON.stringify({ gitTracked: artifacts.gitTracked, created: artifacts.created, modified: artifacts.modified, deleted: artifacts.deleted, all: artifacts.all }, null, 2)}\n`,
    'E2E changed-files manifest'
  );

  const postRaw = await scenario.verifyWorkspace(resolvedSandbox);
  const result = normalizeResult(scenario, postRaw);

  const ok =
    baselineFailedAsExpected &&
    !execution.timedOut &&
    execution.exitCode === 0 &&
    artifacts.all.length > 0 &&
    result.passed;

  const e2eMeta = {
    harness,
    model,
    planHost: planned.host,
    gitInit,
    baseline,
    baselineFailedAsExpected,
    execution,
    artifacts,
    diffFile,
  };

  let writtenReport = null;
  if (writeReport) {
    const targetReport = reportPath || path.join(resolvedSandbox, 'VERIFICATION_REPORT.md');
    writtenReport = writeReportSafe(targetReport, renderSingleMarkdownReport(result, resolvedSandbox, e2eMeta));
  }

  let cleanedUp = false;
  if (cleanup && createdTempRoot) {
    fs.rmSync(resolvedSandbox, { recursive: true, force: true });
    cleanedUp = true;
  }

  return {
    scenario,
    harness,
    topicBrief,
    sandboxDir: resolvedSandbox,
    cleanedUp,
    dryRun: false,
    ok,
    baseline,
    baselineFailedAsExpected,
    promptFile,
    execution,
    artifacts,
    diffFile,
    result,
    reportFile: writtenReport,
  };
}

function parseArgs(argv) {
  const opts = {
    mode: 'fixtures',
    scenario: null,
    harnessRaw: 'auto',
    harnessBin: null,
    topic: null,
    nonInteractive: false,
    model: null,
    effort: null,
    timeoutSec: DEFAULT_TIMEOUT_MS / 1000,
    outDir: null,
    verifyDir: null,
    reportPath: null,
    noReport: false,
    dryRun: false,
    force: false,
    stream: false,
    watch: false,
    watchDir: null,
    watchOnce: false,
    watchIntervalMs: 2000,
    fullAuto: false,
    cleanup: false,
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
    } else if (arg === '--list-topics' || arg === '--topics') {
      opts.mode = 'topics';
    } else if (arg === '--harnesses' || arg === '--list-harnesses') {
      opts.mode = 'harnesses';
    } else if (arg === '--fixtures' || arg === '--all') {
      opts.mode = 'fixtures';
    } else if (arg === '--e2e' || arg === '--run') {
      opts.mode = 'e2e';
      opts.scenario = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--e2e=')) {
      opts.mode = 'e2e';
      opts.scenario = arg.slice('--e2e='.length);
    } else if (arg.startsWith('--run=')) {
      opts.mode = 'e2e';
      opts.scenario = arg.slice('--run='.length);
    } else if (arg === '--harness') {
      opts.harnessRaw = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--harness=')) {
      opts.harnessRaw = arg.slice('--harness='.length);
    } else if (arg === '--harness-bin') {
      opts.harnessBin = requireValue(arg, i);
      i += 1;
    } else if (arg === '--topic' || arg === '-t') {
      opts.topic = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--topic=')) {
      const val = arg.slice('--topic='.length);
      if (!val.trim()) throw new Error('Missing value for --topic');
      opts.topic = val;
    } else if (arg === '--non-interactive') {
      opts.nonInteractive = true;
    } else if (arg === '--model') {
      opts.model = validateSafeOptionString(requireValue(arg, i), '--model');
      i += 1;
    } else if (arg === '--effort') {
      opts.effort = validateSafeOptionString(requireValue(arg, i), '--effort', 32);
      i += 1;
    } else if (arg === '--team') {
      opts.team = validateSafeOptionString(requireValue(arg, i), '--team', 256);
      i += 1;
    } else if (arg.startsWith('--team=')) {
      opts.team = validateSafeOptionString(arg.slice('--team='.length), '--team', 256);
    } else if (arg === '--timeout') {
      opts.timeoutSec = parseTimeoutSeconds(requireValue(arg, i));
      i += 1;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--stream') {
      opts.stream = true;
    } else if (arg === '--watch' || arg === '-w') {
      const next = argv[i + 1];
      if (opts.mode !== 'e2e' && next && !next.startsWith('-')) {
        opts.mode = 'watch';
        opts.watchDir = next;
        i += 1;
      } else {
        opts.watch = true;
      }
    } else if (arg === '--once') {
      opts.watchOnce = true;
    } else if (arg === '--interval') {
      const rawMs = requireValue(arg, i);
      const parsedMs = Number.parseInt(rawMs, 10);
      if (!Number.isFinite(parsedMs) || parsedMs < 250 || parsedMs > 60000) {
        throw new Error(`Invalid --interval '${rawMs}': expected integer milliseconds (250..60000)`);
      }
      opts.watchIntervalMs = parsedMs;
      i += 1;
    } else if (arg === '--full-auto' || arg === '--full-auto-pushback') {
      opts.fullAuto = true;
    } else if (arg === '--cleanup') {
      opts.cleanup = true;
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
    } else if (arg.startsWith('--out=')) {
      const val = arg.slice('--out='.length);
      if (!val) throw new Error('Missing value for --out');
      opts.outDir = val;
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
      'CrewFlashMob Real E2E Local-Agent Scenario Test Harness',
      '',
      'Usage:',
      '  # Live E2E runs (drives real local AI agent harnesses from scratch; persists outputs in ./crew-flashmob-e2e-runs/ or --out <dir>):',
      '  node scripts/run-scenarios.js --harnesses [--json]',
      '  node scripts/run-scenarios.js --list-topics [--json]',
      '  node scripts/run-scenarios.js --e2e <1..6|all|slug> [--harness <auto|codex|claude|gemini|grok|antigravity|cursor|copilot|opencode|pi>] [--watch] [--topic <1..5|slug|rotate|custom>] [--non-interactive] [--full-auto] [--out <dir>] [--model <m>] [--effort <e>] [--timeout <sec>] [--dry-run] [--stream] [--cleanup] [--report <path>|--no-report] [--json]',
      '',
      '  # Attach a live CLI monitor to any running or existing scenario workspace:',
      '  node scripts/run-scenarios.js --watch <dir> --scenario <1..6|slug> [--interval <ms>] [--once]',
      '',
      '  # Static fixture self-tests & manual sandbox helpers:',
      '  node scripts/run-scenarios.js --list [--json]',
      '  node scripts/run-scenarios.js --fixtures [--report <path>] [--json]',
      '  node scripts/run-scenarios.js --init <1..6|slug> --out <dir> [--topic <1..5|slug|rotate|custom>] [--harness <id>] [--force]',
      '  node scripts/run-scenarios.js --verify <dir> --scenario <1..6|slug> [--report <path>|--no-report] [--json]',
      '',
    ].join('\n')
  );
}

async function resolveTopicForScenarioRun(scenario, opts, { cwd, io }) {
  if (!scenario || !scenario.meta || !scenario.meta.supportsTopics) {
    return null;
  }
  const topics = loadExecutiveTopics();
  const statePath = resolveDefaultRotationStatePath(cwd);
  const stdinStream = (io && io.stdin) || process.stdin;
  const stdoutStream = (io && io.stdout) || process.stdout;
  const canPromptInteractive =
    !opts.topic &&
    !opts.json &&
    !opts.nonInteractive &&
    Boolean(stdinStream && stdinStream.isTTY && stdoutStream && stdoutStream.isTTY);

  if (canPromptInteractive) {
    return promptForTopicInteractive(topics, {
      statePath,
      advanceRotation: true,
      stdin: stdinStream,
      stdout: stdoutStream,
    });
  }
  return resolveTopicSelection(topics, opts.topic || 'rotate', {
    statePath,
    advanceRotation: true,
  });
}

async function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
  envOverride = null
) {
  const env = envOverride || (io && io.env) || process.env;
  const cwd = (io && io.cwd) ? path.resolve(io.cwd) : process.cwd();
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

  if (opts.mode === 'harnesses') {
    const detected = detectAvailableHarnesses(env);
    if (opts.json) {
      io.stdout.write(`${JSON.stringify({ harnesses: detected }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write('Detected Local Agent CLI Harnesses (for --e2e live runs):\n\n');
    for (const h of detected) {
      const icon = h.available ? '✓' : '○';
      io.stdout.write(`  ${icon} ${h.name.padEnd(24)} (${h.id.padEnd(11)}) : ${h.available ? h.binaryPath : `not found (${h.binary})`}\n`);
    }
    io.stdout.write('\nRun a real from-scratch E2E scenario:\n  node scripts/run-scenarios.js --e2e 1 --harness auto --stream\n');
    return 0;
  }

  if (opts.mode === 'topics') {
    const topics = loadExecutiveTopics();
    const statePath = resolveDefaultRotationStatePath(cwd);
    const nextIndex = readRotationIndex(topics, statePath);
    if (opts.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            scenarioId: '04-executive-ppt-deck',
            nextRotationIndex: nextIndex,
            nextTopicId: topics[nextIndex] ? topics[nextIndex].id : null,
            topics: topics.map((t, idx) => ({
              number: t.number,
              id: t.id,
              title: t.title,
              audience: t.audience,
              quarter: t.quarter,
              nextInRotation: idx === nextIndex,
            })),
          },
          null,
          2
        )}\n`
      );
      return 0;
    }
    io.stdout.write('Scenario 04 Rotating Senior-Executive Slide Deck Topics:\n\n');
    for (let i = 0; i < topics.length; i += 1) {
      const t = topics[i];
      const badge = i === nextIndex ? '  [next in rotation]' : '';
      io.stdout.write(`  ${t.number}. ${t.title} (${t.id})${badge}\n`);
      io.stdout.write(`     Audience: ${t.audience}\n`);
      io.stdout.write(`     Ask:      ${t.executiveAsk}\n\n`);
    }
    io.stdout.write('Steer or rotate Scenario 04 from the CLI:\n');
    io.stdout.write('  node scripts/run-scenarios.js --e2e 4 --harness auto --stream                     # interactive picker in TTY, auto-rotates in CI\n');
    io.stdout.write('  node scripts/run-scenarios.js --e2e 4 --harness codex --topic rotate --stream     # force next topic in rotation\n');
    io.stdout.write('  node scripts/run-scenarios.js --e2e 4 --harness codex --topic 2 --stream          # pick curated topic by number or slug\n');
    io.stdout.write('  node scripts/run-scenarios.js --e2e 4 --harness codex --topic "Your Custom Topic" # steer with your own topic\n');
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

  if (opts.mode === 'watch') {
    const scenario = resolveScenario(scenarios, opts.scenario);
    if (!scenario) {
      io.stderr.write(`Error: --watch <dir> requires --scenario <1..${scenarios.length}|slug>.\n`);
      return 1;
    }
    if (!opts.watchDir) {
      io.stderr.write('Error: --watch requires a workspace directory (or combine --watch with --e2e <scenario>).\n');
      return 1;
    }
    let targetDir;
    try {
      assertNoAncestorSymlinks(opts.watchDir, 'watch workspace directory');
      targetDir = path.resolve(cwd, opts.watchDir);
      const st = assertNotSymlinkIfExists(targetDir, 'watch workspace directory');
      if (!st || !st.isDirectory()) {
        io.stderr.write(`Error: Workspace directory not found: ${targetDir}\n`);
        return 1;
      }
    } catch (err) {
      io.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }

    const transcriptPath = path.join(targetDir, '.e2e-artifacts', 'agent-transcript.log');
    if (opts.watchOnce) {
      const board = readBoardSnapshot(targetDir, scenario.meta.slug);
      const raw = await scenario.verifyWorkspace(targetDir);
      const verification = normalizeResult(scenario, raw);
      const recentFiles = listWorkspaceFiles(targetDir);
      const topicTitle = verification.activeTopic ? verification.activeTopic.title : null;
      if (opts.json) {
        io.stdout.write(
          `${JSON.stringify({ mode: 'watch', scenarioId: scenario.id, sandboxDir: targetDir, board, verification, recentFiles }, null, 2)}\n`
        );
      } else {
        io.stdout.write(
          renderWatchFrame({
            scenario,
            harnessName: 'attached',
            sandboxDir: targetDir,
            topicTitle,
            elapsedMs: 0,
            board,
            verification,
            recentFiles,
            phaseLabel: verification.passed ? 'GOAL REACHED (PASS)' : 'IN PROGRESS',
          })
        );
      }
      return verification.passed ? 0 : 1;
    }

    const monitor = startLiveScenarioMonitor({
      scenario,
      harnessName: 'attached',
      sandboxDir: targetDir,
      transcriptPath,
      normalizeResult,
      stdout: io.stdout,
      intervalMs: opts.watchIntervalMs,
    });
    await monitor.renderNow('WATCHING (Ctrl-C to exit)');
    await new Promise((resolve) => {
      const stop = async () => {
        await monitor.stop('DETACHED');
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }

  if (opts.mode === 'e2e') {
    let selectedScenarios;
    let targetHarnesses;
    try {
      selectedScenarios = resolveScenarioSelection(scenarios, opts.scenario);
      if (selectedScenarios.length === 0) {
        throw new Error(`--e2e requires a scenario selector (1..${scenarios.length}, all, or slug)`);
      }
      targetHarnesses = resolveHarnessList(opts.harnessRaw, env, { harnessBin: opts.harnessBin });
    } catch (err) {
      io.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }

    const createdDefaultRoot = !opts.outDir;
    const harnessTag = targetHarnesses.map((h) => h.id).join('-');
    const outRoot = opts.outDir
      ? path.resolve(cwd, opts.outDir)
      : resolveDefaultE2eOutRoot(cwd, harnessTag);
    assertNoAncestorSymlinks(outRoot, 'E2E output root directory');
    fs.mkdirSync(outRoot, { recursive: true });

    const multiHarness = targetHarnesses.length > 1;
    const e2eRuns = [];
    for (const scenario of selectedScenarios) {
      let topicBrief = null;
      if (scenario.meta && scenario.meta.supportsTopics) {
        try {
          topicBrief = await resolveTopicForScenarioRun(scenario, opts, { cwd, io });
        } catch (err) {
          io.stderr.write(`Error: ${err.message}\n`);
          return 1;
        }
      }
      for (const harness of targetHarnesses) {
        const subName = multiHarness ? `${scenario.id}-${harness.id}` : scenario.id;
        const sandboxDir = path.join(outRoot, subName);
        if (!opts.json) {
          io.stdout.write(
            `\n==> [${opts.dryRun ? 'DRY-RUN' : 'E2E'}] Scenario 0${scenario.meta.number} (${scenario.meta.title}) via ${harness.name} (${harness.id}: ${harness.binaryPath})\n`
          );
          if (topicBrief) {
            io.stdout.write(`    Topic:      ${topicBrief.title} (${topicBrief.id} · mode=${topicBrief.selectionMode || 'default'})\n`);
          }
          io.stdout.write(`    Output dir: ${sandboxDir}\n`);
          if (!opts.dryRun) {
            io.stdout.write('    Seeding clean starter/ sandbox and running live local agent from scratch...\n');
          }
        }
        try {
          const run = await runLiveE2eScenario({
            scenario,
            harness,
            sandboxDir,
            topicBrief,
            force: opts.force || createdDefaultRoot,
            dryRun: opts.dryRun,
            timeoutSec: opts.timeoutSec,
            model: opts.model,
            effort: opts.effort,
            team: opts.team || null,
            env,
            streamOutput: opts.stream && !opts.json,
            watch: opts.watch && !opts.json,
            watchIntervalMs: opts.watchIntervalMs,
            fullAuto: opts.fullAuto,
            cleanup: opts.cleanup,
            createdTempRoot: createdDefaultRoot,
            writeReport: !opts.noReport,
            reportPath: null,
            io,
          });
          e2eRuns.push(run);
        } catch (err) {
          io.stderr.write(`Error running E2E (${scenario.id} / ${harness.id}): ${err.message}\n`);
          return 1;
        }
      }
    }

    let summaryReportFile = null;
    if (!opts.noReport && !opts.dryRun) {
      try {
        const targetSummary = opts.reportPath
          ? path.resolve(cwd, opts.reportPath)
          : path.join(outRoot, 'E2E_SUMMARY_REPORT.md');
        summaryReportFile = writeReportSafe(targetSummary, renderE2eSuiteMarkdownReport(e2eRuns));
      } catch (err) {
        io.stderr.write(`Error: ${err.message}\n`);
        return 1;
      }
    }

    const allOk = e2eRuns.every((r) => r.ok);

    if (opts.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            mode: 'e2e',
            dryRun: opts.dryRun,
            ok: allOk,
            outRoot,
            summaryReportFile,
            runs: e2eRuns.map((r) => ({
              scenarioId: r.scenario.id,
              title: r.scenario.meta.title,
              ...(r.topicBrief
                ? {
                    activeTopic: {
                      id: r.topicBrief.id,
                      title: r.topicBrief.title,
                      custom: Boolean(r.topicBrief.custom),
                      selectionMode: r.topicBrief.selectionMode || 'default',
                    },
                  }
                : {}),
              harness: r.harness,
              sandboxDir: r.sandboxDir,
              cleanedUp: r.cleanedUp,
              dryRun: r.dryRun,
              ok: r.ok,
              baselineFailedAsExpected: r.baselineFailedAsExpected,
              baseline: {
                passed: r.baseline.passed,
                passedCount: r.baseline.passedCount,
                totalCount: r.baseline.totalCount,
              },
              execution: r.execution,
              artifacts: {
                gitTracked: r.artifacts.gitTracked,
                created: r.artifacts.created,
                modified: r.artifacts.modified,
                deleted: r.artifacts.deleted,
                all: r.artifacts.all,
              },
              diffFile: r.diffFile,
              result: r.result,
              reportFile: r.reportFile,
            })),
          },
          null,
          2
        )}\n`
      );
    } else if (opts.dryRun) {
      for (const r of e2eRuns) {
        const topicLine = r.topicBrief
          ? `          Topic:    ${r.topicBrief.title} (${r.topicBrief.id} · mode=${r.topicBrief.selectionMode || 'default'})\n`
          : '';
        io.stdout.write(
          `[DRY-RUN] Scenario 0${r.scenario.meta.number} ready in ${r.sandboxDir}\n` +
            topicLine +
            `          Prompt:   ${r.promptFile}\n` +
            `          Baseline: ${r.baselineFailedAsExpected ? 'FAIL as expected' : 'UNEXPECTED PASS'} (${r.baseline.passedCount}/${r.baseline.totalCount})\n`
        );
      }
    } else {
      io.stdout.write('\nCrewFlashMob Live E2E Scenario Results\n');
      io.stdout.write('======================================\n\n');
      for (const r of e2eRuns) {
        io.stdout.write(
          `[${r.ok ? 'PASS' : 'FAIL'}] ${r.result.passedCount}/${r.result.totalCount} checks — Scenario 0${r.scenario.meta.number}: ${r.scenario.meta.title} (${r.harness.name})\n`
        );
        io.stdout.write(`       Sandbox:   ${r.sandboxDir}${r.cleanedUp ? ' (cleaned up)' : ''}\n`);
        io.stdout.write(
          `       Baseline:  ${r.baselineFailedAsExpected ? 'FAIL as expected' : 'UNEXPECTED PASS'} (${r.baseline.passedCount}/${r.baseline.totalCount})\n`
        );
        io.stdout.write(
          `       Agent:     exit=${r.execution.exitCode}${r.execution.timedOut ? ' TIMED OUT' : ''} · ${formatDuration(r.execution.durationMs)} · ${r.artifacts.all.length} file(s) developed from scratch\n`
        );
        for (const lane of r.result.lanes) {
          io.stdout.write(`         - ${lane.agent} (${lane.lane}): ${lane.passed ? 'PASS' : 'FAIL'} ${lane.passedCount}/${lane.totalCount}\n`);
          if (!lane.passed) {
            for (const c of lane.checks.filter((x) => !x.passed)) {
              io.stdout.write(`             ✗ ${c.label}${c.evidence ? ` (${c.evidence})` : ''}\n`);
            }
          }
        }
        io.stdout.write(`       Transcript:${r.execution.transcriptPath}\n`);
        if (r.diffFile) io.stdout.write(`       Diff:      ${r.diffFile}\n`);
        if (r.reportFile) io.stdout.write(`       Report:    ${r.reportFile}\n`);
        io.stdout.write('\n');
      }
      if (summaryReportFile) {
        io.stdout.write(`E2E outputs preserved in: ${outRoot}\n`);
        io.stdout.write(`Combined E2E summary report written to: ${summaryReportFile}\n`);
      }
    }
    return allOk ? 0 : 1;
  }

  if (opts.mode === 'init') {
    const scenario = resolveScenario(scenarios, opts.scenario);
    if (!scenario) {
      io.stderr.write(`Error: Unknown scenario '${opts.scenario || ''}'. Use 1..${scenarios.length} or a slug.\n`);
      return 1;
    }
    if (!opts.outDir) {
      io.stderr.write('Error: --init requires --out <directory>.\n');
      return 1;
    }
    try {
      const explicitHost = opts.harnessRaw && opts.harnessRaw !== 'auto' ? opts.harnessRaw : null;
      const topicBrief = scenario.meta && scenario.meta.supportsTopics
        ? await resolveTopicForScenarioRun(scenario, opts, { cwd, io })
        : null;
      const target = initScenarioSandbox(scenario, opts.outDir, {
        force: opts.force,
        host: explicitHost,
        topicBrief,
      });
      io.stdout.write(`Initialized Scenario 0${scenario.meta.number} (${scenario.meta.title}) in:\n  ${target}\n`);
      if (topicBrief) {
        io.stdout.write(`Active Topic: ${topicBrief.title} (${topicBrief.id} · mode=${topicBrief.selectionMode || 'default'})\n`);
      }
      io.stdout.write('\nNext steps:\n');
      io.stdout.write(
        `  - Run live end-to-end automatically with a local agent harness:\n     node scripts/run-scenarios.js --e2e ${scenario.meta.number} --harness auto --stream\n`
      );
      io.stdout.write(
        `  - Or run manually inside ${target} using PROMPT.md and verify with:\n     node scripts/run-scenarios.js --verify "${target}" --scenario ${scenario.meta.number}\n`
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
      io.stderr.write(`Error: --verify requires --scenario <1..${scenarios.length}|slug>.\n`);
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

  // Static fixture self-test (--fixtures / --all)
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
          mode: 'fixtures',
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
    io.stdout.write('\nCrewFlashMob Scenario Fixture Self-Test (Static Starter/Reference Controls)\n');
    io.stdout.write('=========================================================================\n\n');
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
      `Summary: ${allOk ? `ALL ${runs.length} FIXTURE CONTROLS VERIFIED` : 'FIXTURE SELF-TEST FAILED'} (${totalRefPassed}/${totalRefChecks} reference checks passed)\n`
    );
    io.stdout.write(
      `Note: This validates static starter/reference fixtures only. For live from-scratch local agent E2E runs:\n  node scripts/run-scenarios.js --e2e <1..${runs.length}|all> --harness auto --watch\n`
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
  resolveScenarioSelection,
  initScenarioSandbox,
  runFullSuite,
  runLiveE2eScenario,
  renderSingleMarkdownReport,
  renderE2eSuiteMarkdownReport,
  renderSuiteMarkdownReport,
  parseArgs,
  runCli,
};
