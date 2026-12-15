'use strict';
/**
 * Zero-dependency, zero-token 8-hour auto-update checker & CLI-harness updater
 * for CrewFlashMob.
 *
 * - Persists user-configurable settings & check state atomically in
 *   `$CREW_CONFIG_DIR/auto-update.json` (0o600, symlink fail-closed).
 * - Default schedule: checks every 8 hours (`DEFAULT_INTERVAL_HOURS = 8`).
 * - Applies updates automatically ONLY when running inside a supported CLI
 *   harness (`claude`, `codex`, `antigravity`, `grok`, `gemini`, `copilot`,
 *   `pi`, `opencode`) — never inside Crew Desktop (`crew`) or unknown/non-CLI
 *   environments unless explicitly forced.
 * - Hard-blocks all outbound network traffic under `CREW_ENCLAVE=1` or
 *   `CREW_NO_NETWORK=1`.
 * - Never overwrites uncommitted local git worktree modifications (reports
 *   `update_available` safely instead).
 * - Lockfile (`auto-update.lock`, `wx` exclusive create, 5-minute stale guard)
 *   prevents concurrent statusbar/hook invocations from racing.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  getHomeDir,
  resolveCrewConfigDir,
  resolveStandaloneCliDir,
  syncDirectoryBundleAtomic,
} = require('./fs-safe');
const { detectRuntimeHarness, STANDALONE_CLI_BUNDLE_ITEMS } = require('./harness');

const ROOT = path.resolve(__dirname, '..');
const PACKAGE_JSON_PATH = path.join(ROOT, 'package.json');
const CLI_BIN_PATH = path.join(ROOT, 'bin', 'crew-flashmob.js');

const AUTO_UPDATE_SCHEMA_VERSION = 1;
const DEFAULT_INTERVAL_HOURS = 8;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 168;
const MAX_STATE_FILE_BYTES = 16 * 1024;
const MAX_GITHUB_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 5000;
const DEFAULT_GIT_TIMEOUT_MS = 20000;
const DEFAULT_INSTALL_TIMEOUT_MS = 45000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const MAX_AUTO_UPDATE_CLI_BYTES = 8192;

const REPO_SLUG = 'openasocket/CrewFlashMob';
const REPO_GIT_URL = `https://github.com/${REPO_SLUG}.git`;
const GITHUB_LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
const GITHUB_OWNER = 'openasocket';
const DEFAULT_PERSONAS_UPDATE_TIMEOUT_MS = 120_000;

const PUBLIC_PERSONA_REPOS = Object.freeze({
  neckbeard: 'NeckBeard',
  rainmaker: 'RainMaker',
  edgelord: 'EdgeLord',
  propellerhead: 'PropellerHead',
  hipster: 'Hipster',
  headhoncho: 'HeadHoncho',
  infrasmith: 'InfraSmith',
  storyteller: 'StoryTeller',
  cloutchaser: 'CloutChaser',
  userchamp: 'UserChamp',
  redline: 'RedLine',
  measureup: 'MeasureUp',
  dealmaker: 'DealMaker',
  pacemaker: 'PaceMaker',
  tinfoil: 'TinFoil',
  cipherpunk: 'CipherPunk',
});

const CLI_HARNESS_IDS = Object.freeze(
  new Set([
    'claude',
    'codex',
    'antigravity',
    'grok',
    'gemini',
    'copilot',
    'pi',
    'opencode',
  ])
);

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'protocol.file.allow=never',
]);

const VALID_SEMVER_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;

function readInstalledVersion(rootDir = ROOT) {
  try {
    const pkgPath = path.join(path.resolve(rootDir), 'package.json');
    assertNoAncestorSymlinks(pkgPath, 'package.json', path.resolve(rootDir));
    const raw = readRegularFileBounded(pkgPath, 65536, 'package.json', path.resolve(rootDir));
    const parsed = JSON.parse(raw);
    const ver = normalizeSemver(parsed && parsed.version);
    return ver || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = VALID_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = match[4] ? `-${match[4]}` : '';
  return `${major}.${minor}.${patch}${pre}`;
}

function parseSemverParts(raw) {
  const norm = normalizeSemver(raw);
  if (!norm) return null;
  const match = VALID_SEMVER_RE.exec(norm);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

/**
 * Compare two semver strings (`a` vs `b`).
 * Returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is invalid.
 */
function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  // Release > prerelease of same core version
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function parseIntervalHours(raw, fallback = DEFAULT_INTERVAL_HOURS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_INTERVAL_HOURS || n > MAX_INTERVAL_HOURS) {
    throw new Error(
      `Invalid auto-update interval "${raw}": expected integer hours between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}`
    );
  }
  return n;
}

function parseEnvBool(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return null;
}

function isEnclaveOrNoNetwork(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  return (
    parseEnvBool(safeEnv.CREW_ENCLAVE) === true ||
    parseEnvBool(safeEnv.CREW_NO_NETWORK) === true
  );
}

function isRunningInCliHarness(env = process.env, explicitHarness = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  // Crew Desktop explicitly sets CREW_APP — never auto-update as a CLI harness there
  if (safeEnv.CREW_APP && String(safeEnv.CREW_APP).trim() !== '' && !explicitHarness) {
    return { isCliHarness: false, harness: 'crew', source: 'env:CREW_APP' };
  }
  let detected;
  try {
    detected = detectRuntimeHarness(safeEnv, explicitHarness);
  } catch {
    return { isCliHarness: false, harness: 'unknown', source: 'invalid' };
  }
  const host = detected && detected.host ? String(detected.host).toLowerCase() : 'unknown';
  const isCliHarness = CLI_HARNESS_IDS.has(host);
  return {
    isCliHarness,
    harness: host,
    source: (detected && detected.source) || 'none',
  };
}

