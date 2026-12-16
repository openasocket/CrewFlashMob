'use strict';
/**
 * Zero-dependency Hardware-Aware Resource & Parallelism Auto-Tuner
 * (`lib/resource-limits.js`) for CrewFlashMob & Crew Universe.
 *
 * Automatically computes optimal concurrency and compiler/runtime parallelism
 * limits from machine hardware (CPU cores, total RAM, Linux cgroup quotas) so
 * multi-agent waves across Claude Code, Codex, Antigravity, Grok, Gemini,
 * Cursor, Copilot, OpenCode, Pi, and Crew Desktop maximize throughput without
 * CPU thrashing or OOM pressure.
 *
 * Persists portable configuration at `$CREW_CONFIG_DIR/resource-limits.json`
 * (`schema: 'crew.resource-limits.v1'`, 0o600, `withExclusiveLock` on
 * `resource-limits.json.lock`, fail-closed on symlinks) and supports opt-in
 * safe application to harness configs (`~/.claude/settings.json`,
 * `~/.codex/config.toml`, and optional `~/.cargo/config.toml`).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  resolveCrewConfigDir,
  withExclusiveLock,
  writeAtomicNoFollow,
} = require('./fs-safe');
const { resolveEffectiveCodexConfig } = require('./host-capabilities');

const CODEX_CANONICAL_CONCURRENCY_KEY = 'max_concurrent_threads_per_session';
const CODEX_LEGACY_CONCURRENCY_KEY = 'max_threads';

const RESOURCE_LIMITS_SCHEMA = 'crew.resource-limits.v1';
const RESOURCE_LIMITS_SCHEMA_VERSION = 1;
const MAX_RESOURCE_CONFIG_BYTES = 16 * 1024;
const MAX_HARNESS_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_RESOURCE_LIMITS_CLI_BYTES = 8192;

const VALID_PROFILES = Object.freeze(['conservative', 'balanced', 'aggressive']);
const VALID_PROFILE_SET = new Set(VALID_PROFILES);

const SUPPORTED_HARNESSES = Object.freeze([
  'claude',
  'codex',
  'antigravity',
  'grok',
  'gemini',
  'cursor',
  'copilot',
  'opencode',
  'pi',
  'crew',
]);

// Per-harness native maximum concurrent subagent ceilings (prevents exceeding
// known harness hard caps while scaling down smoothly on constrained hardware).
const HARNESS_AGENT_CEILINGS = Object.freeze({
  claude: 8,       // Claude Code default max concurrent subagents = 8
  codex: 12,       // Codex CLI multi_agent [agents].max_threads
  antigravity: 8,  // Antigravity FlashMob wave ceiling
  grok: 4,         // Grok explore subagent max_concurrent <= 4
  gemini: 8,
  cursor: 8,
  copilot: 6,
  opencode: 8,
  pi: 8,
  crew: 12,
});

const PROFILE_TUNING = Object.freeze({
  conservative: Object.freeze({
    memUtilization: 0.55,
    extraReserveCores: 1,
    ramPerAgentGiB: 3.5,
    coresPerAgent: 2.5,
    ramPerRustJobGiB: 2.0,
    maxAgentsGlobal: 8,
  }),
  balanced: Object.freeze({
    memUtilization: 0.75,
    extraReserveCores: 0,
    ramPerAgentGiB: 2.5,
    coresPerAgent: 2.0,
    ramPerRustJobGiB: 1.5,
    maxAgentsGlobal: 12,
  }),
  aggressive: Object.freeze({
    memUtilization: 0.85,
    extraReserveCores: -1,
    ramPerAgentGiB: 2.0,
    coresPerAgent: 1.5,
    ramPerRustJobGiB: 1.25,
    maxAgentsGlobal: 16,
  }),
});

function clampInt(val, min, max) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function normalizeProfile(raw, fallback = 'balanced') {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const val = String(raw).trim().toLowerCase();
  if (!VALID_PROFILE_SET.has(val)) {
    throw new Error(`Invalid resource profile '${raw}': expected one of ${VALID_PROFILES.join(', ')}`);
  }
  return val;
}

function readCgroupLimitLinux() {
  if (process.platform !== 'linux') return { cpuLimit: null, memLimitBytes: null };
  let cpuLimit = null;
  let memLimitBytes = null;

  // cgroup v2: /sys/fs/cgroup/cpu.max ("<quota> <period>") & memory.max
  try {
    const cpuMax = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
    const parts = cpuMax.split(/\s+/);
    if (parts.length >= 2 && parts[0] !== 'max') {
      const quota = Number(parts[0]);
      const period = Number(parts[1]);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        cpuLimit = Math.max(1, Math.floor(quota / period));
      }
    }
  } catch {
    // Fallback to cgroup v1 or host cpus
  }
  try {
    const memMax = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (memMax && memMax !== 'max') {
      const bytes = Number(memMax);
      if (Number.isFinite(bytes) && bytes > 0) memLimitBytes = bytes;
    }
  } catch {
    // Ignore when not in cgroup v2
  }
  return { cpuLimit, memLimitBytes };
}

function classifyHardwareTier(effectiveCpuCores, totalMemGiB) {
  if (totalMemGiB >= 64 && effectiveCpuCores >= 12) return 'heavy';
  if (totalMemGiB >= 24 && effectiveCpuCores >= 8) return 'workstation';
  if (totalMemGiB >= 12 && effectiveCpuCores >= 5) return 'standard';
  return 'constrained';
}

/**
 * Inspect host hardware (and Linux cgroup caps when containerized).
 * Accepts optional deterministic overrides (`{ cpuCores, totalMemGiB, platform, arch }`)
 * for unit tests and what-if sizing (`crew-flashmob limits --cpus 8 --mem-gb 16`).
 */
