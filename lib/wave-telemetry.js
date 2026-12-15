'use strict';
/**
 * Zero-dependency Local SQLite Wave-Telemetry & Policy Analytics Store
 * for CrewFlashMob.
 *
 * Records per-wave execution latency, retry counts, checker verdicts, token
 * burn, and estimated USD cost in a local SQLite database
 * (default `.local/wave-telemetry.sqlite`, gitignored, `0o600` POSIX mode).
 *
 * Storage backends:
 * - Primary: Node.js built-in `node:sqlite` (`DatabaseSync`) with strictly
 *   parameterized prepared statements.
 * - Fallback: `sqlite3` CLI via `spawnSync('sqlite3', args, { shell: false,
 *   env: scrubbedEnv })` with `-init /dev/null`, strict input validation,
 *   hex-blob SQL encoding (`CAST(X'...' AS TEXT)`), and hex-encoded row output
 *   for older Node 18/20 runtimes without `node:sqlite`.
 *
 * Security & context-budget invariants:
 * - Fail-closed symlink rejection on DB path, all ancestor directories, SQLite
 *   sidecar files (`-wal`, `-shm`, `-journal`), and `--out` export targets via
 *   `lib/fs-safe.js`.
 * - Zero standby token overhead (loads strictly on demand).
 * - All `summarizeTelemetry` and `recommendWavePolicy` JSON outputs are
 *   strictly capped at `<= 8192` UTF-8 bytes (`MAX_TELEMETRY_OUTPUT_BYTES`)
 *   with deterministic pruning (`truncated`, `omittedCount`). Full datasets are
 *   written only via `exportTelemetry({ outPath })` using `writeAtomicNoFollow`.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { slugOk } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  resolveCrewConfigDir,
  writeAtomicNoFollow,
} = require('./fs-safe');

const SCHEMA_VERSION = 1;
const MAX_TELEMETRY_OUTPUT_BYTES = 8192;
const MAX_HOOK_TELEMETRY_FILE_BYTES = 4 * 1024 * 1024;
const HOOK_SLOW_THRESHOLD_MS = 250;
const DEFAULT_DB_RELATIVE_PATH = path.join('.local', 'wave-telemetry.sqlite');
const ENV_TELEMETRY_DB = 'CREW_FLASHMOB_TELEMETRY_DB';
const DEFAULT_SQLITE_TIMEOUT_MS = 15000;
const MAX_SQLITE_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_BATCH_EVENTS = 2000;
const MAX_SAFE_COUNT = 1e12;
const MAX_RETRY_COUNT = 100000;
const MAX_FILES_OWNED_COUNT = 100000;
const MAX_COST_USD = 1e6;
const MAX_MODEL_FAMILY_LENGTH = 64;
const MAX_REASON_LENGTH = 220;
const DEFAULT_SUMMARY_LIMIT = 20;
const DEFAULT_RETRY_RATE_THRESHOLD = 0.25;
const DEFAULT_REJECTION_RATE_THRESHOLD = 0.25;

const VALID_CHECKER_VERDICTS = Object.freeze(['pass', 'reject', 'error', 'skipped']);
const VALID_CHECKER_VERDICT_SET = new Set(VALID_CHECKER_VERDICTS);
const VALID_BACKENDS = new Set(['auto', 'node:sqlite', 'sqlite3']);
const VALID_EXPORT_FORMATS = new Set(['json', 'ndjson']);

const MODEL_FAMILY_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/i;

const ALLOWED_SQLITE_ENV_VARS = new Set([
  'path',
  'home',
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

const SLICE_SIZE_BANDS = Object.freeze([
  { band: '0', minFiles: 0, maxFiles: 0 },
  { band: '1-2', minFiles: 1, maxFiles: 2 },
  { band: '3-4', minFiles: 3, maxFiles: 4 },
  { band: '5-8', minFiles: 5, maxFiles: 8 },
  { band: '9+', minFiles: 9, maxFiles: null },
]);

// Compact built-in USD-per-1M-tokens fallback tiers used only when
// `estimated_cost_usd` is omitted and `$CREW_CONFIG_DIR/datasets/litellm-model-pricing`
// is unavailable or has no matching entry.
const BUILTIN_MODEL_TIER_PRICING = Object.freeze({
  'claude-opus': Object.freeze({ inputPerMillionUsd: 15.0, outputPerMillionUsd: 75.0, cachedInputPerMillionUsd: 1.5 }),
  'claude-haiku': Object.freeze({ inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0, cachedInputPerMillionUsd: 0.08 }),
  anthropic: Object.freeze({ inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 }),
  openai: Object.freeze({ inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 0.25 }),
  google: Object.freeze({ inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 0.31 }),
  xai: Object.freeze({ inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.75 }),
  default: Object.freeze({ inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0, cachedInputPerMillionUsd: 0.2 }),
});

const SCHEMA_DDL_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS telemetry_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS wave_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recorded_at TEXT NOT NULL,
    flashmob_slug TEXT NOT NULL,
    wave_number INTEGER NOT NULL CHECK (wave_number >= 1),
    slice_id TEXT NOT NULL,
    persona_id TEXT NOT NULL,
    lane TEXT NOT NULL,
    checker_handle TEXT,
    worker_model_family TEXT NOT NULL,
    checker_model_family TEXT,
    latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
    retry_count INTEGER NOT NULL CHECK (retry_count >= 0),
    checker_verdict TEXT NOT NULL CHECK (checker_verdict IN ('pass', 'reject', 'error', 'skipped')),
    input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
    output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
    cached_tokens INTEGER NOT NULL CHECK (cached_tokens >= 0),
    estimated_cost_usd REAL NOT NULL CHECK (estimated_cost_usd >= 0.0),
    files_owned_count INTEGER NOT NULL CHECK (files_owned_count >= 0)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_wave_events_flashmob_wave
    ON wave_events (flashmob_slug, wave_number)`,
  `CREATE INDEX IF NOT EXISTS idx_wave_events_persona_family
    ON wave_events (persona_id, worker_model_family)`,
  `INSERT OR IGNORE INTO telemetry_meta (key, value) VALUES ('schema_version', '${SCHEMA_VERSION}')`,
  `PRAGMA user_version = ${SCHEMA_VERSION}`,
]);

const EVENT_COLUMNS = Object.freeze([
  'id',
  'recorded_at',
  'flashmob_slug',
  'wave_number',
  'slice_id',
  'persona_id',
  'lane',
  'checker_handle',
  'worker_model_family',
  'checker_model_family',
  'latency_ms',
  'retry_count',
  'checker_verdict',
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'estimated_cost_usd',
  'files_owned_count',
]);

const ALLOWED_EVENT_KEYS = new Set([
  'recorded_at', 'recordedAt',
  'flashmob_slug', 'flashmobSlug',
  'wave_number', 'waveNumber',
  'slice_id', 'sliceId',
  'persona_id', 'personaId',
  'lane',
  'checker_handle', 'checkerHandle',
  'worker_model_family', 'workerModelFamily',
  'checker_model_family', 'checkerModelFamily',
  'latency_ms', 'latencyMs',
  'retry_count', 'retryCount',
  'checker_verdict', 'checkerVerdict',
  'input_tokens', 'inputTokens',
  'output_tokens', 'outputTokens',
  'cached_tokens', 'cachedTokens',
  'estimated_cost_usd', 'estimatedCostUsd',
  'files_owned_count', 'filesOwnedCount',
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function roundNum(value, decimals = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function truncateReason(raw) {
  const str = String(raw ?? '').trim();
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : str[i];
    if (out.length > MAX_REASON_LENGTH) break;
  }
  if (out.length <= MAX_REASON_LENGTH) return out;
  return `${out.slice(0, MAX_REASON_LENGTH - 3)}...`;
}

/**
 * Build a minimal allowlisted child environment for `sqlite3` CLI fallback
 * invocations so host secrets, dynamic linker hooks, shell startup files, or
 * `SQLITE_*` overrides are never inherited by the subprocess.
 */
function buildScrubbedSqliteEnv(baseEnv = process.env) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (ALLOWED_SQLITE_ENV_VARS.has(lower) || lower.startsWith('lc_')) {
      env[key] = value;
    }
  }
  env.NO_COLOR = '1';
  return env;
}

let cachedNodeSqlite = undefined;
function tryLoadNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedNodeSqlite = mod;
      return cachedNodeSqlite;
    }
  } catch {
    // Node 18/20 runtimes without built-in node:sqlite fall back to sqlite3 CLI.
  }
  cachedNodeSqlite = null;
  return null;
}

/**
 * Detect which SQLite storage backend will be used (`node:sqlite` or `sqlite3`).
 */
function detectSqliteBackend(options = {}) {
  const requested = options && options.backend !== undefined ? String(options.backend) : 'auto';
  if (!VALID_BACKENDS.has(requested)) {
    throw new Error(`Invalid SQLite backend '${requested}': expected auto, node:sqlite, or sqlite3`);
  }
  if (requested === 'node:sqlite') {
    const mod = tryLoadNodeSqlite();
    if (!mod) {
      throw new Error('Requested backend node:sqlite is not available in this Node.js runtime');
    }
    return 'node:sqlite';
  }
  if (requested === 'sqlite3') {
    return 'sqlite3';
  }
  return tryLoadNodeSqlite() ? 'node:sqlite' : 'sqlite3';
}

/**
 * Resolve the target SQLite DB path from explicit `options.dbPath`,
 * `CREW_FLASHMOB_TELEMETRY_DB`, or `<cwd>/.local/wave-telemetry.sqlite`.
 * Validates against null bytes, control chars, leading-dash paths, and
 * `:memory:`/URI bypass strings.
 */