function resolveAutoUpdatePaths(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  return {
    cfgDir,
    statePath: path.join(cfgDir, 'auto-update.json'),
    lockPath: path.join(cfgDir, 'auto-update.lock'),
  };
}

function sanitizeShortText(raw, maxLen = 160) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

function defaultAutoUpdateState(rootDir = ROOT) {
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    enabled: true,
    updatePersonas: true,
    intervalHours: DEFAULT_INTERVAL_HOURS,
    installedVersion: readInstalledVersion(rootDir),
    latestVersion: null,
    lastCheckedAt: null,
    lastCheckStatus: 'idle',
    lastUpdatedAt: null,
    lastUpdatedFrom: null,
    lastPersonasUpdatedAt: null,
    lastPersonasUpdated: [],
    lastPersonasCheckedCount: 0,
    lastHarness: null,
    lastError: null,
    sourceRepo: REPO_SLUG,
  };
}

function readAutoUpdateState(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const defaults = defaultAutoUpdateState(rootDir);
  const { cfgDir, statePath } = resolveAutoUpdatePaths(env);

  let merged = { ...defaults };
  try {
    assertNoAncestorSymlinks(statePath, 'auto-update config', cfgDir);
    const st = assertNotSymlinkIfExists(statePath, 'auto-update config');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_STATE_FILE_BYTES) {
      const raw = readRegularFileBounded(statePath, MAX_STATE_FILE_BYTES, 'auto-update config', cfgDir);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const intervalHours = Number.isInteger(parsed.intervalHours) &&
          parsed.intervalHours >= MIN_INTERVAL_HOURS &&
          parsed.intervalHours <= MAX_INTERVAL_HOURS
          ? parsed.intervalHours
          : DEFAULT_INTERVAL_HOURS;
        merged = {
          ...defaults,
          enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
          updatePersonas:
            typeof parsed.updatePersonas === 'boolean' ? parsed.updatePersonas : defaults.updatePersonas,
          intervalHours,
          installedVersion: defaults.installedVersion,
          latestVersion: normalizeSemver(parsed.latestVersion),
          lastCheckedAt: typeof parsed.lastCheckedAt === 'string' && parsed.lastCheckedAt.trim()
            ? parsed.lastCheckedAt.trim()
            : null,
          lastCheckStatus: typeof parsed.lastCheckStatus === 'string' && parsed.lastCheckStatus.trim()
            ? sanitizeShortText(parsed.lastCheckStatus, 40)
            : 'idle',
          lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' && parsed.lastUpdatedAt.trim()
            ? parsed.lastUpdatedAt.trim()
            : null,
          lastUpdatedFrom: normalizeSemver(parsed.lastUpdatedFrom),
          lastPersonasUpdatedAt: typeof parsed.lastPersonasUpdatedAt === 'string' && parsed.lastPersonasUpdatedAt.trim()
            ? parsed.lastPersonasUpdatedAt.trim()
            : null,
          lastPersonasUpdated: Array.isArray(parsed.lastPersonasUpdated)
            ? parsed.lastPersonasUpdated
                .map((x) => sanitizeShortText(x, 48))
                .filter(Boolean)
                .slice(0, 16)
            : [],
          lastPersonasCheckedCount:
            Number.isInteger(parsed.lastPersonasCheckedCount) && parsed.lastPersonasCheckedCount >= 0
              ? parsed.lastPersonasCheckedCount
              : 0,
          lastHarness: typeof parsed.lastHarness === 'string' && parsed.lastHarness.trim()
            ? sanitizeShortText(parsed.lastHarness, 32)
            : null,
          lastError: sanitizeShortText(parsed.lastError, 160),
        };
      }
    }
  } catch {
    // Fail open to safe defaults if config is absent or unreadable
  }

  // Env kill-switch (`CREW_AUTO_UPDATE=0|false|off`) always overrides persisted enabled=true
  const envOverride = parseEnvBool(env.CREW_AUTO_UPDATE);
  if (envOverride === false) {
    merged.enabled = false;
  }
  const envPersonasOverride = parseEnvBool(env.CREW_AUTO_UPDATE_PERSONAS);
  if (envPersonasOverride === false) {
    merged.updatePersonas = false;
  } else if (envPersonasOverride === true) {
    merged.updatePersonas = true;
  }

  return merged;
}

function writeAutoUpdateStateUnlocked(nextState, { cfgDir, statePath, rootDir = ROOT }) {
  fs.mkdirSync(cfgDir, { recursive: true });
  assertNoAncestorSymlinks(statePath, 'auto-update config', cfgDir);
  assertNotSymlinkIfExists(statePath, 'auto-update config');

  const defaults = defaultAutoUpdateState(rootDir);
  const payload = {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    enabled: typeof nextState.enabled === 'boolean' ? nextState.enabled : defaults.enabled,
    updatePersonas:
      typeof nextState.updatePersonas === 'boolean' ? nextState.updatePersonas : defaults.updatePersonas,
    intervalHours: parseIntervalHours(nextState.intervalHours, defaults.intervalHours),
    installedVersion: normalizeSemver(nextState.installedVersion) || defaults.installedVersion,
    latestVersion: normalizeSemver(nextState.latestVersion),
    lastCheckedAt: typeof nextState.lastCheckedAt === 'string' && nextState.lastCheckedAt.trim()
      ? nextState.lastCheckedAt.trim()
      : null,
    lastCheckStatus: sanitizeShortText(nextState.lastCheckStatus, 40) || 'idle',
    lastUpdatedAt: typeof nextState.lastUpdatedAt === 'string' && nextState.lastUpdatedAt.trim()
      ? nextState.lastUpdatedAt.trim()
      : null,
    lastUpdatedFrom: normalizeSemver(nextState.lastUpdatedFrom),
    lastPersonasUpdatedAt: typeof nextState.lastPersonasUpdatedAt === 'string' && nextState.lastPersonasUpdatedAt.trim()
      ? nextState.lastPersonasUpdatedAt.trim()
      : null,
    lastPersonasUpdated: Array.isArray(nextState.lastPersonasUpdated)
      ? nextState.lastPersonasUpdated
          .map((x) => sanitizeShortText(x, 48))
          .filter(Boolean)
          .slice(0, 16)
      : [],
    lastPersonasCheckedCount:
      Number.isInteger(nextState.lastPersonasCheckedCount) && nextState.lastPersonasCheckedCount >= 0
        ? nextState.lastPersonasCheckedCount
        : 0,
    lastHarness: sanitizeShortText(nextState.lastHarness, 32),
    lastError: sanitizeShortText(nextState.lastError, 160),
    sourceRepo: REPO_SLUG,
  };

  writeAtomicNoFollow(
    statePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'auto-update config',
    0o600,
    cfgDir
  );
  return payload;
}

