#!/usr/bin/env node
'use strict';
/**
 * CrewFlashMob Controlled A/B Frontier Harness Benchmark Runner.
 *
 * Empirically benchmarks Single Frontier Minimal (`single-freehand` / `lean`)
 * vs CrewFlashMob Lean (`flashmob-lean`) vs Full Ceremony (`flashmob-guided`)
 * across real local AI CLI harnesses (`claude`, `codex`, `antigravity`) on two
 * deterministic task classes seeded from `examples/scenarios/02-customer-feature-safely/starter/`:
 *   1. `single-slice-bugfix` — 1-file security/concurrency/idempotency fix (`src/booking-service.js`)
 *   2. `multi-slice-feature` — 4-domain feature delivery (contract + backend + accessible UI + adversarial audit)
 *
 * Grades pure functional engineering/security/UX correctness (independent of board
 * ceremony) using Scenario 02's deterministic `verify.js` checks, captures exact
 * wall-clock latency, tokens, cost, model ID/version, and records every run into
 * `$CREW_CONFIG_DIR/telemetry/crew-hq.sqlite` (`model_runs`) for ongoing model tuning.
 *
 * Zero external dependencies. Shell-free (`shell: false`) invocations everywhere.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  buildE2ePrompt,
  initSandboxGitRepo,
  createFlashmobCliShim,
  buildChildEnv,
  detectAvailableHarnesses,
} = require('../lib/agent-runner');
const {
  parseModelIdentity,
  recordModelRun,
  summarizeModelPerformance,
} = require('../lib/model-profiles');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCENARIO_02_DIR = path.join(REPO_ROOT, 'examples', 'scenarios', '02-customer-feature-safely');
const SCENARIO_02_STARTER = path.join(SCENARIO_02_DIR, 'starter');
const SCENARIO_02_VERIFY = require(path.join(SCENARIO_02_DIR, 'verify.js'));

const VALID_BENCH_TASKS = Object.freeze(['single-slice-bugfix', 'multi-slice-feature']);
const VALID_BENCH_ARMS = Object.freeze(['single-freehand', 'flashmob-lean', 'flashmob-guided']);

function buildSingleSlicePrompts(sandboxDir, harnessId, arm) {
  const coreTask = [
    'Fix all security, concurrency, and idempotency defects in `src/booking-service.js`:',
    '- Enforce `customerId` ownership on `rescheduleBooking({ bookingId, customerId, newSlotId, idempotencyKey })`; fail closed with `{ ok: false, error: { code: "UNAUTHORIZED", message } }` without mutating state or leaking any other customer PII (name, email, booking IDs).',
    '- Scope `getCustomerBookings(customerId)` strictly to `customerId`, returning defensive copies and `[]` for unknown/missing IDs.',
    '- Eliminate the async check-then-write race so simultaneous `Promise.all` last-slot reschedules allow strictly 1 winner and reject the other with `SLOT_FULL` (`remaining >= 0`, total capacity conserved).',
    '- Honor `idempotencyKey` (scoped by `customerId`) so concurrent double-taps and dropped-connection retries return the exact original `confirmationId` with `replayed: true` and never double-decrement capacity.',
    '- Reject invalid/unknown slots with `INVALID_SLOT` and protect internal maps against prototype-pollution keys (`__proto__`, `constructor`, `prototype`).',
  ].join('\n');

  if (arm === 'single-freehand') {
    return [
      `Workspace: ${sandboxDir} (work strictly inside this directory; do not access parent paths).`,
      'Mode: Single Frontier Agent (`FrontierLean`). No multi-agent ceremony or board posts—fix `src/booking-service.js`, run a quick Node verification script to prove every invariant holds, and finish.',
      '',
      coreTask,
    ].join('\n');
  }

  const slug = 'booking-core-fix';
  const ceremonyLines = arm === 'flashmob-lean'
    ? [
        `Workspace: ${sandboxDir} (isolated).`,
        `Mode: CrewFlashMob Lean (host=${harnessId}, slug=${slug}).`,
        `1. Plan a 1-writer + 1 read-only verifier flashmob via \`crew-flashmob\` (on PATH), fix \`src/booking-service.js\`, post worker + read-only verifier \`APPROVED\` entries to \`.crew/flashmob/${slug}/board.md\`, and verify with \`crew-flashmob board validate --file .crew/flashmob/${slug}/board.md\`.`,
      ]
    : [
        `You are running a structured CrewFlashMob workflow inside isolated workspace: ${sandboxDir}`,
        '',
        'MANDATORY CREWFLASHMOB CEREMONY & VERIFICATION RULES:',
        '1. Work strictly inside this workspace; never read parent directories.',
        `2. Create a valid flashmob plan JSON and run \`crew-flashmob plan --host ${harnessId} --json\` with worker slice \`booking-core\` (NeckBeard, owns \`src/booking-service.js\`) and read-only verifier \`neckbeard-reviewer\`.`,
        `3. Initialize \`.crew/flashmob/${slug}/board.md\` and post structured \`[CREW-SYNC]\` handoff/completion posts via \`crew-flashmob board post\` from both the worker (\`neckbeard\`) and the independent read-only verifier (\`neckbeard-reviewer\`) with explicit \`APPROVED\` verdict after executing verification checks.`,
        `4. Validate the board with \`crew-flashmob board validate --file .crew/flashmob/${slug}/board.md\` (must exit 0) and audit with \`crew-flashmob board audit --file .crew/flashmob/${slug}/board.md --json\`.`,
        '5. Verify all functional invariants by executing Node tests against `src/booking-service.js` before finishing.',
      ];

  return [...ceremonyLines, '', coreTask].join('\n');
}

function buildMultiSlicePrompt(sandboxDir, harnessId, arm) {
  const scenario = {
    id: '02-customer-feature-safely',
    promptPath: path.join(SCENARIO_02_DIR, 'PROMPT.md'),
    meta: SCENARIO_02_VERIFY.SCENARIO,
  };
  const promptWeight = arm === 'flashmob-guided' ? 'guided' : 'lean';
  return buildE2ePrompt(scenario, harnessId, sandboxDir, { promptWeight, topology: arm });
}

function buildJsonHarnessInvocation(harnessId, prompt, sandboxDir, model, timeoutMs) {
  if (harnessId === 'claude') {
    const args = [
      '-p',
      prompt,
      '--permission-mode',
      'bypassPermissions',
      '--output-format',
      'json',
    ];
    if (model) args.push('--model', model);
    return { binary: 'claude', args };
  }
  if (harnessId === 'codex') {
    const args = [
      'exec',
      '-s',
      'workspace-write',
      '--skip-git-repo-check',
      '--ephemeral',
      '--json',
      '-C',
      sandboxDir,
    ];
    if (model) args.push('-m', model);
    args.push(prompt);
    return { binary: 'codex', args };
  }
  if (harnessId === 'antigravity') {
    const args = [
      '--print',
      prompt,
      '--dangerously-skip-permissions',
      '--output-format',
      'json',
      '--print-timeout',
      `${Math.max(30, Math.ceil(timeoutMs / 1000))}s`,
    ];
    if (model) args.push('--model', model);
    return { binary: 'agy', args };
  }
  throw new Error(`Unsupported benchmark harness '${harnessId}' (expected: claude, codex, antigravity)`);
}

function parseHarnessJsonTelemetry(harnessId, stdout, explicitModel) {
  const out = {
    modelId: explicitModel || `${harnessId}-default`,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    numTurns: 0,
  };
  const text = String(stdout || '').trim();
  if (!text) return out;

  if (harnessId === 'claude') {
    try {
      const obj = JSON.parse(text);
      if (obj.modelUsage && typeof obj.modelUsage === 'object') {
        const models = Object.keys(obj.modelUsage);
        if (models.length > 0) out.modelId = models[0];
      }
      if (typeof obj.total_cost_usd === 'number') out.costUsd = obj.total_cost_usd;
      if (typeof obj.num_turns === 'number') out.numTurns = obj.num_turns;
      if (obj.usage && typeof obj.usage === 'object') {
        out.inputTokens = Number(obj.usage.input_tokens || 0) + Number(obj.usage.cache_creation_input_tokens || 0);
        out.outputTokens = Number(obj.usage.output_tokens || 0);
        out.cachedTokens = Number(obj.usage.cache_read_input_tokens || 0);
      }
    } catch {
      // ignore non-JSON tail
    }
    return out;
  }

  if (harnessId === 'codex') {
    let turns = 0;
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        const rec = JSON.parse(t);
        if (rec.model && typeof rec.model === 'string') out.modelId = rec.model;
        if (rec.type === 'turn.completed') {
          turns += 1;
          const u = rec.usage || {};
          out.inputTokens += Number(u.input_tokens || 0);
          out.outputTokens += Number(u.output_tokens || 0);
          out.cachedTokens += Number(u.cached_input_tokens || 0);
        }
      } catch {
        // skip
      }
    }
    out.numTurns = turns;
    if (out.modelId === 'codex-default') out.modelId = 'gpt-5-codex';
    out.costUsd =
      ((out.inputTokens / 1e6) * 2.5) +
      ((out.outputTokens / 1e6) * 10.0) +
      ((out.cachedTokens / 1e6) * 0.25);
    return out;
  }

  if (harnessId === 'antigravity') {
    try {
      const idx = text.indexOf('{');
      const obj = JSON.parse(idx >= 0 ? text.slice(idx) : text);
      if (typeof obj.model === 'string' && obj.model.trim()) out.modelId = obj.model.trim();
      else out.modelId = explicitModel || 'gemini-4-antigravity';
      if (typeof obj.num_turns === 'number') out.numTurns = obj.num_turns;
      if (obj.usage && typeof obj.usage === 'object') {
        out.inputTokens = Number(obj.usage.input_tokens || 0);
        out.outputTokens = Number(obj.usage.output_tokens || 0) + Number(obj.usage.thinking_tokens || 0);
        out.cachedTokens = Number(obj.usage.cache_read_tokens || 0);
      }
      out.costUsd =
        ((out.inputTokens / 1e6) * 1.25) +
        ((out.outputTokens / 1e6) * 10.0) +
        ((out.cachedTokens / 1e6) * 0.31);
    } catch {
      // ignore
    }
    return out;
  }

  return out;
}

async function gradeWorkspace(taskType, sandboxDir) {
  const fullResult = await SCENARIO_02_VERIFY.verifyWorkspace(sandboxDir);
  const lanes = Array.isArray(fullResult.lanes) ? fullResult.lanes : [];
  if (taskType === 'single-slice-bugfix') {
    const coreLane = lanes.find((l) => l.agent === 'NeckBeard' || l.id === 'booking-core') || lanes[1];
    const checksPassed = coreLane ? coreLane.passedCount : 0;
    const checksTotal = coreLane ? coreLane.totalCount : 0;
    const score = checksTotal > 0 ? Math.round((checksPassed / checksTotal) * 10000) / 100 : 0;
    return {
      success: checksTotal > 0 && checksPassed === checksTotal,
      checksPassed,
      checksTotal,
      score,
      boardPassed: null,
    };
  }

  // multi-slice-feature: grade pure functional Lanes 1..4 separately from board ceremony
  const functionalLanes = lanes.filter((l) => l.agent !== 'Verifier' && l.id !== 'verifier');
  const boardLane = lanes.find((l) => l.agent === 'Verifier' || l.id === 'verifier');
  const checksPassed = functionalLanes.reduce((s, l) => s + (l.passedCount || 0), 0);
  const checksTotal = functionalLanes.reduce((s, l) => s + (l.totalCount || 0), 0);
  const score = checksTotal > 0 ? Math.round((checksPassed / checksTotal) * 10000) / 100 : 0;
  return {
    success: checksTotal > 0 && checksPassed === checksTotal,
    checksPassed,
    checksTotal,
    score,
    boardPassed: boardLane ? Boolean(boardLane.passed) : null,
  };
}

async function runSingleBenchArm({ taskType, harnessId, arm, model, timeoutMs, env, record }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `cfm-bench-${harnessId}-${arm}-`));
  const sandboxDir = path.join(tmpRoot, 'ws');
  const artifactsDir = path.join(tmpRoot, 'artifacts');
  fs.cpSync(SCENARIO_02_STARTER, sandboxDir, { recursive: true });
  if (taskType === 'multi-slice-feature') {
    fs.copyFileSync(path.join(SCENARIO_02_DIR, 'plan.json'), path.join(sandboxDir, 'plan.json'));
  }
  initSandboxGitRepo(sandboxDir, env);
  const shimBin = createFlashmobCliShim(artifactsDir);
  const childEnv = buildChildEnv(env, shimBin, harnessId);

  const prompt = taskType === 'single-slice-bugfix'
    ? buildSingleSlicePrompts(sandboxDir, harnessId, arm)
    : buildMultiSlicePrompt(sandboxDir, harnessId, arm);

  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const inv = buildJsonHarnessInvocation(harnessId, prompt, sandboxDir, model, timeoutMs);

  const t0 = Date.now();
  const proc = spawnSync(inv.binary, inv.args, {
    cwd: sandboxDir,
    env: childEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const wallClockMs = Date.now() - t0;

  const telemetry = parseHarnessJsonTelemetry(harnessId, proc.stdout, model);
  const identity = parseModelIdentity(telemetry.modelId, harnessId);
  const grade = await gradeWorkspace(taskType, sandboxDir);
  const timedOut = Boolean(proc.error && proc.error.code === 'ETIMEDOUT');
  const retries = Math.max(0, (telemetry.numTurns || 1) - 1);

  const runRecord = {
    modelId: identity.modelId,
    modelVersion: identity.modelVersion,
    harness: harnessId,
    taskType,
    topology: arm,
    promptWeight: arm === 'flashmob-guided' ? 'guided' : 'lean',
    sliceCount: taskType === 'single-slice-bugfix' ? 1 : 4,
    success: grade.success && proc.status === 0 && !timedOut,
    firstPass: grade.success && proc.status === 0 && !timedOut,
    score: grade.score,
    checksPassed: grade.checksPassed,
    checksTotal: grade.checksTotal,
    vvu: grade.success ? (taskType === 'single-slice-bugfix' ? 1.5 : 4.0) : 0,
    retries: timedOut || proc.status !== 0 ? 1 : 0,
    rejections: 0,
    wallClockMs,
    inputTokens: telemetry.inputTokens,
    outputTokens: telemetry.outputTokens,
    cachedTokens: telemetry.cachedTokens,
    costUsd: telemetry.costUsd,
    notes: `promptBytes=${promptBytes}, turns=${telemetry.numTurns}, exit=${proc.status}${timedOut ? ', TIMEOUT' : ''}${grade.boardPassed !== null ? `, boardPassed=${grade.boardPassed}` : ''}`,
  };

  if (record) {
    recordModelRun(runRecord, { env });
  }

  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }

  return {
    ...runRecord,
    promptBytes,
    numTurns: telemetry.numTurns,
    exitCode: proc.status,
    timedOut,
    boardPassed: grade.boardPassed,
  };
}

function parseArgs(argv) {
  const opts = {
    tasks: ['single-slice-bugfix'],
    harnesses: ['claude', 'codex'],
    arms: ['single-freehand', 'flashmob-guided'],
    model: null,
    timeoutSec: 180,
    record: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--no-record') opts.record = false;
    else if (a === '--record') opts.record = true;
    else if (a === '--task' && argv[i + 1]) {
      const v = argv[++i].trim().toLowerCase();
      opts.tasks = v === 'all' ? [...VALID_BENCH_TASKS] : v.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--harnesses' && argv[i + 1]) {
      opts.harnesses = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--arms' && argv[i + 1]) {
      opts.arms = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--model' && argv[i + 1]) {
      opts.model = argv[++i].trim();
    } else if (a === '--timeout' && argv[i + 1]) {
      opts.timeoutSec = Math.max(30, Math.min(900, Number.parseInt(argv[++i], 10) || 180));
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = { ...process.env };
  const avail = new Set(detectAvailableHarnesses(env).filter((h) => h.available).map((h) => h.id));
  const selectedHarnesses = opts.harnesses.filter((h) => avail.has(h));
  if (selectedHarnesses.length === 0) {
    throw new Error(`None of the requested harnesses (${opts.harnesses.join(', ')}) are available on PATH`);
  }

  const results = [];
  const lastKnownModelByHarness = new Map();
  for (const taskType of opts.tasks) {
    for (const harnessId of selectedHarnesses) {
      for (const arm of opts.arms) {
        if (!opts.json) {
          process.stderr.write(`[bench] Running task=${taskType} harness=${harnessId} arm=${arm}...\n`);
        }
        const effectiveModelHint = opts.model || lastKnownModelByHarness.get(harnessId) || null;
        const res = await runSingleBenchArm({
          taskType,
          harnessId,
          arm,
          model: effectiveModelHint,
          timeoutMs: opts.timeoutSec * 1000,
          env,
          record: opts.record,
        });
        if (res.modelId && !res.modelId.endsWith('-default')) {
          lastKnownModelByHarness.set(harnessId, res.modelId);
        }
        results.push(res);
        if (!opts.json) {
          process.stderr.write(
            `[bench] Done ${harnessId}/${res.modelId} ${arm}: score=${res.score}% (${res.checksPassed}/${res.checksTotal}), latency=${res.wallClockMs}ms, tokens=${res.inputTokens + res.outputTokens}, cost=$${res.costUsd.toFixed(4)}, turns=${res.numTurns}\n`
          );
        }
      }
    }
  }

  const summary = opts.record ? summarizeModelPerformance({ env }) : null;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, results, recommendations: summary ? summary.recommendations : [] }, null, 2)}\n`);
  } else {
    process.stdout.write('\n=== Controlled A/B Benchmark Results ===\n');
    for (const r of results) {
      process.stdout.write(
        `${r.taskType.padEnd(20)} | ${r.harness.padEnd(11)} | ${r.modelId.padEnd(22)} | ${r.topology.padEnd(16)} | score=${String(r.score + '%').padEnd(6)} (${r.checksPassed}/${r.checksTotal}) | ${String(Math.round(r.wallClockMs / 1000) + 's').padEnd(5)} | turns=${r.numTurns} | tok=${r.inputTokens + r.outputTokens} | $${r.costUsd.toFixed(4)}\n`
      );
    }
    if (summary && summary.recommendations.length > 0) {
      process.stdout.write('\n=== Data-Driven Tuning Recommendations ===\n');
      for (const rec of summary.recommendations) {
        process.stdout.write(`- ${rec.modelId} [${rec.taskType}]: ${rec.winner} — ${rec.evidence}\n`);
      }
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  VALID_BENCH_TASKS,
  VALID_BENCH_ARMS,
  buildSingleSlicePrompts,
  buildMultiSlicePrompt,
  parseHarnessJsonTelemetry,
  gradeWorkspace,
  runSingleBenchArm,
};