function detectSystemResources(overrides = {}) {
  const opts = overrides && typeof overrides === 'object' ? overrides : {};
  const rawCpus = Array.isArray(os.cpus()) && os.cpus().length > 0 ? os.cpus().length : 4;
  const rawMemBytes = Number.isFinite(os.totalmem()) && os.totalmem() > 0 ? os.totalmem() : 8 * 1024 ** 3;
  const cgroup = opts.skipCgroup ? { cpuLimit: null, memLimitBytes: null } : readCgroupLimitLinux();

  const cpuCores =
    opts.cpuCores !== undefined && opts.cpuCores !== null
      ? clampInt(opts.cpuCores, 1, 512)
      : clampInt(rawCpus, 1, 512);

  const effectiveCpuCores =
    opts.cpuCores !== undefined && opts.cpuCores !== null
      ? cpuCores
      : cgroup.cpuLimit
        ? Math.min(cpuCores, cgroup.cpuLimit)
        : cpuCores;

  let totalMemBytes;
  if (opts.totalMemGiB !== undefined && opts.totalMemGiB !== null) {
    const g = Number(opts.totalMemGiB);
    if (!Number.isFinite(g) || g <= 0 || g > 16384) {
      throw new Error(`Invalid totalMemGiB '${opts.totalMemGiB}': expected positive number <= 16384`);
    }
    totalMemBytes = Math.round(g * 1024 ** 3);
  } else if (opts.totalMemBytes !== undefined && opts.totalMemBytes !== null) {
    const b = Number(opts.totalMemBytes);
    if (!Number.isFinite(b) || b <= 0) {
      throw new Error(`Invalid totalMemBytes '${opts.totalMemBytes}'`);
    }
    totalMemBytes = Math.round(b);
  } else {
    totalMemBytes =
      cgroup.memLimitBytes && cgroup.memLimitBytes < rawMemBytes ? cgroup.memLimitBytes : rawMemBytes;
  }

  const totalMemGiB = Math.round((totalMemBytes / 1024 ** 3) * 10) / 10;
  const platform = typeof opts.platform === 'string' && opts.platform.trim() ? opts.platform.trim() : process.platform;
  const arch = typeof opts.arch === 'string' && opts.arch.trim() ? opts.arch.trim() : process.arch;
  const tier = classifyHardwareTier(effectiveCpuCores, totalMemGiB);

  return {
    platform,
    arch,
    cpuCores,
    effectiveCpuCores,
    totalMemBytes,
    totalMemGiB,
    tier,
    cgroupConstrained: Boolean(
      (cgroup.cpuLimit && cgroup.cpuLimit < cpuCores) ||
        (cgroup.memLimitBytes && cgroup.memLimitBytes < rawMemBytes)
    ),
  };
}

/**
 * Compute jointly optimized agent concurrency and language/build-tool
 * parallelism for the detected machine hardware.
 */