function writeAutoUpdateState(nextState, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const { cfgDir, statePath } = resolveAutoUpdatePaths(env);

  fs.mkdirSync(cfgDir, { recursive: true });
  return withExclusiveLock(
    statePath,
    () => writeAutoUpdateStateUnlocked(nextState, { cfgDir, statePath, rootDir }),
    { label: 'auto-update.json', stopDir: cfgDir }
  );
}

function updateAutoUpdateConfig(patch = {}, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const { cfgDir, statePath } = resolveAutoUpdatePaths(env);

  fs.mkdirSync(cfgDir, { recursive: true });
  return withExclusiveLock(
    statePath,
    () => {
      const current = readAutoUpdateState(opts);
      const next = { ...current };
      if (patch.toggle === true) {
        next.enabled = !current.enabled;
      } else if (typeof patch.enabled === 'boolean') {
        next.enabled = patch.enabled;
      }
      if (patch.intervalHours !== undefined) {
        next.intervalHours = parseIntervalHours(patch.intervalHours, current.intervalHours);
      }
      if (typeof patch.updatePersonas === 'boolean') {
        next.updatePersonas = patch.updatePersonas;
      }
      return writeAutoUpdateStateUnlocked(next, { cfgDir, statePath, rootDir });
    },
    { label: 'auto-update.json', stopDir: cfgDir }
  );
}

