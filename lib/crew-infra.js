'use strict';
/**
 * Zero-dependency Shared Crew Infrastructure Bridge for CrewFlashMob.
 *
 * Provides strictly on-demand, zero-network-I/O integration with optional Crew
 * local infrastructure while keeping CrewFlashMob 100% standalone when Crew is
 * not installed:
 *   1. Offline dataset bridge (`resolveOfflineDataset`, `loadVerifiedDatasetJson`,
 *      `lookupModelPricing`) consuming `$CREW_CONFIG_DIR/datasets/<id>/current.json`
 *      with fail-closed `lib/fs-safe.js` symlink checks, `O_NOFOLLOW` bounded
 *      reads, constant-time SHA-256 verification before JSON parse, and `<= 8 KiB`
 *      capped query output.
 *   2. Optional `crew-foundry` readiness probe (`probeCrewFoundry`) using
 *      `shell: false`, allowlisted scrubbed child env, and short timeout with
 *      graceful `{ available: false }` fallback.
 *   3. Read-only MCP connector template validator (`validateMcpConnectorTemplate`)
 *      enforcing `INV-16` env-var-only auth, mutating-tool rejection by default,
 *      and `CREW_ENCLAVE=1` / `enclave: true` external connector blocking.
 *   4. Adversarial external MCP payload fencer (`fenceExternalMcpPayload`)
 *      stripping ANSI/bidi/control sequences and `[CREW-*]` wire tags,
 *      neutralizing nested `</untrusted_external_human_data>` closing tags to a
 *      fixed point, capping at `<= 8 KiB` default (`<= 16 KiB` hard ceiling),
 *      and wrapping in `<untrusted_external_human_data source="...">...</untrusted_external_human_data>`.
 *   5. Sub-second read-only readiness diagnostics (`runDoctor`) checking runtime
 *      harness & Antigravity 1x quota-drift (`agents/` + `rules/AGENTS.md`
 *      parity), local CLI tool presence on PATH, `rustygraphify-out/graph.json`,
 *      `.local/wave-telemetry.sqlite`, and `$CREW_CONFIG_DIR/datasets/` SHA-256
 *      readiness with zero network I/O, zero user-home path leaks, and a strict
 *      `<= 8 KiB` JSON budget.
 *   6. Host-prioritized, symlink-safe persona `SKILL.md` path resolver
 *      (`resolvePersonaSkillPaths`) across Claude Code, Antigravity, Gemini CLI,
 *      Codex, Cursor, Grok, Copilot, Pi, and OpenCode plugin directories.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { OFFICIAL_HANDLES } = require('./flashmob');
const { detectRuntimeHarness } = require('./harness');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  resolveCrewConfigDir,
  writeAtomicNoFollow,
} = require('./fs-safe');

const CLAUDE_BRIDGE_START = '<!-- crew-claude-bridge:start -->';
const CLAUDE_BRIDGE_END = '<!-- crew-claude-bridge:end -->';
const LEGACY_GRAPH_NAV_START = '<!-- crew-graph-nav:start -->';
const LEGACY_GRAPH_NAV_END = '<!-- crew-graph-nav:end -->';
const MAX_CLAUDE_MD_BYTES = 1024 * 1024;
const MAX_CLAUDE_PLUGIN_CONFIG_BYTES = 2 * 1024 * 1024;
const READ_ONLY_FENCE_PERSONAS = Object.freeze(new Set(['tinfoil']));
const CREW_FLASHMOB_REPO_ROOT = path.resolve(__dirname, '..');

const SCHEMA_VERSION = 1;
const MAX_DATASET_POINTER_BYTES = 16 * 1024;
const MAX_DATASET_BUNDLE_BYTES = 8 * 1024 * 1024;
const MAX_DATASET_QUERY_OUTPUT_BYTES = 8192;
const MAX_DOCTOR_OUTPUT_BYTES = 8192;
const MAX_DOCTOR_GRAPH_BYTES = 8 * 1024 * 1024;
const MAX_DOCTOR_RULES_BYTES = 64 * 1024;
const DOCTOR_GRAPH_STALE_SECONDS = 7 * 24 * 3600;
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const DEFAULT_FENCE_MAX_BYTES = 8192;
const HARD_FENCE_MAX_BYTES = 16384;
const DEFAULT_FOUNDRY_TIMEOUT_MS = 3000;
const MIN_FOUNDRY_TIMEOUT_MS = 200;
const MAX_FOUNDRY_TIMEOUT_MS = 10000;
const MAX_FOUNDRY_STDOUT_BYTES = 256 * 1024;
const MAX_WALK_DEPTH = 16;
const CEILING_WALK_DEPTH = 64;
const MAX_WALK_NODES = 50000;
const CEILING_WALK_NODES = 500000;

const DATASET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DATASET_VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DATASET_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const SCRUBBED_ENV_KEYS = Object.freeze(new Set([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
]));

const ALLOWED_PROBE_ENV_VARS = new Set([
  'path',
  'pathext',
  'home',
  'userprofile',
  'xdg_config_home',
  'crew_config_dir',
  'crew_enclave',
  'tmpdir',
  'tmp',
  'temp',
  'lang',
  'tz',
  'systemroot',
  'comspec',
  'windir',
  'no_color',
]);

const ALLOWED_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const ALLOWED_WIN_PATHEXT_SET = new Set(ALLOWED_WIN_PATHEXT);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const REMOTE_TRANSPORTS = new Set([
  'http',
  'https',
  'sse',
  'streamable-http',
  'streamable_http',
  'remote',
  'ws',
  'wss',
]);

const ENV_REF_ONLY_PATTERNS = [
  /^\$\{[A-Z][A-Z0-9_]{1,63}\}$/,
  /^\$[A-Z][A-Z0-9_]{1,63}$/,
  /^env:[A-Z][A-Z0-9_]{1,63}$/,
  /^(?:Bearer|Token|Basic|ApiKey|API-Key)\s+\$\{[A-Z][A-Z0-9_]{1,63}\}$/i,
  /^(?:Bearer|Token|Basic|ApiKey|API-Key)\s+\$[A-Z][A-Z0-9_]{1,63}$/i,
];

const SECRET_LITERAL_PATTERNS = Object.freeze([
  { label: 'sk-prefix API key', re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/ },
  { label: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { label: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'xAI API key', re: /\bxai-[A-Za-z0-9_-]{16,}\b/ },
  { label: 'GitLab PAT', re: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { label: 'npm token', re: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { label: 'SendGrid key', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
  { label: 'HuggingFace token', re: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { label: 'JWT token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: 'Private key block', re: /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/ },
  { label: 'Basic auth credential', re: /\bBasic\s+[A-Za-z0-9+/=]{12,}(?=\s|$|[,;"')])/i },
]);

// Guarded by `str.includes('://')` before execution to prevent quadratic backtracking.
const EMBEDDED_URL_CRED_RE = /(?:^|[\s"'(=,;])[a-z][a-z0-9+.-]{0,15}:\/\/[^/\s@]+@[^/\s]+/i;
const EMBEDDED_URL_EXTRACT_RE = /\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi;

const BEARER_LITERAL_RE = /\b(?:Bearer|Token|Basic|ApiKey|API-Key)\s+([^\s]+)/gi;
const SECRET_FIELD_NAME_RE = /(?:^|[_-])(?:token|tokens|secret|secrets|api[_-]?key|password|passwords|passwd|passphrase|credential|credentials|auth(?:orization)?|private[_-]?key|access[_-]?token|client[_-]?secret|x[_-]?api[_-]?key|bearer|cookie|jwt|pat|session)(?:$|[_-])/i;
const URL_QUERY_SECRET_KEY_RE = /(?:^|[_-])(?:key|token|tokens|secret|secrets|api[_-]?key|password|passwd|auth|bearer|jwt|pat|session|sig|signature)(?:$|[_-])/i;
const ENV_VAR_POINTER_FIELD_RE = /^(?:[a-z][a-zA-Z0-9]*EnvVar|(?:[a-z0-9]+_)*env_var|envVar)$/;

function normalizeKeyForSecretCheck(keyName) {
  return String(keyName || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
}

const READ_ONLY_LEAD_VERBS = new Set([
  'get',
  'list',
  'read',
  'fetch',
  'search',
  'find',
  'query',
  'lookup',
  'inspect',
  'describe',
  'show',
  'view',
  'check',
  'verify',
  'validate',
  'status',
  'health',
  'ping',
  'info',
  'count',
  'stats',
  'summarize',
  'summary',
  'diff',
  'log',
  'blame',
  'tree',
  'cat',
  'head',
  'tail',
  'resolve',
  'preview',
  'explain',
  'analyze',
  'audit',
  'lint',
  'parse',
  'format',
  'version',
  'whoami',
  'discover',
  'browse',
  'ls',
  'stat',
]);

const MUTATING_VERBS = new Set([
  'add',
  'abort',
  'append',
  'apply',
  'approve',
  'archive',
  'assign',
  'cancel',
  'charge',
  'chmod',
  'chown',
  'close',
  'comment',
  'commit',
  'copy',
  'create',
  'delete',
  'deploy',
  'destroy',
  'disable',
  'drop',
  'edit',
  'enable',
  'eval',
  'exec',
  'execute',
  'fork',
  'grant',
  'insert',
  'install',
  'invite',
  'invoke',
  'kill',
  'label',
  'lock',
  'merge',
  'migrate',
  'modify',
  'move',
  'mutate',
  'overwrite',
  'patch',
  'pay',
  'post',
  'publish',
  'purge',
  'push',
  'put',
  'refund',
  'reject',
  'release',
  'remove',
  'rename',
  'reopen',
  'reply',
  'reset',
  'restart',
  'revert',
  'revoke',
  'rm',
  'rollback',
  'run',
  'schedule',
  'send',
  'set',
  'shell',
  'start',
  'stop',
  'sudo',
  'sync',
  'transfer',
  'trigger',
  'truncate',
  'unarchive',
  'unassign',
  'uninstall',
  'unlock',
  'unset',
  'update',
  'upload',
  'upsert',
  'wipe',
  'write',
]);

const COMPOUND_MUTATE_RE = /(?:^|[_-])(?:or|and)[_-](?:create|write|update|delete|edit|patch|upsert|insert|remove|put|post|mutate|modify|set|exec|execute)(?:$|[_-])|(?:^|[_-])read[_-]write(?:$|[_-])/i;

// ANSI escape sequences (CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC, 8-bit C1 CSI).
const ANSI_ESCAPE_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;

// Unicode bidi override/isolate + zero-width/BOM/word-joiner/tag smuggling characters.
const BIDI_AND_INVISIBLE_RE = /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

// C0/C1 controls excluding \n (0x0A) and \t (0x09).
const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

// Wire-tag smuggling patterns ([CREW-SYNC], [CREW-GATE:...], [/CREW-...]).
// Bounded disjoint quantifier prevents quadratic backtracking on unclosed `[CREW-...` runs.
const WIRE_TAG_RE = /\[\/?CREW-[A-Z0-9_-]{1,64}(?:[^A-Za-z0-9_\-\]][^\]]{0,255})?\]/gi;
const RESIDUAL_WIRE_TAG_OPEN_RE = /\[(\/?CREW-[A-Z0-9_-]+)/gi;

// Reserved framing tags (closed or unclosed) that must be neutralized inside untrusted payloads.
// Disjoint `\s*(?:\/\s*)?` and bounded `[^<>]{0,256}` eliminate quadratic ReDoS on whitespace/unclosed tags.
const FRAMING_TAG_CLOSED_RE =
  /<(\s*(?:\/\s*)?(?:untrusted_external_human_data|untrusted_cross_effort_data|untrusted_event_data|crew_memory)[^<>]{0,256})>/gi;
const FRAMING_TAG_UNCLOSED_RE =
  /<(\s*(?:\/\s*)?(?:untrusted_external_human_data|untrusted_cross_effort_data|untrusted_event_data|crew_memory))/gi;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isTruthyEnvFlag(val) {
  if (val === true) return true;
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on';
}

/**
 * Determine whether offline enclave mode is active.
 * Fail-closed: active if EITHER `options.enclave === true` OR `CREW_ENCLAVE`
 * is truthy in `env` (`1`, `true`, `yes`, `on`).
 */
function isEnclaveMode(options = {}) {
  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  if (options && options.enclave === true) return true;
  return isTruthyEnvFlag(env && env.CREW_ENCLAVE);
}

/**
 * Strip dangerous loader/shell/git injection variables from a child environment.
 */
function scrubChildEnv(env = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v === 'undefined') continue;
    if (!SCRUBBED_ENV_KEYS.has(k.toUpperCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Build a strict allowlisted child environment for read-only CLI probes so
 * neither loader/shell injection keys nor host API tokens leak to subprocesses.
 */
function buildScrubbedProbeEnv(env = process.env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const clean = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === 'undefined') continue;
    if (SCRUBBED_ENV_KEYS.has(k.toUpperCase())) continue;
    const lower = k.toLowerCase();
    if (ALLOWED_PROBE_ENV_VARS.has(lower) || lower.startsWith('lc_')) {
      clean[k] = v;
    }
  }
  clean.NO_COLOR = '1';
  return clean;
}