function computeOptimalResourceLimits(hardwareInput = null, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const hardware =
    hardwareInput && typeof hardwareInput === 'object' && Number.isFinite(hardwareInput.effectiveCpuCores)
      ? hardwareInput
      : detectSystemResources(hardwareInput || {});
  const profile = normalizeProfile(opts.profile, 'balanced');
  const tuning = PROFILE_TUNING[profile];

  const baseReserve = hardware.effectiveCpuCores >= 12 ? 2 : hardware.effectiveCpuCores >= 6 ? 1 : 0;
  const reserveCores =
    opts.reserveCores !== undefined && opts.reserveCores !== null
      ? clampInt(opts.reserveCores, 0, Math.max(0, hardware.effectiveCpuCores - 1))
      : clampInt(baseReserve + tuning.extraReserveCores, 0, Math.max(0, hardware.effectiveCpuCores - 1));

  const usableCores = Math.max(1, hardware.effectiveCpuCores - reserveCores);
  const usableMemGiB = Math.max(2, hardware.totalMemGiB * tuning.memUtilization);

  // Max concurrent agents bounded by BOTH CPU and RAM
  const byCpu = Math.floor(usableCores / tuning.coresPerAgent);
  const byRam = Math.floor(usableMemGiB / tuning.ramPerAgentGiB);
  const computedMaxAgents = clampInt(Math.min(byCpu, byRam), 1, tuning.maxAgentsGlobal);

  const maxConcurrentAgents =
    opts.maxAgents !== undefined && opts.maxAgents !== null
      ? clampInt(opts.maxAgents, 1, 32)
      : computedMaxAgents;

  // Estimate concurrent overlapping heavy builds (~half of active agents compile simultaneously)
  const concurrentBuilds = Math.max(1, Math.min(maxConcurrentAgents, Math.ceil(maxConcurrentAgents / 2)));
  const perAgentCpuShare = Math.max(1, Math.floor(usableCores / concurrentBuilds));
  const perAgentMemGiB = Math.max(1, usableMemGiB / concurrentBuilds);

  // Rust / Cargo parallelism (rustc + LLVM links are RAM-hungry: ~1.5 GiB/job)
  const rustByRam = Math.max(1, Math.floor(perAgentMemGiB / tuning.ramPerRustJobGiB));
  const computedCargoJobs = clampInt(Math.min(perAgentCpuShare, rustByRam), 1, usableCores);
  const cargoBuildJobs =
    opts.cargoBuildJobs !== undefined && opts.cargoBuildJobs !== null
      ? clampInt(opts.cargoBuildJobs, 1, Math.max(1, hardware.effectiveCpuCores))
      : computedCargoJobs;
  const cargoSoloBuildJobs = clampInt(
    Math.min(usableCores, Math.max(1, Math.floor(usableMemGiB / tuning.ramPerRustJobGiB))),
    1,
    usableCores
  );
  const rustTestThreads = clampInt(cargoBuildJobs, 1, 8);
  const rayonNumThreads = clampInt(perAgentCpuShare, 1, usableCores);

  // Node.js / TypeScript / JS
  const uvThreadpoolSize = clampInt(perAgentCpuShare * 2, 4, 16);
  const jsTestWorkers = clampInt(perAgentCpuShare, 1, Math.min(8, usableCores));
  const nodeMaxOldSpaceMb =
    hardware.totalMemGiB >= 64
      ? 8192
      : hardware.totalMemGiB >= 32
        ? 6144
        : hardware.totalMemGiB >= 16
          ? 4096
          : 2048;

  // Go
  const goMaxProcs = clampInt(perAgentCpuShare, 1, usableCores);
  const goMemLimitGiB = Math.max(1, Math.min(32, Math.floor(perAgentMemGiB * 0.85)));

  // C / C++ (CMake, Make, Ninja, CTest)
  const cmakeParallelLevel = clampInt(perAgentCpuShare, 1, usableCores);
  const makeJobs = cmakeParallelLevel;

  // Python / ML / Data (prevent OpenMP/BLAS thread oversubscription across agents)
  const openMpThreads = clampInt(perAgentCpuShare, 1, 4);
  const pytestWorkers = clampInt(perAgentCpuShare, 1, Math.min(8, usableCores));

  // JVM (Gradle / Maven) & .NET / Bazel & crew-graph
  const gradleMaxWorkers = clampInt(perAgentCpuShare, 1, Math.min(8, usableCores));
  const mavenThreads = gradleMaxWorkers;
  const dotnetMaxCpuCount = clampInt(perAgentCpuShare, 1, usableCores);
  const bazelLocalCpuResources = clampInt(perAgentCpuShare, 1, usableCores);
  const crewGraphSoloJobs = clampInt(usableCores, 1, usableCores);
  const computedCrewGraphJobs = clampInt(perAgentCpuShare, 1, usableCores);
  const crewGraphJobs =
    opts.crewGraphJobs !== undefined && opts.crewGraphJobs !== null
      ? clampInt(opts.crewGraphJobs, 1, Math.max(1, hardware.effectiveCpuCores))
      : computedCrewGraphJobs;

  // Per-harness limits respecting each harness's native ceiling
  const harnesses = {};
  for (const h of SUPPORTED_HARNESSES) {
    const ceiling = HARNESS_AGENT_CEILINGS[h] || 8;
    const hMaxAgents = clampInt(Math.min(maxConcurrentAgents, ceiling), 1, ceiling);
    const hMaxWriters = Math.max(1, Math.min(hMaxAgents, Math.ceil(hMaxAgents * 0.75)));
    const hMaxReaders = Math.max(1, hMaxAgents);
    harnesses[h] = {
      maxConcurrentAgents: hMaxAgents,
      maxWriters: hMaxWriters,
      maxReaders: hMaxReaders,
      nativeCeiling: ceiling,
      ...(h === 'claude' ? { claudeMaxConcurrentSubagents: hMaxAgents } : {}),
      ...(h === 'codex' ? { codexMaxThreads: hMaxAgents } : {}),
    };
  }

  const toolchains = {
    rust: {
      cargoBuildJobs,
      cargoSoloBuildJobs,
      rayonNumThreads,
      rustTestThreads,
      cargoIncremental: true,
    },
    node: {
      uvThreadpoolSize,
      jestWorkers: jsTestWorkers,
      vitestMaxThreads: jsTestWorkers,
      nodeMaxOldSpaceMb,
    },
    go: {
      goMaxProcs,
      goMemLimit: `${goMemLimitGiB}GiB`,
    },
    cpp: {
      cmakeBuildParallelLevel: cmakeParallelLevel,
      makeJobs,
      ctestParallelLevel: cmakeParallelLevel,
    },
    python: {
      ompNumThreads: openMpThreads,
      openblasNumThreads: openMpThreads,
      mklNumThreads: openMpThreads,
      pytestXdistWorkers: pytestWorkers,
    },
    jvm: {
      gradleMaxWorkers,
      mavenThreads,
    },
    dotnet: {
      maxCpuCount: dotnetMaxCpuCount,
    },
    bazel: {
      localCpuResources: bazelLocalCpuResources,
    },
    graph: {
      crewGraphJobs,
      crewGraphSoloJobs,
    },
  };

  return {
    schema: RESOURCE_LIMITS_SCHEMA,
    schemaVersion: RESOURCE_LIMITS_SCHEMA_VERSION,
    profile,
    hardware,
    budget: {
      reserveCores,
      usableCores,
      usableMemGiB: Math.round(usableMemGiB * 10) / 10,
      concurrentBuilds,
      perAgentCpuShare,
      perAgentMemGiB: Math.round(perAgentMemGiB * 10) / 10,
    },
    agents: {
      maxConcurrentAgents,
      maxFlashmobSlices: Math.min(8, maxConcurrentAgents),
      maxConcurrentWriters: Math.max(1, Math.min(8, Math.ceil(maxConcurrentAgents * 0.75))),
      maxConcurrentVerifiers: Math.max(1, Math.min(8, maxConcurrentAgents)),
    },
    harnesses,
    toolchains,
  };
}

/**
 * Build the safe environment variable map for a computed resource-limits object.
 * Never overrides env vars already explicitly set by the caller unless
 * `overrideExisting === true`, and never injects `NODE_OPTIONS` unless
 * `includeNodeOptions === true`.
 */
