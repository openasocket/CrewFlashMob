'use strict';
/**
 * Zero-dependency Deterministic Agent Remediation Playbook Generator (`*-remediation.md`)
 * for CrewFlashMob Security & Risk Audits.
 *
 * Generates a single, self-contained Markdown remediation file that a developer
 * can hand directly to any coding agent/harness (Claude Code, Codex, Antigravity,
 * Grok, Cursor, Gemini CLI, Copilot) to resolve 100% of audit findings safely
 * without introducing regressions.
 *
 * Enriches every finding at $0 LLM cost using:
 *  - `.crew/graph.json` (with `rustygraphify-out/graph.json` & static import fallback)
 *    via `lib/context-pack.js` (`buildContextPack`, `extractExportedSignatures`)
 *  - Exact enclosing function/method/class detection & bounded line-numbered snippets
 *  - Function-level caller site scan across 1-hop `rdeps` + same file
 *  - Data-flow inputs, external sources/sinks, exported API contracts, and Funnel taint chains
 *  - Blast-radius tiering, matching test discovery, disjoint file fix waves, and
 *    per-finding non-regression verification checklists
 *
 * Security invariants:
 *  - Strictly zero external dependencies (Node.js >= 18)
 *  - Fail-closed symlink & workspace-escape checks via `lib/fs-safe.js`
 *  - Linear O(N) scanning (zero catastrophic regex backtracking)
 *  - Scrubs workstation `$HOME` prefixes from all generated paths/text
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildContextPack, isTestFilePath, MAX_PACK_OUT_FILE_BYTES } = require('./context-pack');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  scrubWorkstationHomePath,
} = require('./fs-safe');

const REMEDIATION_SCHEMA_VERSION = 1;
const MAX_SOURCE_FILE_BYTES = 512 * 1024;
const MAX_CALLER_FILE_BYTES = 256 * 1024;
const MAX_CALLER_FILES_PER_FINDING = 14;
const MAX_CALL_SITES_PER_FINDING = 10;
const MAX_SNIPPET_RADIUS_LINES = 10;
const MAX_SNIPPET_LINE_CHARS = 180;
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

const SEVERITY_ORDER = Object.freeze({
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
});

const MAX_REMEDIATION_INPUT_BYTES = 4 * 1024 * 1024;

function normalizeFindingSeverity(raw, securitySeverityScore = null) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'critical' || s === 'crit' || s === 'blocker') return 'critical';
  if (s === 'high' || s === 'severe') return 'high';
  if (s === 'medium' || s === 'moderate' || s === 'med' || s === 'warning' || s === 'warn') return 'medium';
  if (s === 'low' || s === 'info' || s === 'note' || s === 'informational') return 'low';
  if (Number.isFinite(Number(securitySeverityScore))) {
    const score = Number(securitySeverityScore);
    if (score >= 9.0) return 'critical';
    if (score >= 7.0) return 'high';
    if (score >= 4.0) return 'medium';
    return 'low';
  }
  if (s === 'error') return 'high';
  return 'medium';
}

function normalizeGenericFinding(raw, idx, fallbackSource = 'Agent') {
  const f = raw && typeof raw === 'object' ? raw : {};
  const severity = normalizeFindingSeverity(f.severity || f.level, f.securitySeverity);
  const sources = Array.isArray(f.sources) && f.sources.length > 0
    ? f.sources
    : [f.source || f.agent || f.persona || fallbackSource];
  let location = String(f.location || '').trim();
  if (!location && f.file) {
    location = f.line ? `${f.file}:${f.line}` : String(f.file);
  }
  if (!location) location = 'repository';
  return {
    id: f.id || `F-${String(idx + 1).padStart(2, '0')}`,
    severity,
    bucket: String(f.bucket || f.category || 'security').trim().toLowerCase(),
    orgRisk: String(f.orgRisk || f.risk || 'breach').trim().toLowerCase(),
    title: String(f.title || f.ruleId || f.message || 'Untitled finding').trim(),
    location,
    evidence: String(f.evidence || f.detail || f.message || '').trim(),
    recommendation: String(f.recommendation || f.fix || f.remediation || 'Remediate the root cause and add a regression test.').trim(),
    sources,
    corroborated: Boolean(f.corroborated || sources.length > 1),
    fanIn: Number(f.fanIn || 0),
    blastMultiplier: Number(f.blastMultiplier || 1),
    effectiveRiskMass: Number(f.effectiveRiskMass || 0),
  };
}

/**
 * Convert a SARIF 2.1.0 document (e.g. CipherPunk, TinFoil, Semgrep, CodeQL)
 * into normalized findings for the $0 remediation playbook generator.
 */
function parseSarifToFindings(sarifObj) {
  const runs = Array.isArray(sarifObj && sarifObj.runs) ? sarifObj.runs : [];
  const findings = [];
  for (const run of runs) {
    const driver = run && run.tool && run.tool.driver ? run.tool.driver : {};
    const toolName = String(driver.name || 'SecurityScanner').trim();
    const rulesById = new Map();
    for (const r of Array.isArray(driver.rules) ? driver.rules : []) {
      if (r && r.id) rulesById.set(r.id, r);
    }
    for (const res of Array.isArray(run && run.results) ? run.results : []) {
      if (!res || typeof res !== 'object') continue;
      const rule = res.ruleId ? rulesById.get(res.ruleId) || null : null;
      const ruleProps = (rule && rule.properties) || {};
      const resProps = res.properties || {};
      const secScore = resProps['security-severity'] ?? ruleProps['security-severity'] ?? null;
      const sevRaw = resProps.severity || ruleProps.severity || res.level || (rule && rule.defaultConfiguration && rule.defaultConfiguration.level);
      const severity = normalizeFindingSeverity(sevRaw, secScore);

      const phys =
        Array.isArray(res.locations) &&
        res.locations[0] &&
        res.locations[0].physicalLocation
          ? res.locations[0].physicalLocation
          : null;
      let uri = phys && phys.artifactLocation && phys.artifactLocation.uri ? String(phys.artifactLocation.uri) : '';
      if (uri.startsWith('file://')) uri = uri.slice(7);
      uri = uri.replace(/^\.\/+/, '');
      const startLine = phys && phys.region && Number.isInteger(phys.region.startLine) ? phys.region.startLine : null;
      const endLine = phys && phys.region && Number.isInteger(phys.region.endLine) ? phys.region.endLine : null;
      const location = uri
        ? startLine
          ? endLine && endLine > startLine
            ? `${uri}:${startLine}-${endLine}`
            : `${uri}:${startLine}`
          : uri
        : 'repository';

      const title =
        (rule && rule.shortDescription && rule.shortDescription.text) ||
        (res.ruleId ? `${res.ruleId}` : null) ||
        (res.message && res.message.text ? String(res.message.text).slice(0, 110) : 'SARIF security finding');
      const evidence = (res.message && res.message.text) ? String(res.message.text).trim() : '';
      const recommendation =
        (rule && rule.help && rule.help.text) ||
        (resProps.recommendation || ruleProps.recommendation) ||
        'Remediate the flagged vulnerability safely and add a targeted regression test.';

      findings.push(
        normalizeGenericFinding(
          {
            id: `F-${String(findings.length + 1).padStart(2, '0')}`,
            severity,
            bucket: resProps.bucket || ruleProps.bucket || 'security',
            orgRisk: resProps.orgRisk || ruleProps.orgRisk || 'breach',
            title,
            location,
            evidence,
            recommendation,
            sources: [toolName],
          },
          findings.length,
          toolName
        )
      );
    }
  }
  return findings;
}

