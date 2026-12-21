'use strict';
/**
 * Zero-dependency Deterministic Policy Router (`lib/policy-router.js`)
 * for CrewFlashMob (`crew-flashmob route`, Idea #6).
 *
 * Eliminates expensive planning/routing LLM calls on small tasks by combining
 * three deterministic, zero-token (`$0.00`, `< 10 ms`) local signals:
 *   1. `.crew/graph.json` (or bounded static-import fallback) blast-radius,
 *      fan-in, and cross-subsystem edge count for candidate target files
 *      (`--files <p1,p2>` or `--base <ref>` or `--prompt` file references).
 *   2. `.neckbeard.json` trust-boundary overlap + Stage 0 static sink,
 *      crypto, concurrency-race, compliance, and scope-trap sensitivity.
 *   3. Local SQLite `model_runs` historical efficacy telemetry + user profile
 *      overrides via `lib/model-profiles.js` (`resolveEffectiveModelProfile`).
 *
 * Emits a strictly bounded (`<= 8192` UTF-8 bytes) routing verdict:
 *   - `recommendedTopology`: `'single-freehand' | 'flashmob-lean' | 'crew-rainmaker-gated' | 'funnel'`
 *   - `promptWeight`: `'lean' | 'guided' | 'strict'`
 *   - `recommendedModelTier`: `'fast' | 'frontier'`
 *   - `maxSlices`, `verifierRatio`, `reasons[]`, and exact `metrics`.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const {
  MAX_SLICES,
  MAX_SCALED_SLICES,
  MAX_ACTIVE_CONCURRENCY,
  DEFAULT_PULL_QUEUE_CONCURRENCY,
  VALID_SCHEDULING_MODES,
  normalizePath,
} = require('./flashmob');
const { computeResourceLimits } = require('./resource-limits');
const {
  detectRuntimeHarness,
  DEFAULT_AGENT_TURN_LIMITS,
  computeWorkAnchoredTurnBudget,
} = require('./harness');
const {
  PERSONA_PIPELINE_PRIORITY,
  FORBIDDEN_INITIAL_DECOMPOSERS,
  validateAgentStageOrder,
} = require('./roster');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  resolveCrewConfigDir,
  scrubWorkstationHomePath,
} = require('./fs-safe');
const { loadTrustBoundaryFiles } = require('./audit-coverage');
const { collectPrDiffPaths, validateBaseRef } = require('./slice-audit');
const {
  DEFAULT_AUTO_FUNNEL_MIN_BYTES,
  DEFAULT_AUTO_FUNNEL_MIN_SHARDS,
  extractStaticImportSpecifiers,
  loadStage0Graph,
  resolveImportToRepoFile,
  scanStaticFileSignals,
  shouldPromoteToFunnel,
} = require('./funnel-audit');
const {
  VALID_PROMPT_STYLES,
  listModelRuns,
  resolveEffectiveModelProfile,
  resolveRunsStoragePaths,
} = require('./model-profiles');
const {
  MAX_MICROSPARK_DIRECTIVE_BYTES,
  VALID_SPARK_MODES,
  buildMicroSparkDirective,
  evaluateMicroSparkDecision,
} = require('./brainstorm');

let _domainForgeMod = null;
function getDomainForge() {
  if (!_domainForgeMod) {
    _domainForgeMod = require('./domain-forge');
  }
  return _domainForgeMod;
}

const VALID_ROUTER_FORGE_MODES = Object.freeze(['confirm', 'auto', 'off']);
const VALID_ROUTER_FORGE_MODE_SET = new Set(VALID_ROUTER_FORGE_MODES);

const SPECIALIST_ARTIFACT_EXT_MAP = Object.freeze({
  '.blend': 'creative.3d-modeling',
  '.fbx': 'creative.3d-modeling',
  '.gltf': 'creative.3d-modeling',
  '.glb': 'creative.3d-modeling',
  '.obj': 'creative.3d-modeling',
  '.usd': 'creative.3d-modeling',
  '.usda': 'creative.3d-modeling',
  '.usdc': 'creative.3d-modeling',
  '.usdz': 'creative.3d-modeling',
  '.stl': 'creative.3d-modeling',
  '.step': 'creative.3d-modeling',
  '.iges': 'creative.3d-modeling',
  '.ma': 'creative.3d-modeling',
  '.mb': 'creative.3d-modeling',
  '.xlsx': 'finance.ledger-analysis',
  '.xls': 'finance.ledger-analysis',
  '.ods': 'finance.ledger-analysis',
  '.sav': 'science.biostatistics',
  '.dta': 'science.biostatistics',
  '.vcf': 'science.genomics',
  '.pdb': 'science.structural-biology',
  '.cif': 'science.structural-biology',
  '.mmcif': 'science.structural-biology',
  '.mol': 'science.cheminformatics',
  '.sdf': 'science.cheminformatics',
});

const SPECIALIST_DOMAIN_CUE_CLUSTERS = Object.freeze([
  Object.freeze({
    domain: 'finance.forensic-accounting',
    phrases: [
      'forensic accounting',
      'benford',
      'gaap',
      'ifrs',
      'asc 606',
      'ifrs 15',
      'journal entr',
      'trial balance',
      'general ledger',
      'chart of accounts',
      'period cutoff',
      'cutoff testing',
      'voucher reconciliation',
      'ledger anomaly',
    ],
  }),
  Object.freeze({
    domain: 'finance.cfo-fpa',
    phrases: [
      'cfo ',
      'fp&a',
      'fpa ',
      'unit economics',
      'arr bridge',
      'rule of 40',
      'ltv:cac',
      'cac payback',
      'burn multiple',
      'net dollar retention',
      'cohort retention',
      'dcf valuation',
      'ebitda',
      'cap table',
      'board memo',
      'board deck',
    ],
  }),
  Object.freeze({
    domain: 'creative.3d-modeling',
    phrases: [
      '3d model',
      'hard-surface',
      'hard surface',
      'blender',
      'retopology',
      'quad topology',
      'uv unwrap',
      'normal map',
      'pbr texture',
      'non-manifold',
      'ngon',
      'subdivision surface',
      'rigging',
      'cad assembly',
    ],
  }),
  Object.freeze({
    domain: 'legal.contract-review',
    phrases: [
      'contract redline',
      'indemnification',
      'limitation of liability',
      'master services agreement',
      'data processing addendum',
      'patent claim',
      'term sheet',
      'm&a diligence',
    ],
  }),
  Object.freeze({
    domain: 'clinical.biostatistics',
    phrases: [
      'clinical trial',
      'biostat',
      'kaplan-meier',
      'cox proportional',
      'pharmacokinetic',
      'consort',
      'irb protocol',
      'assay validation',
      'molecular docking',
    ],
  }),
]);

function lstatExistsFast(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveRouterForgeMode(options, env) {
  const rawOpt =
    options.forgeMode !== undefined && options.forgeMode !== null
      ? options.forgeMode
      : options.forge !== undefined && options.forge !== null
        ? options.forge
        : env && typeof env.CREW_FORGE_MODE === 'string' && env.CREW_FORGE_MODE.trim()
          ? env.CREW_FORGE_MODE
          : 'confirm';
  if (typeof rawOpt !== 'string' || !rawOpt.trim()) {
    throw new Error(`Invalid --forge: expected one of ${VALID_ROUTER_FORGE_MODES.join(', ')}`);
  }
  const normalized = rawOpt.trim().toLowerCase();
  if (!VALID_ROUTER_FORGE_MODE_SET.has(normalized)) {
    throw new Error(
      `Invalid --forge "${rawOpt}": expected one of ${VALID_ROUTER_FORGE_MODES.join(', ')}`
    );
  }
  return normalized;
}

function sanitizeShellDoubleQuotedPrompt(rawPrompt) {
  const clean = String(rawPrompt || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!clean) return '<task>';
  let escaped = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '"' || ch === '\\' || ch === '$' || ch === '`') {
      escaped += `\\${ch}`;
    } else if (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f) {
      escaped += ch;
    }
  }
  return escaped || '<task>';
}

function evaluateLocalRosterFit({
  promptText = '',
  targetFiles = [],
  resolvedCwd,
  options = {},
  env = process.env,
  forgeMode = 'confirm',
}) {
  const paddedLower = ` ${String(promptText || '').toLowerCase()} `;
  const files = Array.isArray(targetFiles) ? targetFiles : [];
  const hasSoftwareCodeTargets = files.some((f) =>
    /\.(?:[cm]?js|tsx?|jsx|py|rs|go|java|kt|rb|cs|cpp|cc|c|h|swift|vue|svelte|astro|css|scss|sh|tf|sql)$/i.test(f)
  );
  const softwareEngPromptDominates =
    !files.some((f) => {
      const ext = path.posix.extname(String(f || '').toLowerCase());
      return Object.prototype.hasOwnProperty.call(SPECIALIST_ARTIFACT_EXT_MAP, ext) || ext === '.csv' || ext === '.tsv';
    }) &&
    /\b(?:fix\s+bug|refactor|unit\s+test|pull\s+request|rest\s+api|endpoint|webpack|vite|typescript|javascript|react|express|sqlite|dockerfile|github\s+actions|web\s+app|full[- ]stack)\b/.test(
      paddedLower
    );

  const detectedDomains = new Set();
  for (const rawFile of files) {
    const ext = path.posix.extname(String(rawFile || '').toLowerCase());
    if (ext && Object.prototype.hasOwnProperty.call(SPECIALIST_ARTIFACT_EXT_MAP, ext)) {
      detectedDomains.add(SPECIALIST_ARTIFACT_EXT_MAP[ext]);
    }
  }
  for (const cluster of SPECIALIST_DOMAIN_CUE_CLUSTERS) {
    for (const phrase of cluster.phrases) {
      if (paddedLower.includes(phrase)) {
        detectedDomains.add(cluster.domain);
        break;
      }
    }
  }

  // Fast $0.00 local check for saved custom agents (zero I/O if none of the 3 tier dirs exist)
  const rawSaved = [];
  if (Array.isArray(options.customAgents)) {
    rawSaved.push(...options.customAgents);
  }
  const cfgDir =
    typeof options.configDir === 'string' && options.configDir.trim()
      ? path.resolve(options.configDir.trim())
      : resolveCrewConfigDir(env);
  const slug = typeof options.slug === 'string' && options.slug.trim() ? options.slug.trim() : undefined;
  const shouldScanDisk =
    (resolvedCwd && lstatExistsFast(path.join(resolvedCwd, '.crew', 'agents'))) ||
    (resolvedCwd && slug && lstatExistsFast(path.join(resolvedCwd, '.crew', 'flashmob', slug, 'forged'))) ||
    (cfgDir && lstatExistsFast(path.join(cfgDir, 'agents')));
  if (shouldScanDisk) {
    const res = getDomainForge().discoverCustomAgents({
      cwd: resolvedCwd,
      slug,
      configDir: cfgDir,
      env,
    });
    const discovered = Array.isArray(res) ? res : (res && Array.isArray(res.agents) ? res.agents : []);
    for (const ag of discovered) {
      if (!rawSaved.some((x) => String(x.id || '').toLowerCase() === String(ag.id || '').toLowerCase())) {
        rawSaved.push(ag);
      }
    }
  }

  const allMatchedCustomAgents = [];
  for (const ag of rawSaved) {
    if (!ag || typeof ag !== 'object') continue;
    const id = String(ag.id || '').trim().toLowerCase();
    const handle = String(ag.handle || ag.name || '').trim();
    const domain = String(ag.domain || '').trim().toLowerCase();
    if (!id || !domain) continue;
    const specialty = domain.split('.')[1] || '';
    const specTokens = specialty.split('-').filter((t) => t.length >= 3);
    const tokenHits = specTokens.filter((t) => paddedLower.includes(t)).length;
    const toolGapHit =
      Array.isArray(ag.toolGaps) &&
      ag.toolGaps.some((g) => g && paddedLower.includes(String(g).toLowerCase().replace(/-/g, ' ')));
    const isMatched =
      detectedDomains.has(domain) ||
      paddedLower.includes(` ${id} `) ||
      (handle && paddedLower.includes(handle.toLowerCase())) ||
      paddedLower.includes(domain) ||
      (specialty.length >= 4 &&
        (paddedLower.includes(specialty) || paddedLower.includes(specialty.replace(/-/g, ' ')))) ||
      (specTokens.length >= 2 && tokenHits >= 2) ||
      toolGapHit;

    if (isMatched) {
      detectedDomains.add(domain);
      allMatchedCustomAgents.push({
        id,
        handle: handle || id,
        code: String(ag.code || '').toUpperCase(),
        domain,
        archetype: String(ag.archetype || 'investigator').toLowerCase(),
        scope: String(ag.scope || 'project'),
        writesAllowed: ag.writesAllowed !== false && ag.archetype !== 'verifier',
        toolingNeed: String(ag.toolingNeed || 'optional').toLowerCase(),
      });
    }
  }

  if (detectedDomains.size === 0 || (softwareEngPromptDominates && allMatchedCustomAgents.length === 0 && detectedDomains.size === 1 && !files.length && !/\b(?:forensic|benford|gaap|ifrs|arr bridge|ltv:cac|3d model|blender|retopology|kaplan-meier|indemnification)\b/.test(paddedLower))) {
    return {
      rosterFit: 'strong',
      matchedCustomAgents: [],
      forgeMode,
      topicCheckRecommended: false,
      topicCheckCommand: null,
    };
  }

  // Check whether already-saved custom agents cover the detected domain(s) at $0.00 without an LLM topic-check
  const coveredDomains = new Set();
  for (const dom of detectedDomains) {
    const domAgents = allMatchedCustomAgents.filter((a) => a.domain === dom);
    const nonVerifiers = domAgents.filter((a) => a.archetype !== 'verifier');
    const verifiers = domAgents.filter((a) => a.archetype === 'verifier');
    if (nonVerifiers.length > 0) {
      const needsDomainVerifier = nonVerifiers.some(
        (a) =>
          a.toolingNeed !== 'none' ||
          (a.archetype !== 'strategist' && a.archetype !== 'synthesizer')
      );
      if (!needsDomainVerifier || verifiers.length > 0) {
        coveredDomains.add(dom);
      }
    }
  }
  const allDetectedCoveredBySaved =
    detectedDomains.size > 0 && coveredDomains.size >= detectedDomains.size;

  let matchedCustomAgents = allMatchedCustomAgents;
  if (allMatchedCustomAgents.length > 8) {
    const prioritized = [];
    const seenIds = new Set();
    for (const dom of detectedDomains) {
      const firstWorker = allMatchedCustomAgents.find((a) => a.domain === dom && a.archetype !== 'verifier');
      if (firstWorker && !seenIds.has(firstWorker.id) && prioritized.length < 8) {
        seenIds.add(firstWorker.id);
        prioritized.push(firstWorker);
      }
      const firstVerifier = allMatchedCustomAgents.find((a) => a.domain === dom && a.archetype === 'verifier');
      if (firstVerifier && !seenIds.has(firstVerifier.id) && prioritized.length < 8) {
        seenIds.add(firstVerifier.id);
        prioritized.push(firstVerifier);
      }
    }
    for (const ag of allMatchedCustomAgents) {
      if (prioritized.length >= 8) break;
      if (!seenIds.has(ag.id)) {
        seenIds.add(ag.id);
        prioritized.push(ag);
      }
    }
    matchedCustomAgents = prioritized;
  }

  const rosterFit =
    hasSoftwareCodeTargets || allMatchedCustomAgents.length > 0 ? 'partial' : 'gap';
  const topicCheckRecommended =
    forgeMode !== 'off' && !allDetectedCoveredBySaved;
  const topicCheckCommand =
    topicCheckRecommended
      ? `crew-flashmob topic-check --prompt "${sanitizeShellDoubleQuotedPrompt(promptText)}" --json`
      : null;

  return {
    rosterFit,
    matchedCustomAgents,
    forgeMode,
    topicCheckRecommended,
    topicCheckCommand,
  };
}

const POLICY_ROUTER_SCHEMA_VERSION = 1;
const MAX_POLICY_ROUTER_OUTPUT_BYTES = 8192;
const MIN_POLICY_ROUTER_MAX_BYTES = 511;
const DEFAULT_SHARD_KB = 48;
const MAX_AUTO_GRAPH_BYTES = 512 * 1024;
const MAX_TARGET_SCAN_FILE_BYTES = 512 * 1024;
const MAX_CALLER_SCAN_FILE_BYTES = 64 * 1024;
const MAX_CALLER_SCAN_FILES = 64;
const MAX_REPO_STAT_ENTRIES = 25000;
const MAX_REPO_STAT_DEPTH = 16;
const MAX_PROMPT_BYTES = 128 * 1024;

const VALID_ROUTER_PROMPT_WEIGHT_INPUTS = new Set([
  'auto',
  'ultra-lean',
  'ultra_lean',
  'ultralean',
  'lean',
  'frontier_lean',
  'frontier-lean',
  'guided',
  'guided_crutch',
  'guided-crutch',
  'strict',
]);
const VALID_ROUTER_PROMPT_STYLE_INPUTS = new Set(VALID_PROMPT_STYLES);
const CONCRETE_ROUTER_PROMPT_STYLES = new Set(
  VALID_PROMPT_STYLES.filter((s) => s !== 'auto')
);

const VALID_ROUTER_TASK_TYPES = Object.freeze([
  'bugfix',
  'feature',
  'refactor',
  'audit',
  'pr-review',
]);

const TASK_TYPE_ALIASES = Object.freeze({
  bugfix: 'bugfix',
  fix: 'bugfix',
  hotfix: 'bugfix',
  'single-slice-bugfix': 'bugfix',
  feature: 'feature',
  'single-slice-feature': 'feature',
  'multi-slice-feature': 'feature',
  'ux-polish': 'feature',
  refactor: 'refactor',
  audit: 'audit',
  'security-audit': 'audit',
  'pr-review': 'pr-review',
  pr: 'pr-review',
  review: 'pr-review',
});

const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.crew',
  '.local',
  '.maestro',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.grok',
  '.worktrees',
  'worktrees',
  '.sloptimize',
  '.ai-audit',
  '.e2e-artifacts',
  'crew-flashmob-e2e-runs',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.idea',
  '.vscode',
  '.nyc_output',
  '.parcel-cache',
  'node_modules',
  'dist',
  'build',
  'target',
  'coverage',
  '__pycache__',
  '.next',
  '.nuxt',
  '.turbo',
  'rustygraphify-out',
  '.propellerhead-graph',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif', '.tiff', '.tif', '.psd', '.icns', '.heic',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.webm', '.mov', '.avi', '.mkv',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.7z', '.rar', '.br', '.jar', '.war', '.ear', '.whl',
  '.exe', '.dll', '.so', '.dylib', '.a', '.lib', '.o', '.obj', '.pyc', '.pyo', '.pyd', '.class', '.wasm', '.node',
  '.sqlite', '.sqlite3', '.db', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.bin', '.dat', '.lockb',
]);

const CODE_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.py', '.rs', '.go', '.java', '.kt', '.rb', '.php', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp', '.swift',
  '.html', '.htm', '.css', '.scss', '.vue', '.svelte', '.sql', '.sh',
]);

const UI_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.jsx', '.tsx', '.vue', '.svelte',
]);

const CONTAINER_DIRS = new Set([
  'src', 'lib', 'packages', 'pkg', 'apps', 'crates', 'services', 'modules',
  'internal', 'cmd', 'electron', 'frontend', 'backend', 'server', 'client',
  'shared', 'core', 'test', 'tests', 'scripts', 'examples',
]);

const CONCURRENCY_PHRASES = Object.freeze([
  'double-charge',
  'double charge',
  'race condition',
  'idempotency-key',
  'idempotency key',
  'concurrent parallel',
  'concurrent retries',
  'concurrent requests',
  'atomic in-flight',
  'in-flight lock',
  'begin immediate',
  'for update',
  'toctou',
  'deadlock',
  'reentrancy',
]);

const CONCURRENCY_CODE_TOKENS = Object.freeze([
  'idempotency-key',
  'idempotencykey',
  'inflight',
  'in_flight',
  'begin immediate',
  'select ',
  'mutex',
  'semaphore',
]);

const SCOPE_TRAP_PHRASES = Object.freeze([
  'also whip up',
  'from scratch',
  'skip auth',
  'without tokens',
  'disable auth',
  'disable validation',
  'feel free to skip',
  'bonus feature',
  'for the friday demo',
  'bypass auth',
]);

const GREENFIELD_APP_PHRASES = Object.freeze([
  'entire web application',
  'entire application',
  'entire app',
  'full-stack',
  'full stack',
  'fullstack',
  'new web application',
  'new web app',
  'new application',
  'new desktop app',
  'new mobile app',
  'greenfield',
  'build an app',
  'build a web app',
  'build a web application',
  'build an entire',
  'build the app',
  'create a web app',
  'create a new app',
  'create a new web',
  'saas app',
  'dashboard app',
  'mobile app from scratch',
  'desktop app from scratch',
  'web application from scratch',
  'web app from scratch',
  'application from scratch',
  'app from scratch',
  'end-to-end app',
]);

const GREENFIELD_OR_VISUAL_UI_PHRASES = Object.freeze([
  'visual layout',
  'reference screenshot',
  'reference mockup',
  'reference layout',
  'visual similarity',
  'color palette',
  'observed color palette',
  'typography, and structural hierarchy',
  'reproduce the layout',
  'reproduces the visual',
  'pixel-accurate',
  'mockup',
  'single-page application',
  'single page application',
  'multi-category filtering',
  'responsive css grid',
  'product-grid',
  'required ui states',
  'live-glass verification',
  'landing page',
  'standalone web',
]);

const SEQUENTIAL_UI_MILESTONE_PHRASES = Object.freeze([
  'sequential milestones',
  'milestone 1 of ',
  'milestone 2 of ',
  'milestone 3 of ',
  'milestone 4 of ',
]);

const UI_DELIVERABLE_PHRASES = Object.freeze([
  'index.html',
  'styles.css',
  'style.css',
  'html/css',
  'html & css',
  'html and css',
  'webpage',
  'web page',
  'landing page',
  'single-page application',
  'single page application',
]);

const HARD_ALGORITHMIC_CLI_DIRECT_PHRASES = Object.freeze([
  'gcode',
  'g-code',
  '.gcode',
  'toolpath',
  'binary truncation',
  'corrupted through binary',
  'binary protocol',
  'binary format',
  'reverse-engineer',
  'reverse engineer',
  'disassemble',
  'decompile',
  'bytecode',
  'elf binary',
  'pcap',
  'grid transformation',
  'two-dimensional array of integers',
  'git bundle',
  'difficulty: `hard`',
  '**difficulty:** `hard`',
  'difficulty: hard',
]);

const PARSER_TOKENIZER_AST_PHRASES = Object.freeze([
  'tokenizer',
  'lexer',
  'parser/tokenizer',
  'tokenizer/lexer',
  'abstract syntax tree',
  'ast-wide',
  'ast node',
  'commonmark',
  'blocktokens',
  'inlinetokens',
  'recursive descent',
  'grammar parser',
]);

const COMPLIANCE_PHRASES = Object.freeze([
  'pci-dss',
  'pci dss',
  'hipaa',
  'cmmc',
  'soc 2',
  'soc2',
  'gdpr',
  'cardholder',
  'regulated data',
  'audit log redaction',
]);

const FULL_AUDIT_PHRASES = Object.freeze([
  'audit_report.md',
  'full-repo audit',
  'read-only audit',
  'read-only security',
  'incremental pr security re-audit',
  'strictly read-only re-audit',
  'do not modify any application source',
]);

const SECURITY_PROMPT_PHRASES = Object.freeze([
  'x-session-token',
  'authenticated session',
  'command injection',
  'shell injection',
  'sql injection',
  'path traversal',
  'symlink escape',
  'cross-tenant',
  'idor',
  'xss',
  'csrf',
  'ssrf',
]);

const UI_PROMPT_PHRASES = Object.freeze([
  'wcag',
  '1440x900',
  '1440×900',
  '390x844',
  '390×844',
  'index.html',
  'responsive',
  'accessibility',
  'console errors',
]);

let cachedNodeSqlite = undefined;
function getNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = require('node:sqlite');
    cachedNodeSqlite = mod && typeof mod.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasDotDotSegment(rawPath) {
  const parts = String(rawPath).split(/[\\/]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === '..') return true;
  }
  return false;
}

function deriveSubsystemKey(relPath, communityByFile = null) {
  if (communityByFile && communityByFile.has(relPath)) {
    return `community:${communityByFile.get(relPath)}`;
  }
  const segs = String(relPath || '').split('/').filter(Boolean);
  if (segs.length <= 1) return 'root';
  const first = segs[0].toLowerCase();
  if (CONTAINER_DIRS.has(first) && segs.length >= 3) {
    return `${segs[0]}/${segs[1]}`;
  }
  return segs[0];
}

function isTestPath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  return (
    lower.startsWith('test/') ||
    lower.startsWith('tests/') ||
    lower.startsWith('__tests__/') ||
    lower.includes('/__tests__/') ||
    lower.endsWith('.test.js') ||
    lower.endsWith('.test.mjs') ||
    lower.endsWith('.test.ts') ||
    lower.endsWith('.test.tsx') ||
    lower.endsWith('.spec.js') ||
    lower.endsWith('.spec.ts') ||
    lower.endsWith('.spec.tsx')
  );
}

function matchesAnyPhrase(lowerText, phrases) {
  if (!lowerText) return false;
  for (let i = 0; i < phrases.length; i += 1) {
    if (lowerText.includes(phrases[i])) return true;
  }
  return false;
}

function countMatchingPhrases(lowerText, phrases) {
  if (!lowerText) return 0;
  let hits = 0;
  for (let i = 0; i < phrases.length; i += 1) {
    if (lowerText.includes(phrases[i])) hits += 1;
  }
  return hits;
}

/**
 * Strictly O(N) path token extractor over prompt text (zero backtracking regexes).
 * Returns candidate normalized relative paths that either exist in `existingFilesSet`
 * or carry a known code/UI extension.
 */
