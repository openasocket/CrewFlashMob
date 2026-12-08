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
const OWNER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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

  const args = ['build', '--json', '--owner', FLASHMOB_OWNER, '--root', cwd];
  if (force) args.push('--force');

  const res = spawnSync(bin.path, args, {
    encoding: 'utf8',
    shell: false,
    env: scrubChildEnv(env),
    timeout: timeoutMs,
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
    nodeCount: buildJson && Number.isInteger(buildJson.nodeCount) ? buildJson.nodeCount : null,
    edgeCount: buildJson && Number.isInteger(buildJson.edgeCount) ? buildJson.edgeCount : null,
    cycleCount: buildJson && Number.isInteger(buildJson.cycleCount) ? buildJson.cycleCount : null,
    symbolCount: buildJson && Number.isInteger(buildJson.symbolCount) ? buildJson.symbolCount : null,
    cacheHits: buildJson && Number.isInteger(buildJson.cacheHits) ? buildJson.cacheHits : null,
    rescanned: buildJson && Number.isInteger(buildJson.rescanned) ? buildJson.rescanned : null,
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
  resolveGraphOwnerPath,
  readGraphOwner,
  claimGraphOwnership,
  findCrewGraphBinary,
  inspectRepoGraphMetadata,
  getGraphOwnershipStatus,
  runFlashmobGraphBuild,
};