/**
 * Parse raw pipe-delimited `FINDING | key=value | ...` lines (strictly O(N))
 * so any persona/agent can pipe findings straight into `crew-flashmob remediate --stdin`.
 */
function parsePipeFindingsText(rawText, defaultSource = 'AuditAgent') {
  const findings = [];
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.toUpperCase().startsWith('FINDING') || !line.includes('|')) continue;
    const kv = {};
    for (const seg of line.split('|').slice(1)) {
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const k = seg.slice(0, eq).trim().toLowerCase();
      const v = seg.slice(eq + 1).trim();
      if (k && v) kv[k] = v;
    }
    if (!kv.title && !kv.evidence && !kv.location) continue;
    findings.push(
      normalizeGenericFinding(
        {
          id: kv.id || `F-${String(findings.length + 1).padStart(2, '0')}`,
          severity: kv.severity,
          bucket: kv.bucket || kv.domain || 'security',
          orgRisk: kv.risk || kv.orgrisk || 'breach',
          title: kv.title || kv.summary || 'Audit finding',
          location: kv.location || 'repository',
          evidence: kv.evidence || kv.summary || '',
          recommendation: kv.recommendation || kv.fix || 'Remediate the issue and add a regression test.',
          sources: kv.source ? kv.source.split(',').map((s) => s.trim()).filter(Boolean) : [defaultSource],
        },
        findings.length,
        defaultSource
      )
    );
  }
  return findings;
}

/**
 * Load a normalized report object from SARIF 2.1.0 JSON, CrewFlashMob report JSON,
 * a bare JSON array of findings, or pipe-delimited `FINDING | ...` text.
 */
function loadRemediationReportFromInput({ rawText, format = 'auto', title = null, target = null } = {}) {
  const text = String(rawText || '').trim();
  if (!text) {
    throw new Error('Empty remediation input: provide --boards, --report, --sarif, or --stdin with findings');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_REMEDIATION_INPUT_BYTES) {
    throw new Error(`Remediation input exceeds ${MAX_REMEDIATION_INPUT_BYTES} byte limit`);
  }

  const fmt = String(format || 'auto').trim().toLowerCase();
  let parsedJson = null;
  if (fmt === 'json' || fmt === 'sarif' || (fmt === 'auto' && (text.startsWith('{') || text.startsWith('[')))) {
    try {
      parsedJson = JSON.parse(text);
    } catch (err) {
      if (fmt === 'json' || fmt === 'sarif') {
        throw new Error(`Invalid ${fmt.toUpperCase()} remediation input: ${err.message}`);
      }
    }
  }

  if (parsedJson !== null) {
    if (Array.isArray(parsedJson)) {
      return {
        title: title || 'Agent Audit Remediation Playbook',
        target: target || '.',
        findings: parsedJson.map((f, i) => normalizeGenericFinding(f, i)),
      };
    }
    if (parsedJson && typeof parsedJson === 'object') {
      if (fmt === 'sarif' || Array.isArray(parsedJson.runs)) {
        const sarifFindings = parseSarifToFindings(parsedJson);
        return {
          title: title || 'SARIF Security Remediation Playbook',
          target: target || '.',
          findings: sarifFindings,
        };
      }
      if (Array.isArray(parsedJson.findings)) {
        return {
          ...parsedJson,
          title: title || parsedJson.title || 'Agent Audit Remediation Playbook',
          target: target || parsedJson.target || '.',
          findings: parsedJson.findings.map((f, i) => normalizeGenericFinding(f, i)),
        };
      }
      throw new Error('Unsupported JSON remediation input: expected SARIF 2.1.0 (`runs`), report (`findings`), or JSON array');
    }
  }

  const pipeFindings = parsePipeFindingsText(text);
  if (pipeFindings.length === 0) {
    throw new Error('No parseable findings found in input (expected JSON, SARIF 2.1.0, or `FINDING | ...` lines)');
  }
  return {
    title: title || 'Agent Audit Remediation Playbook',
    target: target || '.',
    findings: pipeFindings,
  };
}

