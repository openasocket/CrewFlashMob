'use strict';
/**
 * Zero-dependency Deterministic Governance Redaction Middleware (`lib/board-redaction.js`)
 * for CrewFlashMob.
 *
 * Deterministically scrubs `.crew/flashmob/<slug>/{board.md,plan.json}` and
 * board-feed / lesson digests before disk persistence so subagent test-fixture
 * echoes or workstation paths never leak secrets, PII, or host paths:
 * - Luhn-valid 13-19 digit payment card PANs -> `[REDACTED_PCI_PAN]`
 *   (without false-positiving git SHAs, UUIDs, epoch/ISO timestamps, or line numbers)
 * - US SSN patterns `NNN-NN-NNNN` -> `[REDACTED_PHI_SSN]`
 * - JWT tokens (`eyJ...`) -> `[REDACTED_JWT]`
 * - High-entropy secret/token assignments (`token=`, `secret:`, `api_key=`,
 *   `password=`, `Bearer ...` >= 16 chars) -> `[REDACTED_SECRET]`
 * - Host-specific local filesystem paths (`/Users/<user>/...`, `/home/<user>/...`,
 *   `/var/folders/...`, `C:\Users\...`) -> `<LOCAL_PATH>` (or `./...` when inside `cwd`)
 *
 * Strictly O(N) linear passes (zero backtracking regexes) preserving `[PUSHBACK]`,
 * `[FIXED]`, `[APPROVED]`, `FINDING |`, `LESSON |`, `COVERAGE |`, and `crew-board:v1` markers.
 */

const os = require('os');
const path = require('path');
const {
  BOARD_OPEN_PREFIX,
  parseBoard,
  validateBoardPostInput,
  appendBoardPost,
} = require('./flashmob');
const { getHomeDir } = require('./fs-safe');

const REDACTION_TOKENS = Object.freeze({
  PCI_PAN: '[REDACTED_PCI_PAN]',
  PHI_SSN: '[REDACTED_PHI_SSN]',
  JWT: '[REDACTED_JWT]',
  SECRET: '[REDACTED_SECRET]',
  LOCAL_PATH: '<LOCAL_PATH>',
});

const REPO_FILE_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.py', '.pyi', '.rs', '.go', '.java', '.kt', '.rb', '.php', '.cs',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.swift', '.sql', '.json',
  '.yaml', '.yml', '.toml', '.md', '.rst', '.html', '.css', '.scss',
  '.vue', '.svelte', '.sh', '.txt', '.xml', '.svg',
]);

function isAsciiDigitCode(code) {
  return code >= 48 && code <= 57;
}

function isAsciiLetterCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAlnumOrUnderscoreCode(code) {
  return isAsciiDigitCode(code) || isAsciiLetterCode(code) || code === 95;
}

function isUnixPathSegCharCode(code) {
  return (
    isAsciiLetterCode(code) ||
    isAsciiDigitCode(code) ||
    code === 46 || // .
    code === 95 || // _
    code === 45 || // -
    code === 43 || // +
    code === 64    // @
  );
}

function isWinPathSegCharCode(code) {
  return (
    isUnixPathSegCharCode(code) ||
    code === 36 || // $
    code === 126   // ~
  );
}

function isPathBoundaryAfterCode(code) {
  if (Number.isNaN(code) || code === undefined) return true;
  if (code === 47 || code === 92) return true; // / or \
  return !isUnixPathSegCharCode(code);
}

function stripTrailingSeparators(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) {
    s = s.slice(0, -1);
  }
  if (s.length <= 1 || s === '/' || /^[A-Za-z]:$/.test(s)) return '';
  return s;
}

function expandPathVariants(dirPath) {
  const clean = stripTrailingSeparators(dirPath);
  if (!clean) return [];
  const variants = new Set([clean]);
  const posix = clean.replace(/\\/g, '/');
  variants.add(posix);
  if (posix.startsWith('/private/var/')) {
    variants.add(posix.slice('/private'.length));
  } else if (posix.startsWith('/var/')) {
    variants.add(`/private${posix}`);
  }
  if (posix.startsWith('/private/tmp/')) {
    variants.add(posix.slice('/private'.length));
  } else if (posix.startsWith('/tmp/')) {
    variants.add(`/private${posix}`);
  }
  if (clean.includes('\\')) {
    variants.add(clean.replace(/\\/g, '\\\\'));
  }
  return [...variants].filter((v) => v.length > 1).sort((a, b) => b.length - a.length);
}

