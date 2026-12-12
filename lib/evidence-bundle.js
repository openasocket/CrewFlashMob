'use strict';
/**
 * Zero-dependency Static Evidence Bundle Exporter (`lib/evidence-bundle.js`)
 * implementing the shared `crew.evidence-bundle.v1` ZIP archive contract.
 *
 * Produces a self-contained, symlink-safe, secret-scrubbed ZIP archive containing:
 *   - `evidence-manifest.json` (schema metadata + per-file SHA-256 checksums & byte sizes)
 *   - `index.html`             (strict `default-src 'none'` CSP, zero `<script>`, all fields HTML-escaped)
 *   - `board.md`               (secret-scrubbed flashmob board)
 *   - `claims.md`              (secret-scrubbed mediated claims ledger)
 *   - `report.md`              (secret-scrubbed archived report / post-mortem)
 *   - `post-mortem.md`         (optional, included when provided or discovered)
 *
 * Security invariants:
 * - Zero external npm dependencies (pure Node.js `zlib` + IEEE 802.3 CRC-32 PKZIP writer).
 * - Fail-closed zip-slip prevention (`assertSafeZipEntryName` rejects `..`, absolute paths,
 *   backslashes, drive letters, and control characters).
 * - Fail-closed symlink protection (`O_NOFOLLOW` bounded reads + atomic `wx` writes at `0o600`
 *   via `lib/fs-safe.js`).
 * - Linear-time secret & workstation-path scrubbing on all archive contents.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { FlashmobError, parseBoard, slugOk } = require('./flashmob');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  scrubWorkstationHomePath,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('./fs-safe');
const {
  parseClaimsLedger,
  renderClaimsLedger,
  summarizeParsedClaims,
  scrubSecretAssignments,
} = require('./claim-ledger');

const EVIDENCE_BUNDLE_SCHEMA = 'crew.evidence-bundle.v1';
const EVIDENCE_BUNDLE_SCHEMA_VERSION = 1;
const EVIDENCE_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
const MAX_SOURCE_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB per input file (mirrors funnel-audit MAX_GRAPH_BYTES)
const DEFAULT_MAX_EXPORT_BYTES = 256 * 1024 * 1024; // 256 MiB total uncompressed CLI bundle default
const CEILING_MAX_EXPORT_BYTES = 512 * 1024 * 1024; // 512 MiB ceiling via CREW_MAX_EXPORT_BYTES
const MAX_HTTP_EXPORT_BYTES = 64 * 1024 * 1024; // 64 MiB safe in-memory ceiling for loopback GET /export.zip
const MAX_INDEX_INLINE_PREVIEW_BYTES = 256 * 1024; // 256 KiB inline <pre> preview in index.html (full file preserved in ZIP)
const MAX_EXPORT_CLI_JSON_BYTES = 8192;

function resolveMaxExportBytes(explicitBytes, env = process.env) {
  let raw = explicitBytes;
  if (raw === undefined && env && env.CREW_MAX_EXPORT_BYTES !== undefined && String(env.CREW_MAX_EXPORT_BYTES).trim() !== '') {
    raw = Number(String(env.CREW_MAX_EXPORT_BYTES).trim());
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw), CEILING_MAX_EXPORT_BYTES);
  }
  return DEFAULT_MAX_EXPORT_BYTES;
}

function truncateInlinePreview(text, filename, maxBytes = MAX_INDEX_INLINE_PREVIEW_BYTES) {
  const str = String(text ?? '');
  const totalBytes = Buffer.byteLength(str, 'utf8');
  if (totalBytes <= maxBytes) return str;
  const sliced = Buffer.from(str, 'utf8').subarray(0, maxBytes).toString('utf8');
  return `${sliced}\n\n... [inline preview truncated at ${Math.round(maxBytes / 1024)} KiB of ${(totalBytes / 1024 / 1024).toFixed(2)} MiB — see full ${filename} inside the ZIP archive]`;
}

// Precompute IEEE 802.3 CRC-32 lookup table (polynomial 0xEDB88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

function hasDotDotSegment(rawPath) {
  return String(rawPath || '')
    .split(/[\\/]+/)
    .some((seg) => seg === '..');
}

/**
 * Fail-closed zip-slip guard for archive entry names.
 */