function resolveTelemetryDbPath(options = {}) {
  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  const hasExplicitCwd = options && options.cwd !== undefined && options.cwd !== null;
  const rawCwd = hasExplicitCwd ? options.cwd : process.cwd();
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0') || hasControlChars(rawCwd)) {
    throw new Error('Invalid cwd: expected a non-empty directory path without control characters');
  }
  const trimmedCwd = rawCwd.trim();
  if (hasExplicitCwd) {
    assertNoAncestorSymlinks(trimmedCwd, 'telemetry working directory');
  }
  const resolvedCwd = path.resolve(trimmedCwd);

  let rawInput = null;
  let isDefaultPath = false;
  if (options && options.dbPath !== undefined && options.dbPath !== null && String(options.dbPath).trim() !== '') {
    if (typeof options.dbPath !== 'string') {
      throw new Error('Invalid dbPath: expected a non-empty file path string');
    }
    rawInput = options.dbPath.trim();
  } else if (typeof env[ENV_TELEMETRY_DB] === 'string' && env[ENV_TELEMETRY_DB].trim() !== '') {
    rawInput = env[ENV_TELEMETRY_DB].trim();
  } else {
    isDefaultPath = true;
    rawInput = DEFAULT_DB_RELATIVE_PATH;
  }

  if (
    !rawInput ||
    rawInput.includes('\0') ||
    hasControlChars(rawInput) ||
    rawInput.startsWith('-') ||
    rawInput === ':memory:' ||
    rawInput.startsWith('file:')
  ) {
    throw new Error(`Invalid telemetry dbPath: '${rawInput}'`);
  }

  // Keep raw relative segments concatenated with `trimmedCwd` BEFORE `path.resolve` so
  // relative `..` traversal through a symlink fails closed.
  let rawPath;
  let resolved;
  if (isDefaultPath) {
    assertNoAncestorSymlinks(trimmedCwd, 'telemetry working directory');
    rawPath = `${trimmedCwd}${path.sep}${DEFAULT_DB_RELATIVE_PATH}`;
    resolved = path.resolve(resolvedCwd, DEFAULT_DB_RELATIVE_PATH);
  } else if (hasExplicitCwd && !path.isAbsolute(rawInput)) {
    rawPath = `${trimmedCwd}${path.sep}${rawInput}`;
    resolved = path.resolve(resolvedCwd, rawInput);
  } else {
    rawPath = rawInput;
    resolved = path.resolve(rawInput);
  }

  assertNoAncestorSymlinks(rawPath, 'telemetry db');
  if (resolved.startsWith('-')) {
    throw new Error(`Invalid telemetry dbPath: resolved path must not start with '-' (${resolved})`);
  }
  const existing = assertNotSymlinkIfExists(resolved, 'telemetry db');
  if (existing && !existing.isFile()) {
    throw new Error(`Invalid telemetry dbPath: must be a regular file (${resolved})`);
  }

  // Reject symlinked SQLite sidecar files before opening/writing.
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecarPath = `${resolved}${suffix}`;
    const sidecarSt = assertNotSymlinkIfExists(sidecarPath, `telemetry db sidecar (${suffix})`);
    if (sidecarSt && !sidecarSt.isFile()) {
      throw new Error(`Invalid telemetry db sidecar: must be a regular file (${sidecarPath})`);
    }
  }

  return { rawPath, resolved, exists: Boolean(existing) };
}

function chmodFileNoFollow(targetPath, mode, label) {
  const st = assertNotSymlinkIfExists(targetPath, label);
  if (!st) return;
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${targetPath})`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(targetPath, flags);
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid ${label}: must be a regular file (${targetPath})`);
    }
    fs.fchmodSync(fd, mode);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlink for ${label}: ${targetPath}`);
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors after fchmod.
      }
    }
  }
}

function enforceDbFilePermissions(resolvedDbPath) {
  if (process.platform === 'win32') return;
  chmodFileNoFollow(resolvedDbPath, 0o600, 'telemetry db');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecarPath = `${resolvedDbPath}${suffix}`;
    chmodFileNoFollow(sidecarPath, 0o600, `telemetry db sidecar (${suffix})`);
  }
}

function ensureDbFileSafeForWrite(resolvedDbPath) {
  assertNoAncestorSymlinks(resolvedDbPath, 'telemetry db');
  const dir = path.dirname(resolvedDbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(resolvedDbPath, 'telemetry db');
  const dirSt = assertNotSymlinkIfExists(dir, 'telemetry db directory');
  if (!dirSt || !dirSt.isDirectory()) {
    throw new Error(`Invalid telemetry db directory: ${dir}`);
  }

  const existing = assertNotSymlinkIfExists(resolvedDbPath, 'telemetry db');
  if (!existing) {
    const openFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_RDWR |
      (fs.constants.O_NOFOLLOW || 0);
    try {
      const fd = fs.openSync(resolvedDbPath, openFlags, 0o600);
      fs.closeSync(fd);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      const raced = assertNotSymlinkIfExists(resolvedDbPath, 'telemetry db');
      if (!raced || !raced.isFile()) {
        throw new Error(`Invalid telemetry dbPath: must be a regular file (${resolvedDbPath})`);
      }
    }
  } else if (!existing.isFile()) {
    throw new Error(`Invalid telemetry dbPath: must be a regular file (${resolvedDbPath})`);
  }

  enforceDbFilePermissions(resolvedDbPath);
}

/**
 * Safely encode a validated primitive JS value into a SQL literal for the
 * `sqlite3` CLI fallback. Strings are encoded exclusively as hex blobs cast to
 * TEXT (`CAST(X'...' AS TEXT)`) so quotes, semicolons, comments, newlines, and
 * sqlite3 dot-commands can never break out of SQL literal context.
 */
function encodeSqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Refusing non-finite numeric SQL literal: ${value}`);
    }
    return String(value);
  }
  if (typeof value === 'string') {
    if (value.length === 0) return "''";
    const hex = Buffer.from(value, 'utf8').toString('hex');
    return `CAST(X'${hex}' AS TEXT)`;
  }
  throw new TypeError(`Unsupported SQL literal type: ${typeof value}`);
}

function sqlHexTextExpr(columnName) {
  return `CASE WHEN ${columnName} IS NULL THEN 'NULL' ELSE 'S:' || hex(CAST(${columnName} AS BLOB)) END`;
}

function decodeHexTextCell(cell) {
  if (cell === 'NULL') return null;
  if (!cell.startsWith('S:')) {
    throw new Error(`Unexpected sqlite3 encoded text cell: '${cell.slice(0, 32)}'`);
  }
  const hex = cell.slice(2);
  if (hex.length === 0) return '';
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('Corrupt hex cell returned by sqlite3 CLI');
  }
  return Buffer.from(hex, 'hex').toString('utf8');
}

function runSqliteCli(resolvedDbPath, sqlScript, options = {}) {
  const env = buildScrubbedSqliteEnv(options.env);
  const timeoutMs =
    Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_SQLITE_TIMEOUT_MS;
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const args = [
    '-init', nullDev,
    '-bail',
    '-batch',
    '-noheader',
    '-separator', '|',
    '-cmd', '.timeout 5000',
  ];
  if (options.readOnly === true) {
    args.push('-readonly');
  }
  args.push('--', resolvedDbPath);
  const res = spawnSync('sqlite3', args, {
    input: `${sqlScript}\n`,
    encoding: 'utf8',
    shell: false,
    env,
    timeout: timeoutMs,
    maxBuffer: MAX_SQLITE_STDOUT_BYTES,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`Failed to execute sqlite3 CLI fallback: ${res.error.message}`);
  }
  if (res.signal) {
    throw new Error(`sqlite3 CLI fallback terminated by signal ${res.signal}`);
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr || '').trim();
    throw new Error(`sqlite3 CLI fallback exited with status ${res.status}${stderr ? `: ${stderr}` : ''}`);
  }
  return String(res.stdout || '');
}

const READ_SCHEMA_VERSION_CLI_SQL =
  "SELECT CASE WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'telemetry_meta') " +
  `THEN COALESCE((SELECT ${sqlHexTextExpr('value')} FROM telemetry_meta WHERE key = 'schema_version'), 'NULL') ` +
  "ELSE 'MISSING_TABLE' END;";

function parseSchemaVersionCheckCell(cell, { allowMissingTable = false } = {}) {
  if (cell === 'MISSING_TABLE') {
    if (allowMissingTable) return null;
    throw new Error(`Unsupported wave-telemetry schema_version 'missing' (expected ${SCHEMA_VERSION})`);
  }
  const rawVersion = cell !== null && cell !== undefined ? decodeHexTextCell(cell) : null;
  const foundVersion = rawVersion !== null ? Number(rawVersion) : NaN;
  if (!Number.isInteger(foundVersion) || foundVersion !== SCHEMA_VERSION) {
    throw new Error(
      `Unsupported wave-telemetry schema_version '${rawVersion ?? 'missing'}' (expected ${SCHEMA_VERSION})`
    );
  }
  return foundVersion;
}

function verifySchemaVersionNodeSqlite(db) {
  db.exec('PRAGMA busy_timeout = 5000');
  const tableRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'telemetry_meta'")
    .get();
  if (!tableRow) {
    throw new Error(`Unsupported wave-telemetry schema_version 'missing' (expected ${SCHEMA_VERSION})`);
  }
  const row = db
    .prepare("SELECT value FROM telemetry_meta WHERE key = 'schema_version'")
    .get();
  const foundVersion = row ? Number(row.value) : NaN;
  if (!Number.isInteger(foundVersion) || foundVersion !== SCHEMA_VERSION) {
    throw new Error(
      `Unsupported wave-telemetry schema_version '${row ? row.value : 'missing'}' (expected ${SCHEMA_VERSION})`
    );
  }
}

function verifySchemaVersionSqliteCli(resolvedDbPath, options) {
  const stdout = runSqliteCli(resolvedDbPath, READ_SCHEMA_VERSION_CLI_SQL, {
    ...options,
    readOnly: true,
  }).trim();
  const lines = stdout ? stdout.split(/\r?\n/).filter((l) => l.length > 0) : [];
  const cell = lines.length > 0 ? lines[lines.length - 1] : null;
  parseSchemaVersionCheckCell(cell, { allowMissingTable: false });
}

function initSchemaNodeSqlite(db) {
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const stmt of SCHEMA_DDL_STATEMENTS) {
      db.exec(stmt);
    }
    const row = db
      .prepare("SELECT value FROM telemetry_meta WHERE key = 'schema_version'")
      .get();
    const foundVersion = row ? Number(row.value) : NaN;
    if (!Number.isInteger(foundVersion) || foundVersion !== SCHEMA_VERSION) {
      throw new Error(
        `Unsupported wave-telemetry schema_version '${row ? row.value : 'missing'}' (expected ${SCHEMA_VERSION})`
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction was not active.
    }
    throw err;
  }
}

function initSchemaSqliteCli(resolvedDbPath, options) {
  // Check existing schema_version read-only BEFORE running DDL / PRAGMA user_version
  // so opening a future-version DB never mutates it (parity with node:sqlite rollback).
  const st = assertNotSymlinkIfExists(resolvedDbPath, 'telemetry db');
  if (st && st.isFile() && st.size > 0) {
    const preStdout = runSqliteCli(resolvedDbPath, READ_SCHEMA_VERSION_CLI_SQL, {
      ...options,
      readOnly: true,
    }).trim();
    const preLines = preStdout ? preStdout.split(/\r?\n/).filter((l) => l.length > 0) : [];
    const preCell = preLines.length > 0 ? preLines[preLines.length - 1] : null;
    parseSchemaVersionCheckCell(preCell, { allowMissingTable: true });
  }

  const sql = [
    'BEGIN IMMEDIATE;',
    ...SCHEMA_DDL_STATEMENTS.map((s) => `${s};`),
    'COMMIT;',
    `SELECT ${sqlHexTextExpr('value')} FROM telemetry_meta WHERE key = 'schema_version';`,
  ].join('\n');
  const stdout = runSqliteCli(resolvedDbPath, sql, options).trim();
  const lines = stdout ? stdout.split(/\r?\n/).filter((l) => l.length > 0) : [];
  const rawVersion = lines.length > 0 ? decodeHexTextCell(lines[lines.length - 1]) : null;
  const foundVersion = rawVersion !== null ? Number(rawVersion) : NaN;
  if (!Number.isInteger(foundVersion) || foundVersion !== SCHEMA_VERSION) {
    throw new Error(
      `Unsupported wave-telemetry schema_version '${rawVersion ?? 'missing'}' (expected ${SCHEMA_VERSION})`
    );
  }
}