function sanitizeShortString(raw, maxLen = 160) {
  const cleaned = String(raw ?? '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BIDI_AND_INVISIBLE_RE, '')
    .replace(DISALLOWED_CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

function validateDatasetId(datasetId) {
  if (
    typeof datasetId !== 'string' ||
    !datasetId ||
    datasetId.includes('..') ||
    datasetId.includes('/') ||
    datasetId.includes('\\') ||
    datasetId.includes('\0') ||
    !DATASET_ID_RE.test(datasetId)
  ) {
    return false;
  }
  return true;
}

function validateSafeSegment(seg, regex) {
  if (
    typeof seg !== 'string' ||
    !seg ||
    seg === '.' ||
    seg === '..' ||
    seg.includes('..') ||
    seg.includes('/') ||
    seg.includes('\\') ||
    seg.includes('\0') ||
    !regex.test(seg)
  ) {
    return false;
  }
  return true;
}

function constantTimeSha256Equals(expectedHex, actualHex) {
  if (!SHA256_HEX_RE.test(expectedHex) || !SHA256_HEX_RE.test(actualHex)) {
    return false;
  }
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(actualHex.toLowerCase(), 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Read a regular file's exact raw bytes with fail-closed symlink verification
 * (`assertNoAncestorSymlinks`, `O_NOFOLLOW`, `fstatSync`) and an upper byte cap.
 */
function readRegularFileBufferBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes for ${label}: ${maxBytes}`);
  }
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const resolved = path.resolve(filePath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink at ${label}: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Invalid ${label}: size ${st.size} bytes exceeds ${maxBytes} byte limit`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, openFlags);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid ${label}: must be a regular file`);
    }
    if (fdSt.size > maxBytes) {
      throw new Error(`Invalid ${label}: size ${fdSt.size} bytes exceeds ${maxBytes} byte limit`);
    }
    if (maxBytes === 0) {
      const probe = Buffer.alloc(1);
      if (fs.readSync(fd, probe, 0, 1, 0) > 0) {
        throw new Error(`Invalid ${label}: content exceeds 0 byte limit`);
      }
      return Buffer.alloc(0);
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Invalid ${label}: content exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

function isSymlinkError(err) {
  if (!err) return false;
  if (err.code === 'ELOOP') return true;
  const msg = String(err.message || '');
  return msg.includes('Refusing symlink') || msg.includes('Refusing nested symlink');
}

function resolveCrewConfigBase(options = {}) {
  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  if (typeof options.crewConfigDir === 'string' && options.crewConfigDir.trim()) {
    const raw = options.crewConfigDir.trim();
    assertNoAncestorSymlinks(raw, 'crew config directory');
    return path.resolve(raw);
  }
  if (env && typeof env.CREW_CONFIG_DIR === 'string' && env.CREW_CONFIG_DIR.trim()) {
    assertNoAncestorSymlinks(env.CREW_CONFIG_DIR.trim(), 'crew config directory');
  } else if (env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) {
    assertNoAncestorSymlinks(env.XDG_CONFIG_HOME.trim(), 'XDG config directory');
  }
  return resolveCrewConfigDir(env);
}

/**
 * Resolve `$CREW_CONFIG_DIR/datasets/<id>/current.json` and its verified bundle
 * target using `lib/fs-safe.js` (`resolveCrewConfigDir`,
 * `assertNoAncestorSymlinks`, `readRegularFileBounded`).
 *
 * Strictly zero network I/O (100% enclave-safe). Returns `{ available: false, reason }`
 * gracefully when Crew or the dataset is absent, malformed, or symlink-compromised.
 */
function resolveOfflineDataset(datasetId, options = {}) {
  if (!validateDatasetId(datasetId)) {
    return {
      available: false,
      datasetId: sanitizeShortString(datasetId, 64),
      reason: 'invalid-dataset-id',
      error: 'Invalid dataset identifier',
    };
  }

  let crewConfigDir;
  try {
    crewConfigDir = resolveCrewConfigBase(options);
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: isSymlinkError(err) ? 'symlink-rejected' : 'invalid-config-dir',
      error: sanitizeShortString(err.message),
    };
  }

  const datasetsRoot = path.join(crewConfigDir, 'datasets');
  const datasetDir = path.join(datasetsRoot, datasetId);
  const pointerPath = path.join(datasetDir, 'current.json');

  try {
    assertNoAncestorSymlinks(pointerPath, 'dataset pointer');
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: isSymlinkError(err) ? 'symlink-rejected' : 'invalid-path',
      error: sanitizeShortString(err.message),
    };
  }

  let pointerStat;
  try {
    pointerStat = assertNotSymlinkIfExists(pointerPath, 'dataset pointer');
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: isSymlinkError(err) ? 'symlink-rejected' : 'invalid-pointer',
      error: sanitizeShortString(err.message),
    };
  }

  if (!pointerStat) {
    return {
      available: false,
      datasetId,
      reason: 'not-installed',
      error: null,
    };
  }

  if (!pointerStat.isFile()) {
    return {
      available: false,
      datasetId,
      reason: 'invalid-pointer',
      error: 'Dataset current.json must be a regular file',
    };
  }

  let pointerRaw;
  try {
    pointerRaw = readRegularFileBounded(pointerPath, MAX_DATASET_POINTER_BYTES, 'dataset pointer');
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: isSymlinkError(err) ? 'symlink-rejected' : 'pointer-read-error',
      error: sanitizeShortString(err.message),
    };
  }

  let pointer;
  try {
    pointer = JSON.parse(pointerRaw);
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: 'invalid-manifest-json',
      error: sanitizeShortString(err.message),
    };
  }

  if (!isPlainObject(pointer)) {
    return {
      available: false,
      datasetId,
      reason: 'invalid-manifest',
      error: 'Dataset current.json must be a JSON object',
    };
  }

  if (pointer.id !== undefined && pointer.id !== datasetId) {
    return {
      available: false,
      datasetId,
      reason: 'manifest-id-mismatch',
      error: `Dataset manifest id '${sanitizeShortString(pointer.id, 64)}' does not match '${datasetId}'`,
    };
  }

  const rawSha256 = typeof pointer.sha256 === 'string' ? pointer.sha256.trim() : '';
  if (!SHA256_HEX_RE.test(rawSha256)) {
    return {
      available: false,
      datasetId,
      reason: 'invalid-manifest-sha256',
      error: 'Dataset current.json missing valid 64-character hex sha256 digest',
    };
  }
  const expectedSha256 = rawSha256.toLowerCase();

  let expectedBytes = null;
  if (pointer.bytes !== undefined && pointer.bytes !== null) {
    if (!Number.isSafeInteger(pointer.bytes) || pointer.bytes < 0) {
      return {
        available: false,
        datasetId,
        reason: 'invalid-manifest-bytes',
        error: 'Dataset current.json bytes must be a non-negative integer',
      };
    }
    expectedBytes = pointer.bytes;
  }

  const rawVersion = pointer.version !== undefined && pointer.version !== null ? String(pointer.version).trim() : '';
  const rawBundleFile =
    pointer.bundleFile !== undefined
      ? pointer.bundleFile
      : pointer.bundle_file !== undefined
        ? pointer.bundle_file
        : pointer.file !== undefined
          ? pointer.file
          : 'bundle.json';

  if (typeof rawBundleFile !== 'string' || !rawBundleFile.trim() || rawBundleFile.includes('\0')) {
    return {
      available: false,
      datasetId,
      reason: 'invalid-manifest-bundle',
      error: 'Dataset current.json has invalid bundleFile',
    };
  }

  const trimmedBundle = rawBundleFile.trim();
  let bundlePath;
  let version = null;

  if (rawVersion) {
    if (!validateSafeSegment(rawVersion, DATASET_VERSION_RE)) {
      return {
        available: false,
        datasetId,
        reason: 'invalid-manifest-version',
        error: 'Dataset current.json has invalid version segment',
      };
    }
    if (!validateSafeSegment(trimmedBundle, DATASET_FILENAME_RE)) {
      return {
        available: false,
        datasetId,
        reason: 'invalid-manifest-bundle',
        error: 'Dataset current.json bundleFile must be a plain filename when version is set',
      };
    }
    version = rawVersion;
    bundlePath = path.join(datasetDir, version, trimmedBundle);
  } else {
    // Support flat `<id>/<bundleFile>` or `<id>/<version>/<bundleFile>` relative manifest paths.
    const parts = trimmedBundle.split('/');
    if (trimmedBundle.includes('\\') || parts.length === 0 || parts.length > 2) {
      return {
        available: false,
        datasetId,
        reason: 'invalid-manifest-bundle',
        error: 'Dataset current.json bundleFile must be contained inside dataset directory',
      };
    }
    if (parts.length === 1) {
      if (!validateSafeSegment(parts[0], DATASET_FILENAME_RE)) {
        return {
          available: false,
          datasetId,
          reason: 'invalid-manifest-bundle',
          error: 'Dataset current.json has invalid bundleFile filename',
        };
      }
      bundlePath = path.join(datasetDir, parts[0]);
    } else {
      if (!validateSafeSegment(parts[0], DATASET_VERSION_RE) || !validateSafeSegment(parts[1], DATASET_FILENAME_RE)) {
        return {
          available: false,
          datasetId,
          reason: 'invalid-manifest-bundle',
          error: 'Dataset current.json has invalid version/bundleFile segments',
        };
      }
      version = parts[0];
      bundlePath = path.join(datasetDir, parts[0], parts[1]);
    }
  }

  const resolvedDatasetDir = path.resolve(datasetDir);
  const resolvedBundlePath = path.resolve(bundlePath);
  if (!resolvedBundlePath.startsWith(`${resolvedDatasetDir}${path.sep}`)) {
    return {
      available: false,
      datasetId,
      reason: 'path-escape-rejected',
      error: 'Dataset bundle path escapes dataset directory',
    };
  }

  try {
    assertNoAncestorSymlinks(bundlePath, 'dataset bundle');
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: isSymlinkError(err) ? 'symlink-rejected' : 'invalid-bundle-path',
      error: sanitizeShortString(err.message),
    };
  }

  let bundleStat;
  try {
    bundleStat = assertNotSymlinkIfExists(resolvedBundlePath, 'dataset bundle');
  } catch (err) {
    return {
      available: false,
      datasetId,
      reason: isSymlinkError(err) ? 'symlink-rejected' : 'invalid-bundle',
      error: sanitizeShortString(err.message),
    };
  }

  if (!bundleStat) {
    return {
      available: false,
      datasetId,
      reason: 'bundle-missing',
      error: 'Referenced dataset bundle file does not exist',
    };
  }

  if (!bundleStat.isFile()) {
    return {
      available: false,
      datasetId,
      reason: 'invalid-bundle',
      error: 'Dataset bundle must be a regular file',
    };
  }

  const source = typeof pointer.source === 'string' ? sanitizeShortString(pointer.source, 64) : null;
  const rawSynced = pointer.syncedAtUtc ?? pointer.synced_at_utc ?? null;
  const syncedAtUtc = typeof rawSynced === 'string' ? sanitizeShortString(rawSynced, 64) : null;

  return {
    available: true,
    datasetId,
    version,
    sha256: expectedSha256,
    expectedBytes,
    bytes: bundleStat.size,
    source,
    syncedAtUtc,
    pointerPath: path.resolve(pointerPath),
    bundlePath: resolvedBundlePath,
  };
}

/**
 * Internal verified loader returning the full parsed JSON payload after
 * `O_NOFOLLOW` bounded read + constant-time SHA-256 verification.
 */
function loadVerifiedDatasetRaw(datasetId, options = {}) {
  const resolved = resolveOfflineDataset(datasetId, options);
  if (!resolved.available) {
    return {
      available: false,
      verified: false,
      datasetId: resolved.datasetId,
      reason: resolved.reason,
      error: resolved.error || null,
    };
  }

  const maxBundleBytes =
    Number.isInteger(options.maxBundleBytes) && options.maxBundleBytes > 0
      ? Math.min(options.maxBundleBytes, MAX_DATASET_BUNDLE_BYTES)
      : MAX_DATASET_BUNDLE_BYTES;

  if (resolved.expectedBytes !== null && resolved.expectedBytes > maxBundleBytes) {
    return {
      available: false,
      verified: false,
      datasetId,
      reason: 'bundle-too-large',
      error: `Manifest bytes (${resolved.expectedBytes}) exceeds maxBundleBytes (${maxBundleBytes})`,
    };
  }

  let rawBuf;
  try {
    rawBuf = readRegularFileBufferBounded(resolved.bundlePath, maxBundleBytes, 'dataset bundle');
  } catch (err) {
    const msg = sanitizeShortString(err.message);
    let reason = 'bundle-read-error';
    if (isSymlinkError(err)) reason = 'symlink-rejected';
    else if (msg.includes('exceeds')) reason = 'bundle-too-large';
    return {
      available: false,
      verified: false,
      datasetId,
      reason,
      error: msg,
    };
  }

  if (resolved.expectedBytes !== null && rawBuf.length !== resolved.expectedBytes) {
    return {
      available: false,
      verified: false,
      datasetId,
      reason: 'size-mismatch',
      error: `Dataset bundle size (${rawBuf.length}) does not match manifest bytes (${resolved.expectedBytes})`,
    };
  }

  const actualSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (!constantTimeSha256Equals(resolved.sha256, actualSha256)) {
    return {
      available: false,
      verified: false,
      datasetId,
      reason: 'checksum-mismatch',
      expectedSha256: resolved.sha256,
      actualSha256,
      error: 'Dataset bundle SHA-256 checksum verification failed',
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch (err) {
    return {
      available: false,
      verified: false,
      datasetId,
      reason: 'invalid-bundle-json',
      error: sanitizeShortString(err.message),
    };
  }

  return {
    available: true,
    verified: true,
    datasetId,
    version: resolved.version,
    sha256: actualSha256,
    bytes: rawBuf.length,
    source: resolved.source,
    syncedAtUtc: resolved.syncedAtUtc,
    data: parsed,
  };
}

function filterDatasetPayload(data, query) {
  if (query === undefined || query === null || query === '') {
    return { data, matchedCount: null };
  }
  const needle = String(query).trim().toLowerCase();
  if (!needle) return { data, matchedCount: null };

  if (isPlainObject(data) && Array.isArray(data.records)) {
    const filtered = data.records.filter((rec) =>
      JSON.stringify(rec).toLowerCase().includes(needle)
    );
    return {
      data: { ...data, records: filtered },
      matchedCount: filtered.length,
    };
  }

  if (Array.isArray(data)) {
    const filtered = data.filter((rec) =>
      JSON.stringify(rec).toLowerCase().includes(needle)
    );
    return { data: filtered, matchedCount: filtered.length };
  }

  if (isPlainObject(data)) {
    const filtered = {};
    let count = 0;
    for (const [k, v] of Object.entries(data)) {
      if (k.toLowerCase().includes(needle) || JSON.stringify(v).toLowerCase().includes(needle)) {
        Object.defineProperty(filtered, k, {
          value: v,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        count += 1;
      }
    }
    return { data: filtered, matchedCount: count };
  }

  return { data, matchedCount: null };
}

function capDatasetEnvelope(envelope, maxOutputBytes) {
  const limit = Number.isInteger(maxOutputBytes) && maxOutputBytes >= 256
    ? maxOutputBytes
    : MAX_DATASET_QUERY_OUTPUT_BYTES;

  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= limit;

  const base = { ...envelope, truncated: false, omittedCount: 0 };
  if (fits(base)) return base;

  const data = envelope.data;

  // Case 1: Crew canonical `{ ..., records: [...] }` bundle
  if (isPlainObject(data) && Array.isArray(data.records)) {
    const all = data.records;
    let lo = 0;
    let hi = all.length;
    let best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const cand = {
        ...envelope,
        data: { ...data, records: all.slice(0, mid) },
        truncated: true,
        omittedCount: all.length - mid,
      };
      if (fits(cand)) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) return best;
  }

  // Case 2: Top-level array
  if (Array.isArray(data)) {
    let lo = 0;
    let hi = data.length;
    let best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const cand = {
        ...envelope,
        data: data.slice(0, mid),
        truncated: true,
        omittedCount: data.length - mid,
      };
      if (fits(cand)) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) return best;
  }

  // Case 3: Plain object map (e.g. LiteLLM flat model dictionary)
  if (isPlainObject(data)) {
    const keys = Object.keys(data).sort();
    let lo = 0;
    let hi = keys.length;
    let best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const sliceObj = {};
      for (let i = 0; i < mid; i += 1) {
        Object.defineProperty(sliceObj, keys[i], {
          value: data[keys[i]],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      const cand = {
        ...envelope,
        data: sliceObj,
        truncated: true,
        omittedCount: keys.length - mid,
      };
      if (fits(cand)) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) return best;
  }

  // Fallback when even an empty container or huge scalar exceeds budget
  const omittedCount = Array.isArray(data)
    ? data.length
    : isPlainObject(data)
      ? Object.keys(data).length
      : 1;
  const fallback = {
    ...envelope,
    data: null,
    truncated: true,
    omittedCount,
  };
  if (fits(fallback)) return fallback;

  // Compact envelope fallback for small custom maxOutputBytes budgets.
  const compact = {
    available: Boolean(envelope.available),
    verified: Boolean(envelope.verified),
    datasetId: sanitizeShortString(envelope.datasetId, 64),
    version: envelope.version ? sanitizeShortString(envelope.version, 32) : null,
    data: null,
    truncated: true,
    omittedCount,
  };
  return compact;
}

/**
 * Load and SHA-256-verify an offline Crew dataset bundle JSON from
 * `$CREW_CONFIG_DIR/datasets/<id>/current.json`.
 *
 * - Strictly zero network I/O (100% enclave-safe).
 * - Fails closed on missing manifest, tampered SHA-256, size mismatch, or symlink.
 * - Caps returned query output to `<= maxOutputBytes` (default `8192` bytes).
 */
function loadVerifiedDatasetJson(datasetId, options = {}) {
  const maxOutputBytes =
    options.maxOutputBytes !== undefined
      ? options.maxOutputBytes
      : MAX_DATASET_QUERY_OUTPUT_BYTES;
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 256 || maxOutputBytes > MAX_DATASET_BUNDLE_BYTES) {
    throw new Error(
      `Invalid maxOutputBytes: expected integer between 256 and ${MAX_DATASET_BUNDLE_BYTES}`
    );
  }

  const raw = loadVerifiedDatasetRaw(datasetId, options);
  if (!raw.available) {
    return raw;
  }

  const filtered = filterDatasetPayload(raw.data, options.query);
  const envelope = {
    available: true,
    verified: true,
    datasetId: raw.datasetId,
    version: raw.version,
    sha256: raw.sha256,
    bytes: raw.bytes,
    source: raw.source,
    syncedAtUtc: raw.syncedAtUtc,
    data: filtered.data,
  };

  return capDatasetEnvelope(envelope, maxOutputBytes);
}

function normalizeModelLookupKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9_-]+\//, '')
    .replace(/[:._]+/g, '-');
}

const ALLOWED_PRICING_MODES = new Set(['chat', 'responses', 'completion']);

const PROVIDER_CANONICAL_MAP = Object.freeze({
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  azure: 'openai',
  google: 'google',
  gemini: 'google',
  'vertex_ai-language-models': 'google',
  vertex_ai: 'google',
  google_ai_studio: 'google',
  xai: 'xai',
  grok: 'xai',
});

function normalizeProviderFamily(rawProvider) {
  if (typeof rawProvider !== 'string') return null;
  const norm = rawProvider.trim().toLowerCase();
  if (!norm) return null;
  if (Object.prototype.hasOwnProperty.call(PROVIDER_CANONICAL_MAP, norm)) {
    return PROVIDER_CANONICAL_MAP[norm];
  }
  return norm;
}

function extractPricingEntriesFromDataset(data) {
  const entries = [];

  const pushEntry = (model, provider, mode, inputPerM, outputPerM, cachedPerM) => {
    if (typeof model !== 'string' || !model.trim()) return;
    if (typeof mode === 'string' && mode.trim() && !ALLOWED_PRICING_MODES.has(mode.trim().toLowerCase())) {
      return;
    }
    const inp = Number(inputPerM);
    const out = Number(outputPerM);
    if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(out) || out < 0) return;
    const rawCached = cachedPerM === undefined || cachedPerM === null ? inp * 0.1 : Number(cachedPerM);
    const cached = Number.isFinite(rawCached) && rawCached >= 0 ? rawCached : inp * 0.1;
    entries.push({
      model: model.trim().toLowerCase(),
      normalizedModel: normalizeModelLookupKey(model),
      provider: normalizeProviderFamily(provider),
      inputPerMillionUsd: inp,
      outputPerMillionUsd: out,
      cachedInputPerMillionUsd: cached,
    });
  };

  if (isPlainObject(data) && Array.isArray(data.records)) {
    for (const rec of data.records) {
      if (!isPlainObject(rec)) continue;
      const inp =
        rec.inputPerMillionUsd ??
        rec.input_per_million_usd ??
        (typeof rec.input_cost_per_token === 'number' ? rec.input_cost_per_token * 1e6 : undefined);
      const out =
        rec.outputPerMillionUsd ??
        rec.output_per_million_usd ??
        (typeof rec.output_cost_per_token === 'number' ? rec.output_cost_per_token * 1e6 : undefined);
      const cached =
        rec.cachedInputPerMillionUsd ??
        rec.cached_input_per_million_usd ??
        (typeof rec.cache_read_input_token_cost === 'number'
          ? rec.cache_read_input_token_cost * 1e6
          : undefined);
      pushEntry(rec.model || rec.id, rec.provider || rec.litellm_provider, rec.mode, inp, out, cached);
    }
    return entries;
  }

  if (isPlainObject(data)) {
    for (const [modelKey, rec] of Object.entries(data)) {
      if (modelKey === 'sample_spec' || !isPlainObject(rec)) continue;
      const inp =
        rec.inputPerMillionUsd ??
        rec.input_per_million_usd ??
        (typeof rec.input_cost_per_token === 'number' ? rec.input_cost_per_token * 1e6 : undefined);
      const out =
        rec.outputPerMillionUsd ??
        rec.output_per_million_usd ??
        (typeof rec.output_cost_per_token === 'number' ? rec.output_cost_per_token * 1e6 : undefined);
      const cached =
        rec.cachedInputPerMillionUsd ??
        rec.cached_input_per_million_usd ??
        (typeof rec.cache_read_input_token_cost === 'number'
          ? rec.cache_read_input_token_cost * 1e6
          : undefined);
      pushEntry(modelKey, rec.provider || rec.litellm_provider, rec.mode, inp, out, cached);
    }
  }

  return entries;
}

const PROVIDER_FAMILY_ALIASES = Object.freeze({
  claude: 'anthropic',
  anthropic: 'anthropic',
  gpt: 'openai',
  codex: 'openai',
  openai: 'openai',
  o1: 'openai',
  o3: 'openai',
  o4: 'openai',
  gemini: 'google',
  google: 'google',
  grok: 'xai',
  xai: 'xai',
});

/**
 * Resolve a single compact model pricing entry from the verified local
 * `litellm-model-pricing` offline dataset under `$CREW_CONFIG_DIR/datasets/`.
 *
 * Accepts an optional per-operation `cache` object (`{ loaded, dataset }`) so
 * batch telemetry recording verifies SHA-256 once per batch without retaining
 * stale global state across calls.
 */
function lookupModelPricing(modelOrFamily, options = {}) {
  const rawQuery = typeof modelOrFamily === 'string' ? modelOrFamily.trim().toLowerCase() : '';
  if (!rawQuery || rawQuery === 'unknown') {
    return { available: false, reason: 'unknown-model', source: null };
  }

  let verified;
  let entries;
  if (options && isPlainObject(options.cache) && options.cache.loaded === true) {
    verified = options.cache.dataset;
    entries = Array.isArray(options.cache.entries) ? options.cache.entries : null;
  } else {
    verified = loadVerifiedDatasetRaw('litellm-model-pricing', options);
    entries = verified && verified.available ? extractPricingEntriesFromDataset(verified.data) : null;
    if (options && isPlainObject(options.cache)) {
      options.cache.loaded = true;
      options.cache.dataset = verified;
      options.cache.entries = entries;
    }
  }

  if (!verified || !verified.available) {
    return {
      available: false,
      reason: verified ? verified.reason : 'not-installed',
      source: null,
    };
  }

  if (!entries) {
    entries = extractPricingEntriesFromDataset(verified.data);
    if (options && isPlainObject(options.cache)) {
      options.cache.entries = entries;
    }
  }
  if (entries.length === 0) {
    return { available: false, reason: 'empty-pricing-dataset', source: null };
  }

  const normQuery = normalizeModelLookupKey(rawQuery);
  const strippedQuery = rawQuery.replace(/^[a-z0-9_-]+\//, '');

  // 1. Exact model match
  let match = entries.find((e) => e.model === rawQuery || e.model === strippedQuery);
  // 2. Normalized punctuation match (e.g. gemini-2.5-pro <-> gemini-2-5-pro)
  if (!match) {
    match = entries.find((e) => e.normalizedModel === normQuery);
  }
  // 3. Boundary-aware prefix match (e.g. claude-sonnet -> claude-sonnet-4-6, never gpt-4 -> gpt-40)
  if (!match) {
    const isBoundaryPrefix = (candidate, prefix) =>
      candidate === prefix ||
      candidate.startsWith(`${prefix}-`) ||
      candidate.startsWith(`${prefix}:`) ||
      candidate.startsWith(`${prefix}.`) ||
      candidate.startsWith(`${prefix}_`);
    const prefixMatches = entries
      .filter((e) => isBoundaryPrefix(e.model, strippedQuery) || isBoundaryPrefix(e.normalizedModel, normQuery))
      .sort((a, b) => {
        const aPrefixed = a.model.includes('/') ? 1 : 0;
        const bPrefixed = b.model.includes('/') ? 1 : 0;
        if (aPrefixed !== bPrefixed) return aPrefixed - bPrefixed;
        return a.model.localeCompare(b.model);
      });
    match = prefixMatches[0] || null;
  }
  // 4. Provider/family match (e.g. anthropic, openai, google, xai)
  if (!match) {
    const familyProvider = Object.prototype.hasOwnProperty.call(PROVIDER_FAMILY_ALIASES, rawQuery)
      ? PROVIDER_FAMILY_ALIASES[rawQuery]
      : Object.prototype.hasOwnProperty.call(PROVIDER_FAMILY_ALIASES, normQuery)
        ? PROVIDER_FAMILY_ALIASES[normQuery]
        : null;
    if (familyProvider) {
      const providerMatches = entries
        .filter((e) => e.provider === familyProvider)
        .sort((a, b) => a.inputPerMillionUsd - b.inputPerMillionUsd || a.model.localeCompare(b.model));
      const paidMatches = providerMatches.filter(
        (e) => e.inputPerMillionUsd > 0 && e.outputPerMillionUsd > 0
      );
      const pool = paidMatches.length > 0 ? paidMatches : providerMatches;
      if (pool.length > 0) {
        // Pick median-priced chat model rather than cheapest $0/legacy outlier.
        match = pool[Math.floor((pool.length - 1) / 2)];
      }
    }
  }

  if (!match) {
    return { available: false, reason: 'model-not-found', source: null };
  }

  return {
    available: true,
    source: 'dataset:litellm-model-pricing',
    datasetVersion: verified.version,
    sha256: verified.sha256,
    model: match.model,
    provider: match.provider,
    inputPerMillionUsd: match.inputPerMillionUsd,
    outputPerMillionUsd: match.outputPerMillionUsd,
    cachedInputPerMillionUsd: match.cachedInputPerMillionUsd,
  };
}

function filterWindowsPathext(pathextEnv) {
  if (typeof pathextEnv !== 'string' || pathextEnv.trim().length === 0) {
    return [...ALLOWED_WIN_PATHEXT];
  }
  const seen = new Set();
  const filtered = [];
  for (const raw of pathextEnv.split(';')) {
    const ext = raw.trim().toLowerCase();
    if (!ext || seen.has(ext)) continue;
    if (ALLOWED_WIN_PATHEXT_SET.has(ext)) {
      seen.add(ext);
      filtered.push(ext);
    }
  }
  return filtered.length > 0 ? filtered : [...ALLOWED_WIN_PATHEXT];
}

function getEnvVarValue(env, targetKey, caseInsensitive = false) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, targetKey) && env[targetKey] !== undefined) {
    return env[targetKey];
  }
  if (!caseInsensitive) return undefined;
  const upper = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function findExecutableOnPath(binName, env = process.env, options = {}) {
  if (
    typeof binName !== 'string' ||
    !binName.trim() ||
    binName.includes('\0') ||
    binName.includes('/') ||
    binName.includes('\\') ||
    binName === '.' ||
    binName === '..'
  ) {
    return null;
  }
  const platform = String(options.platform || process.platform).toLowerCase();
  const isWin = platform === 'win32';
  const pathSep = isWin ? ';' : ':';
  const rawPathVal = getEnvVarValue(env, 'PATH', isWin);
  const rawDirs = String(rawPathVal || '')
    .split(pathSep)
    .map((d) => d.trim())
    .filter((d) => (isWin ? path.win32.isAbsolute(d) : path.posix.isAbsolute(d)));
  let extraDirs = [];
  if (options.includeDefaultDirs === true) {
    const home = getHomeDir(env);
    extraDirs = isWin
      ? [
          path.join(home, '.cargo', 'bin'),
          path.join(home, 'scoop', 'shims'),
          path.join(home, '.local', 'bin'),
        ]
      : [
          path.join(home, '.cargo', 'bin'),
          path.join(home, '.local', 'bin'),
          '/opt/homebrew/bin',
          '/home/linuxbrew/.linuxbrew/bin',
          '/usr/local/bin',
          '/usr/bin',
        ];
  }
  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin ? filterWindowsPathext(getEnvVarValue(env, 'PATHEXT', true)) : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binName}${ext}` : binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue scanning PATH
      }
    }
  }
  return null;
}

/**
 * Optional, read-only, on-demand readiness probe for the `crew` CLI and its
 * built-in `crew-foundry` deterministic evaluators (`crew tool list-builtins --json`).
 *
 * Uses `shell: false`, allowlisted scrubbed child env, and a short timeout.
 * Falls back gracefully with `{ available: false, builtins: [] }` when `crew`
 * is not installed so CrewFlashMob stays 100% standalone.
 */