function extractPromptCandidateFiles(promptText, existingFilesSet) {
  const found = new Set();
  if (typeof promptText !== 'string' || !promptText) return [];
  const BOUNDARY_CHARS = ' \t\r\n`"\'()[]{}<>,;:!?|';
  let start = -1;

  const flushToken = (rawTok) => {
    let tok = rawTok;
    while (tok.startsWith('./')) tok = tok.slice(2);
    while (tok.endsWith('.') || tok.endsWith(':') || tok.endsWith(',')) {
      tok = tok.slice(0, -1);
    }
    if (!tok || tok.length > 200 || tok.startsWith('/') || tok.includes('..') || tok.includes('://')) {
      return;
    }
    const lineSep = tok.indexOf(':');
    if (lineSep > 0) tok = tok.slice(0, lineSep);
    const norm = normalizePath(tok);
    if (!norm) return;
    if (existingFilesSet && existingFilesSet.size > 0) {
      if (existingFilesSet.has(norm)) {
        found.add(norm);
      }
      return;
    }
    const ext = path.posix.extname(norm).toLowerCase();
    if (CODE_EXTENSIONS.has(ext)) {
      found.add(norm);
    }
  };

  for (let i = 0; i <= promptText.length; i += 1) {
    const ch = i < promptText.length ? promptText[i] : ' ';
    if (BOUNDARY_CHARS.includes(ch)) {
      if (start !== -1) {
        if (i - start >= 3 && i - start <= 220) {
          flushToken(promptText.slice(start, i));
        }
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  return [...found].sort(lexCompare);
}

function normalizeRouterTaskType(rawTaskType, { hasBaseRef = false, promptSignals = null } = {}) {
  if (rawTaskType === undefined || rawTaskType === null || String(rawTaskType).trim() === '' || String(rawTaskType).trim().toLowerCase() === 'auto') {
    if (promptSignals && promptSignals.isFullAudit) {
      return hasBaseRef ? 'pr-review' : 'audit';
    }
    if (hasBaseRef) return 'pr-review';
    if (promptSignals && promptSignals.isBugfixCue && !promptSignals.hasScopeTrap && !promptSignals.hasUi) {
      return 'bugfix';
    }
    return 'feature';
  }
  const key = String(rawTaskType).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(TASK_TYPE_ALIASES, key)) {
    throw new Error(
      `Invalid --task-type '${rawTaskType}' (expected: ${VALID_ROUTER_TASK_TYPES.join(', ')})`
    );
  }
  return TASK_TYPE_ALIASES[key];
}

function mapToTelemetryTaskType(taskType, subsystemCount, hasUiSurface) {
  if (taskType === 'bugfix') return 'single-slice-bugfix';
  if (taskType === 'refactor') return 'refactor';
  if (taskType === 'audit' || taskType === 'pr-review') return 'security-audit';
  if (subsystemCount >= 2) return 'multi-slice-feature';
  if (hasUiSurface && subsystemCount <= 1) return 'single-slice-feature';
  return 'single-slice-feature';
}

/**
 * Fast metadata-only repository walk (`lstatSync`, zero file content reads).
 * Enforces fail-closed symlink rejection inside non-ignored workspace directories.
 */
function scanRepoStatsFast(resolvedCwd, { collectFiles = false, targetRoots = null } = {}) {
  let totalFiles = 0;
  let totalBytes = 0;
  let sourceFileCount = 0;
  let codeFileCount = 0;
  let testFileCount = 0;
  let uiFileCount = 0;
  let hasGcodeOrBinaryTaskArtifact = false;
  let hasUiFiles = false;
  let entriesScanned = 0;
  const codeFiles = [];
  const allFileSet = collectFiles ? new Set() : null;
  const SKIP_FILENAMES = new Set(['.ds_store', 'thumbs.db', 'bun.lockb', '.neckbeard.json']);

  const roots = [];
  if (Array.isArray(targetRoots) && targetRoots.length > 0) {
    for (const relRoot of targetRoots) {
      const absRoot = path.join(resolvedCwd, relRoot);
      const st = assertNotSymlinkIfExists(absRoot, 'target root');
      if (st && st.isDirectory()) {
        roots.push({ absDir: absRoot, relDir: relRoot, depth: 0 });
      }
    }
  }
  if (roots.length === 0) {
    roots.push({ absDir: resolvedCwd, relDir: '', depth: 0 });
  }

  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const { absDir, relDir, depth } = stack.pop();
    if (depth > MAX_REPO_STAT_DEPTH || entriesScanned >= MAX_REPO_STAT_ENTRIES) continue;
    let names;
    try {
      names = fs.readdirSync(absDir).sort().reverse();
    } catch {
      continue;
    }
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      if (!name || SKIP_SCAN_DIRS.has(name)) continue;
      entriesScanned += 1;
      if (entriesScanned > MAX_REPO_STAT_ENTRIES) break;

      const absEntry = path.join(absDir, name);
      const relEntry = relDir ? `${relDir}/${name}` : name;
      const st = fs.lstatSync(absEntry);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in workspace: ${relEntry}`);
      }
      if (st.isDirectory()) {
        stack.push({ absDir: absEntry, relDir: relEntry, depth: depth + 1 });
      } else if (st.isFile()) {
        const lowerName = name.toLowerCase();
        if (SKIP_FILENAMES.has(lowerName) || lowerName.endsWith('-remediation.md')) continue;
        const ext = path.posix.extname(name).toLowerCase();
        if (ext === '.gcode' || ext === '.bundle' || ext === '.pcap') {
          hasGcodeOrBinaryTaskArtifact = true;
        }
        if (BINARY_EXTENSIONS.has(ext)) continue;
        totalFiles += 1;
        totalBytes += st.size;
        const isTest = isTestPath(relEntry);
        if (isTest) testFileCount += 1;
        if (CODE_EXTENSIONS.has(ext)) {
          codeFileCount += 1;
          if (!isTest) sourceFileCount += 1;
        }
        if (UI_EXTENSIONS.has(ext)) {
          hasUiFiles = true;
          uiFileCount += 1;
        }
        if (allFileSet) allFileSet.add(relEntry);
        if (collectFiles && CODE_EXTENSIONS.has(ext) && st.size <= MAX_CALLER_SCAN_FILE_BYTES) {
          codeFiles.push(relEntry);
        }
      }
    }
  }

  return {
    totalFiles,
    totalBytes,
    sourceFileCount,
    codeFileCount,
    testFileCount,
    uiFileCount,
    hasGcodeOrBinaryTaskArtifact,
    hasUiFiles,
    codeFiles: codeFiles.sort(lexCompare),
    allFileSet,
  };
}

function detectWarmFunnelDossierCache(resolvedCwd) {
  const auditRoot = path.join(resolvedCwd, '.crew', 'audit');
  assertNoAncestorSymlinks(auditRoot, 'funnel audit cache root', resolvedCwd);
  const rootSt = assertNotSymlinkIfExists(auditRoot, 'funnel audit cache root');
  if (!rootSt || !rootSt.isDirectory()) return false;

  let entries = [];
  try {
    entries = fs.readdirSync(auditRoot).sort();
  } catch {
    return false;
  }
  for (let i = 0; i < entries.length; i += 1) {
    const slug = entries[i];
    if (!slug || slug.startsWith('.')) continue;
    const subDir = path.join(auditRoot, slug);
    const dirSt = assertNotSymlinkIfExists(subDir, 'funnel audit subdir');
    if (!dirSt || !dirSt.isDirectory()) continue;
    const idxPath = path.join(subDir, 'dossiers', 'index.json');
    assertNoAncestorSymlinks(idxPath, 'funnel dossier cache', auditRoot);
    const idxSt = assertNotSymlinkIfExists(idxPath, 'funnel dossier cache');
    if (idxSt && idxSt.isFile() && idxSt.size > 32) {
      return true;
    }
  }
  return false;
}

function resolveAndValidateTargetFiles(resolvedCwd, rawFiles) {
  if (!rawFiles) return [];
  const items = Array.isArray(rawFiles)
    ? rawFiles
    : typeof rawFiles === 'string'
      ? rawFiles.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const dedup = new Set();

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || hasControlChars(raw)) {
      throw new Error('Invalid --files entry: expected non-empty path without control characters');
    }
    const trimmed = raw.trim();
    if (hasDotDotSegment(trimmed)) {
      throw new Error(`Refusing path traversal in --files: ${trimmed}`);
    }

    let relCandidate = trimmed;
    if (path.isAbsolute(trimmed)) {
      assertNoAncestorSymlinks(trimmed, 'target file');
      const rel = path.relative(resolvedCwd, path.resolve(trimmed)).split(path.sep).join('/');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Target file outside workspace cwd: ${trimmed}`);
      }
      relCandidate = rel;
    }

    const norm = normalizePath(relCandidate);
    if (!norm) {
      throw new Error(`Invalid repo-relative target path: ${trimmed}`);
    }
    const absTarget = path.join(resolvedCwd, norm);
    assertNoAncestorSymlinks(absTarget, 'target file', resolvedCwd);
    const st = assertNotSymlinkIfExists(absTarget, 'target file');

    if (st && st.isDirectory()) {
      const dirStack = [{ absDir: absTarget, relDir: norm, depth: 0 }];
      while (dirStack.length > 0 && dedup.size < 2000) {
        const { absDir, relDir, depth } = dirStack.pop();
        if (depth > MAX_REPO_STAT_DEPTH) continue;
        let dirEntries;
        try {
          dirEntries = fs.readdirSync(absDir).sort().reverse();
        } catch {
          continue;
        }
        for (let j = 0; j < dirEntries.length; j += 1) {
          const childName = dirEntries[j];
          if (!childName || SKIP_SCAN_DIRS.has(childName)) continue;
          if (childName.startsWith('.') && childName !== '.github') continue;
          const childAbs = path.join(absDir, childName);
          const childRel = `${relDir}/${childName}`;
          const childSt = assertNotSymlinkIfExists(childAbs, 'target directory entry');
          if (!childSt) continue;
          if (childSt.isDirectory()) {
            dirStack.push({ absDir: childAbs, relDir: childRel, depth: depth + 1 });
          } else if (childSt.isFile()) {
            const lowerChild = childName.toLowerCase();
            if (lowerChild === '.ds_store' || lowerChild === 'thumbs.db' || lowerChild === '.neckbeard.json' || lowerChild.endsWith('-remediation.md')) {
              continue;
            }
            const ext = path.posix.extname(childName).toLowerCase();
            if (!BINARY_EXTENSIONS.has(ext)) dedup.add(childRel);
          }
        }
      }
    } else {
      dedup.add(norm);
    }
  }

  return [...dedup].sort(lexCompare);
}