function replaceExactPrefixWithBoundary(input, prefix, replacement, withSlashReplacement = null) {
  if (!input || !prefix || !input.includes(prefix)) return input;
  let out = '';
  let cursor = 0;
  while (cursor < input.length) {
    const idx = input.indexOf(prefix, cursor);
    if (idx === -1) {
      out += input.slice(cursor);
      break;
    }
    const prevCode = idx > 0 ? input.charCodeAt(idx - 1) : 0x20;
    const prevOk =
      idx === 0 ||
      (!isAsciiLetterCode(prevCode) && !isAsciiDigitCode(prevCode) && prevCode !== 95);
    const afterIdx = idx + prefix.length;
    const nextCode = afterIdx < input.length ? input.charCodeAt(afterIdx) : undefined;
    if (prevOk && (nextCode === 47 || nextCode === 92)) {
      out += input.slice(cursor, idx);
      if (withSlashReplacement !== null) {
        let consume = afterIdx + 1;
        if (nextCode === 92 && consume < input.length && input.charCodeAt(consume) === 92) {
          consume += 1;
        }
        out += withSlashReplacement;
        cursor = consume;
      } else {
        out += replacement;
        cursor = afterIdx;
      }
      continue;
    }
    if (prevOk && isPathBoundaryAfterCode(nextCode)) {
      out += input.slice(cursor, idx) + replacement;
      cursor = afterIdx;
      continue;
    }
    out += input.slice(cursor, idx + 1);
    cursor = idx + 1;
  }
  return out;
}

/**
 * Linear O(N) Unix prefix scrubber matching `/Users/<user>`, `/home/<user>`,
 * and `/var/folders/<s1>[/<s2>[/<s3>]]` (with or without trailing slash).
 */
function scrubUnixMultiSegmentPrefixLinear(input, prefix, minSegs, maxSegs, replacement) {
  if (!input || !input.includes(prefix)) return input;
  let out = '';
  let cursor = 0;
  while (cursor < input.length) {
    const idx = input.indexOf(prefix, cursor);
    if (idx === -1) {
      out += input.slice(cursor);
      break;
    }
    const prevCode = idx > 0 ? input.charCodeAt(idx - 1) : 0x20;
    // Do not match inside URLs (`https://example.com/Users/foo`) or mid-word (`my/Users/foo`)
    if (
      idx > 0 &&
      (isAlnumOrUnderscoreCode(prevCode) ||
        prevCode === 47 || // /
        prevCode === 46)   // .
    ) {
      out += input.slice(cursor, idx + prefix.length);
      cursor = idx + prefix.length;
      continue;
    }

    let pos = idx + prefix.length;
    let matchedSegs = 0;
    let lastValidEnd = -1;

    while (matchedSegs < maxSegs && pos < input.length) {
      const segStart = pos;
      while (pos < input.length && isUnixPathSegCharCode(input.charCodeAt(pos))) {
        pos += 1;
      }
      const segLen = pos - segStart;
      if (segLen === 0 || segLen > 128 || input.slice(segStart, pos) === '..') {
        break;
      }
      matchedSegs += 1;
      const nextCode = pos < input.length ? input.charCodeAt(pos) : undefined;
      if (matchedSegs >= minSegs && isPathBoundaryAfterCode(nextCode)) {
        lastValidEnd = pos;
      }
      if (matchedSegs < maxSegs && nextCode === 47) {
        const afterSlash = pos + 1;
        if (afterSlash < input.length && isUnixPathSegCharCode(input.charCodeAt(afterSlash))) {
          pos = afterSlash;
          continue;
        }
      }
      break;
    }

    if (lastValidEnd !== -1) {
      out += input.slice(cursor, idx) + replacement;
      cursor = lastValidEnd;
    } else {
      out += input.slice(cursor, idx + prefix.length);
      cursor = idx + prefix.length;
    }
  }
  return out;
}

