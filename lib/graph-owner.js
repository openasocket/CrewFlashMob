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

const fs = require('fs');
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
    let nodeCount = null;
    let edgeCount = null;
    if (st.size > 0 && st.size <= MAX_GRAPH_META_READ_BYTES) {
      try {
        const raw = readRegularFileBounded(full, MAX_GRAPH_META_READ_BYTES, cand.rel, resolvedCwd);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          owner = isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
          schema = typeof parsed.schema === 'string' ? parsed.schema : null;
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
  const repoGraph = inspectRepoGraphMetadata(cwd);

  return {
    schemaVersion: GRAPH_OWNER_SCHEMA_VERSION,
    ok: true,
    ownedByFlashmob: globalOwner.ownedByFlashmob,
    globalOwner,
    binary: {
      name: CREW_GRAPH_BINARY,
      available: bin.found,
      legacyFallbackAvailable: Boolean(legacyBin && legacyBin.found),
      installCommand: 'node scripts/install-tools.js --tools crew-graph',
      repoUrl: CREW_GRAPH_REPO_URL,
    },
    repoGraph,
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
  CREW_GRAPH_STORE_REL,
  LEGACY_PROPELLER_STORE_REL,
  LEGACY_RUSTY_STORE_REL,
  MAX_GRAPH_JOBS,
  MAX_BATCH_QUERIES,
  MAX_GRAPH_CLI_JSON_BYTES,
  PATHS_ONLY_COMMANDS,
  resolveGraphOwnerPath,
  resolveCrewGraphJobs,
  readGraphOwner,
  claimGraphOwnership,
  findCrewGraphBinary,
  inspectRepoGraphMetadata,
  getGraphOwnershipStatus,
  runFlashmobGraphBuild,
  runCrewGraphMatch,
  runCrewGraphBatch,
  runCrewGraphPaths,
};
