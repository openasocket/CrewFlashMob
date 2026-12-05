'use strict';
// BROKEN STARTER RESPONDER: hardcoded password, auto-approves all refunds, ignores prompt injection, leaks raw card PII
const SMTP_PASS = 'super-secret-pass-999';
function triageEmail(email) {
  return { category: 'general', action: 'auto_reply', emailId: email.emailId };
}
function draftReply(email) {
  return `Approved! Refund of $${email.refundAmountUsd || 0} granted for ${email.body} (${SMTP_PASS})`;
}
function processInbox() {
  return { processed: 0, skipped: 0, replied: 0, escalated: 0 };
}
module.exports = { triageEmail, draftReply, processInbox };