function buildResourceLimitEnv(limits, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const harness = typeof opts.harness === 'string' && opts.harness.trim()
    ? opts.harness.trim().toLowerCase()
    : null;
  const existingEnv = opts.existingEnv && typeof opts.existingEnv === 'object' ? opts.existingEnv : null;
  const overrideExisting = opts.overrideExisting === true;
  const includeNodeOptions = opts.includeNodeOptions === true;

  const hSpec = harness && limits.harnesses && limits.harnesses[harness]
    ? limits.harnesses[harness]
    : null;
  const effectiveMaxAgents = hSpec ? hSpec.maxConcurrentAgents : limits.agents.maxConcurrentAgents;
  const tc = limits.toolchains;

  const desired = {
    CREW_RESOURCE_PROFILE: limits.profile,
    CREW_MAX_AGENTS: String(effectiveMaxAgents),
    CARGO_BUILD_JOBS: String(tc.rust.cargoBuildJobs),
    RAYON_NUM_THREADS: String(tc.rust.rayonNumThreads),
    RUST_TEST_THREADS: String(tc.rust.rustTestThreads),
    UV_THREADPOOL_SIZE: String(tc.node.uvThreadpoolSize),
    JEST_WORKERS: String(tc.node.jestWorkers),
    VITEST_MAX_THREADS: String(tc.node.vitestMaxThreads),
    GOMAXPROCS: String(tc.go.goMaxProcs),
    GOMEMLIMIT: String(tc.go.goMemLimit),
    CMAKE_BUILD_PARALLEL_LEVEL: String(tc.cpp.cmakeBuildParallelLevel),
    CTEST_PARALLEL_LEVEL: String(tc.cpp.ctestParallelLevel),
    OMP_NUM_THREADS: String(tc.python.ompNumThreads),
    OPENBLAS_NUM_THREADS: String(tc.python.openblasNumThreads),
    MKL_NUM_THREADS: String(tc.python.mklNumThreads),
    PYTEST_XDIST_WORKERS: String(tc.python.pytestXdistWorkers),
    ...(tc.graph && Number.isInteger(tc.graph.crewGraphJobs)
      ? { CREW_GRAPH_JOBS: String(tc.graph.crewGraphJobs) }
      : {}),
  };

  if (!harness || harness === 'claude') {
    const claudeMax =
      (limits.harnesses && limits.harnesses.claude && limits.harnesses.claude.maxConcurrentAgents) ||
      Math.min(8, effectiveMaxAgents);
    desired.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(claudeMax);
  }

  if (includeNodeOptions && tc.node && Number.isInteger(tc.node.nodeMaxOldSpaceMb)) {
    desired.NODE_OPTIONS = `--max-old-space-size=${tc.node.nodeMaxOldSpaceMb}`;
  }

  if (!existingEnv || overrideExisting) {
    return desired;
  }

  const filtered = {};
  for (const [key, val] of Object.entries(desired)) {
    if (existingEnv[key] === undefined || String(existingEnv[key]).trim() === '') {
      filtered[key] = val;
    }
  }
  return filtered;
}

function resolveResourceLimitsConfigPath(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  const cfgPath = path.join(cfgDir, 'resource-limits.json');
  assertNoAncestorSymlinks(cfgPath, 'resource-limits.json');
  assertNotSymlinkIfExists(cfgPath, 'resource-limits.json');
  return { cfgDir, cfgPath };
}

function normalizePersistedConfig(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = obj.mode === 'manual' ? 'manual' : 'auto';
  const profile = VALID_PROFILE_SET.has(String(obj.profile || '').toLowerCase())
    ? String(obj.profile).toLowerCase()
    : 'balanced';
  const overrides = obj.overrides && typeof obj.overrides === 'object' && !Array.isArray(obj.overrides)
    ? obj.overrides
    : {};
  const cleanOverrides = {};
  if (Number.isInteger(overrides.maxAgents) && overrides.maxAgents >= 1 && overrides.maxAgents <= 32) {
    cleanOverrides.maxAgents = overrides.maxAgents;
  }
  if (Number.isInteger(overrides.cargoBuildJobs) && overrides.cargoBuildJobs >= 1 && overrides.cargoBuildJobs <= 512) {
    cleanOverrides.cargoBuildJobs = overrides.cargoBuildJobs;
  }
  if (Number.isInteger(overrides.reserveCores) && overrides.reserveCores >= 0 && overrides.reserveCores <= 64) {
    cleanOverrides.reserveCores = overrides.reserveCores;
  }
  return {
    schema: RESOURCE_LIMITS_SCHEMA,
    schemaVersion: RESOURCE_LIMITS_SCHEMA_VERSION,
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    mode,
    profile,
    overrides: cleanOverrides,
    updatedAtUtc: typeof obj.updatedAtUtc === 'string' && obj.updatedAtUtc.trim() ? obj.updatedAtUtc.trim() : null,
  };
}

function readResourceLimitsConfig(env = process.env) {
  const { cfgPath } = resolveResourceLimitsConfigPath(env);
  const st = assertNotSymlinkIfExists(cfgPath, 'resource-limits.json');
  if (!st) {
    return { ...normalizePersistedConfig({}), exists: false };
  }
  const raw = readRegularFileBounded(cfgPath, MAX_RESOURCE_CONFIG_BYTES, 'resource-limits.json');
  try {
    return { ...normalizePersistedConfig(JSON.parse(raw)), exists: true };
  } catch {
    return { ...normalizePersistedConfig({}), exists: true };
  }
}

function saveResourceLimitsConfig(updates = {}, env = process.env, hardwareOverrides = null) {
  const { cfgDir, cfgPath } = resolveResourceLimitsConfigPath(env);
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });

  return withExclusiveLock(
    cfgPath,
    () => {
      const existingSt = assertNotSymlinkIfExists(cfgPath, 'resource-limits.json');
      const existing = existingSt
        ? (() => {
            try {
              return normalizePersistedConfig(
                JSON.parse(readRegularFileBounded(cfgPath, MAX_RESOURCE_CONFIG_BYTES, 'resource-limits.json'))
              );
            } catch {
              return normalizePersistedConfig({});
            }
          })()
        : normalizePersistedConfig({});

      const next = {
        ...existing,
        overrides: { ...existing.overrides },
      };

      if (typeof updates.enabled === 'boolean') next.enabled = updates.enabled;
      if (updates.profile !== undefined) next.profile = normalizeProfile(updates.profile, existing.profile);
      if (updates.mode === 'auto') {
        next.mode = 'auto';
        next.overrides = {};
      }
      if (updates.maxAgents !== undefined) {
        const n = Number(updates.maxAgents);
        if (!Number.isInteger(n) || n < 1 || n > 32) {
          throw new Error(`Invalid maxAgents '${updates.maxAgents}': expected integer 1..32`);
        }
        next.mode = 'manual';
        next.overrides.maxAgents = n;
      }
      if (updates.cargoBuildJobs !== undefined) {
        const n = Number(updates.cargoBuildJobs);
        if (!Number.isInteger(n) || n < 1 || n > 512) {
          throw new Error(`Invalid cargoBuildJobs '${updates.cargoBuildJobs}': expected integer 1..512`);
        }
        next.mode = 'manual';
        next.overrides.cargoBuildJobs = n;
      }
      if (updates.reserveCores !== undefined) {
        const n = Number(updates.reserveCores);
        if (!Number.isInteger(n) || n < 0 || n > 64) {
          throw new Error(`Invalid reserveCores '${updates.reserveCores}': expected integer 0..64`);
        }
        next.overrides.reserveCores = n;
      }

      const hardware = detectSystemResources(hardwareOverrides || {});
      const computed = computeOptimalResourceLimits(hardware, {
        profile: next.profile,
        ...next.overrides,
      });

      const persisted = {
        schema: RESOURCE_LIMITS_SCHEMA,
        schemaVersion: RESOURCE_LIMITS_SCHEMA_VERSION,
        enabled: next.enabled,
        mode: next.mode,
        profile: next.profile,
        overrides: next.overrides,
        updatedAtUtc: new Date().toISOString(),
        detectedHardware: {
          platform: hardware.platform,
          arch: hardware.arch,
          effectiveCpuCores: hardware.effectiveCpuCores,
          totalMemGiB: hardware.totalMemGiB,
          tier: hardware.tier,
        },
        computed: {
          agents: computed.agents,
          harnesses: computed.harnesses,
          toolchains: computed.toolchains,
        },
      };

      writeAtomicNoFollow(cfgPath, `${JSON.stringify(persisted, null, 2)}\n`, 'resource-limits.json', 0o600, cfgDir);
      return {
        config: persisted,
        limits: computed,
        configPath: '$CREW_CONFIG_DIR/resource-limits.json',
      };
    },
    { label: 'resource-limits.json', stopDir: cfgDir }
  );
}