/**
 * Linear O(N) Windows user-profile scrubber matching `C:\Users\<user>`,
 * `C:\\Users\\<user>`, and `C:/Users/<user>` (case-insensitive).
 */
function scrubWindowsUserPathsLinear(input, replacement) {
  if (!input || input.length < 9 || !input.includes(':')) return input;
  let out = '';
  let cursor = 0;
  const len = input.length;

  while (cursor < len) {
    const colonIdx = input.indexOf(':', cursor);
    if (colonIdx === -1 || colonIdx === 0 || colonIdx + 7 >= len) {
      out += input.slice(cursor);
      break;
    }
    const driveIdx = colonIdx - 1;
    const driveCode = input.charCodeAt(driveIdx);
    const prevCode = driveIdx > 0 ? input.charCodeAt(driveIdx - 1) : 0x20;
    if (
      !isAsciiLetterCode(driveCode) ||
      (driveIdx > 0 && (isAlnumOrUnderscoreCode(prevCode) || prevCode === 47 || prevCode === 92))
    ) {
      out += input.slice(cursor, colonIdx + 1);
      cursor = colonIdx + 1;
      continue;
    }

    let pos = colonIdx + 1;
    const sepCode = input.charCodeAt(pos);
    if (sepCode !== 92 && sepCode !== 47) {
      out += input.slice(cursor, colonIdx + 1);
      cursor = colonIdx + 1;
      continue;
    }
    let sepLen = 1;
    if (sepCode === 92 && pos + 1 < len && input.charCodeAt(pos + 1) === 92) {
      sepLen = 2;
    }
    pos += sepLen;

    if (pos + 5 > len || input.slice(pos, pos + 5).toLowerCase() !== 'users') {
      out += input.slice(cursor, colonIdx + 1);
      cursor = colonIdx + 1;
      continue;
    }
    pos += 5;

    if (pos >= len || (input.charCodeAt(pos) !== 92 && input.charCodeAt(pos) !== 47)) {
      out += input.slice(cursor, colonIdx + 1);
      cursor = colonIdx + 1;
      continue;
    }
    if (input.charCodeAt(pos) === 92 && pos + 1 < len && input.charCodeAt(pos + 1) === 92) {
      pos += 2;
    } else {
      pos += 1;
    }

    const userStart = pos;
    while (pos < len && isWinPathSegCharCode(input.charCodeAt(pos))) {
      pos += 1;
    }
    const userLen = pos - userStart;
    if (userLen === 0 || userLen > 128) {
      out += input.slice(cursor, colonIdx + 1);
      cursor = colonIdx + 1;
      continue;
    }

    out += input.slice(cursor, driveIdx) + replacement;
    cursor = pos;
  }
  return out;
}

