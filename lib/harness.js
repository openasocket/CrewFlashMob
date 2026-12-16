'use strict';
/**
 * Zero-dependency runtime & install-time harness / inference-provider detector
 * for CrewFlashMob (modeled on Crew's hooks/tooling.js: <1 ms, zero network,
 * pure env/fs checks, fail-closed validation).
 */

const { VALID_HOSTS } = require('./flashmob');

const CORE_BUNDLE_ITEMS = Object.freeze([
  'AGENTS.md',
  'README.md',
  'INSTALL.md',
  'SPEC.md',
  'LICENSE',
  'crew-persona.json',
  'package.json',
  'bin',
  'hooks',
  'lib',
  'scripts/install-tools.js',
  'skills',
]);

// Full standalone CLI runtime bundle (includes scripts/ and manifests so
// `~/.local/share/crew-flashmob/cli` can run both the CLI and installer/persona
// updates independently of any ephemeral temp clone or harness cache).
const STANDALONE_CLI_BUNDLE_ITEMS = Object.freeze([
  ...CORE_BUNDLE_ITEMS.filter((item) => item !== 'scripts/install-tools.js'),
  'plugin.json',
  'gemini-extension.json',
  '.claude-plugin',
  '.codex-plugin',
  '.cursor-plugin',
  '.grok-plugin',
  '.github',
  'rules',
  'scripts',
]);

// Harness-tailored bundle allowlists so each harness receives ONLY its own
// manifests and never accumulates dead cross-harness configs.
const HARNESS_BUNDLE_ITEMS = Object.freeze({
  claude: Object.freeze([...CORE_BUNDLE_ITEMS, '.claude-plugin']),
  codex: Object.freeze([...CORE_BUNDLE_ITEMS, '.codex-plugin']),
  antigravity: Object.freeze([...CORE_BUNDLE_ITEMS, 'rules', 'plugin.json', 'gemini-extension.json']),
  grok: Object.freeze([...CORE_BUNDLE_ITEMS, 'plugin.json', '.grok-plugin']),
  gemini: Object.freeze([...CORE_BUNDLE_ITEMS, 'gemini-extension.json']),
  cursor: Object.freeze([...CORE_BUNDLE_ITEMS, '.cursor-plugin']),
  copilot: Object.freeze([...CORE_BUNDLE_ITEMS, '.github']),
  pi: Object.freeze(['skills']),
  opencode: Object.freeze(['skills']),
});

// Empirically calibrated against 19 public GitHub repositories + MSR/Repowise
// codebase distributions (source bytes from GitHub /languages + tracked files):
//   - Small  (< 8 MiB & < 1,000 items): utilities, CLIs, libraries, compact services
//     (e.g., chalk 0.03 MiB/35f, express 0.49 MiB/216f, fastify 2.1 MiB/401f, hono 2.9 MiB/559f, CrewFlashMob 5.2 MiB/233f)
//   - Medium (8 MiB..<75 MiB or 1,000..9,999 items): typical full production applications
//     (e.g., memos 7.6 MiB/1.5kf, excalidraw 9.9 MiB/1.5kf, immich 12.4 MiB/3.8kf, cal.com 18 MiB/7.7kf, RunMaestro/Maestro 57.4 MiB/6.3kf)
//   - Large  (75 MiB..<250 MiB or 10,000..29,999 items): major platforms & multi-service repos
//     (e.g., Ghost 49 MiB/10.2kf, supabase 50 MiB/18.6kf, kubernetes 106 MiB/32kf, grafana 120 MiB/26kf, sentry 130 MiB/24kf)
//   - XLarge (>= 250 MiB or >= 30,000 items): mega-codebases & enterprise monorepos
//     (e.g., next.js 85 MiB/37kf, microsoft/vscode 256 MiB/22.6kf, PostHog 543 MiB/54k+f)
const WORK_VOLUME_TIERS = Object.freeze({
  small: Object.freeze({
    id: 'small',
    rank: 0,
    maxBytesExclusive: 8 * 1024 * 1024, // < 8 MiB
    maxFilesExclusive: 1000,
    audit: 60,
    worker: 80,
    solo: 100,
    verifier: 40,
  }),
  medium: Object.freeze({
    id: 'medium',
    rank: 1,
    maxBytesExclusive: 75 * 1024 * 1024, // 8 MiB .. < 75 MiB (Maestro-class apps)
    maxFilesExclusive: 10000,
    audit: 95,
    worker: 130,
    solo: 160,
    verifier: 60,
  }),
  large: Object.freeze({
    id: 'large',
    rank: 2,
    maxBytesExclusive: 250 * 1024 * 1024, // 75 MiB .. < 250 MiB (Grafana/Sentry/K8s-class)
    maxFilesExclusive: 30000,
    audit: 140,
    worker: 190,
    solo: 240,
    verifier: 85,
  }),
  xlarge: Object.freeze({
    id: 'xlarge',
    rank: 3,
    maxBytesExclusive: Infinity, // >= 250 MiB or >= 30,000 files/items (VS Code/PostHog-class)
    maxFilesExclusive: Infinity,
    audit: 190,
    worker: 260,
    solo: 320,
    verifier: 110,
  }),
});