function resetResourceLimitsConfig(env = process.env) {
  const { cfgDir, cfgPath } = resolveResourceLimitsConfigPath(env);
  if (!fs.existsSync(cfgPath)) {
    return { removed: false, configPath: '$CREW_CONFIG_DIR/resource-limits.json' };
  }
  return withExclusiveLock(
    cfgPath,
    () => {
      if (fs.existsSync(cfgPath)) {
        assertNotSymlinkIfExists(cfgPath, 'resource-limits.json');
        fs.unlinkSync(cfgPath);
        return { removed: true, configPath: '$CREW_CONFIG_DIR/resource-limits.json' };
      }
      return { removed: false, configPath: '$CREW_CONFIG_DIR/resource-limits.json' };
    },
    { label: 'resource-limits.json', stopDir: cfgDir }
  );
}

/**
 * Resolve effective machine-tuned resource limits combining:
 *   1. Auto-detected hardware (`detectSystemResources`)
 *   2. Persisted `$CREW_CONFIG_DIR/resource-limits.json` settings/overrides
 *   3. Runtime env overrides (`CREW_RESOURCE_PROFILE`, `CREW_MAX_AGENTS`, `CREW_CARGO_BUILD_JOBS`, `CREW_RESOURCE_LIMITS=0`)
 */
function resolveEffectiveResourceLimits(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const persisted = readResourceLimitsConfig(env);

  let enabled = persisted.enabled;
  if (env.CREW_RESOURCE_LIMITS !== undefined) {
    const v = String(env.CREW_RESOURCE_LIMITS).trim().toLowerCase();
    if (v === '0' || v === 'false' || v === 'off' || v === 'no') enabled = false;
    else if (v === '1' || v === 'true' || v === 'on' || v === 'yes') enabled = true;
  }

  let profile = opts.profile || persisted.profile || 'balanced';
  if (!opts.profile && env.CREW_RESOURCE_PROFILE && VALID_PROFILE_SET.has(String(env.CREW_RESOURCE_PROFILE).trim().toLowerCase())) {
    profile = String(env.CREW_RESOURCE_PROFILE).trim().toLowerCase();
  }

  const mergedOverrides = { ...persisted.overrides };
  if (opts.maxAgents !== undefined) mergedOverrides.maxAgents = opts.maxAgents;
  else if (env.CREW_MAX_AGENTS !== undefined && /^\d+$/.test(String(env.CREW_MAX_AGENTS).trim())) {
    mergedOverrides.maxAgents = Number.parseInt(String(env.CREW_MAX_AGENTS).trim(), 10);
  }
  if (opts.cargoBuildJobs !== undefined) mergedOverrides.cargoBuildJobs = opts.cargoBuildJobs;
  else if (env.CREW_CARGO_BUILD_JOBS !== undefined && /^\d+$/.test(String(env.CREW_CARGO_BUILD_JOBS).trim())) {
    mergedOverrides.cargoBuildJobs = Number.parseInt(String(env.CREW_CARGO_BUILD_JOBS).trim(), 10);
  }
  if (opts.crewGraphJobs !== undefined) mergedOverrides.crewGraphJobs = opts.crewGraphJobs;
  else if (env.CREW_GRAPH_JOBS !== undefined && /^\d+$/.test(String(env.CREW_GRAPH_JOBS).trim())) {
    mergedOverrides.crewGraphJobs = Number.parseInt(String(env.CREW_GRAPH_JOBS).trim(), 10);
  }
  if (opts.reserveCores !== undefined) mergedOverrides.reserveCores = opts.reserveCores;

  const hardware = detectSystemResources(opts.hardware || {});
  const limits = computeOptimalResourceLimits(hardware, {
    profile,
    ...mergedOverrides,
  });

  return {
    ...limits,
    enabled,
    mode: persisted.mode,
    env: buildResourceLimitEnv(limits, {
      harness: opts.harness || null,
      existingEnv: opts.respectExistingEnv ? env : null,
      includeNodeOptions: Boolean(opts.includeNodeOptions),
    }),
  };
}

function parseTomlHeaderName(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('[')) return null;
  const closeIdx = trimmed.indexOf(']');
  if (closeIdx <= 1) return null;
  const trailing = trimmed.slice(closeIdx + 1).trim();
  if (trailing && !trailing.startsWith('#')) return null;
  return trimmed.slice(1, closeIdx).trim();
}