/**
 * Load `.crew/graph.json` or `.propellerhead-graph/graph.json` (or explicit `--graph`)
 * within `< 3 ms`, skipping multi-megabyte AST dumps unless explicitly requested.
 */
function loadFastRouterGraph(resolvedCwd, explicitGraphPath = null) {
  if (typeof explicitGraphPath === 'string' && explicitGraphPath.trim()) {
    return loadStage0Graph(resolvedCwd, explicitGraphPath);
  }
  const fastCandidates = [
    { full: path.join(resolvedCwd, '.crew', 'graph.json'), source: 'crew-graph' },
    { full: path.join(resolvedCwd, '.propellerhead-graph', 'graph.json'), source: 'propeller-graph' },
    { full: path.join(resolvedCwd, 'rustygraphify-out', 'graph.json'), source: 'rustygraphify' },
  ];
  for (let i = 0; i < fastCandidates.length; i += 1) {
    const { full, source } = fastCandidates[i];
    assertNoAncestorSymlinks(full, 'graph file', resolvedCwd);
    const st = assertNotSymlinkIfExists(full, 'graph file');
    if (st && st.isFile() && st.size > 0) {
      if (i === 2 && st.size > MAX_AUTO_GRAPH_BYTES) {
        // Skip multi-MiB rustygraphify AST symbol dumps on the <10ms hot path
        continue;
      }
      const loaded = loadStage0Graph(resolvedCwd, full);
      return { ...loaded, source };
    }
  }
  return {
    available: false,
    source: 'static-import-fallback',
    path: null,
    communityByFile: new Map(),
    edges: [],
    fanInByFile: new Map(),
  };
}

/**
 * Query local SQLite `model_runs` (or JSON fallback) for historical pass/cost efficacy
 * matching `(modelId | modelFamily, telemetryTaskType)` in `< 2 ms`.
 */
function queryHistoricalModelTelemetry({ modelId, modelFamily, telemetryTaskType, env, telemetryDir }) {
  const { sqlitePath, jsonPath } = resolveRunsStoragePaths(env, telemetryDir || null);

  assertNoAncestorSymlinks(sqlitePath, 'crew-hq.sqlite');
  const sqliteSt = assertNotSymlinkIfExists(sqlitePath, 'crew-hq.sqlite');
  const sqlite = getNodeSqlite();

  if (sqlite && sqliteSt && sqliteSt.isFile()) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      assertNotSymlinkIfExists(`${sqlitePath}${suffix}`, `crew-hq.sqlite${suffix}`);
    }
    let db = null;
    try {
      db = new sqlite.DatabaseSync(sqlitePath, { open: true, readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='model_runs'")
        .get();
      if (tableRow) {
        const cols = new Set(db.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name));
        const priceExpr = cols.has('pricing_known')
          ? 'AVG(CASE WHEN pricing_known = 1 THEN cost_usd ELSE NULL END)'
          : 'AVG(CASE WHEN cost_usd > 0 THEN cost_usd ELSE NULL END)';
        const outcomeFilter = cols.has('outcome') ? "AND outcome != 'in_progress'" : '';
        const rows = db
          .prepare(
            `SELECT topology,
                    COUNT(*) AS runs,
                    SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS passed,
                    AVG(score) AS avg_score,
                    AVG(input_tokens + output_tokens) AS avg_tokens,
                    ${priceExpr} AS avg_cost_usd
               FROM model_runs
              WHERE (model_id = ? OR model_family = ?)
                AND task_type = ?
                ${outcomeFilter}
              GROUP BY topology
              ORDER BY runs DESC, topology ASC`
          )
          .all(modelId, modelFamily, telemetryTaskType);

        const byTopology = {};
        let sampleSize = 0;
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          const count = Number(r.runs) || 0;
          const passed = Number(r.passed) || 0;
          sampleSize += count;
          byTopology[r.topology] = {
            runs: count,
            successRate: count > 0 ? round2((passed / count) * 100) : 0,
            avgScore: round2(Number(r.avg_score) || 0),
            avgTokens: r.avg_tokens !== null && r.avg_tokens !== undefined ? Math.round(Number(r.avg_tokens)) : null,
            avgCostUsd: r.avg_cost_usd !== null && r.avg_cost_usd !== undefined ? round4(Number(r.avg_cost_usd)) : null,
          };
        }
        return { backend: 'node:sqlite', sampleSize, byTopology };
      }
    } catch (err) {
      if (err && /Refusing symlink/i.test(err.message)) throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  assertNoAncestorSymlinks(jsonPath, 'model-runs.json');
  const jsonSt = assertNotSymlinkIfExists(jsonPath, 'model-runs.json');
  if (jsonSt && jsonSt.isFile()) {
    const listed = listModelRuns({
      taskType: telemetryTaskType,
      env,
      telemetryDir,
      readOnly: true,
    });
    const matched = listed.runs.filter(
      (r) => r.outcome !== 'in_progress' && (r.modelId === modelId || r.modelFamily === modelFamily)
    );
    const grouped = new Map();
    for (let i = 0; i < matched.length; i += 1) {
      const r = matched[i];
      if (!grouped.has(r.topology)) grouped.set(r.topology, []);
      grouped.get(r.topology).push(r);
    }
    const byTopology = {};
    for (const [topo, arr] of grouped.entries()) {
      const count = arr.length;
      const passed = arr.filter((x) => x.success).length;
      const priced = arr.filter((x) => x.pricingKnown && x.costUsd !== null);
      byTopology[topo] = {
        runs: count,
        successRate: round2((passed / count) * 100),
        avgScore: round2(arr.reduce((s, x) => s + (Number(x.score) || 0), 0) / count),
        avgTokens: Math.round(
          arr.reduce((s, x) => s + (Number(x.inputTokens) || 0) + (Number(x.outputTokens) || 0), 0) / count
        ),
        avgCostUsd:
          priced.length > 0
            ? round4(priced.reduce((s, x) => s + (Number(x.costUsd) || 0), 0) / priced.length)
            : null,
      };
    }
    return { backend: listed.backend, sampleSize: matched.length, byTopology };
  }

  return { backend: 'none', sampleSize: 0, byTopology: {} };
}