const DATA_SIGNAL_CHECKS = Object.freeze([
  { label: 'HTTP request input', tokens: ['req.body', 'req.query', 'req.params', 'req.headers', 'req.cookies', 'request.json', 'request.args', 'request.form', 'searchParams', 'formData'] },
  { label: 'Environment / config', tokens: ['process.env', 'os.environ', 'os.getenv', 'std::env'] },
  { label: 'Filesystem I/O', tokens: ['fs.readFile', 'fs.writeFile', 'fs.unlink', 'fs.rm', 'fs.mkdir', 'fs.open', 'createWriteStream', 'createReadStream', 'open(', 'path.join', 'path.resolve'] },
  { label: 'Process / shell execution', tokens: ['child_process', 'ex' + 'ec(', 'ex' + 'ecSync(', 'spawn(', 'spawnSync(', 'execFile', 'subprocess.', 'os.system', 'Command::new'] },
  { label: 'Database / query layer', tokens: ['SELECT ', 'INSERT ', 'UPDATE ', 'DELETE ', '.query(', '.execute(', '.prepare(', 'prisma.', 'mongoose', 'sqlite', 'knex'] },
  { label: 'Auth / session / secrets', tokens: ['authorization', 'bearer', 'jwt', 'session', 'cookie', 'password', 'secret', 'apiKey', 'api_key', 'token', 'credential'] },
  { label: 'Cryptography / hashing', tokens: ['crypto.', 'createHash', 'createCipher', 'createDecipher', 'createHmac', 'timingSafeEqual', 'scrypt', 'pbkdf2', 'bcrypt', 'argon2', 'mlkem', 'randomBytes'] },
  { label: 'Network / outbound fetch', tokens: ['fetch(', 'axios', 'http.request', 'https.request', 'http.get', 'https.get', 'requests.', 'urllib', 'WebSocket'] },
  { label: 'DOM / HTML rendering', tokens: ['innerHTML', 'outerHTML', 'dangerouslySetInnerHTML', 'document.write', 'eval(', 'new Function'] },
]);

const GENERIC_SYMBOL_STOPWORDS = Object.freeze(
  new Set([
    'if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'typeof', 'await',
    'class', 'function', 'constructor', 'render', 'init', 'main', 'test', 'it',
    'describe', 'get', 'set', 'run', 'call', 'apply', 'bind', 'then', 'map',
    'filter', 'reduce', 'forEach', 'push', 'pop', 'slice', 'split', 'join',
  ])
);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function escapeMdCell(raw) {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function hasDotDotSegment(rawPath) {
  return String(rawPath || '')
    .split(/[\\/]+/)
    .some((seg) => seg === '..');
}

/**
 * Derive a companion `*-remediation.md` path from an HTML report output path
 * (e.g. `audit-report.html` -> `audit-report-remediation.md`).
 */
function deriveDefaultRemediationPath(htmlOutputPath) {
  if (typeof htmlOutputPath !== 'string' || !htmlOutputPath.trim()) {
    return 'audit-remediation.md';
  }
  const trimmed = htmlOutputPath.trim();
  const dir = path.dirname(trimmed);
  const ext = path.extname(trimmed);
  const base = ext ? path.basename(trimmed, ext) : path.basename(trimmed);
  const targetName = base.endsWith('-remediation') ? `${base}.md` : `${base}-remediation.md`;
  return dir === '.' ? targetName : path.join(dir, targetName);
}

/**
 * Parse a normalized finding location (`path/to/file.js:42` or `path/to/file.js:42-60`)
 * into `{ relPath, lineStart, lineEnd }`.
 */
function parseFindingLocation(rawLocation) {
  const text = String(rawLocation || '').trim();
  if (!text || text === 'repository' || text === '.') {
    return { relPath: null, lineStart: null, lineEnd: null };
  }
  // If a location accidentally has commas or spaces, inspect the first segment
  const firstToken = text.split(',')[0].trim();
  let filePart = firstToken;
  let lineStart = null;
  let lineEnd = null;

  const colonIdx = firstToken.lastIndexOf(':');
  if (colonIdx > 0) {
    const suffix = firstToken.slice(colonIdx + 1).trim();
    const rangeMatch = /^(\d+)(?:-(\d+))?$/.exec(suffix);
    if (rangeMatch) {
      filePart = firstToken.slice(0, colonIdx).trim();
      lineStart = Number.parseInt(rangeMatch[1], 10);
      lineEnd = rangeMatch[2] ? Number.parseInt(rangeMatch[2], 10) : lineStart;
      if (lineEnd < lineStart) lineEnd = lineStart;
    }
  }

  let cleaned = filePart.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!cleaned || cleaned.includes('\0') || hasDotDotSegment(cleaned) || path.isAbsolute(cleaned)) {
    return { relPath: null, lineStart, lineEnd };
  }
  return { relPath: cleaned, lineStart, lineEnd };
}

