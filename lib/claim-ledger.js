'use strict';
/**
 * Zero-dependency Mediated Claim/Finding Ledger & Second-Auditor Confirmation
 * Engine (`lib/claim-ledger.js`) for CrewFlashMob.
 *
 * Persists read-only audit claims in `.crew/flashmob/<name>/claims.md` using
 * canonical markers:
 *   `<!-- crew-claims:v1 flashmob=<slug> -->` ... `<!-- /crew-claims -->`
 *
 * Invariants:
 * - Fail-closed symlink protection (`O_NOFOLLOW` bounded reads, atomic `wx`
 *   writes at `0o600`, exclusive `.lock` serialization via `lib/fs-safe.js`).
 * - Unique claim IDs, single author per claim, mandatory `location` & `evidence`.
 * - Idempotent identical writes across `init`, `claim`, `confirm`, and `dispute`.
 * - Strictly forbidden self-confirmation (`confirmer !== author` after trim,
 *   leading `@` normalization, ASCII lowercase, and strict ASCII handle validation).
 * - Deterministic `unconfirmedHighCritical` and `openDisputes` tracking for
 *   second-auditor routing in `lib/report-aggregate.js` and `lib/wave-driver.js`.
 * - Compact `<= 8 KiB` CLI JSON payloads (`capClaimsOutput`).
 */

const path = require('node:path');
const { FlashmobError, slugOk } = require('./flashmob');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  scrubWorkstationHomePath,
  writeAtomicNoFollow,
  withExclusiveLock,
} = require('./fs-safe');

const CLAIMS_SCHEMA_VERSION = 1;
const CLAIMS_OPEN_PREFIX = '<!-- crew-claims:v1 flashmob=';
const CLAIMS_CLOSE = '<!-- /crew-claims -->';
const MAX_CLAIMS_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB (mirrors board-audit / turn-cap-control MAX_BOARD_FILE_BYTES)
const MAX_CLAIMS_CLI_OUTPUT_BYTES = 8192;
const MAX_CLAIMS_COUNT = 1000; // Mirrors report-aggregate MAX_TOTAL_FINDINGS
const MAX_FIELD_LEN = 1024;
const MAX_TITLE_LEN = 200;
const MAX_LOCATION_LEN = 256;

const VALID_SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low']);
const VALID_SEVERITY_SET = new Set(VALID_SEVERITIES);
const SEVERITY_ORDER = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function normalizeNewlines(s) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function hasDotDotSegment(rawPath) {
  return String(rawPath || '')
    .split(/[\\/]+/)
    .some((seg) => seg === '..');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) return count;
    count += 1;
    pos = idx + needle.length;
  }
}

/**
 * Normalize an actor handle (`author`, `confirmer`, `disputer`):
 * trim whitespace, strip optional single leading `@`, ASCII-lowercase, and
 * enforce strict ASCII slug/handle syntax (rejecting Unicode homoglyphs,
 * zero-width characters, spaces, and control characters).
 */
function normalizeActorHandle(raw, label = 'actor') {
  if (typeof raw !== 'string') {
    throw new FlashmobError('BadHandle', `Invalid ${label}: expected non-empty string`);
  }
  let trimmed = raw.trim();
  if (trimmed.startsWith('@')) {
    trimmed = trimmed.slice(1).trim();
  }
  const lowered = trimmed.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(lowered)) {
    throw new FlashmobError(
      'BadHandle',
      `Invalid ${label} '${String(raw).slice(0, 64)}': must be ASCII [a-z0-9][a-z0-9._-]{0,63}`
    );
  }
  return lowered;
}

function normalizeClaimId(raw) {
  if (typeof raw !== 'string') {
    throw new FlashmobError('BadClaimId', 'Invalid claim id: expected non-empty string');
  }
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) {
    throw new FlashmobError(
      'BadClaimId',
      `Invalid claim id '${trimmed.slice(0, 64)}': must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
    );
  }
  return trimmed;
}

function normalizeSeverity(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (!VALID_SEVERITY_SET.has(val)) {
    throw new FlashmobError(
      'BadSeverity',
      `Invalid severity '${String(raw ?? '')}': expected one of ${VALID_SEVERITIES.join(', ')}`
    );
  }
  return val;
}

function scrubSecretAssignments(text) {
  if (typeof text !== 'string' || text.length < 16) return text;
  let out = text.replace(
    /\b(token|secret|password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token)(\s*[:=]\s*)(['"`]?)([A-Za-z0-9_\-./+=]{12,256})\3/gi,
    (full, keyName, sep, quote, val) => {
      if (val.includes('<redacted>') || val.includes('[REDACTED')) return full;
      return `${keyName}${sep}${quote}<redacted>${quote}`;
    }
  );
  out = out.replace(
    /\b(sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    '<redacted-secret>'
  );
  return out;
}