function assertSafeZipEntryName(entryName) {
  if (typeof entryName !== 'string' || !entryName.trim() || entryName.includes('\0')) {
    throw new FlashmobError('ZipSlip', 'Invalid ZIP entry name: expected non-empty UTF-8 string');
  }
  if (entryName.includes('\\')) {
    throw new FlashmobError('ZipSlip', `Refusing backslash in ZIP entry name: ${entryName}`);
  }
  if (entryName.startsWith('/') || /^[A-Za-z]:/.test(entryName)) {
    throw new FlashmobError('ZipSlip', `Refusing absolute path in ZIP entry name: ${entryName}`);
  }
  if (/[\x00-\x1f\x7f]/.test(entryName)) {
    throw new FlashmobError('ZipSlip', `Refusing control characters in ZIP entry name: ${entryName}`);
  }
  const segments = entryName.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new FlashmobError('ZipSlip', `Refusing unsafe path segment in ZIP entry name: ${entryName}`);
    }
  }
  return entryName;
}

/**
 * Scrub private keys, bearer tokens, provider API keys, credential assignments,
 * workstation home paths, workspace roots, and macOS `/var/folders/...` paths
 * in linear time.
 */
function scrubEvidenceText(raw, env = process.env, options = {}) {
  let out = String(raw ?? '');
  if (!out) return '';
  // PEM private key blocks (bounded linear scan without catastrophic backtracking)
  let pemPos = 0;
  while (pemPos < out.length) {
    const startIdx = out.indexOf('-----BEGIN ', pemPos);
    if (startIdx === -1) break;
    const headerEnd = out.indexOf('-----', startIdx + 11);
    if (headerEnd === -1) break;
    const header = out.slice(startIdx, headerEnd + 5);
    if (header.includes('PRIVATE KEY')) {
      const endMarker = out.indexOf('-----END ', headerEnd + 5);
      if (endMarker !== -1) {
        const closeEnd = out.indexOf('-----', endMarker + 9);
        if (closeEnd !== -1) {
          out = `${out.slice(0, startIdx)}<redacted-private-key>${out.slice(closeEnd + 5)}`;
          pemPos = startIdx + '<redacted-private-key>'.length;
          continue;
        }
      }
      out = `${out.slice(0, startIdx)}<redacted-private-key>`;
      break;
    }
    pemPos = headerEnd + 5;
  }

  // Authorization headers (Bearer / Basic)
  out = out.replace(
    /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{8,512})/gi,
    '$1<redacted-token>'
  );

  // Provider API key formats (xai-, sk-, gh*_, AKIA..., AIza..., xox*)
  out = out.replace(
    /\b(xai-[A-Za-z0-9_-]{12,256})\b/g,
    '<redacted-secret>'
  );

  // Assignment-based credential redaction + standard provider keys
  out = scrubSecretAssignments(out);

  // Workstation home paths, workspace roots, and temp dirs
  out = scrubWorkstationHomePath(out, env, {
    workspaceRoot: options.workspaceRoot || null,
    scrubTmpDir: true,
  });

  return out;
}

function toDosTimeDate(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date('2026-01-01T00:00:00Z');
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const dosDate = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  return { dosTime, dosDate };
}

/**
 * Build a standards-compliant PKZIP archive Buffer with zero external dependencies.
 * Every entry name is validated against zip-slip attacks before serialization.
 */
function createZipBuffer(entries, { timestamp = null } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('createZipBuffer requires a non-empty array of { name, content } entries');
  }
  const { dosTime, dosDate } = toDosTimeDate(timestamp ? new Date(timestamp) : new Date());
  const localParts = [];
  const centralParts = [];
  const seenNames = new Set();
  let offset = 0;

  for (const entry of entries) {
    const safeName = assertSafeZipEntryName(entry.name);
    if (seenNames.has(safeName)) {
      throw new Error(`Duplicate ZIP entry name: ${safeName}`);
    }
    seenNames.add(safeName);

    const nameBuf = Buffer.from(safeName, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(String(entry.content ?? ''), 'utf8');
    const checksum = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = deflated.length < rawBuf.length;
    const compMethod = useDeflate ? 8 : 0;
    const compBuf = useDeflate ? deflated : rawBuf;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(compMethod, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, compBuf);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(compMethod, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Parse and verify a PKZIP buffer (validating safe entry names and CRC-32 checksums).
 */
function parseZipBuffer(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('Invalid ZIP buffer');
  }
  let eocdPos = -1;
  const minPos = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minPos; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error('Invalid ZIP buffer: EOCD record not found');
  }
  const entryCount = zipBuf.readUInt16LE(eocdPos + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);
  const entries = new Map();
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid ZIP buffer: corrupt central directory header');
    }
    const compMethod = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const rawSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const lfhOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    assertSafeZipEntryName(name);

    if (lfhOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP buffer: corrupt local header for ${name}`);
    }
    const lfhNameLen = zipBuf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);

    let data;
    if (compMethod === 0) {
      data = Buffer.from(compData);
    } else if (compMethod === 8) {
      data = zlib.inflateRawSync(compData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compMethod} for ${name}`);
    }
    if (data.length !== rawSize) {
      throw new Error(`ZIP size mismatch for ${name}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for ${name}`);
    }
    entries.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function resolveSafeInputPath(rawPath, cwd, label, enforceContainment = false) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new FlashmobError('BadPath', `Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmed = rawPath.trim();
  if (hasDotDotSegment(trimmed)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in ${label}: ${trimmed}`);
  }
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedCwd, trimmed);
  if (enforceContainment) {
    const rel = path.relative(resolvedCwd, abs);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError('PathTraversal', `Refusing ${label} outside working directory: ${trimmed}`);
    }
  }
  assertNoAncestorSymlinks(abs, label, enforceContainment ? resolvedCwd : null);
  const st = assertNotSymlinkIfExists(abs, label);
  if (!st || !st.isFile()) {
    throw new FlashmobError('BadPath', `${label} does not exist or is not a regular file: ${trimmed}`);
  }
  return { abs, stopDir: enforceContainment ? resolvedCwd : null };
}

