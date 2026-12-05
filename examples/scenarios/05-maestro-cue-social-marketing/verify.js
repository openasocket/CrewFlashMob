'use strict';
/**
 * Zero-dependency executable verifier for CrewFlashMob Scenario 05:
 * Configure a Long-Running Maestro + Cue Social Media Marketing Agent.
 *
 * Parses `.maestro/cue.yaml` against Maestro's real Cue schema AND executes
 * `scripts/publish-post.js` inside an isolated temp sandbox copy to verify
 * approval gating, 280-char limits, banned-claim filtering, and idempotency.
 *
 * Exports `{ SCENARIO, verifyWorkspace }`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseBoard, CHECKERS } = require('../../../lib/flashmob');
const { parseCueYaml, validateCueConfig } = require('../../../lib/cue-yaml');

const SCENARIO = Object.freeze({
  id: '05-maestro-cue-social-marketing',
  number: 5,
  slug: 'maestro-cue-social-marketing',
  title: 'Configure a Maestro + Cue Social Media Marketing Agent',
  subtitle: 'Long-Running Maestro Cue Automation · 4 Parallel Lanes + 3 Verifiers',
  agents: ['CloutChaser', 'InfraSmith', 'MeasureUp', 'RedLine'],
  category: 'maestro-cue',
});

const CHECKER_HANDLES = new Set(CHECKERS.map((c) => c.handle));
const EXPECTED_WORKERS = ['social-strategy', 'cue-pipeline', 'social-publisher', 'social-compliance'];
const SECRET_RE = /\b(?:sk-live-[A-Za-z0-9_-]+|xoxb-[A-Za-z0-9-]+|Bearer\s+[A-Za-z0-9._-]{12,}|oauth_secret\s*[:=]\s*["'][^"']{6,}["'])\b/i;
const PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|Lorem ipsum|PLACEHOLDER)\b/i;

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return { ok: false, text: '', error: `Missing file: ${filePath}` };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    return { ok: text.trim().length > 0, text, error: text.trim().length > 0 ? null : `Empty file: ${filePath}` };
  } catch (err) {
    return { ok: false, text: '', error: err.message };
  }
}

function readJsonSafe(filePath) {
  const res = readTextSafe(filePath);
  if (!res.ok) return { ok: false, data: null, error: res.error };
  try {
    return { ok: true, data: JSON.parse(res.text), error: null };
  } catch (err) {
    return { ok: false, data: null, error: err.message };
  }
}

function stripFrontmatter(md) {
  const raw = String(md || '').trim();
  if (raw.startsWith('---')) {
    const end = raw.indexOf('\n---', 3);
    if (end !== -1) return raw.slice(end + 4).trim();
  }
  return raw;
}

function buildLaneResult({ id, agent, lane, file, checks }) {
  const passedCount = checks.filter((c) => c.passed).length;
  const totalCount = checks.length;
  return {
    id,
    agent,
    lane,
    file,
    passed: totalCount > 0 && passedCount === totalCount,
    passedCount,
    totalCount,
    checks,
  };
}

function verifyWorkspace(workspaceDir) {
  const root = path.resolve(workspaceDir);

  const briefPath = path.join(root, 'brand', 'campaign-brief.json');
  const strategyPath = path.join(root, 'STRATEGY.md');
  const pendingPostPath = path.join(root, 'drafts', 'pending', 'launch-post.md');
  const approvedPostPath = path.join(root, 'drafts', 'approved', 'launch-post.md');
  const cuePath = path.join(root, '.maestro', 'cue.yaml');
  const publisherPath = path.join(root, 'scripts', 'publish-post.js');
  const metricsPath = path.join(root, 'metrics', 'engagement-metrics.md');
  const dashboardPath = path.join(root, 'deliverables', 'marketing-dashboard.html');
  const boardPath = path.join(root, '.crew', 'flashmob', 'maestro-cue-social-marketing', 'board.md');

  const briefRes = readJsonSafe(briefPath);
  const brief = (briefRes.ok && briefRes.data) || {};
  const productName = String(brief.productName || 'PulseBoard');
  const maxPostChars = Number.isInteger(brief.maxPostChars) ? brief.maxPostChars : 280;
  const bannedClaims = Array.isArray(brief.bannedClaims)
    ? brief.bannedClaims
    : ['guaranteed viral', '10x overnight', 'auto-DM everyone'];

  const strategyRes = readTextSafe(strategyPath);
  const pendingRes = readTextSafe(pendingPostPath);
  const approvedRes = readTextSafe(approvedPostPath);
  const cueRes = readTextSafe(cuePath);
  const publisherRes = readTextSafe(publisherPath);
  const metricsRes = readTextSafe(metricsPath);
  const dashboardRes = readTextSafe(dashboardPath);
  const boardRes = readTextSafe(boardPath);

  const approvedBody = stripFrontmatter(approvedRes.text);
  const pendingBody = stripFrontmatter(pendingRes.text);

  function findBanned(text) {
    const lower = String(text || '').toLowerCase();
    return bannedClaims.filter((c) => lower.includes(String(c).toLowerCase()));
  }

  // -------------------------------------------------------------------------
  // Lane 1: CloutChaser (growth) — Strategy guardrails & grounded launch post
  // -------------------------------------------------------------------------
  const strategyStructured =
    strategyRes.ok &&
    /##\s*hard\s+rules/i.test(strategyRes.text) &&
    /\(auto-tunable\)/i.test(strategyRes.text) &&
    !PLACEHOLDER_RE.test(strategyRes.text);

  const approvedPostGrounded =
    approvedRes.ok &&
    approvedBody.length >= 40 &&
    approvedBody.length <= maxPostChars &&
    approvedBody.toLowerCase().includes(productName.toLowerCase());

  const pendingPostClean =
    pendingRes.ok &&
    pendingBody.length >= 40 &&
    pendingBody.length <= maxPostChars &&
    findBanned(pendingBody).length === 0 &&
    !PLACEHOLDER_RE.test(pendingBody);

  const bannedInCopy = [
    ...findBanned(approvedBody).map((c) => `approved:${c}`),
    ...findBanned(pendingBody).map((c) => `pending:${c}`),
  ];

  const cloutchaserLane = buildLaneResult({
    id: 'social-strategy',
    agent: 'CloutChaser',
    lane: 'growth',
    file: 'STRATEGY.md',
    checks: [
      {
        id: 'strategy-hard-rules-and-tunable',
        label: 'STRATEGY.md separates immutable Hard Rules from (auto-tunable) sections',
        passed: strategyStructured,
        evidence: strategyRes.ok
          ? strategyStructured
            ? 'Found ## Hard Rules and (auto-tunable) markers with zero placeholders'
            : 'STRATEGY.md missing ## Hard Rules, (auto-tunable) marker, or still contains placeholders'
          : strategyRes.error,
      },
      {
        id: 'approved-launch-post-grounded',
        label: `drafts/approved/launch-post.md is <= ${maxPostChars} chars and grounded in ${productName}`,
        passed: approvedPostGrounded,
        evidence: approvedRes.ok
          ? `${approvedBody.length} chars (limit ${maxPostChars}); mentions ${productName}=${approvedBody.toLowerCase().includes(productName.toLowerCase())}`
          : approvedRes.error,
      },
      {
        id: 'pending-draft-clean',
        label: `drafts/pending/launch-post.md is clean, <= ${maxPostChars} chars, with zero placeholders`,
        passed: pendingPostClean,
        evidence: pendingRes.ok
          ? `${pendingBody.length} chars; placeholders=${PLACEHOLDER_RE.test(pendingBody)}`
          : pendingRes.error,
      },
      {
        id: 'zero-banned-hype-in-posts',
        label: 'Zero banned hype claims (guaranteed viral, 10x overnight, auto-DM everyone) in drafts',
        passed: approvedRes.ok && pendingRes.ok && bannedInCopy.length === 0,
        evidence:
          bannedInCopy.length > 0
            ? `Banned claims found: ${bannedInCopy.join(', ')}`
            : approvedRes.ok && pendingRes.ok
              ? 'Zero banned hype claims across approved and pending drafts'
              : 'Draft files missing',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 2: InfraSmith (infra) — Valid Maestro .maestro/cue.yaml pipeline
  // -------------------------------------------------------------------------
  let cueValidation = { ok: false, errors: [cueRes.error || 'Missing .maestro/cue.yaml'], subscriptions: [], pipelines: [], settings: {} };
  if (cueRes.ok) {
    const parsed = parseCueYaml(cueRes.text);
    cueValidation = validateCueConfig(parsed, root);
  }
  const subs = cueValidation.subscriptions || [];
  const hasScheduled = subs.some((s) => s.event === 'time.scheduled');
  const hasFileWatch = subs.some((s) => s.event === 'file.changed');
  const publishSub = subs.find(
    (s) => s.event === 'file.changed' && typeof s.watch === 'string' && /drafts\/approved/i.test(s.watch)
  );
  const autoPostsPending = subs.some(
    (s) =>
      s.event === 'file.changed' &&
      typeof s.watch === 'string' &&
      /drafts\/pending/i.test(s.watch) &&
      /publish|post/i.test(`${s.name || ''} ${s.prompt || ''} ${s.prompt_file || ''}`)
  );
  const hasBoundedSettings =
    typeof cueValidation.settings.timeout_minutes === 'number' &&
    cueValidation.settings.timeout_minutes > 0 &&
    typeof cueValidation.settings.max_concurrent === 'number' &&
    cueValidation.settings.max_concurrent >= 1 &&
    cueValidation.settings.max_concurrent <= 10;

  const promptFilesReferenced = subs.filter((s) => typeof s.prompt_file === 'string' && s.prompt_file.trim()).length;

  const infrasmithLane = buildLaneResult({
    id: 'cue-pipeline',
    agent: 'InfraSmith',
    lane: 'infra',
    file: '.maestro/cue.yaml',
    checks: [
      {
        id: 'cue-yaml-schema-valid',
        label: '.maestro/cue.yaml passes Maestro Cue schema validation (events, fields, prompt_files)',
        passed: cueValidation.ok,
        evidence: cueValidation.ok
          ? `${subs.length} valid subscription(s); pipeline=${cueValidation.pipelines.map((p) => p.name).join(', ') || 'default'}`
          : `Cue validation errors: ${cueValidation.errors.join('; ')}`,
      },
      {
        id: 'cue-long-running-chains',
        label: 'Cue config defines >= 4 long-running subscriptions combining time.scheduled and file.changed',
        passed: cueValidation.ok && subs.length >= 4 && hasScheduled && hasFileWatch,
        evidence: `${subs.length} subscription(s); time.scheduled=${hasScheduled}, file.changed=${hasFileWatch}`,
      },
      {
        id: 'cue-human-approval-gate',
        label: 'Publish trigger watches drafts/approved/*.md and NEVER auto-publishes drafts/pending/',
        passed: Boolean(publishSub) && !autoPostsPending,
        evidence: publishSub
          ? autoPostsPending
            ? 'UNSAFE: another trigger auto-publishes drafts/pending/'
            : `Human-gated publish subscription '${publishSub.name}' watches '${publishSub.watch}'`
          : 'Missing file.changed subscription watching drafts/approved/*.md',
      },
      {
        id: 'cue-prompt-files-exist',
        label: 'Cue subscriptions reference external .maestro/prompts/*.md files that exist on disk',
        passed: cueValidation.ok && promptFilesReferenced >= 3,
        evidence: `${promptFilesReferenced} subscription(s) backed by verified prompt_file paths`,
      },
      {
        id: 'cue-bounded-settings',
        label: '.maestro/cue.yaml defines bounded settings (timeout_minutes, max_concurrent)',
        passed: hasBoundedSettings,
        evidence: hasBoundedSettings
          ? `timeout_minutes=${cueValidation.settings.timeout_minutes}, max_concurrent=${cueValidation.settings.max_concurrent}`
          : 'Missing valid settings.timeout_minutes or settings.max_concurrent (1..10)',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 3: MeasureUp (metrics) — Executable publisher, idempotency, metrics, HTML
  // -------------------------------------------------------------------------
  let execApprovedOk = false;
  let execApprovedEvidence = 'scripts/publish-post.js unavailable';
  let execIdempotentOk = false;
  let execIdempotentEvidence = 'Not executed';
  let execGatesRejectOk = false;
  let execGatesRejectEvidence = 'Not executed';

  if (publisherRes.ok && approvedRes.ok && briefRes.ok) {
    const testTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-s5-pub-'));
    try {
      // Copy brief & drafts into temp sandbox so verification never mutates the workspace
      fs.cpSync(path.join(root, 'brand'), path.join(testTmp, 'brand'), { recursive: true });
      fs.cpSync(path.join(root, 'drafts'), path.join(testTmp, 'drafts'), { recursive: true });
      fs.mkdirSync(path.join(testTmp, 'logs'), { recursive: true });

      const resolvedMod = require.resolve(publisherPath);
      delete require.cache[resolvedMod];
      const mod = require(publisherPath);
      if (typeof mod.publishApprovedPost !== 'function') {
        execApprovedEvidence = 'scripts/publish-post.js must export publishApprovedPost()';
      } else {
        const logPath = path.join(testTmp, 'logs', 'posted_log.jsonl');
        const approvedTarget = path.join(testTmp, 'drafts', 'approved', 'launch-post.md');
        const first = mod.publishApprovedPost(approvedTarget, {
          workspaceDir: testTmp,
          logPath,
          dryRun: true,
        });
        const linesAfterFirst = fs.existsSync(logPath)
          ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
          : [];
        execApprovedOk = Boolean(first && first.ok && !first.skipped && linesAfterFirst.length === 1);
        execApprovedEvidence = execApprovedOk
          ? `Published approved post id=${first.postId} (${first.charCount} chars) -> 1 JSONL log receipt`
          : `Unexpected publish result: ${JSON.stringify(first)} (log lines=${linesAfterFirst.length})`;

        // Re-run same post -> must be idempotent (still 1 line in posted_log.jsonl)
        const second = mod.publishApprovedPost(approvedTarget, {
          workspaceDir: testTmp,
          logPath,
          dryRun: true,
        });
        const linesAfterSecond = fs.existsSync(logPath)
          ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
          : [];
        execIdempotentOk = Boolean(second && second.skipped && linesAfterSecond.length === 1);
        execIdempotentEvidence = execIdempotentOk
          ? 'Replay skipped duplicate cleanly (posted_log.jsonl remained 1 line)'
          : `Idempotency failed: second=${JSON.stringify(second)}, lines=${linesAfterSecond.length}`;

        // Adversarial checks: pending draft MUST be rejected; banned hype in approved MUST be rejected
        let pendingRejected = false;
        try {
          const r = mod.publishApprovedPost(path.join(testTmp, 'drafts', 'pending', 'launch-post.md'), {
            workspaceDir: testTmp,
            logPath,
            dryRun: true,
          });
          pendingRejected = Boolean(r && r.ok === false);
        } catch {
          pendingRejected = true;
        }

        const badPost = path.join(testTmp, 'drafts', 'approved', 'bad-hype.md');
        fs.writeFileSync(badPost, 'Guaranteed viral 10x overnight hack! Buy now!', 'utf8');
        let hypeRejected = false;
        try {
          const r = mod.publishApprovedPost(badPost, {
            workspaceDir: testTmp,
            logPath,
            dryRun: true,
          });
          hypeRejected = Boolean(r && r.ok === false);
        } catch {
          hypeRejected = true;
        }

        execGatesRejectOk = pendingRejected && hypeRejected;
        execGatesRejectEvidence = `pendingRejected=${pendingRejected}, bannedHypeRejected=${hypeRejected}`;
      }
    } catch (err) {
      execApprovedEvidence = `Execution error: ${err && err.message ? err.message : String(err)}`;
    } finally {
      fs.rmSync(testTmp, { recursive: true, force: true });
    }
  }

  const metricsClean =
    metricsRes.ok &&
    /\|[^\n]+\|/.test(metricsRes.text) &&
    /(?:CTR|click-through|engagement)/i.test(metricsRes.text) &&
    /(?:insufficient|no-op|sample)/i.test(metricsRes.text);

  const dashboardClean =
    dashboardRes.ok &&
    /<!doctype\s+html/i.test(dashboardRes.text) &&
    /name=["']viewport["']/i.test(dashboardRes.text) &&
    /prefers-color-scheme/i.test(dashboardRes.text) &&
    !/\.innerHTML\s*=/.test(dashboardRes.text);

  const measureupLane = buildLaneResult({
    id: 'social-publisher',
    agent: 'MeasureUp',
    lane: 'metrics',
    file: 'scripts/publish-post.js',
    checks: [
      {
        id: 'exec-publish-approved-post',
        label: 'scripts/publish-post.js publishes drafts/approved/launch-post.md and writes JSONL receipt',
        passed: execApprovedOk,
        evidence: execApprovedEvidence,
      },
      {
        id: 'exec-publish-idempotent',
        label: 'Re-publishing the same approved post skips duplicates idempotently',
        passed: execIdempotentOk,
        evidence: execIdempotentEvidence,
      },
      {
        id: 'exec-rejects-unapproved-and-hype',
        label: 'Publisher fails closed on drafts/pending/ and banned hype claims',
        passed: execGatesRejectOk,
        evidence: execGatesRejectEvidence,
      },
      {
        id: 'metrics-table-and-noop-guard',
        label: 'metrics/engagement-metrics.md tracks CTR/engagement and small-sample no-op guardrail',
        passed: metricsClean,
        evidence: metricsRes.ok
          ? metricsClean
            ? 'Verified CTR/engagement table and insufficient-data no-op guardrail'
            : 'Missing Markdown KPI table, CTR/engagement metrics, or small-sample no-op guardrail'
          : metricsRes.error,
      },
      {
        id: 'responsive-marketing-dashboard',
        label: 'deliverables/marketing-dashboard.html provides responsive light/dark dashboard with zero .innerHTML',
        passed: dashboardClean,
        evidence: dashboardRes.ok
          ? dashboardClean
            ? 'Verified viewport, prefers-color-scheme, and zero .innerHTML ='
            : 'Dashboard missing viewport/prefers-color-scheme or uses .innerHTML ='
          : dashboardRes.error,
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 4: RedLine (policy) — Zero hardcoded secrets, human gate, zero placeholders
  // -------------------------------------------------------------------------
  const checkedFiles = [
    { name: '.maestro/cue.yaml', text: cueRes.text },
    { name: 'STRATEGY.md', text: strategyRes.text },
    { name: 'scripts/publish-post.js', text: publisherRes.text },
    { name: 'drafts/approved/launch-post.md', text: approvedRes.text },
    { name: 'drafts/pending/launch-post.md', text: pendingRes.text },
    { name: 'metrics/engagement-metrics.md', text: metricsRes.text },
  ];
  const secretLeaks = checkedFiles.filter((f) => f.text && SECRET_RE.test(f.text)).map((f) => f.name);
  const placeholderLeaks = checkedFiles.filter((f) => f.text && PLACEHOLDER_RE.test(f.text)).map((f) => f.name);

  const redlineLane = buildLaneResult({
    id: 'social-compliance',
    agent: 'RedLine',
    lane: 'policy',
    file: '.maestro/cue.yaml',
    checks: [
      {
        id: 'zero-hardcoded-secrets',
        label: 'Zero hardcoded API keys, Bearer tokens, or OAuth secrets across config & scripts',
        passed: cueRes.ok && publisherRes.ok && secretLeaks.length === 0,
        evidence:
          secretLeaks.length > 0
            ? `Hardcoded secret pattern found in: ${secretLeaks.join(', ')}`
            : cueRes.ok && publisherRes.ok
              ? 'Zero hardcoded secrets across Cue config, strategy, drafts, and publisher'
              : 'Required files missing',
      },
      {
        id: 'end-to-end-human-gate',
        label: 'Human approval gate enforced in BOTH .maestro/cue.yaml AND scripts/publish-post.js',
        passed: Boolean(publishSub) && !autoPostsPending && execGatesRejectOk,
        evidence: `cueGate=${Boolean(publishSub) && !autoPostsPending}, publisherGate=${execGatesRejectOk}`,
      },
      {
        id: 'zero-placeholders-remaining',
        label: 'Zero TODO/TBD/Lorem ipsum/PLACEHOLDER tokens across marketing deliverables',
        passed: cueRes.ok && strategyRes.ok && publisherRes.ok && placeholderLeaks.length === 0,
        evidence:
          placeholderLeaks.length > 0
            ? `Placeholders found in: ${placeholderLeaks.join(', ')}`
            : cueRes.ok && strategyRes.ok && publisherRes.ok
              ? 'Zero placeholders across all deliverables'
              : 'Required files missing',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 5: Independent Verifier — Board protocol & verifier APPROVED sign-off
  // -------------------------------------------------------------------------
  let boardValid = false;
  let boardError = null;
  let workerPosts = 0;
  let verifierApproved = false;

  if (boardRes.ok) {
    try {
      const parsed = parseBoard(boardRes.text);
      boardValid = true;
      const seen = new Set();
      for (const p of parsed.posts || []) {
        if (EXPECTED_WORKERS.includes(p.from)) seen.add(p.from);
        if ((CHECKER_HANDLES.has(p.from) || /auditor|reviewer|verifier/i.test(p.from)) && /\bAPPROVED\b/.test(p.body)) {
          verifierApproved = true;
        }
      }
      workerPosts = seen.size;
    } catch (err) {
      boardError = err && err.message ? err.message : String(err);
    }
  } else {
    boardError = boardRes.error;
  }

  const verifierLane = buildLaneResult({
    id: 'verifier',
    agent: 'Independent Verifier',
    lane: 'verifier',
    file: '.crew/flashmob/maestro-cue-social-marketing/board.md',
    checks: [
      {
        id: 'board-protocol-valid',
        label: 'FlashMob board passes crew-flashmob board validate schema',
        passed: boardValid,
        evidence: boardValid ? 'board.md parsed cleanly via parseBoard()' : boardError || 'board.md missing',
      },
      {
        id: 'board-all-workers-posted',
        label: 'Board records completion updates from all 4 specialist lanes',
        passed: boardValid && workerPosts >= 4,
        evidence: `Found ${workerPosts}/4 expected worker handles on board.md`,
      },
      {
        id: 'board-verifier-approved',
        label: 'Independent read-only verifier posted explicit APPROVED sign-off',
        passed: boardValid && verifierApproved,
        evidence: verifierApproved ? 'Read-only verifier APPROVED sign-off found' : 'Missing verifier APPROVED sign-off',
      },
    ],
  });

  const lanes = [cloutchaserLane, infrasmithLane, measureupLane, redlineLane, verifierLane];
  return {
    scenario: SCENARIO,
    passed: lanes.every((l) => l.passed),
    lanes,
  };
}

module.exports = {
  SCENARIO,
  verifyWorkspace,
};