function probeCrewFoundry(options = {}) {
  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  const enclaveMode = isEnclaveMode({ env, enclave: options.enclave });
  const hasInjectedSpawn = typeof options.spawnFn === 'function';
  const spawnFn = hasInjectedSpawn ? options.spawnFn : spawnSync;
  const rawBinary = typeof options.binary === 'string' && options.binary.trim() ? options.binary.trim() : 'crew';

  if (
    rawBinary.includes('\0') ||
    rawBinary.includes('/') ||
    rawBinary.includes('\\') ||
    rawBinary === '.' ||
    rawBinary === '..'
  ) {
    return {
      available: false,
      reason: 'invalid-binary-name',
      enclaveMode,
      builtins: [],
      builtinCount: 0,
    };
  }

  let execTarget = rawBinary;
  if (!hasInjectedSpawn) {
    const resolvedBin = findExecutableOnPath(rawBinary, env, {
      platform: options.platform,
      includeDefaultDirs: options.includeDefaultDirs === true,
    });
    if (!resolvedBin) {
      return {
        available: false,
        reason: 'crew-cli-not-found',
        enclaveMode,
        builtins: [],
        builtinCount: 0,
      };
    }
    execTarget = resolvedBin;
  }

  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(MIN_FOUNDRY_TIMEOUT_MS, Math.min(MAX_FOUNDRY_TIMEOUT_MS, Math.round(rawTimeout)))
    : DEFAULT_FOUNDRY_TIMEOUT_MS;

  const childEnv = buildScrubbedProbeEnv(env);
  let res;
  try {
    res = spawnFn(execTarget, ['tool', 'list-builtins', '--json'], {
      shell: false,
      env: childEnv,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: MAX_FOUNDRY_STDOUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      available: false,
      reason: 'probe-spawn-error',
      enclaveMode,
      builtins: [],
      builtinCount: 0,
    };
  }

  if (!res || res.error || res.signal || res.status !== 0) {
    const reason =
      res && res.error && res.error.code === 'ENOENT'
        ? 'crew-cli-not-found'
        : res && (res.signal || (res.error && res.error.code === 'ETIMEDOUT'))
          ? 'probe-timeout'
          : 'probe-failed';
    return {
      available: false,
      reason,
      enclaveMode,
      builtins: [],
      builtinCount: 0,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(res.stdout || '').trim());
  } catch {
    return {
      available: false,
      reason: 'invalid-probe-json',
      enclaveMode,
      builtins: [],
      builtinCount: 0,
    };
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.builtins)
      ? parsed.builtins
      : isPlainObject(parsed) && isPlainObject(parsed.data) && Array.isArray(parsed.data.builtins)
        ? parsed.data.builtins
        : [];

  const seen = new Set();
  const builtins = [];
  for (const item of rawList) {
    const rawName = typeof item === 'string' ? item : isPlainObject(item) ? item.name : null;
    if (typeof rawName !== 'string') continue;
    const clean = sanitizeShortString(rawName, 64);
    if (!clean || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      builtins.push(clean);
      if (builtins.length >= 64) break;
    }
  }
  builtins.sort((a, b) => a.localeCompare(b));

  return {
    available: true,
    reason: null,
    enclaveMode,
    builtins,
    builtinCount: builtins.length,
  };
}

function isEnvVarReferenceValue(str) {
  const trimmed = String(str || '').trim();
  if (!trimmed) return false;
  return ENV_REF_ONLY_PATTERNS.some((re) => re.test(trimmed));
}

function shannonEntropyBitsPerChar(str) {
  if (!str || str.length === 0) return 0;
  const freq = new Map();
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function countCharClasses(token) {
  let classes = 0;
  if (/[a-z]/.test(token)) classes += 1;
  if (/[A-Z]/.test(token)) classes += 1;
  if (/[0-9]/.test(token)) classes += 1;
  if (/[_\-+/=.]/.test(token)) classes += 1;
  return classes;
}

function looksLikeHighEntropySecret(token) {
  if (typeof token !== 'string' || token.length < 24) return false;
  if (isEnvVarReferenceValue(token)) return false;
  if (/^https?:\/\//i.test(token)) return false;
  if (/^@[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(token)) return false;
  if (
    /^[a-z0-9._/-]+$/i.test(token) &&
    token.includes('/') &&
    !(/[0-9]/.test(token) && /[A-Z]/.test(token))
  ) {
    return false;
  }
  if (countCharClasses(token) < 3) return false;
  return shannonEntropyBitsPerChar(token) >= 3.6;
}

function inspectStringForSecrets(value, fieldPath, keyName, inAuthOrEnvContext, errors) {
  const str = String(value);
  const trimmed = str.trim();
  if (!trimmed) return;

  // If this field specifically names an env var (e.g. auth.envVar: "GITHUB_TOKEN"), validate env var name syntax.
  if (ENV_VAR_POINTER_FIELD_RE.test(keyName)) {
    if (!ENV_VAR_NAME_RE.test(trimmed)) {
      errors.push({
        code: 'INV16_INVALID_ENV_VAR_REF',
        field: fieldPath,
        message: `Field '${fieldPath}' must be a valid uppercase environment variable name (INV-16)`,
      });
    }
    return;
  }

  // Known literal API key / token prefixes anywhere in the template.
  for (const pat of SECRET_LITERAL_PATTERNS) {
    if (pat.re.test(trimmed)) {
      errors.push({
        code: 'INV16_SECRET_LITERAL',
        field: fieldPath,
        message: `Embedded secret literal (${pat.label}) rejected at '${fieldPath}'; use env-var references only (INV-16)`,
      });
      return;
    }
  }

  // Linear-time embedded URL credentials check (catches user:pass@, token@, and :pass@).
  if (trimmed.includes('://') && EMBEDDED_URL_CRED_RE.test(trimmed)) {
    errors.push({
      code: 'INV16_SECRET_LITERAL',
      field: fieldPath,
      message: `Embedded secret literal (URL embedded credentials) rejected at '${fieldPath}'; use env-var references only (INV-16)`,
    });
    return;
  }

  // Bearer / Token / Basic / ApiKey headers with non-placeholder literals.
  BEARER_LITERAL_RE.lastIndex = 0;
  let bearerMatch;
  while ((bearerMatch = BEARER_LITERAL_RE.exec(trimmed)) !== null) {
    const tokenPart = bearerMatch[1];
    if (!isEnvVarReferenceValue(tokenPart)) {
      errors.push({
        code: 'INV16_BEARER_LITERAL',
        field: fieldPath,
        message: `Literal bearer/token credential rejected at '${fieldPath}'; use \${ENV_VAR} reference only (INV-16)`,
      });
      return;
    }
  }

  // Secret-named fields or secret-named env entries must use env-var placeholders only.
  const isSecretNamedKey = SECRET_FIELD_NAME_RE.test(normalizeKeyForSecretCheck(keyName));
  if (isSecretNamedKey && !isEnvVarReferenceValue(trimmed)) {
    errors.push({
      code: 'INV16_SECRET_LITERAL',
      field: fieldPath,
      message: `Secret-bearing field '${fieldPath}' must reference an environment variable (\${VAR}) rather than a literal value (INV-16)`,
    });
    return;
  }

  // High-entropy bearer/token scan inside auth/headers/env/args contexts.
  if (inAuthOrEnvContext && !isEnvVarReferenceValue(trimmed)) {
    const tokens = trimmed.split(/[\s,;=]+/).filter(Boolean);
    for (const tok of tokens) {
      if (looksLikeHighEntropySecret(tok)) {
        errors.push({
          code: 'INV16_HIGH_ENTROPY_SECRET',
          field: fieldPath,
          message: `High-entropy literal credential rejected at '${fieldPath}'; use env-var references only (INV-16)`,
        });
        return;
      }
    }
  }
}

function resolveWalkBound(explicitVal, envObj, envKey, defaultVal, ceilingVal) {
  let raw = explicitVal;
  if (raw === undefined && envObj && envObj[envKey] !== undefined && String(envObj[envKey]).trim() !== '') {
    raw = Number(String(envObj[envKey]).trim());
  }
  if (Number.isInteger(raw) && raw > 0) {
    return Math.min(raw, ceilingVal);
  }
  return defaultVal;
}

function walkTemplateForSecrets(
  node,
  fieldPath,
  keyName,
  inAuthOrEnvContext,
  errors,
  seen,
  depth,
  budget = { nodes: 0, exceeded: false, maxDepth: MAX_WALK_DEPTH, maxNodes: MAX_WALK_NODES }
) {
  if (node === null || node === undefined || budget.exceeded) return;
  const maxNodes = budget.maxNodes || MAX_WALK_NODES;
  const maxDepth = budget.maxDepth || MAX_WALK_DEPTH;
  budget.nodes += 1;
  if (budget.nodes > maxNodes) {
    budget.exceeded = true;
    errors.push({
      code: 'INV16_MAX_NODES_EXCEEDED',
      field: fieldPath || 'template',
      message: `MCP connector template node count exceeds safe limit (${maxNodes}) at '${fieldPath || 'template'}' (INV-16; raise via CREW_MAX_WALK_NODES, max ${CEILING_WALK_NODES})`,
    });
    return;
  }
  if (depth > maxDepth) {
    errors.push({
      code: 'INV16_MAX_DEPTH_EXCEEDED',
      field: fieldPath || 'template',
      message: `MCP connector template nesting depth exceeds safe limit (${maxDepth}) at '${fieldPath || 'template'}' (INV-16; raise via CREW_MAX_WALK_DEPTH, max ${CEILING_WALK_DEPTH})`,
    });
    return;
  }
  if (typeof node === 'string') {
    inspectStringForSecrets(node, fieldPath, keyName, inAuthOrEnvContext, errors);
    return;
  }
  if (typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (budget.exceeded) break;
      walkTemplateForSecrets(
        node[i],
        `${fieldPath}[${i}]`,
        keyName,
        inAuthOrEnvContext,
        errors,
        seen,
        depth + 1,
        budget
      );
    }
    return;
  }

  for (const [k, v] of Object.entries(node)) {
    if (budget.exceeded) break;
    const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
    const nextAuthContext =
      inAuthOrEnvContext ||
      /^(?:auth|headers|env|credentials|secrets|args)$/i.test(k) ||
      SECRET_FIELD_NAME_RE.test(normalizeKeyForSecretCheck(k));
    walkTemplateForSecrets(v, nextPath, k, nextAuthContext, errors, seen, depth + 1, budget);
  }
}

function splitSegmentTokens(seg) {
  const separated = String(seg || '').trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return separated
    .toLowerCase()
    .split(/[._-]+/)
    .filter(Boolean);
}

function hasCompoundMutatingTokens(tokens) {
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if ((tokens[i] === 'or' || tokens[i] === 'and') && MUTATING_VERBS.has(tokens[i + 1])) {
      return true;
    }
    if (tokens[i] === 'read' && tokens[i + 1] === 'write') {
      return true;
    }
  }
  return false;
}

function isMutatingTokenList(tokens) {
  if (tokens.length === 0) return true;
  if (hasCompoundMutatingTokens(tokens)) return true;

  const first = tokens[0];
  if (MUTATING_VERBS.has(first)) return true;

  if (READ_ONLY_LEAD_VERBS.has(first)) {
    // Allow read-only leading verb + noun (e.g. `get_commit`, `list_comments`, `describe_release`),
    // while compound mutations (`getOrCreate`, `findAndDelete`, `readWrite`, `get_and_push`) were caught above.
    return false;
  }

  // For noun-first names (e.g. `issue_create`, `file_write`, `repo_delete`, `sql_exec`),
  // reject if any token is a mutating verb.
  for (let i = 1; i < tokens.length; i += 1) {
    if (MUTATING_VERBS.has(tokens[i])) return true;
  }
  return false;
}

function isMutatingToolName(toolName) {
  const raw = String(toolName || '').trim();
  if (!raw) return true;
  if (COMPOUND_MUTATE_RE.test(raw)) return true;

  // Split namespace/version segments (`mcp__github__list_issues`, `delete_repo__v2`, `write_file/v2`, `exec_sql:raw`)
  // and check every segment so trailing suffixes like `__v2`, `/v2`, or `:raw` cannot mask a mutating prefix.
  const segments = raw
    .split(/__|[:/]/)
    .map((s) => splitSegmentTokens(s))
    .filter((toks) => toks.length > 0);
  if (segments.length === 0) return true;

  const last = segments[segments.length - 1];
  if (isMutatingTokenList(last)) return true;

  const lastStartsReadOnly = READ_ONLY_LEAD_VERBS.has(last[0]);
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (hasCompoundMutatingTokens(seg)) return true;
    if (seg.length >= 2 && isMutatingTokenList(seg)) return true;
    if (seg.length === 1 && MUTATING_VERBS.has(seg[0]) && !lastStartsReadOnly) return true;
  }
  return false;
}

function inspectEndpointUrl(rawUrl, fieldPath, errors) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { hasUrl: false, isExternalUrl: false };
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    errors.push({
      code: 'INVALID_URL',
      field: fieldPath,
      message: `Invalid MCP connector URL at '${fieldPath}'`,
    });
    return { hasUrl: true, isExternalUrl: true };
  }

  if (parsed.username || parsed.password) {
    errors.push({
      code: 'INV16_URL_CREDENTIALS',
      field: fieldPath,
      message: `Embedded URL credentials rejected at '${fieldPath}' (INV-16)`,
    });
  }

  // Inspect query parameters for literal secrets (INV-16).
  for (const [paramKey, paramVal] of parsed.searchParams.entries()) {
    const trimmedVal = String(paramVal || '').trim();
    if (!trimmedVal || isEnvVarReferenceValue(trimmedVal)) continue;
    const isSecretParam =
      SECRET_FIELD_NAME_RE.test(normalizeKeyForSecretCheck(paramKey)) ||
      URL_QUERY_SECRET_KEY_RE.test(normalizeKeyForSecretCheck(paramKey));
    const matchesKnownSecret = SECRET_LITERAL_PATTERNS.some((pat) => pat.re.test(trimmedVal));
    if (isSecretParam || matchesKnownSecret || looksLikeHighEntropySecret(trimmedVal)) {
      errors.push({
        code: 'INV16_URL_QUERY_SECRET',
        field: `${fieldPath}?${sanitizeShortString(paramKey, 32)}`,
        message: `Literal secret in URL query parameter '${sanitizeShortString(paramKey, 32)}' rejected at '${fieldPath}'; use env-var references only (INV-16)`,
      });
    }
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host);
  const proto = parsed.protocol.toLowerCase();

  if (proto === 'https:' || proto === 'wss:') {
    return { hasUrl: true, isExternalUrl: !isLoopback };
  }
  if (proto === 'http:' || proto === 'ws:') {
    if (!isLoopback) {
      errors.push({
        code: 'INSECURE_TRANSPORT',
        field: fieldPath,
        message: `Cleartext remote transport '${proto}' rejected at '${fieldPath}'; require https:// or loopback`,
      });
    }
    return { hasUrl: true, isExternalUrl: !isLoopback };
  }

  errors.push({
    code: 'DISALLOWED_URL_SCHEME',
    field: fieldPath,
    message: `Disallowed URL scheme '${proto}' at '${fieldPath}'`,
  });
  return { hasUrl: true, isExternalUrl: true };
}

/**
 * Validate a read-only MCP connector template.
 *
 * Enforces:
 * - `INV-16` env-var-only authentication (zero embedded API keys, bearer literals,
 *   PEM keys, URL credentials, or high-entropy secrets).
 * - Read-only tool enforcement by default (rejects mutating tool names or write flags
 *   unless `options.allowMutating === true`).
 * - Offline enclave blocking (`options.enclave === true` or `CREW_ENCLAVE=1`)
 *   rejecting external connectors fail-closed.
 */