function pickField(obj, snakeKey, camelKey) {
  const hasSnake = Object.prototype.hasOwnProperty.call(obj, snakeKey) && obj[snakeKey] !== undefined;
  const hasCamel = camelKey && Object.prototype.hasOwnProperty.call(obj, camelKey) && obj[camelKey] !== undefined;
  if (hasSnake && hasCamel && obj[snakeKey] !== obj[camelKey]) {
    throw new Error(`Conflicting values for '${snakeKey}' and '${camelKey}'`);
  }
  if (hasSnake) return obj[snakeKey];
  if (hasCamel) return obj[camelKey];
  return undefined;
}

function validateRequiredSlug(value, fieldName) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected slug string`);
  }
  const trimmed = value.trim();
  if (!slugOk(trimmed)) {
    throw new Error(
      `Invalid ${fieldName} '${trimmed.slice(0, 48)}': expected lowercase slug (2..48 chars, [a-z0-9-])`
    );
  }
  return trimmed;
}

function validateOptionalSlug(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  return validateRequiredSlug(value, fieldName);
}

function validateModelFamily(value, fieldName, allowNull) {
  if (value === undefined) {
    return allowNull ? null : 'unknown';
  }
  if (value === null || value === '') {
    if (allowNull) return null;
    throw new Error(`Invalid ${fieldName}: expected non-empty model family identifier`);
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected string`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_MODEL_FAMILY_LENGTH ||
    hasControlChars(trimmed) ||
    !MODEL_FAMILY_RE.test(trimmed)
  ) {
    throw new Error(`Invalid ${fieldName}: '${trimmed.slice(0, 48)}'`);
  }
  return trimmed.toLowerCase();
}

function validateNonNegativeInt(value, fieldName, defaultValue, maxValue = MAX_SAFE_COUNT) {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${fieldName}: expected non-negative safe integer`);
  }
  if (value < 0 || value > maxValue) {
    throw new Error(`Invalid ${fieldName}: must be between 0 and ${maxValue}`);
  }
  return value;
}

function validateLatencyMs(value) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Invalid latency_ms: expected non-negative finite number');
  }
  if (value < 0 || value > MAX_SAFE_COUNT) {
    throw new Error(`Invalid latency_ms: must be between 0 and ${MAX_SAFE_COUNT}`);
  }
  return Math.round(value);
}

function validateCostUsd(value) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Invalid estimated_cost_usd: expected non-negative finite number');
  }
  if (value < 0 || value > MAX_COST_USD) {
    throw new Error(`Invalid estimated_cost_usd: must be between 0 and ${MAX_COST_USD}`);
  }
  return roundNum(value, 8);
}

function resolveBuiltinTierPricing(modelFamily) {
  const norm = typeof modelFamily === 'string' ? modelFamily.trim().toLowerCase() : '';
  if (norm.includes('opus')) return { tier: 'claude-opus', rates: BUILTIN_MODEL_TIER_PRICING['claude-opus'] };
  if (norm.includes('haiku')) return { tier: 'claude-haiku', rates: BUILTIN_MODEL_TIER_PRICING['claude-haiku'] };
  if (norm.includes('claude') || norm.includes('anthropic') || norm.includes('sonnet')) {
    return { tier: 'anthropic', rates: BUILTIN_MODEL_TIER_PRICING.anthropic };
  }
  if (norm.includes('gpt') || norm.includes('codex') || norm.includes('openai') || /^o[134](?:$|-)/.test(norm)) {
    return { tier: 'openai', rates: BUILTIN_MODEL_TIER_PRICING.openai };
  }
  if (norm.includes('gemini') || norm.includes('google')) {
    return { tier: 'google', rates: BUILTIN_MODEL_TIER_PRICING.google };
  }
  if (norm.includes('grok') || norm.includes('xai')) {
    return { tier: 'xai', rates: BUILTIN_MODEL_TIER_PRICING.xai };
  }
  return { tier: 'default', rates: BUILTIN_MODEL_TIER_PRICING.default };
}

/**
 * Estimate wave USD cost from token counts and model/family identifier.
 * Consults `$CREW_CONFIG_DIR/datasets/litellm-model-pricing` strictly on demand
 * via `lib/crew-infra.js` (SHA-256 verified, zero network I/O), falling back
 * cleanly to compact built-in tier estimates when absent or unmatched.
 */
function estimateWaveCostUsd(usage = {}, options = {}) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const modelFamily =
    u.worker_model_family ??
    u.workerModelFamily ??
    u.model ??
    'unknown';
  const inputTokens = Number(u.input_tokens ?? u.inputTokens ?? 0);
  const outputTokens = Number(u.output_tokens ?? u.outputTokens ?? 0);
  const cachedTokens = Number(u.cached_tokens ?? u.cachedTokens ?? 0);

  if (
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    !Number.isFinite(cachedTokens) ||
    inputTokens < 0 ||
    outputTokens < 0 ||
    cachedTokens < 0
  ) {
    throw new Error('Invalid token counts for cost estimation: expected non-negative finite numbers');
  }

  if (inputTokens === 0 && outputTokens === 0 && cachedTokens === 0) {
    return {
      estimatedCostUsd: 0,
      source: 'zero-tokens',
      model: typeof modelFamily === 'string' ? modelFamily.trim().toLowerCase() : 'unknown',
      datasetVersion: null,
      rates: null,
    };
  }

  let rates = null;
  let source = 'builtin-tier-fallback';
  let matchedModel = null;
  let datasetVersion = null;

  if (options.useOfflineDataset !== false) {
    try {
      // Lazy-require strictly on demand so telemetry has zero standby overhead.
      const { lookupModelPricing } = require('./crew-infra');
      const pricing = lookupModelPricing(modelFamily, {
        env: options.env,
        crewConfigDir: options.crewConfigDir,
        cache: options.pricingCache,
      });
      if (pricing && pricing.available) {
        rates = {
          inputPerMillionUsd: pricing.inputPerMillionUsd,
          outputPerMillionUsd: pricing.outputPerMillionUsd,
          cachedInputPerMillionUsd: pricing.cachedInputPerMillionUsd,
        };
        source = pricing.source;
        matchedModel = pricing.model;
        datasetVersion = pricing.datasetVersion || null;
      }
    } catch {
      // Fall back cleanly to compact built-in tier estimates if dataset lookup fails.
    }
  }

  if (!rates) {
    const builtin = resolveBuiltinTierPricing(modelFamily);
    rates = builtin.rates;
    matchedModel = builtin.tier;
  }

  const rawCost =
    (inputTokens * rates.inputPerMillionUsd +
      outputTokens * rates.outputPerMillionUsd +
      cachedTokens * rates.cachedInputPerMillionUsd) /
    1_000_000;
  const clamped = Math.min(MAX_COST_USD, Math.max(0, rawCost));

  return {
    estimatedCostUsd: roundNum(clamped, 8),
    source,
    model: matchedModel,
    datasetVersion,
    rates,
  };
}

function validateRecordedAt(value) {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== 'string') {
    throw new Error('Invalid recorded_at: expected ISO-8601 timestamp string');
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || hasControlChars(trimmed)) {
    throw new Error('Invalid recorded_at: expected ISO-8601 timestamp string');
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw new Error(`Invalid recorded_at timestamp: '${trimmed}'`);
  }
  return new Date(parsedMs).toISOString();
}

/**
 * Validate and normalize a single wave telemetry event (accepting snake_case
 * or camelCase field names). Fails closed on unknown keys, invalid slugs,
 * invalid checker verdicts, or negative/NaN/non-finite numeric values.
 */
function validateWaveEvent(rawEvent, options = {}) {
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) {
    throw new Error('Invalid wave telemetry event: expected a plain object');
  }
  for (const key of Object.keys(rawEvent)) {
    if (!ALLOWED_EVENT_KEYS.has(key)) {
      throw new Error(`Unknown field '${key}' in wave telemetry event`);
    }
  }

  const recorded_at = validateRecordedAt(pickField(rawEvent, 'recorded_at', 'recordedAt'));
  const flashmob_slug = validateRequiredSlug(
    pickField(rawEvent, 'flashmob_slug', 'flashmobSlug'),
    'flashmob_slug'
  );
  const rawWave = pickField(rawEvent, 'wave_number', 'waveNumber');
  const wave_number = rawWave === undefined ? 1 : validateNonNegativeInt(rawWave, 'wave_number', 1, 1000000);
  if (wave_number < 1) {
    throw new Error('Invalid wave_number: must be an integer >= 1');
  }
  const slice_id = validateRequiredSlug(pickField(rawEvent, 'slice_id', 'sliceId'), 'slice_id');
  const persona_id = validateRequiredSlug(pickField(rawEvent, 'persona_id', 'personaId'), 'persona_id');
  const rawLane = pickField(rawEvent, 'lane', null);
  const lane = rawLane === undefined ? 'implement' : validateRequiredSlug(rawLane, 'lane');
  const checker_handle = validateOptionalSlug(
    pickField(rawEvent, 'checker_handle', 'checkerHandle'),
    'checker_handle'
  );
  const worker_model_family = validateModelFamily(
    pickField(rawEvent, 'worker_model_family', 'workerModelFamily'),
    'worker_model_family',
    false
  );
  const checker_model_family = validateModelFamily(
    pickField(rawEvent, 'checker_model_family', 'checkerModelFamily'),
    'checker_model_family',
    true
  );
  const latency_ms = validateLatencyMs(pickField(rawEvent, 'latency_ms', 'latencyMs'));
  const retry_count = validateNonNegativeInt(
    pickField(rawEvent, 'retry_count', 'retryCount'),
    'retry_count',
    0,
    MAX_RETRY_COUNT
  );
  const rawVerdict = pickField(rawEvent, 'checker_verdict', 'checkerVerdict');
  let checker_verdict = 'skipped';
  if (rawVerdict !== undefined) {
    if (typeof rawVerdict !== 'string' || !VALID_CHECKER_VERDICT_SET.has(rawVerdict.trim())) {
      throw new Error(
        `Invalid checker_verdict '${String(rawVerdict)}': expected one of ${VALID_CHECKER_VERDICTS.join(', ')}`
      );
    }
    checker_verdict = rawVerdict.trim();
  }
  const input_tokens = validateNonNegativeInt(
    pickField(rawEvent, 'input_tokens', 'inputTokens'),
    'input_tokens',
    0
  );
  const output_tokens = validateNonNegativeInt(
    pickField(rawEvent, 'output_tokens', 'outputTokens'),
    'output_tokens',
    0
  );
  const cached_tokens = validateNonNegativeInt(
    pickField(rawEvent, 'cached_tokens', 'cachedTokens'),
    'cached_tokens',
    0
  );
  const rawCost = pickField(rawEvent, 'estimated_cost_usd', 'estimatedCostUsd');
  let estimated_cost_usd;
  if (rawCost !== undefined) {
    estimated_cost_usd = validateCostUsd(rawCost);
  } else if (input_tokens > 0 || output_tokens > 0 || cached_tokens > 0) {
    estimated_cost_usd = estimateWaveCostUsd(
      {
        worker_model_family,
        input_tokens,
        output_tokens,
        cached_tokens,
      },
      options
    ).estimatedCostUsd;
  } else {
    estimated_cost_usd = 0;
  }
  const files_owned_count = validateNonNegativeInt(
    pickField(rawEvent, 'files_owned_count', 'filesOwnedCount'),
    'files_owned_count',
    0,
    MAX_FILES_OWNED_COUNT
  );

  return {
    recorded_at,
    flashmob_slug,
    wave_number,
    slice_id,
    persona_id,
    lane,
    checker_handle,
    worker_model_family,
    checker_model_family,
    latency_ms,
    retry_count,
    checker_verdict,
    input_tokens,
    output_tokens,
    cached_tokens,
    estimated_cost_usd,
    files_owned_count,
  };
}

function normalizeFilterOptions(options = {}) {
  const rawFlashmob =
    options.flashmob !== undefined ? options.flashmob : options.flashmobSlug;
  const rawPersona =
    options.persona !== undefined ? options.persona : options.personaId;
  const flashmob =
    rawFlashmob !== undefined && rawFlashmob !== null && rawFlashmob !== ''
      ? validateRequiredSlug(rawFlashmob, 'flashmob')
      : null;
  const persona =
    rawPersona !== undefined && rawPersona !== null && rawPersona !== ''
      ? validateRequiredSlug(rawPersona, 'persona')
      : null;
  return { flashmob, persona };
}

function insertEventsNodeSqlite(resolvedDbPath, events) {
  const { DatabaseSync } = tryLoadNodeSqlite();
  const db = new DatabaseSync(resolvedDbPath);
  try {
    initSchemaNodeSqlite(db);
    const stmt = db.prepare(`
      INSERT INTO wave_events (
        recorded_at, flashmob_slug, wave_number, slice_id, persona_id, lane,
        checker_handle, worker_model_family, checker_model_family,
        latency_ms, retry_count, checker_verdict,
        input_tokens, output_tokens, cached_tokens, estimated_cost_usd,
        files_owned_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ids = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of events) {
        const res = stmt.run(
          ev.recorded_at,
          ev.flashmob_slug,
          ev.wave_number,
          ev.slice_id,
          ev.persona_id,
          ev.lane,
          ev.checker_handle,
          ev.worker_model_family,
          ev.checker_model_family,
          ev.latency_ms,
          ev.retry_count,
          ev.checker_verdict,
          ev.input_tokens,
          ev.output_tokens,
          ev.cached_tokens,
          ev.estimated_cost_usd,
          ev.files_owned_count
        );
        ids.push(Number(res.lastInsertRowid));
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if not in transaction.
      }
      throw err;
    }
    return ids;
  } finally {
    db.close();
  }
}