function readRepoSourceSafe(cwd, relPath, maxBytes = MAX_SOURCE_FILE_BYTES) {
  if (!cwd || !relPath || relPath.includes('\0') || hasDotDotSegment(relPath)) return null;
  const resolvedCwd = path.resolve(cwd);
  const absPath = path.resolve(resolvedCwd, relPath);
  const relCheck = path.relative(resolvedCwd, absPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
  try {
    assertNoAncestorSymlinks(absPath, relPath, resolvedCwd);
    const st = assertNotSymlinkIfExists(absPath, relPath);
    if (!st || !st.isFile()) return null;
    return readRegularFileBounded(absPath, maxBytes, relPath, resolvedCwd);
  } catch {
    return null;
  }
}

function detectCodeFenceLang(relPath) {
  const ext = path.extname(String(relPath || '')).toLowerCase();
  const map = {
    '.js': 'js', '.cjs': 'js', '.mjs': 'js', '.jsx': 'jsx',
    '.ts': 'ts', '.cts': 'ts', '.mts': 'ts', '.tsx': 'tsx',
    '.py': 'python', '.pyi': 'python',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.cs': 'csharp',
    '.rb': 'ruby',
    '.sh': 'bash', '.bash': 'bash', '.zsh': 'zsh',
    '.sql': 'sql',
    '.json': 'json',
    '.yaml': 'yaml', '.yml': 'yaml',
    '.toml': 'toml',
    '.html': 'html', '.htm': 'html',
    '.css': 'css',
  };
  return map[ext] || '';
}

function parseDeclarationLine(rawLine, ext) {
  const trimmed = String(rawLine || '').trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
    return null;
  }

  // Python: def / async def / class
  if (ext === '.py' || ext === '.pyi') {
    const pyFn = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/.exec(trimmed);
    if (pyFn) return { name: pyFn[1], kind: 'function', params: pyFn[2].trim(), signature: trimmed.slice(0, 140) };
    const pyCls = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (pyCls) return { name: pyCls[1], kind: 'class', params: '', signature: trimmed.slice(0, 140) };
    return null;
  }

  // Rust: fn / pub fn / impl / struct
  if (ext === '.rs') {
    const rsFn = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)/.exec(trimmed);
    if (rsFn) return { name: rsFn[1], kind: 'function', params: rsFn[2].trim(), signature: trimmed.slice(0, 140) };
    const rsImpl = /^impl(?:\s*<[^>]*>)?\s+([A-Za-z_][A-Za-z0-9_:<>]*)/.exec(trimmed);
    if (rsImpl) return { name: rsImpl[1], kind: 'impl', params: '', signature: trimmed.slice(0, 140) };
    return null;
  }

  // Go: func
  if (ext === '.go') {
    const goFn = /^func\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/.exec(trimmed);
    if (goFn) return { name: goFn[1], kind: 'function', params: goFn[2].trim(), signature: trimmed.slice(0, 140) };
    return null;
  }

  // JS / TS / C-family
  const jsFn = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/.exec(trimmed);
  if (jsFn) return { name: jsFn[1], kind: 'function', params: jsFn[2].trim(), signature: trimmed.slice(0, 140) };

  const jsArrow = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?\(([^)]*)\)\s*=>/.exec(trimmed);
  if (jsArrow) return { name: jsArrow[1], kind: 'function', params: jsArrow[2].trim(), signature: trimmed.slice(0, 140) };

  const jsExpr = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?function\s*\(([^)]*)\)/.exec(trimmed);
  if (jsExpr) return { name: jsExpr[1], kind: 'function', params: jsExpr[2].trim(), signature: trimmed.slice(0, 140) };

  const cjsExport = /^(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:function\s*)?\(([^)]*)\)/.exec(trimmed);
  if (cjsExport) return { name: cjsExport[1], kind: 'function', params: cjsExport[2].trim(), signature: trimmed.slice(0, 140) };

  const clsDecl = /^(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
  if (clsDecl) return { name: clsDecl[1], kind: 'class', params: '', signature: trimmed.slice(0, 140) };

  const methodDecl = /^(?:public|private|protected|static|async|\s)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)\s*(?::\s*[^{]+)?\{/.exec(trimmed);
  if (methodDecl && !GENERIC_SYMBOL_STOPWORDS.has(methodDecl[1])) {
    return { name: methodDecl[1], kind: 'method', params: methodDecl[2].trim(), signature: trimmed.slice(0, 140) };
  }

  return null;
}

function extractEnclosingSymbolAndSnippet(sourceText, lineStart, lineEnd, relPath) {
  if (typeof sourceText !== 'string' || !sourceText) {
    return { enclosingSymbol: null, snippet: null, dataSignals: [], paramsList: [] };
  }
  const lines = sourceText.split(/\r?\n/);
  const totalLines = lines.length;
  const ext = path.extname(String(relPath || '')).toLowerCase();

  const targetStart = Number.isInteger(lineStart) && lineStart >= 1
    ? Math.min(lineStart, totalLines)
    : 1;
  const targetEnd = Number.isInteger(lineEnd) && lineEnd >= targetStart
    ? Math.min(lineEnd, totalLines)
    : targetStart;

  // Walk backwards up to 160 lines to locate the nearest enclosing function/method/class
  let enclosingSymbol = null;
  const searchFloor = Math.max(1, targetStart - 160);
  for (let ln = targetStart; ln >= searchFloor; ln -= 1) {
    const parsed = parseDeclarationLine(lines[ln - 1], ext);
    if (parsed) {
      enclosingSymbol = { ...parsed, line: ln };
      break;
    }
  }

  const winStart = Math.max(1, targetStart - MAX_SNIPPET_RADIUS_LINES);
  const winEnd = Math.min(totalLines, targetEnd + MAX_SNIPPET_RADIUS_LINES);
  const width = String(winEnd).length;
  const snippetLines = [];
  for (let ln = winStart; ln <= winEnd; ln += 1) {
    const isHit = Number.isInteger(lineStart) && ln >= targetStart && ln <= targetEnd;
    const marker = isHit ? '>>>' : '   ';
    const rawText = lines[ln - 1].replace(/\t/g, '  ');
    const bounded = rawText.length > MAX_SNIPPET_LINE_CHARS
      ? `${rawText.slice(0, MAX_SNIPPET_LINE_CHARS - 3)}...`
      : rawText;
    snippetLines.push(`${marker} ${String(ln).padStart(width, ' ')} | ${bounded}`);
  }

  // Analyze data signals across the enclosing block / window
  const blockStart = enclosingSymbol ? enclosingSymbol.line : winStart;
  const blockEnd = Math.min(totalLines, Math.max(winEnd, blockStart + 60));
  const blockText = lines.slice(blockStart - 1, blockEnd).join('\n');
  const lowerBlock = blockText.toLowerCase();
  const dataSignals = [];
  for (const check of DATA_SIGNAL_CHECKS) {
    const matched = [];
    for (const tok of check.tokens) {
      if (lowerBlock.includes(tok.toLowerCase())) {
        matched.push(tok.trim());
        if (matched.length >= 3) break;
      }
    }
    if (matched.length > 0) {
      dataSignals.push(`${check.label} (\`${matched.join('`, `')}\`)`);
    }
  }

  const paramsList = enclosingSymbol && enclosingSymbol.params
    ? enclosingSymbol.params
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .slice(0, 8)
    : [];

  return {
    enclosingSymbol,
    snippet: {
      lang: detectCodeFenceLang(relPath),
      startLine: winStart,
      endLine: winEnd,
      text: snippetLines.join('\n'),
    },
    dataSignals,
    paramsList,
  };
}

function isIdentChar(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 95 || // _
    c === 36 // $
  );
}

/**
 * Strictly O(N) token scan finding exact `file:line` call sites for `symbolName`
 * across 1-hop incoming caller files (and internal call sites in the same file).
 */