function discoverLatestFlashmobDir(cwd, preferredSlug = null) {
  const fmRoot = path.join(path.resolve(cwd), '.crew', 'flashmob');
  try {
    const rootSt = assertNotSymlinkIfExists(fmRoot, '.crew/flashmob');
    if (!rootSt || !rootSt.isDirectory()) return null;
    if (preferredSlug && slugOk(preferredSlug)) {
      const candidate = path.join(fmRoot, preferredSlug);
      const st = assertNotSymlinkIfExists(candidate, `flashmob dir ${preferredSlug}`);
      if (st && st.isDirectory()) return { slug: preferredSlug, dir: candidate };
      return null;
    }
    const names = fs.readdirSync(fmRoot).filter((n) => slugOk(n)).sort();
    let best = null;
    for (const name of names) {
      const dir = path.join(fmRoot, name);
      const st = assertNotSymlinkIfExists(dir, `flashmob dir ${name}`);
      if (!st || !st.isDirectory()) continue;
      const boardFile = path.join(dir, 'board.md');
      const claimsFile = path.join(dir, 'claims.md');
      let mtime = st.mtimeMs;
      for (const probe of [boardFile, claimsFile]) {
        const pst = assertNotSymlinkIfExists(probe, probe);
        if (pst && pst.isFile() && pst.mtimeMs > mtime) mtime = pst.mtimeMs;
      }
      if (!best || mtime >= best.mtime) {
        best = { slug: name, dir, mtime };
      }
    }
    return best ? { slug: best.slug, dir: best.dir } : null;
  } catch {
    return null;
  }
}

function loadLatestArchivedReportText(telemetryDir, projectHint = null) {
  if (!telemetryDir) return null;
  const reportsDir = path.join(telemetryDir, 'reports');
  const indexPath = path.join(reportsDir, 'index.json');
  try {
    assertNoAncestorSymlinks(indexPath, 'reports index.json', telemetryDir);
    const idxSt = assertNotSymlinkIfExists(indexPath, 'reports index.json');
    if (!idxSt || !idxSt.isFile()) return null;
    const indexDoc = JSON.parse(readRegularFileBounded(indexPath, MAX_SOURCE_FILE_BYTES, 'reports index.json', telemetryDir));
    const list = Array.isArray(indexDoc && indexDoc.reports) ? indexDoc.reports : [];
    if (list.length === 0) return null;
    const match = projectHint
      ? list.find((r) => r && typeof r.project === 'string' && r.project.toLowerCase() === String(projectHint).toLowerCase()) || list[0]
      : list[0];
    if (!match || typeof match.reportId !== 'string' || !/^rpt_[a-z0-9_-]{6,64}$/i.test(match.reportId)) {
      return null;
    }
    const rptFile = path.join(reportsDir, `${match.reportId}.json`);
    assertNoAncestorSymlinks(rptFile, 'archived report', telemetryDir);
    const rptSt = assertNotSymlinkIfExists(rptFile, 'archived report');
    if (!rptSt || !rptSt.isFile()) return null;
    const snap = JSON.parse(readRegularFileBounded(rptFile, MAX_SOURCE_FILE_BYTES, 'archived report', telemetryDir));
    const lines = [
      `# Archived Crew Audit Report: ${snap.project || match.project || 'workspace'}`,
      '',
      `- Report ID: ${snap.reportId || match.reportId}`,
      `- Generated: ${snap.createdAtUtc || ''}`,
      `- Readiness Score: ${snap.readinessScore ?? 'n/a'} (Grade: ${snap.riskGrade || 'n/a'})`,
      `- Posture: ${snap.overallPosture || 'n/a'}`,
      `- Findings: ${Array.isArray(snap.findings) ? snap.findings.length : 0}`,
      '',
    ];
    if (Array.isArray(snap.findings) && snap.findings.length > 0) {
      lines.push('## Findings', '');
      for (const f of snap.findings.slice(0, 60)) {
        lines.push(`- [${String(f.severity || 'medium').toUpperCase()}] ${f.id || ''} ${f.title || ''} (${f.location || 'workspace'})`);
      }
      lines.push('');
    }
    return {
      markdown: `${lines.join('\n')}`,
      json: JSON.stringify(
        {
          reportId: snap.reportId || match.reportId,
          project: snap.project || match.project || 'workspace',
          createdAtUtc: snap.createdAtUtc || null,
          readinessScore: snap.readinessScore ?? null,
          riskGrade: snap.riskGrade || null,
          overallPosture: snap.overallPosture || null,
          severityCounts: snap.severityCounts || null,
          findings: Array.isArray(snap.findings) ? snap.findings : [],
        },
        null,
        2
      ),
    };
  } catch {
    return null;
  }
}