function insertEventsNodeSqliteDeduplicated(resolvedDbPath, events) {
  const { DatabaseSync } = tryLoadNodeSqlite();
  const db = new DatabaseSync(resolvedDbPath);
  try {
    initSchemaNodeSqlite(db);
    const existsStmt = db.prepare(
      'SELECT 1 FROM wave_events WHERE flashmob_slug = ? AND slice_id = ? AND wave_number = ? LIMIT 1'
    );
    const insertStmt = db.prepare(`
      INSERT INTO wave_events (
        recorded_at, flashmob_slug, wave_number, slice_id, persona_id, lane,
        checker_handle, worker_model_family, checker_model_family,
        latency_ms, retry_count, checker_verdict,
        input_tokens, output_tokens, cached_tokens, estimated_cost_usd,
        files_owned_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ids = [];
    let skippedDuplicates = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of events) {
        const hit = existsStmt.get(ev.flashmob_slug, ev.slice_id, ev.wave_number);
        if (hit) {
          skippedDuplicates += 1;
          continue;
        }
        const res = insertStmt.run(
          ev.recorded_at,
          ev.flashmob_slug,
          ev.wave_number,
          ev.slice_id,
          ev.persona_id,
          ev.lane,
          ev.checker_handle,
          ev.worker_model_family,
          ev.checker_model_family,
          ev.latency_ms,
          ev.retry_count,
          ev.checker_verdict,
          ev.input_tokens,
          ev.output_tokens,
          ev.cached_tokens,
          ev.estimated_cost_usd,
          ev.files_owned_count
        );
        ids.push(Number(res.lastInsertRowid));
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if not in transaction.
      }
      throw err;
    }
    return { ids, skippedDuplicates };
  } finally {
    db.close();
  }
}

function insertEventsSqliteCli(resolvedDbPath, events, options) {
  initSchemaSqliteCli(resolvedDbPath, options);
  const lines = ['BEGIN IMMEDIATE;'];
  for (const ev of events) {
    const vals = [
      ev.recorded_at,
      ev.flashmob_slug,
      ev.wave_number,
      ev.slice_id,
      ev.persona_id,
      ev.lane,
      ev.checker_handle,
      ev.worker_model_family,
      ev.checker_model_family,
      ev.latency_ms,
      ev.retry_count,
      ev.checker_verdict,
      ev.input_tokens,
      ev.output_tokens,
      ev.cached_tokens,
      ev.estimated_cost_usd,
      ev.files_owned_count,
    ].map(encodeSqlLiteral);
    lines.push(
      `INSERT INTO wave_events (` +
        `recorded_at, flashmob_slug, wave_number, slice_id, persona_id, lane, ` +
        `checker_handle, worker_model_family, checker_model_family, ` +
        `latency_ms, retry_count, checker_verdict, ` +
        `input_tokens, output_tokens, cached_tokens, estimated_cost_usd, ` +
        `files_owned_count` +
        `) VALUES (${vals.join(', ')});`
    );
    lines.push('SELECT last_insert_rowid();');
  }
  lines.push('COMMIT;');
  const stdout = runSqliteCli(resolvedDbPath, lines.join('\n'), options).trim();
  const ids = stdout
    ? stdout
        .split(/\r?\n/)
        .filter((l) => l.length > 0)
        .map((line) => {
          const id = Number(line);
          if (!Number.isSafeInteger(id) || id < 1) {
            throw new Error(`Unexpected rowid returned by sqlite3 CLI: '${line}'`);
          }
          return id;
        })
    : [];
  if (ids.length !== events.length) {
    throw new Error(`sqlite3 CLI inserted ${ids.length} rows, expected ${events.length}`);
  }
  return ids;
}

function requireFiniteDbNumber(raw, colName) {
  if (raw === null || raw === undefined || raw === '') {
    throw new Error(`Corrupt telemetry DB: column '${colName}' is empty or null`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Corrupt telemetry DB: column '${colName}' is not a valid non-negative finite number`);
  }
  return num;
}

function normalizeRow(row) {
  return {
    id: requireFiniteDbNumber(row.id, 'id'),
    recorded_at: String(row.recorded_at),
    flashmob_slug: String(row.flashmob_slug),
    wave_number: requireFiniteDbNumber(row.wave_number, 'wave_number'),
    slice_id: String(row.slice_id),
    persona_id: String(row.persona_id),
    lane: String(row.lane),
    checker_handle: row.checker_handle === null || row.checker_handle === undefined ? null : String(row.checker_handle),
    worker_model_family: String(row.worker_model_family),
    checker_model_family:
      row.checker_model_family === null || row.checker_model_family === undefined
        ? null
        : String(row.checker_model_family),
    latency_ms: requireFiniteDbNumber(row.latency_ms, 'latency_ms'),
    retry_count: requireFiniteDbNumber(row.retry_count, 'retry_count'),
    checker_verdict: String(row.checker_verdict),
    input_tokens: requireFiniteDbNumber(row.input_tokens, 'input_tokens'),
    output_tokens: requireFiniteDbNumber(row.output_tokens, 'output_tokens'),
    cached_tokens: requireFiniteDbNumber(row.cached_tokens, 'cached_tokens'),
    estimated_cost_usd: requireFiniteDbNumber(row.estimated_cost_usd, 'estimated_cost_usd'),
    files_owned_count: requireFiniteDbNumber(row.files_owned_count, 'files_owned_count'),
  };
}