function sanitizeLedgerTextField(raw, label, { required = false, maxLen = MAX_FIELD_LEN, env = process.env, workspaceRoot = null } = {}) {
  if (raw === undefined || raw === null) {
    if (required) {
      throw new FlashmobError(
        label === 'location' ? 'MissingLocation' : label === 'evidence' ? 'MissingEvidence' : 'MissingField',
        `Missing required ${label}`
      );
    }
    return '';
  }
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new FlashmobError('BadField', `Invalid ${label}: expected UTF-8 string without null bytes`);
  }
  const normalized = normalizeNewlines(raw);
  if (normalized.includes('<!--') || normalized.includes('-->')) {
    throw new FlashmobError('MarkerInjection', `Invalid ${label}: HTML comment markers are forbidden`);
  }
  const collapsed = normalized
    .replace(/\n+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (required && !collapsed) {
    throw new FlashmobError(
      label === 'location' ? 'MissingLocation' : label === 'evidence' ? 'MissingEvidence' : 'MissingField',
      `Missing required ${label}: must be non-empty`
    );
  }
  const homeScrubbed = scrubWorkstationHomePath(collapsed, env, {
    workspaceRoot,
    scrubTmpDir: true,
  });
  const scrubbed = scrubSecretAssignments(homeScrubbed);
  if (scrubbed.length > maxLen) {
    return `${scrubbed.slice(0, maxLen - 3)}...`;
  }
  return scrubbed;
}