const WORK_VOLUME_TIER_LIST = Object.freeze([
  WORK_VOLUME_TIERS.small,
  WORK_VOLUME_TIERS.medium,
  WORK_VOLUME_TIERS.large,
  WORK_VOLUME_TIERS.xlarge,
]);

const CORPUS_TURN_MULTIPLIERS = Object.freeze({
  documents: 1.0, // Prose, specs, policies, contracts, reports (linear scan + synthesis)
  data: 1.05,     // Structured JSON/CSV/JSONL/logs/configs (sampling + cross-referencing)
  mixed: 1.1,     // Code + substantial docs/data
  code: 1.2,      // Source repositories (call-graph traversal, symbol hops, trust boundaries)
});

const CODE_FILE_EXTENSIONS = Object.freeze(new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.py', '.pyi', '.rs', '.go', '.java', '.kt', '.kts', '.scala',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.fs',
  '.rb', '.php', '.swift', '.m', '.mm', '.dart', '.lua', '.pl', '.pm',
  '.ex', '.exs', '.erl', '.hrl', '.hs', '.ml', '.mli', '.clj', '.cljs',
  '.sol', '.move', '.cairo', '.zig', '.nim', '.v', '.sv', '.vhd',
  '.sql', '.graphql', '.gql', '.proto', '.thrift', '.tf', '.tfvars', '.hcl',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd', '.vue', '.svelte',
  '.astro', '.css', '.scss', '.sass', '.less', '.wasm', '.wat',
]));

const DATA_FILE_EXTENSIONS = Object.freeze(new Set([
  '.json', '.jsonl', '.ndjson', '.csv', '.tsv', '.xml', '.yaml', '.yml',
  '.toml', '.ini', '.cfg', '.conf', '.env', '.properties', '.log', '.logs',
  '.parquet', '.avro', '.arrow', '.sqlite', '.db', '.har', '.sarif',
]));

const DOCUMENT_FILE_EXTENSIONS = Object.freeze(new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.org', '.tex', '.rtf',
  '.pdf', '.doc', '.docx', '.odt', '.html', '.htm', '.eml', '.msg',
]));

const DEFAULT_AGENT_TURN_LIMITS = Object.freeze({
  verifier: WORK_VOLUME_TIERS.small.verifier,      // 40 (scales 40 -> 60 -> 85 -> 110)
  worker: WORK_VOLUME_TIERS.small.worker,          // 80 (scales 80 -> 130 -> 190 -> 260)
  workerMedium: WORK_VOLUME_TIERS.medium.worker,   // 130
  workerLarge: WORK_VOLUME_TIERS.large.worker,     // 190
  workerXLarge: WORK_VOLUME_TIERS.xlarge.worker,   // 260
  solo: WORK_VOLUME_TIERS.small.solo,              // 100 (scales 100 -> 160 -> 240 -> 320)
  soloMedium: WORK_VOLUME_TIERS.medium.solo,       // 160
  soloLarge: WORK_VOLUME_TIERS.large.solo,         // 240
  soloXLarge: WORK_VOLUME_TIERS.xlarge.solo,       // 320
  audit: WORK_VOLUME_TIERS.small.audit,            // 60 (small baseline: <8 MiB / <1k items)
  auditMedium: WORK_VOLUME_TIERS.medium.audit,     // 95 (medium: 8-75 MiB / 1k-10k items, Maestro-class)
  auditLarge: WORK_VOLUME_TIERS.large.audit,       // 140 (large: 75-250 MiB / 10k-30k items)
  auditXLarge: WORK_VOLUME_TIERS.xlarge.audit,     // 190 (xlarge: >=250 MiB / >=30k items)
  hardMax: 500,
  tiers: WORK_VOLUME_TIERS,
});