function queryEventsNodeSqlite(resolvedDbPath, filter) {
  const { DatabaseSync } = tryLoadNodeSqlite();
  const db = new DatabaseSync(resolvedDbPath, { readOnly: true });
  try {
    verifySchemaVersionNodeSqlite(db);
    const clauses = [];
    const params = [];
    if (filter.flashmob) {
      clauses.push('flashmob_slug = ?');
      params.push(filter.flashmob);
    }
    if (filter.persona) {
      clauses.push('persona_id = ?');
      params.push(filter.persona);
    }
    const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT ${EVENT_COLUMNS.join(', ')} FROM wave_events${whereSql} ORDER BY id ASC`;
    const rows = db.prepare(sql).all(...params);
    return rows.map(normalizeRow);
  } finally {
    db.close();
  }
}

function queryEventsSqliteCli(resolvedDbPath, filter, options) {
  verifySchemaVersionSqliteCli(resolvedDbPath, options);
  const clauses = [];
  if (filter.flashmob) {
    clauses.push(`flashmob_slug = ${encodeSqlLiteral(filter.flashmob)}`);
  }
  if (filter.persona) {
    clauses.push(`persona_id = ${encodeSqlLiteral(filter.persona)}`);
  }
  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  const selectExprs = [
    'id',
    sqlHexTextExpr('recorded_at'),
    sqlHexTextExpr('flashmob_slug'),
    'wave_number',
    sqlHexTextExpr('slice_id'),
    sqlHexTextExpr('persona_id'),
    sqlHexTextExpr('lane'),
    sqlHexTextExpr('checker_handle'),
    sqlHexTextExpr('worker_model_family'),
    sqlHexTextExpr('checker_model_family'),
    'latency_ms',
    'retry_count',
    sqlHexTextExpr('checker_verdict'),
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'estimated_cost_usd',
    'files_owned_count',
  ];
  const sql = `SELECT ${selectExprs.join(', ')} FROM wave_events${whereSql} ORDER BY id ASC;`;
  const stdout = runSqliteCli(resolvedDbPath, sql, { ...options, readOnly: true });
  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  const rows = [];
  for (const line of lines) {
    const parts = line.split('|');
    if (parts.length !== EVENT_COLUMNS.length) {
      throw new Error(`Unexpected sqlite3 row column count: got ${parts.length}, expected ${EVENT_COLUMNS.length}`);
    }
    rows.push(
      normalizeRow({
        id: parts[0],
        recorded_at: decodeHexTextCell(parts[1]),
        flashmob_slug: decodeHexTextCell(parts[2]),
        wave_number: parts[3],
        slice_id: decodeHexTextCell(parts[4]),
        persona_id: decodeHexTextCell(parts[5]),
        lane: decodeHexTextCell(parts[6]),
        checker_handle: decodeHexTextCell(parts[7]),
        worker_model_family: decodeHexTextCell(parts[8]),
        checker_model_family: decodeHexTextCell(parts[9]),
        latency_ms: parts[10],
        retry_count: parts[11],
        checker_verdict: decodeHexTextCell(parts[12]),
        input_tokens: parts[13],
        output_tokens: parts[14],
        cached_tokens: parts[15],
        estimated_cost_usd: parts[16],
        files_owned_count: parts[17],
      })
    );
  }
  return rows;
}

/**
 * Ensure the SQLite telemetry database and `schema_version = 1` schema exist
 * on disk with `0o600` POSIX permissions and fail-closed symlink validation.
 */
function initTelemetryDb(options = {}) {
  const backend = detectSqliteBackend(options);
  const { resolved } = resolveTelemetryDbPath(options);
  ensureDbFileSafeForWrite(resolved);
  try {
    if (backend === 'node:sqlite') {
      const { DatabaseSync } = tryLoadNodeSqlite();
      const db = new DatabaseSync(resolved);
      try {
        initSchemaNodeSqlite(db);
      } finally {
        db.close();
      }
    } else {
      initSchemaSqliteCli(resolved, options);
    }
  } finally {
    enforceDbFilePermissions(resolved);
  }
  return { schemaVersion: SCHEMA_VERSION, dbPath: resolved, backend };
}

/**
 * Record one or more wave events atomically inside a single SQLite transaction.
 */
function recordWaveEvents(eventsInput, options = {}) {
  const list = Array.isArray(eventsInput) ? eventsInput : [eventsInput];
  if (list.length === 0) {
    throw new Error('Cannot record empty wave events batch');
  }
  if (list.length > MAX_BATCH_EVENTS) {
    throw new Error(`Wave events batch size ${list.length} exceeds maximum ${MAX_BATCH_EVENTS}`);
  }
  const pricingCache = { loaded: false, dataset: null };
  const validationOpts = { ...options, pricingCache };
  const normalized = list.map((ev) => validateWaveEvent(ev, validationOpts));
  const backend = detectSqliteBackend(options);
  const { resolved } = resolveTelemetryDbPath(options);
  ensureDbFileSafeForWrite(resolved);

  let ids;
  try {
    ids =
      backend === 'node:sqlite'
        ? insertEventsNodeSqlite(resolved, normalized)
        : insertEventsSqliteCli(resolved, normalized, options);
  } finally {
    enforceDbFilePermissions(resolved);
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    backend,
    recordedCount: ids.length,
    ids,
  };
}

/**
 * Convenience wrapper to record a single wave event.
 */
function recordWaveEvent(eventInput, options = {}) {
  if (Array.isArray(eventInput)) {
    throw new Error('recordWaveEvent expects a single event object; use recordWaveEvents for arrays');
  }
  return recordWaveEvents([eventInput], options);
}

/**
 * Idempotently record wave events deduplicated by `(flashmob_slug, slice_id, wave_number)`.
 * Safe for repeated Stop / SessionEnd hooks, `board audit`, and `wave ingest-output`.
 */
function recordWaveEventsDeduplicated(eventsInput, options = {}) {
  const list = Array.isArray(eventsInput) ? eventsInput : [eventsInput];
  const backend = detectSqliteBackend(options);
  if (list.length === 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      ok: true,
      backend,
      recordedCount: 0,
      skippedDuplicates: 0,
      ids: [],
    };
  }
  if (list.length > MAX_BATCH_EVENTS) {
    throw new Error(`Wave events batch size ${list.length} exceeds maximum ${MAX_BATCH_EVENTS}`);
  }
  const pricingCache = { loaded: false, dataset: null };
  const validationOpts = { ...options, pricingCache };
  const normalizedAll = list.map((ev) => validateWaveEvent(ev, validationOpts));

  // Deduplicate within batch first on `(flashmob_slug, slice_id, wave_number)`
  const seenBatchKeys = new Set();
  const dedupedBatch = [];
  let batchDupes = 0;
  for (const ev of normalizedAll) {
    const key = `${ev.flashmob_slug}\0${ev.slice_id}\0${ev.wave_number}`;
    if (seenBatchKeys.has(key)) {
      batchDupes += 1;
      continue;
    }
    seenBatchKeys.add(key);
    dedupedBatch.push(ev);
  }

  const { resolved } = resolveTelemetryDbPath(options);
  ensureDbFileSafeForWrite(resolved);

  let ids = [];
  let dbDupes = 0;
  try {
    if (backend === 'node:sqlite') {
      const res = insertEventsNodeSqliteDeduplicated(resolved, dedupedBatch);
      ids = res.ids;
      dbDupes = res.skippedDuplicates;
    } else {
      initSchemaSqliteCli(resolved, options);
      const existing = queryEventsSqliteCli(resolved, { flashmob: null, persona: null }, options);
      const existingKeys = new Set(
        existing.map((row) => `${row.flashmob_slug}\0${row.slice_id}\0${row.wave_number}`)
      );
      const toInsert = [];
      for (const ev of dedupedBatch) {
        const key = `${ev.flashmob_slug}\0${ev.slice_id}\0${ev.wave_number}`;
        if (existingKeys.has(key)) {
          dbDupes += 1;
        } else {
          existingKeys.add(key);
          toInsert.push(ev);
        }
      }
      if (toInsert.length > 0) {
        ids = insertEventsSqliteCli(resolved, toInsert, options);
      }
    }
  } finally {
    enforceDbFilePermissions(resolved);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    backend,
    recordedCount: ids.length,
    skippedDuplicates: batchDupes + dbDupes,
    ids,
  };
}

/**
 * Load all matching wave events from SQLite in strictly read-only mode
 * (returns `[]` without creating or mutating a DB file when the target DB does
 * not exist yet, while still running symlink checks on the path).
 */
function listWaveEvents(options = {}) {
  const backend = detectSqliteBackend(options);
  const filter = normalizeFilterOptions(options);
  const { resolved, exists } = resolveTelemetryDbPath(options);
  if (!exists) {
    return { backend, dbPath: resolved, filter, events: [] };
  }
  const events =
    backend === 'node:sqlite'
      ? queryEventsNodeSqlite(resolved, filter)
      : queryEventsSqliteCli(resolved, filter, options);
  return { backend, dbPath: resolved, filter, events };
}

function computeMedian(sortedNums) {
  const n = sortedNums.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return roundNum(sortedNums[mid], 2);
  return roundNum((sortedNums[mid - 1] + sortedNums[mid]) / 2, 2);
}

function computeP95(sortedNums) {
  const n = sortedNums.length;
  if (n === 0) return 0;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return roundNum(sortedNums[idx], 2);
}

function computeAggregateMetrics(events) {
  const eventCount = events.length;
  const uniqueSlices = new Set();
  const flashmobs = new Set();
  const waves = new Set();
  const latencies = [];
  let acceptedCount = 0;
  let rejectedCount = 0;
  let errorCount = 0;
  let skippedCount = 0;
  let totalRetries = 0;
  let retriedEventCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalEstimatedCostUsd = 0;
  let lastRecordedAt = null;

  for (const ev of events) {
    uniqueSlices.add(`${ev.flashmob_slug}::${ev.slice_id}`);
    flashmobs.add(ev.flashmob_slug);
    waves.add(`${ev.flashmob_slug}::${ev.wave_number}`);
    latencies.push(ev.latency_ms);
    if (ev.checker_verdict === 'pass') acceptedCount += 1;
    else if (ev.checker_verdict === 'reject') rejectedCount += 1;
    else if (ev.checker_verdict === 'error') errorCount += 1;
    else skippedCount += 1;

    totalRetries += ev.retry_count;
    if (ev.retry_count > 0) retriedEventCount += 1;
    totalInputTokens += ev.input_tokens;
    totalOutputTokens += ev.output_tokens;
    totalCachedTokens += ev.cached_tokens;
    totalEstimatedCostUsd += ev.estimated_cost_usd;
    if (!lastRecordedAt || ev.recorded_at > lastRecordedAt) {
      lastRecordedAt = ev.recorded_at;
    }
  }

  latencies.sort((a, b) => a - b);
  const checkedCount = acceptedCount + rejectedCount + errorCount;
  // Note: totalTokens sums disjoint input + output + cached token counts (Anthropic convention).
  const totalTokens = totalInputTokens + totalOutputTokens + totalCachedTokens;
  const roundedCost = roundNum(totalEstimatedCostUsd, 6);
  const uniqueSliceCount = uniqueSlices.size;

  return {
    eventCount,
    uniqueSliceCount,
    flashmobCount: flashmobs.size,
    waveCount: waves.size,
    acceptedCount,
    rejectedCount,
    errorCount,
    skippedCount,
    medianLatencyMs: computeMedian(latencies),
    p95LatencyMs: computeP95(latencies),
    totalRetries,
    retryRate: eventCount > 0 ? roundNum(retriedEventCount / eventCount, 4) : 0,
    avgRetriesPerEvent: eventCount > 0 ? roundNum(totalRetries / eventCount, 4) : 0,
    checkerRejectionRate: checkedCount > 0 ? roundNum(rejectedCount / checkedCount, 4) : 0,
    totalInputTokens,
    totalOutputTokens,
    totalCachedTokens,
    totalTokens,
    tokensPerSlice: uniqueSliceCount > 0 ? roundNum(totalTokens / uniqueSliceCount, 2) : 0,
    totalEstimatedCostUsd: roundedCost,
    costPerAcceptedSliceUsd: acceptedCount > 0 ? roundNum(totalEstimatedCostUsd / acceptedCount, 6) : null,
    lastRecordedAt,
  };
}

function validateMaxBytes(maxBytes) {
  const effective = maxBytes === undefined ? MAX_TELEMETRY_OUTPUT_BYTES : maxBytes;
  if (!Number.isInteger(effective) || effective < 256) {
    throw new Error(`Invalid maxBytes: expected integer >= 256 (got ${effective})`);
  }
  return effective;
}

/**
 * Deterministically cap a `summarizeTelemetry` report strictly to `<= maxBytes`
 * UTF-8 bytes by pruning trailing `flashmobs` rows via binary search.
 */
function capSummaryReport(report, maxBytes = MAX_TELEMETRY_OUTPUT_BYTES) {
  const limitBytes = validateMaxBytes(maxBytes);
  const baseOmitted = Number.isInteger(report.omittedCount) && report.omittedCount > 0 ? report.omittedCount : 0;
  const allFlashmobs = Array.isArray(report.flashmobs) ? report.flashmobs : [];

  const fullCandidate = {
    ...report,
    flashmobs: allFlashmobs,
    truncated: Boolean(report.truncated || baseOmitted > 0),
    omittedCount: baseOmitted,
  };
  if (Buffer.byteLength(JSON.stringify(fullCandidate), 'utf8') <= limitBytes) {
    return fullCandidate;
  }

  const emptyEnvelope = {
    ...report,
    ...(report.hookHealth ? { hookHealth: { ...report.hookHealth, byPersona: [] } } : {}),
    flashmobs: [],
    truncated: true,
    omittedCount: baseOmitted + allFlashmobs.length,
  };
  if (Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8') > limitBytes) {
    const bareEnvelope = { ...emptyEnvelope };
    delete bareEnvelope.hookHealth;
    if (Buffer.byteLength(JSON.stringify(bareEnvelope), 'utf8') > limitBytes) {
      throw new Error(
        `Telemetry summary envelope exceeds maxBytes (${limitBytes}) even with zero flashmob rows`
      );
    }
    return bareEnvelope;
  }

  let lo = 0;
  let hi = allFlashmobs.length;
  let best = emptyEnvelope;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const extraOmitted = allFlashmobs.length - mid;
    const candidate = {
      ...report,
      flashmobs: allFlashmobs.slice(0, mid),
      truncated: Boolean(report.truncated || baseOmitted + extraOmitted > 0),
      omittedCount: baseOmitted + extraOmitted,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= limitBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function buildSummaryUnbounded(backend, filter, events, limit) {
  const globalAgg = computeAggregateMetrics(events);
  const byFlashmob = new Map();
  for (const ev of events) {
    if (!byFlashmob.has(ev.flashmob_slug)) {
      byFlashmob.set(ev.flashmob_slug, []);
    }
    byFlashmob.get(ev.flashmob_slug).push(ev);
  }

  const allFlashmobRows = [];
  for (const [flashmobSlug, group] of byFlashmob.entries()) {
    const agg = computeAggregateMetrics(group);
    allFlashmobRows.push({
      flashmobSlug,
      waveCount: agg.waveCount,
      eventCount: agg.eventCount,
      uniqueSliceCount: agg.uniqueSliceCount,
      acceptedCount: agg.acceptedCount,
      rejectedCount: agg.rejectedCount,
      medianLatencyMs: agg.medianLatencyMs,
      p95LatencyMs: agg.p95LatencyMs,
      retryRate: agg.retryRate,
      checkerRejectionRate: agg.checkerRejectionRate,
      tokensPerSlice: agg.tokensPerSlice,
      totalEstimatedCostUsd: agg.totalEstimatedCostUsd,
      costPerAcceptedSliceUsd: agg.costPerAcceptedSliceUsd,
      lastRecordedAt: agg.lastRecordedAt,
    });
  }

  allFlashmobRows.sort(
    (a, b) => lexCompare(b.lastRecordedAt, a.lastRecordedAt) || lexCompare(a.flashmobSlug, b.flashmobSlug)
  );

  let flashmobs = allFlashmobRows;
  let omittedCount = 0;
  let truncated = false;
  if (limit !== null && allFlashmobRows.length > limit) {
    flashmobs = allFlashmobRows.slice(0, limit);
    omittedCount = allFlashmobRows.length - limit;
    truncated = true;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    backend,
    filter: {
      flashmob: filter.flashmob,
      persona: filter.persona,
      limit,
    },
    global: {
      eventCount: globalAgg.eventCount,
      uniqueSliceCount: globalAgg.uniqueSliceCount,
      flashmobCount: globalAgg.flashmobCount,
      acceptedCount: globalAgg.acceptedCount,
      rejectedCount: globalAgg.rejectedCount,
      errorCount: globalAgg.errorCount,
      skippedCount: globalAgg.skippedCount,
      medianLatencyMs: globalAgg.medianLatencyMs,
      p95LatencyMs: globalAgg.p95LatencyMs,
      totalRetries: globalAgg.totalRetries,
      retryRate: globalAgg.retryRate,
      avgRetriesPerEvent: globalAgg.avgRetriesPerEvent,
      checkerRejectionRate: globalAgg.checkerRejectionRate,
      totalInputTokens: globalAgg.totalInputTokens,
      totalOutputTokens: globalAgg.totalOutputTokens,
      totalCachedTokens: globalAgg.totalCachedTokens,
      totalTokens: globalAgg.totalTokens,
      tokensPerSlice: globalAgg.tokensPerSlice,
      totalEstimatedCostUsd: globalAgg.totalEstimatedCostUsd,
      costPerAcceptedSliceUsd: globalAgg.costPerAcceptedSliceUsd,
    },
    flashmobs,
    truncated,
    omittedCount,
  };
}

/**
 * Summarize hook latency, timeouts, and load backoffs recorded by
 * `hooks/crew-hook-dispatcher.js` in `$CREW_CONFIG_DIR/telemetry/hook-events.jsonl`.
 */
function summarizeHookTelemetry(options = {}) {
  const env = options.env || process.env;
  const crewDir = resolveCrewConfigDir(env);
  const hookLogPath = options.hookLogPath || path.join(crewDir, 'telemetry', 'hook-events.jsonl');
  const personaFilter = typeof options.persona === 'string' && options.persona.trim()
    ? options.persona.trim().toLowerCase()
    : null;

  try {
    assertNoAncestorSymlinks(hookLogPath, 'hook telemetry log', path.dirname(crewDir));
    const st = assertNotSymlinkIfExists(hookLogPath, 'hook telemetry log');
    if (!st || !st.isFile() || st.size === 0) return null;
    const raw = readRegularFileBounded(hookLogPath, MAX_HOOK_TELEMETRY_FILE_BYTES, 'hook telemetry log', path.dirname(crewDir));
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const durations = [];
    const byPersonaMap = new Map();
    let totalEvents = 0;
    let timeoutCount = 0;
    let backoffCount = 0;
    let slowCount = 0;

    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      const pid = typeof ev.personaId === 'string' && ev.personaId.trim() ? ev.personaId.trim().toLowerCase() : 'unknown';
      if (personaFilter && pid !== personaFilter) continue;
      const dur = Number(ev.durationMs);
      const durationMs = Number.isFinite(dur) && dur >= 0 ? Math.round(dur) : 0;
      const timedOut = Boolean(ev.timedOut);
      const backedOff = Boolean(ev.backedOff);
      const isSlow = durationMs >= HOOK_SLOW_THRESHOLD_MS || timedOut;

      totalEvents += 1;
      durations.push(durationMs);
      if (timedOut) timeoutCount += 1;
      if (backedOff) backoffCount += 1;
      if (isSlow) slowCount += 1;

      if (!byPersonaMap.has(pid)) {
        byPersonaMap.set(pid, { personaId: pid, count: 0, timeouts: 0, backoffs: 0, maxMs: 0, durations: [] });
      }
      const bucket = byPersonaMap.get(pid);
      bucket.count += 1;
      if (timedOut) bucket.timeouts += 1;
      if (backedOff) bucket.backoffs += 1;
      if (durationMs > bucket.maxMs) bucket.maxMs = durationMs;
      bucket.durations.push(durationMs);
    }

    if (totalEvents === 0) return null;

    const percentile = (arr, p) => {
      if (!arr.length) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
      return sorted[idx];
    };

    const byPersona = [...byPersonaMap.values()]
      .map((b) => ({
        personaId: b.personaId,
        count: b.count,
        timeouts: b.timeouts,
        backoffs: b.backoffs,
        p95Ms: percentile(b.durations, 0.95),
        maxMs: b.maxMs,
      }))
      .sort(
        (a, b) =>
          b.timeouts - a.timeouts ||
          b.p95Ms - a.p95Ms ||
          b.maxMs - a.maxMs ||
          lexCompare(a.personaId, b.personaId)
      )
      .slice(0, 8);

    return {
      totalEvents,
      timeoutCount,
      backoffCount,
      slowCount,
      p95DurationMs: percentile(durations, 0.95),
      byPersona,
    };
  } catch {
    return null;
  }
}

/**
 * Compute per-flashmob and global telemetry aggregates, strictly capped to
 * `<= maxBytes` UTF-8 bytes (default `8192`).
 */
function summarizeTelemetry(options = {}) {
  const maxBytes = validateMaxBytes(options.maxBytes);
  let limit = DEFAULT_SUMMARY_LIMIT;
  if (options.limit !== undefined && options.limit !== null) {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 10000) {
      throw new Error(`Invalid limit: expected integer between 1 and 10000 (got ${options.limit})`);
    }
    limit = options.limit;
  }
  const { backend, filter, events } = listWaveEvents(options);
  const rawReport = buildSummaryUnbounded(backend, filter, events, limit);
  const hookHealth = summarizeHookTelemetry({
    env: options.env,
    persona: filter.persona,
    hookLogPath: options.hookLogPath,
  });
  if (hookHealth) {
    rawReport.hookHealth = hookHealth;
  }
  return capSummaryReport(rawReport, maxBytes);
}

function classifyFileCountBand(filesOwnedCount) {
  for (const spec of SLICE_SIZE_BANDS) {
    if (filesOwnedCount >= spec.minFiles && (spec.maxFiles === null || filesOwnedCount <= spec.maxFiles)) {
      return spec;
    }
  }
  return SLICE_SIZE_BANDS[SLICE_SIZE_BANDS.length - 1];
}

function validateRateThreshold(raw, fallback, label) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new Error(`Invalid ${label}: expected number between 0 and 1`);
  }
  return raw;
}

function buildRecommendationsUnbounded(backend, filter, events, retryThreshold, rejectionThreshold) {
  // 1. Slice file-count band analysis
  const bandGroups = new Map();
  for (const spec of SLICE_SIZE_BANDS) {
    bandGroups.set(spec.band, []);
  }
  for (const ev of events) {
    const spec = classifyFileCountBand(ev.files_owned_count);
    bandGroups.get(spec.band).push(ev);
  }

  const bands = [];
  for (const spec of SLICE_SIZE_BANDS) {
    const group = bandGroups.get(spec.band);
    if (group.length === 0) continue;
    const agg = computeAggregateMetrics(group);
    const checkedCount = agg.acceptedCount + agg.rejectedCount + agg.errorCount;
    const errorRate = checkedCount > 0 ? roundNum(agg.errorCount / checkedCount, 4) : 0;
    const exceedsThreshold =
      agg.retryRate > retryThreshold ||
      agg.checkerRejectionRate > rejectionThreshold ||
      errorRate > rejectionThreshold;
    bands.push({
      band: spec.band,
      minFiles: spec.minFiles,
      maxFiles: spec.maxFiles,
      eventCount: agg.eventCount,
      acceptedCount: agg.acceptedCount,
      retryRate: agg.retryRate,
      avgRetriesPerEvent: agg.avgRetriesPerEvent,
      checkerRejectionRate: agg.checkerRejectionRate,
      errorRate,
      medianLatencyMs: agg.medianLatencyMs,
      tokensPerSlice: agg.tokensPerSlice,
      costPerAcceptedSliceUsd: agg.costPerAcceptedSliceUsd,
      exceedsThreshold,
    });
  }

  const nonZeroBands = bands.filter((b) => b.minFiles >= 1);
  const acceptedBands = nonZeroBands.filter((b) => b.acceptedCount > 0);
  const baseBands = acceptedBands.length > 0 ? acceptedBands : nonZeroBands;
  const healthyBands = baseBands.filter((b) => !b.exceedsThreshold);
  const candidateBands = healthyBands.length > 0 ? healthyBands : baseBands;
  let optimalBand = null;
  let recommendedMaxFilesPerSlice = null;

  if (candidateBands.length > 0) {
    const ranked = [...candidateBands].sort((a, b) => {
      const frictionA = a.retryRate + a.checkerRejectionRate + a.errorRate;
      const frictionB = b.retryRate + b.checkerRejectionRate + b.errorRate;
      if (frictionA !== frictionB) return frictionA - frictionB;
      if (a.medianLatencyMs !== b.medianLatencyMs) return a.medianLatencyMs - b.medianLatencyMs;
      return a.minFiles - b.minFiles;
    });
    optimalBand = ranked[0].band;
    if (ranked[0].exceedsThreshold) {
      recommendedMaxFilesPerSlice = 2;
    } else if (ranked[0].maxFiles !== null) {
      recommendedMaxFilesPerSlice = ranked[0].maxFiles;
    } else {
      // Sole healthy band is open-ended ('9+'); avoid recommending a cap smaller than optimalBand.
      recommendedMaxFilesPerSlice = null;
    }
  }

  // Flag individual slices whose retry, rejection, or error rate spikes above threshold
  const sliceGroups = new Map();
  for (const ev of events) {
    const key = `${ev.flashmob_slug}\0${ev.slice_id}\0${ev.persona_id}`;
    if (!sliceGroups.has(key)) {
      sliceGroups.set(key, []);
    }
    sliceGroups.get(key).push(ev);
  }

  const flaggedSlices = [];
  for (const group of sliceGroups.values()) {
    const agg = computeAggregateMetrics(group);
    const checkedCount = agg.acceptedCount + agg.rejectedCount + agg.errorCount;
    const errorRate = checkedCount > 0 ? roundNum(agg.errorCount / checkedCount, 4) : 0;
    let maxFilesOwned = 0;
    for (const ev of group) {
      if (ev.files_owned_count > maxFilesOwned) {
        maxFilesOwned = ev.files_owned_count;
      }
    }
    const spikes =
      agg.retryRate > retryThreshold ||
      agg.checkerRejectionRate > rejectionThreshold ||
      errorRate > rejectionThreshold;
    if (!spikes) continue;
    const oversized =
      recommendedMaxFilesPerSlice !== null && maxFilesOwned > recommendedMaxFilesPerSlice;
    flaggedSlices.push({
      flashmobSlug: group[0].flashmob_slug,
      sliceId: group[0].slice_id,
      personaId: group[0].persona_id,
      filesOwnedCount: maxFilesOwned,
      eventCount: agg.eventCount,
      retryRate: agg.retryRate,
      checkerRejectionRate: agg.checkerRejectionRate,
      errorRate,
      recommendation: oversized || maxFilesOwned >= 5 ? 'split-slice' : 'tighten-spec-and-verify',
    });
  }

  flaggedSlices.sort(
    (a, b) =>
      b.retryRate + b.checkerRejectionRate + b.errorRate - (a.retryRate + a.checkerRejectionRate + a.errorRate) ||
      b.filesOwnedCount - a.filesOwnedCount ||
      lexCompare(a.flashmobSlug, b.flashmobSlug) ||
      lexCompare(a.sliceId, b.sliceId) ||
      lexCompare(a.personaId, b.personaId)
  );

  // 2. Cross-family reviewer pairing matrix
  const pairedChecked = events.filter(
    (ev) =>
      ev.checker_verdict !== 'skipped' &&
      ev.worker_model_family &&
      ev.worker_model_family !== 'unknown' &&
      ev.checker_model_family &&
      ev.checker_model_family !== 'unknown'
  );

  const sameFamilyEvents = pairedChecked.filter(
    (ev) => ev.worker_model_family === ev.checker_model_family
  );
  const crossFamilyEvents = pairedChecked.filter(
    (ev) => ev.worker_model_family !== ev.checker_model_family
  );

  const summarizeFamilyBucket = (bucket) => {
    const agg = computeAggregateMetrics(bucket);
    return {
      eventCount: agg.eventCount,
      acceptedCount: agg.acceptedCount,
      rejectedCount: agg.rejectedCount,
      errorCount: agg.errorCount,
      retryRate: agg.retryRate,
      avgRetriesPerEvent: agg.avgRetriesPerEvent,
      checkerRejectionRate: agg.checkerRejectionRate,
      medianLatencyMs: agg.medianLatencyMs,
    };
  };

  const sameFamily = summarizeFamilyBucket(sameFamilyEvents);
  const crossFamily = summarizeFamilyBucket(crossFamilyEvents);

  const matrixGroups = new Map();
  const observedFamilies = new Set();
  for (const ev of pairedChecked) {
    observedFamilies.add(ev.worker_model_family);
    observedFamilies.add(ev.checker_model_family);
    const key = `${ev.worker_model_family}\0${ev.checker_model_family}`;
    if (!matrixGroups.has(key)) matrixGroups.set(key, []);
    matrixGroups.get(key).push(ev);
  }
  for (const ev of events) {
    if (ev.worker_model_family && ev.worker_model_family !== 'unknown') {
      observedFamilies.add(ev.worker_model_family);
    }
    if (ev.checker_model_family && ev.checker_model_family !== 'unknown') {
      observedFamilies.add(ev.checker_model_family);
    }
  }

  const matrix = [];
  for (const [key, group] of matrixGroups.entries()) {
    const [workerModelFamily, checkerModelFamily] = key.split('\0');
    const agg = computeAggregateMetrics(group);
    matrix.push({
      workerModelFamily,
      checkerModelFamily,
      pairingType: workerModelFamily === checkerModelFamily ? 'same-family' : 'cross-family',
      eventCount: agg.eventCount,
      acceptedCount: agg.acceptedCount,
      rejectedCount: agg.rejectedCount,
      checkerRejectionRate: agg.checkerRejectionRate,
      retryRate: agg.retryRate,
      medianLatencyMs: agg.medianLatencyMs,
    });
  }
  matrix.sort(
    (a, b) =>
      b.eventCount - a.eventCount ||
      lexCompare(a.workerModelFamily, b.workerModelFamily) ||
      lexCompare(a.checkerModelFamily, b.checkerModelFamily)
  );

  // Detect correlated blind-spot / escape risk only when cross-family catches strictly
  // more defects than same-family, or catches at parity while same-family shows higher retries.
  const correlatedBlindSpotDetected =
    sameFamily.eventCount > 0 &&
    crossFamily.eventCount > 0 &&
    (crossFamily.checkerRejectionRate > sameFamily.checkerRejectionRate ||
      (crossFamily.checkerRejectionRate === sameFamily.checkerRejectionRate &&
        sameFamily.retryRate > crossFamily.retryRate));

  const hasHighRiskSlices = flaggedSlices.length > 0 || bands.some((b) => b.exceedsThreshold);
  const preferCrossFamily =
    correlatedBlindSpotDetected ||
    (crossFamily.eventCount > 0 && crossFamily.checkerRejectionRate >= sameFamily.checkerRejectionRate) ||
    (sameFamily.eventCount > 0 && crossFamily.eventCount === 0 && hasHighRiskSlices);

  const sortedFamilies = [...observedFamilies].sort(lexCompare);
  const workerFamiliesSeen = [
    ...new Set(
      events
        .map((e) => e.worker_model_family)
        .filter((f) => f && f !== 'unknown')
    ),
  ].sort(lexCompare);

  const recommendedPairings = [];
  for (const wf of workerFamiliesSeen) {
    const crossRows = matrix.filter(
      (m) => m.workerModelFamily === wf && m.pairingType === 'cross-family'
    );
    let recommendedCheckerFamily = null;
    let rationale = '';

    if (crossRows.length > 0) {
      // Prefer the cross-family checker with the strongest defect-catch signal (higher rejection rate),
      // breaking ties by higher sample size and lexicographic order.
      crossRows.sort(
        (a, b) =>
          b.checkerRejectionRate - a.checkerRejectionRate ||
          b.eventCount - a.eventCount ||
          lexCompare(a.checkerModelFamily, b.checkerModelFamily)
      );
      recommendedCheckerFamily = crossRows[0].checkerModelFamily;
      rationale = truncateReason(
        `Cross-family checker '${recommendedCheckerFamily}' achieved ${(crossRows[0].checkerRejectionRate * 100).toFixed(1)}% catch rate across ${crossRows[0].eventCount} checked waves.`
      );
    } else {
      const alt = sortedFamilies.find((f) => f !== wf) || null;
      recommendedCheckerFamily = alt || `distinct-from-${wf}`;
      rationale = truncateReason(
        alt
          ? `Use distinct checker model family '${alt}' instead of same-family '${wf}' for high-risk slices.`
          : `No second model family observed yet; pair '${wf}' workers with a distinct checker model family on high-risk slices.`
      );
    }

    recommendedPairings.push({
      workerModelFamily: wf,
      recommendedCheckerFamily,
      pairingType: 'cross-family',
      applyTo: correlatedBlindSpotDetected ? 'all-producing-slices' : 'high-risk-slices',
      rationale,
    });
  }

  // 3. Actionable policy recommendations
  const recommendations = [];
  for (const b of bands) {
    if (b.exceedsThreshold && b.minFiles >= 3) {
      const targetMax = recommendedMaxFilesPerSlice !== null ? recommendedMaxFilesPerSlice : 2;
      if (b.minFiles <= targetMax) continue;
      const errorClause = b.errorRate > 0 ? ` / ${(b.errorRate * 100).toFixed(1)}% error` : '';
      recommendations.push({
        kind: 'split-oversized-slices',
        severity: 'warn',
        band: b.band,
        maxFilesRecommended: targetMax,
        reason: truncateReason(
          `Slices owning ${b.band} files spiked to ${(b.retryRate * 100).toFixed(1)}% retry / ${(b.checkerRejectionRate * 100).toFixed(1)}% rejection${errorClause}; split slices to <= ${targetMax} owned files.`
        ),
      });
    }
  }

  if (correlatedBlindSpotDetected) {
    recommendations.push({
      kind: 'cross-family-reviewer',
      severity: 'warn',
      reason: truncateReason(
        `Cross-family checkers caught ${(crossFamily.checkerRejectionRate * 100).toFixed(1)}% vs same-family ${(sameFamily.checkerRejectionRate * 100).toFixed(1)}% (same-family retry ${(sameFamily.retryRate * 100).toFixed(1)}%); pair high-risk slices with a distinct checker model family.`
      ),
    });
  } else if (preferCrossFamily && workerFamiliesSeen.length > 0) {
    recommendations.push({
      kind: 'cross-family-reviewer',
      severity: 'info',
      reason: truncateReason(
        'Pair high-risk or multi-file writer slices with a distinct checker model family to reduce correlated review blind spots.'
      ),
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    backend,
    filter: {
      flashmob: filter.flashmob,
      persona: filter.persona,
    },
    sampleSize: events.length,
    thresholds: {
      retryRate: retryThreshold,
      rejectionRate: rejectionThreshold,
    },
    sliceSizing: {
      optimalBand,
      recommendedMaxFilesPerSlice,
      bands,
      flaggedSlices,
    },
    reviewerPairing: {
      preferCrossFamily,
      correlatedBlindSpotDetected,
      sameFamily,
      crossFamily,
      matrix,
      recommendedPairings,
    },
    recommendations,
    truncated: false,
    omittedCount: 0,
  };
}

/**
 * Deterministically cap a `recommendWavePolicy` payload strictly to
 * `<= maxBytes` UTF-8 bytes by progressively pruning `flaggedSlices`,
 * `matrix`, `recommendedPairings`, and `recommendations`.
 */
function capRecommendReport(report, maxBytes = MAX_TELEMETRY_OUTPUT_BYTES) {
  const limitBytes = validateMaxBytes(maxBytes);
  const baseOmitted = Number.isInteger(report.omittedCount) && report.omittedCount > 0 ? report.omittedCount : 0;
  const full = {
    ...report,
    truncated: Boolean(report.truncated || baseOmitted > 0),
    omittedCount: baseOmitted,
  };
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= limitBytes) {
    return full;
  }

  const allFlagged = Array.isArray(report.sliceSizing?.flaggedSlices) ? report.sliceSizing.flaggedSlices : [];
  const allMatrix = Array.isArray(report.reviewerPairing?.matrix) ? report.reviewerPairing.matrix : [];
  const allPairings = Array.isArray(report.reviewerPairing?.recommendedPairings)
    ? report.reviewerPairing.recommendedPairings
    : [];
  const allRecs = Array.isArray(report.recommendations) ? report.recommendations : [];

  const makeCandidate = (nFlagged, nMatrix, nPairings, nRecs) => {
    const omitted =
      baseOmitted +
      (allFlagged.length - nFlagged) +
      (allMatrix.length - nMatrix) +
      (allPairings.length - nPairings) +
      (allRecs.length - nRecs);
    return {
      ...report,
      sliceSizing: {
        ...report.sliceSizing,
        flaggedSlices: allFlagged.slice(0, nFlagged),
      },
      reviewerPairing: {
        ...report.reviewerPairing,
        matrix: allMatrix.slice(0, nMatrix),
        recommendedPairings: allPairings.slice(0, nPairings),
      },
      recommendations: allRecs.slice(0, nRecs),
      truncated: Boolean(report.truncated || omitted > 0),
      omittedCount: omitted,
    };
  };

  const minimal = makeCandidate(0, 0, 0, 0);
  if (Buffer.byteLength(JSON.stringify(minimal), 'utf8') > limitBytes) {
    throw new Error(
      `Telemetry policy recommendation envelope exceeds maxBytes (${limitBytes}) even when pruned`
    );
  }

  // Binary search each prunable list in strict priority order
  // (keep recommendations -> pairings -> matrix -> flaggedSlices).
  const binaryFit = (maxLen, buildFn) => {
    let lo = 0;
    let hi = maxLen;
    let bestLen = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (Buffer.byteLength(JSON.stringify(buildFn(mid)), 'utf8') <= limitBytes) {
        bestLen = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return bestLen;
  };

  const keepRecs = binaryFit(allRecs.length, (n) => makeCandidate(0, 0, 0, n));
  const keepPairings =
    keepRecs === allRecs.length
      ? binaryFit(allPairings.length, (n) => makeCandidate(0, 0, n, keepRecs))
      : 0;
  const keepMatrix =
    keepRecs === allRecs.length && keepPairings === allPairings.length
      ? binaryFit(allMatrix.length, (n) => makeCandidate(0, n, keepPairings, keepRecs))
      : 0;
  const keepFlagged =
    keepRecs === allRecs.length && keepPairings === allPairings.length && keepMatrix === allMatrix.length
      ? binaryFit(allFlagged.length, (n) => makeCandidate(n, keepMatrix, keepPairings, keepRecs))
      : 0;

  return makeCandidate(keepFlagged, keepMatrix, keepPairings, keepRecs);
}

/**
 * Compute optimal slice sizing and cross-family reviewer pairing policy
 * recommendations from recorded wave telemetry, strictly capped at
 * `<= maxBytes` UTF-8 bytes (default `8192`).
 */
function recommendWavePolicy(options = {}) {
  const maxBytes = validateMaxBytes(options.maxBytes);
  const retryThreshold = validateRateThreshold(
    options.retryRateThreshold,
    DEFAULT_RETRY_RATE_THRESHOLD,
    'retryRateThreshold'
  );
  const rejectionThreshold = validateRateThreshold(
    options.rejectionRateThreshold,
    DEFAULT_REJECTION_RATE_THRESHOLD,
    'rejectionRateThreshold'
  );
  const { backend, filter, events } = listWaveEvents(options);
  const rawReport = buildRecommendationsUnbounded(
    backend,
    filter,
    events,
    retryThreshold,
    rejectionThreshold
  );
  return capRecommendReport(rawReport, maxBytes);
}

/**
 * Write a full unpruned telemetry export (JSON or NDJSON) atomically to
 * `outPath` via `writeAtomicNoFollow` (`0o600` POSIX permissions, fail-closed
 * symlink checks). Returns a compact receipt (`<= 8 KiB`).
 */
function exportTelemetry(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid exportTelemetry arguments: expected an options object');
  }
  const { outPath } = options;
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0') || hasControlChars(outPath)) {
    throw new Error('Missing or invalid outPath: expected a non-empty file path string');
  }

  const trimmedOut = outPath.trim();
  const inferredFormat = trimmedOut.toLowerCase().endsWith('.ndjson') ? 'ndjson' : 'json';
  const format = options.format !== undefined ? String(options.format).trim().toLowerCase() : inferredFormat;
  if (!VALID_EXPORT_FORMATS.has(format)) {
    throw new Error(`Invalid export format '${format}': expected 'json' or 'ndjson'`);
  }

  // Validate outPath symlinks before reading or writing (respecting explicit options.cwd for relative paths).
  const hasExplicitCwd = options.cwd !== undefined && options.cwd !== null;
  let outTargetForCheck = trimmedOut;
  let resolvedOut;
  if (hasExplicitCwd && !path.isAbsolute(trimmedOut)) {
    const rawCwd = options.cwd;
    if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0') || hasControlChars(rawCwd)) {
      throw new Error('Invalid cwd: expected a non-empty directory path without control characters');
    }
    const trimmedCwd = rawCwd.trim();
    assertNoAncestorSymlinks(trimmedCwd, 'telemetry working directory');
    outTargetForCheck = `${trimmedCwd}${path.sep}${trimmedOut}`;
    resolvedOut = path.resolve(path.resolve(trimmedCwd), trimmedOut);
  } else {
    resolvedOut = path.resolve(trimmedOut);
  }
  assertNoAncestorSymlinks(outTargetForCheck, 'telemetry export');
  const outSt = assertNotSymlinkIfExists(resolvedOut, 'telemetry export');
  if (outSt && !outSt.isFile()) {
    throw new Error(`Invalid telemetry export path: must be a regular file (${resolvedOut})`);
  }

  const { backend, filter, events } = listWaveEvents(options);
  const exportedAt = new Date().toISOString();
  let serialized;
  if (format === 'ndjson') {
    serialized = events.map((ev) => JSON.stringify(ev)).join('\n') + (events.length > 0 ? '\n' : '');
  } else {
    const fullSummary = buildSummaryUnbounded(backend, filter, events, null);
    const fullRecommendations = buildRecommendationsUnbounded(
      backend,
      filter,
      events,
      DEFAULT_RETRY_RATE_THRESHOLD,
      DEFAULT_REJECTION_RATE_THRESHOLD
    );
    serialized = `${JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        exportedAt,
        backend,
        filter,
        eventCount: events.length,
        summary: fullSummary,
        recommendations: fullRecommendations,
        events,
      },
      null,
      2
    )}\n`;
  }

  writeAtomicNoFollow(outTargetForCheck, serialized, 'telemetry export', 0o600);
  const bytesWritten = Buffer.byteLength(serialized, 'utf8');

  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    backend,
    outPath: resolvedOut,
    format,
    eventCount: events.length,
    bytesWritten,
    filter,
  };
}

/**
 * Convenience stateful handle bound to a fixed `{ dbPath, backend, cwd, env }`
 * configuration (initializes schema on open).
 */
function openTelemetryStore(options = {}) {
  const initInfo = initTelemetryDb(options);
  const boundOpts = { ...options, dbPath: initInfo.dbPath, backend: initInfo.backend };
  return {
    schemaVersion: SCHEMA_VERSION,
    dbPath: initInfo.dbPath,
    backend: initInfo.backend,
    record: (event) => recordWaveEvent(event, boundOpts),
    recordBatch: (events) => recordWaveEvents(events, boundOpts),
    list: (filterOpts = {}) => listWaveEvents({ ...boundOpts, ...filterOpts }),
    summarize: (sumOpts = {}) => summarizeTelemetry({ ...boundOpts, ...sumOpts }),
    recommend: (recOpts = {}) => recommendWavePolicy({ ...boundOpts, ...recOpts }),
    export: (expOpts = {}) => exportTelemetry({ ...boundOpts, ...expOpts }),
  };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_TELEMETRY_OUTPUT_BYTES,
  DEFAULT_DB_RELATIVE_PATH,
  ENV_TELEMETRY_DB,
  VALID_CHECKER_VERDICTS,
  DEFAULT_RETRY_RATE_THRESHOLD,
  DEFAULT_REJECTION_RATE_THRESHOLD,
  BUILTIN_MODEL_TIER_PRICING,
  buildScrubbedSqliteEnv,
  detectSqliteBackend,
  resolveTelemetryDbPath,
  estimateWaveCostUsd,
  validateWaveEvent,
  initTelemetryDb,
  openTelemetryStore,
  recordWaveEvent,
  recordWaveEvents,
  recordWaveEventsDeduplicated,
  listWaveEvents,
  capSummaryReport,
  capRecommendReport,
  summarizeHookTelemetry,
  summarizeTelemetry,
  recommendWavePolicy,
  exportTelemetry,
};