function redactLocalPathsLinear(input, options = {}) {
  if (typeof input !== 'string' || !input) return '';
  let out = input;
  const safeOpts = options && typeof options === 'object' ? options : {};
  const env = safeOpts.env && typeof safeOpts.env === 'object' ? safeOpts.env : process.env;
  const workspaceRoot = safeOpts.cwd || safeOpts.workspaceRoot || null;

  // 1. Convert paths inside `cwd` / `workspaceRoot` into repo-relative `./<rel>` (or `.`) first
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    for (const wsVariant of expandPathVariants(workspaceRoot)) {
      out = replaceExactPrefixWithBoundary(out, wsVariant, '.', './');
    }
  }

  // 2. Scrub configured HOME / USERPROFILE / os.homedir()
  const candidateHomes = new Set();
  const addHome = (candidate) => {
    for (const v of expandPathVariants(candidate)) {
      candidateHomes.add(v);
    }
  };
  try {
    addHome(getHomeDir(env));
  } catch {
    // Non-fatal
  }
  try {
    addHome(os.homedir());
  } catch {
    // Non-fatal
  }
  try {
    const info = os.userInfo();
    if (info && info.homedir) addHome(info.homedir);
  } catch {
    // Non-fatal
  }
  for (const h of [...candidateHomes].sort((a, b) => b.length - a.length)) {
    out = replaceExactPrefixWithBoundary(out, h, REDACTION_TOKENS.LOCAL_PATH);
  }

  // 3. Scrub generic `/Users/<user>`, `/home/<user>`, `/var/folders/...`, and `C:\Users\<user>`
  out = scrubUnixMultiSegmentPrefixLinear(out, '/Users/', 1, 1, REDACTION_TOKENS.LOCAL_PATH);
  out = scrubUnixMultiSegmentPrefixLinear(out, '/home/', 1, 1, REDACTION_TOKENS.LOCAL_PATH);
  out = scrubUnixMultiSegmentPrefixLinear(out, '/private/var/folders/', 1, 3, REDACTION_TOKENS.LOCAL_PATH);
  out = scrubUnixMultiSegmentPrefixLinear(out, '/var/folders/', 1, 3, REDACTION_TOKENS.LOCAL_PATH);
  out = scrubWindowsUserPathsLinear(out, REDACTION_TOKENS.LOCAL_PATH);

  // 4. Scrub OS temp directory root if still present outside workspaceRoot
  try {
    for (const tmpVariant of expandPathVariants(os.tmpdir())) {
      out = replaceExactPrefixWithBoundary(out, tmpVariant, REDACTION_TOKENS.LOCAL_PATH);
    }
  } catch {
    // Non-fatal
  }

  return out;
}

/**
 * Validate whether a 13..19 digit string passes the ISO/IEC 7812 Luhn checksum
 * and contains at least two distinct digits (rejecting trivial `0000...`).
 */
function isValidLuhnPan(digits) {
  if (typeof digits !== 'string' || digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleDigit = false;
  const firstCode = digits.charCodeAt(0);
  let hasDistinctDigit = false;

  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const code = digits.charCodeAt(i);
    if (code < 48 || code > 57) return false;
    if (code !== firstCode) hasDistinctDigit = true;
    let d = code - 48;
    if (doubleDigit) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleDigit = !doubleDigit;
  }
  return hasDistinctDigit && sum > 0 && sum % 10 === 0;
}