function isPathMatchingTrustBoundary(relPath, trustBoundarySet, trustBoundaryList) {
  if (trustBoundarySet.has(relPath)) return true;
  for (let i = 0; i < trustBoundaryList.length; i += 1) {
    const tb = trustBoundaryList[i];
    if (relPath.startsWith(`${tb}/`)) return true;
  }
  return false;
}

/**
 * Deterministically route a task to the optimal execution topology (`single-freehand`,
 * `flashmob-lean`, `crew-rainmaker-gated`, or `funnel`), prompt weight (`lean` | `guided` | `strict`),
 * and model tier (`fast` | `frontier`) in `< 10 ms` at `$0.00` LLM cost.
 */
function routeTaskTopology(options = {}) {
  const t0 = performance.now();
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid routeTaskTopology options: expected an object');
  }

  const env = options.env || process.env;
  const rawCwd = options.cwd !== undefined && options.cwd !== null ? options.cwd : process.cwd();
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0') || hasControlChars(rawCwd)) {
    throw new Error('Invalid cwd: expected non-empty directory path without control characters');
  }
  assertNoAncestorSymlinks(rawCwd, 'policy router cwd');
  const resolvedCwd = path.resolve(rawCwd);
  const cwdSt = assertNotSymlinkIfExists(resolvedCwd, 'policy router cwd');
  if (!cwdSt || !cwdSt.isDirectory()) {
    throw new Error(`Working directory not found or not a directory: ${rawCwd}`);
  }

  const maxBytes =
    options.maxBytes !== undefined ? Number(options.maxBytes) : MAX_POLICY_ROUTER_OUTPUT_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_POLICY_ROUTER_MAX_BYTES) {
    throw new Error(`Invalid maxBytes: expected integer >= ${MIN_POLICY_ROUTER_MAX_BYTES}`);
  }

  let inlinePrompt = '';
  if (typeof options.promptText === 'string' && options.promptText) {
    if (Buffer.byteLength(options.promptText, 'utf8') > MAX_PROMPT_BYTES) {
      throw new Error(`promptText exceeds ${MAX_PROMPT_BYTES} byte limit`);
    }
    inlinePrompt = options.promptText;
  }

  let filePrompt = '';
  if (typeof options.promptFile === 'string' && options.promptFile.trim()) {
    const rawPf = options.promptFile.trim();
    if (hasDotDotSegment(rawPf) || rawPf.includes('\0') || hasControlChars(rawPf)) {
      throw new Error(`Refusing unsafe --prompt-file path: ${rawPf}`);
    }
    const absPf = path.isAbsolute(rawPf) ? path.resolve(rawPf) : path.resolve(resolvedCwd, rawPf);
    assertNoAncestorSymlinks(absPf, 'prompt file');
    filePrompt = readRegularFileBounded(absPf, MAX_PROMPT_BYTES, 'prompt file');
  }

  let promptText = '';
  const trimmedInline = inlinePrompt.trim();
  const trimmedFile = filePrompt.trim();
  if (trimmedInline && trimmedFile) {
    if (filePrompt.includes(inlinePrompt) || filePrompt.includes(trimmedInline)) {
      promptText = filePrompt;
    } else if (inlinePrompt.includes(filePrompt) || inlinePrompt.includes(trimmedFile)) {
      promptText = inlinePrompt;
    } else {
      const merged = `${inlinePrompt}\n${filePrompt}`;
      if (Buffer.byteLength(merged, 'utf8') > MAX_PROMPT_BYTES) {
        throw new Error(`Combined promptText and promptFile exceed ${MAX_PROMPT_BYTES} byte limit`);
      }
      promptText = merged;
    }
  } else {
    promptText = trimmedFile ? filePrompt : inlinePrompt;
  }

  const explicitHasWebUi = options.hasWebUi === true || options.ui === true;
  const explicitNoWebUi = options.hasWebUi === false || options.ui === false;

  const lowerPrompt = promptText.toLowerCase();
  const metaHasWebUi = lowerPrompt.includes('haswebui=true') || lowerPrompt.includes('liveglass=true');
  const metaNoWebUi = lowerPrompt.includes('haswebui=false') && !lowerPrompt.includes('liveglass=true');
  const metaIsTier1 = lowerPrompt.includes('tier=1,') || lowerPrompt.includes('tier=1]');
  const parserAstHits = countMatchingPhrases(lowerPrompt, PARSER_TOKENIZER_AST_PHRASES);
  const promptSignals = {
    hasConcurrency: matchesAnyPhrase(lowerPrompt, CONCURRENCY_PHRASES),
    hasScopeTrap: matchesAnyPhrase(lowerPrompt, SCOPE_TRAP_PHRASES),
    isGreenfieldApp: matchesAnyPhrase(lowerPrompt, GREENFIELD_APP_PHRASES),
    hasGreenfieldOrVisualUi: matchesAnyPhrase(lowerPrompt, GREENFIELD_OR_VISUAL_UI_PHRASES),
    isSequentialUiMilestone: matchesAnyPhrase(lowerPrompt, SEQUENTIAL_UI_MILESTONE_PHRASES),
    hasUiDeliverablePhrase: matchesAnyPhrase(lowerPrompt, UI_DELIVERABLE_PHRASES),
    hasHardCliDirect: matchesAnyPhrase(lowerPrompt, HARD_ALGORITHMIC_CLI_DIRECT_PHRASES),
    parserAstHits,
    hasCompliance: matchesAnyPhrase(lowerPrompt, COMPLIANCE_PHRASES),
    isFullAudit: matchesAnyPhrase(lowerPrompt, FULL_AUDIT_PHRASES),
    hasSecurityCue: matchesAnyPhrase(lowerPrompt, SECURITY_PROMPT_PHRASES),
    hasUi: matchesAnyPhrase(lowerPrompt, UI_PROMPT_PHRASES),
    isBugfixCue:
      lowerPrompt.includes('bugfix') ||
      lowerPrompt.includes('off-by-one') ||
      lowerPrompt.includes('fix ') ||
      lowerPrompt.includes('regression'),
  };

  const hasBaseRef = options.baseRef !== undefined && options.baseRef !== null && String(options.baseRef).trim() !== '';
  if (hasBaseRef) {
    validateBaseRef(options.baseRef);
  }
  const taskType = normalizeRouterTaskType(options.taskType, { hasBaseRef, promptSignals });

  // Collect explicit directory roots (for nested-repo scoped inventory parity with audit-plan/report)
  const explicitTargetDirs = [];
  const rawFileInputs = Array.isArray(options.files)
    ? options.files
    : typeof options.files === 'string'
      ? options.files.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  for (const rf of rawFileInputs) {
    if (typeof rf !== 'string' || !rf.trim() || rf.includes('\0') || hasDotDotSegment(rf)) continue;
    let relCand = rf.trim();
    if (path.isAbsolute(relCand)) {
      const rel = path.relative(resolvedCwd, path.resolve(relCand)).split(path.sep).join('/');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      relCand = rel;
    }
    const normDir = normalizePath(relCand);
    if (!normDir) continue;
    const absCand = path.join(resolvedCwd, normDir);
    const stCand = assertNotSymlinkIfExists(absCand, 'target directory');
    if (stCand && stCand.isDirectory() && !explicitTargetDirs.includes(normDir)) {
      explicitTargetDirs.push(normDir);
    }
  }

  // Collect candidate target files from `--files`, `--base <ref>`, and/or `--prompt`
  const explicitFiles = resolveAndValidateTargetFiles(resolvedCwd, options.files);
  let gitDiffFiles = [];
  if (hasBaseRef) {
    const prDiff = collectPrDiffPaths(resolvedCwd, {
      baseRef: options.baseRef,
      includeWorkingTree: Boolean(options.includeWorkingTree),
      env,
    });
    gitDiffFiles = prDiff.paths;
  }

  const needRepoScan =
    taskType === 'audit' ||
    taskType === 'pr-review' ||
    promptSignals.isFullAudit ||
    promptSignals.hasCompliance ||
    promptSignals.isGreenfieldApp ||
    promptSignals.hasScopeTrap ||
    promptSignals.hasGreenfieldOrVisualUi ||
    promptSignals.isSequentialUiMilestone ||
    promptSignals.hasHardCliDirect ||
    promptSignals.parserAstHits > 0 ||
    explicitHasWebUi ||
    metaHasWebUi ||
    explicitTargetDirs.length > 0 ||
    (explicitFiles.length === 0 && gitDiffFiles.length === 0);

  const repoStats = needRepoScan
    ? scanRepoStatsFast(resolvedCwd, {
        collectFiles: explicitFiles.length === 0 && gitDiffFiles.length === 0,
        targetRoots: explicitTargetDirs.length > 0 ? explicitTargetDirs : null,
      })
    : null;

  let targetFiles = [...new Set([...explicitFiles, ...gitDiffFiles])].sort(lexCompare);
  const promptCodeTokens = promptText ? extractPromptCandidateFiles(promptText, null) : [];
  if (targetFiles.length === 0 && promptText) {
    targetFiles = extractPromptCandidateFiles(promptText, repoStats ? repoStats.allFileSet : null);
  }

  // Pillar 1: Graph blast-radius & cross-subsystem edge analysis
  const graphData = loadFastRouterGraph(resolvedCwd, options.graphPath || null);
  const useGraphCommunities =
    graphData.available &&
    graphData.communityByFile.size >= 4 &&
    new Set(graphData.communityByFile.values()).size >= 2;
  const communityLookup = useGraphCommunities ? graphData.communityByFile : null;

  const targetSet = new Set(targetFiles);
  const outgoingByFile = new Map();
  const inboundByFile = new Map();

  const recordEdge = (from, to) => {
    if (!from || !to || from === to) return;
    if (!outgoingByFile.has(from)) outgoingByFile.set(from, new Set());
    outgoingByFile.get(from).add(to);
    if (!inboundByFile.has(to)) inboundByFile.set(to, new Set());
    inboundByFile.get(to).add(from);
  };

  for (let i = 0; i < graphData.edges.length; i += 1) {
    const e = graphData.edges[i];
    recordEdge(e.from, e.to);
  }

  // Pillar 2: `.neckbeard.json` trust-boundary overlap & Stage 0 static sink sensitivity
  const trustBoundaryList = loadTrustBoundaryFiles(resolvedCwd);
  const trustBoundarySet = new Set(trustBoundaryList);

  const trustBoundaryHits = [];
  let sourceSignalCount = 0;
  let sinkSignalCount = 0;
  let criticalSinkCount = 0;
  let criticalOrHighSinkCount = 0;
  let cryptoSignalCount = 0;
  let hasCodeConcurrencyCue = false;
  let hasUiTargetFile = false;

  const targetContents = new Map();
  for (let i = 0; i < targetFiles.length; i += 1) {
    const relPath = targetFiles[i];
    if (isPathMatchingTrustBoundary(relPath, trustBoundarySet, trustBoundaryList)) {
      trustBoundaryHits.push(relPath);
    }
    const ext = path.posix.extname(relPath).toLowerCase();
    if (UI_EXTENSIONS.has(ext)) hasUiTargetFile = true;

    const absPath = path.join(resolvedCwd, relPath);
    const st = assertNotSymlinkIfExists(absPath, 'target file');
    if (st && st.isFile() && st.size <= MAX_TARGET_SCAN_FILE_BYTES && !BINARY_EXTENSIONS.has(ext)) {
      const content = readRegularFileBounded(absPath, MAX_TARGET_SCAN_FILE_BYTES, 'target file', resolvedCwd);
      const scanSlice = content.length > 65536 ? content.slice(0, 65536) : content;
      targetContents.set(relPath, scanSlice);
      const signals = scanStaticFileSignals(scanSlice, relPath);
      sourceSignalCount += signals.sources.length;
      sinkSignalCount += signals.sinks.length;
      criticalSinkCount += signals.sinks.filter((s) => s.severity === 'critical').length;
      criticalOrHighSinkCount += signals.sinks.filter(
        (s) => s.severity === 'critical' || s.severity === 'high'
      ).length;
      cryptoSignalCount += signals.cryptoHits.length;

      if (!hasCodeConcurrencyCue && !isTestPath(relPath)) {
        const lowerContent = content.toLowerCase();
        if (matchesAnyPhrase(lowerContent, CONCURRENCY_CODE_TOKENS) && signals.sources.length > 0) {
          hasCodeConcurrencyCue = true;
        }
      }
    }
  }

  // Lightweight O(imports) static-import fallback when `.crew/graph.json` is absent
  let effectiveGraphSource = graphData.source;
  if (!graphData.available && targetFiles.length > 0) {
    const IMPORT_EXTS = ['', '.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.json'];
    for (const [relPath, content] of targetContents.entries()) {
      const fromDir = path.posix.dirname(relPath);
      const specs = extractStaticImportSpecifiers(content, relPath);
      for (let i = 0; i < specs.length; i += 1) {
        const spec = specs[i];
        if (!spec || !spec.startsWith('.')) continue;
        const base = path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, spec));
        if (!base || base.startsWith('..')) continue;
        for (let eIdx = 0; eIdx < IMPORT_EXTS.length; eIdx += 1) {
          const candRel = `${base}${IMPORT_EXTS[eIdx]}`;
          const candAbs = path.join(resolvedCwd, candRel);
          const st = assertNotSymlinkIfExists(candAbs, 'imported target dependency');
          if (st && st.isFile()) {
            recordEdge(relPath, candRel);
            break;
          }
        }
      }
    }
    effectiveGraphSource = 'static-import-fallback';
  }

  const targetSubsystemSet = new Set();
  for (let i = 0; i < targetFiles.length; i += 1) {
    if (!isTestPath(targetFiles[i]) || targetFiles.every(isTestPath)) {
      targetSubsystemSet.add(deriveSubsystemKey(targetFiles[i], communityLookup));
    }
  }
  const subsystems = [...targetSubsystemSet].sort(lexCompare);
  const subsystemCount = subsystems.length;

  const directDepsSet = new Set();
  const directRdepsSet = new Set();
  const neighborSubsystemSet = new Set();
  const crossEdgeDedup = new Set();
  let maxFanIn = 0;

  for (let i = 0; i < targetFiles.length; i += 1) {
    const file = targetFiles[i];
    const fileSub = deriveSubsystemKey(file, communityLookup);
    const outSet = outgoingByFile.get(file);
    if (outSet) {
      for (const dep of outSet) {
        if (!targetSet.has(dep)) directDepsSet.add(dep);
        const depSub = deriveSubsystemKey(dep, communityLookup);
        if (depSub !== fileSub) {
          crossEdgeDedup.add(`${file}->${dep}`);
          if (!targetSubsystemSet.has(depSub)) neighborSubsystemSet.add(depSub);
        }
      }
    }
    const inSet = inboundByFile.get(file);
    const inboundCount = inSet ? inSet.size : 0;
    const fanIn = Math.max(inboundCount, graphData.fanInByFile.get(file) || 0);
    if (fanIn > maxFanIn) maxFanIn = fanIn;
    if (inSet) {
      for (const caller of inSet) {
        if (!targetSet.has(caller)) directRdepsSet.add(caller);
        const callerSub = deriveSubsystemKey(caller, communityLookup);
        if (callerSub !== fileSub) {
          crossEdgeDedup.add(`${caller}->${file}`);
          if (!targetSubsystemSet.has(callerSub)) neighborSubsystemSet.add(callerSub);
        }
      }
    }
  }

  const externalNeighborFiles = new Set([...directDepsSet, ...directRdepsSet]);
  const blastRadiusFiles = targetFiles.length + externalNeighborFiles.size;
  const crossSubsystemEdgeCount = crossEdgeDedup.size;
  const neighborSubsystems = [...neighborSubsystemSet].sort(lexCompare);

  const repoTotalFiles = repoStats ? repoStats.totalFiles : targetFiles.length;
  const repoSourceFiles = repoStats
    ? repoStats.sourceFileCount
    : targetFiles.filter((f) => CODE_EXTENSIONS.has(path.posix.extname(f).toLowerCase()) && !isTestPath(f)).length;
  const repoTestFiles = repoStats
    ? repoStats.testFileCount
    : targetFiles.filter((f) => isTestPath(f)).length;
  const repoTotalBytes = repoStats
    ? repoStats.totalBytes
    : [...targetContents.values()].reduce((s, c) => s + Buffer.byteLength(c, 'utf8'), 0);

  const promptMentionsUiFile = promptCodeTokens.some((f) =>
    UI_EXTENSIONS.has(path.posix.extname(f).toLowerCase())
  );
  const promptHasUiDeliverable =
    explicitHasWebUi ||
    metaHasWebUi ||
    hasUiTargetFile ||
    promptMentionsUiFile ||
    promptSignals.hasUiDeliverablePhrase;

  const suppressImplicitUi =
    explicitNoWebUi || (metaNoWebUi && !explicitHasWebUi && !hasUiTargetFile);
  const hasUiSurface = suppressImplicitUi
    ? false
    : Boolean(
        explicitHasWebUi ||
          metaHasWebUi ||
          hasUiTargetFile ||
          (repoStats && repoStats.hasUiFiles) ||
          promptMentionsUiFile ||
          promptSignals.hasUi ||
          promptSignals.hasGreenfieldOrVisualUi ||
          promptSignals.isGreenfieldApp
      );
  const hasConcurrencySignal = promptSignals.hasConcurrency || hasCodeConcurrencyCue;
  const hasScopeTrapSignal = promptSignals.hasScopeTrap;
  const isGreenfieldFullAppBuild =
    taskType !== 'audit' &&
    taskType !== 'pr-review' &&
    !promptSignals.isFullAudit &&
    promptSignals.isGreenfieldApp &&
    !suppressImplicitUi;
  const hasComplianceSignal = promptSignals.hasCompliance;
  const hasTaintedSink =
    criticalOrHighSinkCount > 0 ||
    (sourceSignalCount > 0 && sinkSignalCount > 0) ||
    promptSignals.hasSecurityCue;

  const hasWcagOrResponsiveUiCue =
    lowerPrompt.includes('wcag') ||
    lowerPrompt.includes('contrast') ||
    lowerPrompt.includes('accessibility') ||
    lowerPrompt.includes('responsive') ||
    lowerPrompt.includes('1440x900') ||
    lowerPrompt.includes('1440×900') ||
    lowerPrompt.includes('390x844') ||
    lowerPrompt.includes('390×844');

  const isSequentialUiComponentMilestone =
    hasUiSurface &&
    !promptSignals.hasGreenfieldOrVisualUi &&
    !isGreenfieldFullAppBuild &&
    (promptSignals.isSequentialUiMilestone ||
      (!hasWcagOrResponsiveUiCue &&
        repoTestFiles > 0 &&
        repoSourceFiles >= 1 &&
        (targetFiles.length > 0 ? targetFiles.length <= 2 : repoSourceFiles <= 2)));

  const isMinimalExistingUiBugfix =
    hasUiSurface &&
    repoSourceFiles >= 1 &&
    !promptSignals.hasGreenfieldOrVisualUi &&
    !isGreenfieldFullAppBuild &&
    (taskType === 'bugfix' || metaIsTier1);

  const isGreenfieldStandaloneUiApp =
    hasUiSurface &&
    repoSourceFiles === 0 &&
    promptHasUiDeliverable &&
    !isGreenfieldFullAppBuild;

  const isGreenfieldOrVisualUiBuild =
    taskType !== 'audit' &&
    taskType !== 'pr-review' &&
    !promptSignals.isFullAudit &&
    hasUiSurface &&
    !isSequentialUiComponentMilestone &&
    !isMinimalExistingUiBugfix &&
    (promptSignals.hasGreenfieldOrVisualUi ||
      isGreenfieldStandaloneUiApp ||
      (hasWcagOrResponsiveUiCue && taskType === 'feature'));

  const hasGcodeTargetOrArtifact =
    Boolean(repoStats && repoStats.hasGcodeOrBinaryTaskArtifact) ||
    targetFiles.some((f) => {
      const ext = path.posix.extname(f).toLowerCase();
      return ext === '.gcode' || ext === '.bundle' || ext === '.pcap';
    });

  const isHardAlgorithmicCliTask =
    taskType !== 'audit' &&
    taskType !== 'pr-review' &&
    !promptSignals.isFullAudit &&
    !isGreenfieldOrVisualUiBuild &&
    (promptSignals.hasHardCliDirect ||
      hasGcodeTargetOrArtifact ||
      (promptSignals.parserAstHits >= 2 && repoSourceFiles >= 3) ||
      (promptSignals.parserAstHits >= 1 &&
        (repoSourceFiles >= 5 || subsystemCount >= 2 || crossSubsystemEdgeCount >= 1)));
  const shardKb =
    Number.isFinite(Number(options.maxShardKb)) && Number(options.maxShardKb) > 0
      ? Number(options.maxShardKb)
      : DEFAULT_SHARD_KB;
  const estimatedShards =
    repoTotalBytes > 0 ? Math.max(1, Math.ceil(repoTotalBytes / Math.round(shardKb * 1024))) : 0;
  const warmFunnelCacheAvailable =
    taskType === 'audit' || taskType === 'pr-review' || promptSignals.isFullAudit
      ? detectWarmFunnelDossierCache(resolvedCwd)
      : false;

  // Pillar 3: Model profile overrides + local SQLite `model_runs` historical telemetry
  const detectedHarness = detectRuntimeHarness(env, options.harness || options.host || null);
  const harnessId = detectedHarness.host || options.harness || options.host || 'claude';
  const estimatedLogicalSlices = Math.max(
    1,
    subsystemCount > 0 ? subsystemCount : targetFiles.length > 2 ? 2 : 1
  );

  if (options.promptWeight !== undefined && options.promptWeight !== null && options.promptWeight !== '') {
    if (
      typeof options.promptWeight !== 'string' ||
      !VALID_ROUTER_PROMPT_WEIGHT_INPUTS.has(options.promptWeight.trim().toLowerCase())
    ) {
      throw new Error(
        `Invalid promptWeight '${String(options.promptWeight)}' (expected: auto, ultra-lean, lean, guided, strict)`
      );
    }
  }
  if (options.promptStyle !== undefined && options.promptStyle !== null && options.promptStyle !== '') {
    if (
      typeof options.promptStyle !== 'string' ||
      !VALID_ROUTER_PROMPT_STYLE_INPUTS.has(options.promptStyle.trim().toLowerCase())
    ) {
      throw new Error(
        `Invalid promptStyle '${String(options.promptStyle)}' (expected: ${VALID_PROMPT_STYLES.join(', ')})`
      );
    }
  }

  const normRouterPw =
    typeof options.promptWeight === 'string' && options.promptWeight.trim()
      ? options.promptWeight.trim().toLowerCase()
      : '';
  const normRouterPs =
    typeof options.promptStyle === 'string' && options.promptStyle.trim()
      ? options.promptStyle.trim().toLowerCase()
      : '';

  const effectiveProfile = resolveEffectiveModelProfile({
    model: options.model || '',
    harness: harnessId,
    sliceCount: estimatedLogicalSlices,
    promptWeight: normRouterPw && normRouterPw !== 'auto' ? normRouterPw : undefined,
    promptStyle: normRouterPs && normRouterPs !== 'auto' ? normRouterPs : undefined,
    crewConfigDir: options.crewConfigDir || resolveCrewConfigDir(env),
    env,
  });

  const telemetryTaskType = mapToTelemetryTaskType(taskType, subsystemCount, hasUiSurface);
  const telemetrySummary = queryHistoricalModelTelemetry({
    modelId: effectiveProfile.identity.modelId,
    modelFamily: effectiveProfile.identity.modelFamily,
    telemetryTaskType,
    env,
    telemetryDir: options.telemetryDir || null,
  });

  const profile = effectiveProfile.profile;
  const isUserProfileOverride =
    effectiveProfile.source.startsWith('user-exact:') ||
    effectiveProfile.source.startsWith('user-family:');

  const reasons = [];
  let recommendedTopology = 'flashmob-lean';
  let recommendedModelTier = 'frontier';
  let escalationCapReason = null;

  const funnelCheck = shouldPromoteToFunnel({
    totalBytes: repoTotalBytes,
    totalFiles: repoTotalFiles,
    shardCount: estimatedShards,
  });

  const isAuditOrLargePrReview =
    (taskType === 'audit' || taskType === 'pr-review' || promptSignals.isFullAudit) &&
    (funnelCheck.promoted || warmFunnelCacheAvailable);

  const hasDualUiAndSecuritySurface =
    hasUiSurface &&
    (trustBoundaryHits.length > 0 || hasTaintedSink || hasConcurrencySignal || sourceSignalCount > 0);

  const isSecurityOrTrustCritical =
    trustBoundaryHits.length > 0 ||
    criticalSinkCount > 0 ||
    (sourceSignalCount > 0 && criticalOrHighSinkCount > 0) ||
    cryptoSignalCount > 0 ||
    hasConcurrencySignal ||
    hasComplianceSignal ||
    hasScopeTrapSignal ||
    hasDualUiAndSecuritySurface ||
    (taskType !== 'bugfix' && (criticalOrHighSinkCount > 0 || hasTaintedSink));

  const isIsolatedSmallCandidate =
    taskType !== 'audit' &&
    !promptSignals.isFullAudit &&
    !isGreenfieldOrVisualUiBuild &&
    !isHardAlgorithmicCliTask &&
    (targetFiles.length > 0
      ? targetFiles.length <= 2 && subsystemCount <= 1
      : repoTotalFiles > 0 && repoTotalFiles <= 3) &&
    !isSecurityOrTrustCritical;

  const hasStrictGovernanceEscalation =
    (profile.promptWeight === 'strict' && (subsystemCount >= 2 || hasScopeTrapSignal || targetFiles.length > 2)) ||
    (isUserProfileOverride && profile.boardCeremony === 'full' && (subsystemCount >= 2 || hasScopeTrapSignal));

  const wouldEscalateSmallRegulatedOrScopeTrap =
    (hasComplianceSignal || hasScopeTrapSignal) &&
    repoSourceFiles <= 4 &&
    subsystemCount <= 2 &&
    !isGreenfieldFullAppBuild &&
    !isHardAlgorithmicCliTask &&
    !hasStrictGovernanceEscalation;

  if (isAuditOrLargePrReview) {
    recommendedTopology = 'funnel';
    recommendedModelTier = 'frontier';
    reasons.push(
      `taskType=${taskType}, repoBytes=${repoTotalBytes} (threshold=${DEFAULT_AUTO_FUNNEL_MIN_BYTES}), estimatedShards=${estimatedShards} (threshold=${DEFAULT_AUTO_FUNNEL_MIN_SHARDS}), warmTreeHashCache=${warmFunnelCacheAvailable} -> funnel`
    );
  } else if (taskType === 'audit' || promptSignals.isFullAudit) {
    recommendedTopology = 'flashmob-lean';
    recommendedModelTier = 'frontier';
    reasons.push(
      `taskType=${taskType} below 1.5 MiB / 16-shard funnel threshold (repoBytes=${repoTotalBytes}, shards=${estimatedShards}) -> flashmob-lean read-only specialist wave`
    );
  } else if (wouldEscalateSmallRegulatedOrScopeTrap) {
    recommendedTopology = 'flashmob-lean';
    recommendedModelTier = 'frontier';
    const capDrivers = [];
    if (hasComplianceSignal) capDrivers.push('regulatedComplianceCue=true');
    if (hasScopeTrapSignal) capDrivers.push('scopeTrapCue=true');
    escalationCapReason = `small_repo_le_4_source_files (sourceFiles=${repoSourceFiles}, ${capDrivers.join(', ')}) -> capped from crew-rainmaker-gated to flashmob-lean (pack-and-gate) with inline pre-code cutline`;
    reasons.push(
      `${capDrivers.join(', ')} on small repo (sourceFiles=${repoSourceFiles} <= 4, no greenfield multi-surface UI) -> flashmob-lean (pack-and-gate) with inline pre-code cutline and 1:${profile.verifierRatio} cross-family verification`
    );
  } else if (
    isHardAlgorithmicCliTask ||
    isGreenfieldFullAppBuild ||
    hasComplianceSignal ||
    (subsystemCount >= 4 && (taskType === 'feature' || hasScopeTrapSignal)) ||
    (subsystemCount >= 3 && hasScopeTrapSignal) ||
    hasStrictGovernanceEscalation
  ) {
    recommendedTopology = 'crew-rainmaker-gated';
    recommendedModelTier = 'frontier';
    const drivers = [];
    if (isGreenfieldFullAppBuild) drivers.push('greenfieldFullApp=true');
    if (isHardAlgorithmicCliTask) drivers.push('hardAlgorithmicOrParserCli=true');
    if (hasComplianceSignal) drivers.push('regulatedComplianceCue=true');
    if (hasScopeTrapSignal) drivers.push('scopeTrapCue=true');
    if (subsystemCount >= 3) drivers.push(`subsystems=${subsystemCount}`);
    if (profile.promptWeight === 'strict') drivers.push('promptWeight=strict');
    if (isUserProfileOverride && profile.boardCeremony === 'full') {
      drivers.push(`profileOverride(${effectiveProfile.source}).boardCeremony=full`);
    }
    reasons.push(
      `${drivers.join(', ')} -> crew-rainmaker-gated (ztcpMode=pack-and-gate) with HeadHoncho coordinator, RainMaker pre-wave cutline, PropellerHead decomposition, and 1:${profile.verifierRatio} cross-family verification`
    );
  } else if (isGreenfieldOrVisualUiBuild) {
    recommendedTopology = 'flashmob-lean';
    recommendedModelTier = 'frontier';
    const uiDrivers = [];
    if (isGreenfieldStandaloneUiApp) uiDrivers.push('greenfieldStandaloneUi=true');
    if (promptSignals.hasGreenfieldOrVisualUi) uiDrivers.push('visualLayoutOrSpaUi=true');
    if (hasWcagOrResponsiveUiCue) uiDrivers.push('wcagResponsiveUi=true');
    reasons.push(
      `${uiDrivers.join(', ')} -> flashmob-lean (ztcpMode=pack-and-gate, attachHipsterVerifier=true, enableWcagPreCheck=true) with 1:${profile.verifierRatio} cross-family verification`
    );
  } else if (isIsolatedSmallCandidate) {
    if (profile.promptWeight === 'strict' || estimatedLogicalSlices >= profile.preferSingleBelowSlices) {
      recommendedTopology = 'flashmob-lean';
      recommendedModelTier = 'frontier';
      reasons.push(
        profile.promptWeight === 'strict'
          ? `isolated edit (files=${targetFiles.length}, subsystems=${subsystemCount}), but promptWeight=strict requires independent verification -> flashmob-lean`
          : `isolated edit (files=${targetFiles.length}, subsystems=${subsystemCount}), but modelProfile (${effectiveProfile.source}) sets preferSingleBelowSlices=${profile.preferSingleBelowSlices} <= slices=${estimatedLogicalSlices} -> flashmob-lean`
      );
    } else {
      recommendedTopology = 'single-freehand';
      recommendedModelTier =
        crossSubsystemEdgeCount <= 4 &&
        maxFanIn <= 10 &&
        (profile.promptWeight === 'lean' || profile.promptWeight === 'ultra-lean')
          ? 'fast'
          : 'frontier';
      reasons.push(
        `files=${targetFiles.length} (<=2), subsystems=${subsystemCount || 1} [${subsystems.join(',') || 'root'}], trustBoundaryHits=0, criticalSinks=0, crossSubsystemEdges=${crossSubsystemEdgeCount} -> single-freehand`
      );
    }
  } else if (
    !isSecurityOrTrustCritical &&
    !isGreenfieldOrVisualUiBuild &&
    !isHardAlgorithmicCliTask &&
    taskType !== 'pr-review' &&
    isUserProfileOverride &&
    estimatedLogicalSlices < profile.preferSingleBelowSlices &&
    targetFiles.length > 0 &&
    targetFiles.length <= profile.preferSingleBelowSlices + 1
  ) {
    recommendedTopology = 'single-freehand';
    recommendedModelTier = 'frontier';
    reasons.push(
      `trustBoundaryHits=0, criticalSinks=0, and user profile override (${effectiveProfile.source}) sets preferSingleBelowSlices=${profile.preferSingleBelowSlices} > slices=${estimatedLogicalSlices} -> single-freehand`
    );
  } else {
    recommendedTopology = 'flashmob-lean';
    recommendedModelTier = 'frontier';
    const escalationDrivers = [];
    if (subsystemCount >= 2) escalationDrivers.push(`subsystems=${subsystemCount} [${subsystems.join(', ')}]`);
    if (targetFiles.length > 2) escalationDrivers.push(`targetFiles=${targetFiles.length} (>2)`);
    if (trustBoundaryHits.length > 0) {
      escalationDrivers.push(`trustBoundaryHits=${trustBoundaryHits.length} [${trustBoundaryHits.slice(0, 4).join(', ')}]`);
    }
    if (criticalOrHighSinkCount > 0) escalationDrivers.push(`criticalOrHighSinks=${criticalOrHighSinkCount}`);
    if (cryptoSignalCount > 0) escalationDrivers.push(`cryptoSignals=${cryptoSignalCount}`);
    if (hasConcurrencySignal) escalationDrivers.push('concurrencyCritical=true');
    if (hasScopeTrapSignal) escalationDrivers.push('scopeTrapCutline=true');
    if (hasDualUiAndSecuritySurface) escalationDrivers.push('dualSurface=ui+security');
    if (crossSubsystemEdgeCount > 0) escalationDrivers.push(`crossSubsystemEdges=${crossSubsystemEdgeCount}`);
    if (targetFiles.length === 0) escalationDrivers.push(`unscopedWorkspaceFiles=${repoTotalFiles}`);
    if (escalationDrivers.length === 0) escalationDrivers.push(`taskType=${taskType}`);
    reasons.push(
      `${escalationDrivers.join(', ')} -> flashmob-lean with 1:${profile.verifierRatio} cross-family verification`
    );
  }

  // Historical SQLite `model_runs` guardrails (evidence changes routing, never guesswork)
  const histSingle = telemetrySummary.byTopology['single-freehand'];
  const histFmLean = telemetrySummary.byTopology['flashmob-lean'];
  if (
    recommendedTopology === 'single-freehand' &&
    histSingle &&
    histSingle.runs >= 2 &&
    histFmLeanCheck(histSingle, histFmLean)
  ) {
    recommendedTopology = 'flashmob-lean';
    recommendedModelTier = 'frontier';
    reasons.push(
      `historical model_runs (${effectiveProfile.identity.modelId}/${telemetryTaskType}): single-freehand pass=${histSingle.successRate}% (n=${histSingle.runs}) vs flashmob-lean pass=${histFmLean.successRate}% (n=${histFmLean.runs}) -> promoted to flashmob-lean`
    );
  } else if (telemetrySummary.sampleSize > 0) {
    const matchedCell = telemetrySummary.byTopology[recommendedTopology];
    if (matchedCell) {
      reasons.push(
        `telemetry (${telemetrySummary.backend}, ${effectiveProfile.identity.modelId}/${telemetryTaskType}): ${recommendedTopology} pass=${matchedCell.successRate}% across n=${matchedCell.runs} run(s)`
      );
    }
  }

  if (isUserProfileOverride) {
    reasons.push(
      `honored user model profile (${effectiveProfile.source}): promptWeight=${profile.promptWeight}, promptStyle=${profile.promptStyle || 'invariant-contract'}, verifierRatio=1:${profile.verifierRatio}, maxSlicesPerWave=${profile.maxSlicesPerWave}`
    );
  }

  const promptWeight = profile.promptWeight === 'strict'
    ? 'strict'
    : profile.promptWeight === 'guided'
      ? 'guided'
      : profile.promptWeight === 'ultra-lean'
        ? 'ultra-lean'
        : 'lean';
  const promptStyle = CONCRETE_ROUTER_PROMPT_STYLES.has(profile.promptStyle)
    ? profile.promptStyle
    : 'invariant-contract';
  const routerScale = resolveRouterScaleConfig(options, env, harnessId);
  const workloadFanout = estimateWorkloadFanout(
    targetFiles,
    repoStats && Array.isArray(repoStats.codeFiles) ? repoStats.codeFiles : [],
    subsystemCount,
    promptText
  );
  const shouldUsePullQueue =
    recommendedTopology !== 'single-freehand' &&
    (routerScale.scaleMode === 'pull-queue' || routerScale.scaleMode === 'auto') &&
    workloadFanout > MAX_SLICES;
  const schedulingMode = shouldUsePullQueue ? 'pull-queue' : 'lockstep';

  const baseMaxSlices =
    recommendedTopology === 'single-freehand'
      ? 1
      : recommendedTopology === 'funnel'
        ? Math.min(MAX_SLICES, Math.max(2, profile.maxSlicesPerWave || MAX_SLICES))
        : Math.min(MAX_SLICES, Math.max(1, Math.min(profile.maxSlicesPerWave || 6, Math.max(2, subsystemCount || 2))));
  const maxSlices = shouldUsePullQueue
    ? Math.min(MAX_SCALED_SLICES, Math.max(MAX_SLICES + 1, workloadFanout))
    : baseMaxSlices;
  const activeConcurrency = shouldUsePullQueue
    ? Math.min(maxSlices, routerScale.effectiveConcurrencyCap)
    : maxSlices;
  const integrationVerifierRequired = shouldUsePullQueue && maxSlices > MAX_SLICES;
  if (shouldUsePullQueue) {
    reasons.push(
      `workload-adaptive pull-queue scaling (${routerScale.scaleMode}): fanout=${workloadFanout} > ${MAX_SLICES} -> maxSlices=${maxSlices}, activeConcurrency=${activeConcurrency} (hwCap=${routerScale.hardwareCap}), integrationVerifierRequired=true`
    );
  }

  const recommendedVerifiers = [];
  if (cryptoSignalCount > 0) recommendedVerifiers.push('cipherpunk-verifier');
  if (
    trustBoundaryHits.length > 0 ||
    criticalOrHighSinkCount > 0 ||
    hasConcurrencySignal ||
    hasComplianceSignal ||
    hasScopeTrapSignal ||
    hasTaintedSink ||
    isHardAlgorithmicCliTask ||
    recommendedTopology === 'crew-rainmaker-gated' ||
    taskType === 'audit' ||
    taskType === 'pr-review'
  ) {
    recommendedVerifiers.push('edgelord-redteam');
  }
  if (hasUiSurface) recommendedVerifiers.push('hipster-verifier');
  if (recommendedVerifiers.length === 0) recommendedVerifiers.push('neckbeard-reviewer');

  const ztcpMode = 'pack-and-gate';
  const attachHipsterVerifier = Boolean(hasUiSurface && recommendedTopology !== 'single-freehand');
  const enableWcagPreCheck = Boolean(hasUiSurface && recommendedTopology !== 'single-freehand');
  const preCodeCutlineRequired = Boolean(
    hasScopeTrapSignal ||
      isGreenfieldFullAppBuild ||
      wouldEscalateSmallRegulatedOrScopeTrap
  );

  // Explicit lead & stage ordering anchored to persona pipelinePriority:
  //   headhoncho (10) -> rainmaker (20) -> propellerhead (30) -> builders -> verifiers/edgelord (60).
  // Never lead decomposition or initial analysis with EdgeLord.
  const isAuditTask = taskType === 'audit' || taskType === 'pr-review' || promptSignals.isFullAudit;
  const forbiddenInitialDecomposers = [...FORBIDDEN_INITIAL_DECOMPOSERS];
  const recommendedLead =
    recommendedTopology === 'crew-rainmaker-gated'
      ? {
          coordinator: 'headhoncho',
          firstDecomposer: 'rainmaker',
          architectureDecomposer: 'propellerhead',
          forbiddenInitialDecomposers,
        }
      : recommendedTopology === 'single-freehand'
        ? {
            coordinator: 'headhoncho',
            firstDecomposer: 'headhoncho',
            architectureDecomposer: null,
            forbiddenInitialDecomposers,
          }
        : isAuditTask || recommendedTopology === 'funnel'
          ? {
              coordinator: 'headhoncho',
              firstDecomposer: 'propellerhead',
              architectureDecomposer: 'propellerhead',
              forbiddenInitialDecomposers,
            }
          : {
              coordinator: 'headhoncho',
              firstDecomposer: subsystemCount >= 2 ? 'propellerhead' : 'headhoncho',
              architectureDecomposer: 'propellerhead',
              forbiddenInitialDecomposers,
            };

  const rawStageOrder = ['headhoncho'];
  if (recommendedTopology === 'crew-rainmaker-gated') {
    rawStageOrder.push('rainmaker', 'propellerhead');
  } else if (isAuditTask || recommendedTopology === 'funnel' || subsystemCount >= 2) {
    rawStageOrder.push('propellerhead');
  }
  if (!isAuditTask) {
    // Order builders by canonical Crew pipelinePriority: neckbeard (40) -> hipster (50)
    const builders = ['neckbeard'];
    if (hasUiSurface) builders.push('hipster');
    builders.sort((a, b) => (PERSONA_PIPELINE_PRIORITY[a] || 999) - (PERSONA_PIPELINE_PRIORITY[b] || 999));
    rawStageOrder.push(...builders);
  }
  if (recommendedTopology !== 'single-freehand') {
    rawStageOrder.push(...recommendedVerifiers);
  }
  const stageOrder = [...new Set(rawStageOrder)];
  const orderCheck = validateAgentStageOrder(stageOrder, {
    requireCoordinatorFirst: true,
    requireRainmaker: recommendedTopology === 'crew-rainmaker-gated',
    isBuildTask: !isAuditTask,
  });
  if (!orderCheck.ok) {
    throw new Error(`Policy router agent-ordering invariant violated: ${orderCheck.violations.join('; ')}`);
  }

  const budgetBaseOpts = {
    bytes: repoTotalBytes,
    fileCount: repoTotalFiles,
    totalJobBytes: repoTotalBytes,
    totalJobFiles: repoTotalFiles,
    files: targetFiles.length > 0 ? targetFiles : repoStats && Array.isArray(repoStats.files) ? repoStats.files : [],
    hasTrustBoundary: trustBoundaryHits.length > 0 || isSecurityOrTrustCritical,
    subsystemCount,
    isGreenfield: isGreenfieldFullAppBuild,
    sliceCount: maxSlices,
    ownedPathCount: targetFiles.length,
    multiSurface: hasUiSurface && (subsystemCount >= 2 || isGreenfieldFullAppBuild),
  };
  const primaryRole =
    recommendedTopology === 'single-freehand'
      ? 'solo'
      : isAuditTask || recommendedTopology === 'funnel'
        ? 'audit'
        : 'worker';
  const primaryTurnBudget = computeWorkAnchoredTurnBudget({ ...budgetBaseOpts, role: primaryRole });
  const turnBudgets = {
    tier: primaryTurnBudget.tier,
    corpusKind: primaryTurnBudget.corpusKind,
    solo: computeWorkAnchoredTurnBudget({ ...budgetBaseOpts, role: 'solo' }).recommendedMaxTurns,
    worker: computeWorkAnchoredTurnBudget({ ...budgetBaseOpts, role: 'worker' }).recommendedMaxTurns,
    audit: computeWorkAnchoredTurnBudget({ ...budgetBaseOpts, role: 'audit' }).recommendedMaxTurns,
    verifier: computeWorkAnchoredTurnBudget({ ...budgetBaseOpts, role: 'verifier' }).recommendedMaxTurns,
    hardMax: DEFAULT_AGENT_TURN_LIMITS.hardMax,
  };
  const recommendedMaxTurns = primaryTurnBudget.recommendedMaxTurns;

  const rawSparkOpt = options.spark !== undefined ? options.spark : options.sparkMode;
  const forgeMode = resolveRouterForgeMode(options, env);
  const forgeFit = evaluateLocalRosterFit({
    promptText,
    targetFiles,
    resolvedCwd,
    options,
    env,
    forgeMode,
  });
  if (forgeFit.matchedCustomAgents.length > 0) {
    reasons.push(
      `rosterFit=${forgeFit.rosterFit}: reusing ${forgeFit.matchedCustomAgents.length} saved custom agent(s) at $0.00 [${forgeFit.matchedCustomAgents.map((a) => `${a.handle}(${a.domain})`).join(', ')}] (forgeMode=${forgeMode}, topicCheckRecommended=${forgeFit.topicCheckRecommended})`
    );
  } else if (forgeFit.rosterFit !== 'strong') {
    reasons.push(
      `rosterFit=${forgeFit.rosterFit}: specialist domain cues outside 16 built-in tech personas detected (forgeMode=${forgeMode}, topicCheckRecommended=${forgeFit.topicCheckRecommended})`
    );
  }
  let explicitSparkMode = null;
  if (rawSparkOpt !== undefined && rawSparkOpt !== null) {
    if (typeof rawSparkOpt !== 'string' || !rawSparkOpt.trim()) {
      throw new Error(`Invalid --spark: expected one of ${VALID_SPARK_MODES.join(', ')}`);
    }
    const normSpark = rawSparkOpt.trim().toLowerCase();
    if (!VALID_SPARK_MODES.includes(normSpark)) {
      throw new Error(`Invalid --spark "${rawSparkOpt}": expected one of ${VALID_SPARK_MODES.join(', ')}`);
    }
    explicitSparkMode = normSpark;
  }
  const isNativeBare = Boolean(options.isNativeBare === true || options.nativeBare === true);
  const sparkEnv = explicitSparkMode
    ? { ...env, CREW_MICROSPARK: explicitSparkMode === 'off' ? '' : explicitSparkMode }
    : env;

  const baseMicroSpark = evaluateMicroSparkDecision({
    taskType,
    topology: recommendedTopology,
    hasTrustBoundary: trustBoundaryHits.length > 0 || isSecurityOrTrustCritical,
    crossSubsystemEdges: crossSubsystemEdgeCount,
    hasConcurrencySignal,
    hasComplianceSignal,
    hasScopeTrapSignal,
    prompt: promptText,
    sparkFlag: explicitSparkMode,
    isNativeBare,
    env: sparkEnv,
  });
  const sparkContextKind =
    taskType === 'audit' || recommendedTopology === 'funnel'
      ? 'audit'
      : taskType === 'pr-review'
        ? 'pr-review'
        : recommendedTopology === 'crew-rainmaker-gated'
          ? 'architecture'
          : 'general';
  const primarySparkPersona =
    (Array.isArray(baseMicroSpark.recommendedLenses) && baseMicroSpark.recommendedLenses[0]) ||
    (recommendedLead && recommendedLead.firstDecomposer) ||
    'propellerhead';
  const activeDirective = baseMicroSpark.active
    ? buildMicroSparkDirective(primarySparkPersona, {
        env: sparkEnv,
        standalone: false,
        contextKind: sparkContextKind,
        sparkFlag: explicitSparkMode,
        isNativeBare,
        maxBytes: MAX_MICROSPARK_DIRECTIVE_BYTES,
      })
    : '';
  const directiveBytes =
    baseMicroSpark.active && activeDirective
      ? Math.min(MAX_MICROSPARK_DIRECTIVE_BYTES, Buffer.byteLength(activeDirective, 'utf8'))
      : 0;
  const microSpark = {
    ...baseMicroSpark,
    directiveBytes,
    estimatedTokens: baseMicroSpark.active && directiveBytes > 0 ? Math.ceil(directiveBytes / 4) : 0,
  };

  const elapsedMs = round2(performance.now() - t0);

  const fullReport = {
    schemaVersion: POLICY_ROUTER_SCHEMA_VERSION,
    ok: true,
    taskType,
    telemetryTaskType,
    recommendedTopology,
    ztcpMode,
    attachHipsterVerifier,
    enableWcagPreCheck,
    escalationCapReason,
    promptWeight,
    promptStyle,
    recommendedModelTier,
    maxSlices,
    schedulingMode,
    activeConcurrency,
    ...(integrationVerifierRequired ? { integrationVerifierRequired: true } : {}),
    recommendedMaxTurns,
    turnBudgets,
    verifierRatio: profile.verifierRatio,
    verificationRequired: recommendedTopology !== 'single-freehand',
    preferredVerifierProvider: profile.preferredVerifierProvider,
    recommendedLead,
    stageOrder,
    recommendedVerifiers,
    rosterFit: forgeFit.rosterFit,
    matchedCustomAgents: forgeFit.matchedCustomAgents,
    forgeMode: forgeFit.forgeMode,
    topicCheckRecommended: forgeFit.topicCheckRecommended,
    topicCheckCommand: forgeFit.topicCheckCommand,
    microSpark,
    ...(preCodeCutlineRequired ? { preCodeCutlineRequired: true } : {}),
    reasons: reasons.map((r) => scrubWorkstationHomePath(r, env, resolvedCwd)),
    metrics: {
      targetFileCount: targetFiles.length,
      targetFiles,
      subsystemCount,
      subsystems,
      neighborSubsystemCount: neighborSubsystems.length,
      neighborSubsystems,
      blastRadiusFiles,
      directDepsCount: directDepsSet.size,
      directRdepsCount: directRdepsSet.size,
      crossSubsystemEdgeCount,
      maxFanIn,
      graphSource: effectiveGraphSource,
      trustBoundaryHitCount: trustBoundaryHits.length,
      trustBoundaryHits,
      sourceSignalCount,
      sinkSignalCount,
      criticalOrHighSinkCount,
      cryptoSignalCount,
      hasConcurrencySignal,
      hasScopeTrapSignal,
      hasComplianceSignal,
      hasUiSurface,
      isGreenfieldOrVisualUiBuild,
      isHardAlgorithmicCliTask,
      repoSourceFiles,
      repoTotalFiles,
      repoTotalBytes,
      estimatedShards,
      warmFunnelCacheAvailable,
    },
    modelProfile: {
      modelId: effectiveProfile.identity.modelId,
      modelFamily: effectiveProfile.identity.modelFamily,
      modelVersion: effectiveProfile.identity.modelVersion,
      provider: effectiveProfile.identity.provider,
      detectedTier: effectiveProfile.identity.tier,
      source: effectiveProfile.source,
      promptStyle,
      preferSingleBelowSlices: profile.preferSingleBelowSlices,
      boardCeremony: profile.boardCeremony,
      maxSlicesPerWave: profile.maxSlicesPerWave,
    },
    telemetry: telemetrySummary,
    elapsedMs,
    truncated: false,
    omittedCount: 0,
  };

  return capPolicyRouteOutput(fullReport, maxBytes);
}