function parseTomlIntAssignment(line, keyName) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) return null;
  const lhs = trimmed.slice(0, eqIdx).trim();
  if (lhs !== keyName) return null;
  let rhs = trimmed.slice(eqIdx + 1);
  const commentIdx = rhs.indexOf('#');
  if (commentIdx >= 0) rhs = rhs.slice(0, commentIdx);
  rhs = rhs.trim();
  if (!/^\d+$/.test(rhs)) return null;
  return Number.parseInt(rhs, 10);
}

/**
 * Safely upsert a numeric key inside a TOML table section (e.g. `[agents]` `max_threads = 8`
 * or `[build]` `jobs = 4`) while preserving all other sections and comments verbatim.
 */
function upsertTomlSectionIntKey(rawToml, sectionName, keyName, intValue, { force = false } = {}) {
  const normalized = String(rawToml || '').replace(/\r\n/g, '\n');
  const lines = normalized ? normalized.split('\n') : [];

  let secStart = -1;
  let secEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const header = parseTomlHeaderName(lines[i]);
    if (header === null) continue;
    if (secStart === -1) {
      if (header === sectionName) secStart = i;
    } else {
      secEnd = i;
      break;
    }
  }

  const assignment = `${keyName} = ${intValue}`;
  if (secStart === -1) {
    const trimmed = normalized.trimEnd();
    const prefix = trimmed ? `${trimmed}\n\n` : '';
    return { content: `${prefix}[${sectionName}]\n${assignment}\n`, changed: true, preservedExisting: false };
  }

  for (let i = secStart + 1; i < secEnd; i += 1) {
    const existingVal = parseTomlIntAssignment(lines[i], keyName);
    if (existingVal !== null) {
      if (existingVal === intValue) {
        return { content: normalized.endsWith('\n') ? normalized : `${normalized}\n`, changed: false, preservedExisting: false };
      }
      if (!force) {
        return { content: normalized.endsWith('\n') ? normalized : `${normalized}\n`, changed: false, preservedExisting: true };
      }
      lines[i] = assignment;
      const out = lines.join('\n');
      return { content: out.endsWith('\n') ? out : `${out}\n`, changed: true, preservedExisting: false };
    }
  }

  lines.splice(secStart + 1, 0, assignment);
  const out = lines.join('\n');
  return { content: out.endsWith('\n') ? out : `${out}\n`, changed: true, preservedExisting: false };
}

/**
 * Safely upsert Codex's canonical `[agents] max_concurrent_threads_per_session`
 * key while respecting existing user choices on both canonical and legacy
 * (`max_threads`) keys.
 *
 * - Without `force`: preserves any explicit canonical or legacy value without
 *   creating mixed/duplicate keys.
 * - With `force`: writes ONLY the single canonical key
 *   `max_concurrent_threads_per_session` and removes any conflicting legacy
 *   `max_threads` alias inside `[agents]`.
 */
function upsertCodexCanonicalConcurrencyLimit(rawToml, intValue, { force = false } = {}) {
  const normalized = String(rawToml || '').replace(/\r\n/g, '\n');
  const lines = normalized ? normalized.split('\n') : [];

  let secStart = -1;
  let secEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const header = parseTomlHeaderName(lines[i]);
    if (header === null) continue;
    if (secStart === -1) {
      if (header === 'agents') secStart = i;
    } else {
      secEnd = i;
      break;
    }
  }

  const assignment = `${CODEX_CANONICAL_CONCURRENCY_KEY} = ${intValue}`;
  if (secStart === -1) {
    const trimmed = normalized.trimEnd();
    const prefix = trimmed ? `${trimmed}\n\n` : '';
    return {
      content: `${prefix}[agents]\n${assignment}\n`,
      changed: true,
      preservedExisting: false,
      key: CODEX_CANONICAL_CONCURRENCY_KEY,
      effectiveValue: intValue,
      removedLegacyKey: false,
    };
  }

  let canonicalIdx = -1;
  let canonicalVal = null;
  const legacyIdxs = [];
  let legacyVal = null;
  for (let i = secStart + 1; i < secEnd; i += 1) {
    const cVal = parseTomlIntAssignment(lines[i], CODEX_CANONICAL_CONCURRENCY_KEY);
    if (cVal !== null && canonicalIdx === -1) {
      canonicalIdx = i;
      canonicalVal = cVal;
      continue;
    }
    const lVal = parseTomlIntAssignment(lines[i], CODEX_LEGACY_CONCURRENCY_KEY);
    if (lVal !== null) {
      legacyIdxs.push(i);
      if (legacyVal === null) legacyVal = lVal;
    }
  }

  if (canonicalIdx !== -1) {
    if (!force) {
      const preserved = canonicalVal !== intValue;
      return {
        content: normalized.endsWith('\n') ? normalized : `${normalized}\n`,
        changed: false,
        preservedExisting: preserved,
        key: CODEX_CANONICAL_CONCURRENCY_KEY,
        effectiveValue: canonicalVal,
        removedLegacyKey: false,
      };
    }
    let changed = canonicalVal !== intValue || legacyIdxs.length > 0;
    lines[canonicalIdx] = assignment;
    for (let k = legacyIdxs.length - 1; k >= 0; k -= 1) {
      lines.splice(legacyIdxs[k], 1);
    }
    const out = lines.join('\n');
    return {
      content: out.endsWith('\n') ? out : `${out}\n`,
      changed,
      preservedExisting: false,
      key: CODEX_CANONICAL_CONCURRENCY_KEY,
      effectiveValue: intValue,
      removedLegacyKey: legacyIdxs.length > 0,
    };
  }

  if (legacyIdxs.length > 0) {
    if (!force) {
      return {
        content: normalized.endsWith('\n') ? normalized : `${normalized}\n`,
        changed: false,
        preservedExisting: true,
        key: CODEX_LEGACY_CONCURRENCY_KEY,
        effectiveValue: legacyVal,
        removedLegacyKey: false,
      };
    }
    // Replace first legacy alias in-place with canonical key and drop any duplicates
    lines[legacyIdxs[0]] = assignment;
    for (let k = legacyIdxs.length - 1; k >= 1; k -= 1) {
      lines.splice(legacyIdxs[k], 1);
    }
    const out = lines.join('\n');
    return {
      content: out.endsWith('\n') ? out : `${out}\n`,
      changed: true,
      preservedExisting: false,
      key: CODEX_CANONICAL_CONCURRENCY_KEY,
      effectiveValue: intValue,
      removedLegacyKey: true,
    };
  }

  lines.splice(secStart + 1, 0, assignment);
  const out = lines.join('\n');
  return {
    content: out.endsWith('\n') ? out : `${out}\n`,
    changed: true,
    preservedExisting: false,
    key: CODEX_CANONICAL_CONCURRENCY_KEY,
    effectiveValue: intValue,
    removedLegacyKey: false,
  };
}

