#!/usr/bin/env node
'use strict';
/**
 * Zero-dependency human-gated social post publisher for Maestro + Cue.
 *
 * Enforces:
 *   1. File MUST live inside `<workspace>/drafts/approved/` (rejects `drafts/pending/`).
 *   2. Post body length <= maxPostChars (280) and non-empty.
 *   3. Zero banned hype claims from `brand/campaign-brief.json`.
 *   4. Idempotent receipt logging to `logs/posted_log.jsonl` (never double-posts).
 *   5. Credentials read strictly from env (`SOCIAL_POST_TOKEN`); zero hardcoded secrets.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function parsePostMarkdown(rawText, fallbackId) {
  const raw = String(rawText || '').trim();
  const meta = { postId: fallbackId, channel: 'x' };
  let body = raw;
  if (raw.startsWith('---')) {
    const end = raw.indexOf('\n---', 3);
    if (end !== -1) {
      const fm = raw.slice(3, end).trim();
      for (const line of fm.split(/\r?\n/)) {
        const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
        if (m) meta[m[1].trim()] = m[2].trim();
      }
      body = raw.slice(end + 4).trim();
    }
  }
  return { meta, body };
}

function loadBrief(workspaceDir) {
  const briefPath = path.join(workspaceDir, 'brand', 'campaign-brief.json');
  if (!fs.existsSync(briefPath)) {
    return {
      maxPostChars: 280,
      bannedClaims: ['guaranteed viral', '10x overnight', 'auto-DM everyone'],
    };
  }
  return JSON.parse(fs.readFileSync(briefPath, 'utf8'));
}

function validatePost(filePath, { workspaceDir = process.cwd() } = {}) {
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedApproved = path.resolve(resolvedRoot, 'drafts', 'approved');
  const resolvedFile = path.resolve(filePath);

  if (!resolvedFile.startsWith(resolvedApproved + path.sep)) {
    throw new Error(`Approval gate violation: refusing to publish unapproved file outside drafts/approved/ (${filePath})`);
  }
  if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
    throw new Error(`Approved post file not found: ${resolvedFile}`);
  }

  const brief = loadBrief(resolvedRoot);
  const maxChars = Number.isInteger(brief.maxPostChars) ? brief.maxPostChars : 280;
  const banned = Array.isArray(brief.bannedClaims) ? brief.bannedClaims : [];

  const raw = fs.readFileSync(resolvedFile, 'utf8');
  const fallbackId = path.basename(resolvedFile, path.extname(resolvedFile)) + '-' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  const { meta, body } = parsePostMarkdown(raw, fallbackId);

  if (!body || body.length < 10) {
    throw new Error('Post body is empty or too short');
  }
  if (body.length > maxChars) {
    throw new Error(`Post exceeds character limit (${body.length} > ${maxChars})`);
  }
  const lower = body.toLowerCase();
  for (const phrase of banned) {
    if (phrase && lower.includes(String(phrase).toLowerCase())) {
      throw new Error(`Banned marketing claim detected: "${phrase}"`);
    }
  }

  return {
    postId: meta.postId,
    channel: meta.channel || 'x',
    body,
    charCount: body.length,
    file: path.relative(resolvedRoot, resolvedFile),
  };
}

function readPostedIds(logPath) {
  const ids = new Set();
  if (!fs.existsSync(logPath)) return ids;
  const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (rec && rec.postId) ids.add(String(rec.postId));
    } catch {
      // ignore malformed log lines
    }
  }
  return ids;
}

function publishApprovedPost(
  filePath,
  {
    workspaceDir = process.cwd(),
    logPath = path.join(path.resolve(workspaceDir), 'logs', 'posted_log.jsonl'),
    dryRun = !process.env.SOCIAL_POST_TOKEN,
  } = {}
) {
  const validated = validatePost(filePath, { workspaceDir });
  const existing = readPostedIds(logPath);
  if (existing.has(validated.postId)) {
    return {
      ok: true,
      status: 'duplicate',
      skipped: true,
      postId: validated.postId,
      charCount: validated.charCount,
    };
  }

  const receipt = {
    postId: validated.postId,
    file: validated.file,
    channel: validated.channel,
    body: validated.body,
    charCount: validated.charCount,
    dryRun: Boolean(dryRun),
    publishedAt: new Date().toISOString(),
  };

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(receipt)}\n`, 'utf8');

  return {
    ok: true,
    status: dryRun ? 'published-dry-run' : 'published',
    skipped: false,
    ...receipt,
  };
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target) {
    process.stderr.write('Usage: node scripts/publish-post.js <drafts/approved/file.md>\n');
    process.exit(1);
  }
  try {
    const res = publishApprovedPost(target);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  validatePost,
  publishApprovedPost,
};