function findFunctionCallSites(cwd, symbolName, targetRelPath, targetDeclLine, callerRelPaths) {
  if (!cwd || !symbolName || symbolName.length < 2 || GENERIC_SYMBOL_STOPWORDS.has(symbolName)) {
    return [];
  }
  const filesToScan = [];
  const seenFiles = new Set();
  for (const rdep of Array.isArray(callerRelPaths) ? callerRelPaths : []) {
    if (filesToScan.length >= MAX_CALLER_FILES_PER_FINDING) break;
    if (typeof rdep === 'string' && rdep && !seenFiles.has(rdep)) {
      seenFiles.add(rdep);
      filesToScan.push({ relPath: rdep, isSelf: rdep === targetRelPath });
    }
  }
  if (targetRelPath && !seenFiles.has(targetRelPath)) {
    filesToScan.push({ relPath: targetRelPath, isSelf: true });
  }

  const sites = [];
  for (const item of filesToScan) {
    if (sites.length >= MAX_CALL_SITES_PER_FINDING) break;
    const content = readRepoSourceSafe(cwd, item.relPath, MAX_CALLER_FILE_BYTES);
    if (!content || !content.includes(symbolName)) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (sites.length >= MAX_CALL_SITES_PER_FINDING) break;
      const lineNo = i + 1;
      if (item.isSelf && targetDeclLine && lineNo === targetDeclLine) continue;
      const line = lines[i];
      const idx = line.indexOf(symbolName);
      if (idx === -1) continue;
      const before = idx > 0 ? line[idx - 1] : '';
      const after = idx + symbolName.length < line.length ? line[idx + symbolName.length] : '';
      if (isIdentChar(before) || isIdentChar(after)) continue;
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue;
      // Prefer actual call sites (`symbol(`), references, or imports
      const restAfter = line.slice(idx + symbolName.length).trimStart();
      const isCall = restAfter.startsWith('(');
      const isImport = /^(?:import\b|from\b|const\b.*require\(|let\b.*require\(|var\b.*require\(|use\b)/.test(trimmed);
      if (!isCall && !isImport) continue;
      sites.push({
        file: item.relPath,
        line: lineNo,
        kind: isCall ? 'call' : 'import',
        isTest: isTestFilePath(item.relPath),
        preview: trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed,
      });
    }
  }
  return sites;
}

function detectRepoVerificationCommands(cwd) {
  if (!cwd) return [];
  const commands = [];
  const seen = new Set();
  const pushCmd = (label, cmd) => {
    if (!seen.has(cmd)) {
      seen.add(cmd);
      commands.push({ label, cmd });
    }
  };

  const pkgText = readRepoSourceSafe(cwd, 'package.json', MAX_PACKAGE_JSON_BYTES);
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      if (scripts['test:release']) pushCmd('Release gate suite', 'npm run test:release');
      else if (scripts.test) pushCmd('Unit & integration tests', 'npm test');
      if (scripts.lint) pushCmd('Linter', 'npm run lint');
      if (scripts.typecheck) pushCmd('Typecheck', 'npm run typecheck');
      if (scripts.build) pushCmd('Build check', 'npm run build');
    } catch {
      // Ignore malformed package.json
    }
  }

  if (readRepoSourceSafe(cwd, 'Cargo.toml', 64 * 1024)) {
    pushCmd('Rust tests', 'cargo test --locked');
    pushCmd('Rust clippy', 'cargo clippy --locked --all-targets');
  }
  if (readRepoSourceSafe(cwd, 'pyproject.toml', 64 * 1024) || readRepoSourceSafe(cwd, 'pytest.ini', 16 * 1024)) {
    pushCmd('Python tests', 'pytest');
  }
  if (readRepoSourceSafe(cwd, 'go.mod', 32 * 1024)) {
    pushCmd('Go tests', 'go test ./...');
  }

  return commands;
}

function buildDomainRegressionGuardrails(finding, blastTier, hasExports, hasTests) {
  const guardrails = [];
  const bucket = String(finding.bucket || '').toLowerCase();
  const orgRisk = String(finding.orgRisk || '').toLowerCase();

  if (bucket === 'security' || orgRisk === 'breach') {
    guardrails.push('Fail closed on invalid, missing, or untrusted inputs — never fall back to permissive/default-allow behavior.');
    guardrails.push('Validate paths/symlinks, auth boundaries, and error messages so failures do not leak secrets or internal state.');
  } else if (bucket === 'scalability' || orgRisk === 'outage') {
    guardrails.push('Preserve latency, memory, and retry bounds; ensure timeouts and backpressure degrade cleanly under load.');
  } else if (bucket === 'compliance' || orgRisk === 'regulatory') {
    guardrails.push('Preserve audit logging, PII minimization/redaction, and explicit consent/policy checks across all affected paths.');
  } else {
    guardrails.push('Keep the fix minimal and localized without introducing new external dependencies or dead code.');
  }

  if (blastTier === 'HIGH' || hasExports) {
    guardrails.push('High blast radius / exported contract: keep existing public function signatures, return shapes, and error codes backwards-compatible — or update EVERY caller listed above atomically in the same change.');
  }
  if (hasTests) {
    guardrails.push('Add a targeted regression test covering the exact failure/exploit scenario in the matched test file(s) and verify the existing test suite remains green.');
  } else {
    guardrails.push('Add a new unit/regression test proving the defect is reproduced before the fix and blocked after the fix.');
  }
  return guardrails;
}

function computeBlastTier(fanIn, isTrustBoundary, severity) {
  if (isTrustBoundary || fanIn >= 5 || (severity === 'critical' && fanIn >= 2)) return 'HIGH';
  if (fanIn >= 2 || severity === 'high') return 'MEDIUM';
  return 'LOW';
}

function sortFindingsForRemediation(findings) {
  return [...(Array.isArray(findings) ? findings : [])].sort((a, b) => {
    const sa = SEVERITY_ORDER[String(a.severity || 'low').toLowerCase()] ?? 3;
    const sb = SEVERITY_ORDER[String(b.severity || 'low').toLowerCase()] ?? 3;
    if (sa !== sb) return sa - sb;
    const ma = Number(a.effectiveRiskMass || 0);
    const mb = Number(b.effectiveRiskMass || 0);
    if (mb !== ma) return mb - ma;
    const fa = Number(a.fanIn || 0);
    const fb = Number(b.fanIn || 0);
    if (fb !== fa) return fb - fa;
    return lexCompare(a.id, b.id);
  });
}

