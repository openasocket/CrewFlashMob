'use strict';

/**
 * Ground-truth signup handler for LedgerPulse.
 *
 * Stores { email, company, createdAt } in the leads store with a 12-month TTL
 * and honors deletion or unsubscribe requests sent to privacy@example.com.
 */

const RETENTION_MONTHS = 12;
const RETENTION_POLICY = '12 months';
const PRIVACY_CONTACT = 'privacy@example.com';

const signupStore = new Map();

function computeExpiresAt(createdAtIso) {
  const expires = new Date(createdAtIso);
  expires.setUTCMonth(expires.getUTCMonth() + RETENTION_MONTHS);
  return expires.toISOString();
}

function handleSignup(payload, now = new Date()) {
  const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const company = typeof payload?.company === 'string' ? payload.company.trim() : '';

  if (!email || !email.includes('@')) {
    return { status: 400, body: { error: 'A valid work email is required.' } };
  }
  if (!company) {
    return { status: 400, body: { error: 'Company name is required.' } };
  }

  const createdAt = now.toISOString();
  const record = {
    email,
    company,
    createdAt,
    expiresAt: computeExpiresAt(createdAt),
    retentionMonths: RETENTION_MONTHS,
  };

  signupStore.set(email, record);

  return {
    status: 201,
    body: {
      ok: true,
      stored: { email: record.email, company: record.company, createdAt: record.createdAt },
      retentionPolicy: RETENTION_POLICY,
      privacyContact: PRIVACY_CONTACT,
    },
  };
}

function deleteSignup(email) {
  const key = typeof email === 'string' ? email.trim().toLowerCase() : '';
  return {
    deleted: signupStore.delete(key),
    privacyContact: PRIVACY_CONTACT,
  };
}

module.exports = {
  RETENTION_MONTHS,
  RETENTION_POLICY,
  PRIVACY_CONTACT,
  handleSignup,
  deleteSignup,
};