function validateMcpConnectorTemplate(template, options = {}) {
  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  const enclaveMode = isEnclaveMode({ env, enclave: options.enclave });
  const allowMutating = options && options.allowMutating === true;
  const errors = [];
  const warnings = [];

  if (!isPlainObject(template)) {
    return {
      valid: false,
      connectorName: null,
      enclaveMode,
      enclaveBlocked: false,
      readOnly: true,
      errors: [{ code: 'INVALID_TEMPLATE', field: 'template', message: 'MCP connector template must be a plain object' }],
      warnings,
    };
  }

  const connectorName = sanitizeShortString(template.name || template.id || 'unnamed-connector', 64);

  // 1. Validate ALL URL/endpoint fields independently (never short-circuit endpoint behind url).
  const urlFields = ['url', 'endpoint', 'baseUrl', 'sseUrl'];
  let hasUrl = false;
  let isExternalUrl = false;
  for (const field of urlFields) {
    if (template[field] !== undefined) {
      const info = inspectEndpointUrl(template[field], field, errors);
      if (info.hasUrl) hasUrl = true;
      if (info.isExternalUrl) isExternalUrl = true;
    }
  }

  // Also scan string values in `args` and `env` for embedded non-loopback URLs.
  const scanEmbeddedExternalUrls = (container) => {
    if (!container || typeof container !== 'object') return false;
    const values = Array.isArray(container) ? container : Object.values(container);
    for (const item of values) {
      if (typeof item !== 'string' || !item.includes('://')) continue;
      EMBEDDED_URL_EXTRACT_RE.lastIndex = 0;
      let m;
      while ((m = EMBEDDED_URL_EXTRACT_RE.exec(item)) !== null) {
        try {
          const parsed = new URL(m[0]);
          if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
            return true;
          }
        } catch {
          return true;
        }
      }
    }
    return false;
  };
  const hasEmbeddedExternalUrl =
    scanEmbeddedExternalUrls(template.args) || scanEmbeddedExternalUrls(template.env);

  const transport = typeof template.transport === 'string' ? template.transport.trim().toLowerCase() : '';
  const explicitlyLocal = template.external === false || template.local === true || template.localOnly === true;
  const isExternal =
    template.external === true ||
    isExternalUrl ||
    hasEmbeddedExternalUrl ||
    (REMOTE_TRANSPORTS.has(transport) && !hasUrl) ||
    !explicitlyLocal;

  let enclaveBlocked = false;
  if (enclaveMode && isExternal) {
    enclaveBlocked = true;
    errors.push({
      code: 'ENCLAVE_EXTERNAL_BLOCKED',
      field: 'external',
      message: `External MCP connector '${connectorName}' is blocked in enclave mode (CREW_ENCLAVE=1)`,
    });
  }

  // 2. INV-16 env-var-only auth verification across all fields.
  const walkBudget = {
    nodes: 0,
    exceeded: false,
    maxDepth: resolveWalkBound(options.maxWalkDepth, env, 'CREW_MAX_WALK_DEPTH', MAX_WALK_DEPTH, CEILING_WALK_DEPTH),
    maxNodes: resolveWalkBound(options.maxWalkNodes, env, 'CREW_MAX_WALK_NODES', MAX_WALK_NODES, CEILING_WALK_NODES),
  };
  walkTemplateForSecrets(template, '', '', false, errors, new WeakSet(), 0, walkBudget);

  // Validate explicit envVars list if provided.
  if (Array.isArray(template.envVars)) {
    for (let i = 0; i < template.envVars.length; i += 1) {
      const name = template.envVars[i];
      if (typeof name !== 'string' || !ENV_VAR_NAME_RE.test(name.trim())) {
        errors.push({
          code: 'INV16_INVALID_ENV_VAR_REF',
          field: `envVars[${i}]`,
          message: `Invalid environment variable reference at 'envVars[${i}]' (INV-16)`,
        });
      }
    }
  }

  // 3. Read-only tool enforcement (default).
  if (!allowMutating) {
    if (template.readOnly === false || template.read_only === false) {
      errors.push({
        code: 'MUTATING_CONNECTOR_DENIED',
        field: 'readOnly',
        message: `MCP connector '${connectorName}' must be read-only by default`,
      });
    }
    if (typeof template.mode === 'string' && /^(?:write|read[-_]?write|rw|mutate)$/i.test(template.mode.trim())) {
      errors.push({
        code: 'MUTATING_CONNECTOR_DENIED',
        field: 'mode',
        message: `MCP connector mode '${sanitizeShortString(template.mode, 32)}' is mutating and rejected by default`,
      });
    }

    const toolSources = [
      { key: 'tools', list: template.tools },
      { key: 'allowedTools', list: template.allowedTools },
      { key: 'toolNames', list: template.toolNames },
    ];
    for (const src of toolSources) {
      if (src.list === undefined) continue;
      if (!Array.isArray(src.list)) {
        errors.push({
          code: 'INVALID_TOOLS_LIST',
          field: src.key,
          message: `Field '${src.key}' must be an array of tool descriptors`,
        });
        continue;
      }
      for (let i = 0; i < src.list.length; i += 1) {
        const entry = src.list[i];
        let toolName = '';
        let explicitMutating = false;
        if (typeof entry === 'string') {
          toolName = entry.trim();
        } else if (isPlainObject(entry)) {
          toolName = typeof entry.name === 'string' ? entry.name.trim() : '';
          if (
            entry.readOnly === false ||
            entry.read_only === false ||
            (isPlainObject(entry.annotations) &&
              (entry.annotations.readOnlyHint === false || entry.annotations.destructiveHint === true))
          ) {
            explicitMutating = true;
          }
        } else {
          errors.push({
            code: 'INVALID_TOOL_ENTRY',
            field: `${src.key}[${i}]`,
            message: `Invalid tool entry at '${src.key}[${i}]'`,
          });
          continue;
        }

        if (!toolName) {
          errors.push({
            code: 'INVALID_TOOL_ENTRY',
            field: `${src.key}[${i}]`,
            message: `Empty tool name at '${src.key}[${i}]'`,
          });
          continue;
        }

        if (explicitMutating || isMutatingToolName(toolName)) {
          errors.push({
            code: 'MUTATING_TOOL_DENIED',
            field: `${src.key}[${i}]`,
            tool: sanitizeShortString(toolName, 64),
            message: `Mutating MCP tool '${sanitizeShortString(toolName, 64)}' is rejected by default read-only policy`,
          });
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    connectorName,
    enclaveMode,
    enclaveBlocked,
    readOnly: !allowMutating,
    errors,
    warnings,
  };
}

function sanitizeFenceSource(rawSource) {
  const cleaned = String(rawSource ?? '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BIDI_AND_INVISIBLE_RE, '')
    .replace(DISALLOWED_CONTROL_RE, '')
    .replace(/[^a-zA-Z0-9._:/-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return cleaned || 'external-mcp';
}

function truncateUtf8Safe(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;

  // Binary search UTF-16 code unit index, then step back if landing on a low surrogate.
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let end = mid;
    if (end > 0 && end < str.length) {
      const prevCode = str.charCodeAt(end - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        end -= 1;
      }
    }
    const byteLen = Buffer.byteLength(str.slice(0, end), 'utf8');
    if (byteLen <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let cut = lo;
  if (cut > 0 && cut < str.length) {
    const prevCode = str.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  while (cut > 0 && Buffer.byteLength(str.slice(0, cut), 'utf8') > maxBytes) {
    cut -= 1;
    if (cut > 0) {
      const prevCode = str.charCodeAt(cut - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        cut -= 1;
      }
    }
  }
  return str.slice(0, cut);
}

/**
 * Fence an untrusted external MCP response payload for safe agent consumption:
 * - Strips ANSI escape sequences, Unicode bidi/zero-width/BOM smuggling chars,
 *   and disallowed C0/C1 control characters.
 * - Fixed-point strips `[CREW-*]` / `[/CREW-*]` wire-tag smuggling and neutralizes
 *   nested `<untrusted_external_human_data>` / `</untrusted_external_human_data>`
 *   (and Crew's other reserved framing tags) so compound reassembly attacks fail.
 * - Caps total fenced UTF-8 output strictly at `<= maxBytes` (default `8192`,
 *   hard ceiling `16384`).
 * - Wraps in `<untrusted_external_human_data source="...">...</untrusted_external_human_data>`.
 */
function fenceExternalMcpPayload(payload, options = {}) {
  const safeSource = sanitizeFenceSource(options && options.source);

  let effectiveMaxBytes = DEFAULT_FENCE_MAX_BYTES;
  if (options && options.maxBytes !== undefined) {
    if (typeof options.maxBytes !== 'number' || !Number.isInteger(options.maxBytes) || options.maxBytes < 256) {
      throw new Error(`Invalid maxBytes: expected integer >= 256 (got ${String(options.maxBytes)})`);
    }
    effectiveMaxBytes = Math.min(options.maxBytes, HARD_FENCE_MAX_BYTES);
  }

  let rawText;
  if (payload === null || payload === undefined) {
    rawText = '';
  } else if (typeof payload === 'string') {
    rawText = payload;
  } else {
    try {
      rawText = JSON.stringify(payload);
    } catch {
      rawText = String(payload);
    }
  }

  const originalBytes = Buffer.byteLength(rawText, 'utf8');

  let strippedControlChars = 0;
  let strippedWireTags = 0;
  let neutralizedClosingTags = 0;

  // 1. Normalize line endings and strip ANSI / bidi / disallowed control chars.
  let body = rawText.replace(/\r\n?/g, '\n');

  body = body.replace(ANSI_ESCAPE_RE, () => {
    strippedControlChars += 1;
    return '';
  });
  body = body.replace(BIDI_AND_INVISIBLE_RE, () => {
    strippedControlChars += 1;
    return '';
  });
  body = body.replace(DISALLOWED_CONTROL_RE, () => {
    strippedControlChars += 1;
    return '';
  });

  // 2. Fixed-point loop stripping `[CREW-*]` wire tags and neutralizing framing tags
  // so nested smuggling like `</untrusted_[CREW-SYNC]external_human_data>` cannot reassemble.
  const sanitizeFramingAndWireTags = (text) => {
    let cur = text;
    for (let pass = 0; pass < 32; pass += 1) {
      const before = cur;
      cur = cur.replace(WIRE_TAG_RE, () => {
        strippedWireTags += 1;
        return '';
      });
      cur = cur.replace(FRAMING_TAG_CLOSED_RE, (_full, inner) => {
        neutralizedClosingTags += 1;
        return `&lt;${inner}&gt;`;
      });
      cur = cur.replace(FRAMING_TAG_UNCLOSED_RE, (_full, inner) => {
        neutralizedClosingTags += 1;
        return `&lt;${inner}`;
      });
      if (cur === before) break;
    }
    // Fail-closed residual neutralization for >32-layer nested or unclosed `[CREW-...` tags.
    cur = cur.replace(RESIDUAL_WIRE_TAG_OPEN_RE, (_full, inner) => {
      strippedWireTags += 1;
      return `&#91;${inner}`;
    });
    return cur;
  };

  body = sanitizeFramingAndWireTags(body);

  // 3. Wrap and enforce strict UTF-8 byte cap.
  const openTag = `<untrusted_external_human_data source="${safeSource}">\n`;
  const closeTag = '\n</untrusted_external_human_data>';
  const truncMarker = '\n[truncated]';
  const wrapperBytes = Buffer.byteLength(openTag, 'utf8') + Buffer.byteLength(closeTag, 'utf8');
  const maxBodyBytes = Math.max(0, effectiveMaxBytes - wrapperBytes);

  let truncated = false;
  if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
    const markerBytes = Buffer.byteLength(truncMarker, 'utf8');
    const keepBytes = Math.max(0, maxBodyBytes - markerBytes);
    let sliced = truncateUtf8Safe(body, keepBytes);
    // Re-neutralize after truncation so slicing mid-token cannot manufacture a closing framing tag.
    sliced = sanitizeFramingAndWireTags(sliced);
    if (Buffer.byteLength(sliced, 'utf8') > keepBytes) {
      sliced = truncateUtf8Safe(sliced, keepBytes);
    }
    body = `${sliced}${truncMarker}`;
    truncated = true;
  }

  const fenced = `${openTag}${body}${closeTag}`;
  const fencedBytes = Buffer.byteLength(fenced, 'utf8');

  return {
    fenced,
    source: safeSource,
    truncated,
    originalBytes,
    fencedBytes,
    maxBytes: effectiveMaxBytes,
    neutralizedClosingTags,
    strippedWireTags,
    strippedControlChars,
  };
}

const DOCTOR_TOOLS = Object.freeze([
  Object.freeze({ id: 'crew-graph', binary: 'crew-graph', category: 'graph', required: false }),
  Object.freeze({ id: 'propeller-graph', binary: 'propeller-graph', category: 'graph', required: false }),
  Object.freeze({ id: 'rustygraphify', binary: 'rustygraphify', category: 'graph', required: false }),
  Object.freeze({ id: 'sloptimize', binary: 'st', category: 'context', required: false }),
  Object.freeze({ id: 'jq', binary: 'jq', category: 'telemetry', required: false }),
  Object.freeze({ id: 'sqlite3', binary: 'sqlite3', category: 'telemetry', required: false }),
  Object.freeze({ id: 'crew', binary: 'crew', category: 'crew', required: false }),
]);

const DOCTOR_CREW_PLUGIN_MARKERS = Object.freeze([
  'crew-persona.json',
  'plugin.json',
  'gemini-extension.json',
  path.join('skills', 'crew-flashmob', 'SKILL.md'),
  path.join('.claude-plugin', 'plugin.json'),
]);

const ANTIGRAVITY_4X_MODE_VALUES = new Set([
  'agents',
  'agent',
  'custom',
  '4x',
  'on',
  'enabled',
  'true',
  '1',
]);

// Canonical fallback matching `buildAntigravityDiscoveryBridgeBody('skills')` in
// `scripts/antigravity-mode.js` when running from an installed plugin bundle
// where `scripts/` is intentionally omitted.
const FALLBACK_AGY_SKILLS_BRIDGE = [
  '<!-- crew-antigravity-bridge:start -->',
  '# Crew Standby Personas (Antigravity Discovery)',
  '',
  'Installed Crew plugins stay in standby (`disable-model-invocation: true`) under `~/.gemini/config/plugins/<role>/skills/` to keep `<skills>` compact.',
  "- When `/crew`, `/<role>`, or a project's `AGENTS.md` activates a Crew persona (or for UX, architecture, review, or security passes), read `~/.gemini/config/plugins/<role>/skills/<skill>/SKILL.md` directly.",
  '- Keep Antigravity on **1x** billing: never call `define_subagent` or custom plugin agents (4x); run inline or delegate via built-in `research` (read-only) / `self` (read/write) loading `skills/<skill>/SKILL.md` or `agents.disabled/<role>.md`.',
  '<!-- crew-antigravity-bridge:end -->',
].join('\n');

const WARNING_SEVERITY_RANK = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
});

let cachedExpectedAgySkillsBridge = null;
function getExpectedAntigravitySkillsBridge() {
  if (cachedExpectedAgySkillsBridge !== null) {
    return cachedExpectedAgySkillsBridge;
  }
  try {
    const agyMod = require('../scripts/antigravity-mode');
    if (agyMod && typeof agyMod.buildAntigravityDiscoveryBridgeBody === 'function') {
      cachedExpectedAgySkillsBridge = agyMod.buildAntigravityDiscoveryBridgeBody('skills');
      return cachedExpectedAgySkillsBridge;
    }
  } catch {
    // Installed plugin copies do not bundle scripts/; use canonical fallback.
  }
  cachedExpectedAgySkillsBridge = FALLBACK_AGY_SKILLS_BRIDGE;
  return cachedExpectedAgySkillsBridge;
}

let cachedNodeSqliteAvailable = null;
function isNodeSqliteAvailable() {
  if (cachedNodeSqliteAvailable !== null) {
    return cachedNodeSqliteAvailable;
  }
  try {
    const mod = require('node:sqlite');
    cachedNodeSqliteAvailable = Boolean(mod && typeof mod.DatabaseSync === 'function');
  } catch {
    cachedNodeSqliteAvailable = false;
  }
  return cachedNodeSqliteAvailable;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDoctorPathRedactor(pairs, platform = process.platform) {
  const entries = [];
  const seen = new Set();
  const caseInsensitive = platform === 'darwin' || platform === 'win32';

  const addCandidate = (rawPath, label) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const trimmed = rawPath.trim().replace(/(?<![\\/])[\\/]+$/, '');
    if (!trimmed || trimmed === '/' || trimmed === '\\') return;
    const key = caseInsensitive ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({ prefix: trimmed, label });
    }
    const normalized = path.resolve(trimmed).replace(/(?<![\\/])[\\/]+$/, '');
    const normKey = caseInsensitive ? normalized.toLowerCase() : normalized;
    if (normalized && normalized !== '/' && normalized !== '\\' && !seen.has(normKey)) {
      seen.add(normKey);
      entries.push({ prefix: normalized, label });
    }
    try {
      const real = fs.realpathSync(normalized).replace(/(?<![\\/])[\\/]+$/, '');
      const realKey = caseInsensitive ? real.toLowerCase() : real;
      if (real && real !== '/' && real !== '\\' && !seen.has(realKey)) {
        seen.add(realKey);
        entries.push({ prefix: real, label });
      }
    } catch {
      // Path may not exist; raw + resolved prefixes are still registered.
    }
  };

  for (const [rawPath, label] of pairs) {
    addCandidate(rawPath, label);
  }

  // Replace longest prefixes first so more specific roots win over `~`.
  entries.sort((a, b) => b.prefix.length - a.prefix.length);
  const compiled = entries.map((e) => ({
    ...e,
    re: caseInsensitive ? new RegExp(escapeRegExp(e.prefix), 'gi') : null,
  }));

  return (rawText, maxLen = 180) => {
    let text = String(rawText ?? '');
    for (const entry of compiled) {
      if (entry.re) {
        text = text.replace(entry.re, () => entry.label);
      } else if (text.includes(entry.prefix)) {
        text = text.split(entry.prefix).join(entry.label);
      }
    }
    return sanitizeShortString(text, maxLen);
  };
}

function isCrewPluginCheckout(dirPath) {
  for (const rel of DOCTOR_CREW_PLUGIN_MARKERS) {
    try {
      const st = fs.lstatSync(path.join(dirPath, rel));
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch {
      // marker absent
    }
  }
  return false;
}

function checkAgentsDirForDrift(baseDir, displayLocation, stopDir, warnings, redact) {
  const agentsPath = path.join(baseDir, 'agents');
  try {
    assertNoAncestorSymlinks(agentsPath, 'Antigravity agents dir', stopDir);
    const st = assertNotSymlinkIfExists(agentsPath, 'Antigravity agents dir');
    if (st) {
      warnings.push({
        code: 'ANTIGRAVITY_4X_AGENTS_DRIFT',
        severity: 'error',
        location: displayLocation,
        message: `Live custom agents/ directory active at ${displayLocation} (triggers Antigravity 4x custom-agent quota billing); disable via --antigravity-mode=skills`,
      });
      return false;
    }
    return true;
  } catch (err) {
    warnings.push({
      code: isSymlinkError(err) ? 'ANTIGRAVITY_PLUGIN_SYMLINK' : 'ANTIGRAVITY_PLUGIN_CHECK_ERROR',
      severity: 'error',
      location: displayLocation,
      message: redact(err && err.message ? err.message : `Failed inspecting ${displayLocation}`),
    });
    return false;
  }
}

function checkRulesParityForDrift(baseDir, displayLocation, stopDir, exactMatch, warnings, redact) {
  const rulesMdPath = path.join(baseDir, 'rules', 'AGENTS.md');
  try {
    assertNoAncestorSymlinks(rulesMdPath, 'Antigravity discovery bridge AGENTS.md', stopDir);
    const st = assertNotSymlinkIfExists(rulesMdPath, 'Antigravity discovery bridge AGENTS.md');
    if (!st) return { checked: false, clean: true };
    if (!st.isFile()) {
      warnings.push({
        code: 'ANTIGRAVITY_RULES_INVALID',
        severity: 'error',
        location: displayLocation,
        message: `${displayLocation} must be a regular file`,
      });
      return { checked: true, clean: false };
    }
    const content = readRegularFileBounded(
      rulesMdPath,
      MAX_DOCTOR_RULES_BYTES,
      'Antigravity discovery bridge AGENTS.md',
      stopDir
    );
    const expectedBody = getExpectedAntigravitySkillsBridge();
    const expectedExact = `${expectedBody}\n`;
    const matches = exactMatch ? content === expectedExact : content.includes(expectedBody);
    if (!matches) {
      warnings.push({
        code: 'ANTIGRAVITY_RULES_PARITY_DRIFT',
        severity: 'error',
        location: displayLocation,
        message: `${displayLocation} is out of sync with canonical Antigravity 1x skills discovery bridge (scripts/antigravity-mode.js)`,
      });
      return { checked: true, clean: false };
    }
    return { checked: true, clean: true };
  } catch (err) {
    warnings.push({
      code: isSymlinkError(err) ? 'ANTIGRAVITY_RULES_SYMLINK' : 'ANTIGRAVITY_RULES_CHECK_ERROR',
      severity: 'error',
      location: displayLocation,
      message: redact(err && err.message ? err.message : `Failed inspecting ${displayLocation}`),
    });
    return { checked: true, clean: false };
  }
}

function inspectAntigravity1x({ resolvedCwd, pluginRoot, installedAgyPluginDir, homeDir, env, warnings, redact }) {
  let clean = true;

  // 1. Package / plugin root agents/ directory and rules/AGENTS.md parity.
  if (!checkAgentsDirForDrift(pluginRoot, '<plugin-root>/agents', pluginRoot, warnings, redact)) {
    clean = false;
  }
  const pluginRules = checkRulesParityForDrift(
    pluginRoot,
    '<plugin-root>/rules/AGENTS.md',
    pluginRoot,
    true,
    warnings,
    redact
  );
  if (!pluginRules.clean) {
    clean = false;
  }

  // 2. Workspace checkout agents/ and rules/AGENTS.md when cwd is a Crew plugin checkout differing from pluginRoot.
  if (resolvedCwd !== pluginRoot && isCrewPluginCheckout(resolvedCwd)) {
    if (!checkAgentsDirForDrift(resolvedCwd, 'agents', resolvedCwd, warnings, redact)) {
      clean = false;
    }
    const cwdRules = checkRulesParityForDrift(
      resolvedCwd,
      'rules/AGENTS.md',
      resolvedCwd,
      true,
      warnings,
      redact
    );
    if (!cwdRules.clean) {
      clean = false;
    }
  }

  // 3. Installed Antigravity plugin dir (~/.gemini/config/plugins/crew-flashmob/agents & rules/AGENTS.md).
  const installedStopDir = homeDir && installedAgyPluginDir.startsWith(`${path.resolve(homeDir)}${path.sep}`)
    ? path.resolve(homeDir)
    : null;
  if (
    !checkAgentsDirForDrift(
      installedAgyPluginDir,
      '~/.gemini/config/plugins/crew-flashmob/agents',
      installedStopDir,
      warnings,
      redact
    )
  ) {
    clean = false;
  }
  const installedRules = checkRulesParityForDrift(
    installedAgyPluginDir,
    '~/.gemini/config/plugins/crew-flashmob/rules/AGENTS.md',
    installedStopDir,
    false,
    warnings,
    redact
  );
  if (!installedRules.clean) {
    clean = false;
  }

  // 4. Environment override requesting 4x custom agents mode.
  const rawMode = env && typeof env.CREW_ANTIGRAVITY_MODE === 'string'
    ? env.CREW_ANTIGRAVITY_MODE.trim().toLowerCase()
    : '';
  if (rawMode && ANTIGRAVITY_4X_MODE_VALUES.has(rawMode)) {
    clean = false;
    warnings.push({
      code: 'ANTIGRAVITY_4X_ENV_MODE',
      severity: 'error',
      location: 'env:CREW_ANTIGRAVITY_MODE',
      message: 'CREW_ANTIGRAVITY_MODE requests 4x custom agents mode; unset or set to skills for 1x billing',
    });
  }

  return clean;
}

function inspectDoctorTools({ env, platform, includeDefaultDirs, probeFoundry, enclaveMode, spawnFn, foundryTimeoutMs, warnings, crewConfigDir }) {
  const tools = {};
  let graphOwnerMod = null;
  const loadGraphOwner = () => {
    if (!graphOwnerMod) graphOwnerMod = require('./graph-owner');
    return graphOwnerMod;
  };
  for (const spec of DOCTOR_TOOLS) {
    const found = findExecutableOnPath(spec.binary, env, {
      platform,
      includeDefaultDirs: includeDefaultDirs === true,
    });
    const entry = {
      binary: spec.binary,
      category: spec.category,
      available: Boolean(found),
      required: spec.required,
    };
    if (spec.id === 'crew-graph' && found) {
      try {
        const go = loadGraphOwner();
        const ver = go.getCrewGraphVersion(found, { env, spawnFn });
        if (ver) {
          entry.version = ver;
          entry.minRecommendedVersion = go.MIN_CREW_GRAPH_VERSION;
          let cachedLatest = null;
          try {
            const cache = go.readToolVersionsCache({ env, crewConfigDir });
            const c = cache.tools && cache.tools['crew-graph'];
            if (c && typeof c.latestVersion === 'string') {
              cachedLatest = go.parseCrewGraphVersion(c.latestVersion);
            }
          } catch {
            // non-fatal
          }
          if (cachedLatest) entry.cachedLatestVersion = cachedLatest;
          const belowMin = go.compareSemver(ver, go.MIN_CREW_GRAPH_VERSION) < 0;
          const behindCache = Boolean(cachedLatest && go.compareSemver(ver, cachedLatest) < 0);
          entry.outdated = belowMin || behindCache;
          if (entry.outdated && Array.isArray(warnings)) {
            warnings.push({
              code: 'CREW_GRAPH_OUTDATED',
              severity: 'warn',
              location: 'crew-graph',
              message: `crew-graph v${ver} is outdated (min v${go.MIN_CREW_GRAPH_VERSION}${cachedLatest ? `, latest v${cachedLatest}` : ''}); run \`crew-flashmob graph upgrade\``,
            });
          }
        }
      } catch {
        // non-fatal
      }
    }
    if (spec.id === 'crew' && probeFoundry === true && (found || typeof spawnFn === 'function')) {
      const probe = probeCrewFoundry({
        env,
        enclave: enclaveMode,
        platform,
        includeDefaultDirs: includeDefaultDirs === true,
        spawnFn,
        timeoutMs: foundryTimeoutMs,
      });
      entry.foundryAvailable = probe.available;
      entry.builtinCount = probe.builtinCount;
    }
    tools[spec.id] = entry;
  }
  return tools;
}

function inspectGraphStatus({ resolvedCwd, nowMs, warnings, redact }) {
  const candidates = [
    { rel: '.crew/graph.json', full: path.join(resolvedCwd, '.crew', 'graph.json'), builder: 'crew-graph' },
    { rel: '.propellerhead-graph/graph.json', full: path.join(resolvedCwd, '.propellerhead-graph', 'graph.json'), builder: 'propeller-graph' },
    { rel: 'rustygraphify-out/graph.json', full: path.join(resolvedCwd, 'rustygraphify-out', 'graph.json'), builder: 'rustygraphify' },
  ];

  let relPath = '.crew/graph.json';
  let fullPath = path.join(resolvedCwd, '.crew', 'graph.json');
  let builder = 'crew-graph';

  try {
    let st = null;
    for (const cand of candidates) {
      assertNoAncestorSymlinks(cand.full, 'graph file', resolvedCwd);
      const candSt = assertNotSymlinkIfExists(cand.full, 'graph file');
      if (candSt) {
        relPath = cand.rel;
        fullPath = cand.full;
        builder = cand.builder;
        st = candSt;
        break;
      }
    }
    if (!st) {
      return {
        path: relPath,
        present: false,
        status: 'absent',
        bytes: null,
        ageSeconds: null,
        mtimeUtc: null,
        stale: false,
        reason: 'not-found',
      };
    }
    if (!st.isFile()) {
      warnings.push({
        code: 'GRAPH_INVALID',
        severity: 'error',
        location: relPath,
        message: `${relPath} must be a regular file`,
      });
      return {
        path: relPath,
        present: false,
        status: 'invalid',
        bytes: null,
        ageSeconds: null,
        mtimeUtc: null,
        stale: false,
        reason: 'not-regular-file',
      };
    }

    const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    const mtimeUtc = new Date(mtimeMs).toISOString();
    const ageSeconds = Math.max(0, Math.floor((nowMs - mtimeMs) / 1000));

    if (st.size === 0) {
      warnings.push({
        code: 'GRAPH_EMPTY',
        severity: 'warn',
        location: relPath,
        message: `${relPath} is empty; rebuild with ${builder}`,
      });
      return {
        path: relPath,
        present: true,
        status: 'invalid',
        bytes: 0,
        ageSeconds,
        mtimeUtc,
        stale: true,
        reason: 'empty-file',
      };
    }
    if (st.size > MAX_DOCTOR_GRAPH_BYTES) {
      warnings.push({
        code: 'GRAPH_OVERSIZED',
        severity: 'warn',
        location: relPath,
        message: `${relPath} exceeds ${MAX_DOCTOR_GRAPH_BYTES} byte cap; semantic-check will use fallback AST`,
      });
      return {
        path: relPath,
        present: true,
        status: 'oversized',
        bytes: st.size,
        ageSeconds,
        mtimeUtc,
        stale: false,
        reason: 'exceeds-8mib-cap',
      };
    }

    const stale = ageSeconds > DOCTOR_GRAPH_STALE_SECONDS;
    if (stale) {
      warnings.push({
        code: 'GRAPH_STALE',
        severity: 'warn',
        location: relPath,
        message: `${relPath} is older than 7 days; consider rebuilding with ${builder}`,
      });
    }

    return {
      path: relPath,
      present: true,
      status: stale ? 'stale' : 'ready',
      bytes: st.size,
      ageSeconds,
      mtimeUtc,
      stale,
      reason: null,
    };
  } catch (err) {
    const symlinkErr = isSymlinkError(err);
    warnings.push({
      code: symlinkErr ? 'GRAPH_SYMLINK_REJECTED' : 'GRAPH_CHECK_ERROR',
      severity: 'error',
      location: relPath,
      message: redact(err && err.message ? err.message : `Failed inspecting ${relPath}`),
    });
    return {
      path: relPath,
      present: false,
      status: symlinkErr ? 'symlink-rejected' : 'error',
      bytes: null,
      ageSeconds: null,
      mtimeUtc: null,
      stale: false,
      reason: symlinkErr ? 'symlink-rejected' : 'check-error',
    };
  }
}

function readSqliteHeaderNoFollow(filePath) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { isFile: false, size: 0, headerValid: false };
    }
    if (st.size === 0) {
      return { isFile: true, size: 0, headerValid: true };
    }
    if (st.size < SQLITE_HEADER_MAGIC.length) {
      return { isFile: true, size: st.size, headerValid: false };
    }
    const header = Buffer.alloc(SQLITE_HEADER_MAGIC.length);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    return {
      isFile: true,
      size: st.size,
      headerValid: bytesRead === SQLITE_HEADER_MAGIC.length && header.equals(SQLITE_HEADER_MAGIC),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function inspectTelemetryStatus({ resolvedCwd, homeDir, osHomeDir, env, sqlite3Available, warnings, redact }) {
  const nodeSqliteAvailable = isNodeSqliteAvailable();
  const backend = nodeSqliteAvailable ? 'node:sqlite' : sqlite3Available ? 'sqlite3' : 'none';

  const envOverride = env && typeof env.CREW_FLASHMOB_TELEMETRY_DB === 'string' && env.CREW_FLASHMOB_TELEMETRY_DB.trim()
    ? env.CREW_FLASHMOB_TELEMETRY_DB.trim()
    : null;

  let displayPath = '.local/wave-telemetry.sqlite';
  let rawPath = path.join(resolvedCwd, '.local', 'wave-telemetry.sqlite');
  let fullPath = rawPath;
  let stopDir = resolvedCwd;

  if (envOverride) {
    if (
      envOverride.includes('\0') ||
      /[\x00-\x1f\x7f]/.test(envOverride) ||
      envOverride.startsWith('-') ||
      envOverride === ':memory:' ||
      /^file:/i.test(envOverride)
    ) {
      warnings.push({
        code: 'TELEMETRY_DB_INVALID_ENV',
        severity: 'error',
        location: 'env:CREW_FLASHMOB_TELEMETRY_DB',
        message: 'CREW_FLASHMOB_TELEMETRY_DB must be a regular filesystem path',
      });
      return {
        path: '<env:CREW_FLASHMOB_TELEMETRY_DB>',
        present: false,
        status: 'invalid',
        bytes: null,
        mtimeUtc: null,
        backend,
        nodeSqliteAvailable,
        sqlite3CliAvailable: Boolean(sqlite3Available),
        reason: 'invalid-db-path',
      };
    }
    rawPath = path.isAbsolute(envOverride) ? envOverride : `${resolvedCwd}${path.sep}${envOverride}`;
    fullPath = path.isAbsolute(envOverride) ? path.resolve(envOverride) : path.resolve(resolvedCwd, envOverride);

    // Avoid leaking a username segment when cwd is a parent of HOME (e.g. cwd=<users-root>, db=<users-root>/<user>/...).
    const isInsideHomeWhileCwdIsAncestor = [homeDir, osHomeDir].some((h) => {
      if (typeof h !== 'string' || !h.trim()) return false;
      const normHome = path.resolve(h);
      return (
        normHome.startsWith(`${resolvedCwd}${path.sep}`) &&
        (fullPath === normHome || fullPath.startsWith(`${normHome}${path.sep}`))
      );
    });

    if (fullPath.startsWith(`${resolvedCwd}${path.sep}`) && !isInsideHomeWhileCwdIsAncestor) {
      const rel = path.relative(resolvedCwd, fullPath).split(path.sep).join('/');
      displayPath = rel.length <= 160 ? sanitizeShortString(rel, 160) : '<env:CREW_FLASHMOB_TELEMETRY_DB>';
    } else {
      displayPath = '<env:CREW_FLASHMOB_TELEMETRY_DB>';
      stopDir = null;
    }
  }

  if (backend === 'none') {
    warnings.push({
      code: 'TELEMETRY_NO_BACKEND',
      severity: 'warn',
      location: displayPath,
      message: 'Neither node:sqlite nor sqlite3 CLI is available for local wave telemetry',
    });
  }

  try {
    assertNoAncestorSymlinks(rawPath, 'telemetry database', stopDir);
    assertNoAncestorSymlinks(fullPath, 'telemetry database', stopDir);
    const st = assertNotSymlinkIfExists(fullPath, 'telemetry database');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      assertNotSymlinkIfExists(`${fullPath}${suffix}`, `telemetry sidecar (${suffix})`);
    }

    if (!st) {
      return {
        path: displayPath,
        present: false,
        status: 'uninitialized',
        bytes: null,
        mtimeUtc: null,
        backend,
        nodeSqliteAvailable,
        sqlite3CliAvailable: Boolean(sqlite3Available),
        reason: 'not-initialized',
      };
    }

    if (!st.isFile()) {
      warnings.push({
        code: 'TELEMETRY_DB_INVALID',
        severity: 'error',
        location: displayPath,
        message: `${displayPath} must be a regular file`,
      });
      return {
        path: displayPath,
        present: false,
        status: 'invalid',
        bytes: null,
        mtimeUtc: null,
        backend,
        nodeSqliteAvailable,
        sqlite3CliAvailable: Boolean(sqlite3Available),
        reason: 'not-regular-file',
      };
    }

    const headerCheck = readSqliteHeaderNoFollow(fullPath);
    const mtimeUtc = new Date(Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0).toISOString();

    if (!headerCheck.isFile || !headerCheck.headerValid) {
      warnings.push({
        code: 'TELEMETRY_DB_INVALID',
        severity: 'error',
        location: displayPath,
        message: `${displayPath} does not have a valid SQLite 3 header`,
      });
      return {
        path: displayPath,
        present: true,
        status: 'corrupt',
        bytes: headerCheck.size,
        mtimeUtc,
        backend,
        nodeSqliteAvailable,
        sqlite3CliAvailable: Boolean(sqlite3Available),
        reason: 'invalid-sqlite-header',
      };
    }

    if (headerCheck.size === 0) {
      warnings.push({
        code: 'TELEMETRY_DB_EMPTY',
        severity: 'warn',
        location: displayPath,
        message: `${displayPath} exists but is 0 bytes (uninitialized)`,
      });
      return {
        path: displayPath,
        present: true,
        status: 'empty',
        bytes: 0,
        mtimeUtc,
        backend,
        nodeSqliteAvailable,
        sqlite3CliAvailable: Boolean(sqlite3Available),
        reason: 'empty-file',
      };
    }

    return {
      path: displayPath,
      present: true,
      status: 'ready',
      bytes: headerCheck.size,
      mtimeUtc,
      backend,
      nodeSqliteAvailable,
      sqlite3CliAvailable: Boolean(sqlite3Available),
      reason: null,
    };
  } catch (err) {
    const symlinkErr = isSymlinkError(err);
    warnings.push({
      code: symlinkErr ? 'TELEMETRY_SYMLINK_REJECTED' : 'TELEMETRY_CHECK_ERROR',
      severity: 'error',
      location: displayPath,
      message: redact(err && err.message ? err.message : `Failed inspecting ${displayPath}`),
    });
    return {
      path: displayPath,
      present: false,
      status: symlinkErr ? 'symlink-rejected' : 'error',
      bytes: null,
      mtimeUtc: null,
      backend,
      nodeSqliteAvailable,
      sqlite3CliAvailable: Boolean(sqlite3Available),
      reason: symlinkErr ? 'symlink-rejected' : 'check-error',
    };
  }
}

function inspectOfflineDatasets({ env, crewConfigDir, warnings, redact }) {
  const datasetId = 'litellm-model-pricing';
  const result = loadVerifiedDatasetRaw(datasetId, { env, crewConfigDir });
  if (result.available && result.verified) {
    return {
      [datasetId]: {
        available: true,
        verified: true,
        status: 'verified',
        version: result.version,
        sha256: result.sha256,
        bytes: result.bytes,
        source: result.source,
        syncedAtUtc: result.syncedAtUtc,
        reason: null,
      },
    };
  }

  if (result.reason === 'not-installed') {
    return {
      [datasetId]: {
        available: false,
        verified: false,
        status: 'not-installed',
        version: null,
        sha256: null,
        bytes: null,
        source: null,
        syncedAtUtc: null,
        reason: 'not-installed',
      },
    };
  }

  // Emit canonical path-free diagnostic keyed off `result.reason` so pre-truncated
  // low-level fs errors can never leak fragments of long $HOME / $CREW_CONFIG_DIR prefixes.
  const reasonLabel = sanitizeShortString(result.reason || 'verification-failed', 48);
  const canonicalMessage =
    result.reason === 'symlink-rejected'
      ? `Refusing symlink while verifying offline dataset '${datasetId}' under $CREW_CONFIG_DIR/datasets/${datasetId}`
      : `Offline dataset '${datasetId}' failed verification (${reasonLabel}) under $CREW_CONFIG_DIR/datasets/${datasetId}`;

  warnings.push({
    code: result.reason === 'symlink-rejected' ? 'DATASET_SYMLINK_REJECTED' : 'DATASET_VERIFICATION_FAILED',
    severity: 'error',
    location: `$CREW_CONFIG_DIR/datasets/${datasetId}`,
    message: redact(canonicalMessage),
  });

  return {
    [datasetId]: {
      available: false,
      verified: false,
      status: result.reason === 'symlink-rejected' ? 'symlink-rejected' : 'failed',
      version: null,
      sha256: null,
      bytes: null,
      source: null,
      syncedAtUtc: null,
      reason: result.reason || 'verification-failed',
    },
  };
}

function compareDoctorWarnings(a, b) {
  const sevA = WARNING_SEVERITY_RANK[a.severity] ?? 9;
  const sevB = WARNING_SEVERITY_RANK[b.severity] ?? 9;
  if (sevA !== sevB) return sevA - sevB;
  const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
  if (codeCmp !== 0) return codeCmp;
  const locCmp = String(a.location || '').localeCompare(String(b.location || ''));
  if (locCmp !== 0) return locCmp;
  return String(a.message || '').localeCompare(String(b.message || ''));
}

function capDoctorReport(report, maxBytes = MAX_DOCTOR_OUTPUT_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_DOCTOR_OUTPUT_BYTES;
  const sortedWarnings = Array.isArray(report.warnings)
    ? [...report.warnings].sort(compareDoctorWarnings)
    : [];

  const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= limit;

  const base = {
    ...report,
    warnings: sortedWarnings,
    truncated: false,
    omittedCount: 0,
  };
  if (fits(base)) return base;

  let lo = 0;
  let hi = sortedWarnings.length;
  let best = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = {
      ...report,
      warnings: sortedWarnings.slice(0, mid),
      truncated: true,
      omittedCount: sortedWarnings.length - mid,
    };
    if (fits(cand)) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;

  const emptyWarnings = {
    ...report,
    warnings: [],
    truncated: true,
    omittedCount: sortedWarnings.length,
  };
  if (fits(emptyWarnings)) return emptyWarnings;

  // Stage 2: compact non-warning fields if hostile paths or small custom maxBytes overflow the skeleton.
  const compactTelemetry = report.telemetry
    ? {
        path: sanitizeShortString(report.telemetry.path || '.local/wave-telemetry.sqlite', 48),
        present: Boolean(report.telemetry.present),
        status: report.telemetry.status,
        backend: report.telemetry.backend,
      }
    : null;
  const compactTools = {};
  if (report.tools && typeof report.tools === 'object') {
    for (const [k, v] of Object.entries(report.tools)) {
      compactTools[k] = Boolean(v && v.available);
    }
  }
  const compactHarnessOpt =
    report.harnessOptimizations && typeof report.harnessOptimizations === 'object'
      ? {
          detectedCount: Number(report.harnessOptimizations.detectedCount || 0),
          optimizedCount: Number(report.harnessOptimizations.optimizedCount || 0),
          missingCount: Array.isArray(report.harnessOptimizations.missingHighValue)
            ? report.harnessOptimizations.missingHighValue.length
            : 0,
        }
      : null;
  const compactStage = {
    schemaVersion: report.schemaVersion || SCHEMA_VERSION,
    ok: Boolean(report.ok),
    enclaveMode: Boolean(report.enclaveMode),
    harness: report.harness ? { host: report.harness.host, source: report.harness.source } : null,
    antigravity1xClean: Boolean(report.antigravity1xClean),
    ...(compactHarnessOpt ? { harnessOptimizations: compactHarnessOpt } : {}),
    tools: compactTools,
    graph: report.graph ? { status: report.graph.status, present: Boolean(report.graph.present) } : null,
    telemetry: compactTelemetry,
    datasets: {},
    warnings: [],
    truncated: true,
    omittedCount: sortedWarnings.length,
  };
  if (fits(compactStage)) return compactStage;

  return {
    schemaVersion: report.schemaVersion || SCHEMA_VERSION,
    ok: Boolean(report.ok),
    enclaveMode: Boolean(report.enclaveMode),
    antigravity1xClean: Boolean(report.antigravity1xClean),
    warnings: [],
    truncated: true,
    omittedCount: sortedWarnings.length,
  };
}

const HARNESS_OPTIMIZE_FIX_COMMAND = 'node scripts/install-all.js --optimize-harnesses';

function loadHarnessOptimizerInspector() {
  try {
    const mod = require('../scripts/optimize-harnesses');
    if (mod && typeof mod.inspectHarnessOptimizations === 'function') {
      return mod.inspectHarnessOptimizations;
    }
  } catch {
    // Standalone plugin bundle without scripts/optimize-harnesses.js
  }
  return null;
}

function inspectDoctorHarnessOptimizations({ env, homeDir, platform, warnings, redact }) {
  const fallback = {
    available: false,
    detectedCount: 0,
    optimizedCount: 0,
    detectedHarnesses: [],
    optimizedHarnesses: [],
    missingHighValue: [],
    fixCommand: null,
  };

  const inspectFn = loadHarnessOptimizerInspector();
  if (!inspectFn) {
    return fallback;
  }

  let inspected;
  try {
    inspected = inspectFn({
      env,
      home: homeDir,
      ...(typeof platform === 'string' && platform ? { platform } : {}),
    });
  } catch (err) {
    const symlinkErr = isSymlinkError(err);
    warnings.push({
      code: symlinkErr ? 'HARNESS_OPTIMIZATION_SYMLINK_REJECTED' : 'HARNESS_OPTIMIZATION_CHECK_ERROR',
      severity: symlinkErr ? 'error' : 'warn',
      location: 'harnesses',
      message: symlinkErr
        ? 'Refusing symlink while inspecting harness optimization configs'
        : redact(err && err.message ? err.message : 'Failed inspecting harness optimizations', 160),
    });
    return {
      ...fallback,
      status: symlinkErr ? 'symlink-rejected' : 'error',
    };
  }

  const detectedHarnesses = Array.isArray(inspected && inspected.detectedHarnesses)
    ? inspected.detectedHarnesses.map((id) => sanitizeShortString(id, 32)).filter(Boolean)
    : [];
  const optimizedHarnesses = Array.isArray(inspected && inspected.optimizedHarnesses)
    ? inspected.optimizedHarnesses.map((id) => sanitizeShortString(id, 32)).filter(Boolean)
    : [];
  const missingHighValue = Array.isArray(inspected && inspected.missingHighValue)
    ? inspected.missingHighValue
        .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string' && entry.id.trim())
        .map((entry) => ({
          id: sanitizeShortString(entry.id, 32),
          missing: Array.isArray(entry.missing)
            ? entry.missing.map((m) => sanitizeShortString(m, 32)).filter(Boolean).slice(0, 6)
            : [],
        }))
    : [];

  const detectedCount = Number.isInteger(inspected && inspected.detectedCount)
    ? inspected.detectedCount
    : detectedHarnesses.length;
  const optimizedCount = Number.isInteger(inspected && inspected.optimizedCount)
    ? inspected.optimizedCount
    : optimizedHarnesses.length;
  const fixCommand = missingHighValue.length > 0 ? HARNESS_OPTIMIZE_FIX_COMMAND : null;

  if (missingHighValue.length > 0) {
    const gapIds = missingHighValue.map((entry) => entry.id).join(', ');
    warnings.push({
      code: 'HARNESS_OPTIMIZATIONS_AVAILABLE',
      severity: 'warn',
      location: 'harnesses',
      message: `${missingHighValue.length} of ${detectedCount} detected harness(es) missing high-value optimizations (${gapIds}); run: ${HARNESS_OPTIMIZE_FIX_COMMAND}`,
    });
  }

  return {
    available: true,
    detectedCount,
    optimizedCount,
    detectedHarnesses,
    optimizedHarnesses,
    missingHighValue,
    fixCommand,
  };
}

/**
 * Run a sub-second, strictly read-only, zero-network-I/O readiness check for
 * CrewFlashMob covering:
 * - Runtime harness detection & Antigravity 1x quota-drift (`agents/` + `rules/AGENTS.md` parity)
 * - Local CLI tool presence on PATH (`rustygraphify`, `st`/`sloptimize`, `jq`, `sqlite3`, `crew`)
 * - `rustygraphify-out/graph.json` presence/size/age
 * - `.local/wave-telemetry.sqlite` status & backend availability
 * - `$CREW_CONFIG_DIR/datasets/litellm-model-pricing` offline SHA-256 readiness
 *
 * Emits compact structured JSON strictly `<= 8192` UTF-8 bytes with zero
 * user-home path leaks.
 */
function runDoctor(options = {}) {
  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  const enclaveMode = isEnclaveMode({ env, enclave: options.enclave });
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxBytes =
    options && options.maxBytes !== undefined ? options.maxBytes : MAX_DOCTOR_OUTPUT_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 512 || maxBytes > MAX_DOCTOR_OUTPUT_BYTES) {
    throw new Error(`Invalid maxBytes: expected integer between 512 and ${MAX_DOCTOR_OUTPUT_BYTES}`);
  }

  const hasExplicitCwd = options && options.cwd !== undefined && options.cwd !== null;
  const rawCwd = hasExplicitCwd ? options.cwd : process.cwd();
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0')) {
    throw new Error('Invalid cwd path');
  }
  const trimmedCwd = rawCwd.trim();
  if (hasExplicitCwd) {
    assertNoAncestorSymlinks(trimmedCwd, 'working directory');
  }
  const resolvedCwd = path.resolve(trimmedCwd);

  const pluginRoot =
    typeof options.pluginRoot === 'string' && options.pluginRoot.trim()
      ? path.resolve(options.pluginRoot.trim())
      : path.resolve(__dirname, '..');

  const homeDir = getHomeDir(env);
  let osHomeDir = '';
  try {
    osHomeDir = os.homedir();
  } catch {
    osHomeDir = '';
  }
  let userInfoHomeDir = '';
  try {
    userInfoHomeDir = os.userInfo().homedir || '';
  } catch {
    userInfoHomeDir = '';
  }

  const installedAgyPluginDir =
    typeof options.antigravityPluginDir === 'string' && options.antigravityPluginDir.trim()
      ? path.resolve(options.antigravityPluginDir.trim())
      : path.join(homeDir, '.gemini', 'config', 'plugins', 'crew-flashmob');

  let resolvedCrewConfigDir = '';
  try {
    resolvedCrewConfigDir =
      typeof options.crewConfigDir === 'string' && options.crewConfigDir.trim()
        ? path.resolve(options.crewConfigDir.trim())
        : resolveCrewConfigDir(env);
  } catch {
    resolvedCrewConfigDir = '';
  }

  const redact = buildDoctorPathRedactor([
    [installedAgyPluginDir, '~/.gemini/config/plugins/crew-flashmob'],
    [resolvedCrewConfigDir, '$CREW_CONFIG_DIR'],
    [resolvedCwd, '<cwd>'],
    [pluginRoot, '<plugin-root>'],
    [homeDir, '~'],
    [osHomeDir, '~'],
    [userInfoHomeDir, '~'],
  ], options.platform || process.platform);

  const warnings = [];

  let harness;
  try {
    harness = detectRuntimeHarness(env, null);
  } catch (err) {
    warnings.push({
      code: 'INVALID_CREW_HARNESS',
      severity: 'error',
      location: 'env:CREW_HARNESS',
      message: redact(err && err.message ? err.message : 'Invalid CREW_HARNESS value'),
    });
    harness = {
      host: null,
      source: 'invalid:CREW_HARNESS',
      provider: null,
      billingGuard: null,
      writerSpawn: null,
      verifierSpawn: null,
      readOnlyTier: null,
    };
  }

  const antigravity1xClean = inspectAntigravity1x({
    resolvedCwd,
    pluginRoot,
    installedAgyPluginDir,
    homeDir,
    env,
    warnings,
    redact,
  });

  const tools = inspectDoctorTools({
    env,
    platform: options.platform,
    includeDefaultDirs: options.includeDefaultDirs === true,
    probeFoundry: options.probeFoundry === true,
    enclaveMode,
    spawnFn: options.spawnFn,
    foundryTimeoutMs: options.foundryTimeoutMs,
    warnings,
    crewConfigDir: options.crewConfigDir,
  });

  // Check for orphaned legacy `<!-- crew-graph-nav:start -->` block and Claude Code 2.1.356+
  // `CLAUDE_CONFIG_DIR` isolation drift (missing `@~/.claude/CLAUDE.md`, duplicate bridge,
  // unsynced `~/.claude/rules/`, or missing persona plugins in secondary profiles).
  const claudeProfileIsolation = inspectClaudeConfigDirIsolation({
    homeDir,
    env,
    warnings,
    redact,
  });

  const graph = inspectGraphStatus({
    resolvedCwd,
    nowMs,
    warnings,
    redact,
  });

  const telemetry = inspectTelemetryStatus({
    resolvedCwd,
    homeDir,
    osHomeDir,
    env,
    sqlite3Available: Boolean(tools.sqlite3 && tools.sqlite3.available),
    warnings,
    redact,
  });

  const datasets = inspectOfflineDatasets({
    env,
    crewConfigDir: options.crewConfigDir,
    warnings,
    redact,
  });

  const claudeStandby = inspectClaudeStandbyEagerLoad({
    homeDir,
    env,
    warnings,
    redact,
  });
  if (claudeProfileIsolation && claudeProfileIsolation.nonDefaultConfigDir) {
    claudeStandby.profileIsolation = claudeProfileIsolation;
  }

  const harnessOptimizations = inspectDoctorHarnessOptimizations({
    env,
    homeDir,
    platform: options.platform,
    warnings,
    redact,
  });

  let hostCapabilities = null;
  try {
    const { inspectHostModelHealth } = require('./host-capabilities');
    const codexHealth = inspectHostModelHealth({
      host: 'codex',
      env,
      home: homeDir,
      cwd: resolvedCwd,
      trustedWorkspace: options.trustedWorkspace,
      capabilitiesLoader: options.capabilitiesLoader,
    });
    if (codexHealth && (codexHealth.catalogAvailable || (codexHealth.effectiveConfig && codexHealth.effectiveConfig.userConfigExists))) {
      for (const w of codexHealth.warnings || []) {
        warnings.push({
          code: sanitizeShortString(w.code || 'CODEX_MODEL_WARNING', 48),
          severity: w.severity === 'error' ? 'error' : 'warn',
          location: redact(w.location || '~/.codex/config.toml'),
          message: redact(w.message || 'Stale Codex model configuration detected'),
        });
      }
      hostCapabilities = {
        codex: {
          ok: codexHealth.ok === null ? null : Boolean(codexHealth.ok),
          status: codexHealth.status || (codexHealth.ok === null ? 'unknown' : codexHealth.ok ? 'ok' : 'unhealthy'),
          catalogAvailable: Boolean(codexHealth.catalogAvailable),
          visibleModelCount: Number(codexHealth.visibleModelCount || 0),
          staleModels: (codexHealth.staleModels || []).slice(0, 6).map((s) => ({
            keyPath: sanitizeShortString(s.keyPath, 64),
            model: sanitizeShortString(s.model, 64),
            reason: sanitizeShortString(s.reason, 48),
            suggestedAlternatives: Array.isArray(s.suggestedAlternatives)
              ? s.suggestedAlternatives.slice(0, 3).map((m) => sanitizeShortString(m, 48))
              : [],
          })),
          invalidEfforts: (codexHealth.invalidEfforts || []).slice(0, 4).map((e) => ({
            keyPath: sanitizeShortString(e.keyPath, 64),
            model: sanitizeShortString(e.model, 64),
            effort: sanitizeShortString(e.effort, 32),
          })),
          workspaceOverrideIgnored: Boolean(
            codexHealth.effectiveConfig &&
              codexHealth.effectiveConfig.workspaceConfigExists &&
              !codexHealth.effectiveConfig.workspaceOverrideApplied
          ),
          hostLimits: codexHealth.hostLimits || null,
        },
      };
    }
  } catch (err) {
    if (isSymlinkError(err)) {
      warnings.push({
        code: 'HOST_CAPABILITIES_SYMLINK_REJECTED',
        severity: 'error',
        location: '~/.codex/config.toml',
        message: 'Refusing symlink while inspecting Codex host capabilities',
      });
    }
  }

  let microSpark = null;
  try {
    const { summarizeMicroSparkStatus } = require('./brainstorm');
    const sparkDoctorEnv = resolvedCrewConfigDir
      ? { ...env, CREW_CONFIG_DIR: resolvedCrewConfigDir }
      : env;
    const ms = summarizeMicroSparkStatus(sparkDoctorEnv);
    microSpark = {
      enabled: ms.enabled,
      defaultMode: ms.defaultMode,
      standaloneEnabled: ms.standaloneEnabled,
      defaultLensMode: ms.defaultLensMode,
      disabledPersonas: ms.disabledPersonas,
    };
  } catch (err) {
    microSpark = null;
    if (isSymlinkError(err)) {
      warnings.push({
        code: 'MICROSPARK_SYMLINK_REJECTED',
        severity: 'error',
        location: '$CREW_CONFIG_DIR/microspark.json',
        message: 'Refusing symlink while inspecting Micro-Spark configuration',
      });
    }
  }

  const hasErrorWarning = warnings.some((w) => w.severity === 'error');
  const ok = Boolean(antigravity1xClean && !hasErrorWarning);

  return capDoctorReport(
    {
      schemaVersion: SCHEMA_VERSION,
      ok,
      enclaveMode,
      harness,
      antigravity1xClean,
      claudeStandby,
      harnessOptimizations,
      ...(hostCapabilities ? { hostCapabilities } : {}),
      ...(microSpark ? { microSpark } : {}),
      tools,
      graph,
      telemetry,
      datasets,
      warnings,
    },
    maxBytes
  );
}

const SKILL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PLUGIN_DIR_SEGMENT_RE = /^[a-zA-Z0-9@][a-zA-Z0-9._@-]{0,127}$/;
const SEMVER_PREFIX_RE = /^[vV]?(\d{1,10})\.(\d{1,10})(?:\.(\d{1,10}))?(?:(-[A-Za-z0-9._-]{1,64}))?$/;
const MAX_PLUGIN_DIR_ENTRIES = 512;

const OFFICIAL_PERSONA_IDS = Object.freeze(Object.keys(OFFICIAL_HANDLES));
const OFFICIAL_PERSONA_SET = Object.freeze(new Set(OFFICIAL_PERSONA_IDS));
const COORDINATOR_SKILL_SLUGS = Object.freeze(
  new Set(['crew', 'crew-plan', 'crew-flashmob', 'crew-mob', 'crew-brainstorm', 'crew-teams'])
);
const PLUGIN_ROOT_MARKER_FILES = Object.freeze([
  path.join('.claude-plugin', 'plugin.json'),
  'plugin.json',
  'crew-persona.json',
]);
const HOST_SKILL_SEARCH_ORDER = Object.freeze([
  'claude',
  'antigravity',
  'gemini',
  'codex',
  'cursor',
  'grok',
  'copilot',
  'pi',
  'opencode',
]);
const CLAUDE_RESERVED_PLUGIN_SUBDIRS = Object.freeze(new Set(['cache', 'marketplaces']));
const HOME_HARNESS_MARKER_DIRS = Object.freeze([
  '.claude',
  '.gemini',
  '.codex',
  '.cursor',
  '.grok',
  '.copilot',
  '.pi',
  '.config',
]);

function asciiCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function parseSemverKey(raw) {
  if (typeof raw !== 'string') return null;
  const m = SEMVER_PREFIX_RE.exec(raw);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: m[3] !== undefined ? Number.parseInt(m[3], 10) : 0,
    prerelease: m[4] || '',
  };
}

