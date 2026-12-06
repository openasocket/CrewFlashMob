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
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  resolveCrewConfigDir,
} = require('./fs-safe');

const SCHEMA_VERSION = 1;
const MAX_DATASET_POINTER_BYTES = 16 * 1024;
const MAX_DATASET_BUNDLE_BYTES = 8 * 1024 * 1024;
const MAX_DATASET_QUERY_OUTPUT_BYTES = 8192;
const DEFAULT_FENCE_MAX_BYTES = 8192;
const HARD_FENCE_MAX_BYTES = 16384;
const DEFAULT_FOUNDRY_TIMEOUT_MS = 3000;
const MIN_FOUNDRY_TIMEOUT_MS = 200;
const MAX_FOUNDRY_TIMEOUT_MS = 10000;
const MAX_FOUNDRY_STDOUT_BYTES = 256 * 1024;
const MAX_WALK_DEPTH = 16;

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
  { label: 'PEM private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'Basic auth credential', re: /\bBasic\s+[A-Za-z0-9+/=]{12,}\b/ },
  { label: 'URL embedded credentials', re: /[a-z][a-z0-9+.-]*:\/\/[^/\s@:]+:[^/\s@]+@[^/\s]+/i },
]);

const BEARER_LITERAL_RE = /\b(?:Bearer|Token)\s+([^\s]+)/gi;
const SECRET_FIELD_NAME_RE = /(?:^|[_-])(?:token|secret|api[_-]?key|password|passwd|credential|auth(?:orization)?|private[_-]?key|access[_-]?token|client[_-]?secret|x[_-]?api[_-]?key)(?:$|[_-])/i;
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

// Unicode bidi override/isolate + zero-width/BOM/word-joiner smuggling characters.
const BIDI_AND_INVISIBLE_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

// C0/C1 controls excluding \n (0x0A) and \t (0x09).
const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

// Wire-tag smuggling patterns ([CREW-SYNC], [CREW-GATE:...], [/CREW-...]).
const WIRE_TAG_RE = /\[\/?CREW-[A-Z0-9_-]{1,64}(?:[^\]]{0,256})?\]/gi;

// Reserved framing tags (closed or unclosed) that must be neutralized inside untrusted payloads.
const FRAMING_TAG_CLOSED_RE =
  /<(\s*\/?\s*(?:untrusted_external_human_data|untrusted_cross_effort_data|untrusted_event_data|crew_memory)(?:\b|[\s>/])[^>]*)>/gi;
const FRAMING_TAG_UNCLOSED_RE =
  /<(\s*\/?\s*(?:untrusted_external_human_data|untrusted_cross_effort_data|untrusted_event_data|crew_memory)(?:\b|[\s>/]))/gi;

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
        filtered[k] = v;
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
        sliceObj[keys[i]] = data[keys[i]];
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
  const fallback = {
    ...envelope,
    data: null,
    truncated: true,
    omittedCount: Array.isArray(data)
      ? data.length
      : isPlainObject(data)
        ? Object.keys(data).length
        : 1,
  };
  return fallback;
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