/**
 * Render a strictly zero-`<script>`, `default-src 'none'` static HTML evidence
 * index with every interpolated field HTML-escaped.
 */
function renderStaticEvidenceIndexHtml({
  flashmob,
  project,
  generatedAtUtc,
  boardSummary,
  claimsSummary,
  reportMarkdown,
  postMortemMarkdown,
  manifestFiles,
}) {
  const safeTitle = escapeHtml(`Crew Evidence Bundle — ${flashmob}`);
  const safeFlashmob = escapeHtml(flashmob);
  const safeProject = escapeHtml(project);
  const safeGenerated = escapeHtml(generatedAtUtc);

  const unconfirmedList = Array.isArray(claimsSummary && claimsSummary.unconfirmedHighCritical)
    ? claimsSummary.unconfirmedHighCritical
    : [];
  const disputeList = Array.isArray(claimsSummary && claimsSummary.openDisputes)
    ? claimsSummary.openDisputes
    : [];
  const claimsRows = Array.isArray(claimsSummary && claimsSummary.claims)
    ? claimsSummary.claims
        .map(
          (c) =>
            `<tr>` +
            `<td><code>${escapeHtml(c.id)}</code></td>` +
            `<td><span class="badge sev-${escapeHtml(c.severity)}">${escapeHtml(c.severity.toUpperCase())}</span></td>` +
            `<td>${escapeHtml(c.status)}</td>` +
            `<td>${escapeHtml(c.author)}</td>` +
            `<td><code>${escapeHtml(c.location)}</code></td>` +
            `<td>${escapeHtml(c.title)}</td>` +
            `<td>${escapeHtml(c.evidence)}</td>` +
            `<td>${escapeHtml((c.confirmedBy || []).join(', ') || '—')}</td>` +
            `<td>${escapeHtml((c.disputedBy || []).join(', ') || '—')}</td>` +
            `</tr>`
        )
        .join('\n')
    : '';

  const boardPostsRows = Array.isArray(boardSummary && boardSummary.posts)
    ? boardSummary.posts
        .map(
          (p) =>
            `<tr>` +
            `<td>#${escapeHtml(p.number)}</td>` +
            `<td><code>@${escapeHtml(p.from)}</code></td>` +
            `<td><code>@${escapeHtml(p.to)}</code></td>` +
            `<td><pre class="cell-pre">${escapeHtml(p.body)}</pre></td>` +
            `</tr>`
        )
        .join('\n')
    : '';

  const manifestRows = (manifestFiles || [])
    .map(
      (f) =>
        `<tr>` +
        `<td><code>${escapeHtml(f.path)}</code></td>` +
        `<td>${escapeHtml(f.bytes)}</td>` +
        `<td><code>${escapeHtml(f.sha256)}</code></td>` +
        `</tr>`
    )
    .join('\n');

  const reportPreview = truncateInlinePreview(
    reportMarkdown || 'No archived report available.',
    'report.md'
  );
  const postMortemPreview = postMortemMarkdown
    ? truncateInlinePreview(postMortemMarkdown, 'post-mortem.md')
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${EVIDENCE_HTML_CSP}">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: dark light; --bg: #0a0e14; --surface: #111822; --card: #151e2b; --border: #243347; --text: #e6edf5; --muted: #93a4ba; --accent: #6eb2ff; --crit: #ff6b6b; --high: #ffb86c; --med: #f1fa8c; --low: #8be9fd; }
  @media (prefers-color-scheme: light) { :root { --bg: #f6f8fb; --surface: #ffffff; --card: #ffffff; --border: #d8e1ec; --text: #142030; --muted: #4b5d75; --accent: #1d64c8; --crit: #b91c1c; --high: #b45309; --med: #854d0e; --low: #0369a1; } }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; padding: 24px; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  header, section { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 18px; }
  h1, h2 { margin: 0 0 12px; }
  h1 { font-size: 1.4rem; }
  h2 { font-size: 1.1rem; color: var(--accent); }
  .meta { display: flex; flex-wrap: wrap; gap: 12px 20px; color: var(--muted); font-size: 0.9rem; }
  table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
  th, td { text-align: left; border-bottom: 1px solid var(--border); padding: 8px 10px; vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.84rem; }
  pre { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
  .cell-pre { margin: 0; border: 0; padding: 0; background: transparent; }
  .badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-weight: 700; font-size: 0.75rem; border: 1px solid var(--border); }
  .sev-critical { color: var(--crit); }
  .sev-high { color: var(--high); }
  .sev-medium { color: var(--med); }
  .sev-low { color: var(--low); }
  .pill-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  .pill { background: var(--surface); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; font-size: 0.82rem; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${safeTitle}</h1>
    <div class="meta">
      <span>Schema: <code>${escapeHtml(EVIDENCE_BUNDLE_SCHEMA)}</code></span>
      <span>Project: <code>${safeProject}</code></span>
      <span>Flashmob: <code>${safeFlashmob}</code></span>
      <span>Generated: <code>${safeGenerated}</code></span>
      <span>Security: <code>Zero-JS / CSP default-src 'none'</code></span>
    </div>
  </header>

  <section>
    <h2>Mediated Claim Ledger Summary</h2>
    <div class="pill-row">
      <span class="pill">Total Claims: ${escapeHtml((claimsSummary && claimsSummary.totalClaims) || 0)}</span>
      <span class="pill">Confirmed: ${escapeHtml((claimsSummary && claimsSummary.counts && claimsSummary.counts.confirmed) || 0)}</span>
      <span class="pill">Unconfirmed High/Critical: ${escapeHtml(unconfirmedList.length > 0 ? unconfirmedList.join(', ') : 'none')}</span>
      <span class="pill">Open Disputes: ${escapeHtml(disputeList.length > 0 ? disputeList.join(', ') : 'none')}</span>
    </div>
    ${
      claimsRows
        ? `<table><thead><tr><th>ID</th><th>Severity</th><th>Status</th><th>Author</th><th>Location</th><th>Title</th><th>Evidence</th><th>Confirmed By</th><th>Disputed By</th></tr></thead><tbody>${claimsRows}</tbody></table>`
        : '<p>No claims recorded in this bundle.</p>'
    }
  </section>

  <section>
    <h2>Flashmob Board Transcript</h2>
    ${
      boardPostsRows
        ? `<table><thead><tr><th>#</th><th>From</th><th>To</th><th>Message</th></tr></thead><tbody>${boardPostsRows}</tbody></table>`
        : '<p>No board posts recorded in this bundle.</p>'
    }
  </section>

  <section>
    <h2>Archived Report &amp; Post-Mortem</h2>
    <pre>${escapeHtml(reportPreview)}</pre>
    ${
      postMortemPreview
        ? `<h3>Post-Mortem</h3><pre>${escapeHtml(postMortemPreview)}</pre>`
        : ''
    }
  </section>

  <section>
    <h2>Evidence Manifest Checksums (SHA-256)</h2>
    <table>
      <thead><tr><th>File</th><th>Bytes</th><th>SHA-256</th></tr></thead>
      <tbody>${manifestRows}</tbody>
    </table>
  </section>
</div>
</body>
</html>
`;
}

/**
 * Assemble the shared `crew.evidence-bundle.v1` ZIP archive buffer + manifest.
 */
function buildEvidenceBundleZip(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const cwd = path.resolve(opts.cwd || process.cwd());
  const enforceContainment = Boolean(opts.enforceContainment);
  const telemetryDir = opts.telemetryDir || path.join(resolveCrewConfigDir(env), 'telemetry');
  const generatedAtUtc = opts.generatedAtUtc || new Date().toISOString();

  const maxBundleBytes = resolveMaxExportBytes(opts.maxBundleBytes, env);
  const maxSourceBytes = Math.min(
    typeof opts.maxSourceFileBytes === 'number' && Number.isFinite(opts.maxSourceFileBytes) && opts.maxSourceFileBytes > 0
      ? Math.min(Math.floor(opts.maxSourceFileBytes), MAX_SOURCE_FILE_BYTES)
      : MAX_SOURCE_FILE_BYTES,
    maxBundleBytes
  );
  const discovered = discoverLatestFlashmobDir(cwd, opts.flashmob || null);

  // 1. Load board.md
  let rawBoard = '';
  let inferredSlug = opts.flashmob && slugOk(opts.flashmob) ? opts.flashmob : null;
  if (typeof opts.boardText === 'string') {
    rawBoard = opts.boardText;
  } else if (opts.boardPath) {
    const safe = resolveSafeInputPath(opts.boardPath, cwd, 'board.md', enforceContainment);
    rawBoard = readRegularFileBounded(safe.abs, maxSourceBytes, 'board.md', safe.stopDir);
    if (!inferredSlug) {
      const parent = path.basename(path.dirname(safe.abs));
      if (slugOk(parent)) inferredSlug = parent;
    }
  } else if (discovered) {
    const candidate = path.join(discovered.dir, 'board.md');
    const st = assertNotSymlinkIfExists(candidate, 'board.md');
    if (st && st.isFile()) {
      rawBoard = readRegularFileBounded(candidate, maxSourceBytes, 'board.md', cwd);
    }
    inferredSlug = inferredSlug || discovered.slug;
  }

  let parsedBoard = null;
  if (rawBoard.trim()) {
    try {
      parsedBoard = parseBoard(rawBoard);
      if (!inferredSlug && parsedBoard.flashmob) inferredSlug = parsedBoard.flashmob;
    } catch {
      parsedBoard = null;
    }
  }

  // 2. Load claims.md
  let rawClaims = '';
  if (typeof opts.claimsText === 'string') {
    rawClaims = opts.claimsText;
  } else if (opts.claimsPath) {
    const safe = resolveSafeInputPath(opts.claimsPath, cwd, 'claims.md', enforceContainment);
    rawClaims = readRegularFileBounded(safe.abs, maxSourceBytes, 'claims.md', safe.stopDir);
    if (!inferredSlug) {
      const parent = path.basename(path.dirname(safe.abs));
      if (slugOk(parent)) inferredSlug = parent;
    }
  } else if (discovered) {
    const candidate = path.join(discovered.dir, 'claims.md');
    const st = assertNotSymlinkIfExists(candidate, 'claims.md');
    if (st && st.isFile()) {
      rawClaims = readRegularFileBounded(candidate, maxSourceBytes, 'claims.md', cwd);
    }
    inferredSlug = inferredSlug || discovered.slug;
  }

  let parsedClaims = null;
  let claimsSummary = null;
  if (rawClaims.trim()) {
    try {
      parsedClaims = parseClaimsLedger(rawClaims);
      claimsSummary = summarizeParsedClaims(parsedClaims);
      if (!inferredSlug && parsedClaims.flashmob) inferredSlug = parsedClaims.flashmob;
    } catch {
      parsedClaims = null;
    }
  }

  let fallbackSlug = path
    .basename(cwd)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '');
  while (fallbackSlug.endsWith('-')) {
    fallbackSlug = fallbackSlug.slice(0, -1);
  }
  const flashmobSlug =
    inferredSlug && slugOk(inferredSlug)
      ? inferredSlug
      : fallbackSlug && slugOk(fallbackSlug)
        ? fallbackSlug
        : 'evidence-bundle';

  const projectName = String(opts.project || path.basename(cwd) || 'workspace')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 64) || 'workspace';

  // 3. Load archived report / post-mortem
  let rawReport = '';
  let archivedReportJson = null;
  if (typeof opts.reportText === 'string') {
    rawReport = opts.reportText;
  } else if (opts.reportPath) {
    const safe = resolveSafeInputPath(opts.reportPath, cwd, 'report file', enforceContainment);
    rawReport = readRegularFileBounded(safe.abs, maxSourceBytes, 'report file', safe.stopDir);
  } else {
    const archived = loadLatestArchivedReportText(telemetryDir, projectName);
    if (archived) {
      rawReport = archived.markdown;
      archivedReportJson = archived.json;
    }
  }

  let rawPostMortem = '';
  if (typeof opts.postMortemText === 'string') {
    rawPostMortem = opts.postMortemText;
  } else if (opts.postMortemPath) {
    const safe = resolveSafeInputPath(opts.postMortemPath, cwd, 'post-mortem file', enforceContainment);
    rawPostMortem = readRegularFileBounded(safe.abs, maxSourceBytes, 'post-mortem file', safe.stopDir);
  }

  // 4. Scrub secrets and workstation paths from all included contents
  const scrubOpts = { workspaceRoot: cwd };
  const scrubbedBoard = rawBoard.trim()
    ? scrubEvidenceText(rawBoard, env, scrubOpts)
    : `<!-- crew-board:v1 flashmob=${flashmobSlug} -->\n<!-- /crew-board -->\n`;
  const scrubbedClaims = rawClaims.trim()
    ? scrubEvidenceText(rawClaims, env, scrubOpts)
    : renderClaimsLedger(flashmobSlug, []);
  const scrubbedReport = rawReport.trim()
    ? scrubEvidenceText(rawReport, env, scrubOpts)
    : `# Crew Evidence Report — ${flashmobSlug}\n\n- Project: ${projectName}\n- Generated: ${generatedAtUtc}\n- Board posts: ${parsedBoard ? parsedBoard.posts.length : 0}\n- Claims: ${claimsSummary ? claimsSummary.totalClaims : 0}\n- Unconfirmed High/Critical: ${claimsSummary && claimsSummary.unconfirmedHighCritical.length > 0 ? claimsSummary.unconfirmedHighCritical.join(', ') : 'none'}\n`;
  const scrubbedPostMortem = rawPostMortem.trim()
    ? scrubEvidenceText(rawPostMortem, env, scrubOpts)
    : '';
  const scrubbedReportJson = archivedReportJson
    ? scrubEvidenceText(archivedReportJson, env, scrubOpts)
    : null;

  // Re-parse scrubbed claims/board so index.html reflects strictly scrubbed content!
  let scrubbedBoardSummary = null;
  try {
    scrubbedBoardSummary = parseBoard(scrubbedBoard);
  } catch {
    scrubbedBoardSummary = parsedBoard
      ? {
          flashmob: parsedBoard.flashmob,
          posts: parsedBoard.posts.map((p) => ({
            ...p,
            body: scrubEvidenceText(p.body, env, scrubOpts),
          })),
        }
      : { flashmob: flashmobSlug, posts: [] };
  }

  let scrubbedClaimsSummary = null;
  try {
    scrubbedClaimsSummary = summarizeParsedClaims(parseClaimsLedger(scrubbedClaims));
  } catch {
    scrubbedClaimsSummary = claimsSummary || summarizeParsedClaims({ flashmob: flashmobSlug, claims: [] });
  }

  // 5. Prepare content files (excluding index.html and evidence-manifest.json initially)
  const contentFiles = [
    { name: 'board.md', contentType: 'text/markdown; charset=utf-8', buf: Buffer.from(scrubbedBoard, 'utf8') },
    { name: 'claims.md', contentType: 'text/markdown; charset=utf-8', buf: Buffer.from(scrubbedClaims, 'utf8') },
    { name: 'report.md', contentType: 'text/markdown; charset=utf-8', buf: Buffer.from(scrubbedReport, 'utf8') },
  ];
  if (scrubbedPostMortem) {
    contentFiles.push({
      name: 'post-mortem.md',
      contentType: 'text/markdown; charset=utf-8',
      buf: Buffer.from(scrubbedPostMortem, 'utf8'),
    });
  }
  if (scrubbedReportJson) {
    contentFiles.push({
      name: 'report.json',
      contentType: 'application/json; charset=utf-8',
      buf: Buffer.from(scrubbedReportJson, 'utf8'),
    });
  }

  // Compute checksums for content files to display in index.html
  const previewManifestFiles = contentFiles
    .map((f) => ({
      path: f.name,
      sha256: sha256Hex(f.buf),
      bytes: f.buf.length,
      contentType: f.contentType,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const indexHtml = renderStaticEvidenceIndexHtml({
    flashmob: flashmobSlug,
    project: projectName,
    generatedAtUtc,
    boardSummary: scrubbedBoardSummary,
    claimsSummary: scrubbedClaimsSummary,
    reportMarkdown: scrubbedReport,
    postMortemMarkdown: scrubbedPostMortem,
    manifestFiles: previewManifestFiles,
  });

  // Defense-in-depth invariant: NEVER emit any <script tag in static evidence HTML.
  if (/<script\b/i.test(indexHtml)) {
    throw new Error('Security invariant violation: static evidence index.html must contain zero <script> tags');
  }

  const indexBuf = Buffer.from(indexHtml, 'utf8');
  const allBundleFiles = [
    ...contentFiles,
    { name: 'index.html', contentType: 'text/html; charset=utf-8', buf: indexBuf },
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const totalUncompressedBytes = allBundleFiles.reduce((acc, f) => acc + f.buf.length, 0);
  if (totalUncompressedBytes > maxBundleBytes) {
    throw new FlashmobError(
      'OversizedBundle',
      `Evidence bundle uncompressed size (${totalUncompressedBytes} bytes) exceeds ${maxBundleBytes} byte limit (raise via CREW_MAX_EXPORT_BYTES up to ${CEILING_MAX_EXPORT_BYTES})`
    );
  }

  const manifest = {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    schemaVersion: EVIDENCE_BUNDLE_SCHEMA_VERSION,
    generatedAtUtc,
    flashmob: flashmobSlug,
    project: projectName,
    csp: EVIDENCE_HTML_CSP,
    zeroScript: true,
    secretScrubbed: true,
    claimsSummary: {
      totalClaims: scrubbedClaimsSummary.totalClaims,
      unconfirmedHighCritical: scrubbedClaimsSummary.unconfirmedHighCritical,
      openDisputes: scrubbedClaimsSummary.openDisputes,
    },
    files: allBundleFiles.map((f) => ({
      path: f.name,
      sha256: sha256Hex(f.buf),
      bytes: f.buf.length,
      contentType: f.contentType,
    })),
  };

  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const zipEntries = [
    { name: 'evidence-manifest.json', content: manifestBuf },
    ...allBundleFiles.map((f) => ({ name: f.name, content: f.buf })),
  ];

  const zipBuffer = createZipBuffer(zipEntries, { timestamp: generatedAtUtc });
  return {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    flashmob: flashmobSlug,
    project: projectName,
    zipBuffer,
    bytes: zipBuffer.length,
    sha256: sha256Hex(zipBuffer),
    manifest,
  };
}

/**
 * Atomically export a `crew.evidence-bundle.v1` ZIP archive to `outPath` via
 * `writeAtomicNoFollow` (symlink fail-closed, `0o600`, no `..` traversal).
 */
function exportEvidenceBundleToFile(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const outPath = opts.outPath;
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) {
    throw new FlashmobError('BadPath', 'Invalid --out path: expected non-empty .zip path without null bytes');
  }
  const trimmedOut = outPath.trim();
  if (hasDotDotSegment(trimmedOut)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --out: ${trimmedOut}`);
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const resolvedOut = path.isAbsolute(trimmedOut)
    ? path.resolve(trimmedOut)
    : path.resolve(cwd, trimmedOut);
  if (opts.enforceContainment) {
    const rel = path.relative(cwd, resolvedOut);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError('PathTraversal', `Refusing --out outside working directory: ${trimmedOut}`);
    }
  }
  const stopDir = opts.enforceContainment ? cwd : null;
  assertNoAncestorSymlinks(resolvedOut, 'evidence bundle ZIP', stopDir);
  assertNotSymlinkIfExists(resolvedOut, 'evidence bundle ZIP');

  const built = buildEvidenceBundleZip({ ...opts, cwd });
  writeAtomicNoFollow(resolvedOut, built.zipBuffer, 'evidence bundle ZIP', 0o600, stopDir);

  return {
    ok: true,
    schema: built.schema,
    flashmob: built.flashmob,
    project: built.project,
    outPath: path.isAbsolute(trimmedOut)
      ? resolvedOut
      : path.relative(cwd, resolvedOut).split(path.sep).join('/'),
    bytes: built.bytes,
    sha256: built.sha256,
    manifest: built.manifest,
  };
}

module.exports = {
  EVIDENCE_BUNDLE_SCHEMA,
  EVIDENCE_BUNDLE_SCHEMA_VERSION,
  EVIDENCE_HTML_CSP,
  MAX_SOURCE_FILE_BYTES,
  DEFAULT_MAX_EXPORT_BYTES,
  CEILING_MAX_EXPORT_BYTES,
  MAX_HTTP_EXPORT_BYTES,
  MAX_INDEX_INLINE_PREVIEW_BYTES,
  MAX_EXPORT_CLI_JSON_BYTES,
  resolveMaxExportBytes,
  truncateInlinePreview,
  crc32,
  sha256Hex,
  escapeHtml,
  assertSafeZipEntryName,
  scrubEvidenceText,
  createZipBuffer,
  parseZipBuffer,
  renderStaticEvidenceIndexHtml,
  buildEvidenceBundleZip,
  exportEvidenceBundleToFile,
};