function formatBytesCompact(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${Math.round(n)} B`;
}

function extractFileExtLower(item) {
  const raw =
    typeof item === 'string'
      ? item
      : item && typeof item === 'object'
        ? String(item.relPath || item.path || item.file || '')
        : '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  if (base === 'dockerfile' || base === 'makefile' || base === 'jenkinsfile' || base === 'justfile') {
    return '.sh';
  }
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

function classifyCorpusKind(filesOrPaths = [], explicitKind = null) {
  const forced = typeof explicitKind === 'string' ? explicitKind.trim().toLowerCase() : '';
  if (forced && forced !== 'auto' && Object.prototype.hasOwnProperty.call(CORPUS_TURN_MULTIPLIERS, forced)) {
    return {
      corpusKind: forced,
      codeRatio: forced === 'code' ? 1 : forced === 'mixed' ? 0.5 : 0,
      dataRatio: forced === 'data' ? 1 : 0,
      documentRatio: forced === 'documents' ? 1 : 0,
      classifiedCount: Array.isArray(filesOrPaths) ? filesOrPaths.length : 0,
    };
  }
  const items = Array.isArray(filesOrPaths) ? filesOrPaths : [];
  let codeWeight = 0;
  let dataWeight = 0;
  let docWeight = 0;
  let totalWeight = 0;
  let classifiedCount = 0;

  for (const item of items) {
    const ext = extractFileExtLower(item);
    if (!ext) continue;
    const weight =
      item && typeof item === 'object' && Number.isFinite(Number(item.bytes)) && Number(item.bytes) > 0
        ? Math.max(1, Number(item.bytes))
        : 1;
    if (CODE_FILE_EXTENSIONS.has(ext)) {
      codeWeight += weight;
      totalWeight += weight;
      classifiedCount += 1;
    } else if (DATA_FILE_EXTENSIONS.has(ext)) {
      dataWeight += weight;
      totalWeight += weight;
      classifiedCount += 1;
    } else if (DOCUMENT_FILE_EXTENSIONS.has(ext)) {
      docWeight += weight;
      totalWeight += weight;
      classifiedCount += 1;
    }
  }

  if (totalWeight <= 0) {
    return { corpusKind: 'mixed', codeRatio: 0, dataRatio: 0, documentRatio: 0, classifiedCount: 0 };
  }
  const codeRatio = codeWeight / totalWeight;
  const dataRatio = dataWeight / totalWeight;
  const documentRatio = docWeight / totalWeight;

  let corpusKind = 'mixed';
  if (codeRatio >= 0.6) {
    corpusKind = 'code';
  } else if (documentRatio >= 0.6) {
    corpusKind = 'documents';
  } else if (dataRatio >= 0.6) {
    corpusKind = 'data';
  } else if (codeRatio >= 0.2) {
    corpusKind = 'mixed';
  } else if (dataRatio >= documentRatio) {
    corpusKind = 'data';
  } else {
    corpusKind = 'documents';
  }

  return {
    corpusKind,
    codeRatio: Number(codeRatio.toFixed(2)),
    dataRatio: Number(dataRatio.toFixed(2)),
    documentRatio: Number(documentRatio.toFixed(2)),
    classifiedCount,
  };
}

function classifyWorkVolumeTier(totalBytes = 0, itemCount = 0) {
  const bytes = Math.max(0, Number(totalBytes) || 0);
  const count = Math.max(0, Number(itemCount) || 0);
  for (const tier of WORK_VOLUME_TIER_LIST) {
    if (bytes < tier.maxBytesExclusive && count < tier.maxFilesExclusive) {
      return tier;
    }
  }
  return WORK_VOLUME_TIERS.xlarge;
}

function roundUpTo5(n) {
  return Math.ceil(n / 5) * 5;
}

/**
 * Compute a completion-first, work-volume-anchored turn budget for any agent
 * (source code repo, document corpus, structured data/logs, or mixed workspace).
 *
 * Anchors primarily to the data volume & item count assigned to the agent AND
 * accounts for total job scale, corpus complexity (code cross-file tracing vs.
 * linear documents/data), trust boundaries, and cross-subsystem chains.
 */
function computeWorkAnchoredTurnBudget(opts = {}) {
  const roleRaw = String(opts.role || 'audit').trim().toLowerCase();
  const role =
    roleRaw === 'verifier' || roleRaw === 'worker' || roleRaw === 'solo'
      ? roleRaw
      : 'audit';
  const hardMax = DEFAULT_AGENT_TURN_LIMITS.hardMax;

  const bytes = Math.max(0, Number(opts.bytes ?? opts.shardBytes ?? opts.totalJobBytes ?? 0) || 0);
  const fileCount = Math.max(
    0,
    Number(
      opts.fileCount ??
        (Array.isArray(opts.files) ? opts.files.length : undefined) ??
        opts.findingCount ??
        opts.totalJobFiles ??
        0
    ) || 0
  );
  const totalJobBytes = Math.max(bytes, Number(opts.totalJobBytes ?? bytes) || 0);
  const totalJobFiles = Math.max(fileCount, Number(opts.totalJobFiles ?? fileCount) || 0);
  const isShardedSlice =
    (opts.totalJobBytes !== undefined && bytes > 0 && bytes < totalJobBytes) ||
    (opts.totalJobFiles !== undefined && fileCount > 0 && fileCount < totalJobFiles);

  const isGreenfield = Boolean(opts.isGreenfield);
  const sliceCount = Math.max(0, Number(opts.sliceCount || 0) || 0);
  const ownedPathCount = Math.max(0, Number(opts.ownedPathCount || 0) || 0);
  const multiSurface = Boolean(opts.multiSurface);

  const corpusInfo = classifyCorpusKind(opts.files || opts.jobFiles || [], opts.corpusKind || null);
  let jobTier = classifyWorkVolumeTier(totalJobBytes, totalJobFiles);

  // Greenfield / multi-slice build floor: empty or tiny starter workspaces building
  // a full app or multi-surface feature MUST NOT collapse to `small` turns.
  let scopeFloorApplied = false;
  if (role === 'worker' || role === 'solo') {
    let minRank = jobTier.rank;
    if (isGreenfield && (multiSurface || sliceCount >= 4 || ownedPathCount >= 6)) {
      minRank = Math.max(minRank, WORK_VOLUME_TIERS.large.rank);
    } else if (sliceCount >= 5 || ownedPathCount >= 8) {
      minRank = Math.max(minRank, WORK_VOLUME_TIERS.large.rank);
    } else if (isGreenfield || multiSurface || sliceCount >= 3 || ownedPathCount >= 4) {
      minRank = Math.max(minRank, WORK_VOLUME_TIERS.medium.rank);
    }
    if (minRank > jobTier.rank) {
      jobTier = WORK_VOLUME_TIER_LIST[minRank] || jobTier;
      scopeFloorApplied = true;
    }
  }

  if (
    Number.isInteger(opts.explicitMaxTurns) &&
    opts.explicitMaxTurns >= 10 &&
    opts.explicitMaxTurns <= hardMax
  ) {
    return {
      recommendedMaxTurns: opts.explicitMaxTurns,
      tier: jobTier.id,
      jobTier: jobTier.id,
      role,
      corpusKind: corpusInfo.corpusKind,
      codeRatio: corpusInfo.codeRatio,
      complexityMultiplier: CORPUS_TURN_MULTIPLIERS[corpusInfo.corpusKind] || 1.0,
      trustBoundaryBoost: 0,
      shardDensityBoost: 0,
      crossContextBoost: 0,
      scopeFloorApplied,
      bytes,
      fileCount,
      totalJobBytes,
      totalJobFiles,
      hardMax,
      explicitOverride: true,
      rationale: `explicit --max-turns=${opts.explicitMaxTurns} (${jobTier.id} job · ${corpusInfo.corpusKind})`,
    };
  }

  // Anchor base turns to the empirically calibrated TOTAL job/corpus tier
  // (Small <8 MiB, Medium 8-75 MiB Maestro-class, Large 75-250 MiB, XLarge >=250 MiB).
  const baseTurns = jobTier[role] || WORK_VOLUME_TIERS.small.audit;
  const complexityMultiplier = CORPUS_TURN_MULTIPLIERS[corpusInfo.corpusKind] || 1.0;

  // Code-specific & structural complexity boosts
  const hasTrustBoundary = Boolean(opts.hasTrustBoundary);
  const chainCount = Math.max(0, Number(opts.chainCount || 0) || 0);
  const subsystemCount = Math.max(0, Number(opts.subsystemCount || 0) || 0);
  const findingCount = Math.max(0, Number(opts.findingCount || 0) || 0);

  let trustBoundaryBoost = 0;
  if (hasTrustBoundary && (corpusInfo.corpusKind === 'code' || corpusInfo.corpusKind === 'mixed')) {
    trustBoundaryBoost = role === 'verifier' ? 10 : 15;
  }

  // Per-shard density boost when an agent's individual shard/slice is heavy
  // (e.g., 128-256+ KiB or 25+ files inside a sharded wave)
  let shardDensityBoost = 0;
  if (isShardedSlice && role !== 'verifier') {
    if (bytes >= 512 * 1024 || fileCount >= 80) {
      shardDensityBoost = 40;
    } else if (bytes >= 200 * 1024 || fileCount >= 40) {
      shardDensityBoost = 25;
    } else if (bytes >= 128 * 1024 || fileCount >= 20) {
      shardDensityBoost = 15;
    }
  }

  // Cross-context boost for multi-subsystem / source->sink chains or large verifier batches
  let crossContextBoost = 0;
  if (chainCount >= 3 || subsystemCount >= 8) {
    crossContextBoost += role === 'verifier' ? 10 : 15;
  }
  if (role === 'verifier' && findingCount >= 10) {
    crossContextBoost += Math.min(35, Math.floor(findingCount / 5) * 10);
  }

  const scaled = roundUpTo5(
    baseTurns * complexityMultiplier + trustBoundaryBoost + shardDensityBoost + crossContextBoost
  );
  const floor = WORK_VOLUME_TIERS.small[role] || 40;
  const recommendedMaxTurns = Math.min(hardMax, Math.max(floor, scaled));

  const reasonParts = [
    `${jobTier.id} job (${formatBytesCompact(totalJobBytes)}, ${totalJobFiles} ${role === 'verifier' && findingCount > 0 ? 'items' : 'files'})`,
  ];
  if (scopeFloorApplied) {
    reasonParts.push(isGreenfield ? 'greenfield build floor' : 'multi-slice build floor');
  }
  if (isShardedSlice) {
    reasonParts.push(`slice=${formatBytesCompact(bytes)}/${fileCount}f`);
  }
  reasonParts.push(
    corpusInfo.corpusKind === 'code'
      ? `code corpus (${complexityMultiplier}x cross-file tracing)`
      : `${corpusInfo.corpusKind} corpus (${complexityMultiplier}x)`
  );
  if (trustBoundaryBoost > 0) reasonParts.push(`+${trustBoundaryBoost} trust-boundary`);
  if (shardDensityBoost > 0) reasonParts.push(`+${shardDensityBoost} dense-slice`);
  if (crossContextBoost > 0) reasonParts.push(`+${crossContextBoost} cross-context`);

  return {
    recommendedMaxTurns,
    tier: jobTier.id,
    jobTier: jobTier.id,
    role,
    corpusKind: corpusInfo.corpusKind,
    codeRatio: corpusInfo.codeRatio,
    complexityMultiplier,
    trustBoundaryBoost,
    shardDensityBoost,
    crossContextBoost,
    scopeFloorApplied,
    bytes,
    fileCount,
    totalJobBytes,
    totalJobFiles,
    hardMax,
    explicitOverride: false,
    rationale: reasonParts.join(' · '),
  };
}

const PROVIDER_BY_HOST = Object.freeze({
  antigravity: {
    provider: 'google',
    billingGuard: '1x-skills-only',
    writerSpawn: 'self',
    verifierSpawn: 'research',
    readOnlyTier: 'built-in research (1x)',
    turnLimits: DEFAULT_AGENT_TURN_LIMITS,
  },
  claude: {
    provider: 'anthropic',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'sonnet/haiku (work-anchored maxTurns=40-500; audit 60-190, worker 80-260, solo 100-320)',
    turnLimits: DEFAULT_AGENT_TURN_LIMITS,
  },
  codex: {
    provider: 'openai',
    billingGuard: 'openai-yaml-no-implicit',
    writerSpawn: 'worker',
    verifierSpawn: 'explorer',
    readOnlyTier: 'task-appropriate model & reasoning effort (read-only sandbox, fork_turns="none", max_depth=1)',
  },
  grok: {
    provider: 'xai',
    billingGuard: 'compat-isolated-bounded-subagents',
    writerSpawn: 'general-purpose',
    verifierSpawn: 'explore',
    readOnlyTier: 'explore/plan on grok-4.6 (max_depth=1)',
  },
  cursor: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  gemini: {
    provider: 'google',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  copilot: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  pi: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  opencode: {
    provider: 'multi',
    billingGuard: 'skills-only-default',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'read-only verifier skill',
  },
  crew: {
    provider: 'multi',
    billingGuard: 'crew-control-plane',
    writerSpawn: 'persona-skill',
    verifierSpawn: 'persona-skill',
    readOnlyTier: 'orchestrator-selected checker tier',
  },
});

const ENV_PROBES = Object.freeze([
  { host: 'crew', vars: ['CREW_APP', 'CREW_ACTIVE_PERSONA'] },
  {
    host: 'antigravity',
    vars: [
      'ANTIGRAVITY_CLI',
      'AGY_SESSION_ID',
      'ANTIGRAVITY_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_AGENT',
      'AGY_CONFIG_DIR',
    ],
  },
  { host: 'claude', vars: ['CLAUDE_PLUGIN_ROOT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'] },
  { host: 'codex', vars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI'] },
  { host: 'grok', vars: ['GROK_SESSION_ID', 'GROK_HOOK_EVENT', 'GROK_WORKSPACE_ROOT', 'GROK_LEADER_SOCKET'] },
  { host: 'cursor', vars: ['CURSOR_PLUGIN_ROOT', 'CURSOR_AGENT', 'CURSOR_TRACE_ID'] },
  { host: 'gemini', vars: ['GEMINI_CLI', 'GEMINI_EXTENSION_DIR'] },
  { host: 'copilot', vars: ['COPILOT_CLI', 'GITHUB_COPILOT_CLI'] },
  { host: 'opencode', vars: ['OPENCODE', 'OPENCODE_SESSION_ID'] },
  { host: 'pi', vars: ['PI_CODING_AGENT', 'OMP_SESSION_ID'] },
]);

function hasNonEmptyEnv(env, name) {
  return env && env[name] !== undefined && String(env[name]).trim() !== '';
}

function normalizeHostOverride(raw, label = 'CREW_HARNESS') {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || val === 'auto') return null;
  if (!VALID_HOSTS.has(val)) {
    throw new Error(`Invalid ${label}: unsupported harness '${val}'`);
  }
  return val;
}

function describeProviderPolicy(host) {
  return PROVIDER_BY_HOST[host] || null;
}

function detectRuntimeHarness(env = process.env, explicitHost = null) {
  const safeEnv = env || process.env;

  if (explicitHost !== null && explicitHost !== undefined && String(explicitHost).trim() !== '') {
    const host = normalizeHostOverride(explicitHost, '--host');
    if (host) {
      return {
        host,
        source: 'explicit',
        ...(describeProviderPolicy(host) || {}),
      };
    }
  }

  if (hasNonEmptyEnv(safeEnv, 'CREW_HARNESS')) {
    const host = normalizeHostOverride(safeEnv.CREW_HARNESS, 'CREW_HARNESS');
    if (host) {
      return {
        host,
        source: 'env:CREW_HARNESS',
        ...(describeProviderPolicy(host) || {}),
      };
    }
  }

  for (const probe of ENV_PROBES) {
    for (const varName of probe.vars) {
      if (hasNonEmptyEnv(safeEnv, varName)) {
        return {
          host: probe.host,
          source: `env:${varName}`,
          ...(describeProviderPolicy(probe.host) || {}),
        };
      }
    }
  }

  return {
    host: null,
    source: 'undetected',
    provider: null,
    billingGuard: null,
    writerSpawn: null,
    verifierSpawn: null,
    readOnlyTier: null,
  };
}

function bundleItemsForHarness(harnessId) {
  return HARNESS_BUNDLE_ITEMS[harnessId] || CORE_BUNDLE_ITEMS;
}

function harnessUsesOpenAiYaml(harnessId) {
  return harnessId === 'codex';
}

module.exports = {
  CORE_BUNDLE_ITEMS,
  STANDALONE_CLI_BUNDLE_ITEMS,
  HARNESS_BUNDLE_ITEMS,
  WORK_VOLUME_TIERS,
  WORK_VOLUME_TIER_LIST,
  CORPUS_TURN_MULTIPLIERS,
  CODE_FILE_EXTENSIONS,
  DATA_FILE_EXTENSIONS,
  DOCUMENT_FILE_EXTENSIONS,
  DEFAULT_AGENT_TURN_LIMITS,
  PROVIDER_BY_HOST,
  classifyCorpusKind,
  classifyWorkVolumeTier,
  computeWorkAnchoredTurnBudget,
  normalizeHostOverride,
  describeProviderPolicy,
  detectRuntimeHarness,
  bundleItemsForHarness,
  harnessUsesOpenAiYaml,
};