function extractPricingEntriesFromDataset(data) {
  const entries = [];

  const pushEntry = (model, provider, inputPerM, outputPerM, cachedPerM) => {
    if (typeof model !== 'string' || !model.trim()) return;
    const inp = Number(inputPerM);
    const out = Number(outputPerM);
    if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(out) || out < 0) return;
    const rawCached = cachedPerM === undefined || cachedPerM === null ? inp * 0.1 : Number(cachedPerM);
    const cached = Number.isFinite(rawCached) && rawCached >= 0 ? rawCached : inp * 0.1;
    entries.push({
      model: model.trim().toLowerCase(),
      normalizedModel: normalizeModelLookupKey(model),
      provider: typeof provider === 'string' && provider.trim() ? provider.trim().toLowerCase() : null,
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
      pushEntry(rec.model || rec.id, rec.provider || rec.litellm_provider, inp, out, cached);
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
      pushEntry(modelKey, rec.provider || rec.litellm_provider, inp, out, cached);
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
  if (options && isPlainObject(options.cache) && options.cache.loaded === true) {
    verified = options.cache.dataset;
  } else {
    verified = loadVerifiedDatasetRaw('litellm-model-pricing', options);
    if (options && isPlainObject(options.cache)) {
      options.cache.loaded = true;
      options.cache.dataset = verified;
    }
  }

  if (!verified || !verified.available) {
    return {
      available: false,
      reason: verified ? verified.reason : 'not-installed',
      source: null,
    };
  }

  const entries = extractPricingEntriesFromDataset(verified.data);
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
  // 3. Prefix match (e.g. claude-sonnet -> claude-sonnet-4-6)
  if (!match) {
    const prefixMatches = entries
      .filter((e) => e.model.startsWith(strippedQuery) || e.normalizedModel.startsWith(normQuery))
      .sort((a, b) => a.model.localeCompare(b.model));
    match = prefixMatches[0] || null;
  }
  // 4. Provider/family match (e.g. anthropic, openai, google, xai)
  if (!match) {
    const familyProvider = PROVIDER_FAMILY_ALIASES[rawQuery] || PROVIDER_FAMILY_ALIASES[normQuery] || null;
    if (familyProvider) {
      const providerMatches = entries
        .filter((e) => e.provider === familyProvider)
        .sort((a, b) => a.inputPerMillionUsd - b.inputPerMillionUsd || a.model.localeCompare(b.model));
      match = providerMatches[0] || null;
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
  const rawDirs = String((env && env.PATH) || '').split(pathSep).filter(Boolean);
  let extraDirs = [];
  if (options.includeDefaultDirs === true) {
    const home = getHomeDir(env);
    extraDirs = isWin
      ? [path.join(home, '.cargo', 'bin'), path.join(home, '.local', 'bin')]
      : [
          path.join(home, '.cargo', 'bin'),
          path.join(home, '.local', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
        ];
  }
  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin ? filterWindowsPathext(env && env.PATHEXT) : [''];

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
  if (/^[a-z0-9._/-]+$/i.test(token) && token.includes('/') && !/[0-9].*[A-Z]|[A-Z].*[0-9]/.test(token)) {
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

  // Bearer / Token headers with non-placeholder literals.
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

function walkTemplateForSecrets(node, fieldPath, keyName, inAuthOrEnvContext, errors, seen, depth) {
  if (depth > MAX_WALK_DEPTH || node === null || node === undefined) return;
  if (typeof node === 'string') {
    inspectStringForSecrets(node, fieldPath, keyName, inAuthOrEnvContext, errors);
    return;
  }
  if (typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      walkTemplateForSecrets(
        node[i],
        `${fieldPath}[${i}]`,
        keyName,
        inAuthOrEnvContext,
        errors,
        seen,
        depth + 1
      );
    }
    return;
  }

  for (const [k, v] of Object.entries(node)) {
    const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
    const nextAuthContext =
      inAuthOrEnvContext ||
      /^(?:auth|headers|env|credentials|secrets|args)$/i.test(k) ||
      SECRET_FIELD_NAME_RE.test(normalizeKeyForSecretCheck(k));
    walkTemplateForSecrets(v, nextPath, k, nextAuthContext, errors, seen, depth + 1);
  }
}

function splitToolNameTokens(rawName) {
  const str = String(rawName || '').trim();
  if (!str) return [];
  // Strip namespace prefixes like `github:create_issue`, `mcp__github__delete_file`, or `repo/update`.
  const withoutDunder = str.includes('__') ? str.split('__').pop() : str;
  const local = withoutDunder.split(/[:/]/).pop() || withoutDunder;
  // Split camelCase, snake_case, kebab-case, and dot-separated identifiers.
  const separated = local.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return separated
    .toLowerCase()
    .split(/[._-]+/)
    .filter(Boolean);
}

function isMutatingToolName(toolName) {
  const raw = String(toolName || '').trim();
  if (!raw) return true;
  if (COMPOUND_MUTATE_RE.test(raw)) return true;

  const tokens = splitToolNameTokens(raw);
  if (tokens.length === 0) return true;

  const first = tokens[0];
  if (MUTATING_VERBS.has(first)) return true;

  if (READ_ONLY_LEAD_VERBS.has(first)) {
    // Allow read-only leading verb + noun (e.g. `get_commit`, `list_comments`, `describe_release`),
    // while still rejecting unambiguous embedded mutating actions like `read_write` (handled above).
    return false;
  }

  // For noun-first names (e.g. `issue_create`, `file_write`, `repo_delete`, `sql_exec`),
  // reject if any token is a mutating verb.
  for (let i = 1; i < tokens.length; i += 1) {
    if (MUTATING_VERBS.has(tokens[i])) return true;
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

  // 1. Validate URL/endpoint and determine whether connector is external.
  const urlInfo = template.url !== undefined
    ? inspectEndpointUrl(template.url, 'url', errors)
    : template.endpoint !== undefined
      ? inspectEndpointUrl(template.endpoint, 'endpoint', errors)
      : { hasUrl: false, isExternalUrl: false };

  const transport = typeof template.transport === 'string' ? template.transport.trim().toLowerCase() : '';
  const explicitlyLocal = template.external === false || template.local === true || template.localOnly === true;
  const isExternal =
    template.external === true ||
    urlInfo.isExternalUrl ||
    (REMOTE_TRANSPORTS.has(transport) && !urlInfo.hasUrl && !explicitlyLocal) ||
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
  walkTemplateForSecrets(template, '', '', false, errors, new WeakSet(), 0);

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
  for (let pass = 0; pass < 10; pass += 1) {
    const before = body;
    body = body.replace(WIRE_TAG_RE, () => {
      strippedWireTags += 1;
      return '';
    });
    body = body.replace(FRAMING_TAG_CLOSED_RE, (_full, inner) => {
      neutralizedClosingTags += 1;
      return `&lt;${inner}&gt;`;
    });
    body = body.replace(FRAMING_TAG_UNCLOSED_RE, (_full, inner) => {
      neutralizedClosingTags += 1;
      return `&lt;${inner}`;
    });
    if (body === before) break;
  }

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
    body = `${truncateUtf8Safe(body, keepBytes)}${truncMarker}`;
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

module.exports = {
  SCHEMA_VERSION,
  MAX_DATASET_POINTER_BYTES,
  MAX_DATASET_BUNDLE_BYTES,
  MAX_DATASET_QUERY_OUTPUT_BYTES,
  DEFAULT_FENCE_MAX_BYTES,
  HARD_FENCE_MAX_BYTES,
  DEFAULT_FOUNDRY_TIMEOUT_MS,
  SCRUBBED_ENV_KEYS,
  isEnclaveMode,
  scrubChildEnv,
  buildScrubbedProbeEnv,
  resolveOfflineDataset,
  loadVerifiedDatasetJson,
  lookupModelPricing,
  probeCrewFoundry,
  validateMcpConnectorTemplate,
  fenceExternalMcpPayload,
};