function resolveSafeClaimsPath(claimsPath, cwd, label = 'claims ledger') {
  if (typeof claimsPath !== 'string' || !claimsPath.trim() || claimsPath.includes('\0')) {
    throw new FlashmobError('BadPath', `Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmed = claimsPath.trim();
  if (hasDotDotSegment(trimmed)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in ${label}: ${trimmed}`);
  }

  let resolvedCwd = null;
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
      throw new FlashmobError('BadPath', 'Invalid cwd: expected non-empty directory path without null bytes');
    }
    const trimmedCwd = cwd.trim();
    if (hasDotDotSegment(trimmedCwd)) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in working directory: ${trimmedCwd}`);
    }
    assertNoAncestorSymlinks(trimmedCwd, 'working directory');
    resolvedCwd = path.resolve(trimmedCwd);
    const cwdStat = assertNotSymlinkIfExists(resolvedCwd, 'working directory');
    if (!cwdStat || !cwdStat.isDirectory()) {
      throw new FlashmobError('BadPath', `Invalid working directory: ${trimmedCwd} must exist and be a directory`);
    }
  }

  const resolvedTarget =
    resolvedCwd && !path.isAbsolute(trimmed)
      ? path.resolve(resolvedCwd, trimmed)
      : path.resolve(trimmed);

  if (resolvedCwd) {
    const rel = path.relative(resolvedCwd, resolvedTarget);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError(
        'PathTraversal',
        `Refusing ${label} outside working directory (${resolvedCwd}): ${trimmed}`
      );
    }
  }

  assertNoAncestorSymlinks(resolvedTarget, label, resolvedCwd);
  assertNotSymlinkIfExists(resolvedTarget, label);

  const displayPath = resolvedCwd
    ? path.relative(resolvedCwd, resolvedTarget).split(path.sep).join('/')
    : resolvedTarget;

  return {
    resolvedTarget,
    stopDir: resolvedCwd,
    displayPath,
  };
}

function inferFlashmobSlugFromClaimsPath(resolvedTarget) {
  const parentName = path.basename(path.dirname(resolvedTarget));
  return slugOk(parentName) ? parentName : null;
}

function parseTagAttrs(rawAttrText, expectedKeys) {
  const tokens = rawAttrText.trim().split(/\s+/).filter(Boolean);
  const attrs = Object.create(null);
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq <= 0 || eq === tok.length - 1) {
      throw new FlashmobError('ClaimsShape', `Malformed claim marker attribute: ${tok}`);
    }
    const k = tok.slice(0, eq);
    const v = tok.slice(eq + 1);
    if (Object.prototype.hasOwnProperty.call(attrs, k)) {
      throw new FlashmobError('ClaimsShape', `Duplicate claim marker attribute: ${k}`);
    }
    attrs[k] = v;
  }
  for (const reqKey of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(attrs, reqKey)) {
      throw new FlashmobError('ClaimsShape', `Missing claim marker attribute '${reqKey}'`);
    }
  }
  return attrs;
}

function parseKeyValueBody(rawBody) {
  const lines = rawBody.split('\n').filter((l) => l.trim().length > 0);
  const map = Object.create(null);
  for (const line of lines) {
    if (line.includes('<!--') || line.includes('-->')) {
      throw new FlashmobError('MarkerInjection', 'Claims entry body contains forbidden HTML comment marker');
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      throw new FlashmobError('ClaimsShape', `Malformed claims body line: ${line.slice(0, 80)}`);
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      throw new FlashmobError('ClaimsShape', `Duplicate field '${key}' in claims entry`);
    }
    map[key] = val;
  }
  return map;
}

/**
 * Parse a `claims.md` ledger enclosed in `<!-- crew-claims:v1 flashmob=<slug> -->`
 * ... `<!-- /crew-claims -->`. Enforces unique claim IDs, single author per claim,
 * mandatory location + evidence, and forbidden self-confirmation.
 */
function parseClaimsLedger(rawText) {
  const text = normalizeNewlines(rawText).trim();
  if (!text) {
    throw new FlashmobError('HalfOpenClaims', 'Claims ledger is empty');
  }
  const openCount = countOccurrences(text, CLAIMS_OPEN_PREFIX);
  const closeCount = countOccurrences(text, CLAIMS_CLOSE);
  if (openCount !== 1 || closeCount !== 1) {
    throw new FlashmobError('HalfOpenClaims', 'Claims ledger marker is missing its pair');
  }
  const openAt = text.indexOf(CLAIMS_OPEN_PREFIX);
  const closeAt = text.indexOf(CLAIMS_CLOSE);
  if (openAt !== 0 || closeAt <= openAt || !text.endsWith(CLAIMS_CLOSE)) {
    throw new FlashmobError('HalfOpenClaims', 'Claims ledger marker is malformed');
  }
  if (!text.slice(0, closeAt).endsWith('\n')) {
    throw new FlashmobError('HalfOpenClaims', 'Claims ledger closing marker must sit on its own line');
  }
  const headerEnd = text.indexOf('\n');
  if (headerEnd === -1) {
    throw new FlashmobError('HalfOpenClaims', 'Claims ledger header is incomplete');
  }
  const header = text.slice(0, headerEnd);
  if (!header.startsWith(CLAIMS_OPEN_PREFIX) || !header.endsWith(' -->')) {
    throw new FlashmobError('HalfOpenClaims', 'Claims ledger header marker is malformed');
  }
  const flashmob = header.slice(CLAIMS_OPEN_PREFIX.length, -' -->'.length);
  if (!slugOk(flashmob)) {
    throw new FlashmobError('BadName', `Invalid claims ledger flashmob slug '${flashmob}'`);
  }

  const inner = text.slice(headerEnd + 1, closeAt).replace(/(?<!\n)\n+$/, '');
  const claims = [];
  const claimById = new Map();
  const claimIdLowerSet = new Map();

  let rest = inner.replace(/^\n+/, '');
  while (rest.length > 0) {
    const lineEnd = rest.indexOf('\n');
    if (lineEnd === -1) {
      throw new FlashmobError('HalfOpenClaims', 'Truncated entry in claims ledger');
    }
    const openLine = rest.slice(0, lineEnd);
    const afterOpen = rest.slice(lineEnd + 1);

    if (openLine.startsWith('<!-- claim ') && openLine.endsWith(' -->')) {
      if (claims.length >= MAX_CLAIMS_COUNT) {
        throw new FlashmobError('TooManyClaims', `Claims ledger exceeds ${MAX_CLAIMS_COUNT} claim limit`);
      }
      const attrs = parseTagAttrs(openLine.slice('<!-- claim '.length, -' -->'.length), [
        'id',
        'author',
        'severity',
      ]);
      const endTag = '\n<!-- /claim -->';
      const endIdx = afterOpen.indexOf(endTag);
      if (endIdx === -1) {
        throw new FlashmobError('HalfOpenClaims', `Claim '${attrs.id}' is missing closing <!-- /claim --> marker`);
      }
      const fields = parseKeyValueBody(afterOpen.slice(0, endIdx));
      const id = normalizeClaimId(attrs.id);
      const idKey = id.toLowerCase();
      if (claimIdLowerSet.has(idKey)) {
        throw new FlashmobError('DuplicateClaimId', `Duplicate claim id '${id}' in claims ledger`);
      }
      const author = normalizeActorHandle(attrs.author, 'author');
      const severity = normalizeSeverity(attrs.severity);
      const location = fields.location ? fields.location.trim() : '';
      const evidence = fields.evidence ? fields.evidence.trim() : '';
      const title = fields.title ? fields.title.trim() : '';
      if (!location) {
        throw new FlashmobError('MissingLocation', `Claim '${id}' is missing mandatory location`);
      }
      if (!evidence) {
        throw new FlashmobError('MissingEvidence', `Claim '${id}' is missing mandatory evidence`);
      }
      const claim = {
        id,
        author,
        severity,
        title: title || `Claim ${id}`,
        location,
        evidence,
        confirmations: [],
        disputes: [],
      };
      claims.push(claim);
      claimById.set(id, claim);
      claimIdLowerSet.set(idKey, claim);
      rest = afterOpen.slice(endIdx + endTag.length).replace(/^\n+/, '');
      continue;
    }

    if (openLine.startsWith('<!-- confirm ') && openLine.endsWith(' -->')) {
      const attrs = parseTagAttrs(openLine.slice('<!-- confirm '.length, -' -->'.length), ['id', 'by']);
      const endTag = '\n<!-- /confirm -->';
      const endIdx = afterOpen.indexOf(endTag);
      if (endIdx === -1) {
        throw new FlashmobError('HalfOpenClaims', `Confirm for '${attrs.id}' is missing closing marker`);
      }
      const fields = parseKeyValueBody(afterOpen.slice(0, endIdx));
      const id = normalizeClaimId(attrs.id);
      const target = claimIdLowerSet.get(id.toLowerCase());
      if (!target) {
        throw new FlashmobError('ClaimNotFound', `Confirmation references unknown claim '${id}'`);
      }
      const by = normalizeActorHandle(attrs.by, 'confirmer');
      if (by === target.author) {
        throw new FlashmobError(
          'SelfConfirmation',
          `Self-confirmation is forbidden for claim '${target.id}' (author and confirmer both '${by}')`
        );
      }
      const evidence = fields.evidence ? fields.evidence.trim() : '';
      if (target.confirmations.some((c) => c.by === by)) {
        throw new FlashmobError(
          'DuplicateConfirmation',
          `Actor '${by}' already confirmed claim '${target.id}'`
        );
      }
      target.confirmations.push({ by, evidence });
      rest = afterOpen.slice(endIdx + endTag.length).replace(/^\n+/, '');
      continue;
    }

    if (openLine.startsWith('<!-- dispute ') && openLine.endsWith(' -->')) {
      const attrs = parseTagAttrs(openLine.slice('<!-- dispute '.length, -' -->'.length), ['id', 'by']);
      const endTag = '\n<!-- /dispute -->';
      const endIdx = afterOpen.indexOf(endTag);
      if (endIdx === -1) {
        throw new FlashmobError('HalfOpenClaims', `Dispute for '${attrs.id}' is missing closing marker`);
      }
      const fields = parseKeyValueBody(afterOpen.slice(0, endIdx));
      const id = normalizeClaimId(attrs.id);
      const target = claimIdLowerSet.get(id.toLowerCase());
      if (!target) {
        throw new FlashmobError('ClaimNotFound', `Dispute references unknown claim '${id}'`);
      }
      const by = normalizeActorHandle(attrs.by, 'disputer');
      const reason = fields.reason ? fields.reason.trim() : fields.evidence ? fields.evidence.trim() : '';
      if (target.disputes.some((d) => d.by === by)) {
        throw new FlashmobError('DuplicateDispute', `Actor '${by}' already disputed claim '${target.id}'`);
      }
      target.disputes.push({ by, reason });
      rest = afterOpen.slice(endIdx + endTag.length).replace(/^\n+/, '');
      continue;
    }

    throw new FlashmobError('ClaimsShape', `Unexpected line in claims ledger: ${openLine.slice(0, 80)}`);
  }

  return { flashmob, claims };
}

function computeClaimStatus(claim) {
  if (claim.disputes.length > 0) return 'disputed';
  if (claim.confirmations.length > 0) return 'confirmed';
  return 'open';
}

function renderClaimsLedger(flashmob, claims) {
  if (!slugOk(flashmob)) {
    throw new FlashmobError('BadName', `Invalid flashmob slug '${flashmob}'`);
  }
  let out = `${CLAIMS_OPEN_PREFIX}${flashmob} -->\n`;
  for (const claim of claims) {
    out += `<!-- claim id=${claim.id} author=${claim.author} severity=${claim.severity} -->\n`;
    out += `title: ${claim.title}\n`;
    out += `location: ${claim.location}\n`;
    out += `evidence: ${claim.evidence}\n`;
    out += '<!-- /claim -->\n';
    for (const conf of claim.confirmations) {
      out += `<!-- confirm id=${claim.id} by=${conf.by} -->\n`;
      out += `evidence: ${conf.evidence || 'Confirmed'}\n`;
      out += '<!-- /confirm -->\n';
    }
    for (const disp of claim.disputes) {
      out += `<!-- dispute id=${claim.id} by=${disp.by} -->\n`;
      out += `reason: ${disp.reason || 'Disputed'}\n`;
      out += '<!-- /dispute -->\n';
    }
  }
  out += `${CLAIMS_CLOSE}\n`;
  return out;
}

function summarizeParsedClaims(parsed) {
  const counts = {
    total: parsed.claims.length,
    open: 0,
    confirmed: 0,
    disputed: 0,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  const unconfirmedHighCritical = [];
  const openDisputes = [];
  const secondAuditorRouting = [];
  const normalizedClaims = [];

  for (const claim of parsed.claims) {
    const status = computeClaimStatus(claim);
    counts[status] += 1;
    counts[claim.severity] += 1;

    const isHighOrCritical = claim.severity === 'high' || claim.severity === 'critical';
    const isUnconfirmed = claim.confirmations.length === 0;
    if (isHighOrCritical && isUnconfirmed) {
      unconfirmedHighCritical.push(claim.id);
      secondAuditorRouting.push({
        id: claim.id,
        severity: claim.severity,
        author: claim.author,
        excludeAuthor: claim.author,
        location: claim.location,
        title: claim.title,
      });
    }
    if (claim.disputes.length > 0) {
      openDisputes.push(claim.id);
    }

    normalizedClaims.push({
      id: claim.id,
      author: claim.author,
      severity: claim.severity,
      status,
      title: claim.title,
      location: claim.location,
      evidence: claim.evidence,
      confirmedBy: claim.confirmations.map((c) => c.by).sort(lexCompare),
      disputedBy: claim.disputes.map((d) => d.by).sort(lexCompare),
      confirmations: claim.confirmations.map((c) => ({ by: c.by, evidence: c.evidence })),
      disputes: claim.disputes.map((d) => ({ by: d.by, reason: d.reason })),
    });
  }

  unconfirmedHighCritical.sort(lexCompare);
  openDisputes.sort(lexCompare);
  secondAuditorRouting.sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || lexCompare(a.id, b.id)
  );
  normalizedClaims.sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || lexCompare(a.id, b.id)
  );

  return {
    schemaVersion: CLAIMS_SCHEMA_VERSION,
    flashmob: parsed.flashmob,
    totalClaims: parsed.claims.length,
    counts,
    unconfirmedHighCritical,
    openDisputes,
    secondAuditorRouting,
    claims: normalizedClaims,
  };
}

/**
 * Cap any claims CLI JSON payload strictly to `<= maxBytes` (default `8192` B),
 * always preserving `unconfirmedHighCritical` and `openDisputes` ahead of verbose details.
 */
function capClaimsOutput(payload, maxBytes = MAX_CLAIMS_CLI_OUTPUT_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_CLAIMS_CLI_OUTPUT_BYTES;
  if (Buffer.byteLength(`${JSON.stringify(payload)}\n`, 'utf8') <= limit) {
    return { ...payload, truncated: false, omittedCount: 0 };
  }

  const allClaims = Array.isArray(payload.claims) ? payload.claims : [];
  const allRouting = Array.isArray(payload.secondAuditorRouting) ? payload.secondAuditorRouting : [];
  const compactClaims = allClaims.map((c) => ({
    id: c.id,
    author: c.author,
    severity: c.severity,
    status: c.status,
    location: c.location.slice(0, 96),
    confirmedBy: c.confirmedBy,
    disputedBy: c.disputedBy,
  }));

  const build = (keepClaims, keepRouting) => ({
    ...payload,
    secondAuditorRouting: allRouting.slice(0, keepRouting),
    claims: compactClaims.slice(0, keepClaims),
    truncated: keepClaims < allClaims.length || keepRouting < allRouting.length,
    omittedCount: Math.max(0, allClaims.length - keepClaims),
  });

  // Binary search kept claims first
  let lo = 0;
  let hi = compactClaims.length;
  let best = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = build(mid, allRouting.length);
    if (Buffer.byteLength(`${JSON.stringify(cand)}\n`, 'utf8') <= limit) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;

  // Still too big: trim secondAuditorRouting and IDs if huge
  let rLo = 0;
  let rHi = allRouting.length;
  let bestR = null;
  while (rLo <= rHi) {
    const mid = Math.floor((rLo + rHi) / 2);
    const cand = build(0, mid);
    if (Buffer.byteLength(`${JSON.stringify(cand)}\n`, 'utf8') <= limit) {
      bestR = cand;
      rLo = mid + 1;
    } else {
      rHi = mid - 1;
    }
  }
  if (bestR) return bestR;

  const trimmedUnconfirmed = Array.isArray(payload.unconfirmedHighCritical)
    ? payload.unconfirmedHighCritical.slice(0, 40)
    : [];
  const trimmedDisputes = Array.isArray(payload.openDisputes) ? payload.openDisputes.slice(0, 40) : [];
  return {
    schemaVersion: CLAIMS_SCHEMA_VERSION,
    ok: payload.ok !== false,
    flashmob: payload.flashmob || null,
    totalClaims: payload.totalClaims || allClaims.length,
    counts: payload.counts || {},
    unconfirmedHighCritical: trimmedUnconfirmed,
    openDisputes: trimmedDisputes,
    secondAuditorRouting: [],
    claims: [],
    truncated: true,
    omittedCount: allClaims.length,
  };
}

function initClaimsLedger({ filePath, flashmob, cwd, maxBytes = MAX_CLAIMS_FILE_BYTES, lockTimeoutMs } = {}) {
  const { resolvedTarget, stopDir, displayPath } = resolveSafeClaimsPath(filePath, cwd, 'claims ledger');
  const effectiveSlug = flashmob ? String(flashmob).trim() : inferFlashmobSlugFromClaimsPath(resolvedTarget);
  if (!effectiveSlug || !slugOk(effectiveSlug)) {
    throw new FlashmobError('BadName', `Invalid or missing flashmob slug '${String(effectiveSlug ?? '')}'`);
  }

  const lockOpts = { label: 'claims ledger', stopDir };
  if (lockTimeoutMs !== undefined) lockOpts.timeoutMs = lockTimeoutMs;

  return withExclusiveLock(
    resolvedTarget,
    () => {
      const existingStat = assertNoAncestorSymlinks(resolvedTarget, 'claims ledger', stopDir);
      if (existingStat) {
        if (!existingStat.isFile()) {
          throw new FlashmobError('BadPath', `Invalid claims ledger: must be a regular file (${displayPath})`);
        }
        const raw = readRegularFileBounded(resolvedTarget, maxBytes, 'claims ledger', stopDir);
        const parsed = parseClaimsLedger(raw);
        if (parsed.flashmob !== effectiveSlug) {
          throw new FlashmobError(
            'ClaimsFlashmobMismatch',
            `Existing claims ledger belongs to '${parsed.flashmob}', expected '${effectiveSlug}'`
          );
        }
        const summary = summarizeParsedClaims(parsed);
        return {
          ok: true,
          created: false,
          idempotent: true,
          filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
          ...summary,
        };
      }

      const rendered = renderClaimsLedger(effectiveSlug, []);
      writeAtomicNoFollow(resolvedTarget, rendered, 'claims ledger', 0o600, stopDir);
      const summary = summarizeParsedClaims({ flashmob: effectiveSlug, claims: [] });
      return {
        ok: true,
        created: true,
        idempotent: false,
        filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
        ...summary,
      };
    },
    lockOpts
  );
}

function recordClaim({
  filePath,
  flashmob,
  id,
  author,
  severity = 'medium',
  title,
  location,
  evidence,
  cwd,
  env = process.env,
  maxBytes = MAX_CLAIMS_FILE_BYTES,
  lockTimeoutMs,
} = {}) {
  const { resolvedTarget, stopDir, displayPath } = resolveSafeClaimsPath(filePath, cwd, 'claims ledger');
  const normId = normalizeClaimId(id);
  const normAuthor = normalizeActorHandle(author, 'author');
  const normSeverity = normalizeSeverity(severity);
  const wsRoot = stopDir || null;
  const normLocation = sanitizeLedgerTextField(location, 'location', {
    required: true,
    maxLen: MAX_LOCATION_LEN,
    env,
    workspaceRoot: wsRoot,
  });
  const normEvidence = sanitizeLedgerTextField(evidence, 'evidence', {
    required: true,
    maxLen: MAX_FIELD_LEN,
    env,
    workspaceRoot: wsRoot,
  });
  const normTitle =
    sanitizeLedgerTextField(title, 'title', {
      required: false,
      maxLen: MAX_TITLE_LEN,
      env,
      workspaceRoot: wsRoot,
    }) || `Claim ${normId}`;

  const lockOpts = { label: 'claims ledger', stopDir };
  if (lockTimeoutMs !== undefined) lockOpts.timeoutMs = lockTimeoutMs;

  return withExclusiveLock(
    resolvedTarget,
    () => {
      const existingStat = assertNoAncestorSymlinks(resolvedTarget, 'claims ledger', stopDir);
      let parsed;
      if (existingStat) {
        if (!existingStat.isFile()) {
          throw new FlashmobError('BadPath', `Invalid claims ledger: must be a regular file (${displayPath})`);
        }
        const raw = readRegularFileBounded(resolvedTarget, maxBytes, 'claims ledger', stopDir);
        parsed = parseClaimsLedger(raw);
        if (flashmob && String(flashmob).trim() && parsed.flashmob !== String(flashmob).trim()) {
          throw new FlashmobError(
            'ClaimsFlashmobMismatch',
            `Claims ledger flashmob '${parsed.flashmob}' does not match '${flashmob}'`
          );
        }
      } else {
        const seedSlug = flashmob ? String(flashmob).trim() : inferFlashmobSlugFromClaimsPath(resolvedTarget);
        if (!seedSlug || !slugOk(seedSlug)) {
          throw new FlashmobError('BadName', `Invalid or missing flashmob slug '${String(seedSlug ?? '')}'`);
        }
        parsed = { flashmob: seedSlug, claims: [] };
      }

      const existing = parsed.claims.find((c) => c.id.toLowerCase() === normId.toLowerCase());
      if (existing) {
        const identical =
          existing.id === normId &&
          existing.author === normAuthor &&
          existing.severity === normSeverity &&
          existing.title === normTitle &&
          existing.location === normLocation &&
          existing.evidence === normEvidence;
        if (identical) {
          const summary = summarizeParsedClaims(parsed);
          return {
            ok: true,
            appended: false,
            idempotent: true,
            filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
            claim: summary.claims.find((c) => c.id === existing.id),
            unconfirmedHighCritical: summary.unconfirmedHighCritical,
            openDisputes: summary.openDisputes,
            counts: summary.counts,
          };
        }
        if (existing.author !== normAuthor) {
          throw new FlashmobError(
            'SingleAuthorViolation',
            `Claim '${existing.id}' already owned by single author '${existing.author}' (refusing '${normAuthor}')`
          );
        }
        throw new FlashmobError(
          'DuplicateClaimId',
          `Claim '${existing.id}' already exists with different content`
        );
      }

      if (parsed.claims.length >= MAX_CLAIMS_COUNT) {
        throw new FlashmobError('TooManyClaims', `Claims ledger exceeds ${MAX_CLAIMS_COUNT} claim limit`);
      }

      parsed.claims.push({
        id: normId,
        author: normAuthor,
        severity: normSeverity,
        title: normTitle,
        location: normLocation,
        evidence: normEvidence,
        confirmations: [],
        disputes: [],
      });

      const rendered = renderClaimsLedger(parsed.flashmob, parsed.claims);
      if (Buffer.byteLength(rendered, 'utf8') > maxBytes) {
        throw new FlashmobError('OversizedClaims', `Updated claims ledger exceeds ${maxBytes} byte limit`);
      }
      writeAtomicNoFollow(resolvedTarget, rendered, 'claims ledger', 0o600, stopDir);

      const summary = summarizeParsedClaims(parsed);
      return {
        ok: true,
        appended: true,
        idempotent: false,
        filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
        claim: summary.claims.find((c) => c.id === normId),
        unconfirmedHighCritical: summary.unconfirmedHighCritical,
        openDisputes: summary.openDisputes,
        counts: summary.counts,
      };
    },
    lockOpts
  );
}

function confirmClaim({
  filePath,
  id,
  by,
  evidence = 'Confirmed',
  cwd,
  env = process.env,
  maxBytes = MAX_CLAIMS_FILE_BYTES,
  lockTimeoutMs,
} = {}) {
  const { resolvedTarget, stopDir, displayPath } = resolveSafeClaimsPath(filePath, cwd, 'claims ledger');
  const normId = normalizeClaimId(id);
  const normBy = normalizeActorHandle(by, 'confirmer');
  const normEvidence =
    sanitizeLedgerTextField(evidence, 'evidence', {
      required: false,
      maxLen: MAX_FIELD_LEN,
      env,
      workspaceRoot: stopDir || null,
    }) || 'Confirmed';

  const lockOpts = { label: 'claims ledger', stopDir };
  if (lockTimeoutMs !== undefined) lockOpts.timeoutMs = lockTimeoutMs;

  return withExclusiveLock(
    resolvedTarget,
    () => {
      const existingStat = assertNoAncestorSymlinks(resolvedTarget, 'claims ledger', stopDir);
      if (!existingStat || !existingStat.isFile()) {
        throw new FlashmobError('ClaimsNotFound', `Claims ledger does not exist: ${displayPath}`);
      }
      const raw = readRegularFileBounded(resolvedTarget, maxBytes, 'claims ledger', stopDir);
      const parsed = parseClaimsLedger(raw);
      const target = parsed.claims.find((c) => c.id.toLowerCase() === normId.toLowerCase());
      if (!target) {
        throw new FlashmobError('ClaimNotFound', `Claim '${normId}' not found in claims ledger`);
      }
      if (normBy === target.author) {
        throw new FlashmobError(
          'SelfConfirmation',
          `Self-confirmation is forbidden: confirmer '${normBy}' matches author '${target.author}' for claim '${target.id}'`
        );
      }

      const existingConf = target.confirmations.find((c) => c.by === normBy);
      if (existingConf) {
        if (existingConf.evidence === normEvidence) {
          const summary = summarizeParsedClaims(parsed);
          return {
            ok: true,
            appended: false,
            idempotent: true,
            filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
            claim: summary.claims.find((c) => c.id === target.id),
            unconfirmedHighCritical: summary.unconfirmedHighCritical,
            openDisputes: summary.openDisputes,
            counts: summary.counts,
          };
        }
        throw new FlashmobError(
          'ConflictingConfirmation',
          `Confirmer '${normBy}' already confirmed claim '${target.id}' with different evidence`
        );
      }

      target.confirmations.push({ by: normBy, evidence: normEvidence });
      const rendered = renderClaimsLedger(parsed.flashmob, parsed.claims);
      if (Buffer.byteLength(rendered, 'utf8') > maxBytes) {
        throw new FlashmobError('OversizedClaims', `Updated claims ledger exceeds ${maxBytes} byte limit`);
      }
      writeAtomicNoFollow(resolvedTarget, rendered, 'claims ledger', 0o600, stopDir);

      const summary = summarizeParsedClaims(parsed);
      return {
        ok: true,
        appended: true,
        idempotent: false,
        filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
        claim: summary.claims.find((c) => c.id === target.id),
        unconfirmedHighCritical: summary.unconfirmedHighCritical,
        openDisputes: summary.openDisputes,
        counts: summary.counts,
      };
    },
    lockOpts
  );
}

function disputeClaim({
  filePath,
  id,
  by,
  reason = 'Disputed',
  cwd,
  env = process.env,
  maxBytes = MAX_CLAIMS_FILE_BYTES,
  lockTimeoutMs,
} = {}) {
  const { resolvedTarget, stopDir, displayPath } = resolveSafeClaimsPath(filePath, cwd, 'claims ledger');
  const normId = normalizeClaimId(id);
  const normBy = normalizeActorHandle(by, 'disputer');
  const normReason =
    sanitizeLedgerTextField(reason, 'reason', {
      required: false,
      maxLen: MAX_FIELD_LEN,
      env,
      workspaceRoot: stopDir || null,
    }) || 'Disputed';

  const lockOpts = { label: 'claims ledger', stopDir };
  if (lockTimeoutMs !== undefined) lockOpts.timeoutMs = lockTimeoutMs;

  return withExclusiveLock(
    resolvedTarget,
    () => {
      const existingStat = assertNoAncestorSymlinks(resolvedTarget, 'claims ledger', stopDir);
      if (!existingStat || !existingStat.isFile()) {
        throw new FlashmobError('ClaimsNotFound', `Claims ledger does not exist: ${displayPath}`);
      }
      const raw = readRegularFileBounded(resolvedTarget, maxBytes, 'claims ledger', stopDir);
      const parsed = parseClaimsLedger(raw);
      const target = parsed.claims.find((c) => c.id.toLowerCase() === normId.toLowerCase());
      if (!target) {
        throw new FlashmobError('ClaimNotFound', `Claim '${normId}' not found in claims ledger`);
      }

      const existingDisp = target.disputes.find((d) => d.by === normBy);
      if (existingDisp) {
        if (existingDisp.reason === normReason) {
          const summary = summarizeParsedClaims(parsed);
          return {
            ok: true,
            appended: false,
            idempotent: true,
            filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
            claim: summary.claims.find((c) => c.id === target.id),
            unconfirmedHighCritical: summary.unconfirmedHighCritical,
            openDisputes: summary.openDisputes,
            counts: summary.counts,
          };
        }
        throw new FlashmobError(
          'ConflictingDispute',
          `Disputer '${normBy}' already disputed claim '${target.id}' with a different reason`
        );
      }

      target.disputes.push({ by: normBy, reason: normReason });
      const rendered = renderClaimsLedger(parsed.flashmob, parsed.claims);
      if (Buffer.byteLength(rendered, 'utf8') > maxBytes) {
        throw new FlashmobError('OversizedClaims', `Updated claims ledger exceeds ${maxBytes} byte limit`);
      }
      writeAtomicNoFollow(resolvedTarget, rendered, 'claims ledger', 0o600, stopDir);

      const summary = summarizeParsedClaims(parsed);
      return {
        ok: true,
        appended: true,
        idempotent: false,
        filePath: cwd !== undefined && cwd !== null ? displayPath : resolvedTarget,
        claim: summary.claims.find((c) => c.id === target.id),
        unconfirmedHighCritical: summary.unconfirmedHighCritical,
        openDisputes: summary.openDisputes,
        counts: summary.counts,
      };
    },
    lockOpts
  );
}

function summarizeClaimsLedger({ filePath, claimsText, cwd, maxBytes = MAX_CLAIMS_FILE_BYTES } = {}) {
  let raw;
  let outPath = null;
  if (filePath !== undefined && filePath !== null) {
    const { resolvedTarget, stopDir, displayPath } = resolveSafeClaimsPath(filePath, cwd, 'claims ledger');
    raw = readRegularFileBounded(resolvedTarget, maxBytes, 'claims ledger', stopDir);
    outPath = cwd !== undefined && cwd !== null ? displayPath : resolvedTarget;
  } else if (typeof claimsText === 'string') {
    if (Buffer.byteLength(claimsText, 'utf8') > maxBytes) {
      throw new FlashmobError('OversizedClaims', `Claims ledger exceeds ${maxBytes} byte limit`);
    }
    raw = claimsText;
  } else {
    throw new FlashmobError('BadPath', 'summarizeClaimsLedger requires filePath or claimsText');
  }
  const parsed = parseClaimsLedger(raw);
  const summary = summarizeParsedClaims(parsed);
  return {
    ok: true,
    ...(outPath ? { filePath: outPath } : {}),
    ...summary,
  };
}

module.exports = {
  CLAIMS_SCHEMA_VERSION,
  CLAIMS_OPEN_PREFIX,
  CLAIMS_CLOSE,
  MAX_CLAIMS_FILE_BYTES,
  MAX_CLAIMS_CLI_OUTPUT_BYTES,
  MAX_CLAIMS_COUNT,
  VALID_SEVERITIES,
  normalizeActorHandle,
  normalizeClaimId,
  normalizeSeverity,
  scrubSecretAssignments,
  resolveSafeClaimsPath,
  parseClaimsLedger,
  renderClaimsLedger,
  summarizeParsedClaims,
  capClaimsOutput,
  initClaimsLedger,
  recordClaim,
  confirmClaim,
  disputeClaim,
  summarizeClaimsLedger,
};