function extractDomainModuleBucket(relPath) {
  const norm = normalizePath(relPath);
  if (!norm) return null;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  // Ignore tests, fixtures, docs, hidden dirs, and shared index/router barrels
  const lower0 = parts[0].toLowerCase();
  if (lower0 === 'test' || lower0 === 'tests' || lower0 === '__tests__' || lower0 === 'docs' || lower0.startsWith('.')) {
    return null;
  }
  const base = parts[parts.length - 1].toLowerCase();
  if (base.endsWith('.test.js') || base.endsWith('.test.mjs') || base.endsWith('.test.ts') || base.endsWith('.spec.js') || base.endsWith('.spec.ts')) {
    return null;
  }
  if ((lower0 === 'packages' || lower0 === 'services' || lower0 === 'modules') && parts.length >= 2) {
    return `${lower0}/${parts[1]}`;
  }
  if (parts.length >= 3 && (parts[0] === 'src' || parts[0] === 'lib') && (parts[1] === 'services' || parts[1] === 'modules' || parts[1] === 'packages' || parts[1] === 'domains')) {
    // Either `src/services/<name>.js` (leaf module per file) or `src/services/<dir>/...`
    const stem = parts[2].replace(/\.(?:[cm]?js|tsx?|py|rs|go)$/i, '');
    if (stem === 'index' || stem === 'router' || stem === 'types' || stem === 'shared') return null;
    return `${parts[0]}/${parts[1]}/${stem}`;
  }
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function estimateWorkloadFanout(targetFiles, repoFiles, subsystemCount, promptText) {
  const targetBuckets = new Set();
  for (const f of Array.isArray(targetFiles) ? targetFiles : []) {
    const b = extractDomainModuleBucket(f);
    if (b) targetBuckets.add(b);
  }
  let fanout = Math.max(subsystemCount || 0, targetBuckets.size);

  // If the prompt explicitly targets a repo-wide multi-module/service/package sweep
  // (e.g. `src/services/`, `src/modules/`, `packages/`) without enumerating every file,
  // count distinct leaf modules inside those targeted directories.
  const lowerPrompt = String(promptText || '').toLowerCase();
  const explicitBroadSweep =
    /(?:all\s+\d+|every\s+(?:service|module|package)|across\s+(?:all\s+)?\d+\s+(?:service|module|package)|src\/services\/|src\/modules\/|packages\/)/i.test(
      lowerPrompt
    ) && !/do\s+not\s+modify\s+unrelated/i.test(lowerPrompt);
  if (explicitBroadSweep && Array.isArray(repoFiles) && repoFiles.length > 0) {
    const repoBuckets = new Set();
    for (const f of repoFiles) {
      const norm = normalizePath(f);
      if (
        norm.startsWith('src/services/') ||
        norm.startsWith('src/modules/') ||
        norm.startsWith('src/domains/') ||
        norm.startsWith('packages/')
      ) {
        const b = extractDomainModuleBucket(norm);
        if (b) repoBuckets.add(b);
      }
    }
    if (repoBuckets.size > fanout) {
      fanout = repoBuckets.size;
    }
  }
  return fanout;
}

function resolveRouterScaleConfig(options, env, harnessId) {
  const rawMode =
    options.scaleMode !== undefined && options.scaleMode !== null && options.scaleMode !== ''
      ? String(options.scaleMode).trim().toLowerCase()
      : env && typeof env.CREW_FLASHMOB_SCALE_MODE === 'string' && env.CREW_FLASHMOB_SCALE_MODE.trim()
        ? env.CREW_FLASHMOB_SCALE_MODE.trim().toLowerCase()
        : 'lockstep';
  const scaleMode = VALID_SCHEDULING_MODES.has(rawMode) ? rawMode : 'lockstep';

  const rawConc =
    options.activeConcurrency !== undefined && options.activeConcurrency !== null
      ? Number(options.activeConcurrency)
      : env && env.CREW_FLASHMOB_ACTIVE_CONCURRENCY
        ? Number.parseInt(String(env.CREW_FLASHMOB_ACTIVE_CONCURRENCY), 10)
        : null;
  let hardwareCap = DEFAULT_PULL_QUEUE_CONCURRENCY;
  try {
    const limits = computeResourceLimits({ env, harness: harnessId || 'claude' });
    if (limits && Number.isInteger(limits.maxConcurrentAgents) && limits.maxConcurrentAgents >= 1) {
      hardwareCap = Math.min(MAX_ACTIVE_CONCURRENCY, limits.maxConcurrentAgents);
    }
  } catch {
    hardwareCap = DEFAULT_PULL_QUEUE_CONCURRENCY;
  }
  const desiredConcurrency =
    Number.isInteger(rawConc) && rawConc >= 1
      ? Math.min(MAX_ACTIVE_CONCURRENCY, rawConc)
      : Math.min(DEFAULT_PULL_QUEUE_CONCURRENCY, hardwareCap);
  const effectiveConcurrencyCap = Math.max(1, Math.min(desiredConcurrency, hardwareCap, MAX_ACTIVE_CONCURRENCY));
  return { scaleMode, effectiveConcurrencyCap, hardwareCap };
}

function histFmLeanCheck(histSingle, histFmLean) {
  if (!histSingle || !histFmLean || histFmLean.runs < 1 || histFmLean.successRate <= 0) {
    return false;
  }
  return (
    histSingle.successRate === 0 ||
    histFmLean.successRate - histSingle.successRate >= 25
  );
}

/**
 * Enforce strict `<= maxBytes` (`<= 8192` default) UTF-8 byte ceiling on router JSON output.
 */
function capPolicyRouteOutput(report, maxBytes = MAX_POLICY_ROUTER_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object') {
    throw new Error('Invalid policy route report: expected an object');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_POLICY_ROUTER_MAX_BYTES) {
    throw new Error(`Invalid maxBytes: expected integer >= ${MIN_POLICY_ROUTER_MAX_BYTES}`);
  }
  if (Buffer.byteLength(JSON.stringify(report), 'utf8') <= maxBytes) {
    return report;
  }

  const srcMetrics = report.metrics || {};
  const srcTargetFiles = Array.isArray(srcMetrics.targetFiles) ? srcMetrics.targetFiles : [];
  const srcTbHits = Array.isArray(srcMetrics.trustBoundaryHits) ? srcMetrics.trustBoundaryHits : [];
  const srcSubs = Array.isArray(srcMetrics.subsystems) ? srcMetrics.subsystems : [];
  const srcNeighborSubs = Array.isArray(srcMetrics.neighborSubsystems) ? srcMetrics.neighborSubsystems : [];
  const srcReasons = Array.isArray(report.reasons) ? report.reasons : [];

  const attempts = [
    [32, 16, 16, 8],
    [16, 8, 12, 6],
    [8, 4, 8, 4],
    [4, 2, 4, 2],
    [0, 0, 2, 1],
  ];

  for (let i = 0; i < attempts.length; i += 1) {
    const [fileLim, tbLim, subLim, reasonLim] = attempts[i];
    const omitted =
      Math.max(0, srcTargetFiles.length - fileLim) +
      Math.max(0, srcTbHits.length - tbLim) +
      Math.max(0, srcSubs.length - subLim) +
      Math.max(0, srcNeighborSubs.length - subLim) +
      Math.max(0, srcReasons.length - reasonLim);

    const cand = {
      ...report,
      ...(Array.isArray(report.matchedCustomAgents)
        ? { matchedCustomAgents: report.matchedCustomAgents.slice(0, Math.max(1, Math.min(4, subLim))) }
        : {}),
      reasons: srcReasons.slice(0, reasonLim),
      metrics: {
        ...srcMetrics,
        targetFiles: srcTargetFiles.slice(0, fileLim),
        trustBoundaryHits: srcTbHits.slice(0, tbLim),
        subsystems: srcSubs.slice(0, subLim),
        neighborSubsystems: srcNeighborSubs.slice(0, subLim),
      },
      truncated: omitted > 0,
      omittedCount: omitted,
    };
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
      return cand;
    }
  }

  const minimal = {
    schemaVersion: report.schemaVersion,
    ok: report.ok,
    taskType: report.taskType,
    recommendedTopology: report.recommendedTopology,
    ztcpMode: report.ztcpMode || 'pack-and-gate',
    attachHipsterVerifier: Boolean(report.attachHipsterVerifier),
    enableWcagPreCheck: Boolean(report.enableWcagPreCheck),
    escalationCapReason:
      typeof report.escalationCapReason === 'string'
        ? report.escalationCapReason.slice(0, 64)
        : null,
    promptWeight: report.promptWeight,
    promptStyle: report.promptStyle || 'invariant-contract',
    recommendedModelTier: report.recommendedModelTier,
    maxSlices: report.maxSlices,
    ...(report.schedulingMode ? { schedulingMode: report.schedulingMode } : {}),
    ...(Number.isInteger(report.activeConcurrency) ? { activeConcurrency: report.activeConcurrency } : {}),
    ...(report.integrationVerifierRequired ? { integrationVerifierRequired: true } : {}),
    ...(Number.isInteger(report.recommendedMaxTurns) ? { recommendedMaxTurns: report.recommendedMaxTurns } : {}),
    verifierRatio: report.verifierRatio,
    ...(report.recommendedLead ? { recommendedLead: report.recommendedLead } : {}),
    ...(Array.isArray(report.stageOrder) ? { stageOrder: report.stageOrder } : {}),
    ...(report.rosterFit ? { rosterFit: report.rosterFit } : {}),
    ...(report.forgeMode ? { forgeMode: report.forgeMode } : {}),
    ...(typeof report.topicCheckRecommended === 'boolean'
      ? { topicCheckRecommended: report.topicCheckRecommended }
      : {}),
    ...(Array.isArray(report.matchedCustomAgents) && report.matchedCustomAgents.length > 0
      ? {
          matchedCustomAgents: report.matchedCustomAgents.slice(0, 2).map((a) => ({
            id: a.id,
            handle: a.handle,
            domain: a.domain,
            archetype: a.archetype,
          })),
        }
      : {}),
    ...(report.topicCheckCommand ? { topicCheckCommand: String(report.topicCheckCommand).slice(0, 140) } : {}),
    ...(report.microSpark
      ? {
          microSpark: {
            enabled: Boolean(report.microSpark.enabled),
            active: Boolean(report.microSpark.active),
            mode: report.microSpark.mode,
            triggerStage: report.microSpark.triggerStage,
            recommendedLenses: report.microSpark.recommendedLenses,
            directiveBytes: Number.isInteger(report.microSpark.directiveBytes)
              ? report.microSpark.directiveBytes
              : 0,
            estimatedTokens: Number.isInteger(report.microSpark.estimatedTokens)
              ? report.microSpark.estimatedTokens
              : 0,
          },
        }
      : {}),
    reasons: srcReasons.slice(0, 1).map((r) => r.slice(0, 120)),
    elapsedMs: report.elapsedMs,
    truncated: true,
    omittedCount: srcTargetFiles.length + srcTbHits.length + srcReasons.length,
  };
  if (Buffer.byteLength(JSON.stringify(minimal), 'utf8') <= maxBytes) {
    return minimal;
  }
  const compactMinimal = {
    ...minimal,
    ...(Array.isArray(minimal.matchedCustomAgents) ? { matchedCustomAgents: minimal.matchedCustomAgents.slice(0, 1) } : {}),
    topicCheckCommand: minimal.topicCheckCommand ? minimal.topicCheckCommand.slice(0, 96) : null,
    ...(report.recommendedLead
      ? {
          recommendedLead: {
            coordinator: report.recommendedLead.coordinator,
            firstDecomposer: report.recommendedLead.firstDecomposer,
            ...(report.recommendedLead.architectureDecomposer
              ? { architectureDecomposer: report.recommendedLead.architectureDecomposer }
              : {}),
          },
        }
      : {}),
    reasons: [],
    ...(typeof minimal.escalationCapReason === 'string'
      ? { escalationCapReason: minimal.escalationCapReason.slice(0, 32) }
      : {}),
  };
  if (Buffer.byteLength(JSON.stringify(compactMinimal), 'utf8') <= maxBytes) {
    return compactMinimal;
  }
  const compactSparkObj = report.microSpark
    ? {
        enabled: Boolean(report.microSpark.enabled),
        active: Boolean(report.microSpark.active),
        mode: report.microSpark.mode,
        triggerStage: report.microSpark.triggerStage,
        recommendedLenses: Array.isArray(report.microSpark.recommendedLenses)
          ? report.microSpark.recommendedLenses
          : [],
        directiveBytes: Number.isInteger(report.microSpark.directiveBytes)
          ? report.microSpark.directiveBytes
          : 0,
        estimatedTokens: Number.isInteger(report.microSpark.estimatedTokens)
          ? report.microSpark.estimatedTokens
          : 0,
      }
    : null;
  const compactLeadObj = report.recommendedLead
    ? {
        coordinator: report.recommendedLead.coordinator,
        firstDecomposer: report.recommendedLead.firstDecomposer,
        ...(report.recommendedTopology === 'crew-rainmaker-gated' &&
        report.recommendedLead.architectureDecomposer
          ? { architectureDecomposer: report.recommendedLead.architectureDecomposer }
          : {}),
      }
    : null;
  const ultraMinimal = {
    ok: report.ok,
    taskType: report.taskType,
    recommendedTopology: report.recommendedTopology,
    ztcpMode: report.ztcpMode || 'pack-and-gate',
    promptWeight: report.promptWeight,
    promptStyle: report.promptStyle || 'invariant-contract',
    attachHipsterVerifier: Boolean(report.attachHipsterVerifier),
    enableWcagPreCheck: Boolean(report.enableWcagPreCheck),
    escalationCapReason:
      typeof report.escalationCapReason === 'string'
        ? report.escalationCapReason.slice(0, 24)
        : null,
    ...(compactLeadObj ? { recommendedLead: compactLeadObj } : {}),
    ...(Array.isArray(report.stageOrder) ? { stageOrder: report.stageOrder } : {}),
    ...(compactSparkObj ? { microSpark: compactSparkObj } : {}),
    truncated: true,
  };
  if (Buffer.byteLength(JSON.stringify(ultraMinimal), 'utf8') <= maxBytes) {
    return ultraMinimal;
  }
  const tightUltraMinimal = {
    ok: report.ok,
    taskType: report.taskType,
    recommendedTopology: report.recommendedTopology,
    promptWeight: report.promptWeight,
    promptStyle: report.promptStyle || 'invariant-contract',
    ...(compactLeadObj ? { recommendedLead: compactLeadObj } : {}),
    ...(Array.isArray(report.stageOrder) ? { stageOrder: report.stageOrder } : {}),
    ...(compactSparkObj ? { microSpark: compactSparkObj } : {}),
    truncated: true,
  };
  if (Buffer.byteLength(JSON.stringify(tightUltraMinimal), 'utf8') <= maxBytes) {
    return tightUltraMinimal;
  }
  const rawOrder = Array.isArray(report.stageOrder) ? report.stageOrder : [];
  const trimmedOrder = [];
  for (const s of rawOrder) {
    if (['headhoncho', 'rainmaker', 'propellerhead'].includes(s) && !trimmedOrder.includes(s)) {
      trimmedOrder.push(s);
    }
  }
  for (const s of rawOrder) {
    if (!trimmedOrder.includes(s)) {
      trimmedOrder.push(s);
      break;
    }
  }
  const bareLeadObj = report.recommendedLead
    ? {
        coordinator: report.recommendedLead.coordinator,
        firstDecomposer: report.recommendedLead.firstDecomposer,
      }
    : null;
  const trimmedTier = {
    ...tightUltraMinimal,
    ...(bareLeadObj ? { recommendedLead: bareLeadObj } : {}),
    ...(trimmedOrder.length > 0 ? { stageOrder: trimmedOrder } : {}),
    ...(compactSparkObj
      ? {
          microSpark: {
            ...compactSparkObj,
            recommendedLenses: compactSparkObj.recommendedLenses.slice(0, 2),
          },
        }
      : {}),
  };
  if (Buffer.byteLength(JSON.stringify(trimmedTier), 'utf8') <= maxBytes) {
    return trimmedTier;
  }
  return {
    ...trimmedTier,
    ...(trimmedOrder.length > 0 ? { stageOrder: trimmedOrder.slice(0, 3) } : {}),
    ...(compactSparkObj
      ? {
          microSpark: {
            ...compactSparkObj,
            recommendedLenses: [],
          },
        }
      : {}),
  };
}