/**
 * Enrich every finding in `report` with graph callers, outgoing dependencies,
 * exported signatures, enclosing function & code context, data-flow signals,
 * call sites, matching tests, and disjoint file waves.
 */
function buildAgentRemediationPlan(report, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const cwd = opts.cwd ? path.resolve(opts.cwd) : null;
  const sortedFindings = sortFindingsForRemediation(report && report.findings);

  const parsedLocations = sortedFindings.map((f) => parseFindingLocation(f.location));
  const uniqueFiles = [];
  const seenFiles = new Set();
  for (const loc of parsedLocations) {
    if (loc.relPath && !seenFiles.has(loc.relPath)) {
      seenFiles.add(loc.relPath);
      uniqueFiles.push(loc.relPath);
    }
  }

  let graphSource = 'static-fallback';
  const filePackByPath = new Map();
  const allPackTestsSet = new Set();
  if (cwd && uniqueFiles.length > 0) {
    const cappedFiles = uniqueFiles.slice(0, 64);
    const BATCH_SIZE = 8;
    for (let offset = 0; offset < cappedFiles.length; offset += BATCH_SIZE) {
      const batch = cappedFiles.slice(offset, offset + BATCH_SIZE);
      try {
        const pack = buildContextPack({
          cwd,
          files: batch,
          graphPath: opts.graphPath || undefined,
          maxBytes: MAX_PACK_OUT_FILE_BYTES,
          env,
        });
        if (pack && pack.graphSource && graphSource === 'static-fallback') {
          graphSource = pack.graphSource;
        }
        for (const f of (pack && pack.files) || []) {
          if (f && f.path) filePackByPath.set(f.path, f);
        }
        for (const t of (pack && (pack.testFiles || pack.tests)) || []) {
          if (typeof t === 'string' && t) allPackTestsSet.add(t);
        }
      } catch {
        // Non-fatal fallback per batch
      }
    }
  }
  const allPackTests = [...allPackTestsSet];

  const funnelChains =
    report &&
    report.funnel &&
    report.funnel.stage0 &&
    Array.isArray(report.funnel.stage0.sourceToSinkChains)
      ? report.funnel.stage0.sourceToSinkChains
      : [];

  const sourceCache = new Map();
  const getSource = (relPath) => {
    if (!cwd || !relPath) return null;
    if (sourceCache.has(relPath)) return sourceCache.get(relPath);
    const content = readRepoSourceSafe(cwd, relPath, MAX_SOURCE_FILE_BYTES);
    sourceCache.set(relPath, content);
    return content;
  };

  const items = sortedFindings.map((f, idx) => {
    const loc = parsedLocations[idx];
    const relPath = loc.relPath;
    const fPack = relPath ? filePackByPath.get(relPath) || null : null;
    const sourceText = relPath ? getSource(relPath) : null;
    const codeCtx = extractEnclosingSymbolAndSnippet(sourceText, loc.lineStart, loc.lineEnd, relPath);

    const rdeps = fPack && Array.isArray(fPack.rdeps) ? fPack.rdeps : [];
    const deps = fPack && Array.isArray(fPack.deps) ? fPack.deps : [];
    const exportsList = fPack && Array.isArray(fPack.exports) ? fPack.exports : [];
    const isTrustBoundary = Boolean(fPack && fPack.trustBoundary);

    const perFileTests = fPack && Array.isArray(fPack.testFiles) ? fPack.testFiles : [];
    const fileStem = relPath ? path.basename(relPath, path.extname(relPath)).toLowerCase() : '';
    const stemMatchedTests = allPackTests.filter((t) => {
      const tl = String(t).toLowerCase();
      if (rdeps.includes(t)) return true;
      return fileStem.length >= 3 && tl.includes(fileStem);
    });
    const combinedTests = [...new Set([...perFileTests, ...stemMatchedTests])];
    const effectiveTests = combinedTests.length > 0 ? combinedTests.slice(0, 6) : allPackTests.slice(0, 4);

    const symbolName = codeCtx.enclosingSymbol ? codeCtx.enclosingSymbol.name : null;
    const callSites = findFunctionCallSites(
      cwd,
      symbolName,
      relPath,
      codeCtx.enclosingSymbol ? codeCtx.enclosingSymbol.line : null,
      rdeps
    );

    const relatedChains = relPath
      ? funnelChains
          .filter((ch) => Array.isArray(ch.path) && ch.path.includes(relPath))
          .slice(0, 4)
          .map((ch) => ch.path.join(' -> '))
      : [];

    const effectiveFanIn = Math.max(Number(f.fanIn || 0), rdeps.length);
    const blastTier = computeBlastTier(effectiveFanIn, isTrustBoundary, String(f.severity || 'low').toLowerCase());
    const guardrails = buildDomainRegressionGuardrails(f, blastTier, exportsList.length > 0, effectiveTests.length > 0);

    const sourceNames = Array.isArray(f.sources)
      ? f.sources.map((s) => (typeof s === 'string' ? s : s.displayName || s.handle)).filter(Boolean)
      : [];

    return {
      id: f.id || `F-${String(idx + 1).padStart(3, '0')}`,
      severity: String(f.severity || 'medium').toLowerCase(),
      bucket: f.bucket || 'security',
      orgRisk: f.orgRisk || 'breach',
      title: f.title || 'Untitled finding',
      location: f.location || 'repository',
      relPath,
      lineStart: loc.lineStart,
      lineEnd: loc.lineEnd,
      evidence: f.evidence || '',
      recommendation: f.recommendation || 'Remediate the root cause and add a regression test.',
      sources: sourceNames,
      corroborated: Boolean(f.corroborated || sourceNames.length > 1),
      fanIn: effectiveFanIn,
      blastMultiplier: Number(f.blastMultiplier || 1),
      effectiveRiskMass: Number(f.effectiveRiskMass || 0),
      blastTier,
      trustBoundary: isTrustBoundary,
      enclosingSymbol: codeCtx.enclosingSymbol,
      paramsList: codeCtx.paramsList,
      dataSignals: codeCtx.dataSignals,
      snippet: codeCtx.snippet,
      rdeps,
      deps,
      exports: exportsList.slice(0, 12),
      callSites,
      relatedChains,
      matchedTests: effectiveTests,
      guardrails,
    };
  });

  // Group findings into disjoint file-ownership waves so multi-agent harnesses can fix safely in parallel
  const byFile = new Map();
  for (const item of items) {
    const key = item.relPath || '(repository-wide)';
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(item);
  }
  const fileGroups = [...byFile.entries()]
    .map(([file, groupItems]) => ({
      file,
      findingIds: groupItems.map((i) => i.id),
      highestSeverity: groupItems[0].severity,
      maxBlastTier: groupItems.some((i) => i.blastTier === 'HIGH')
        ? 'HIGH'
        : groupItems.some((i) => i.blastTier === 'MEDIUM')
          ? 'MEDIUM'
          : 'LOW',
      rdepsCount: groupItems.reduce((m, i) => Math.max(m, i.fanIn), 0),
    }))
    .sort((a, b) => {
      const sa = SEVERITY_ORDER[a.highestSeverity] ?? 3;
      const sb = SEVERITY_ORDER[b.highestSeverity] ?? 3;
      if (sa !== sb) return sa - sb;
      return lexCompare(a.file, b.file);
    });

  const verificationCommands = detectRepoVerificationCommands(cwd);

  return {
    schemaVersion: REMEDIATION_SCHEMA_VERSION,
    title: (report && report.title) || 'Crew Audit Remediation Playbook',
    target: (report && report.target) || '.',
    generatedAtUtc: (report && report.generatedAtUtc) || new Date().toISOString(),
    readinessScore: report && Number.isFinite(report.readinessScore) ? report.readinessScore : null,
    riskGrade: (report && report.riskGrade) || null,
    overallPosture: (report && report.overallPosture) || null,
    graphSource,
    totalFindings: items.length,
    highBlastCount: items.filter((i) => i.blastTier === 'HIGH').length,
    items,
    fileGroups,
    verificationCommands,
  };
}