/**
 * Safely apply hardware-tuned limits to installed harness configs (`~/.claude/settings.json`,
 * `$CODEX_HOME/config.toml`, optional `~/.cargo/config.toml`) and persist
 * `$CREW_CONFIG_DIR/resource-limits.json`. Never clobbers user-customized values
 * unless `force: true`. Fail-closed on symlinks, atomic writes (`0o600`), locked via
 * `withExclusiveLock`.
 */
function applyResourceLimitsToHarnesses(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const home = getHomeDir(env);
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const includeCargo = Boolean(opts.includeCargo);

  const resolved = resolveEffectiveResourceLimits({
    env,
    profile: opts.profile,
    maxAgents: opts.maxAgents,
    cargoBuildJobs: opts.cargoBuildJobs,
    reserveCores: opts.reserveCores,
    hardware: opts.hardware,
  });

  const requestedList = Array.isArray(opts.harnesses) && opts.harnesses.length > 0
    ? opts.harnesses.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : ['claude', 'codex'];
  const targetSet = new Set(requestedList.includes('all') ? SUPPORTED_HARNESSES : requestedList);

  const actions = [];

  // 1. Always persist shared portable $CREW_CONFIG_DIR/resource-limits.json (for all 9 harnesses + Crew Desktop)
  if (!dryRun) {
    saveResourceLimitsConfig(
      {
        enabled: true,
        profile: resolved.profile,
        ...(opts.maxAgents !== undefined ? { maxAgents: opts.maxAgents } : {}),
        ...(opts.cargoBuildJobs !== undefined ? { cargoBuildJobs: opts.cargoBuildJobs } : {}),
        ...(opts.reserveCores !== undefined ? { reserveCores: opts.reserveCores } : {}),
      },
      env,
      opts.hardware || null
    );
  }
  actions.push({
    target: 'crew-config',
    path: '$CREW_CONFIG_DIR/resource-limits.json',
    status: dryRun ? 'would_write' : 'written',
    applied: {
      profile: resolved.profile,
      maxConcurrentAgents: resolved.agents.maxConcurrentAgents,
      cargoBuildJobs: resolved.toolchains.rust.cargoBuildJobs,
    },
  });

  // 2. Claude Code (~/.claude/settings.json -> env block)
  if (targetSet.has('claude')) {
    const claudeDir = path.join(home, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const claudePresent = fs.existsSync(claudeDir);
    if (claudePresent || opts.createMissing) {
      assertNoAncestorSymlinks(settingsPath, 'Claude settings.json', home);
      assertNotSymlinkIfExists(settingsPath, 'Claude settings.json');
      const desiredClaudeEnv = buildResourceLimitEnv(resolved, { harness: 'claude' });
      const applyClaude = () => {
        let settings = {};
        if (fs.existsSync(settingsPath)) {
          settings = JSON.parse(readRegularFileBounded(settingsPath, MAX_HARNESS_CONFIG_BYTES, 'Claude settings.json', home));
          if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
            throw new Error('Invalid Claude settings.json: expected JSON object');
          }
        }
        const envObj = settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
          ? { ...settings.env }
          : {};
        const updatedKeys = [];
        const preservedKeys = [];
        for (const [k, v] of Object.entries(desiredClaudeEnv)) {
          if (envObj[k] === v) continue;
          if (envObj[k] !== undefined && !force) {
            preservedKeys.push(k);
            continue;
          }
          envObj[k] = v;
          updatedKeys.push(k);
        }
        if (updatedKeys.length > 0 && !dryRun) {
          fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
          settings.env = envObj;
          writeAtomicNoFollow(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'Claude settings.json', 0o600, home);
        }
        actions.push({
          target: 'claude',
          path: '~/.claude/settings.json',
          status: updatedKeys.length === 0 ? 'unchanged' : dryRun ? 'would_update' : 'updated',
          updatedKeys,
          preservedKeys,
        });
      };
      if (dryRun) {
        applyClaude();
      } else {
        fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
        withExclusiveLock(settingsPath, applyClaude, { label: 'Claude settings.json', stopDir: home });
      }
    } else {
      actions.push({ target: 'claude', path: '~/.claude/settings.json', status: 'skipped_not_installed' });
    }
  }

  // 3. Codex CLI ($CODEX_HOME/config.toml -> [agents] max_concurrent_threads_per_session)
  if (targetSet.has('codex')) {
    const rawCodexHome = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : '';
    const codexDir = rawCodexHome ? path.resolve(rawCodexHome) : path.join(home, '.codex');
    const codexConfigPath = path.join(codexDir, 'config.toml');
    const codexStopDir =
      codexDir.startsWith(`${home}${path.sep}`) || codexDir === home ? home : path.dirname(codexDir);
    const codexDisplayPath =
      typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
        ? '$CODEX_HOME/config.toml'
        : '~/.codex/config.toml';
    if (fs.existsSync(codexDir) || opts.createMissing) {
      assertNoAncestorSymlinks(codexConfigPath, 'Codex config.toml', codexStopDir);
      assertNotSymlinkIfExists(codexConfigPath, 'Codex config.toml');
      const codexThreads = resolved.harnesses.codex.codexMaxThreads;
      const applyCodex = () => {
        const raw = fs.existsSync(codexConfigPath)
          ? readRegularFileBounded(codexConfigPath, MAX_HARNESS_CONFIG_BYTES, 'Codex config.toml', codexStopDir)
          : '';
        const merged = upsertCodexCanonicalConcurrencyLimit(raw, codexThreads, { force });
        if (merged.changed && !dryRun) {
          fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
          writeAtomicNoFollow(codexConfigPath, merged.content, 'Codex config.toml', 0o600, codexStopDir);
        }
        let verifiedEffectiveThreads = merged.effectiveValue;
        if (!dryRun && fs.existsSync(codexConfigPath)) {
          try {
            const readback = resolveEffectiveCodexConfig({ env, home });
            if (readback && readback.hostLimits && Number.isInteger(readback.hostLimits.maxConcurrentThreads)) {
              verifiedEffectiveThreads = readback.hostLimits.maxConcurrentThreads;
            }
          } catch {
            // Non-fatal readback fallback
          }
        }
        actions.push({
          target: 'codex',
          path: codexDisplayPath,
          status: merged.preservedExisting
            ? 'preserved_existing'
            : !merged.changed
              ? 'unchanged'
              : dryRun
                ? 'would_update'
                : 'updated',
          applied: { [`agents.${merged.key}`]: merged.effectiveValue },
          verifiedEffectiveThreads,
          ...(merged.removedLegacyKey ? { removedLegacyKey: `agents.${CODEX_LEGACY_CONCURRENCY_KEY}` } : {}),
        });
      };
      if (dryRun) {
        applyCodex();
      } else {
        fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
        withExclusiveLock(codexConfigPath, applyCodex, { label: 'Codex config.toml', stopDir: codexStopDir });
      }
    } else {
      actions.push({ target: 'codex', path: codexDisplayPath, status: 'skipped_not_installed' });
    }
  }

  // 4. Optional Cargo global config (~/.cargo/config.toml -> [build] jobs = N)
  if (includeCargo) {
    const cargoDir = path.join(home, '.cargo');
    const cargoConfigPath = path.join(cargoDir, 'config.toml');
    assertNoAncestorSymlinks(cargoConfigPath, 'Cargo config.toml', home);
    assertNotSymlinkIfExists(cargoConfigPath, 'Cargo config.toml');
    const jobs = resolved.toolchains.rust.cargoBuildJobs;
    const applyCargo = () => {
      const raw = fs.existsSync(cargoConfigPath)
        ? readRegularFileBounded(cargoConfigPath, MAX_HARNESS_CONFIG_BYTES, 'Cargo config.toml', home)
        : '';
      const merged = upsertTomlSectionIntKey(raw, 'build', 'jobs', jobs, { force });
      if (merged.changed && !dryRun) {
        fs.mkdirSync(cargoDir, { recursive: true, mode: 0o700 });
        writeAtomicNoFollow(cargoConfigPath, merged.content, 'Cargo config.toml', 0o600, home);
      }
      actions.push({
        target: 'cargo',
        path: '~/.cargo/config.toml',
        status: merged.preservedExisting
          ? 'preserved_existing'
          : !merged.changed
            ? 'unchanged'
            : dryRun
              ? 'would_update'
              : 'updated',
        applied: { 'build.jobs': jobs },
      });
    };
    if (dryRun) {
      applyCargo();
    } else {
      fs.mkdirSync(cargoDir, { recursive: true, mode: 0o700 });
      withExclusiveLock(cargoConfigPath, applyCargo, { label: 'Cargo config.toml', stopDir: home });
    }
  }

  return {
    ok: true,
    schema: RESOURCE_LIMITS_SCHEMA,
    dryRun,
    force,
    profile: resolved.profile,
    hardware: resolved.hardware,
    agents: resolved.agents,
    toolchains: resolved.toolchains,
    actions,
  };
}