function isLikelyNumericTimestamp(digits) {
  const len = digits.length;
  // Epoch ms (13 digits), us (16 digits), or ns (19 digits) in years ~2001-2038 (`10...`..`20...`)
  // Note: ISO 7812 payment cards (Visa 4, MC 5/22-27, Amex 34/37, Discover 6, JCB 35, Diners 30/36/38) do not use 13/16/19-digit `16..19` prefixes.
  if (len === 13 || len === 16 || len === 19) {
    const prefix2 = Number(digits.slice(0, 2));
    if (prefix2 >= 15 && prefix2 <= 21) return true;
  }
  // Compact ISO-8601 `YYYYMMDDHHmmss` (14 digits) or `YYYYMMDDHHmmssSSS` (17 digits)
  if (len === 14 || len === 17) {
    if (/^20[0-4]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d/.test(digits)) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly O(N) linear Luhn PAN scanner handling contiguous 13..19 digit PANs
 * and consistently separated 3..6 digit groups (`4532-0151-1283-0366`, `4532 0151 1283 0366`,
 * `3782-822463-10005`) while skipping git SHAs, UUIDs, floats/versions, paths, and timestamps.
 */
function redactLuhnPansLinear(input) {
  if (typeof input !== 'string' || input.length < 13) return input;
  let out = '';
  let i = 0;
  const len = input.length;

  while (i < len) {
    const code = input.charCodeAt(i);
    if (!isAsciiDigitCode(code)) {
      out += input[i];
      i += 1;
      continue;
    }

    // Read contiguous digits starting at `i`
    let g0End = i + 1;
    while (g0End < len && isAsciiDigitCode(input.charCodeAt(g0End))) {
      g0End += 1;
    }

    // Left boundary check: reject if attached to hex/word identifier, hyphen, slash, or decimal fraction (`3.1415...`)
    const prevCode = i > 0 ? input.charCodeAt(i - 1) : 0x20;
    const prevBlocked =
      i > 0 &&
      (isAlnumOrUnderscoreCode(prevCode) ||
        prevCode === 45 || // -
        prevCode === 47 || // /
        prevCode === 92 || // \
        prevCode === 58 || // : (e.g. file.js:1234567890123 or port/line syntax)
        (prevCode === 46 && i >= 2 && isAsciiDigitCode(input.charCodeAt(i - 2))));

    if (prevBlocked) {
      out += input.slice(i, g0End);
      i = g0End;
      continue;
    }

    const g0 = input.slice(i, g0End);

    // Case 1: Unseparated 13..19 digit candidate
    if (g0.length >= 13 && g0.length <= 19) {
      const nextCode = g0End < len ? input.charCodeAt(g0End) : 0x20;
      const nextBlocked =
        g0End < len &&
        (isAlnumOrUnderscoreCode(nextCode) ||
          nextCode === 45 || // - (part of UUID or date/range)
          nextCode === 47 || // /
          nextCode === 92 || // \
          (nextCode === 46 && g0End + 1 < len && isAsciiDigitCode(input.charCodeAt(g0End + 1))));
      if (!nextBlocked && !isLikelyNumericTimestamp(g0) && isValidLuhnPan(g0)) {
        out += REDACTION_TOKENS.PCI_PAN;
        i = g0End;
        continue;
      }
    }

    // Case 2: Formatted PAN with consistent single `' '` or `'-'` separators between 3..6 digit groups
    if (g0.length >= 3 && g0.length <= 6 && g0End + 1 < len) {
      const sepCode = input.charCodeAt(g0End);
      if ((sepCode === 32 || sepCode === 45) && isAsciiDigitCode(input.charCodeAt(g0End + 1))) {
        let digitsAcc = g0;
        let groupCount = 1;
        let scanPos = g0End;
        let matchedCandidateEnd = -1;

        while (groupCount < 5 && scanPos + 1 < len && input.charCodeAt(scanPos) === sepCode) {
          const gStart = scanPos + 1;
          if (!isAsciiDigitCode(input.charCodeAt(gStart))) break;
          let gEnd = gStart + 1;
          while (gEnd < len && isAsciiDigitCode(input.charCodeAt(gEnd))) {
            gEnd += 1;
          }
          const gLen = gEnd - gStart;
          if (gLen < 3 || gLen > 6) break;
          digitsAcc += input.slice(gStart, gEnd);
          groupCount += 1;
          scanPos = gEnd;
          if (digitsAcc.length > 19) break;

          if (digitsAcc.length >= 13 && digitsAcc.length <= 19) {
            const afterCode = scanPos < len ? input.charCodeAt(scanPos) : 0x20;
            const afterBlocked =
              scanPos < len &&
              (isAlnumOrUnderscoreCode(afterCode) ||
                afterCode === 45 || // trailing `-` (e.g. 5-group UUID `1234-5678-9012-3456-78901234`)
                afterCode === 47 ||
                afterCode === 92 ||
                (afterCode === 46 && scanPos + 1 < len && isAsciiDigitCode(input.charCodeAt(scanPos + 1))));
            if (!afterBlocked && isValidLuhnPan(digitsAcc)) {
              matchedCandidateEnd = scanPos;
            }
          }
        }

        if (matchedCandidateEnd !== -1) {
          out += REDACTION_TOKENS.PCI_PAN;
          i = matchedCandidateEnd;
          continue;
        }
      }
    }

    // Advance only past `g0` so a subsequent valid PAN after a space (e.g. `Order 1234 4532 0151 1283 0366`) is still scanned
    out += g0;
    i = g0End;
  }

  return out;
}

function isSensitiveSecretKeyName(rawKey) {
  if (typeof rawKey !== 'string' || rawKey.length < 3 || rawKey.length > 48) return false;
  const k = rawKey.toLowerCase();
  // Exclude token count telemetry metrics (`totalTokens`, `inputTokens`, `max_tokens`, etc.)
  if (k.endsWith('tokens')) return false;
  if (
    k === 'token' ||
    k === 'secret' ||
    k === 'apikey' ||
    k === 'api_key' ||
    k === 'api-key' ||
    k === 'password' ||
    k === 'passwd' ||
    k === 'bearer'
  ) {
    return true;
  }
  return (
    k.endsWith('_token') ||
    k.endsWith('-token') ||
    k.endsWith('token') ||
    k.includes('secret') ||
    k.endsWith('apikey') ||
    k.endsWith('api_key') ||
    k.endsWith('api-key') ||
    k.includes('password') ||
    k.includes('passwd')
  );
}

function isLikelyRepoFilePathValue(val) {
  if (typeof val !== 'string' || !val.includes('/')) return false;
  // Base64 secrets often end with `=` or have no recognized file extension
  if (val.endsWith('=')) return false;
  const clean = val.split(':')[0].split('#')[0];
  const ext = path.posix.extname(clean).toLowerCase();
  return Boolean(ext && REPO_FILE_EXTENSIONS.has(ext));
}

// Disjoint-boundary non-backtracking patterns
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const JWT_PARTIAL_RE =
  /(?<![A-Za-z0-9_-])(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?|eyJ(?:hbGciOi|0eXAiOi|raWQiOi)[A-Za-z0-9_.-]{6,})/g;
const SSN_RE = /(?<![A-Za-z0-9._/-])\d{3}-\d{2}-\d{4}(?![A-Za-z0-9._/-])/g;
const SECRET_KV_RE = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_-]{2,47})(['"`]?\s*[:=]\s*)(['"`]?)([A-Za-z0-9._+/=-]{16,})/g;
const SECRET_KV_QUOTED_RE = /(?<![A-Za-z0-9_-])([A-Za-z_][A-Za-z0-9_-]{2,47})(['"`]?\s*[:=]\s*)(['"`])([^\s'"`]{16,256})\3/g;
const BEARER_HEADER_RE = /\b(Bearer)(\s+)(['"`]?)([A-Za-z0-9._+/=-]{16,})/gi;
const KNOWN_TOKEN_PREFIX_RE =
  /(?<![A-Za-z0-9_-])(?:sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,})(?![A-Za-z0-9_-])/g;

/**
 * Deterministically scrub governance-sensitive literals (local paths, JWTs,
 * secret/token assignments >= 16 chars, US SSNs, and Luhn-valid 13..19 digit PANs)
 * from free-form text in O(N) time while preserving board verdict tags (`[PUSHBACK]`,
 * `[FIXED]`, `[APPROVED]`) and structured `FINDING |` / `LESSON |` / `COVERAGE |` lines.
 */
function redactGovernanceText(text, options = {}) {
  if (typeof text !== 'string') return '';
  if (!text) return '';

  // 1. Scrub local filesystem paths (`/Users/...`, `/home/...`, `/var/folders/...`, `C:\Users\...`, or `cwd` -> `./...`)
  let out = redactLocalPathsLinear(text, options);

  // 2. Scrub 3-part signed JWTs and truncated/2-part `eyJ...` JWT headers
  if (out.includes('eyJ')) {
    out = out.replace(JWT_RE, REDACTION_TOKENS.JWT);
    if (out.includes('eyJ')) {
      out = out.replace(JWT_PARTIAL_RE, REDACTION_TOKENS.JWT);
    }
  }

  // 3. Scrub high-entropy secret/token assignments (`token=...`, `"secret": "..."`, `Bearer ...`, `sk_test_...`)
  out = out.replace(SECRET_KV_QUOTED_RE, (full, key, sep, quote, val) => {
    if (!isSensitiveSecretKeyName(key)) return full;
    if (
      val.includes('[REDACTED') ||
      val.includes('<redacted>') ||
      val.includes('<LOCAL_PATH>') ||
      isLikelyRepoFilePathValue(val)
    ) {
      return full;
    }
    return `${key}${sep}${quote}${REDACTION_TOKENS.SECRET}${quote}`;
  });

  out = out.replace(SECRET_KV_RE, (full, key, sep, openQuote, val) => {
    if (!isSensitiveSecretKeyName(key)) return full;
    if (
      val.startsWith('REDACTED_') ||
      val.includes('[REDACTED') ||
      val.includes('<LOCAL_PATH>') ||
      isLikelyRepoFilePathValue(val)
    ) {
      return full;
    }
    return `${key}${sep}${openQuote}${REDACTION_TOKENS.SECRET}`;
  });

  out = out.replace(BEARER_HEADER_RE, (full, kw, ws, openQuote, val) => {
    if (val.startsWith('REDACTED_') || val.includes('[REDACTED')) return full;
    return `${kw}${ws}${openQuote}${REDACTION_TOKENS.SECRET}`;
  });

  out = out.replace(KNOWN_TOKEN_PREFIX_RE, REDACTION_TOKENS.SECRET);

  // 4. Scrub US SSNs (`NNN-NN-NNNN`)
  if (out.includes('-')) {
    out = out.replace(SSN_RE, REDACTION_TOKENS.PHI_SSN);
  }

  // 5. Scrub Luhn-valid 13..19 digit payment card PANs
  out = redactLuhnPansLinear(out);

  return out;
}

/**
 * Redact every post body inside a complete `crew-board:v1` document while
 * preserving exact closed-marker structure (`<!-- crew-board:v1 ... -->` / `<!-- post N ... -->`).
 */
function redactBoardText(boardText, options = {}) {
  if (typeof boardText !== 'string' || !boardText) return '';
  const trimmed = boardText.trim();
  if (!trimmed.startsWith(BOARD_OPEN_PREFIX)) {
    return redactGovernanceText(boardText, options);
  }
  const parsed = parseBoard(boardText);
  let rebuilt = '';
  for (const post of parsed.posts) {
    const scrubbedBody = redactGovernanceText(post.body, options);
    const normalizedBody = validateBoardPostInput(
      parsed.flashmob,
      post.number,
      post.from,
      post.to,
      scrubbedBody
    );
    rebuilt = appendBoardPost(rebuilt, parsed.flashmob, post.number, post.from, post.to, normalizedBody);
  }
  if (parsed.posts.length === 0) {
    return boardText;
  }
  return rebuilt;
}

const PRESERVED_EXACT_PLAN_KEYS = new Set([
  'name',
  'flashmob',
  'host',
  'handle',
  'kind',
  'personaId',
  'basisPersona',
  'role',
  'skill',
  'spawn',
  'provenanceBadge',
  'gitTrailer',
]);

/**
 * Return a deep-cloned copy of `plan` (single-wave `planFlashmob` output or
 * multi-wave audit/funnel plan) with all persisted string fields, `skillPath`s,
 * `pluginDirs`, `brief`s, and embedded `board` documents scrubbed via
 * `redactGovernanceText` / `redactBoardText`. Never mutates the input `plan`.
 */
function redactGovernancePlanPaths(plan, options = {}) {
  const seen = new WeakMap();

  const walk = (value, keyHint) => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      if (keyHint && PRESERVED_EXACT_PLAN_KEYS.has(keyHint)) {
        return value;
      }
      if (keyHint === 'board' && value.trimStart().startsWith(BOARD_OPEN_PREFIX)) {
        try {
          return redactBoardText(value, options);
        } catch {
          return redactGovernanceText(value, options);
        }
      }
      return redactGovernanceText(value, options);
    }
    if (typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);

    if (Array.isArray(value)) {
      const arr = [];
      seen.set(value, arr);
      for (let i = 0; i < value.length; i += 1) {
        arr.push(walk(value[i], keyHint));
      }
      return arr;
    }

    const clone = {};
    seen.set(value, clone);
    for (const [k, v] of Object.entries(value)) {
      clone[k] = walk(v, k);
    }
    return clone;
  };

  return walk(plan, null);
}

module.exports = {
  REDACTION_TOKENS,
  isValidLuhnPan,
  redactLocalPathsLinear,
  redactLuhnPansLinear,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
};