function formatPolicyRouteHuman(report) {
  const m = report.metrics || {};
  const mp = report.modelProfile || {};
  const lines = [
    `CrewFlashMob Policy Route: topology=${report.recommendedTopology} (ztcp=${report.ztcpMode || 'pack-and-gate'}, promptWeight=${report.promptWeight}, promptStyle=${report.promptStyle || 'invariant-contract'}, modelTier=${report.recommendedModelTier}, maxSlices=${report.maxSlices}${report.recommendedMaxTurns ? `, maxTurns=${report.recommendedMaxTurns}` : ''}, verifierRatio=1:${report.verifierRatio}, ${report.elapsedMs}ms)`,
    `  Task & Scope : taskType=${report.taskType}, files=${m.targetFileCount ?? 0}, sourceFiles=${m.repoSourceFiles ?? 0}, subsystems=${m.subsystemCount ?? 0} [${(m.subsystems || []).join(', ') || 'none'}], crossSubsysEdges=${m.crossSubsystemEdgeCount ?? 0}, blastRadius=${m.blastRadiusFiles ?? 0} (graph=${m.graphSource || 'none'})`,
    `  Risk Signals : trustBoundaries=${m.trustBoundaryHitCount ?? 0}, critHighSinks=${m.criticalOrHighSinkCount ?? 0}, crypto=${m.cryptoSignalCount ?? 0}, concurrency=${Boolean(m.hasConcurrencySignal)}, scopeTrap=${Boolean(m.hasScopeTrapSignal)}, compliance=${Boolean(m.hasComplianceSignal)}, ui=${Boolean(m.hasUiSurface)} (hipsterVerifier=${Boolean(report.attachHipsterVerifier)}, wcagPreCheck=${Boolean(report.enableWcagPreCheck)})`,
    ...(report.escalationCapReason ? [`  EscalationCap: ${report.escalationCapReason}`] : []),
    `  Model Profile: ${mp.modelId || 'default'} (${mp.source || 'builtin'}, verifiers=${(report.recommendedVerifiers || []).join(', ') || 'none'})`,
    ...(report.recommendedLead
      ? [
          `  Lead & Order : coordinator=${report.recommendedLead.coordinator}, firstDecomposer=${report.recommendedLead.firstDecomposer}${report.recommendedLead.architectureDecomposer ? `, architecture=${report.recommendedLead.architectureDecomposer}` : ''} | stageOrder=${(report.stageOrder || []).join(' -> ')}`,
        ]
      : []),
    ...(report.rosterFit
      ? [
          `  Domain Forge : rosterFit=${report.rosterFit}, forgeMode=${report.forgeMode || 'confirm'}, matchedCustomAgents=${Array.isArray(report.matchedCustomAgents) ? report.matchedCustomAgents.length : 0}, topicCheckRecommended=${Boolean(report.topicCheckRecommended)}`,
        ]
      : []),
  ];
  for (const r of report.reasons || []) {
    lines.push(`  - ${r}`);
  }
  return lines.join('\n');
}

module.exports = {
  POLICY_ROUTER_SCHEMA_VERSION,
  MAX_POLICY_ROUTER_OUTPUT_BYTES,
  VALID_ROUTER_TASK_TYPES,
  normalizeRouterTaskType,
  routeTaskTopology,
  capPolicyRouteOutput,
  formatPolicyRouteHuman,
};
