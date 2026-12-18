'use strict';
/**
 * Zero-dependency CrewFlashMob Graph Ownership & `crew-graph` Coordinator.
 *
 * Implements Option A ownership handoff between solo Crew personas and CrewFlashMob:
 *   - Solo personas install `crew-graph` from `openasocket/crew-graph` and build
 *     `.crew/graph.json` with `--owner <persona> --respect-owner`.
 *   - When CrewFlashMob is installed, `claimGraphOwnership()` atomically writes
 *     `$CREW_CONFIG_DIR/graph-owner.json` (`owner: "crew-flashmob"`).
 *   - From that point forward, CrewFlashMob owns `.crew/graph.json` (`crew-graph
 *     build --owner crew-flashmob`) and solo personas yield writes while reading
 *     `.crew/graph.json` directly or delegating refresh to `crew-flashmob graph refresh`.
 *
 * Security invariants:
 *   - Fail-closed symlink rejection on `$CREW_CONFIG_DIR`, `graph-owner.json`, and
 *     project `.crew/graph.json` via `lib/fs-safe.js`.
 *   - `shell: false` execution with scrubbed child environment and strict argv arrays.
 *   - Zero user-home path leaks in JSON status outputs.
 */

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  resolveCrewConfigDir,
  writeAtomicNoFollow,
} = require('./fs-safe');

const GRAPH_OWNER_SCHEMA_VERSION = 1;
const FLASHMOB_OWNER = 'crew-flashmob';
const CREW_GRAPH_BINARY = 'crew-graph';
const CREW_GRAPH_REPO = 'openasocket/crew-graph';
const CREW_GRAPH_REPO_URL = `https://github.com/${CREW_GRAPH_REPO}`;
const CREW_GRAPH_LATEST_RELEASE_API_URL = `https://api.github.com/repos/${CREW_GRAPH_REPO}/releases/latest`;
const CREW_GRAPH_RELEASE_BASE_URL = `${CREW_GRAPH_REPO_URL}/releases`;
const MIN_CREW_GRAPH_VERSION = '0.4.0';
const TOOL_VERSIONS_SCHEMA = 'crew.tool-versions.v1';
const TOOL_VERSIONS_SCHEMA_VERSION = 1;
const TOOL_VERSION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TOOL_VERSIONS_FILE_BYTES = 16 * 1024;
const MAX_RELEASE_API_BYTES = 256 * 1024;
const MAX_SHA256SUMS_BYTES = 64 * 1024;
const MAX_RELEASE_ARCHIVE_BYTES = 64 * 1024 * 1024;
const DEFAULT_VERSION_TIMEOUT_MS = 3000;
const DEFAULT_RELEASE_HTTP_TIMEOUT_MS = 10000;
const CREW_GRAPH_RELEASE_ASSETS = Object.freeze({
  'darwin:arm64': 'crew-graph-aarch64-apple-darwin.tar.gz',
  'darwin:x64': 'crew-graph-x86_64-apple-darwin.tar.gz',
  'linux:x64': 'crew-graph-x86_64-unknown-linux-gnu.tar.gz',
  'linux:arm64': 'crew-graph-aarch64-unknown-linux-gnu.tar.gz',
  'win32:x64': 'crew-graph-x86_64-pc-windows-msvc.zip',
});
const ALLOWED_RELEASE_DOWNLOAD_HOSTS = Object.freeze(new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]));
const SEMVER_TOKEN_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;
const CREW_GRAPH_STORE_REL = '.crew/graph.json';
const LEGACY_PROPELLER_STORE_REL = '.propellerhead-graph/graph.json';
const LEGACY_RUSTY_STORE_REL = 'rustygraphify-out/graph.json';
const MAX_OWNER_FILE_BYTES = 16 * 1024;
const MAX_GRAPH_META_READ_BYTES = 8 * 1024 * 1024;
const DEFAULT_BUILD_TIMEOUT_MS = 60000;
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const MAX_GRAPH_JOBS = 512;
const MAX_BATCH_QUERIES = 256;
const MAX_MATCH_PATTERN_BYTES = 4096;
const MAX_GRAPH_CLI_JSON_BYTES = 8192;
const OWNER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const GRAPH_LANG_RE = /^[a-z0-9_+.-]{1,32}$/i;
const GRAPH_SINK_RE = /^[a-z0-9_-]{1,48}$/i;
const VALID_GRAPH_DIRECTIONS = Object.freeze(new Set(['upstream', 'downstream', 'both', 'in', 'out']));
const PATHS_ONLY_COMMANDS = Object.freeze(new Set([
  'deps',
  'rdeps',
  'blast-radius',
  'path',
  'cycles',
  'symbol',
  'symbols',
  'orphans',
  'dead-exports',
  'overlap',
  'subgraph',
  'externals',
  'unresolved',
  'stores',
  'dataflow',
  'match',
]));

let resourceLimitsMod = null;
function loadResourceLimitsLazy() {
  if (!resourceLimitsMod) {
    resourceLimitsMod = require('./resource-limits');
  }
  return resourceLimitsMod;
}

function parseJobsInt(raw, label = '--jobs') {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw).trim()) ? Number.parseInt(String(raw).trim(), 10) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_GRAPH_JOBS) {
    throw new Error(`Invalid ${label} "${raw}": expected integer between 1 and ${MAX_GRAPH_JOBS}`);
  }
  return n;
}