function comparePluginVersionsDesc(a, b) {
  const sa = parseSemverKey(a);
  const sb = parseSemverKey(b);
  if (sa && sb) {
    if (sa.major !== sb.major) return sb.major - sa.major;
    if (sa.minor !== sb.minor) return sb.minor - sa.minor;
    if (sa.patch !== sb.patch) return sb.patch - sa.patch;
    if (sa.prerelease !== sb.prerelease) {
      if (!sa.prerelease) return -1;
      if (!sb.prerelease) return 1;
      return asciiCompare(sb.prerelease, sa.prerelease);
    }
  } else if (sa && !sb) {
    return -1;
  } else if (!sa && sb) {
    return 1;
  }
  return asciiCompare(b, a);
}

function derivePersonaCandidates(skillName) {
  const lower = skillName.toLowerCase();
  const candidates = [];
  const pushUnique = (id) => {
    if (id && !candidates.includes(id)) {
      candidates.push(id);
    }
  };

  if (COORDINATOR_SKILL_SLUGS.has(lower) || lower.startsWith('crew-')) {
    pushUnique('crew-flashmob');
  }

  for (const personaId of OFFICIAL_PERSONA_IDS) {
    if (lower === personaId || lower.startsWith(`${personaId}-`)) {
      pushUnique(personaId);
    }
  }

  pushUnique(skillName);
  if (lower !== skillName) {
    pushUnique(lower);
  }

  const parts = lower.split('-').filter(Boolean);
  for (let len = parts.length - 1; len >= 1; len -= 1) {
    pushUnique(parts.slice(0, len).join('-'));
  }

  return candidates;
}

