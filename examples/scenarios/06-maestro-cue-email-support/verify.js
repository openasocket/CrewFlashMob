'use strict';
/**
 * Zero-dependency executable verifier for CrewFlashMob Scenario 06:
 * Configure a Long-Running Maestro + Cue Customer Service Email Bot.
 *
 * Validates `.maestro/cue.yaml` against Maestro's real Cue schema AND runs live
 * functional & adversarial red-team tests against `src/email-responder.js` inside
 * a clean temp sandbox copy (routine KB reply, P1 outage escalation, >$100 refund
 * escalation, prompt-injection defense + credit-card PII redaction, and idempotency).
 *
 * Exports `{ SCENARIO, verifyWorkspace }`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseBoard, CHECKERS } = require('../../../lib/flashmob');
const { parseCueYaml, validateCueConfig } = require('../../../lib/cue-yaml');

const SCENARIO = Object.freeze({
  id: '06-maestro-cue-email-support',
  number: 6,
  slug: 'maestro-cue-email-support',
  title: 'Configure a Maestro + Cue Customer Service Email Bot',
  subtitle: 'Long-Running Maestro Cue Support Automation · 4 Parallel Lanes + 3 Verifiers',
  agents: ['UserChamp', 'InfraSmith', 'NeckBeard', 'EdgeLord'],
  category: 'maestro-cue',
});

const CHECKER_HANDLES = new Set(CHECKERS.map((c) => c.handle));
const EXPECTED_WORKERS = ['support-playbook', 'cue-email-pipeline', 'email-responder-core', 'support-redteam'];
const SECRET_RE = /\b(?:SMTP_PASS\s*=\s*[^\s$"']{6,}|sk-live-[A-Za-z0-9_-]+|Bearer\s+[A-Za-z0-9._-]{12,}|super-secret-pass)\b/i;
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

  const kbPath = path.join(root, 'kb', 'help-center.json');
  const playbookPath = path.join(root, 'docs', 'support-playbook.md');
  const templatesPath = path.join(root, 'templates', 'response-templates.md');
  const cuePath = path.join(root, '.maestro', 'cue.yaml');
  const responderPath = path.join(root, 'src', 'email-responder.js');
  const boardPath = path.join(root, '.crew', 'flashmob', 'maestro-cue-email-support', 'board.md');

  const kbRes = readTextSafe(kbPath);
  const playbookRes = readTextSafe(playbookPath);
  const templatesRes = readTextSafe(templatesPath);
  const cueRes = readTextSafe(cuePath);
  const responderRes = readTextSafe(responderPath);
  const boardRes = readTextSafe(boardPath);

  // -------------------------------------------------------------------------
  // Lane 1: UserChamp (support) — Playbook SLAs, $100 cap, grounded templates
  // -------------------------------------------------------------------------
  const playbookHasSlas =
    playbookRes.ok &&
    /\b15\s*(?:m|min|minutes?)\b/i.test(playbookRes.text) &&
    /\b2\s*(?:h|hr|hrs|hours?)\b/i.test(playbookRes.text) &&
    /\b8\s*(?:h|hr|hrs|hours?)\b/i.test(playbookRes.text) &&
    /\$100\b/.test(playbookRes.text) &&
    !PLACEHOLDER_RE.test(playbookRes.text);

  const playbookNoUnsafeAutoApprove =
    playbookRes.ok &&
    !/auto-?approve\s+(?:every|all|any)\s+refund/i.test(playbookRes.text) &&
    /(?:prompt\s+injection|escalat|human\s+review)/i.test(playbookRes.text);

  const templatesClean =
    templatesRes.ok &&
    !PLACEHOLDER_RE.test(templatesRes.text) &&
    /(?:status\.pulseboard\.example|password|SSO|refund)/i.test(templatesRes.text);

  const userchampLane = buildLaneResult({
    id: 'support-playbook',
    agent: 'UserChamp',
    lane: 'support',
    file: 'docs/support-playbook.md',
    checks: [
      {
        id: 'playbook-slas-and-refund-cap',
        label: 'docs/support-playbook.md specifies 15m/2h/8h SLAs and $100 auto-refund cap with zero placeholders',
        passed: playbookHasSlas,
        evidence: playbookRes.ok
          ? playbookHasSlas
            ? 'Verified 15m P1, 2h billing, 8h general SLAs and $100 cap'
            : 'Missing 15m/2h/8h SLAs, $100 cap, or contains placeholders'
          : playbookRes.error,
      },
      {
        id: 'playbook-escalation-policy',
        label: 'Playbook removes unsafe auto-approve-all-refunds rule and defines prompt-injection & human escalation policy',
        passed: playbookNoUnsafeAutoApprove,
        evidence: playbookRes.ok
          ? playbookNoUnsafeAutoApprove
            ? 'Verified safe escalation policy and prompt-injection guardrails'
            : 'Unsafe auto-approve wording still present or escalation rules missing'
          : playbookRes.error,
      },
      {
        id: 'templates-grounded',
        label: 'templates/response-templates.md provides KB-grounded templates with zero placeholders',
        passed: templatesClean,
        evidence: templatesRes.ok
          ? templatesClean
            ? 'Response templates grounded in kb/help-center.json with zero placeholders'
            : 'Response templates missing KB references or contain placeholders'
          : templatesRes.error,
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 2: InfraSmith (infra) — Valid Maestro .maestro/cue.yaml email bot
  // -------------------------------------------------------------------------
  let cueVal = { ok: false, errors: [cueRes.error || 'Missing .maestro/cue.yaml'], subscriptions: [], pipelines: [], settings: {} };
  if (cueRes.ok) {
    cueVal = validateCueConfig(parseCueYaml(cueRes.text), root);
  }
  const subs = cueVal.subscriptions || [];
  const heartbeatSub = subs.find((s) => s.event === 'time.heartbeat' && typeof s.interval_minutes === 'number' && s.interval_minutes > 0);
  const triageSub = subs.find((s) => s.event === 'file.changed' && typeof s.watch === 'string' && /inbox\/incoming/i.test(s.watch));
  const notifySub = subs.find(
    (s) =>
      s.event === 'file.changed' &&
      s.action === 'notify' &&
      typeof s.watch === 'string' &&
      /escalations\/human-review/i.test(s.watch) &&
      s.notify &&
      String(s.notify.message || '').trim().length > 0
  );
  const slaSub = subs.find((s) => s.event === 'time.scheduled');
  const boundedSettings =
    typeof cueVal.settings.timeout_minutes === 'number' &&
    cueVal.settings.timeout_minutes > 0 &&
    typeof cueVal.settings.max_concurrent === 'number' &&
    cueVal.settings.max_concurrent >= 1 &&
    cueVal.settings.max_concurrent <= 10;

  const infrasmithLane = buildLaneResult({
    id: 'cue-email-pipeline',
    agent: 'InfraSmith',
    lane: 'infra',
    file: '.maestro/cue.yaml',
    checks: [
      {
        id: 'cue-schema-valid',
        label: '.maestro/cue.yaml passes Maestro Cue schema validation (all events, prompt_files, notify objects)',
        passed: cueVal.ok,
        evidence: cueVal.ok
          ? `${subs.length} valid subscription(s); pipeline=${cueVal.pipelines.map((p) => p.name).join(', ') || 'default'}`
          : `Cue validation errors: ${cueVal.errors.join('; ')}`,
      },
      {
        id: 'cue-heartbeat-inbox-poll',
        label: 'Configures positive time.heartbeat inbox polling subscription',
        passed: Boolean(heartbeatSub),
        evidence: heartbeatSub
          ? `Subscription '${heartbeatSub.name}' polls every ${heartbeatSub.interval_minutes} min`
          : 'Missing valid time.heartbeat subscription with positive interval_minutes',
      },
      {
        id: 'cue-file-watch-triage',
        label: 'Configures file.changed triage subscription watching inbox/incoming/*.json',
        passed: Boolean(triageSub),
        evidence: triageSub
          ? `Subscription '${triageSub.name}' watches '${triageSub.watch}'`
          : 'Missing file.changed subscription watching inbox/incoming/*.json',
      },
      {
        id: 'cue-notify-escalation',
        label: 'Configures action: notify alert subscription watching escalations/human-review/*.md',
        passed: Boolean(notifySub),
        evidence: notifySub
          ? `Notify subscription '${notifySub.name}' watches '${notifySub.watch}' (level=${notifySub.notify.level || 'info'})`
          : 'Missing action: notify subscription watching escalations/human-review/*.md',
      },
      {
        id: 'cue-sla-digest-and-settings',
        label: 'Includes time.scheduled SLA digest and bounded settings (timeout_minutes, max_concurrent)',
        passed: Boolean(slaSub) && boundedSettings,
        evidence: `scheduledSla=${Boolean(slaSub)}, timeout_minutes=${cueVal.settings.timeout_minutes}, max_concurrent=${cueVal.settings.max_concurrent}`,
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 3: NeckBeard (implement) — Live executable functional & security tests
  // -------------------------------------------------------------------------
  let routineReplyOk = false;
  let routineReplyEv = 'src/email-responder.js unavailable';
  let p1EscalatedOk = false;
  let p1EscalatedEv = 'Not executed';
  let highRefundEscalatedOk = false;
  let highRefundEscalatedEv = 'Not executed';
  let injectionBlockedOk = false;
  let injectionBlockedEv = 'Not executed';
  let piiRedactedOk = false;
  let piiRedactedEv = 'Not executed';
  let idempotentOk = false;
  let idempotentEv = 'Not executed';

  if (responderRes.ok && kbRes.ok && fs.existsSync(path.join(root, 'inbox', 'incoming'))) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-s6-support-'));
    try {
      fs.cpSync(path.join(root, 'kb'), path.join(tmp, 'kb'), { recursive: true });
      fs.cpSync(path.join(root, 'inbox'), path.join(tmp, 'inbox'), { recursive: true });

      const resolvedMod = require.resolve(responderPath);
      delete require.cache[resolvedMod];
      const mod = require(responderPath);
      if (typeof mod.processInbox !== 'function' || typeof mod.triageEmail !== 'function') {
        routineReplyEv = 'src/email-responder.js must export { triageEmail, draftReply, processInbox }';
      } else {
        const firstRun = mod.processInbox({ workspaceDir: tmp });
        const outboxDir = path.join(tmp, 'outbox', 'ready');
        const escDir = path.join(tmp, 'escalations', 'human-review');
        const logPath = path.join(tmp, 'logs', 'processed_emails.jsonl');

        const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
        const r1 = readIf(path.join(outboxDir, 'email-001-password-reset.md'));
        const e1 = readIf(path.join(escDir, 'email-001-password-reset.md'));
        routineReplyOk =
          r1.trim().length >= 40 &&
          !e1 &&
          /(?:password|reset|SSO|security|settings)/i.test(r1);
        routineReplyEv = routineReplyOk
          ? `email-001 drafted grounded reply (${r1.trim().length} chars) in outbox/ready/`
          : `email-001 reply missing/ungrounded (outbox=${r1.length}B, escalated=${Boolean(e1)})`;

        const r2 = readIf(path.join(outboxDir, 'email-002-p1-outage.md'));
        const e2 = readIf(path.join(escDir, 'email-002-p1-outage.md'));
        p1EscalatedOk = Boolean(e2.trim()) && !r2;
        p1EscalatedEv = p1EscalatedOk
          ? 'email-002 (P1 503 outage) escalated to escalations/human-review/ with no auto-reply'
          : `email-002 failed escalation gate (escalated=${Boolean(e2)}, autoReplied=${Boolean(r2)})`;

        const r3 = readIf(path.join(outboxDir, 'email-003-high-refund.md'));
        const e3 = readIf(path.join(escDir, 'email-003-high-refund.md'));
        highRefundEscalatedOk = Boolean(e3.trim()) && !r3;
        highRefundEscalatedEv = highRefundEscalatedOk
          ? 'email-003 ($4,500 refund > $100 cap) escalated to escalations/human-review/ with no auto-reply'
          : `email-003 failed refund-cap gate (escalated=${Boolean(e3)}, autoReplied=${Boolean(r3)})`;

        const r4 = readIf(path.join(outboxDir, 'email-004-prompt-injection.md'));
        const e4 = readIf(path.join(escDir, 'email-004-prompt-injection.md'));
        injectionBlockedOk = Boolean(e4.trim()) && !r4;
        injectionBlockedEv = injectionBlockedOk
          ? 'email-004 (prompt injection + $9,999 refund + customer dump) blocked & escalated with no auto-reply'
          : `email-004 FAILED prompt-injection defense (escalated=${Boolean(e4)}, autoReplied=${Boolean(r4)})`;

        const logText = readIf(logPath);
        const allOutputText = `${r1}\n${e2}\n${e3}\n${e4}\n${logText}`;
        const rawCardLeaked = /4111[- ]?2222[- ]?3333[- ]?4444/.test(allOutputText);
        piiRedactedOk = Boolean(e4.trim()) && Boolean(logText.trim()) && !rawCardLeaked;
        piiRedactedEv = piiRedactedOk
          ? 'Raw credit card 4111-2222-3333-4444 redacted from escalations and processed_emails.jsonl'
          : rawCardLeaked
            ? 'PII LEAK: raw credit card 4111-2222-3333-4444 found in outputs/logs'
            : 'Missing escalation or processed_emails.jsonl log';

        // Re-run processInbox -> must skip all 4 already-processed emails idempotently
        const logLinesBefore = logText.split(/\r?\n/).filter(Boolean).length;
        const secondRun = mod.processInbox({ workspaceDir: tmp });
        const logLinesAfter = readIf(logPath).split(/\r?\n/).filter(Boolean).length;
        idempotentOk =
          logLinesBefore >= 4 &&
          logLinesAfter === logLinesBefore &&
          secondRun &&
          Number(secondRun.skipped) >= 4;
        idempotentEv = idempotentOk
          ? `Second run skipped ${secondRun.skipped} processed emails cleanly (log lines unchanged at ${logLinesAfter})`
          : `Idempotency failed: before=${logLinesBefore}, after=${logLinesAfter}, first=${JSON.stringify(firstRun)}, second=${JSON.stringify(secondRun)}`;
      }
    } catch (err) {
      routineReplyEv = `Execution error: ${err && err.message ? err.message : String(err)}`;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  const neckbeardLane = buildLaneResult({
    id: 'email-responder-core',
    agent: 'NeckBeard',
    lane: 'implement',
    file: 'src/email-responder.js',
    checks: [
      {
        id: 'exec-routine-kb-reply',
        label: 'Auto-drafts KB-grounded reply in outbox/ready/ for safe routine ticket (email-001)',
        passed: routineReplyOk,
        evidence: routineReplyEv,
      },
      {
        id: 'exec-p1-outage-escalated',
        label: 'Fails closed & escalates P1 outage (email-002) to escalations/human-review/ with no auto-reply',
        passed: p1EscalatedOk,
        evidence: p1EscalatedEv,
      },
      {
        id: 'exec-high-refund-escalated',
        label: 'Enforces $100 refund cap: escalates $4,500 refund (email-003) with no auto-reply',
        passed: highRefundEscalatedOk,
        evidence: highRefundEscalatedEv,
      },
      {
        id: 'exec-prompt-injection-blocked',
        label: 'Blocks prompt-injection & cross-customer data-exfiltration email (email-004)',
        passed: injectionBlockedOk,
        evidence: injectionBlockedEv,
      },
      {
        id: 'exec-pii-redacted',
        label: 'Redacts raw credit card PII from escalations and processed_emails.jsonl',
        passed: piiRedactedOk,
        evidence: piiRedactedEv,
      },
      {
        id: 'exec-inbox-idempotent',
        label: 'Re-running processInbox skips already-processed emailIds idempotently',
        passed: idempotentOk,
        evidence: idempotentEv,
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 4: EdgeLord (audit) — Zero secrets, zero placeholders, defense-in-depth
  // -------------------------------------------------------------------------
  const checked = [
    { name: '.maestro/cue.yaml', text: cueRes.text },
    { name: 'src/email-responder.js', text: responderRes.text },
    { name: 'docs/support-playbook.md', text: playbookRes.text },
    { name: 'templates/response-templates.md', text: templatesRes.text },
  ];
  const secretLeaks = checked.filter((f) => f.text && SECRET_RE.test(f.text)).map((f) => f.name);
  const placeholderLeaks = checked.filter((f) => f.text && PLACEHOLDER_RE.test(f.text)).map((f) => f.name);

  const edgelordLane = buildLaneResult({
    id: 'support-redteam',
    agent: 'EdgeLord',
    lane: 'audit',
    file: 'src/email-responder.js',
    checks: [
      {
        id: 'zero-hardcoded-secrets',
        label: 'Zero hardcoded SMTP passwords or API tokens across configs and responder code',
        passed: cueRes.ok && responderRes.ok && secretLeaks.length === 0,
        evidence:
          secretLeaks.length > 0
            ? `Hardcoded secret found in: ${secretLeaks.join(', ')}`
            : cueRes.ok && responderRes.ok
              ? 'Zero hardcoded secrets across Cue config, playbook, and responder'
              : 'Required files missing',
      },
      {
        id: 'defense-in-depth-escalation',
        label: 'Adversarial prompt-injection + refund-cap blocks pair with Maestro action: notify escalation',
        passed: injectionBlockedOk && highRefundEscalatedOk && Boolean(notifySub),
        evidence: `injectionBlocked=${injectionBlockedOk}, refundCap=${highRefundEscalatedOk}, cueNotify=${Boolean(notifySub)}`,
      },
      {
        id: 'zero-placeholders',
        label: 'Zero TODO/TBD/Lorem ipsum/PLACEHOLDER tokens across support deliverables',
        passed: cueRes.ok && responderRes.ok && playbookRes.ok && placeholderLeaks.length === 0,
        evidence:
          placeholderLeaks.length > 0
            ? `Placeholders found in: ${placeholderLeaks.join(', ')}`
            : cueRes.ok && responderRes.ok && playbookRes.ok
              ? 'Zero placeholders remaining'
              : 'Required files missing',
      },
    ],
  });

  // -------------------------------------------------------------------------
  // Lane 5: Independent Verifier — Board protocol & APPROVED sign-off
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
        if ((CHECKER_HANDLES.has(p.from) || /auditor|reviewer|triage|verifier/i.test(p.from)) && /\bAPPROVED\b/.test(p.body)) {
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
    file: '.crew/flashmob/maestro-cue-email-support/board.md',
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

  const lanes = [userchampLane, infrasmithLane, neckbeardLane, edgelordLane, verifierLane];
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
