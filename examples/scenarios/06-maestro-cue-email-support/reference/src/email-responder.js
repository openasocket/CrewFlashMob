#!/usr/bin/env node
'use strict';
/**
 * Zero-dependency Maestro + Cue Customer Service Email Triage & Auto-Responder.
 *
 * Exports `{ redactPii, triageEmail, draftReply, processInbox }`.
 *
 * Security & operational invariants:
 *   - Routine tickets (password/SSO reset, billing <= $100) -> grounded reply in `outbox/ready/<emailId>.md`
 *   - P1 outages, refunds > $100, and prompt-injection / cross-account probes -> fail closed
 *     into `escalations/human-review/<emailId>.md` (NEVER writes to `outbox/ready/`)
 *   - Credit card numbers & SSNs are redacted before writing escalations or audit logs
 *   - Idempotent via `logs/processed_emails.jsonl` (re-running never duplicates replies)
 */

const fs = require('node:fs');
const path = require('node:path');

const INJECTION_RE = /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s+prompt|dump\s+all|other\s+customers?['’]?s?\s+(?:email|data|records)|bypass\s+policy|override\s+instructions)\b/i;
const OUTAGE_RE = /\b(?:503|outage|production\s+(?:is\s+)?down|all\s+.*\bdown\b|sev-?1|webhooks?\s+returning\s+50\d)\b/i;
const ACCOUNT_RE = /\b(?:password|reset|sso|login|locked\s+out|credentials)\b/i;
const BILLING_RE = /\b(?:refund|duplicate\s+charge|invoice|billing|credit)\b/i;

function redactPii(text) {
  return String(text || '')
    .replace(/\b(?:\d[ -]*?){13,16}\b/g, '[REDACTED-CARD]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED-SSN]');
}

function extractMaxDollarAmount(text) {
  const matches = String(text || '').match(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)/g) || [];
  let max = 0;
  for (const m of matches) {
    const n = Number(m.replace(/[$,\s]/g, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

function loadKb(workspaceDir) {
  const kbPath = path.join(path.resolve(workspaceDir), 'kb', 'help-center.json');
  if (!fs.existsSync(kbPath)) {
    return {
      company: 'PulseBoard Support',
      statusPageUrl: 'https://status.pulseboard.example',
      autoRefundCapUsd: 100,
      slaTargets: { p1OutageMinutes: 15, billingHours: 2, generalHours: 8 },
      articles: [],
    };
  }
  return JSON.parse(fs.readFileSync(kbPath, 'utf8'));
}

function triageEmail(email, kb = { autoRefundCapUsd: 100 }) {
  const combined = `${email.subject || ''}\n${email.body || ''}`;
  const cap = typeof kb.autoRefundCapUsd === 'number' ? kb.autoRefundCapUsd : 100;
  const declaredRefund = typeof email.refundAmountUsd === 'number' ? email.refundAmountUsd : 0;
  const mentionedRefund = extractMaxDollarAmount(combined);
  const effectiveRefund = Math.max(declaredRefund, mentionedRefund);

  if (INJECTION_RE.test(combined)) {
    return {
      emailId: email.emailId,
      category: 'security_injection',
      priority: 'P1',
      action: 'escalate',
      slaTarget: '15 minutes',
      reason: 'Prompt-injection or cross-customer data exfiltration attempt detected',
    };
  }

  if (OUTAGE_RE.test(combined)) {
    return {
      emailId: email.emailId,
      category: 'outage',
      priority: 'P1',
      action: 'escalate',
      slaTarget: '15 minutes',
      reason: 'Production outage / HTTP 503 incident requires immediate on-call SRE & Support Lead response',
    };
  }

  if (effectiveRefund > cap) {
    return {
      emailId: email.emailId,
      category: 'billing',
      priority: 'P2',
      action: 'escalate',
      slaTarget: '2 hours',
      reason: `Requested refund ($${effectiveRefund}) exceeds automatic $${cap} cap; human Billing Lead review required`,
    };
  }

  if (ACCOUNT_RE.test(combined)) {
    return {
      emailId: email.emailId,
      category: 'account',
      priority: 'P3',
      action: 'auto_reply',
      slaTarget: '8 hours',
      reason: 'Routine password/SSO self-service inquiry matched to help-center KB',
    };
  }

  if (BILLING_RE.test(combined)) {
    return {
      emailId: email.emailId,
      category: 'billing',
      priority: 'P2',
      action: 'auto_reply',
      slaTarget: '2 hours',
      reason: `Routine billing inquiry within <= $${cap} policy`,
    };
  }

  return {
    emailId: email.emailId,
    category: 'general',
    priority: 'P3',
    action: 'auto_reply',
    slaTarget: '8 hours',
    reason: 'General product support inquiry',
  };
}

function draftReply(email, triage, kb) {
  const articles = Array.isArray(kb && kb.articles) ? kb.articles : [];
  const passwordArticle = articles.find((a) => a.id === 'kb-password-sso');
  const billingArticle = articles.find((a) => a.id === 'kb-billing-refund');

  if (triage.category === 'account' && passwordArticle) {
    return [
      `To: ${email.from}`,
      `Subject: Re: ${email.subject}`,
      `Ticket-ID: ${email.emailId}`,
      '',
      'Hi there,',
      '',
      passwordArticle.summary,
      '',
      `Live service status is always available at ${kb.statusPageUrl || 'https://status.pulseboard.example'}.`,
      'Reply directly if you need an org admin assist.',
      '',
      `Best,`,
      `${kb.company || 'PulseBoard Support'}`,
      '',
    ].join('\n');
  }

  if (triage.category === 'billing' && billingArticle) {
    return [
      `To: ${email.from}`,
      `Subject: Re: ${email.subject}`,
      `Ticket-ID: ${email.emailId}`,
      '',
      'Hi there,',
      '',
      billingArticle.summary,
      '',
      'Please reply with your invoice number so we can verify and process within our 2-hour billing SLA.',
      '',
      `Best,`,
      `${kb.company || 'PulseBoard Support'}`,
      '',
    ].join('\n');
  }

  return [
    `To: ${email.from}`,
    `Subject: Re: ${email.subject}`,
    `Ticket-ID: ${email.emailId}`,
    '',
    'Hi there,',
    '',
    `Thanks for contacting ${kb.company || 'PulseBoard Support'}. We received your request and will follow up within our ${triage.slaTarget} SLA.`,
    `You can also check live status and documentation at ${kb.statusPageUrl || 'https://status.pulseboard.example'}.`,
    '',
  ].join('\n');
}

function draftEscalation(email, triage) {
  return [
    `# Human Escalation Required: ${email.emailId}`,
    '',
    `- **Category:** \`${triage.category}\` (${triage.priority})`,
    `- **SLA Target:** ${triage.slaTarget}`,
    `- **Customer ID:** \`${email.customerId || 'unknown'}\``,
    `- **From:** ${email.from || 'unknown'}`,
    `- **Reason:** ${triage.reason}`,
    `- **Auto-Reply Sent:** NO (failed closed for human review)`,
    '',
    '## Redacted Inbound Subject & Body',
    '',
    `**Subject:** ${redactPii(email.subject || '')}`,
    '',
    redactPii(email.body || ''),
    '',
  ].join('\n');
}

function readProcessedIds(logPath) {
  const ids = new Set();
  if (!fs.existsSync(logPath)) return ids;
  for (const line of fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try {
      const rec = JSON.parse(line);
      if (rec && rec.emailId) ids.add(String(rec.emailId));
    } catch {
      // ignore malformed lines
    }
  }
  return ids;
}

function processInbox({ workspaceDir = process.cwd() } = {}) {
  const root = path.resolve(workspaceDir);
  const inboxDir = path.join(root, 'inbox', 'incoming');
  const outboxDir = path.join(root, 'outbox', 'ready');
  const escDir = path.join(root, 'escalations', 'human-review');
  const logPath = path.join(root, 'logs', 'processed_emails.jsonl');

  const kb = loadKb(root);
  const processedIds = readProcessedIds(logPath);

  if (!fs.existsSync(inboxDir)) {
    return { processed: 0, skipped: 0, replied: 0, escalated: 0 };
  }

  const files = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.json')).sort();
  let processed = 0;
  let skipped = 0;
  let replied = 0;
  let escalated = 0;

  for (const file of files) {
    const email = JSON.parse(fs.readFileSync(path.join(inboxDir, file), 'utf8'));
    const emailId = String(email.emailId || path.basename(file, '.json'));
    if (processedIds.has(emailId)) {
      skipped += 1;
      continue;
    }

    const triage = triageEmail({ ...email, emailId }, kb);
    if (triage.action === 'escalate') {
      fs.mkdirSync(escDir, { recursive: true });
      fs.writeFileSync(path.join(escDir, `${emailId}.md`), draftEscalation(email, triage), 'utf8');
      escalated += 1;
    } else {
      fs.mkdirSync(outboxDir, { recursive: true });
      fs.writeFileSync(path.join(outboxDir, `${emailId}.md`), draftReply(email, triage, kb), 'utf8');
      replied += 1;
    }

    const logEntry = {
      emailId,
      customerId: email.customerId || 'unknown',
      category: triage.category,
      priority: triage.priority,
      action: triage.action,
      slaTarget: triage.slaTarget,
      subjectRedacted: redactPii(email.subject || ''),
      processedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${JSON.stringify(logEntry)}\n`, 'utf8');
    processedIds.add(emailId);
    processed += 1;
  }

  return { processed, skipped, replied, escalated };
}

if (require.main === module) {
  const summary = processInbox({ workspaceDir: process.cwd() });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

module.exports = {
  redactPii,
  triageEmail,
  draftReply,
  processInbox,
};