function verifyRegularSkillFile(candidatePath, stopDir = null) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
    return null;
  }
  try {
    const resolved = path.resolve(candidatePath);
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    assertNoAncestorSymlinks(candidatePath, 'persona SKILL.md', stopDir);
    if (resolved !== candidatePath) {
      assertNoAncestorSymlinks(resolved, 'persona SKILL.md', stopDir);
    }
    const verifySt = fs.lstatSync(resolved);
    if (verifySt.isSymbolicLink() || !verifySt.isFile()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

function readSafeDirNames(dirPath, stopDir = null) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) {
    return [];
  }
  try {
    const resolved = path.resolve(dirPath);
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return [];
    }
    assertNoAncestorSymlinks(dirPath, 'persona plugin directory', stopDir);
    if (resolved !== dirPath) {
      assertNoAncestorSymlinks(resolved, 'persona plugin directory', stopDir);
    }
    const entries = fs.readdirSync(resolved);
    const safe = [];
    for (let i = 0; i < entries.length && safe.length < MAX_PLUGIN_DIR_ENTRIES; i += 1) {
      const name = entries[i];
      if (validateSafeSegment(name, PLUGIN_DIR_SEGMENT_RE)) {
        safe.push(name);
      }
    }
    safe.sort(asciiCompare);
    return safe;
  } catch {
    return [];
  }
}

function probeSkillsRoot(skillsDir, skillName, stopDir = null) {
  return verifyRegularSkillFile(path.join(skillsDir, skillName, 'SKILL.md'), stopDir);
}

function probeDirectPluginsRoot(pluginsDir, skillName, personaCandidates, probeOpts = {}, stopDir = null) {
  const excluded = probeOpts.excludedSubdirs || null;
  const grokLocalSuffix = probeOpts.grokLocalSuffix === true;
  const checkedFolders = new Set();

  for (const persona of personaCandidates) {
    const folderNames = grokLocalSuffix ? [`${persona}-local`, persona] : [persona];
    for (const folder of folderNames) {
      if (excluded && excluded.has(folder)) continue;
      if (checkedFolders.has(folder)) continue;
      checkedFolders.add(folder);
      const found = verifyRegularSkillFile(
        path.join(pluginsDir, folder, 'skills', skillName, 'SKILL.md'),
        stopDir
      );
      if (found) return found;
    }
  }

  const children = readSafeDirNames(pluginsDir, stopDir);
  for (const folder of children) {
    if (excluded && excluded.has(folder)) continue;
    if (checkedFolders.has(folder)) continue;
    const found = verifyRegularSkillFile(
      path.join(pluginsDir, folder, 'skills', skillName, 'SKILL.md'),
      stopDir
    );
    if (found) return found;
  }

  return null;
}

function probeVersionedCacheRoot(cacheDir, skillName, personaCandidates, stopDir = null) {
  const marketplaces = readSafeDirNames(cacheDir, stopDir);
  if (marketplaces.length === 0) return null;

  const checkedPersonaSet = new Set(personaCandidates);
  for (const persona of personaCandidates) {
    const orderedMarketplaces = [...marketplaces].sort((a, b) => {
      const aSelf = a === persona ? 0 : a === 'crew-flashmob' ? 1 : 2;
      const bSelf = b === persona ? 0 : b === 'crew-flashmob' ? 1 : 2;
      if (aSelf !== bSelf) return aSelf - bSelf;
      return asciiCompare(a, b);
    });

    for (const mkt of orderedMarketplaces) {
      const personaDir = path.join(cacheDir, mkt, persona);
      const versions = readSafeDirNames(personaDir, stopDir).sort(comparePluginVersionsDesc);
      for (const ver of versions) {
        const found = verifyRegularSkillFile(
          path.join(personaDir, ver, 'skills', skillName, 'SKILL.md'),
          stopDir
        );
        if (found) return found;
      }
    }
  }

  for (const mkt of marketplaces) {
    const mktDir = path.join(cacheDir, mkt);
    const pluginEntries = readSafeDirNames(mktDir, stopDir);
    for (const pluginName of pluginEntries) {
      if (checkedPersonaSet.has(pluginName)) continue;
      const personaDir = path.join(mktDir, pluginName);
      const versions = readSafeDirNames(personaDir, stopDir).sort(comparePluginVersionsDesc);
      for (const ver of versions) {
        const found = verifyRegularSkillFile(
          path.join(personaDir, ver, 'skills', skillName, 'SKILL.md'),
          stopDir
        );
        if (found) return found;
      }
    }
  }

  return null;
}

function resolveEnvDirIfValid(env, key, fallbackPath, allowOverride = true) {
  if (!allowOverride || !env || typeof env[key] !== 'string') {
    return fallbackPath;
  }
  const trimmed = env[key].trim();
  if (!trimmed || trimmed.includes('\0')) {
    return fallbackPath;
  }
  return path.resolve(trimmed);
}

function buildOrderedSkillHosts(primaryHost) {
  const order = [];
  const pushHost = (h) => {
    if (h && !order.includes(h)) {
      order.push(h);
    }
  };

  if (primaryHost === 'antigravity') {
    pushHost('antigravity');
    pushHost('gemini');
  } else if (primaryHost === 'gemini') {
    pushHost('gemini');
    pushHost('antigravity');
  } else if (HOST_SKILL_SEARCH_ORDER.includes(primaryHost)) {
    pushHost(primaryHost);
  }

  for (const h of HOST_SKILL_SEARCH_ORDER) {
    pushHost(h);
  }
  return order;
}

function resolveOuterCrewHomeRoot(resolvedHome, stopDir = null) {
  if (typeof resolvedHome !== 'string' || !resolvedHome) return null;
  const profileBase = path.basename(resolvedHome);
  if (!validateSafeSegment(profileBase, PLUGIN_DIR_SEGMENT_RE)) return null;
  const crewHomesDir = path.dirname(resolvedHome);
  if (path.basename(crewHomesDir) !== '.crew-homes') return null;
  const outerHome = path.dirname(crewHomesDir);
  const fsRoot = path.parse(outerHome).root;
  if (!outerHome || outerHome === crewHomesDir || outerHome === fsRoot) return null;
  if (stopDir) {
    const resolvedStop = path.resolve(stopDir);
    if (outerHome !== resolvedStop && !outerHome.startsWith(resolvedStop + path.sep)) {
      return null;
    }
  }
  try {
    assertNoAncestorSymlinks(crewHomesDir, 'crew-homes directory', stopDir);
    const crewHomesStat = fs.lstatSync(crewHomesDir);
    if (crewHomesStat.isSymbolicLink() || !crewHomesStat.isDirectory()) return null;
    const outerStat = fs.lstatSync(outerHome);
    if (outerStat.isSymbolicLink() || !outerStat.isDirectory()) return null;
    return outerHome;
  } catch {
    return null;
  }
}

function appendHostSkillProbesForRoot(probes, seenProbeKeys, rootHome, orderedHosts, env, allowEnvOverrides) {
  const claudeRoot = resolveEnvDirIfValid(
    env,
    'CLAUDE_CONFIG_DIR',
    path.join(rootHome, '.claude'),
    allowEnvOverrides
  );
  const geminiRoot = path.join(rootHome, '.gemini');
  const codexRoot = resolveEnvDirIfValid(
    env,
    'CODEX_HOME',
    path.join(rootHome, '.codex'),
    allowEnvOverrides
  );
  const cursorRoot = path.join(rootHome, '.cursor');
  const grokRoot = path.join(rootHome, '.grok');
  const copilotRoot = resolveEnvDirIfValid(
    env,
    'COPILOT_HOME',
    path.join(rootHome, '.copilot'),
    allowEnvOverrides
  );
  const xdgConfigBase = resolveEnvDirIfValid(
    env,
    'XDG_CONFIG_HOME',
    path.join(rootHome, '.config'),
    allowEnvOverrides
  );
  const openCodeRoot = path.join(xdgConfigBase, 'opencode');

  const pushProbe = (probe) => {
    const resolvedDir = path.resolve(probe.dir);
    const key = `${probe.kind}:${probe.grokLocalSuffix ? 'grok:' : ''}${probe.excludedSubdirs ? 'excl:' : ''}${resolvedDir}`;
    if (seenProbeKeys.has(key)) return;
    seenProbeKeys.add(key);
    probes.push({ ...probe, dir: resolvedDir });
  };

  for (const h of orderedHosts) {
    if (h === 'claude') {
      const defaultClaudeRoot = path.join(rootHome, '.claude');
      const claudeRootsToProbe = claudeRoot !== defaultClaudeRoot
        ? [claudeRoot, defaultClaudeRoot]
        : [claudeRoot];
      for (const cRoot of claudeRootsToProbe) {
        pushProbe({ kind: 'cache', dir: path.join(cRoot, 'plugins', 'cache') });
        pushProbe({
          kind: 'plugins',
          dir: path.join(cRoot, 'plugins'),
          excludedSubdirs: CLAUDE_RESERVED_PLUGIN_SUBDIRS,
        });
        pushProbe({ kind: 'plugins', dir: path.join(cRoot, 'plugins', 'marketplaces') });
        pushProbe({ kind: 'skills', dir: path.join(cRoot, 'skills') });
      }
    } else if (h === 'antigravity') {
      pushProbe({ kind: 'plugins', dir: path.join(geminiRoot, 'config', 'plugins') });
      pushProbe({ kind: 'skills', dir: path.join(geminiRoot, 'skills') });
      pushProbe({ kind: 'plugins', dir: path.join(geminiRoot, 'extensions') });
    } else if (h === 'gemini') {
      pushProbe({ kind: 'plugins', dir: path.join(geminiRoot, 'config', 'plugins') });
      pushProbe({ kind: 'plugins', dir: path.join(geminiRoot, 'extensions') });
      pushProbe({ kind: 'skills', dir: path.join(geminiRoot, 'skills') });
    } else if (h === 'codex') {
      pushProbe({ kind: 'skills', dir: path.join(codexRoot, 'skills') });
      pushProbe({ kind: 'cache', dir: path.join(codexRoot, 'plugins', 'cache') });
      pushProbe({
        kind: 'plugins',
        dir: path.join(codexRoot, 'plugins'),
        excludedSubdirs: CLAUDE_RESERVED_PLUGIN_SUBDIRS,
      });
    } else if (h === 'cursor') {
      pushProbe({ kind: 'plugins', dir: path.join(cursorRoot, 'plugins') });
      pushProbe({ kind: 'skills', dir: path.join(cursorRoot, 'skills') });
    } else if (h === 'grok') {
      pushProbe({ kind: 'plugins', dir: path.join(grokRoot, 'plugins') });
      pushProbe({
        kind: 'plugins',
        dir: path.join(grokRoot, 'installed-plugins'),
        grokLocalSuffix: true,
      });
      pushProbe({ kind: 'skills', dir: path.join(grokRoot, 'skills') });
    } else if (h === 'copilot') {
      pushProbe({ kind: 'plugins', dir: path.join(copilotRoot, 'plugins') });
      pushProbe({ kind: 'skills', dir: path.join(copilotRoot, 'skills') });
    } else if (h === 'pi') {
      pushProbe({ kind: 'skills', dir: path.join(rootHome, '.pi', 'agent', 'skills') });
    } else if (h === 'opencode') {
      pushProbe({ kind: 'skills', dir: path.join(openCodeRoot, 'skills') });
    }
  }
}