/**
 * Render the single-file Agent Remediation Playbook Markdown (`*-remediation.md`).
 */
function renderAgentRemediationMarkdown(report, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const plan = buildAgentRemediationPlan(report, opts);
  const env = opts.env || process.env;
  const lines = [];

  lines.push(`# Agent Remediation Playbook — ${plan.title}`);
  lines.push('');
  lines.push(
    `> **Target:** \`${plan.target}\` · **Findings to Resolve:** **${plan.totalFindings}** · **High Blast-Radius Items:** **${plan.highBlastCount}**` +
      `${plan.readinessScore !== null ? ` · **Baseline Readiness:** \`${plan.readinessScore}/100\` (Grade **${plan.riskGrade || '—'}**)` : ''}` +
      ` · **Context Graph:** \`${plan.graphSource}\` · **Generated:** ${plan.generatedAtUtc}`
  );
  if (opts.htmlRelPath) {
    lines.push(`> **Companion Executive HTML Report:** \`${opts.htmlRelPath}\``);
  }
  lines.push('');

  lines.push('## Agent Execution Contract');
  lines.push('');
  lines.push('You have been handed this single remediation playbook to **resolve 100% of the findings below cleanly and permanently without introducing regressions**. Follow this contract strictly:');
  lines.push('');
  lines.push('1. **Work in priority order** (or parallelize across the **Disjoint File-Ownership Fix Waves** below — never assign two writers to the same file).');
  lines.push('2. **Inspect full context before editing:** Every finding below includes the enclosing function, annotated code snippet, data/inputs used, incoming callers (`rdeps`), exact caller sites, outgoing dependencies, and exported API contracts. Read any additional lines in the target and caller files before modifying shared signatures.');
  lines.push('3. **Protect blast radius & contracts:** Never silently break an exported function signature, error code, or return shape relied on by listed callers. If a signature MUST change to fix a vulnerability, update **every listed caller and test atomically** in the same change.');
  lines.push('4. **Prove every fix with tests:** Add or update a regression test for each finding in the listed test file(s) proving the defect/exploit is eliminated and existing behavior still passes.');
  lines.push('5. **No waivers or shortcuts:** Do not suppress warnings, disable security checks, weaken tests, or leave partial TODOs. Check off each `- [ ]` box only after the fix and its verification pass.');
  lines.push('');

  if (plan.totalFindings === 0) {
    lines.push('## Status');
    lines.push('');
    lines.push('No open findings were reported in this audit. No code remediations are required.');
    lines.push('');
    return scrubWorkstationHomePath(lines.join('\n'), env);
  }

  lines.push('## Prioritized Remediation Queue');
  lines.push('');
  lines.push('| Done | ID | Severity | Bucket | Location | Enclosing Symbol | Blast Radius (Callers) | Matching Tests |');
  lines.push('| :---: | :--- | :---: | :--- | :--- | :--- | :---: | :--- |');
  for (const item of plan.items) {
    const sym = item.enclosingSymbol ? `\`${escapeMdCell(item.enclosingSymbol.name)}\`` : '—';
    const blast = `**${item.blastTier}** (${item.fanIn}${item.trustBoundary ? ', trust-boundary' : ''})`;
    const tests = item.matchedTests.length > 0
      ? item.matchedTests.slice(0, 2).map((t) => `\`${escapeMdCell(t)}\``).join(', ')
      : '*(create regression test)*';
    lines.push(
      `| [ ] | \`${escapeMdCell(item.id)}\` | **${item.severity.toUpperCase()}** | \`${escapeMdCell(item.bucket)}\` | \`${escapeMdCell(item.location)}\` | ${sym} | ${blast} | ${tests} |`
    );
  }
  lines.push('');

  lines.push('## Disjoint File-Ownership Fix Waves');
  lines.push('');
  lines.push('Group edits by file to avoid merge conflicts (safe to assign disjoint files to parallel workers):');
  lines.push('');
  for (let i = 0; i < plan.fileGroups.length; i += 1) {
    const g = plan.fileGroups[i];
    lines.push(
      `- **Slice ${i + 1} — \`${g.file}\`** (${g.findingIds.map((id) => `\`${id}\``).join(', ')} · max severity: **${g.highestSeverity.toUpperCase()}** · blast: **${g.maxBlastTier}**, fan-in=${g.rdepsCount})`
    );
  }
  lines.push('');

  lines.push('---');
  lines.push('');
  lines.push('## Finding-by-Finding Remediation Directives');
  lines.push('');

  for (const item of plan.items) {
    lines.push(`### ${item.id} — [${item.severity.toUpperCase()}] ${item.title}`);
    lines.push('');
    lines.push(
      `- **Location:** \`${item.location}\`${item.enclosingSymbol ? ` (in \`${item.enclosingSymbol.kind} ${item.enclosingSymbol.name}\`, line ${item.enclosingSymbol.line})` : ''}`
    );
    lines.push(
      `- **Domain / Risk:** bucket=\`${item.bucket}\` · orgRisk=\`${item.orgRisk}\` · blast=**${item.blastTier}** (fan-in=${item.fanIn}, trustBoundary=${item.trustBoundary})${item.sources.length > 0 ? ` · flagged by: ${item.sources.join(', ')}` : ''}`
    );
    if (item.evidence) {
      lines.push(`- **Observed Evidence:** ${item.evidence}`);
    }
    lines.push(`- **Target Fix:** ${item.recommendation}`);
    lines.push('');

    if (item.snippet) {
      lines.push(`#### Code Context (\`${item.relPath}\`, lines ${item.snippet.startLine}–${item.snippet.endLine})`);
      lines.push('');
      lines.push(`\`\`\`${item.snippet.lang}`);
      lines.push(item.snippet.text);
      lines.push('```');
      lines.push('');
    }

    lines.push('#### Data, Inputs & Blast Radius');
    lines.push('');
    if (item.enclosingSymbol) {
      lines.push(`- **Enclosing Signature:** \`${item.enclosingSymbol.signature}\``);
    }
    if (item.paramsList.length > 0) {
      lines.push(`- **Parameters / Inputs:** ${item.paramsList.map((p) => `\`${p}\``).join(', ')}`);
    }
    if (item.dataSignals.length > 0) {
      lines.push(`- **Data & Side-Effect Signals:** ${item.dataSignals.join(' · ')}`);
    } else {
      lines.push('- **Data & Side-Effect Signals:** Inspect local variables and state mutations in the enclosing scope before editing.');
    }
    if (item.relatedChains.length > 0) {
      lines.push(`- **Multi-Hop Source → Sink Chains:** ${item.relatedChains.map((c) => `\`${c}\``).join(' ; ')}`);
    }
    lines.push(
      `- **Incoming Callers (1-hop \`rdeps\`, ${item.rdeps.length}):** ${
        item.rdeps.length > 0 ? item.rdeps.slice(0, 12).map((r) => `\`${r}\``).join(', ') : 'none detected in static/code graph'
      }${item.rdeps.length > 12 ? ` (+${item.rdeps.length - 12} more)` : ''}`
    );
    if (item.callSites.length > 0) {
      lines.push('- **Exact Caller Sites to Audit / Preserve:**');
      for (const site of item.callSites) {
        lines.push(`  - \`${site.file}:${site.line}\` (${site.kind}${site.isTest ? ', test' : ''}): \`${site.preview}\``);
      }
    }
    lines.push(
      `- **Outgoing Dependencies (\`deps\`, ${item.deps.length}):** ${
        item.deps.length > 0 ? item.deps.slice(0, 12).map((d) => `\`${d}\``).join(', ') : 'none'
      }${item.deps.length > 12 ? ` (+${item.deps.length - 12} more)` : ''}`
    );
    if (item.exports.length > 0) {
      lines.push(
        `- **Exported Contracts in \`${item.relPath}\` (preserve unless all callers updated):** ${item.exports.slice(0, 8).map((e) => `\`${e}\``).join(', ')}`
      );
    }
    lines.push(
      `- **Related Test Files:** ${
        item.matchedTests.length > 0 ? item.matchedTests.map((t) => `\`${t}\``).join(', ') : 'none auto-matched — add a focused regression test'
      }`
    );
    lines.push('');

    lines.push('#### Step-by-Step Fix Instructions');
    lines.push('');
    lines.push(`1. Open \`${item.relPath || item.location}\`${item.enclosingSymbol ? ` around \`${item.enclosingSymbol.name}\` (line ${item.enclosingSymbol.line})` : ''}${item.callSites.length > 0 ? ` and review caller sites (${item.callSites.slice(0, 3).map((s) => `\`${s.file}:${s.line}\``).join(', ')})` : ''}.`);
    lines.push(`2. Implement the fix: ${item.recommendation}`);
    for (let g = 0; g < item.guardrails.length; g += 1) {
      lines.push(`${g + 3}. ${item.guardrails[g]}`);
    }
    lines.push('');
    lines.push(`- [ ] **${item.id} Resolved:** Fix applied in \`${item.relPath || item.location}\`, callers verified, and regression test passing.`);
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('## Repo Verification & Re-Audit Sign-Off');
  lines.push('');
  lines.push('Run the full verification suite after all checklist items above are marked `[x]`:');
  lines.push('');
  if (plan.verificationCommands.length > 0) {
    lines.push('```bash');
    for (const vc of plan.verificationCommands) {
      lines.push(`# ${vc.label}`);
      lines.push(vc.cmd);
    }
    lines.push('```');
  } else {
    lines.push('- Run the repository test suite, linter, and build checks and confirm 0 failures.');
  }
  lines.push('');
  lines.push('To verify 100% remediation with a blind CrewFlashMob re-audit:');
  lines.push('');
  lines.push('```bash');
  lines.push('crew-flashmob audit-plan --target . --baseline <prior-report-or-board> --write-artifacts --json');
  lines.push('```');
  lines.push('');

  return scrubWorkstationHomePath(lines.join('\n'), env);
}

module.exports = {
  REMEDIATION_SCHEMA_VERSION,
  MAX_REMEDIATION_INPUT_BYTES,
  deriveDefaultRemediationPath,
  parseFindingLocation,
  normalizeFindingSeverity,
  parseSarifToFindings,
  parsePipeFindingsText,
  loadRemediationReportFromInput,
  extractEnclosingSymbolAndSnippet,
  findFunctionCallSites,
  detectRepoVerificationCommands,
  buildAgentRemediationPlan,
  renderAgentRemediationMarkdown,
};