function validateSafeGraphArg(raw, label, { allowLeadingDash = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Invalid ${label}: expected non-empty string`);
  }
  const value = raw.trim();
  if (value.includes('\0') || /[\r\n]/.test(value)) {
    throw new Error(`Invalid ${label}: contains forbidden control characters`);
  }
  if (!allowLeadingDash && value.startsWith('-')) {
    throw new Error(`Invalid ${label} "${value}": leading '-' is not allowed`);
  }
  return value;
}

function validateRelativeGraphPath(raw, label) {
  const value = validateSafeGraphArg(raw, label);
  if (path.isAbsolute(value) || value.split(/[\\/]+/).includes('..')) {
    throw new Error(`Invalid ${label} "${value}": must be a relative path without ".."`);
  }
  return value;
}

function isUnknownJobsFlagError(stderr, stdout) {
  const combined = `${String(stderr || '')}\n${String(stdout || '')}`.toLowerCase();
  return combined.includes('--jobs') && /(unknown|unrecognized|unexpected|invalid)/.test(combined);
}

/**
 * Resolve hardware-coordinated `--jobs <n>` for `crew-graph` invocations.
 * Precedence:
 *   1. Explicit `options.jobs`
 *   2. `env.CREW_GRAPH_JOBS` (automatically injected into spawned workers by `agent-runner`)
 *   3. `lib/resource-limits.js` (`crewGraphJobs` inside concurrent waves, `crewGraphSoloJobs` when solo)
 */
function resolveCrewGraphJobs(options = {}) {
  const env = options.env || process.env;
  const concurrent = Boolean(options.concurrent);
  if (options.jobs !== undefined && options.jobs !== null && options.jobs !== '') {
    return {
      jobs: parseJobsInt(options.jobs, '--jobs'),
      source: 'explicit',
      explicit: true,
    };
  }
  if (env && env.CREW_GRAPH_JOBS !== undefined && String(env.CREW_GRAPH_JOBS).trim() !== '') {
    const rawEnv = String(env.CREW_GRAPH_JOBS).trim();
    if (/^\d+$/.test(rawEnv)) {
      const parsed = Number.parseInt(rawEnv, 10);
      if (parsed >= 1 && parsed <= MAX_GRAPH_JOBS) {
        return { jobs: parsed, source: 'env', explicit: false };
      }
    }
  }
  try {
    const { resolveEffectiveResourceLimits } = loadResourceLimitsLazy();
    const resolved = resolveEffectiveResourceLimits({ env });
    if (resolved && resolved.enabled) {
      const tcGraph = resolved.toolchains && resolved.toolchains.graph;
      const computed = concurrent
        ? (tcGraph && tcGraph.crewGraphJobs) || (resolved.budget && resolved.budget.perAgentCpuShare)
        : (tcGraph && tcGraph.crewGraphSoloJobs) || (resolved.budget && resolved.budget.usableCores);
      if (Number.isInteger(computed) && computed >= 1) {
        return {
          jobs: Math.min(computed, MAX_GRAPH_JOBS),
          source: 'resource-limits',
          explicit: false,
        };
      }
    }
  } catch {
    // Best-effort hardware sizing; fall back to crew-graph auto default
  }
  return { jobs: null, source: 'default', explicit: false };
}

function spawnCrewGraphWithJobsFallback(binPath, baseArgs, { jobsInfo, env, timeoutMs, maxBuffer, input }) {
  const withJobs = jobsInfo && Number.isInteger(jobsInfo.jobs)
    ? [...baseArgs, '--jobs', String(jobsInfo.jobs)]
    : [...baseArgs];
  const spawnOpts = {
    encoding: 'utf8',
    shell: false,
    env: scrubChildEnv(env),
    timeout: timeoutMs,
    maxBuffer,
    ...(input !== undefined ? { input } : {}),
  };
  let appliedJobs = jobsInfo && Number.isInteger(jobsInfo.jobs) ? jobsInfo.jobs : null;
  let res = spawnSync(binPath, withJobs, spawnOpts);
  if (
    !res.error &&
    res.status !== 0 &&
    appliedJobs !== null &&
    !jobsInfo.explicit &&
    isUnknownJobsFlagError(res.stderr, res.stdout)
  ) {
    appliedJobs = null;
    res = spawnSync(binPath, baseArgs, spawnOpts);
  }
  return { res, appliedJobs };
}

const SCRUBBED_ENV_KEYS = Object.freeze(new Set([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
]));

function scrubChildEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined || v === null) continue;
    const upper = k.toUpperCase();
    if (SCRUBBED_ENV_KEYS.has(upper)) continue;
    if (upper.startsWith('LD_') || upper.startsWith('DYLD_') || upper.startsWith('BASH_FUNC_')) continue;
    out[k] = String(v);
  }
  return out;
}

function resolveGraphOwnerPath(env = process.env, crewConfigDir = null) {
  const baseDir = crewConfigDir ? path.resolve(crewConfigDir) : resolveCrewConfigDir(env);
  return {
    configDir: baseDir,
    ownerPath: path.join(baseDir, 'graph-owner.json'),
  };
}

function resolveStopDirForConfig(configDir, env = process.env) {
  const home = getHomeDir(env);
  if (!home) return path.dirname(configDir);
  const resolvedHome = path.resolve(home);
  const resolvedCfg = path.resolve(configDir);
  if (resolvedCfg === resolvedHome || resolvedCfg.startsWith(`${resolvedHome}${path.sep}`)) {
    return resolvedHome;
  }
  return path.dirname(resolvedCfg);
}

function isValidOwnerId(raw) {
  return typeof raw === 'string' && OWNER_ID_RE.test(raw.trim());
}

function isEnclaveBlocked(env = process.env, explicitEnclave = false) {
  if (explicitEnclave === true) return true;
  if (!env || typeof env !== 'object') return false;
  const enc = String(env.CREW_ENCLAVE || '').trim().toLowerCase();
  const noNet = String(env.CREW_NO_NETWORK || '').trim().toLowerCase();
  return enc === '1' || enc === 'true' || enc === 'yes' || noNet === '1' || noNet === 'true' || noNet === 'yes';
}

function parseSemverParts(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const m = SEMVER_TOKEN_RE.exec(trimmed);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease: m[4] || '',
    normalized: `${Number.parseInt(m[1], 10)}.${Number.parseInt(m[2], 10)}.${Number.parseInt(m[3], 10)}${m[4] ? `-${m[4]}` : ''}`,
  };
}

/**
 * Extract a normalized semver string from `crew-graph --version` stdout/stderr
 * (e.g. `crew-graph 0.4.0` -> `0.4.0`). Linear O(N) token scan (zero ReDoS).
 */
function parseCrewGraphVersion(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const bounded = raw.slice(0, 512);
  for (const tok of bounded.split(/[\s,();]+/)) {
    if (!tok) continue;
    const parsed = parseSemverParts(tok);
    if (parsed) return parsed.normalized;
  }
  return null;
}

function compareSemver(a, b) {
  const pa = parseSemverParts(String(a || ''));
  const pb = parseSemverParts(String(b || ''));
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

/**
 * Offline `<10 ms` binary version probe (`crew-graph --version`, `shell: false`, scrubbed env).
 */
function getCrewGraphVersion(binPath, options = {}) {
  if (typeof binPath !== 'string' || !binPath.trim()) return null;
  const env = options.env || process.env;
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawnSync;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 10000)
    : DEFAULT_VERSION_TIMEOUT_MS;
  try {
    const res = spawnFn(binPath, ['--version'], {
      encoding: 'utf8',
      shell: false,
      env: scrubChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024,
    });
    if (!res || res.error || res.status !== 0) return null;
    return parseCrewGraphVersion(`${String(res.stdout || '')}\n${String(res.stderr || '')}`);
  } catch {
    return null;
  }
}

function resolveToolVersionsPath(env = process.env, crewConfigDir = null) {
  const baseDir = crewConfigDir ? path.resolve(crewConfigDir) : resolveCrewConfigDir(env);
  return {
    configDir: baseDir,
    cachePath: path.join(baseDir, 'tool-versions.json'),
  };
}

/**
 * Read `$CREW_CONFIG_DIR/tool-versions.json` fail-closed (`0 ms` offline cache; throws on symlink tampering).
 */
function readToolVersionsCache(options = {}) {
  const env = options.env || process.env;
  const { configDir, cachePath } = resolveToolVersionsPath(env, options.crewConfigDir || null);
  const stopDir = resolveStopDirForConfig(configDir, env);
  assertNoAncestorSymlinks(cachePath, 'tool-versions.json', stopDir);
  const st = assertNotSymlinkIfExists(cachePath, 'tool-versions.json');
  if (!st || !st.isFile() || st.size === 0) {
    return {
      schema: TOOL_VERSIONS_SCHEMA,
      schemaVersion: TOOL_VERSIONS_SCHEMA_VERSION,
      tools: {},
      exists: false,
    };
  }
  try {
    const raw = readRegularFileBounded(cachePath, MAX_TOOL_VERSIONS_FILE_BYTES, 'tool-versions.json', stopDir);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        schema: TOOL_VERSIONS_SCHEMA,
        schemaVersion: TOOL_VERSIONS_SCHEMA_VERSION,
        tools: {},
        exists: true,
      };
    }
    const tools = parsed.tools && typeof parsed.tools === 'object' && !Array.isArray(parsed.tools)
      ? parsed.tools
      : {};
    return {
      schema: TOOL_VERSIONS_SCHEMA,
      schemaVersion: TOOL_VERSIONS_SCHEMA_VERSION,
      tools,
      exists: true,
    };
  } catch {
    return {
      schema: TOOL_VERSIONS_SCHEMA,
      schemaVersion: TOOL_VERSIONS_SCHEMA_VERSION,
      tools: {},
      exists: true,
    };
  }
}

function writeToolVersionsCache(toolsMap, options = {}) {
  const env = options.env || process.env;
  const { configDir, cachePath } = resolveToolVersionsPath(env, options.crewConfigDir || null);
  const stopDir = resolveStopDirForConfig(configDir, env);
  assertNoAncestorSymlinks(cachePath, 'tool-versions.json', stopDir);
  fs.mkdirSync(configDir, { recursive: true });
  const payload = {
    schema: TOOL_VERSIONS_SCHEMA,
    schemaVersion: TOOL_VERSIONS_SCHEMA_VERSION,
    tools: toolsMap && typeof toolsMap === 'object' && !Array.isArray(toolsMap) ? toolsMap : {},
  };
  writeAtomicNoFollow(
    cachePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'tool-versions.json',
    0o600,
    stopDir
  );
  return payload;
}

function fetchHttpsBuffer(urlString, {
  timeoutMs = DEFAULT_RELEASE_HTTP_TIMEOUT_MS,
  maxBytes = MAX_RELEASE_API_BYTES,
  accept = 'application/vnd.github+json',
} = {}, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(new Error(`Invalid HTTPS URL: ${err.message}`));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Refusing non-HTTPS URL for crew-graph release fetch'));
      return;
    }
    if (!ALLOWED_RELEASE_DOWNLOAD_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
      reject(new Error(`Refusing untrusted release host: ${parsedUrl.hostname}`));
      return;
    }
    const req = https.get(
      parsedUrl,
      {
        headers: {
          'User-Agent': 'crew-flashmob',
          Accept: accept,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400 && res.headers && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Too many HTTPS redirects'));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsedUrl).toString();
          } catch (err) {
            reject(new Error(`Invalid redirect URL: ${err.message}`));
            return;
          }
          fetchHttpsBuffer(nextUrl, { timeoutMs, maxBytes, accept }, redirectsLeft - 1)
            .then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} fetching ${parsedUrl.hostname}${parsedUrl.pathname}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error(`Response exceeded max size (${maxBytes} bytes)`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks, total)));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`HTTPS request timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
  });
}