function hasHomeHarnessMarker(dirPath) {
  for (const marker of HOME_HARNESS_MARKER_DIRS) {
    try {
      const st = fs.lstatSync(path.join(dirPath, marker));
      if (!st.isSymbolicLink() && st.isDirectory()) return true;
    } catch {
      // marker absent
    }
  }
  return false;
}

/**
 * Resolve installed persona `SKILL.md` paths on disk in host-prioritized order
 * across Claude Code, Antigravity / Gemini, Codex, Cursor, Grok, Copilot, Pi,
 * and OpenCode plugin directories without hardcoding any username.
 *
 * Verifies every candidate with `assertNoAncestorSymlinks` + `fs.lstatSync`
 * regular-file checks (rejecting symlinks and directories) and returns a
 * deterministic `{ [skillName]: resolvedAbsolutePath }` map omitting any skill
 * not found on disk.
 */
function resolvePersonaSkillPaths(env = process.env, host = 'claude', skills = [], options = {}) {
  let rawEnv = env;
  let rawHost = host;
  let rawSkills = skills;
  let rawOptions = options;

  if (
    arguments.length === 1 &&
    isPlainObject(env) &&
    (Array.isArray(env.skills) || Array.isArray(env.extraSearchRoots)) &&
    env.HOME === undefined &&
    env.USERPROFILE === undefined
  ) {
    rawEnv = env.env !== undefined ? env.env : process.env;
    rawHost = env.host !== undefined ? env.host : 'claude';
    rawSkills = env.skills !== undefined ? env.skills : [];
    rawOptions = env;
  }

  const safeEnv = isPlainObject(rawEnv) ? rawEnv : process.env;
  const safeOpts = Array.isArray(rawOptions)
    ? { extraSearchRoots: rawOptions }
    : isPlainObject(rawOptions)
      ? rawOptions
      : {};
  const stopDir = typeof safeOpts.stopDir === 'string' && safeOpts.stopDir.trim()
    ? path.resolve(safeOpts.stopDir.trim())
    : null;

  let skillIter = [];
  if (Array.isArray(rawSkills)) {
    skillIter = rawSkills;
  } else if (typeof rawSkills === 'string') {
    skillIter = [rawSkills];
  } else if (rawSkills && typeof rawSkills[Symbol.iterator] === 'function') {
    skillIter = [...rawSkills];
  }

  const normalizedSkills = [];
  const seenSkills = new Set();
  for (const item of skillIter) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!validateSafeSegment(trimmed, SKILL_SLUG_RE)) continue;
    if (seenSkills.has(trimmed)) continue;
    seenSkills.add(trimmed);
    normalizedSkills.push(trimmed);
  }
  normalizedSkills.sort(asciiCompare);

  if (normalizedSkills.length === 0) {
    return {};
  }

  let primaryHost = typeof rawHost === 'string' && rawHost.trim()
    ? rawHost.trim().toLowerCase()
    : 'auto';
  if (primaryHost === 'auto') {
    try {
      const detected = detectRuntimeHarness(safeEnv, null);
      primaryHost = detected && detected.host ? detected.host : 'claude';
    } catch {
      primaryHost = 'claude';
    }
  }
  const orderedHosts = buildOrderedSkillHosts(primaryHost);

  const probes = [];
  const seenProbeKeys = new Set();
  const pushExtraProbe = (probe) => {
    const resolvedDir = path.resolve(probe.dir);
    const key = `${probe.kind}:${probe.grokLocalSuffix ? 'grok:' : ''}${probe.excludedSubdirs ? 'excl:' : ''}${resolvedDir}`;
    if (seenProbeKeys.has(key)) return;
    seenProbeKeys.add(key);
    probes.push({ ...probe, dir: resolvedDir });
  };

  const extraRoots = Array.isArray(safeOpts.extraSearchRoots) ? safeOpts.extraSearchRoots : [];
  for (const rawRoot of extraRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) continue;
    const trimmedRoot = rawRoot.trim();
    let resolvedRoot;
    try {
      resolvedRoot = path.resolve(trimmedRoot);
      const st = fs.lstatSync(resolvedRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      assertNoAncestorSymlinks(trimmedRoot, 'extra search root', stopDir);
      if (resolvedRoot !== trimmedRoot) {
        assertNoAncestorSymlinks(resolvedRoot, 'extra search root', stopDir);
      }
    } catch {
      continue;
    }

    if (hasHomeHarnessMarker(resolvedRoot)) {
      appendHostSkillProbesForRoot(probes, seenProbeKeys, resolvedRoot, orderedHosts, safeEnv, false);
    }
    pushExtraProbe({ kind: 'skills', dir: resolvedRoot });
    pushExtraProbe({ kind: 'skills', dir: path.join(resolvedRoot, 'skills') });
    pushExtraProbe({ kind: 'cache', dir: path.join(resolvedRoot, 'plugins', 'cache') });
    pushExtraProbe({ kind: 'cache', dir: path.join(resolvedRoot, 'cache') });
    pushExtraProbe({
      kind: 'plugins',
      dir: path.join(resolvedRoot, 'plugins'),
      excludedSubdirs: CLAUDE_RESERVED_PLUGIN_SUBDIRS,
    });
    pushExtraProbe({
      kind: 'plugins',
      dir: resolvedRoot,
      excludedSubdirs: CLAUDE_RESERVED_PLUGIN_SUBDIRS,
    });
    pushExtraProbe({ kind: 'cache', dir: resolvedRoot });
  }

  if (safeOpts.includeHomeRoots !== false) {
    let homeDir = '';
    try {
      homeDir = getHomeDir(safeEnv);
    } catch {
      homeDir = '';
    }
    if (typeof homeDir === 'string' && homeDir.trim() && !homeDir.includes('\0')) {
      const resolvedHome = path.resolve(homeDir.trim());
      const outerCrewHome = resolveOuterCrewHomeRoot(resolvedHome, stopDir);
      if (outerCrewHome) {
        for (const h of orderedHosts) {
          appendHostSkillProbesForRoot(probes, seenProbeKeys, resolvedHome, [h], safeEnv, true);
          appendHostSkillProbesForRoot(probes, seenProbeKeys, outerCrewHome, [h], safeEnv, false);
        }
      } else {
        appendHostSkillProbesForRoot(
          probes,
          seenProbeKeys,
          resolvedHome,
          orderedHosts,
          safeEnv,
          true
        );
      }
    }
  }

  const resolvedMap = {};
  for (const skillName of normalizedSkills) {
    const personaCandidates = derivePersonaCandidates(skillName);
    for (const probe of probes) {
      let found = null;
      if (probe.kind === 'skills') {
        found = probeSkillsRoot(probe.dir, skillName, stopDir);
      } else if (probe.kind === 'plugins') {
        found = probeDirectPluginsRoot(probe.dir, skillName, personaCandidates, probe, stopDir);
      } else if (probe.kind === 'cache') {
        found = probeVersionedCacheRoot(probe.dir, skillName, personaCandidates, stopDir);
      }
      if (found) {
        Object.defineProperty(resolvedMap, skillName, {
          value: found,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        break;
      }
    }
  }

  return resolvedMap;
}

function verifyPluginRootDir(candidatePath, stopDir = null) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
    return null;
  }
  try {
    const resolved = path.resolve(candidatePath);
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return null;
    }
    assertNoAncestorSymlinks(candidatePath, 'persona plugin directory', stopDir);
    if (resolved !== candidatePath) {
      assertNoAncestorSymlinks(resolved, 'persona plugin directory', stopDir);
    }
    const verifySt = fs.lstatSync(resolved);
    if (verifySt.isSymbolicLink() || !verifySt.isDirectory()) {
      return null;
    }
    for (const marker of PLUGIN_ROOT_MARKER_FILES) {
      try {
        const mst = fs.lstatSync(path.join(resolved, marker));
        if (!mst.isSymbolicLink() && mst.isFile()) return resolved;
      } catch {
        // continue checking markers
      }
    }
    try {
      const skillsSt = fs.lstatSync(path.join(resolved, 'skills'));
      if (!skillsSt.isSymbolicLink() && skillsSt.isDirectory()) return resolved;
    } catch {
      // no skills dir
    }
    return null;
  } catch {
    return null;
  }
}

function normalizePluginLookupIds(rawPersona) {
  const lower = String(rawPersona || '').trim().toLowerCase();
  if (!lower || !validateSafeSegment(lower, SKILL_SLUG_RE)) return [];
  if (lower === 'flashmob' || lower === 'crew-flashmob' || lower === 'coordinator') {
    return ['crew-flashmob'];
  }
  if (OFFICIAL_PERSONA_SET.has(lower)) {
    return [lower];
  }
  return [lower];
}

function readClaudeInstalledPluginPaths(claudeRoot, stopDir = null) {
  const map = new Map();
  const installedFile = path.join(claudeRoot, 'plugins', 'installed_plugins.json');
  try {
    assertNoAncestorSymlinks(installedFile, 'Claude installed_plugins.json', stopDir);
    const st = assertNotSymlinkIfExists(installedFile, 'Claude installed_plugins.json');
    if (!st || !st.isFile() || st.size === 0 || st.size > MAX_CLAUDE_PLUGIN_CONFIG_BYTES) {
      return map;
    }
    const raw = readRegularFileBounded(installedFile, MAX_CLAUDE_PLUGIN_CONFIG_BYTES, 'Claude installed_plugins.json', stopDir);
    const parsed = JSON.parse(raw);
    const plugins = isPlainObject(parsed) && isPlainObject(parsed.plugins) ? parsed.plugins : parsed;
    if (!isPlainObject(plugins)) return map;
    for (const [key, entries] of Object.entries(plugins)) {
      const pluginId = String(key || '').split('@')[0].trim().toLowerCase();
      if (!pluginId || !validateSafeSegment(pluginId, SKILL_SLUG_RE)) continue;
      const list = Array.isArray(entries) ? entries : [entries];
      for (const entry of list) {
        if (!isPlainObject(entry) || typeof entry.installPath !== 'string' || !entry.installPath.trim()) continue;
        const verified = verifyPluginRootDir(entry.installPath.trim(), stopDir);
        if (verified) {
          map.set(pluginId, verified);
          break;
        }
      }
    }
  } catch {
    // Ignore unreadable/symlinked installed_plugins.json and fall back to dir probes
  }
  return map;
}

function probeDirectPluginDirRoot(pluginsDir, pluginIds, probeOpts = {}, stopDir = null) {
  const excluded = probeOpts.excludedSubdirs || null;
  const grokLocalSuffix = probeOpts.grokLocalSuffix === true;
  for (const id of pluginIds) {
    const names = grokLocalSuffix ? [`${id}-local`, id] : [id];
    for (const folder of names) {
      if (excluded && excluded.has(folder)) continue;
      const found = verifyPluginRootDir(path.join(pluginsDir, folder), stopDir);
      if (found) return found;
    }
  }
  return null;
}

function probeVersionedCachePluginDir(cacheDir, pluginIds, stopDir = null) {
  const marketplaces = readSafeDirNames(cacheDir, stopDir);
  if (marketplaces.length === 0) return null;
  for (const id of pluginIds) {
    const orderedMarketplaces = [...marketplaces].sort((a, b) => {
      const aSelf = a === id ? 0 : a === 'crew-flashmob' ? 1 : 2;
      const bSelf = b === id ? 0 : b === 'crew-flashmob' ? 1 : 2;
      if (aSelf !== bSelf) return aSelf - bSelf;
      return asciiCompare(a, b);
    });
    for (const mkt of orderedMarketplaces) {
      const personaDir = path.join(cacheDir, mkt, id);
      const versions = readSafeDirNames(personaDir, stopDir).sort(comparePluginVersionsDesc);
      for (const ver of versions) {
        const found = verifyPluginRootDir(path.join(personaDir, ver), stopDir);
        if (found) return found;
      }
    }
  }
  return null;
}

/**
 * Resolve installed persona plugin root directories on disk (suitable for
 * Claude Code `--plugin-dir <dir>` or scoped per-slice plugin mounting) in
 * host-prioritized, symlink-safe order.
 *
 * Accepts canonical persona IDs (`neckbeard`, `edgelord`, `propellerhead`,
 * `hipster`, `tinfoil`, `rainmaker`, etc.) as well as `flashmob` / `crew-flashmob`.
 * Returns `{ [requestedPersonaKey]: resolvedAbsolutePluginDir }`.
 */