function isUpdateCheckDue(state, nowMs = Date.now()) {
  const s = state && typeof state === 'object' ? state : defaultAutoUpdateState();
  const intervalHours = Number.isInteger(s.intervalHours) && s.intervalHours >= MIN_INTERVAL_HOURS
    ? s.intervalHours
    : DEFAULT_INTERVAL_HOURS;
  const intervalMs = intervalHours * 60 * 60 * 1000;

  if (!s.enabled) {
    return { due: false, reason: 'disabled', intervalMs, nextCheckAt: null };
  }
  if (!s.lastCheckedAt) {
    return { due: true, reason: 'never_checked', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const lastMs = Date.parse(s.lastCheckedAt);
  if (!Number.isFinite(lastMs)) {
    return { due: true, reason: 'invalid_timestamp', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const nextMs = lastMs + intervalMs;
  if (nowMs >= nextMs) {
    return { due: true, reason: 'interval_elapsed', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
  }
  return { due: false, reason: 'not_due', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
}

function tryAcquireUpdateLock(lockPath, cfgDir, nowMs = Date.now()) {
  try {
    fs.mkdirSync(cfgDir, { recursive: true });
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    const existing = assertNotSymlinkIfExists(lockPath, 'auto-update lock');
    if (existing && existing.isFile()) {
      const ageMs = nowMs - existing.mtimeMs;
      if (ageMs < LOCK_STALE_MS) {
        return null;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date(nowMs).toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore cleanup races
      }
    };
  } catch {
    return null;
  }
}

function fetchJsonHttps(urlString, { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, userAgent = 'crew-flashmob' } = {}, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(new Error(`Invalid URL: ${err.message}`));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Refusing non-HTTPS update check URL'));
      return;
    }

    const req = https.get(
      parsedUrl,
      {
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ((status === 301 || status === 302 || status === 307 || status === 308) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsedUrl).toString();
          fetchJsonHttps(nextUrl, { timeoutMs, userAgent }, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} from release check`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_GITHUB_RESPONSE_BYTES) {
            req.destroy(new Error('Release metadata exceeded 256 KiB cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks, total).toString('utf8');
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Invalid release JSON: ${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Release check timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function fetchLatestVersionViaGitTags({ env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const res = spawnSync(
    'git',
    [...HARDENED_GIT_FLAGS, 'ls-remote', '--tags', '--refs', REPO_GIT_URL, 'v*'],
    {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (!res || res.status !== 0 || typeof res.stdout !== 'string') {
    return null;
  }
  let best = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('refs/tags/');
    if (idx < 0) continue;
    const tag = line.slice(idx + 'refs/tags/'.length).trim();
    const ver = normalizeSemver(tag);
    if (!ver) continue;
    // Skip prerelease tags in automatic stable updates
    if (ver.includes('-')) continue;
    if (!best || compareSemver(ver, best) > 0) {
      best = ver;
    }
  }
  return best;
}

async function fetchLatestReleaseVersion(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const installedVersion = opts.installedVersion || readInstalledVersion(opts.rootDir || ROOT);
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_HTTP_TIMEOUT_MS;

  try {
    const body = await fetchJsonHttps(GITHUB_LATEST_RELEASE_URL, {
      timeoutMs,
      userAgent: `crew-flashmob/${installedVersion}`,
    });
    const ver = normalizeSemver(body && (body.tag_name || body.name));
    if (ver) {
      return { ok: true, version: ver, source: 'github-releases' };
    }
  } catch (httpErr) {
    const gitVer = fetchLatestVersionViaGitTags({
      env: opts.env || process.env,
      timeoutMs: Math.max(timeoutMs, 10000),
    });
    if (gitVer) {
      return { ok: true, version: gitVer, source: 'git-tags' };
    }
    return {
      ok: false,
      version: null,
      error: sanitizeShortText(httpErr && httpErr.message ? httpErr.message : String(httpErr), 140),
    };
  }
  return { ok: false, version: null, error: 'Latest release did not contain a valid semver tag' };
}

function runGitSync(args, { cwd, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : (res && res.error ? res.error.message : ''),
  };
}

function runInstallAllScript(installScriptPath, { cwd, env, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS } = {}) {
  const res = spawnSync(process.execPath, [installScriptPath, '--no-pull'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : (res && res.error ? res.error.message : ''),
  };
}

function readPersonaManifestVersionSafe(filePath, stopDir) {
  try {
    assertNoAncestorSymlinks(filePath, 'persona manifest', stopDir);
    const st = assertNotSymlinkIfExists(filePath, 'persona manifest');
    if (!st || !st.isFile() || st.size <= 0 || st.size > 65536) return null;
    const parsed = JSON.parse(readRegularFileBounded(filePath, 65536, 'persona manifest', stopDir));
    return normalizeSemver(parsed && parsed.version);
  } catch {
    return null;
  }
}

/**
 * Detect ONLY already-installed public Crew personas and their highest installed
 * local version across `$CREW_CONFIG_DIR/registry/personas` and local harness
 * plugin directories. Never returns uninstalled personas.
 */
function detectInstalledPublicPersonas(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const home = (safeEnv.HOME && String(safeEnv.HOME).trim()) || os.homedir();
  const cfgDir = resolveCrewConfigDir(safeEnv);
  const found = new Map();

  const record = (id, version) => {
    if (!Object.prototype.hasOwnProperty.call(PUBLIC_PERSONA_REPOS, id)) return;
    const prev = found.get(id);
    if (!prev) {
      found.set(id, { id, repo: PUBLIC_PERSONA_REPOS[id], installedVersion: version || null });
      return;
    }
    if (version && (!prev.installedVersion || (compareSemver(version, prev.installedVersion) || 0) > 0)) {
      prev.installedVersion = version;
    }
  };

  // 1. Crew presence registry ($CREW_CONFIG_DIR/registry/personas/<id>.json)
  const regDir = path.join(cfgDir, 'registry', 'personas');
  try {
    if (fs.existsSync(regDir)) {
      for (const id of Object.keys(PUBLIC_PERSONA_REPOS)) {
        const regFile = path.join(regDir, `${id}.json`);
        const st = assertNotSymlinkIfExists(regFile, 'persona registry');
        if (st && st.isFile()) {
          record(id, readPersonaManifestVersionSafe(regFile, cfgDir));
        }
      }
    }
  } catch {
    // ignore unreadable registry
  }

  // 2. Installed plugin directories across harnesses (Antigravity, Claude, Codex, Cursor, Gemini)
  const pluginRoots = [
    path.join(home, '.gemini', 'config', 'plugins'),
    path.join(home, '.claude', 'plugins'),
    path.join(home, '.codex', 'plugins'),
    path.join(home, '.cursor', 'plugins'),
    path.join(home, '.gemini', 'extensions'),
  ];
  for (const root of pluginRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const id of Object.keys(PUBLIC_PERSONA_REPOS)) {
        const dir = path.join(root, id);
        const dst = assertNotSymlinkIfExists(dir, 'persona plugin dir');
        if (!dst || !dst.isDirectory()) continue;
        const ver =
          readPersonaManifestVersionSafe(path.join(dir, 'crew-persona.json'), root) ||
          readPersonaManifestVersionSafe(path.join(dir, 'package.json'), root) ||
          readPersonaManifestVersionSafe(path.join(dir, 'plugin.json'), root);
        record(id, ver);
      }
    } catch {
      // ignore unreadable harness root
    }
  }

  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function fetchLatestPersonaReleaseVersion({ id, repo, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {}) {
  const safeRepo = repo || PUBLIC_PERSONA_REPOS[id];
  if (!safeRepo || !/^[A-Za-z0-9._-]+$/.test(safeRepo)) {
    return { ok: false, id, version: null, error: 'Invalid persona repository name' };
  }
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${safeRepo}/releases/latest`;
  try {
    const data = await fetchJsonHttps(url, { timeoutMs });
    const ver = normalizeSemver(data && (data.tag_name || data.name));
    if (ver) {
      return { ok: true, id, repo: safeRepo, version: ver, source: 'github-releases-api' };
    }
    return { ok: false, id, repo: safeRepo, version: null, error: 'Release missing valid semver tag' };
  } catch (err) {
    return {
      ok: false,
      id,
      repo: safeRepo,
      version: null,
      error: sanitizeShortText(err && err.message ? err.message : String(err), 120),
    };
  }
}

function applyInstalledPersonasUpdate({ personaIds, rootDir = ROOT, env = process.env, timeoutMs = DEFAULT_PERSONAS_UPDATE_TIMEOUT_MS } = {}) {
  const cleanIds = (Array.isArray(personaIds) ? personaIds : [])
    .map((id) => String(id || '').trim().toLowerCase())
    .filter((id) => Object.prototype.hasOwnProperty.call(PUBLIC_PERSONA_REPOS, id));
  if (cleanIds.length === 0) {
    return { ok: true, updated: [], skipped: [], errors: [] };
  }
  const resolvedRoot = path.resolve(rootDir);
  const candidateRoots = [resolvedRoot];
  try {
    const cliDir = resolveStandaloneCliDir(getHomeDir(env), env);
    if (cliDir && cliDir !== resolvedRoot) {
      candidateRoots.push(cliDir);
    }
  } catch {
    // ignore home resolution fallback errors
  }

  let scriptPath = null;
  let scriptRoot = resolvedRoot;
  for (const candidateRoot of candidateRoots) {
    const candidateScript = path.join(candidateRoot, 'scripts', 'install-personas.js');
    try {
      assertNoAncestorSymlinks(candidateScript, 'install-personas.js', candidateRoot);
      const st = assertNotSymlinkIfExists(candidateScript, 'install-personas.js');
      if (st && st.isFile()) {
        scriptPath = candidateScript;
        scriptRoot = candidateRoot;
        break;
      }
    } catch {
      continue;
    }
  }
  if (!scriptPath) {
    return { ok: false, updated: [], skipped: [], errors: ['scripts/install-personas.js not found'] };
  }
  const res = spawnSync(
    process.execPath,
    [scriptPath, '--update', '--persona', cleanIds.join(','), '--all-harnesses', '--json'],
    {
      cwd: scriptRoot,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (!res || res.error || res.status !== 0) {
    return {
      ok: false,
      updated: [],
      skipped: [],
      errors: [sanitizeShortText((res && (res.stderr || (res.error && res.error.message))) || 'install-personas update failed', 140)],
    };
  }
  return {
    ok: true,
    updated: cleanIds,
    skipped: [],
    errors: [],
  };
}

/**
 * Check all already-installed public Crew personas for newer GitHub releases
 * and update ONLY outdated ones (never installs unrequested personas).
 */
async function checkAndMaybeUpdateInstalledPersonas({
  env = process.env,
  rootDir = ROOT,
  checkOnly = false,
  canApply = false,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  detectPersonas = detectInstalledPublicPersonas,
  fetchLatestPersona = fetchLatestPersonaReleaseVersion,
  applyPersonas = applyInstalledPersonasUpdate,
} = {}) {
  const installed = detectPersonas(env) || [];
  if (installed.length === 0) {
    return {
      ok: true,
      enabled: true,
      checkedCount: 0,
      outdated: [],
      updated: [],
      status: 'none_installed',
    };
  }

  const checks = await Promise.all(
    installed.map(async (p) => {
      const latestRes = await fetchLatestPersona({ id: p.id, repo: p.repo, timeoutMs, env });
      if (!latestRes || !latestRes.ok || !normalizeSemver(latestRes.version)) {
        return { ...p, latestVersion: null, outdated: false, error: latestRes && latestRes.error ? latestRes.error : null };
      }
      const latestVersion = normalizeSemver(latestRes.version);
      const cmp = p.installedVersion ? compareSemver(latestVersion, p.installedVersion) : 1;
      return {
        ...p,
        latestVersion,
        outdated: cmp !== null && cmp > 0,
        error: null,
      };
    })
  );

  const outdated = checks
    .filter((c) => c.outdated)
    .map((c) => ({
      id: c.id,
      installedVersion: c.installedVersion || '0.0.0',
      latestVersion: c.latestVersion,
    }));

  if (outdated.length === 0) {
    return {
      ok: true,
      enabled: true,
      checkedCount: installed.length,
      outdated: [],
      updated: [],
      status: 'up_to_date',
    };
  }

  if (checkOnly || !canApply) {
    return {
      ok: true,
      enabled: true,
      checkedCount: installed.length,
      outdated,
      updated: [],
      status: checkOnly ? 'update_available' : 'skipped_non_cli',
    };
  }

  const applyRes = await applyPersonas({
    personaIds: outdated.map((o) => o.id),
    outdated,
    rootDir,
    env,
  });

  if (applyRes && applyRes.ok) {
    const updatedSet = new Set(Array.isArray(applyRes.updated) ? applyRes.updated : outdated.map((o) => o.id));
    const updatedList = outdated
      .filter((o) => updatedSet.has(o.id))
      .map((o) => `${o.id}@${o.latestVersion}`);
    return {
      ok: true,
      enabled: true,
      checkedCount: installed.length,
      outdated,
      updated: updatedList,
      status: updatedList.length > 0 ? 'updated' : 'up_to_date',
    };
  }

  return {
    ok: false,
    enabled: true,
    checkedCount: installed.length,
    outdated,
    updated: [],
    status: 'error',
    error: sanitizeShortText(
      (applyRes && Array.isArray(applyRes.errors) && applyRes.errors[0]) || 'Failed to update installed personas',
      140
    ),
  };
}

function applyCrewFlashmobUpdate({
  latestVersion,
  rootDir = ROOT,
  env = process.env,
  cloneRelease = null,
  runInstall = runInstallAllScript,
  standaloneCliDir = null,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const hasGitDir = fs.existsSync(path.join(resolvedRoot, '.git'));
  const installRunner = typeof runInstall === 'function' ? runInstall : runInstallAllScript;

  // Strategy 1: In-place fast-forward update when running from a clean `main` git checkout
  if (hasGitDir) {
    const branchRes = runGitSync(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const statusRes = runGitSync(['status', '--porcelain'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const remotesRes = runGitSync(['remote'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const remotes = remotesRes.ok ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];

    if (branchRes.ok && branchRes.stdout.trim() === 'main' && remotes.includes('origin')) {
      if (!statusRes.ok || statusRes.stdout.trim() !== '') {
        return {
          ok: false,
          skippedDirtyWorktree: true,
          error: 'Local git checkout has uncommitted changes; skipping automatic git pull',
        };
      }
      const pullRes = runGitSync(['pull', '--ff-only', 'origin', 'main', '--tags'], {
        cwd: resolvedRoot,
        env,
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
      });
      if (!pullRes.ok) {
        return {
          ok: false,
          error: sanitizeShortText(pullRes.stderr || 'git pull --ff-only failed', 140),
        };
      }
      const installScript = path.join(resolvedRoot, 'scripts', 'install-all.js');
      if (!fs.existsSync(installScript)) {
        return { ok: false, error: 'scripts/install-all.js missing after git pull' };
      }
      const syncRes = installRunner(installScript, { cwd: resolvedRoot, env });
      if (!syncRes.ok) {
        return {
          ok: false,
          error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
        };
      }
      return {
        ok: true,
        method: 'git-ff-install',
        installedVersion: readInstalledVersion(resolvedRoot),
      };
    }
  }

  // Strategy 2: Standalone/cached install — shallow-clone release tag into a private temp dir,
  // atomically sync the release into the persistent standalone CLI directory
  // (`~/.local/share/crew-flashmob/cli`), and invoke `scripts/install-all.js` FROM that
  // persistent location so `~/.local/bin/crew-flashmob` & `crew-mob` never reference `os.tmpdir()`.
  const safeVer = normalizeSemver(latestVersion);
  if (!safeVer) {
    return { ok: false, error: 'Invalid target version for standalone update' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `cfm-auto-update-${crypto.randomBytes(4).toString('hex')}-`));
  try {
    const cloneDir = path.join(tmpDir, 'repo');
    const cloneRes = typeof cloneRelease === 'function'
      ? cloneRelease({
          version: safeVer,
          tag: `v${safeVer}`,
          repoUrl: REPO_GIT_URL,
          cloneDir,
          cwd: tmpDir,
          env,
          timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        })
      : runGitSync(
          ['clone', '--depth', '1', '--branch', `v${safeVer}`, REPO_GIT_URL, cloneDir],
          { cwd: tmpDir, env, timeoutMs: DEFAULT_GIT_TIMEOUT_MS }
        );
    if (!cloneRes || !cloneRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText((cloneRes && cloneRes.stderr) || `git clone v${safeVer} failed`, 140),
      };
    }
    const clonedVersion = readInstalledVersion(cloneDir);
    if (clonedVersion !== safeVer) {
      return {
        ok: false,
        error: `Cloned tag v${safeVer} version mismatch (${clonedVersion})`,
      };
    }
    const clonedInstallScript = path.join(cloneDir, 'scripts', 'install-all.js');
    assertNoAncestorSymlinks(clonedInstallScript, 'cloned install-all.js', cloneDir);
    const clonedInstallSt = assertNotSymlinkIfExists(clonedInstallScript, 'cloned install-all.js');
    if (!clonedInstallSt || !clonedInstallSt.isFile()) {
      return { ok: false, error: 'scripts/install-all.js missing in cloned release' };
    }

    const home = getHomeDir(env);
    const persistentCliDir = resolveStandaloneCliDir(home, env, standaloneCliDir);
    let staged;
    try {
      staged = syncDirectoryBundleAtomic(cloneDir, persistentCliDir, STANDALONE_CLI_BUNDLE_ITEMS, {
        label: 'standalone CLI runtime dir',
        home,
        requiredFiles: ['bin/crew-flashmob.js', 'scripts/install-all.js'],
        keepBackup: true,
      });
    } catch (err) {
      return {
        ok: false,
        error: sanitizeShortText((err && err.message) || 'Failed to stage persistent standalone CLI runtime', 140),
      };
    }

    try {
      const persistentInstallScript = path.join(persistentCliDir, 'scripts', 'install-all.js');
      const syncRes = installRunner(persistentInstallScript, { cwd: persistentCliDir, env });
      if (!syncRes || !syncRes.ok) {
        staged.rollback();
        return {
          ok: false,
          error: sanitizeShortText((syncRes && syncRes.stderr) || 'install-all sync failed', 140),
        };
      }
      staged.commit();
      return {
        ok: true,
        method: 'release-clone-install',
        installedVersion: clonedVersion,
        standaloneCliDir: persistentCliDir,
      };
    } catch (err) {
      staged.rollback();
      return {
        ok: false,
        error: sanitizeShortText((err && err.message) || 'install-all sync failed', 140),
      };
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Check for updates (every `intervalHours`, default 8h) and apply automatically
 * if a newer release exists AND CrewFlashMob is running inside a CLI harness.
 */
async function checkAndMaybeAutoUpdate(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const force = Boolean(opts.force);
  const checkOnly = Boolean(opts.checkOnly);
  const fetchLatest = typeof opts.fetchLatest === 'function' ? opts.fetchLatest : fetchLatestReleaseVersion;
  const applyUpdate = typeof opts.applyUpdate === 'function' ? opts.applyUpdate : applyCrewFlashmobUpdate;

  const state = readAutoUpdateState({ env, rootDir });
  const installedVersion = readInstalledVersion(rootDir);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);

  if (!force && !state.enabled) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_disabled',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  if (isEnclaveOrNoNetwork(env)) {
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        lastCheckStatus: 'skipped_enclave',
        lastHarness: harnessInfo.harness,
        lastError: null,
      },
      { env, rootDir }
    );
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_enclave',
      installedVersion,
      latestVersion: nextState.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state: nextState,
    };
  }

  const dueInfo = isUpdateCheckDue(state, nowMs);
  if (!force && !dueInfo.due) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: state.lastCheckStatus || 'not_due',
      reason: dueInfo.reason,
      nextCheckAt: dueInfo.nextCheckAt,
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  const { cfgDir, lockPath } = resolveAutoUpdatePaths(env);
  const releaseLock = tryAcquireUpdateLock(lockPath, cfgDir, nowMs);
  if (!releaseLock) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'locked',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  try {
    const latestRes = await fetchLatest({ installedVersion, env, rootDir, timeoutMs: opts.timeoutMs });
    if (!latestRes || !latestRes.ok || !normalizeSemver(latestRes.version)) {
      const errMsg = sanitizeShortText(
        (latestRes && latestRes.error) || 'Failed to resolve latest release version',
        160
      );
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'error',
          lastHarness: harnessInfo.harness,
          lastError: errMsg,
        },
        { env, rootDir }
      );
      return {
        ok: false,
        checked: true,
        updated: false,
        status: 'error',
        error: errMsg,
        installedVersion,
        latestVersion: nextState.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    const latestVersion = normalizeSemver(latestRes.version);
    const cmp = compareSemver(latestVersion, installedVersion);

    // Run installed-persona auto-update whenever enabled (and never trigger live
    // GitHub calls during mocked unit tests unless persona hooks are supplied).
    const shouldCheckPersonas =
      state.updatePersonas !== false &&
      (typeof opts.fetchLatest !== 'function' ||
        typeof opts.fetchLatestPersona === 'function' ||
        typeof opts.detectPersonas === 'function' ||
        typeof opts.applyPersonas === 'function');
    const canApplyInHarness = !checkOnly && (harnessInfo.isCliHarness || Boolean(opts.allowNonCli));

    const runPersonasPass = async () => {
      if (!shouldCheckPersonas) {
        return {
          ok: true,
          enabled: state.updatePersonas !== false,
          checkedCount: 0,
          outdated: [],
          updated: [],
          status: state.updatePersonas === false ? 'disabled' : 'skipped',
        };
      }
      return checkAndMaybeUpdateInstalledPersonas({
        env,
        rootDir,
        checkOnly,
        canApply: canApplyInHarness,
        timeoutMs: opts.timeoutMs,
        ...(typeof opts.detectPersonas === 'function' ? { detectPersonas: opts.detectPersonas } : {}),
        ...(typeof opts.fetchLatestPersona === 'function' ? { fetchLatestPersona: opts.fetchLatestPersona } : {}),
        ...(typeof opts.applyPersonas === 'function' ? { applyPersonas: opts.applyPersonas } : {}),
      });
    };

    if (cmp === null || cmp <= 0) {
      const personasRes = await runPersonasPass();
      const personasUpdated = Array.isArray(personasRes.updated) && personasRes.updated.length > 0;
      const personasAvailable = Array.isArray(personasRes.outdated) && personasRes.outdated.length > 0 && !personasUpdated;
      const effectiveStatus = personasUpdated
        ? 'personas_updated'
        : personasAvailable
          ? (checkOnly ? 'update_available' : !canApplyInHarness ? 'skipped_non_cli' : personasRes.status || 'update_available')
          : 'up_to_date';
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: effectiveStatus,
          ...(personasUpdated
            ? { lastPersonasUpdatedAt: nowIso, lastPersonasUpdated: personasRes.updated }
            : {}),
          lastPersonasCheckedCount: personasRes.checkedCount || 0,
          lastHarness: harnessInfo.harness,
          lastError: personasRes.error || null,
        },
        { env, rootDir }
      );
      return {
        ok: personasRes.ok !== false,
        checked: true,
        updated: personasUpdated,
        ...(personasAvailable ? { updateAvailable: true } : {}),
        status: effectiveStatus,
        installedVersion,
        latestVersion,
        personas: personasRes,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    // Newer version is available!
    if (checkOnly) {
      const personasRes = await runPersonasPass();
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'update_available',
          lastPersonasCheckedCount: personasRes.checkedCount || 0,
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'update_available',
        installedVersion,
        latestVersion,
        personas: personasRes,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    if (!harnessInfo.isCliHarness && !opts.allowNonCli) {
      const personasRes = await runPersonasPass();
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'skipped_non_cli',
          lastPersonasCheckedCount: personasRes.checkedCount || 0,
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'skipped_non_cli',
        installedVersion,
        latestVersion,
        personas: personasRes,
        harness: harnessInfo.harness,
        isCliHarness: false,
        state: nextState,
      };
    }

    // Running in a CLI harness -> apply update automatically!
    const applyRes = await applyUpdate({
      installedVersion,
      latestVersion,
      rootDir,
      env,
      harness: harnessInfo.harness,
    });
    const personasRes = await runPersonasPass();
    const personasUpdated = Array.isArray(personasRes.updated) && personasRes.updated.length > 0;

    if (applyRes && applyRes.ok) {
      let hostModelWarnings = [];
      let staleHostModels = [];
      try {
        const { inspectHostModelHealth } = require('./host-capabilities');
        const codexHealth = inspectHostModelHealth({ host: 'codex', env });
        if (codexHealth && Array.isArray(codexHealth.staleModels) && codexHealth.staleModels.length > 0) {
          staleHostModels = codexHealth.staleModels;
          hostModelWarnings = (codexHealth.warnings || []).map((w) => w.message);
        }
      } catch {
        // Non-fatal
      }
      const updatedVersion = normalizeSemver(applyRes.installedVersion) || latestVersion;
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion: updatedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'updated',
          lastUpdatedAt: nowIso,
          lastUpdatedFrom: installedVersion,
          ...(personasUpdated
            ? { lastPersonasUpdatedAt: nowIso, lastPersonasUpdated: personasRes.updated }
            : {}),
          lastPersonasCheckedCount: personasRes.checkedCount || 0,
          lastHarness: harnessInfo.harness,
          lastError: personasRes.error || null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: true,
        status: 'updated',
        method: applyRes.method || 'auto',
        previousVersion: installedVersion,
        installedVersion: updatedVersion,
        latestVersion,
        personas: personasRes,
        harness: harnessInfo.harness,
        isCliHarness: true,
        ...(staleHostModels.length > 0 ? { staleHostModels, hostModelWarnings } : {}),
        state: nextState,
      };
    }

    const applyErr = sanitizeShortText(
      (applyRes && applyRes.error) || 'Failed to apply CrewFlashMob update',
      160
    );
    const nextStatus = applyRes && applyRes.skippedDirtyWorktree ? 'update_available' : 'error';
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        latestVersion,
        lastCheckedAt: nowIso,
        lastCheckStatus: nextStatus,
        lastHarness: harnessInfo.harness,
        lastError: applyErr,
      },
      { env, rootDir }
    );
    return {
      ok: nextStatus === 'update_available',
      checked: true,
      updated: false,
      updateAvailable: true,
      status: nextStatus,
      error: applyErr,
      installedVersion,
      latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: true,
      state: nextState,
    };
  } finally {
    releaseLock();
  }
}

/**
 * Fast (< 1 ms) non-blocking trigger called by CLI status bars and telemetry
 * hooks. Spawns a detached, unref'd background `crew-flashmob update check`
 * ONLY when:
 *   1. Auto-update is enabled in `$CREW_CONFIG_DIR/auto-update.json` (and not killed by env)
 *   2. Not in enclave / no-network mode
 *   3. Running inside a CLI harness
 *   4. At least `intervalHours` (default 8h) have elapsed since `lastCheckedAt`
 *   5. No active update lock exists
 */
function maybeSpawnBackgroundUpdateCheck(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;

  // Never leak detached background network children during unrelated unit tests
  if (
    env.NODE_TEST_CONTEXT &&
    !opts.allowInTest &&
    parseEnvBool(env.CREW_AUTO_UPDATE_ALLOW_IN_TEST) !== true
  ) {
    return { spawned: false, reason: 'test_context' };
  }
  if (isEnclaveOrNoNetwork(env)) {
    return { spawned: false, reason: 'enclave' };
  }

  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  if (!harnessInfo.isCliHarness) {
    return { spawned: false, reason: 'non_cli_harness', harness: harnessInfo.harness };
  }

  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  if (!due.due) {
    return { spawned: false, reason: due.reason, nextCheckAt: due.nextCheckAt };
  }

  // Skip spawning if another background check holds a fresh lock
  const { cfgDir, lockPath } = resolveAutoUpdatePaths(env);
  try {
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    const lockSt = assertNotSymlinkIfExists(lockPath, 'auto-update lock');
    if (lockSt && lockSt.isFile() && nowMs - lockSt.mtimeMs < LOCK_STALE_MS) {
      return { spawned: false, reason: 'locked' };
    }
  } catch {
    return { spawned: false, reason: 'lock_error' };
  }

  const cliPath = opts.cliPath || CLI_BIN_PATH;
  const child = spawnFn(
    process.execPath,
    [cliPath, 'update', 'check', '--background', '--harness', harnessInfo.harness],
    {
      detached: true,
      stdio: 'ignore',
      env,
      shell: false,
      windowsHide: true,
    }
  );
  if (child && typeof child.unref === 'function') {
    child.unref();
  }
  return { spawned: true, reason: due.reason, harness: harnessInfo.harness };
}

function getAutoUpdateStatusSummary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    enabled: state.enabled,
    updatePersonas: state.updatePersonas !== false,
    intervalHours: state.intervalHours,
    installedVersion: state.installedVersion,
    latestVersion: state.latestVersion,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt: due.nextCheckAt,
    checkDue: due.due,
    status: state.lastCheckStatus,
    lastUpdatedAt: state.lastUpdatedAt,
    lastUpdatedFrom: state.lastUpdatedFrom,
    lastPersonasUpdatedAt: state.lastPersonasUpdatedAt || null,
    lastPersonasUpdated: Array.isArray(state.lastPersonasUpdated) ? state.lastPersonasUpdated : [],
    lastPersonasCheckedCount: state.lastPersonasCheckedCount || 0,
    lastError: state.lastError,
    harness: harnessInfo.harness,
    isCliHarness: harnessInfo.isCliHarness,
    enclaveBlocked: isEnclaveOrNoNetwork(env),
  };
}

module.exports = {
  AUTO_UPDATE_SCHEMA_VERSION,
  DEFAULT_INTERVAL_HOURS,
  MIN_INTERVAL_HOURS,
  MAX_INTERVAL_HOURS,
  MAX_AUTO_UPDATE_CLI_BYTES,
  CLI_HARNESS_IDS,
  PUBLIC_PERSONA_REPOS,
  REPO_SLUG,
  REPO_GIT_URL,
  GITHUB_LATEST_RELEASE_URL,
  readInstalledVersion,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  isEnclaveOrNoNetwork,
  isRunningInCliHarness,
  resolveAutoUpdatePaths,
  defaultAutoUpdateState,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  fetchLatestReleaseVersion,
  detectInstalledPublicPersonas,
  fetchLatestPersonaReleaseVersion,
  applyInstalledPersonasUpdate,
  checkAndMaybeUpdateInstalledPersonas,
  applyCrewFlashmobUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  getAutoUpdateStatusSummary,
};