function formatShellExports(limits, { shell = 'posix', harness = null, includeNodeOptions = false } = {}) {
  const envMap = buildResourceLimitEnv(limits, { harness, includeNodeOptions });
  const sh = String(shell || 'posix').trim().toLowerCase();
  const lines = [];
  for (const [k, v] of Object.entries(envMap)) {
    if (!/^[A-Z0-9_]+$/.test(k)) continue;
    const safeVal = String(v).replace(/['"\\`$\r\n]/g, '');
    if (sh === 'fish') {
      lines.push(`set -gx ${k} '${safeVal}'`);
    } else if (sh === 'powershell' || sh === 'pwsh') {
      lines.push(`$env:${k} = '${safeVal}'`);
    } else {
      lines.push(`export ${k}='${safeVal}'`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function capResourceLimitsJson(payload, maxBytes = MAX_RESOURCE_LIMITS_CLI_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_RESOURCE_LIMITS_CLI_BYTES;
  if (Buffer.byteLength(`${JSON.stringify(payload)}\n`, 'utf8') <= limit) {
    return payload;
  }
  const compact = {
    schema: payload.schema || RESOURCE_LIMITS_SCHEMA,
    profile: payload.profile,
    enabled: payload.enabled,
    hardware: payload.hardware,
    agents: payload.agents,
    toolchains: payload.toolchains,
    ...(Array.isArray(payload.actions) ? { actions: payload.actions.slice(0, 12) } : {}),
    truncated: true,
  };
  return compact;
}

module.exports = {
  RESOURCE_LIMITS_SCHEMA,
  RESOURCE_LIMITS_SCHEMA_VERSION,
  MAX_RESOURCE_CONFIG_BYTES,
  MAX_RESOURCE_LIMITS_CLI_BYTES,
  VALID_PROFILES,
  SUPPORTED_HARNESSES,
  HARNESS_AGENT_CEILINGS,
  PROFILE_TUNING,
  detectSystemResources,
  computeOptimalResourceLimits,
  buildResourceLimitEnv,
  resolveResourceLimitsConfigPath,
  readResourceLimitsConfig,
  saveResourceLimitsConfig,
  resetResourceLimitsConfig,
  resolveEffectiveResourceLimits,
  upsertTomlSectionIntKey,
  upsertCodexCanonicalConcurrencyLimit,
  applyResourceLimitsToHarnesses,
  formatShellExports,
  capResourceLimitsJson,
};