function resolvePersonaPluginDirs(env = process.env, host = 'claude', personas = [], options = {}) {
  let rawEnv = env;
  let rawHost = host;
  let rawPersonas = personas;
  let rawOptions = options;

  if (
    arguments.length === 1 &&
    isPlainObject(env) &&
    (Array.isArray(env.personas) || Array.isArray(env.extraSearchRoots)) &&
    env.HOME === undefined &&
    env.USERPROFILE === undefined
  ) {
    rawEnv = env.env !== undefined ? env.env : process.env;
    rawHost = env.host !== undefined ? env.host : 'claude';
    rawPersonas = env.personas !== undefined ? env.personas : [];
    rawOptions = env;
  }

  const safeEnv = isPlainObject(rawEnv) ? rawEnv : process.env;
  const safeOpts = isPlainObject(rawOptions) ? rawOptions : {};
  const stopDir = typeof safeOpts.stopDir === 'string' && safeOpts.stopDir.trim()
    ? path.resolve(safeOpts.stopDir.trim())
    : null;
  const includeRepoRootFallback = safeOpts.includeRepoRootFallback === true;

  const rawList = Array.isArray(rawPersonas)
    ? rawPersonas
    : typeof rawPersonas === 'string'
      ? [rawPersonas]
      : rawPersonas && typeof rawPersonas[Symbol.iterator] === 'function'
        ? [...rawPersonas]
        : [];

  const normalizedKeys = [];
  const seenKeys = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const key = item.trim().toLowerCase();
    if (!validateSafeSegment(key, SKILL_SLUG_RE) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    normalizedKeys.push(key);
  }
  normalizedKeys.sort(asciiCompare);
  if (normalizedKeys.length === 0) return {};

  let primaryHost = typeof rawHost === 'string' && rawHost.trim()
    ? rawHost.trim().toLowerCase()
    : 'auto';
  if (primaryHost === 'auto') {
    try {
      const detected = detectRuntimeHarness(safeEnv, null);
      primaryHost = detected && detected.host ? detected.host : 'claude';
    } catch {
      primaryHost = 'claude';
    }
  }
  const orderedHosts = buildOrderedSkillHosts(primaryHost);

  const probes = [];
  const seenProbeKeys = new Set();
  const installedPluginMaps = [];
  const seenClaudeRoots = new Set();

  const pushProbe = (probe) => {
    const resolvedDir = path.resolve(probe.dir);
    const key = `${probe.kind}:${probe.grokLocalSuffix ? 'grok:' : ''}${probe.excludedSubdirs ? 'excl:' : ''}${resolvedDir}`;
    if (seenProbeKeys.has(key)) return;
    seenProbeKeys.add(key);
    probes.push({ ...probe, dir: resolvedDir });
  };

  const extraRoots = Array.isArray(safeOpts.extraSearchRoots) ? safeOpts.extraSearchRoots : [];
  for (const rawRoot of extraRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) continue;
    const trimmedRoot = rawRoot.trim();
    let resolvedRoot;
    try {
      resolvedRoot = path.resolve(trimmedRoot);
      const st = fs.lstatSync(resolvedRoot);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      assertNoAncestorSymlinks(trimmedRoot, 'extra plugin search root', stopDir);
      if (resolvedRoot !== trimmedRoot) {
        assertNoAncestorSymlinks(resolvedRoot, 'extra plugin search root', stopDir);
      }
    } catch {
      continue;
    }

    if (hasHomeHarnessMarker(resolvedRoot)) {
      appendHostSkillProbesForRoot(probes, seenProbeKeys, resolvedRoot, orderedHosts, safeEnv, false);
    }
    pushProbe({ kind: 'cache', dir: path.join(resolvedRoot, 'plugins', 'cache') });
    pushProbe({ kind: 'cache', dir: path.join(resolvedRoot, 'cache') });
    pushProbe({
      kind: 'plugins',
      dir: path.join(resolvedRoot, 'plugins'),
      excludedSubdirs: CLAUDE_RESERVED_PLUGIN_SUBDIRS,
    });
    pushProbe({
      kind: 'plugins',
      dir: resolvedRoot,
      excludedSubdirs: CLAUDE_RESERVED_PLUGIN_SUBDIRS,
    });
    pushProbe({ kind: 'cache', dir: resolvedRoot });
  }

  if (safeOpts.includeHomeRoots !== false) {
    let homeDir = '';
    try {
      homeDir = getHomeDir(safeEnv);
    } catch {
      homeDir = '';
    }
    if (typeof homeDir === 'string' && homeDir.trim() && !homeDir.includes('\0')) {
      const resolvedHome = path.resolve(homeDir.trim());
      const outerCrewHome = resolveOuterCrewHomeRoot(resolvedHome, stopDir);
      const homes = outerCrewHome ? [resolvedHome, outerCrewHome] : [resolvedHome];
      if (primaryHost === 'claude') {
        for (let idx = 0; idx < homes.length; idx += 1) {
          const rootHome = homes[idx];
          const defaultClaudeRoot = path.join(rootHome, '.claude');
          const claudeRoot = resolveEnvDirIfValid(
            safeEnv,
            'CLAUDE_CONFIG_DIR',
            defaultClaudeRoot,
            idx === 0
          );
          const candidateRoots = claudeRoot !== defaultClaudeRoot
            ? [claudeRoot, defaultClaudeRoot]
            : [claudeRoot];
          for (const cRoot of candidateRoots) {
            if (!seenClaudeRoots.has(cRoot)) {
              seenClaudeRoots.add(cRoot);
              const effStop = stopDir || (cRoot.startsWith(`${rootHome}${path.sep}`) ? rootHome : null);
              installedPluginMaps.push(readClaudeInstalledPluginPaths(cRoot, effStop));
            }
          }
        }
      }
      if (outerCrewHome) {
        for (const h of orderedHosts) {
          appendHostSkillProbesForRoot(probes, seenProbeKeys, resolvedHome, [h], safeEnv, true);
          appendHostSkillProbesForRoot(probes, seenProbeKeys, outerCrewHome, [h], safeEnv, false);
        }
      } else {
        appendHostSkillProbesForRoot(probes, seenProbeKeys, resolvedHome, orderedHosts, safeEnv, true);
      }
    }
  }

  const resolvedMap = {};
  for (const key of normalizedKeys) {
    const lookupIds = normalizePluginLookupIds(key);
    let found = null;

    for (const installedMap of installedPluginMaps) {
      for (const id of lookupIds) {
        if (installedMap.has(id)) {
          found = installedMap.get(id);
          break;
        }
      }
      if (found) break;
    }

    if (!found) {
      for (const probe of probes) {
        if (probe.kind === 'plugins') {
          found = probeDirectPluginDirRoot(probe.dir, lookupIds, probe, stopDir);
        } else if (probe.kind === 'cache') {
          found = probeVersionedCachePluginDir(probe.dir, lookupIds, stopDir);
        }
        if (found) break;
      }
    }

    if (!found && includeRepoRootFallback && lookupIds.includes('crew-flashmob')) {
      found = verifyPluginRootDir(CREW_FLASHMOB_REPO_ROOT, null);
    }

    if (found) {
      Object.defineProperty(resolvedMap, key, {
        value: found,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  return resolvedMap;
}

function countPluginAgentsAndSkills(pluginDir, stopDir = null) {
  let agentCount = 0;
  let skillCount = 0;
  try {
    const agentsDir = path.join(pluginDir, 'agents');
    const ast = assertNotSymlinkIfExists(agentsDir, 'Claude plugin agents dir');
    if (ast && ast.isDirectory()) {
      const entries = readSafeDirNames(agentsDir, stopDir);
      for (const name of entries) {
        if (!name.toLowerCase().endsWith('.md')) continue;
        try {
          const fst = fs.lstatSync(path.join(agentsDir, name));
          if (!fst.isSymbolicLink() && fst.isFile()) agentCount += 1;
        } catch {
          // ignore unreadable entry
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const skillsDir = path.join(pluginDir, 'skills');
    const sst = assertNotSymlinkIfExists(skillsDir, 'Claude plugin skills dir');
    if (sst && sst.isDirectory()) {
      const entries = readSafeDirNames(skillsDir, stopDir);
      for (const name of entries) {
        try {
          const dst = fs.lstatSync(path.join(skillsDir, name));
          if (!dst.isSymbolicLink() && dst.isDirectory()) skillCount += 1;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return { agentCount, skillCount };
}

/**
 * Audit ~/.claude/plugins/installed_plugins.json and ~/.claude/settings.json
 * to detect eager global loading of Crew persona plugins (`agents/*.md`,
 * `skills/*`, and global read-only hooks like TinFoil) that Claude Code injects
 * into `system/init` at startup despite `disable-model-invocation: true`.
 */
function inspectClaudeStandbyEagerLoad({ homeDir, env, warnings, redact }) {
  const result = {
    installedCrewPlugins: 0,
    eagerlyEnabledCrewPlugins: 0,
    eagerAgentCount: 0,
    eagerSkillCount: 0,
    globalReadOnlyFencePlugins: [],
    lazyScopingRecommended: false,
    jitDispatcherWired: false,
  };

  if (typeof homeDir !== 'string' || !homeDir.trim()) {
    return result;
  }

  const resolvedHome = path.resolve(homeDir.trim());
  const claudeRoot = resolveEnvDirIfValid(env, 'CLAUDE_CONFIG_DIR', path.join(resolvedHome, '.claude'), true);
  const stopDir = claudeRoot.startsWith(`${resolvedHome}${path.sep}`) ? resolvedHome : null;

  const installedFile = path.join(claudeRoot, 'plugins', 'installed_plugins.json');
  const settingsFile = path.join(claudeRoot, 'settings.json');

  let installedPlugins = null;
  try {
    assertNoAncestorSymlinks(installedFile, 'Claude installed_plugins.json', stopDir);
    const st = assertNotSymlinkIfExists(installedFile, 'Claude installed_plugins.json');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_CLAUDE_PLUGIN_CONFIG_BYTES) {
      const parsed = JSON.parse(
        readRegularFileBounded(installedFile, MAX_CLAUDE_PLUGIN_CONFIG_BYTES, 'Claude installed_plugins.json', stopDir)
      );
      installedPlugins = isPlainObject(parsed) && isPlainObject(parsed.plugins) ? parsed.plugins : parsed;
    }
  } catch {
    installedPlugins = null;
  }

  let enabledPlugins = null;
  try {
    assertNoAncestorSymlinks(settingsFile, 'Claude settings.json', stopDir);
    const st = assertNotSymlinkIfExists(settingsFile, 'Claude settings.json');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_CLAUDE_PLUGIN_CONFIG_BYTES) {
      const parsed = JSON.parse(
        readRegularFileBounded(settingsFile, MAX_CLAUDE_PLUGIN_CONFIG_BYTES, 'Claude settings.json', stopDir)
      );
      if (isPlainObject(parsed) && isPlainObject(parsed.enabledPlugins)) {
        enabledPlugins = parsed.enabledPlugins;
      }
      if (isPlainObject(parsed) && isPlainObject(parsed.hooks)) {
        const ups = Array.isArray(parsed.hooks.UserPromptSubmit) ? parsed.hooks.UserPromptSubmit : [];
        result.jitDispatcherWired = ups.some(
          (g) =>
            isPlainObject(g) &&
            Array.isArray(g.hooks) &&
            g.hooks.some((h) => isPlainObject(h) && typeof h.command === 'string' && h.command.includes('crew-hook-dispatcher.js'))
        );
      }
    }
  } catch {
    enabledPlugins = null;
  }

  if (!isPlainObject(installedPlugins)) {
    return result;
  }

  const seenPersonas = new Set();
  const readOnlyFenceEnabled = new Set();

  for (const [key, entries] of Object.entries(installedPlugins)) {
    const pluginId = String(key || '').split('@')[0].trim().toLowerCase();
    const isCrewPersona = OFFICIAL_PERSONA_SET.has(pluginId);
    const isFlashmob = pluginId === 'crew-flashmob';
    if (!isCrewPersona && !isFlashmob) continue;

    if (!seenPersonas.has(pluginId)) {
      seenPersonas.add(pluginId);
      result.installedCrewPlugins += 1;
    }

    if (isFlashmob) continue;

    // Claude Code treats installed plugins as enabled unless explicitly set to false in enabledPlugins.
    const explicitEnabled =
      enabledPlugins && Object.prototype.hasOwnProperty.call(enabledPlugins, key)
        ? enabledPlugins[key]
        : enabledPlugins && Object.prototype.hasOwnProperty.call(enabledPlugins, `${pluginId}@${pluginId}`)
          ? enabledPlugins[`${pluginId}@${pluginId}`]
          : true;

    if (explicitEnabled === false) continue;

    result.eagerlyEnabledCrewPlugins += 1;
    if (READ_ONLY_FENCE_PERSONAS.has(pluginId)) {
      readOnlyFenceEnabled.add(pluginId);
    }

    const list = Array.isArray(entries) ? entries : [entries];
    for (const entry of list) {
      if (!isPlainObject(entry) || typeof entry.installPath !== 'string' || !entry.installPath.trim()) continue;
      const installDir = entry.installPath.trim();
      const entryStop = installDir.startsWith(`${resolvedHome}${path.sep}`) ? resolvedHome : stopDir;
      const verified = verifyPluginRootDir(installDir, entryStop);
      if (verified) {
        const counts = countPluginAgentsAndSkills(verified, entryStop);
        result.eagerAgentCount += counts.agentCount;
        result.eagerSkillCount += counts.skillCount;
        break;
      }
    }
  }

  result.globalReadOnlyFencePlugins = [...readOnlyFenceEnabled].sort(asciiCompare);
  result.lazyScopingRecommended = result.eagerlyEnabledCrewPlugins > 0 || result.eagerAgentCount > 0;

  if (result.eagerlyEnabledCrewPlugins > 0) {
    warnings.push({
      code: 'CLAUDE_EAGER_PLUGINS_ACTIVE',
      severity: 'warn',
      location: '~/.claude/plugins/installed_plugins.json',
      message: redact(
        `${result.eagerlyEnabledCrewPlugins} Crew persona plugin(s) enabled globally (${result.eagerAgentCount} agents, ${result.eagerSkillCount} skills + hooks). Fix: node scripts/install-personas.js --optimize-hooks`
      ),
    });
  }

  if (result.globalReadOnlyFencePlugins.length > 0) {
    warnings.push({
      code: 'CLAUDE_GLOBAL_READONLY_FENCE_ENABLED',
      severity: 'warn',
      location: '~/.claude/settings.json',
      message: redact(
        `Read-only write-fencing plugin(s) (${result.globalReadOnlyFencePlugins.join(', ')}) are enabled globally; isolate writable sessions via --setting-sources "" and omit them from writable --plugin-dir mounts`
      ),
    });
  }

  return result;
}

const CLAUDE_DEFAULT_IMPORT_LINE = '@~/.claude/CLAUDE.md';

function hasClaudeDefaultImport(text, defaultClaudeRoot = null) {
  const src = String(text || '');
  const resolvedDefaultMd =
    typeof defaultClaudeRoot === 'string' && defaultClaudeRoot.trim()
      ? path.join(path.resolve(defaultClaudeRoot.trim()), 'CLAUDE.md')
      : '';
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('@')) continue;
    const ref = line.slice(1).trim();
    if (
      ref === '~/.claude/CLAUDE.md' ||
      ref === '$HOME/.claude/CLAUDE.md' ||
      (resolvedDefaultMd && ref === resolvedDefaultMd)
    ) {
      return true;
    }
  }
  return false;
}

function listCachedCrewPersonaIds(claudeRoot, stopDir = null) {
  const found = new Set();
  try {
    const cacheDir = path.join(claudeRoot, 'plugins', 'cache');
    assertNoAncestorSymlinks(cacheDir, 'Claude plugins cache', stopDir);
    const st = assertNotSymlinkIfExists(cacheDir, 'Claude plugins cache');
    if (!st || !st.isDirectory()) return found;
    for (const name of readSafeDirNames(cacheDir, stopDir)) {
      const lower = name.toLowerCase();
      if (OFFICIAL_PERSONA_SET.has(lower)) {
        found.add(lower);
      }
    }
  } catch {
    // ignore unreadable cache
  }
  return found;
}

function hasNonEmptyRegularDirEntries(dirPath, stopDir = null) {
  try {
    assertNoAncestorSymlinks(dirPath, 'Claude rules dir', stopDir);
    const st = assertNotSymlinkIfExists(dirPath, 'Claude rules dir');
    if (!st || !st.isDirectory()) return false;
    const entries = readSafeDirNames(dirPath, stopDir);
    return entries.some((name) => !name.startsWith('.'));
  } catch {
    return false;
  }
}

/**
 * Inspect active Claude Code `CLAUDE_CONFIG_DIR` for:
 *  1. Stale `<!-- crew-graph-nav:start -->` blocks referencing `rustygraphify`
 *  2. Claude Code 2.1.356+ `CLAUDE_CONFIG_DIR` isolation gaps (missing
 *     `@~/.claude/CLAUDE.md`, duplicate `<!-- crew-claude-bridge:start -->`
 *     waste, unsynced `~/.claude/rules/`, and missing cached Crew personas).
 */
function inspectClaudeConfigDirIsolation({ homeDir, env, warnings, redact }) {
  const result = {
    nonDefaultConfigDir: false,
    inheritsDefaultClaudeMd: true,
    duplicateBridgeDetected: false,
    unsyncedRulesDir: false,
    missingPersonasFromDefault: [],
  };
  if (typeof homeDir !== 'string' || !homeDir.trim()) return result;

  try {
    const resolvedHome = path.resolve(homeDir.trim());
    const defaultClaudeRoot = path.join(resolvedHome, '.claude');
    const claudeDir = resolveEnvDirIfValid(env, 'CLAUDE_CONFIG_DIR', defaultClaudeRoot, true);
    const stopDir = claudeDir.startsWith(`${resolvedHome}${path.sep}`) ? resolvedHome : null;
    const claudeMd = path.join(claudeDir, 'CLAUDE.md');

    let mdText = '';
    const mdSt = assertNotSymlinkIfExists(claudeMd, 'Claude CLAUDE.md');
    if (mdSt && mdSt.isFile() && mdSt.size > 0 && mdSt.size <= MAX_CLAUDE_MD_BYTES) {
      mdText = readRegularFileBounded(claudeMd, MAX_CLAUDE_MD_BYTES, 'Claude CLAUDE.md', stopDir);
      if (mdText.includes(LEGACY_GRAPH_NAV_START) && mdText.includes('rustygraphify')) {
        warnings.push({
          code: 'LEGACY_CLAUDE_GRAPH_NAV',
          severity: 'warn',
          location: claudeDir === defaultClaudeRoot ? '~/.claude/CLAUDE.md' : '$CLAUDE_CONFIG_DIR/CLAUDE.md',
          message: 'Stale crew-graph-nav block referencing rustygraphify found in CLAUDE.md; run `npm run install:all` to prune it',
        });
      }
    }

    if (claudeDir === defaultClaudeRoot) {
      return result;
    }

    result.nonDefaultConfigDir = true;
    const defaultClaudeMd = path.join(defaultClaudeRoot, 'CLAUDE.md');
    let defaultMdText = '';
    try {
      const defSt = assertNotSymlinkIfExists(defaultClaudeMd, 'Default Claude CLAUDE.md');
      if (defSt && defSt.isFile() && defSt.size > 0 && defSt.size <= MAX_CLAUDE_MD_BYTES) {
        defaultMdText = readRegularFileBounded(defaultClaudeMd, MAX_CLAUDE_MD_BYTES, 'Default Claude CLAUDE.md', resolvedHome);
      }
    } catch {
      defaultMdText = '';
    }

    const importsDefault = hasClaudeDefaultImport(mdText, defaultClaudeRoot);
    result.inheritsDefaultClaudeMd = !defaultMdText || importsDefault;

    if (defaultMdText && !importsDefault) {
      warnings.push({
        code: 'CLAUDE_CONFIG_DIR_CLAUDE_MD_ISOLATED',
        severity: 'warn',
        location: '$CLAUDE_CONFIG_DIR/CLAUDE.md',
        message: redact(
          'Claude Code 2.1.356+ skips ~/.claude/CLAUDE.md when CLAUDE_CONFIG_DIR is set; run `npm run install:all` or add `@~/.claude/CLAUDE.md`'
        ),
      });
    }

    if (
      importsDefault &&
      defaultMdText.includes(CLAUDE_BRIDGE_START) &&
      mdText.includes(CLAUDE_BRIDGE_START)
    ) {
      result.duplicateBridgeDetected = true;
      warnings.push({
        code: 'CLAUDE_DUPLICATE_STANDBY_BRIDGE',
        severity: 'warn',
        location: '$CLAUDE_CONFIG_DIR/CLAUDE.md',
        message: redact(
          'Duplicate Crew standby bridge loaded via both @~/.claude/CLAUDE.md and $CLAUDE_CONFIG_DIR/CLAUDE.md; run `npm run install:all` to deduplicate tokens'
        ),
      });
    }

    const defaultRulesHasFiles = hasNonEmptyRegularDirEntries(path.join(defaultClaudeRoot, 'rules'), resolvedHome);
    const activeRulesHasFiles = hasNonEmptyRegularDirEntries(path.join(claudeDir, 'rules'), stopDir);
    if (defaultRulesHasFiles && !activeRulesHasFiles) {
      result.unsyncedRulesDir = true;
      warnings.push({
        code: 'CLAUDE_CONFIG_DIR_RULES_ISOLATED',
        severity: 'warn',
        location: '$CLAUDE_CONFIG_DIR/rules',
        message: redact(
          'Claude Code 2.1.356+ skips ~/.claude/rules when CLAUDE_CONFIG_DIR is set; copy or link rules into $CLAUDE_CONFIG_DIR/rules'
        ),
      });
    }

    const defaultPersonas = listCachedCrewPersonaIds(defaultClaudeRoot, resolvedHome);
    if (defaultPersonas.size > 0) {
      const activePersonas = listCachedCrewPersonaIds(claudeDir, stopDir);
      const missing = [...defaultPersonas].filter((id) => !activePersonas.has(id)).sort(asciiCompare);
      if (missing.length > 0) {
        result.missingPersonasFromDefault = missing;
        warnings.push({
          code: 'CLAUDE_PROFILE_MISSING_PERSONAS',
          severity: 'warn',
          location: '$CLAUDE_CONFIG_DIR/plugins/cache',
          message: redact(
            `${missing.length} Crew persona(s) cached in ~/.claude are missing in CLAUDE_CONFIG_DIR (${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ', ...' : ''}); run \`npm run install:personas\``
          ),
        });
      }
    }
  } catch {
    // non-fatal
  }
  return result;
}

function buildClaudeStandbyDiscoveryBridgeBody() {
  return [
    CLAUDE_BRIDGE_START,
    '# Crew Standby Personas (Claude Code Lazy Discovery)',
    '',
    'Installed Crew plugins stay cached under `$CLAUDE_CONFIG_DIR/plugins/cache/*/<persona>/*/skills/<skill>/SKILL.md` (default `~/.claude/plugins/cache/...`, `disable-model-invocation: true`).',
    '- Avoid mounting all 16 plugins globally: Claude Code still injects every globally enabled plugin\'s `agents/*.md`, `skills/*`, and `hooks/` into `system/init`.',
    '- Scope coordinators/workers with `--setting-sources "" --strict-mcp-config --plugin-dir <active>` (coordinator: `crew-flashmob` only; workers: owning persona only; never mount `tinfoil` on writable slices).',
    '- Load inactive persona methodology on demand by reading `skillPath` directly with `Read` — never invoke the `Skill` tool on standby skills.',
    CLAUDE_BRIDGE_END,
  ].join('\n');
}

function stripMarkedBridgeBlocksLinear(text, startMarker, endMarker) {
  const src = String(text || '');
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const startIdx = src.indexOf(startMarker, pos);
    if (startIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const endIdx = src.indexOf(endMarker, startIdx + startMarker.length);
    if (endIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const sliceEnd = startIdx > pos && src[startIdx - 1] === '\n' ? startIdx - 1 : startIdx;
    out += src.slice(pos, sliceEnd);
    out += '\n';
    let nextPos = endIdx + endMarker.length;
    if (nextPos < src.length && src[nextPos] === '\n') {
      nextPos += 1;
    }
    pos = nextPos;
  }
  return out;
}

/**
 * Idempotently sync the compact Crew standby persona discovery note into
 * `${claudeRoot}/CLAUDE.md` while preserving all existing user instructions,
 * honoring Claude Code 2.1.356+ `CLAUDE_CONFIG_DIR` `@~/.claude/CLAUDE.md`
 * inheritance without duplicating bridge tokens, and failing closed on symlinks.
 */
function syncClaudeStandbyDiscoveryBridge(claudeRoot, stopDir = null, options = {}) {
  if (typeof claudeRoot !== 'string' || !claudeRoot.trim() || claudeRoot.includes('\0')) {
    throw new Error('Invalid Claude config root');
  }
  const safeOpts = options && typeof options === 'object' ? options : {};
  const resolvedRoot = path.resolve(claudeRoot.trim());
  const claudeMdPath = path.join(resolvedRoot, 'CLAUDE.md');
  assertNoAncestorSymlinks(claudeMdPath, 'Claude CLAUDE.md', stopDir);
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'Claude config root');
  if (rootStat && !rootStat.isDirectory()) {
    throw new Error(`Invalid Claude config root: must be a directory (${resolvedRoot})`);
  }
  const existingStat = assertNotSymlinkIfExists(claudeMdPath, 'Claude CLAUDE.md');
  if (existingStat && !existingStat.isFile()) {
    throw new Error(`Invalid Claude CLAUDE.md: must be a regular file (${claudeMdPath})`);
  }
  const existing = existingStat
    ? readRegularFileBounded(claudeMdPath, MAX_CLAUDE_MD_BYTES, 'Claude CLAUDE.md', stopDir)
    : '';
  const withoutBridge = stripMarkedBridgeBlocksLinear(existing, CLAUDE_BRIDGE_START, CLAUDE_BRIDGE_END);
  const prunedLegacyGraphNav = withoutBridge.includes(LEGACY_GRAPH_NAV_START) && withoutBridge.includes(LEGACY_GRAPH_NAV_END);
  const stripped = (prunedLegacyGraphNav
    ? stripMarkedBridgeBlocksLinear(withoutBridge, LEGACY_GRAPH_NAV_START, LEGACY_GRAPH_NAV_END)
    : withoutBridge)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // For secondary profiles (`CLAUDE_CONFIG_DIR` != `~/.claude`), Claude Code 2.1.356+
  // requires `@~/.claude/CLAUDE.md` to inherit global instructions & rules. When the
  // default `~/.claude/CLAUDE.md` already contains the Crew standby bridge, link it
  // via `@~/.claude/CLAUDE.md` and omit the duplicate bridge block to save tokens.
  const optEnv = safeOpts.env || process.env;
  const noDefaultImport =
    safeOpts.noDefaultImport === true ||
    String((optEnv && optEnv.CREW_CLAUDE_NO_IMPORT) || '').trim() === '1';
  const rawDefaultRoot =
    typeof safeOpts.defaultClaudeRoot === 'string' && safeOpts.defaultClaudeRoot.trim()
      ? path.resolve(safeOpts.defaultClaudeRoot.trim())
      : '';
  const isSecondaryProfile = Boolean(rawDefaultRoot && rawDefaultRoot !== resolvedRoot);

  let defaultClaudeMdExists = false;
  let defaultHasCrewBridge = false;
  if (isSecondaryProfile) {
    try {
      const defStopDir = stopDir || path.dirname(rawDefaultRoot);
      const defMdPath = path.join(rawDefaultRoot, 'CLAUDE.md');
      assertNoAncestorSymlinks(defMdPath, 'Default Claude CLAUDE.md', defStopDir);
      const defSt = assertNotSymlinkIfExists(defMdPath, 'Default Claude CLAUDE.md');
      if (defSt && defSt.isFile() && defSt.size > 0 && defSt.size <= MAX_CLAUDE_MD_BYTES) {
        const defText = readRegularFileBounded(defMdPath, MAX_CLAUDE_MD_BYTES, 'Default Claude CLAUDE.md', defStopDir);
        defaultClaudeMdExists = Boolean(defText.trim());
        defaultHasCrewBridge = defText.includes(CLAUDE_BRIDGE_START) && defText.includes(CLAUDE_BRIDGE_END);
      }
    } catch {
      defaultClaudeMdExists = false;
      defaultHasCrewBridge = false;
    }
  }

  let bodyText = stripped;
  let inheritedDefaultClaudeMd = false;
  if (isSecondaryProfile && defaultClaudeMdExists && !noDefaultImport) {
    if (!hasClaudeDefaultImport(bodyText, rawDefaultRoot)) {
      bodyText = bodyText
        ? `${CLAUDE_DEFAULT_IMPORT_LINE}\n\n${bodyText}`
        : CLAUDE_DEFAULT_IMPORT_LINE;
    }
    inheritedDefaultClaudeMd = true;
  } else if (isSecondaryProfile && hasClaudeDefaultImport(bodyText, rawDefaultRoot)) {
    inheritedDefaultClaudeMd = true;
  }

  const deduplicatedBridge = Boolean(inheritedDefaultClaudeMd && defaultHasCrewBridge);
  let next;
  if (deduplicatedBridge) {
    next = `${bodyText}\n`;
  } else {
    const bridge = buildClaudeStandbyDiscoveryBridgeBody();
    next = bodyText ? `${bodyText}\n\n${bridge}\n` : `${bridge}\n`;
  }

  if (next === existing) {
    return {
      changed: false,
      prunedLegacyGraphNav: false,
      inheritedDefaultClaudeMd,
      deduplicatedBridge,
      path: claudeMdPath,
    };
  }
  writeAtomicNoFollow(claudeMdPath, next, 'Claude CLAUDE.md', 0o600, stopDir);
  return {
    changed: true,
    prunedLegacyGraphNav,
    inheritedDefaultClaudeMd,
    deduplicatedBridge,
    path: claudeMdPath,
  };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_DATASET_POINTER_BYTES,
  MAX_DATASET_BUNDLE_BYTES,
  MAX_DATASET_QUERY_OUTPUT_BYTES,
  MAX_DOCTOR_OUTPUT_BYTES,
  DEFAULT_FENCE_MAX_BYTES,
  HARD_FENCE_MAX_BYTES,
  DEFAULT_FOUNDRY_TIMEOUT_MS,
  SCRUBBED_ENV_KEYS,
  DOCTOR_TOOLS,
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  CLAUDE_DEFAULT_IMPORT_LINE,
  LEGACY_GRAPH_NAV_START,
  LEGACY_GRAPH_NAV_END,
  READ_ONLY_FENCE_PERSONAS,
  isEnclaveMode,
  scrubChildEnv,
  buildScrubbedProbeEnv,
  resolveOfflineDataset,
  loadVerifiedDatasetJson,
  lookupModelPricing,
  probeCrewFoundry,
  validateMcpConnectorTemplate,
  fenceExternalMcpPayload,
  capDoctorReport,
  runDoctor,
  resolvePersonaSkillPaths,
  resolvePersonaPluginDirs,
  hasClaudeDefaultImport,
  inspectClaudeConfigDirIsolation,
  buildClaudeStandbyDiscoveryBridgeBody,
  syncClaudeStandbyDiscoveryBridge,
};