/**
 * Parse a `SHA256SUMS.txt` file and verify `buffer` against the expected digest
 * for `assetFilename` using constant-time `crypto.timingSafeEqual`.
 */
function verifySha256SumsText(sumsText, assetFilename, buffer) {
  if (typeof sumsText !== 'string' || !assetFilename || !Buffer.isBuffer(buffer)) {
    return { ok: false, expected: null, actual: null, error: 'Invalid SHA256SUMS inputs' };
  }
  const actualHex = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  let expectedHex = null;
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const hash = parts[0].toLowerCase();
    const fileToken = parts[1].replace(/^\*/, '').replace(/^\.\//, '');
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    if (fileToken === assetFilename || path.posix.basename(fileToken) === assetFilename) {
      expectedHex = hash;
      break;
    }
  }
  if (!expectedHex) {
    return {
      ok: false,
      expected: null,
      actual: actualHex,
      error: `Asset "${assetFilename}" not found in SHA256SUMS.txt`,
    };
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  const match = expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
  return {
    ok: match,
    expected: expectedHex,
    actual: actualHex,
    error: match ? null : `SHA-256 mismatch for ${assetFilename}`,
  };
}

/**
 * Check GitHub Releases for the latest `crew-graph` version using the 24h
 * `$CREW_CONFIG_DIR/tool-versions.json` cache. Strictly opt-in and hard-blocked
 * under `--enclave` / `CREW_ENCLAVE=1` / `CREW_NO_NETWORK=1`.
 */
async function checkLatestCrewGraphRelease(options = {}) {
  const env = options.env || process.env;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const forceRefresh = Boolean(options.forceRefresh);
  const enclaveBlocked = isEnclaveBlocked(env, Boolean(options.enclave));
  const cache = readToolVersionsCache({ env, crewConfigDir: options.crewConfigDir });
  const entry = cache.tools && cache.tools[CREW_GRAPH_BINARY] && typeof cache.tools[CREW_GRAPH_BINARY] === 'object'
    ? cache.tools[CREW_GRAPH_BINARY]
    : null;
  const cachedVersion = entry && typeof entry.latestVersion === 'string'
    ? parseCrewGraphVersion(entry.latestVersion)
    : null;
  const cachedAtMs = entry && typeof entry.checkedAtUtc === 'string' ? Date.parse(entry.checkedAtUtc) : NaN;
  const cacheFresh = Boolean(
    cachedVersion &&
    Number.isFinite(cachedAtMs) &&
    nowMs - cachedAtMs < TOOL_VERSION_CACHE_TTL_MS &&
    nowMs >= cachedAtMs
  );

  if (cacheFresh && !forceRefresh) {
    return {
      ok: true,
      latestVersion: cachedVersion,
      checkedAtUtc: entry.checkedAtUtc,
      fromCache: true,
      enclaveBlocked,
    };
  }

  if (enclaveBlocked) {
    return {
      ok: Boolean(cachedVersion),
      latestVersion: cachedVersion,
      checkedAtUtc: (entry && entry.checkedAtUtc) || null,
      fromCache: Boolean(cachedVersion),
      enclaveBlocked: true,
      error: cachedVersion ? null : 'Network release check blocked in enclave/no-network mode',
    };
  }

  try {
    let releaseObj;
    if (typeof options.fetchJsonFn === 'function') {
      releaseObj = await options.fetchJsonFn(CREW_GRAPH_LATEST_RELEASE_API_URL);
    } else {
      const buf = await fetchHttpsBuffer(CREW_GRAPH_LATEST_RELEASE_API_URL, {
        timeoutMs: options.timeoutMs || DEFAULT_RELEASE_HTTP_TIMEOUT_MS,
        maxBytes: MAX_RELEASE_API_BYTES,
        accept: 'application/vnd.github+json',
      });
      releaseObj = JSON.parse(buf.toString('utf8'));
    }
    const rawTag = releaseObj && (releaseObj.tag_name || releaseObj.name || releaseObj.version);
    const latestVersion = parseCrewGraphVersion(String(rawTag || ''));
    if (!latestVersion) {
      return {
        ok: false,
        latestVersion: cachedVersion,
        checkedAtUtc: (entry && entry.checkedAtUtc) || null,
        fromCache: false,
        enclaveBlocked: false,
        error: 'Could not parse semver tag from crew-graph release response',
      };
    }
    const checkedAtUtc = new Date(nowMs).toISOString();
    const nextTools = {
      ...(cache.tools || {}),
      [CREW_GRAPH_BINARY]: {
        latestVersion,
        checkedAtUtc,
        source: 'github-releases',
      },
    };
    try {
      writeToolVersionsCache(nextTools, { env, crewConfigDir: options.crewConfigDir });
    } catch {
      // Non-fatal if config dir is read-only
    }
    return {
      ok: true,
      latestVersion,
      checkedAtUtc,
      fromCache: false,
      enclaveBlocked: false,
    };
  } catch (err) {
    return {
      ok: false,
      latestVersion: cachedVersion,
      checkedAtUtc: (entry && entry.checkedAtUtc) || null,
      fromCache: Boolean(cachedVersion),
      enclaveBlocked: false,
      error: err && err.message ? String(err.message).slice(0, 240) : 'Failed to query crew-graph latest release',
    };
  }
}

function findExtractedBinary(dir, binaryName, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isFile() && ent.name === binaryName) return full;
    if (ent.isDirectory()) {
      const nested = findExtractedBinary(full, binaryName, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Upgrade (or check upgrade status for) the single shared `crew-graph` binary on PATH.
 * - Hard-blocked in `--enclave` / `CREW_ENCLAVE=1` / `CREW_NO_NETWORK=1` mode.
 * - Prefers SHA-256-verified prebuilt GitHub Release binary (no Rust required).
 * - Falls back to `cargo install --git ... --locked --force crew-graph` when no prebuilt asset matches.
 */
async function upgradeCrewGraphBinary(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const checkOnly = Boolean(options.checkOnly);
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const enclaveBlocked = isEnclaveBlocked(env, Boolean(options.enclave));
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawnSync;

  const bin = findCrewGraphBinary(env, { allowLegacy: false, platform });
  const installedVersion = bin.found
    ? getCrewGraphVersion(bin.path, { env, spawnFn })
    : null;
  const belowMinimum = Boolean(
    installedVersion && compareSemver(installedVersion, MIN_CREW_GRAPH_VERSION) < 0
  );

  if (enclaveBlocked) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      enclaveBlocked: true,
      action: 'blocked-enclave',
      binaryAvailable: bin.found,
      installedVersion,
      minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
      belowMinimum,
      latestVersion: null,
      error: 'crew-graph upgrade is blocked in enclave/no-network mode',
    };
  }

  let latestVersion = options.targetVersion ? parseCrewGraphVersion(options.targetVersion) : null;
  let fromCache = false;
  if (!latestVersion) {
    const check = await checkLatestCrewGraphRelease({
      env,
      crewConfigDir: options.crewConfigDir,
      enclave: false,
      forceRefresh: !checkOnly || Boolean(options.forceRefresh),
      nowMs: options.nowMs,
      fetchJsonFn: options.fetchJsonFn,
      timeoutMs: options.timeoutMs,
    });
    if (!check.ok && !check.latestVersion) {
      return {
        schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
        ok: false,
        enclaveBlocked: false,
        action: 'check-failed',
        binaryAvailable: bin.found,
        installedVersion,
        minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
        belowMinimum,
        latestVersion: null,
        error: check.error || 'Unable to determine latest crew-graph release',
      };
    }
    latestVersion = check.latestVersion;
    fromCache = check.fromCache;
  }

  const cmp = installedVersion && latestVersion ? compareSemver(installedVersion, latestVersion) : null;
  const updateAvailable = !bin.found || (cmp !== null ? cmp < 0 : true);

  if (!updateAvailable && !force) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: true,
      enclaveBlocked: false,
      action: 'up-to-date',
      binaryAvailable: true,
      installedVersion,
      minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
      belowMinimum: false,
      latestVersion,
      fromCache,
      updateAvailable: false,
    };
  }

  const assetName = CREW_GRAPH_RELEASE_ASSETS[`${platform}:${arch}`] || null;
  const tag = `v${latestVersion}`;
  const assetUrl = assetName ? `${CREW_GRAPH_RELEASE_BASE_URL}/download/${tag}/${assetName}` : null;
  const sumsUrl = assetName ? `${CREW_GRAPH_RELEASE_BASE_URL}/download/${tag}/SHA256SUMS.txt` : null;
  const home = getHomeDir(env);
  const binName = platform === 'win32' ? 'crew-graph.exe' : 'crew-graph';
  const defaultDest = options.installPath
    ? path.resolve(options.installPath)
    : (bin.found ? bin.path : path.join(home || os.homedir(), '.local', 'bin', binName));

  if (checkOnly || dryRun) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: true,
      enclaveBlocked: false,
      action: checkOnly ? 'update-available' : 'would-upgrade',
      binaryAvailable: bin.found,
      installedVersion,
      minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
      belowMinimum,
      latestVersion,
      fromCache,
      updateAvailable: true,
      method: assetName ? 'prebuilt-sha256' : 'cargo-force',
      asset: assetName,
    };
  }

  // Strategy 1: SHA-256-verified prebuilt GitHub release archive
  let prebuiltError = null;
  if (assetName && assetUrl && sumsUrl) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-graph-upgrade-'));
    try {
      const downloadFn = typeof options.downloadFn === 'function'
        ? options.downloadFn
        : (url, maxBytes) => fetchHttpsBuffer(url, {
            timeoutMs: options.timeoutMs || 30000,
            maxBytes,
            accept: 'application/octet-stream',
          });
      const sumsBuf = await downloadFn(sumsUrl, MAX_SHA256SUMS_BYTES);
      const archiveBuf = await downloadFn(assetUrl, MAX_RELEASE_ARCHIVE_BYTES);
      const sumsText = Buffer.isBuffer(sumsBuf) ? sumsBuf.toString('utf8') : String(sumsBuf || '');
      const archiveBuffer = Buffer.isBuffer(archiveBuf) ? archiveBuf : Buffer.from(archiveBuf);
      const verified = verifySha256SumsText(sumsText, assetName, archiveBuffer);
      if (!verified.ok) {
        throw new Error(verified.error || 'SHA-256 verification failed');
      }

      const archivePath = path.join(tmpDir, assetName);
      const extractDir = path.join(tmpDir, 'extract');
      fs.writeFileSync(archivePath, archiveBuffer, { mode: 0o600 });
      fs.mkdirSync(extractDir, { recursive: true });

      let extractRes;
      if (assetName.endsWith('.tar.gz')) {
        extractRes = spawnFn('tar', ['-xzf', archivePath, '-C', extractDir], {
          encoding: 'utf8',
          shell: false,
          env: scrubChildEnv(env),
          timeout: 30000,
        });
      } else if (assetName.endsWith('.zip')) {
        extractRes = platform === 'win32'
          ? spawnFn('powershell.exe', [
              '-NoProfile',
              '-Command',
              `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
            ], { encoding: 'utf8', shell: false, env: scrubChildEnv(env), timeout: 30000 })
          : spawnFn('unzip', ['-q', archivePath, '-d', extractDir], {
              encoding: 'utf8',
              shell: false,
              env: scrubChildEnv(env),
              timeout: 30000,
            });
      } else {
        throw new Error(`Unsupported release archive format: ${assetName}`);
      }
      if (!extractRes || extractRes.error || extractRes.status !== 0) {
        throw new Error(
          (extractRes && extractRes.error && extractRes.error.message) ||
          String((extractRes && (extractRes.stderr || extractRes.stdout)) || 'archive extraction failed').trim().slice(0, 200)
        );
      }

      const extractedBin = findExtractedBinary(extractDir, binName);
      if (!extractedBin) {
        throw new Error(`Extracted archive did not contain ${binName}`);
      }
      const binBytes = fs.readFileSync(extractedBin);
      const destDir = path.dirname(defaultDest);
      const stopDir = resolveStopDirForConfig(destDir, env);
      assertNoAncestorSymlinks(defaultDest, 'crew-graph install target', stopDir);
      assertNotSymlinkIfExists(defaultDest, 'crew-graph install target');
      fs.mkdirSync(destDir, { recursive: true });
      const stagedPath = path.join(destDir, `.${binName}.tmp-${process.pid}-${Date.now()}`);
      fs.writeFileSync(stagedPath, binBytes, { mode: platform === 'win32' ? 0o600 : 0o755 });
      fs.renameSync(stagedPath, defaultDest);
      const newVersion = getCrewGraphVersion(defaultDest, { env, spawnFn }) || latestVersion;

      return {
        schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
        ok: true,
        enclaveBlocked: false,
        action: 'upgraded',
        method: 'prebuilt-sha256',
        binaryAvailable: true,
        previousVersion: installedVersion,
        installedVersion: newVersion,
        minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
        belowMinimum: Boolean(newVersion && compareSemver(newVersion, MIN_CREW_GRAPH_VERSION) < 0),
        latestVersion,
        sha256: verified.actual,
        asset: assetName,
      };
    } catch (err) {
      prebuiltError = err && err.message ? err.message : 'Prebuilt upgrade failed';
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  // Strategy 2: Cargo source fallback (`--locked --force`)
  const cargoArgs = ['install', '--git', `${CREW_GRAPH_REPO_URL}.git`, '--locked', '--force', CREW_GRAPH_BINARY];
  const cargoRes = spawnFn('cargo', cargoArgs, {
    encoding: 'utf8',
    shell: false,
    env: scrubChildEnv(env),
    timeout: 300000,
    maxBuffer: 1024 * 1024,
  });
  if (cargoRes && !cargoRes.error && cargoRes.status === 0) {
    const refreshedBin = findCrewGraphBinary(env, { allowLegacy: false, platform });
    const newVersion = refreshedBin.found
      ? getCrewGraphVersion(refreshedBin.path, { env, spawnFn })
      : latestVersion;
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: true,
      enclaveBlocked: false,
      action: 'upgraded',
      method: 'cargo-force',
      binaryAvailable: true,
      previousVersion: installedVersion,
      installedVersion: newVersion,
      minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
      belowMinimum: Boolean(newVersion && compareSemver(newVersion, MIN_CREW_GRAPH_VERSION) < 0),
      latestVersion,
      ...(prebuiltError ? { prebuiltFallbackReason: prebuiltError.slice(0, 160) } : {}),
    };
  }

  const cargoErr = (cargoRes && cargoRes.error && cargoRes.error.message) ||
    String((cargoRes && (cargoRes.stderr || cargoRes.stdout)) || 'cargo install failed').trim().slice(0, 200);
  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: false,
    enclaveBlocked: false,
    action: 'upgrade-failed',
    binaryAvailable: bin.found,
    installedVersion,
    minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
    belowMinimum,
    latestVersion,
    error: prebuiltError ? `prebuilt: ${prebuiltError}; cargo: ${cargoErr}` : cargoErr,
  };
}

/**
 * Read `$CREW_CONFIG_DIR/graph-owner.json` fail-closed (returns `{ exists: false, ownedByFlashmob: false }`
 * when absent or invalid; throws on symlink tampering).
 */
function readGraphOwner(options = {}) {
  const env = options.env || process.env;
  const { configDir, ownerPath } = resolveGraphOwnerPath(env, options.crewConfigDir || null);
  const stopDir = resolveStopDirForConfig(configDir, env);

  assertNoAncestorSymlinks(ownerPath, 'graph-owner.json', stopDir);
  const st = assertNotSymlinkIfExists(ownerPath, 'graph-owner.json');
  if (!st || !st.isFile()) {
    return {
      exists: false,
      owner: null,
      ownedByFlashmob: false,
      version: null,
      binary: CREW_GRAPH_BINARY,
      storePath: CREW_GRAPH_STORE_REL,
      repoUrl: CREW_GRAPH_REPO_URL,
      updatedAt: null,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
    };
  }

  const raw = readRegularFileBounded(ownerPath, MAX_OWNER_FILE_BYTES, 'graph-owner.json', stopDir);
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      exists: true,
      owner: null,
      ownedByFlashmob: false,
      version: null,
      binary: CREW_GRAPH_BINARY,
      storePath: CREW_GRAPH_STORE_REL,
      repoUrl: CREW_GRAPH_REPO_URL,
      updatedAt: null,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
      invalid: true,
    };
  }

  const owner = parsed && isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
  return {
    exists: true,
    owner,
    ownedByFlashmob: owner === FLASHMOB_OWNER,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    binary: typeof parsed.binary === 'string' ? parsed.binary : CREW_GRAPH_BINARY,
    storePath: typeof parsed.storePath === 'string' ? parsed.storePath : CREW_GRAPH_STORE_REL,
    repoUrl: typeof parsed.repoUrl === 'string' ? parsed.repoUrl : CREW_GRAPH_REPO_URL,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
  };
}

/**
 * Atomically claim global graph ownership for CrewFlashMob at `$CREW_CONFIG_DIR/graph-owner.json`.
 */
function claimGraphOwnership(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const version = typeof options.version === 'string' && options.version.trim()
    ? options.version.trim()
    : '0.5.0';
  const owner = options.owner && isValidOwnerId(options.owner) ? options.owner.trim() : FLASHMOB_OWNER;
  const { configDir, ownerPath } = resolveGraphOwnerPath(env, options.crewConfigDir || null);
  const stopDir = resolveStopDirForConfig(configDir, env);

  const payload = {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    owner,
    version,
    binary: CREW_GRAPH_BINARY,
    storePath: CREW_GRAPH_STORE_REL,
    repoUrl: CREW_GRAPH_REPO_URL,
    updatedAt: new Date().toISOString(),
  };

  if (dryRun) {
    return {
      claimed: false,
      dryRun: true,
      owner,
      ownerPath: '$CREW_CONFIG_DIR/graph-owner.json',
      action: `would claim graph ownership for ${owner} at $CREW_CONFIG_DIR/graph-owner.json`,
      payload,
    };
  }

  assertNoAncestorSymlinks(ownerPath, 'graph-owner.json', stopDir);
  assertNotSymlinkIfExists(ownerPath, 'graph-owner.json');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(ownerPath, 'graph-owner.json', stopDir);

  writeAtomicNoFollow(
    ownerPath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'graph-owner.json',
    0o600,
    stopDir
  );

  return {
    claimed: true,
    dryRun: false,
    owner,
    ownerPath: '$CREW_CONFIG_DIR/graph-owner.json',
    action: `claimed by ${owner} ($CREW_CONFIG_DIR/graph-owner.json)`,
    payload,
  };
}

function isExecutableRegularFile(filePath, platform = process.platform) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `crew-graph` executable (or legacy `propeller-graph` when `allowLegacy` is true)
 * on PATH and standard user bin directories (`~/.local/bin`, `~/.cargo/bin`, `$CREW_CONFIG_DIR/bin`).
 */
function findCrewGraphBinary(env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const allowLegacy = Boolean(options.allowLegacy);
  const names = platform === 'win32'
    ? (allowLegacy ? ['crew-graph.exe', 'crew-graph', 'propeller-graph.exe', 'propeller-graph'] : ['crew-graph.exe', 'crew-graph'])
    : (allowLegacy ? ['crew-graph', 'propeller-graph'] : ['crew-graph']);

  const searchDirs = [];
  const seenDirs = new Set();
  const addDir = (d) => {
    if (typeof d !== 'string' || !d.trim()) return;
    const resolved = path.resolve(d.trim());
    if (!seenDirs.has(resolved)) {
      seenDirs.add(resolved);
      searchDirs.push(resolved);
    }
  };

  const pathEnv = (env && (env.PATH || env.Path)) || '';
  for (const entry of String(pathEnv).split(path.delimiter)) {
    addDir(entry);
  }

  const home = getHomeDir(env);
  if (home) {
    addDir(path.join(home, '.local', 'bin'));
    addDir(path.join(home, '.cargo', 'bin'));
  }
  try {
    addDir(path.join(resolveCrewConfigDir(env), 'bin'));
  } catch {
    // ignore
  }

  for (const name of names) {
    for (const dir of searchDirs) {
      const candidate = path.join(dir, name);
      if (isExecutableRegularFile(candidate, platform)) {
        return {
          found: true,
          binary: name.replace(/\.exe$/i, ''),
          path: candidate,
        };
      }
    }
  }

  return { found: false, binary: null, path: null };
}

function inspectRepoGraphMetadata(cwd) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const candidates = [
    { rel: CREW_GRAPH_STORE_REL, source: 'crew-graph' },
    { rel: LEGACY_PROPELLER_STORE_REL, source: 'propeller-graph' },
    { rel: LEGACY_RUSTY_STORE_REL, source: 'rustygraphify' },
  ];

  for (const cand of candidates) {
    const full = path.join(resolvedCwd, ...cand.rel.split('/'));
    assertNoAncestorSymlinks(full, cand.rel, resolvedCwd);
    const st = assertNotSymlinkIfExists(full, cand.rel);
    if (!st || !st.isFile()) continue;

    let owner = null;
    let schema = null;
    let generatorVersion = null;
    let nodeCount = null;
    let edgeCount = null;
    if (st.size > 0 && st.size <= MAX_GRAPH_META_READ_BYTES) {
      try {
        const raw = readRegularFileBounded(full, MAX_GRAPH_META_READ_BYTES, cand.rel, resolvedCwd);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          owner = isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
          schema = typeof parsed.schema === 'string' ? parsed.schema : null;
          const rawGenVer =
            parsed.crewGraphVersion ||
            parsed.generatorVersion ||
            parsed.builtByVersion ||
            (parsed.meta && typeof parsed.meta === 'object' ? (parsed.meta.crewGraphVersion || parsed.meta.generatorVersion || parsed.meta.version) : null) ||
            (typeof parsed.version === 'string' ? parsed.version : null);
          generatorVersion = rawGenVer ? parseCrewGraphVersion(String(rawGenVer)) : null;
          if (parsed.stats && typeof parsed.stats === 'object') {
            if (Number.isInteger(parsed.stats.nodeCount)) nodeCount = parsed.stats.nodeCount;
            if (Number.isInteger(parsed.stats.edgeCount)) edgeCount = parsed.stats.edgeCount;
          } else if (Array.isArray(parsed.nodes)) {
            nodeCount = parsed.nodes.length;
            edgeCount = Array.isArray(parsed.edges)
              ? parsed.edges.length
              : Array.isArray(parsed.links)
                ? parsed.links.length
                : null;
          }
        }
      } catch {
        // leave metadata null if unparseable
      }
    }

    return {
      present: true,
      path: cand.rel,
      source: cand.source,
      owner,
      schema,
      generatorVersion,
      bytes: st.size,
      mtimeUtc: new Date(st.mtimeMs).toISOString(),
      nodeCount,
      edgeCount,
    };
  }

  return {
    present: false,
    path: CREW_GRAPH_STORE_REL,
    source: 'none',
    owner: null,
    schema: null,
    generatorVersion: null,
    bytes: null,
    mtimeUtc: null,
    nodeCount: null,
    edgeCount: null,
  };
}

function getGraphOwnershipStatus(options = {}) {
  const env = options.env || process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const globalOwner = readGraphOwner({ env, crewConfigDir: options.crewConfigDir });
  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  const legacyBin = bin.found ? null : findCrewGraphBinary(env, { allowLegacy: true });
  const binaryVersion = bin.found
    ? getCrewGraphVersion(bin.path, { env, spawnFn: options.spawnFn })
    : null;
  const repoGraph = inspectRepoGraphMetadata(cwd);

  let cachedLatestVersion = null;
  try {
    const cache = readToolVersionsCache({ env, crewConfigDir: options.crewConfigDir });
    const entry = cache.tools && cache.tools[CREW_GRAPH_BINARY];
    if (entry && typeof entry.latestVersion === 'string') {
      cachedLatestVersion = parseCrewGraphVersion(entry.latestVersion);
    }
  } catch {
    // non-fatal
  }

  const belowMinimum = Boolean(
    binaryVersion && compareSemver(binaryVersion, MIN_CREW_GRAPH_VERSION) < 0
  );
  const updateAvailable = Boolean(
    binaryVersion &&
    cachedLatestVersion &&
    compareSemver(binaryVersion, cachedLatestVersion) < 0
  );
  const outdated = belowMinimum || updateAvailable;
  const staleGeneratorVersion = Boolean(
    repoGraph.present &&
    repoGraph.source === 'crew-graph' &&
    repoGraph.generatorVersion &&
    binaryVersion &&
    compareSemver(repoGraph.generatorVersion, binaryVersion) < 0
  );

  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: true,
    ownedByFlashmob: globalOwner.ownedByFlashmob,
    globalOwner,
    binary: {
      name: CREW_GRAPH_BINARY,
      available: bin.found,
      version: binaryVersion,
      minRecommendedVersion: MIN_CREW_GRAPH_VERSION,
      cachedLatestVersion,
      outdated,
      belowMinimum,
      updateAvailable,
      legacyFallbackAvailable: Boolean(legacyBin && legacyBin.found),
      installCommand: 'node scripts/install-tools.js --tools crew-graph',
      upgradeCommand: 'crew-flashmob graph upgrade',
      repoUrl: CREW_GRAPH_REPO_URL,
    },
    repoGraph: {
      ...repoGraph,
      staleGeneratorVersion,
    },
  };
}

/**
 * Deterministic `$0` auto-bootstrap helper for code repos:
 * - Returns immediately (`rebuilt: false`) when `.crew/graph.json` is already present and up to date.
 * - Auto-runs `runFlashmobGraphBuild()` when `crew-graph` is on PATH and `.crew/graph.json` is
 *   absent (or generated by an older `crew-graph` binary when `refreshIfStaleGenerator` is true).
 * - Never fails silently: returns explicit `graphStatus: 'absent'` + `warning: 'GRAPH-ABSENT: ...'`
 *   whenever no graph is available.
 */
function ensureRepoGraph(options = {}) {
  const env = options.env || process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const autoBuild = options.autoBuild !== false;
  const refreshIfStaleGenerator = options.refreshIfStaleGenerator !== false;
  const navMode = String((env && env.CREW_GRAPH_NAVIGATION_MODE) || '').trim().toLowerCase();

  if (navMode === 'disabled' || navMode === 'off' || navMode === '0') {
    return {
      available: false,
      graphStatus: 'absent',
      rebuilt: false,
      reason: 'disabled',
      warning: 'GRAPH-ABSENT: no reachability/sink analysis (reason=CREW_GRAPH_NAVIGATION_MODE=disabled)',
    };
  }

  const meta = inspectRepoGraphMetadata(cwd);
  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  const binaryVersion = bin.found ? getCrewGraphVersion(bin.path, { env, spawnFn: options.spawnFn }) : null;
  const staleGenerator = Boolean(
    refreshIfStaleGenerator &&
    meta.present &&
    meta.source === 'crew-graph' &&
    meta.generatorVersion &&
    binaryVersion &&
    compareSemver(meta.generatorVersion, binaryVersion) < 0
  );

  if (meta.present && !staleGenerator) {
    return {
      available: true,
      graphStatus: 'present',
      rebuilt: false,
      source: meta.source,
      path: meta.path,
      binaryVersion,
      generatorVersion: meta.generatorVersion,
      warning: null,
    };
  }

  if (!bin.found) {
    if (meta.present) {
      return {
        available: true,
        graphStatus: 'present',
        rebuilt: false,
        source: meta.source,
        path: meta.path,
        binaryVersion: null,
        generatorVersion: meta.generatorVersion,
        warning: null,
      };
    }
    return {
      available: false,
      graphStatus: 'absent',
      rebuilt: false,
      reason: 'binary-missing',
      warning: 'GRAPH-ABSENT: no reachability/sink analysis (reason=crew-graph binary not installed; run `node scripts/install-tools.js --tools crew-graph`)',
    };
  }

  if (!autoBuild) {
    return {
      available: meta.present,
      graphStatus: meta.present ? 'present' : 'absent',
      rebuilt: false,
      reason: meta.present ? 'stale-generator' : 'auto-build-disabled',
      warning: meta.present
        ? null
        : 'GRAPH-ABSENT: no reachability/sink analysis (reason=auto-build disabled and .crew/graph.json missing; run `crew-flashmob graph build`)',
    };
  }

  const built = runFlashmobGraphBuild({
    cwd,
    env,
    crewConfigDir: options.crewConfigDir,
    jobs: options.jobs,
    concurrent: Boolean(options.concurrent),
    force: staleGenerator || Boolean(options.force),
    version: options.version,
    timeoutMs: options.timeoutMs,
  });

  if (built && built.ok) {
    return {
      available: true,
      graphStatus: 'present',
      rebuilt: true,
      reason: staleGenerator ? 'rebuilt-stale-generator' : 'bootstrapped',
      source: 'crew-graph',
      path: built.graphPath || CREW_GRAPH_STORE_REL,
      binaryVersion,
      nodeCount: built.nodeCount,
      edgeCount: built.edgeCount,
      warning: null,
    };
  }

  if (meta.present) {
    return {
      available: true,
      graphStatus: 'present',
      rebuilt: false,
      source: meta.source,
      path: meta.path,
      binaryVersion,
      generatorVersion: meta.generatorVersion,
      warning: null,
    };
  }

  const errDetail = built && built.error ? String(built.error).slice(0, 140) : 'build failed';
  return {
    available: false,
    graphStatus: 'absent',
    rebuilt: false,
    reason: 'build-failed',
    warning: `GRAPH-ABSENT: no reachability/sink analysis (reason=crew-graph build failed: ${errDetail})`,
  };
}

/**
 * Claim ownership for CrewFlashMob and run `crew-graph build --json --owner crew-flashmob --root <cwd>`.
 */
function runFlashmobGraphBuild(options = {}) {
  const env = options.env || process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const force = Boolean(options.force);
  const version = options.version || '0.5.0';
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 300000)
    : DEFAULT_BUILD_TIMEOUT_MS;

  const claim = claimGraphOwnership({
    env,
    crewConfigDir: options.crewConfigDir,
    version,
    owner: FLASHMOB_OWNER,
  });

  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  if (!bin.found) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      claimed: claim.claimed,
      owner: FLASHMOB_OWNER,
      binaryAvailable: false,
      graphPath: CREW_GRAPH_STORE_REL,
      error: `crew-graph binary not found on PATH; install with: node scripts/install-tools.js --tools crew-graph (or cargo install --git ${CREW_GRAPH_REPO_URL}.git --locked crew-graph)`,
    };
  }

  const jobsInfo = resolveCrewGraphJobs({
    jobs: options.jobs,
    env,
    concurrent: Boolean(options.concurrent),
  });

  const args = ['build', '--json', '--owner', FLASHMOB_OWNER, '--root', cwd];
  if (force) args.push('--force');

  const { res, appliedJobs } = spawnCrewGraphWithJobsFallback(bin.path, args, {
    jobsInfo,
    env,
    timeoutMs,
    maxBuffer: 256 * 1024,
  });

  if (res.error) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      claimed: claim.claimed,
      owner: FLASHMOB_OWNER,
      binaryAvailable: true,
      graphPath: CREW_GRAPH_STORE_REL,
      jobs: appliedJobs,
      error: res.error.message || 'crew-graph execution failed',
    };
  }

  if (res.status !== 0) {
    const errText = String(res.stderr || res.stdout || '').trim().slice(0, 300);
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      claimed: claim.claimed,
      owner: FLASHMOB_OWNER,
      binaryAvailable: true,
      graphPath: CREW_GRAPH_STORE_REL,
      jobs: appliedJobs,
      exitCode: res.status,
      error: errText || `crew-graph exited with code ${res.status}`,
    };
  }

  let buildJson = null;
  try {
    buildJson = JSON.parse(String(res.stdout || '').trim());
  } catch {
    buildJson = null;
  }

  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: true,
    claimed: claim.claimed,
    owner: FLASHMOB_OWNER,
    binaryAvailable: true,
    graphPath: CREW_GRAPH_STORE_REL,
    jobs: appliedJobs,
    nodeCount: buildJson && Number.isInteger(buildJson.nodeCount) ? buildJson.nodeCount : null,
    edgeCount: buildJson && Number.isInteger(buildJson.edgeCount) ? buildJson.edgeCount : null,
    cycleCount: buildJson && Number.isInteger(buildJson.cycleCount) ? buildJson.cycleCount : null,
    symbolCount: buildJson && Number.isInteger(buildJson.symbolCount) ? buildJson.symbolCount : null,
    cacheHits: buildJson && Number.isInteger(buildJson.cacheHits) ? buildJson.cacheHits : null,
    rescanned: buildJson && Number.isInteger(buildJson.rescanned) ? buildJson.rescanned : null,
  };
}

/**
 * Run read-only, graph-scoped structural `crew-graph match <pattern>` with hardware-aware `--jobs`.
 * Supports `--json` (hard <= 8 KiB), `--paths-only`, and `-0`/`--null` output modes.
 */
function runCrewGraphMatch(options = {}) {
  const env = options.env || process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const pattern = validateSafeGraphArg(options.pattern, 'match pattern', { allowLeadingDash: false });
  if (Buffer.byteLength(pattern, 'utf8') > MAX_MATCH_PATTERN_BYTES) {
    throw new Error(`Invalid match pattern: exceeds ${MAX_MATCH_PATTERN_BYTES} UTF-8 bytes`);
  }
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 120000)
    : DEFAULT_QUERY_TIMEOUT_MS;
  const jobsInfo = resolveCrewGraphJobs({
    jobs: options.jobs,
    env,
    concurrent: options.concurrent !== false,
  });

  // Fail closed on invalid/unsafe arguments BEFORE checking binary availability.
  const args = ['match', pattern, '--root', cwd];
  if (options.inBlastRadius !== undefined && options.inBlastRadius !== null && options.inBlastRadius !== '') {
    args.push('--in-blast-radius', validateRelativeGraphPath(options.inBlastRadius, '--in-blast-radius'));
  }
  if (options.file !== undefined && options.file !== null && options.file !== '') {
    args.push('--file', validateRelativeGraphPath(options.file, '--file'));
  }
  if (options.prefix !== undefined && options.prefix !== null && options.prefix !== '') {
    args.push('--prefix', validateRelativeGraphPath(options.prefix, '--prefix'));
  }
  if (options.direction !== undefined && options.direction !== null && options.direction !== '') {
    const dir = String(options.direction).trim().toLowerCase();
    if (!['upstream', 'downstream', 'both'].includes(dir)) {
      throw new Error(`Invalid --direction "${options.direction}": expected upstream, downstream, or both`);
    }
    args.push('--direction', dir);
  }
  if (options.depth !== undefined && options.depth !== null && options.depth !== '') {
    const d = Number(options.depth);
    if (!Number.isInteger(d) || d < 1 || d > 16) {
      throw new Error(`Invalid --depth "${options.depth}": expected integer 1..16`);
    }
    args.push('--depth', String(d));
  }
  if (options.lang !== undefined && options.lang !== null && options.lang !== '') {
    const lang = String(options.lang).trim();
    if (!GRAPH_LANG_RE.test(lang)) {
      throw new Error(`Invalid --lang "${options.lang}"`);
    }
    args.push('--lang', lang);
  }

  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  if (!bin.found) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: false,
      jobs: jobsInfo.jobs,
      mode: options.nullDelim ? 'null' : options.pathsOnly ? 'paths-only' : 'json',
      data: null,
      paths: [],
      rawStdout: '',
      error: `crew-graph binary not found on PATH; install with: node scripts/install-tools.js --tools crew-graph`,
    };
  }
  if (options.top !== undefined && options.top !== null && options.top !== '') {
    const top = Number(options.top);
    if (!Number.isInteger(top) || top < 1 || top > 256) {
      throw new Error(`Invalid --top "${options.top}": expected integer 1..256`);
    }
    args.push('--top', String(top));
  }
  if (options.excludeTests) args.push('--exclude-tests');
  if (options.testsOnly) args.push('--tests-only');
  if (options.refresh) args.push('--refresh');

  const mode = options.nullDelim ? 'null' : options.pathsOnly ? 'paths-only' : 'json';
  if (mode === 'null') args.push('-0');
  else if (mode === 'paths-only') args.push('--paths-only');
  else args.push('--json');

  const { res, appliedJobs } = spawnCrewGraphWithJobsFallback(bin.path, args, {
    jobsInfo,
    env,
    timeoutMs,
    maxBuffer: 512 * 1024,
  });

  if (res.error) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      jobs: appliedJobs,
      mode,
      data: null,
      paths: [],
      rawStdout: '',
      error: res.error.message || 'crew-graph match execution failed',
    };
  }
  if (res.status !== 0) {
    const errText = String(res.stderr || res.stdout || '').trim().slice(0, 300);
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      jobs: appliedJobs,
      mode,
      exitCode: res.status,
      data: null,
      paths: [],
      rawStdout: '',
      error: errText || `crew-graph match exited with code ${res.status}`,
    };
  }

  const rawStdout = String(res.stdout || '');
  if (mode === 'null') {
    const paths = rawStdout.length === 0 ? [] : rawStdout.split('\0').filter(Boolean);
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: true,
      binaryAvailable: true,
      jobs: appliedJobs,
      mode,
      data: null,
      paths,
      rawStdout,
    };
  }
  if (mode === 'paths-only') {
    const paths = rawStdout.length === 0 ? [] : rawStdout.split(/\r?\n/).filter(Boolean);
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: true,
      binaryAvailable: true,
      jobs: appliedJobs,
      mode,
      data: null,
      paths,
      rawStdout,
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawStdout.trim());
  } catch {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      jobs: appliedJobs,
      mode,
      data: null,
      paths: [],
      rawStdout,
      error: 'crew-graph match returned invalid JSON',
    };
  }
  const paths = Array.isArray(parsed && parsed.matches)
    ? [...new Set(parsed.matches.map((m) => m && m.file).filter((f) => typeof f === 'string' && f))]
    : [];
  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: true,
    binaryAvailable: true,
    jobs: appliedJobs,
    mode,
    data: parsed,
    paths,
    rawStdout,
  };
}

/**
 * Execute up to 256 JSONL queries in a single `crew-graph batch --json` process spawn
 * with hardware-aware `--jobs`.
 */
function runCrewGraphBatch(options = {}) {
  const env = options.env || process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 120000)
    : DEFAULT_QUERY_TIMEOUT_MS;

  let lines = [];
  if (Array.isArray(options.queries)) {
    for (const q of options.queries) {
      if (!q || typeof q !== 'object' || Array.isArray(q)) {
        throw new Error('Invalid batch query: expected plain object');
      }
      lines.push(JSON.stringify(q));
    }
  } else if (typeof options.jsonl === 'string') {
    lines = options.jsonl.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  if (lines.length === 0) {
    throw new Error('crew-graph batch requires at least 1 query');
  }
  if (lines.length > MAX_BATCH_QUERIES) {
    throw new Error(`crew-graph batch supports at most ${MAX_BATCH_QUERIES} queries (got ${lines.length})`);
  }

  const jobsInfo = resolveCrewGraphJobs({
    jobs: options.jobs,
    env,
    concurrent: options.concurrent !== false,
  });

  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  if (!bin.found) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: false,
      jobs: jobsInfo.jobs,
      count: 0,
      results: [],
      rawStdout: '',
      error: `crew-graph binary not found on PATH; install with: node scripts/install-tools.js --tools crew-graph`,
    };
  }

  const args = ['batch', '--json', '--root', cwd];
  const { res, appliedJobs } = spawnCrewGraphWithJobsFallback(bin.path, args, {
    jobsInfo,
    env,
    timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    input: `${lines.join('\n')}\n`,
  });

  if (res.error) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      jobs: appliedJobs,
      count: 0,
      results: [],
      rawStdout: '',
      error: res.error.message || 'crew-graph batch execution failed',
    };
  }
  if (res.status !== 0) {
    const errText = String(res.stderr || res.stdout || '').trim().slice(0, 300);
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      jobs: appliedJobs,
      exitCode: res.status,
      count: 0,
      results: [],
      rawStdout: '',
      error: errText || `crew-graph batch exited with code ${res.status}`,
    };
  }

  const rawStdout = String(res.stdout || '');
  const results = [];
  for (const line of rawStdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      results.push(JSON.parse(trimmed));
    } catch {
      results.push({ ok: false, error: 'unparseable JSONL response line' });
    }
  }
  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: true,
    binaryAvailable: true,
    jobs: appliedJobs,
    count: results.length,
    results,
    rawStdout,
  };
}

/**
 * Run any file-returning `crew-graph` command in composable `--paths-only` or `-0` (`--null`)
 * mode for safe `xargs -0 sg` / `rg` / formatter pipelines (emits 0 bytes on empty results).
 */
function runCrewGraphPaths(options = {}) {
  const env = options.env || process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const command = String(options.command || '').trim().toLowerCase();
  if (!PATHS_ONLY_COMMANDS.has(command)) {
    throw new Error(`Unsupported crew-graph paths command "${options.command}"`);
  }
  const nullDelim = Boolean(options.nullDelim);
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 120000)
    : DEFAULT_QUERY_TIMEOUT_MS;
  const jobsInfo = resolveCrewGraphJobs({
    jobs: options.jobs,
    env,
    concurrent: options.concurrent !== false,
  });

  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  if (!bin.found) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: false,
      command,
      jobs: jobsInfo.jobs,
      nullDelim,
      paths: [],
      rawStdout: '',
      error: `crew-graph binary not found on PATH; install with: node scripts/install-tools.js --tools crew-graph`,
    };
  }

  const args = [command];
  if (command === 'match') {
    args.push(validateSafeGraphArg(options.pattern, 'match pattern', { allowLeadingDash: false }));
  }
  const targets = Array.isArray(options.targets)
    ? options.targets
    : typeof options.targets === 'string' && options.targets.trim()
      ? options.targets.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  for (const t of targets) {
    const arg = (command === 'symbol' || command === 'dataflow')
      ? validateSafeGraphArg(t, 'target symbol')
      : validateRelativeGraphPath(t, 'target path');
    args.push(arg);
  }
  args.push('--root', cwd);
  if (options.inBlastRadius) {
    args.push('--in-blast-radius', validateRelativeGraphPath(options.inBlastRadius, '--in-blast-radius'));
  }
  if (options.file) {
    args.push('--file', validateRelativeGraphPath(options.file, '--file'));
  }
  if (options.prefix) {
    args.push('--prefix', validateRelativeGraphPath(options.prefix, '--prefix'));
  }
  if (options.depth !== undefined && options.depth !== null && options.depth !== '') {
    const d = Number(options.depth);
    if (!Number.isInteger(d) || d < 1 || d > 16) {
      throw new Error(`Invalid --depth "${options.depth}": expected integer 1..16`);
    }
    args.push('--depth', String(d));
  }
  if (options.direction !== undefined && options.direction !== null && options.direction !== '') {
    const dir = String(options.direction).trim().toLowerCase();
    if (!VALID_GRAPH_DIRECTIONS.has(dir)) {
      throw new Error(`Invalid --direction "${options.direction}"`);
    }
    args.push('--direction', dir);
  }
  if (options.sink) {
    const sink = String(options.sink).trim();
    if (!GRAPH_SINK_RE.test(sink)) throw new Error(`Invalid --sink "${options.sink}"`);
    args.push('--sink', sink);
  }
  if (options.directOnly) args.push('--direct-only');
  if (options.lang) {
    const lang = String(options.lang).trim();
    if (!GRAPH_LANG_RE.test(lang)) throw new Error(`Invalid --lang "${options.lang}"`);
    args.push('--lang', lang);
  }
  if (options.excludeTests) args.push('--exclude-tests');
  if (options.testsOnly) args.push('--tests-only');
  if (options.refresh) args.push('--refresh');
  args.push(nullDelim ? '-0' : '--paths-only');

  const supportsJobs = command === 'match';
  const { res, appliedJobs } = spawnCrewGraphWithJobsFallback(bin.path, args, {
    jobsInfo: supportsJobs ? jobsInfo : { jobs: null, source: 'n/a', explicit: false },
    env,
    timeoutMs,
    maxBuffer: 1024 * 1024,
  });

  if (res.error) {
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      command,
      jobs: appliedJobs,
      nullDelim,
      paths: [],
      rawStdout: '',
      error: res.error.message || `crew-graph ${command} execution failed`,
    };
  }
  if (res.status !== 0) {
    const errText = String(res.stderr || res.stdout || '').trim().slice(0, 300);
    return {
      schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
      ok: false,
      binaryAvailable: true,
      command,
      jobs: appliedJobs,
      nullDelim,
      exitCode: res.status,
      paths: [],
      rawStdout: '',
      error: errText || `crew-graph ${command} exited with code ${res.status}`,
    };
  }

  const rawStdout = String(res.stdout || '');
  const paths = rawStdout.length === 0
    ? []
    : (nullDelim ? rawStdout.split('\0') : rawStdout.split(/\r?\n/)).filter(Boolean);
  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: true,
    binaryAvailable: true,
    command,
    jobs: appliedJobs,
    nullDelim,
    paths,
    rawStdout,
  };
}

module.exports = {
  GRAPH_OWNER_SCHEMA_VERSION,
  FLASHMOB_OWNER,
  CREW_GRAPH_BINARY,
  CREW_GRAPH_REPO,
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_LATEST_RELEASE_API_URL,
  CREW_GRAPH_RELEASE_BASE_URL,
  CREW_GRAPH_RELEASE_ASSETS,
  MIN_CREW_GRAPH_VERSION,
  TOOL_VERSIONS_SCHEMA,
  TOOL_VERSIONS_SCHEMA_VERSION,
  TOOL_VERSION_CACHE_TTL_MS,
  MAX_TOOL_VERSIONS_FILE_BYTES,
  CREW_GRAPH_STORE_REL,
  LEGACY_PROPELLER_STORE_REL,
  LEGACY_RUSTY_STORE_REL,
  MAX_GRAPH_JOBS,
  MAX_BATCH_QUERIES,
  MAX_GRAPH_CLI_JSON_BYTES,
  PATHS_ONLY_COMMANDS,
  resolveGraphOwnerPath,
  resolveToolVersionsPath,
  resolveCrewGraphJobs,
  isEnclaveBlocked,
  parseCrewGraphVersion,
  compareSemver,
  getCrewGraphVersion,
  readToolVersionsCache,
  writeToolVersionsCache,
  verifySha256SumsText,
  checkLatestCrewGraphRelease,
  upgradeCrewGraphBinary,
  readGraphOwner,
  claimGraphOwnership,
  findCrewGraphBinary,
  inspectRepoGraphMetadata,
  getGraphOwnershipStatus,
  ensureRepoGraph,
  runFlashmobGraphBuild,
  runCrewGraphMatch,
  runCrewGraphBatch,
  runCrewGraphPaths,
};
