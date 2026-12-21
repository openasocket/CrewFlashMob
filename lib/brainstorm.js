'use strict';
/**
 * Zero-dependency Brainstorm, First-Principles Framing & Micro-Spark Engine
 * (`lib/brainstorm.js`) for CrewFlashMob & Crew Universe.
 *
 * Provides two cohesive layers on one shared zero-dependency engine:
 *   1. Standalone Brainstorm (`/crew-brainstorm` · `crew-flashmob brainstorm`):
 *      - Stage 0 First-Principles Strip-Down Frame (Irreducible Goal, Hard
 *        Constraints, Soft Assumptions A1..A5).
 *      - Wave 1 Blind Divergence (3..5 orthogonal read-only Crew lenses;
 *        overlap is intentional; adversarial personas NEVER lead Wave 1).
 *      - Wave 2 Cross-Pollination & Constructive Sharpening (`BUILD_ON` hybrids
 *        + hard-constraint `SHARPEN`, omitted under `--depth fast`).
 *      - Interactive `deepen` on user picks + `promote` to a validated
 *        `FlashmobRequest` for `/crew-plan` / `crew-flashmob plan`.
 *      - Synthesizes clustered idea maps with ZERO numeric readiness scores.
 *   2. Embedded Micro-Spark Sub-Method (`crew-flashmob microspark` + `--spark`):
 *      - Single-shot, zero-tool, read-only assumption-breaking sub-pass
 *        (2..3 lenses) triggered deterministically on high-leverage seams
 *        (Funnel Stage 1->2, greenfield `crew-rainmaker-gated`, high-risk PRs,
 *        and `dispatch_repair` retries) and skipped (`0` tokens) on trivial runs.
 *      - Portable global + per-persona toggle persisted at
 *        `$CREW_CONFIG_DIR/microspark.json` (`0o600`, atomic, symlink-safe)
 *        for both standalone Crew personas and Crew/CrewFlashMob waves.
 *
 * Security & Runtime Invariants:
 *   - Zero external npm dependencies (Node stdlib only).
 *   - Strictly O(N) linear parsers (ReDoS-safe).
 *   - Fail-closed symlink rejection via `lib/fs-safe.js`.
 *   - Axis A CLI `--json` stdout capped at `<= 8192` UTF-8 bytes; injected
 *     persona Micro-Spark directives capped at `<= 512` B (`0` B when disabled).
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  OFFICIAL_HANDLES,
  LANE_SPECS,
  FLASHMOB_PIPELINE_PRIORITY,
  appendBoardPost,
  parseBoard,
  slugOk,
} = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  resolveCrewConfigDir,
} = require('./fs-safe');
const {
  resolvePersonaSkillPaths,
  resolvePersonaPluginDirs,
} = require('./crew-infra');
const {
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
  selectRoleExecutionPolicy,
} = require('./host-capabilities');

const MICROSPARK_CONFIG_SCHEMA = 'crew.microspark.v1';
const BRAINSTORM_SESSION_SCHEMA = 'crew.brainstorm.v1';
const MICROSPARK_CONFIG_VERSION = 1;

// Axis A caps (LLM-facing stdout & inline directive ceilings; docs/LIMITS-AND-CAPS.md)
const MAX_BRAINSTORM_OUTPUT_BYTES = 8192;
const MAX_MICROSPARK_DIRECTIVE_BYTES = 512;

// Axis B caps (disk config, boards, idea ledgers; mirroring canonical constants)
const MAX_MICROSPARK_CONFIG_BYTES = 16 * 1024; // Mirrors MAX_CONFIG_FILE_BYTES
const MAX_BRAINSTORM_BOARD_BYTES = 4 * 1024 * 1024; // Mirrors MAX_BOARD_FILE_BYTES
const MAX_BRAINSTORM_SESSION_BYTES = 1024 * 1024; // Mirrors MAX_CHECKPOINT_FILE_BYTES
const MAX_BRAINSTORM_IDEAS = 1000; // Mirrors MAX_TOTAL_FINDINGS

const VALID_SPARK_MODES = Object.freeze(['auto', 'on', 'off']);
const VALID_LENS_MODES = Object.freeze(['balanced', 'refine', 'first-principles']);
const VALID_BRAINSTORM_DEPTHS = Object.freeze(['fast', 'standard', 'deep']);
const VALID_IDEA_KINDS = Object.freeze([
  'addition',
  'modification',
  'first_principles',
  'adjacent',
  'inversion',
]);
const VALID_SPARK_CONTEXTS = Object.freeze([
  'general',
  'audit',
  'testing',
  'architecture',
  'repair',
  'pr-review',
  'standalone',
]);

// Adversarial/audit personas MUST NEVER lead Wave 1 divergence (canonical pipelinePriority gate).
const FORBIDDEN_WAVE1_DIVERGERS = Object.freeze(
  new Set(['edgelord', 'tinfoil', 'redline', 'cipherpunk'])
);

const IDEA_FORMAT_TEMPLATE =
  'IDEA | id=IDEA-## | kind=addition|modification|first_principles|adjacent|inversion | breaks=A#|none | title=<short> | pitch=<concise> | upside=<value> | effort=low|med|high';
const QUESTION_FORMAT_TEMPLATE =
  'QUESTION | id=Q-## | assumption=A#|none | title=<blind spot> | why_it_matters=<impact>';
const BUILD_ON_FORMAT_TEMPLATE =
  'BUILD_ON | target=IDEA-##[,IDEA-##] | kind=remix|extend|simplify|twist | pitch=<combined upgrade>';
const SHARPEN_FORMAT_TEMPLATE =
  'SHARPEN | target=IDEA-## | hard_constraint=<HC#> | blindspot=<risk> | tweak=<concrete fix>';
const SPARK_HYPOTHESIS_FORMAT_TEMPLATE =
  'SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target=<module/contract> | hypothesis=<assumption-breaking check or idea> | check=<how to verify>';

/**
 * Canonical First-Principles & Micro-Spark lenses for all 16 official Crew personas.
 * Used in standalone persona mode, `/crew`, `/crew-brainstorm`, and CrewFlashMob waves.
 */
const PERSONA_MICROSPARK_LENSES = Object.freeze({
  headhoncho: Object.freeze({
    id: 'headhoncho',
    handle: 'HeadHoncho',
    skill: 'headhoncho',
    priority: FLASHMOB_PIPELINE_PRIORITY.headhoncho,
    lens: 'Cross-cutting synthesis, decision framing, and goal alignment',
    firstPrinciplesQuestion: 'What is the single irreducible outcome we actually need, stripped of inherited process?',
    allowedInWave1Divergence: false,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['ambiguous multi-goal request', 'conflicting trade-offs', 'stalled plan'],
  }),
  rainmaker: Object.freeze({
    id: 'rainmaker',
    handle: 'RainMaker',
    skill: 'rainmaker',
    priority: FLASHMOB_PIPELINE_PRIORITY.rainmaker,
    lens: 'Value, incentives, business model, and highest-leverage scope cuts',
    firstPrinciplesQuestion: 'What is the true unit of user/economic value, and what middleman or feature disappears if we deliver it directly?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['feature ideation', 'pricing/packaging', 'MVP scope cutline', 'prioritization'],
  }),
  propellerhead: Object.freeze({
    id: 'propellerhead',
    handle: 'PropellerHead',
    skill: 'propellerhead',
    priority: FLASHMOB_PIPELINE_PRIORITY.propellerhead,
    lens: 'System mechanisms, invariants, state boundaries, and structural simplifications',
    firstPrinciplesQuestion: 'What is the minimal physical/computational loop, and which entire layer disappears if we invert assumption A#?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['architecture design', 'cross-subsystem audit', 'state-machine edge cases', 'refactor'],
  }),
  neckbeard: Object.freeze({
    id: 'neckbeard',
    handle: 'NeckBeard',
    skill: 'neckbeard',
    priority: FLASHMOB_PIPELINE_PRIORITY.neckbeard,
    lens: 'Implementation mechanics, failure paths, determinism, and test invariants',
    firstPrinciplesQuestion: 'Which hidden code assumption fails under partial failure, replay, concurrency, or empty input?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['negative-control tests', 'stalled bugfix retry', 'concurrency/parsing edge cases'],
  }),
  hipster: Object.freeze({
    id: 'hipster',
    handle: 'Hipster',
    skill: 'hipster',
    priority: FLASHMOB_PIPELINE_PRIORITY.hipster,
    lens: 'Human attention, workflow friction, mental models, and zero-UI alternatives',
    firstPrinciplesQuestion: 'What friction are we treating as inevitable, and what if the user never had to open a screen or configure this?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['UX/workflow ideation', 'onboarding friction', 'UI interaction design'],
  }),
  edgelord: Object.freeze({
    id: 'edgelord',
    handle: 'EdgeLord',
    skill: 'edgelord-redteam',
    priority: FLASHMOB_PIPELINE_PRIORITY.edgelord,
    lens: 'Hard-constraint stress-testing, boundary abuse, and failure inversion',
    firstPrinciplesQuestion: 'Against HARD constraints only (never soft conventions), what fails first under hostile or degenerate input and how do we tweak it?',
    allowedInWave1Divergence: false,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['adversarial test design', 'Wave 2 hard-constraint sharpen', 'repair-wave root-cause inversion'],
  }),
  infrasmith: Object.freeze({
    id: 'infrasmith',
    handle: 'InfraSmith',
    skill: 'infrasmith',
    priority: FLASHMOB_PIPELINE_PRIORITY.infrasmith,
    lens: 'Operational topology, cost/latency envelopes, and zero-ops simplifications',
    firstPrinciplesQuestion: 'What operational moving part (queue, cron, daemon, cache) can be eliminated or made stateless from first principles?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['infra/deploy design', 'scaling/latency bottlenecks', 'CI reliability'],
  }),
  storyteller: Object.freeze({
    id: 'storyteller',
    handle: 'StoryTeller',
    skill: 'storyteller',
    priority: FLASHMOB_PIPELINE_PRIORITY.storyteller,
    lens: 'Narrative clarity, positioning, onboarding copy, and mental-model framing',
    firstPrinciplesQuestion: 'How would a user explain this value to a peer in one honest sentence without jargon?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['product positioning', 'docs/API ergonomics', 'launch messaging'],
  }),
  cloutchaser: Object.freeze({
    id: 'cloutchaser',
    handle: 'CloutChaser',
    skill: 'cloutchaser',
    priority: FLASHMOB_PIPELINE_PRIORITY.cloutchaser,
    lens: 'Distribution loops, shareable artifacts, and organic adoption hooks',
    firstPrinciplesQuestion: 'What natural byproduct of using this feature makes the next user discover or adopt it with zero marketing spend?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: false,
    standaloneTriggers: ['growth/distribution ideation', 'viral/artifact loops', 'adoption bottlenecks'],
  }),
  userchamp: Object.freeze({
    id: 'userchamp',
    handle: 'UserChamp',
    skill: 'userchamp',
    priority: FLASHMOB_PIPELINE_PRIORITY.userchamp,
    lens: 'Real-world user workflow pain, support traps, and trust recovery',
    firstPrinciplesQuestion: 'Where in a messy real workday does this actually happen, and what makes a user abandon or distrust it?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['support/workflow analysis', 'user-facing error recovery', 'feature ideation'],
  }),
  redline: Object.freeze({
    id: 'redline',
    handle: 'RedLine',
    skill: 'redline-review',
    priority: FLASHMOB_PIPELINE_PRIORITY.redline,
    lens: 'Hard legal, privacy, licensing, and policy boundary sharpening',
    firstPrinciplesQuestion: 'Which hard legal/privacy/data-minimization constraint turns into a competitive trust advantage if designed in from day one?',
    allowedInWave1Divergence: false,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['privacy/compliance design', 'Wave 2 hard-constraint sharpen', 'data handling review'],
  }),
  measureup: Object.freeze({
    id: 'measureup',
    handle: 'MeasureUp',
    skill: 'measureup',
    priority: FLASHMOB_PIPELINE_PRIORITY.measureup,
    lens: 'Leading indicators, falsifiable experiments, and instrumented feedback loops',
    firstPrinciplesQuestion: 'What is the cheapest 1-day falsifiable experiment or leading metric that proves whether this idea actually works?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['experiment design', 'telemetry/KPI framing', 'A/B hypothesis testing'],
  }),
  pacemaker: Object.freeze({
    id: 'pacemaker',
    handle: 'PaceMaker',
    skill: 'pacemaker',
    priority: FLASHMOB_PIPELINE_PRIORITY.pacemaker,
    lens: 'Sequencing, smallest shippable slice, and dependency removal',
    firstPrinciplesQuestion: 'What is the 20% slice that unlocks 80% of learning this week while keeping all reversible doors open?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['roadmap sequencing', 'de-risking large launches', 'slice ordering'],
  }),
  dealmaker: Object.freeze({
    id: 'dealmaker',
    handle: 'DealMaker',
    skill: 'dealmaker',
    priority: FLASHMOB_PIPELINE_PRIORITY.dealmaker,
    lens: 'Buyer objections, enterprise adoption blockers, and packaging clarity',
    firstPrinciplesQuestion: 'What stops a real buyer or champion from saying yes in 5 minutes, and what small modification removes that objection?',
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: false,
    standaloneTriggers: ['B2B/enterprise packaging', 'buyer objection discovery', 'commercial positioning'],
  }),
  tinfoil: Object.freeze({
    id: 'tinfoil',
    handle: 'TinFoil',
    skill: 'tinfoil-audit',
    priority: FLASHMOB_PIPELINE_PRIORITY.tinfoil,
    lens: 'Trust boundaries, attacker incentives, and zero-trust structural simplification',
    firstPrinciplesQuestion: 'What trust assumption can we eliminate structurally so an entire class of attacks becomes impossible?',
    allowedInWave1Divergence: false,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['threat-model hypotheses', 'audit Stage 1->2 spark', 'trust-boundary design'],
  }),
  cipherpunk: Object.freeze({
    id: 'cipherpunk',
    handle: 'CipherPunk',
    skill: 'cipherpunk-audit',
    priority: FLASHMOB_PIPELINE_PRIORITY.cipherpunk,
    lens: 'Cryptographic agility, verifiable provenance, and post-quantum resilience',
    firstPrinciplesQuestion: 'Where are we relying on implicit trust instead of verifiable, algorithm-agile cryptographic envelopes?',
    allowedInWave1Divergence: false,
    allowedInWave2Sharpen: true,
    standaloneTriggers: ['crypto boundary review', 'attestation/signing design', 'PQC migration options'],
  }),
});

const ALL_PERSONA_IDS = Object.freeze(Object.keys(PERSONA_MICROSPARK_LENSES));

const DEFAULT_MICROSPARK_CONFIG = Object.freeze({
  schema: MICROSPARK_CONFIG_SCHEMA,
  schemaVersion: MICROSPARK_CONFIG_VERSION,
  enabled: true,
  defaultMode: 'auto',
  standaloneEnabled: true,
  defaultLensMode: 'balanced',
  personas: Object.freeze({}),
});

const VALID_IDEA_ID_RE = /^[A-Z0-9][A-Z0-9_-]{0,23}$/;

function getPersonaLens(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(PERSONA_MICROSPARK_LENSES, id)
    ? PERSONA_MICROSPARK_LENSES[id]
    : null;
}

let _domainForgeMod = null;
function getDomainForge() {
  if (!_domainForgeMod) {
    _domainForgeMod = require('./domain-forge');
  }
  return _domainForgeMod;
}

function resolveEffectiveBrainstormEnv(env, configDir) {
  const baseEnv = env && typeof env === 'object' ? env : process.env;
  if (typeof configDir === 'string' && configDir.trim()) {
    return { ...baseEnv, CREW_CONFIG_DIR: path.resolve(configDir.trim()) };
  }
  return baseEnv;
}

const CUSTOM_LENS_DOMAIN_RE = /^[a-z][a-z0-9-]{0,26}[a-z0-9]\.[a-z0-9][a-z0-9-]{0,32}[a-z0-9]$/;
const VALID_FORGED_LENS_ARCHETYPES = new Set([
  'strategist',
  'investigator',
  'producer',
  'verifier',
  'synthesizer',
]);

let _domainForgeForBrainstorm = null;
function getDomainForgeForBrainstorm() {
  if (!_domainForgeForBrainstorm) {
    _domainForgeForBrainstorm = require('./domain-forge');
  }
  return _domainForgeForBrainstorm;
}

function neutralizeBoardCommentMarkers(raw) {
  return String(raw ?? '').replaceAll('<!--', '< !--').replaceAll('-->', '-- >');
}

function sanitizeCustomLensHandle(rawHandle, fallbackId) {
  const neutralized = neutralizeBoardCommentMarkers(sanitizeInline(rawHandle || fallbackId, 72));
  let cleaned = '';
  let prevSpace = false;
  for (let i = 0; i < neutralized.length; i += 1) {
    const ch = neutralized.charCodeAt(i);
    const isAlnum = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57);
    const isPunct = ch === 46 || ch === 95 || ch === 45;
    if (isAlnum || isPunct) {
      cleaned += neutralized[i];
      prevSpace = false;
    } else if (ch === 32 && cleaned.length > 0 && !prevSpace) {
      cleaned += ' ';
      prevSpace = true;
    }
    if (cleaned.length >= 64) break;
  }
  return cleaned.trim();
}

function buildCustomAgentLens(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const id = typeof spec.id === 'string' ? spec.id.trim().toLowerCase() : '';
  if (!id || !slugOk(id) || getPersonaLens(id) || FORBIDDEN_WAVE1_DIVERGERS.has(id)) return null;
  const df = getDomainForgeForBrainstorm();
  if (!df.validateCustomAgentId(id).ok) return null;

  const hasExplicitArchetype =
    spec.archetype !== undefined && spec.archetype !== null && String(spec.archetype).trim() !== '';
  const archetype = hasExplicitArchetype ? String(spec.archetype).trim().toLowerCase() : 'investigator';
  if (!VALID_FORGED_LENS_ARCHETYPES.has(archetype)) return null;

  const isVerifier = archetype === 'verifier';
  if (
    isVerifier &&
    (spec.writesAllowed === true ||
      spec.writes_allowed === true ||
      (Number.isInteger(spec.priority) && spec.priority < 60))
  ) {
    return null;
  }

  const handle = sanitizeCustomLensHandle(spec.handle || spec.name || id, id);
  if (!handle || !df.validateCustomHandle(handle).ok) return null;

  const hasExplicitDomain =
    spec.domain !== undefined && spec.domain !== null && String(spec.domain).trim() !== '';
  const domain = hasExplicitDomain ? String(spec.domain).trim().toLowerCase() : 'general.specialist';
  if (domain.length > 64 || !CUSTOM_LENS_DOMAIN_RE.test(domain)) return null;

  const defaultPrio = isVerifier ? 65 : archetype === 'strategist' ? 25 : archetype === 'synthesizer' ? 80 : 45;
  const priority = Number.isInteger(spec.priority)
    ? isVerifier
      ? Math.max(60, spec.priority)
      : spec.priority
    : defaultPrio;
  const rawLensQ =
    spec.microsparkLens ||
    spec.microspark_lens ||
    `Which governing ${domain} assumption or invariant breaks first if nominal conditions fail?`;

  const rawPathCandidate = spec.path !== undefined && spec.path !== null ? spec.path : spec.agentPath;
  let agentPath = null;
  if (rawPathCandidate !== undefined && rawPathCandidate !== null && String(rawPathCandidate).trim() !== '') {
    if (typeof rawPathCandidate !== 'string') return null;
    const trimmedPath = rawPathCandidate.trim();
    if (
      trimmedPath.length > 260 ||
      trimmedPath.includes('\0') ||
      /[\x00-\x1f\x7f]/.test(trimmedPath) ||
      trimmedPath.includes('<!--') ||
      trimmedPath.includes('-->') ||
      trimmedPath.split(/[\\/]+/).includes('..')
    ) {
      return null;
    }
    agentPath = trimmedPath;
  }

  return Object.freeze({
    id,
    handle,
    skill: id,
    domain,
    archetype,
    priority,
    forged: true,
    ...(agentPath ? { agentPath } : {}),
    lens: `${domain} (${archetype})`,
    firstPrinciplesQuestion: neutralizeBoardCommentMarkers(sanitizeInline(rawLensQ, 240)),
    // HARD GUARDRAIL: Forged `verifier` archetypes MUST NEVER participate in Wave-1 blind divergence!
    allowedInWave1Divergence: !isVerifier,
    allowedInWave2Sharpen: true,
    isHardVerifier: isVerifier,
    standaloneTriggers: Object.freeze([domain]),
  });
}

function domainMatchesPromptOrTarget(agentDomain, promptLower, explicitDomain) {
  const dom = String(agentDomain || '').trim().toLowerCase();
  if (!dom) return false;
  if (explicitDomain) {
    const exp = String(explicitDomain).trim().toLowerCase();
    if (exp && (dom === exp || dom.startsWith(`${exp}.`))) return true;
  }
  if (!promptLower) return false;
  if (promptLower.includes(dom)) return true;
  const parts = dom.split('.');
  const specialty = parts[1] || '';
  if (!specialty) return false;
  if (promptLower.includes(specialty) || promptLower.includes(specialty.replace(/-/g, ' '))) {
    return true;
  }
  const tokens = specialty.split('-').filter((t) => t.length >= 3);
  if (tokens.length >= 2) {
    let hitCount = 0;
    for (const tok of tokens) {
      if (promptLower.includes(tok)) hitCount += 1;
    }
    if (hitCount >= 2) return true;
  }
  return false;
}

function resolveCustomBrainstormLenses({
  prompt = '',
  customAgents = null,
  domain = null,
  requestedPersonas = null,
  cwd = null,
  slug = null,
  configDir = null,
  env = process.env,
} = {}) {
  const effectiveEnv = resolveEffectiveBrainstormEnv(env, configDir);
  const promptLower = String(prompt || '').toLowerCase();
  const explicitIds = new Set();
  const inlineObjects = [];
  let discoverAllRequested = false;

  if (customAgents === true || customAgents === 'all') {
    discoverAllRequested = true;
  } else if (typeof customAgents === 'string' && customAgents.trim()) {
    for (const part of customAgents.split(',')) {
      const clean = part.trim().toLowerCase();
      if (clean === 'all' || clean === 'true') discoverAllRequested = true;
      else if (clean) explicitIds.add(clean);
    }
  } else if (Array.isArray(customAgents)) {
    for (const item of customAgents) {
      if (typeof item === 'string' && item.trim()) {
        explicitIds.add(item.trim().toLowerCase());
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        inlineObjects.push(item);
        if (typeof item.id === 'string' && item.id.trim()) {
          explicitIds.add(item.id.trim().toLowerCase());
        }
      }
    }
  }

  if (Array.isArray(requestedPersonas)) {
    for (const raw of requestedPersonas) {
      const rawClean = String(raw ?? '').trim().toLowerCase().replace(/^[@/]+/, '');
      const clean = normalizePersonaId(raw);
      if (rawClean && !getPersonaLens(rawClean) && !getPersonaLens(clean)) {
        explicitIds.add(rawClean);
      }
      if (clean && !getPersonaLens(clean)) {
        explicitIds.add(clean);
      }
    }
  }

  const shouldDiscover =
    discoverAllRequested ||
    explicitIds.size > 0 ||
    Boolean(domain) ||
    Boolean(cwd) ||
    Boolean(configDir) ||
    Boolean(env && env !== process.env);

  let discovered = [];
  if (shouldDiscover) {
    try {
      const res = getDomainForge().discoverCustomAgents({
        cwd: cwd || process.cwd(),
        slug: slug || undefined,
        env: effectiveEnv,
      });
      discovered = Array.isArray(res) ? res : (res && Array.isArray(res.agents) ? res.agents : []);
    } catch (err) {
      if (err && /symlink|PathTraversal|PathEscape/i.test(String(err.code || err.message || ''))) {
        throw err;
      }
      discovered = [];
    }
  }

  const byId = new Map();
  const matchedIds = new Set();

  for (const obj of inlineObjects) {
    const lens = buildCustomAgentLens(obj);
    if (!lens) continue;
    byId.set(lens.id, lens);
    matchedIds.add(lens.id);
  }

  for (const ag of discovered) {
    const lens = buildCustomAgentLens(ag);
    if (!lens || byId.has(lens.id)) {
      if (lens && explicitIds.has(lens.id)) matchedIds.add(lens.id);
      continue;
    }
    byId.set(lens.id, lens);
    const explicitlyNamed =
      discoverAllRequested ||
      explicitIds.has(lens.id) ||
      explicitIds.has(lens.handle.toLowerCase());
    if (explicitlyNamed || domainMatchesPromptOrTarget(lens.domain, promptLower, domain)) {
      matchedIds.add(lens.id);
    }
  }

  return { byId, matchedIds, explicitIds };
}

function scrubWellFormedUtf16(raw) {
  const s = String(raw ?? '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += s[i] + s[i + 1];
          i += 1;
          continue;
        }
      }
      out += ' ';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += ' ';
    } else {
      out += s[i];
    }
  }
  return out;
}

function truncateUtf8WithEllipsis(raw, maxBytes) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return '';
  const clean = scrubWellFormedUtf16(raw);
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  if (maxBytes <= 3) return '.'.repeat(maxBytes);
  const targetBytes = maxBytes - 3;
  let acc = '';
  let usedBytes = 0;
  for (const cp of clean) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (usedBytes + cpBytes > targetBytes) break;
    acc += cp;
    usedBytes += cpBytes;
  }
  return `${acc.trimEnd()}...`;
}

function sanitizeInline(raw, maxLen = 200) {
  const s = scrubWellFormedUtf16(raw).trim();
  if (!s || maxLen <= 0) return '';
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      out += s[i] + s[i + 1];
      i += 1;
    } else {
      out += code <= 0x1f || code === 0x7f ? ' ' : s[i];
    }
    if (out.length >= maxLen + 16) break;
  }
  const collapsed = out.split(/\s+/).filter(Boolean).join(' ');
  if (collapsed.length <= maxLen) return collapsed;
  if (maxLen <= 3) return '.'.repeat(maxLen);
  let cut = Math.max(0, maxLen - 3);
  if (cut > 0) {
    const prev = collapsed.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${collapsed.slice(0, cut).trimEnd()}...`;
}

function normalizePersonaId(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/^[@/]+/, '');
  if (!cleaned) return '';
  if (getPersonaLens(cleaned)) {
    return cleaned;
  }
  for (const id of ALL_PERSONA_IDS) {
    if (cleaned.startsWith(`${id}-`) || cleaned.startsWith(`${id}_`)) {
      return id;
    }
  }
  return cleaned;
}

function normalizeBoardAuthorPersonaId(raw, handleToPersonaMap = null) {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/^[@/]+/, '');
  if (!cleaned) return '';
  if (handleToPersonaMap && handleToPersonaMap.has(cleaned)) {
    return handleToPersonaMap.get(cleaned);
  }
  if (getPersonaLens(cleaned)) {
    return cleaned;
  }
  for (const id of ALL_PERSONA_IDS) {
    if (cleaned.startsWith(`${id}-`) || cleaned.startsWith(`${id}_`)) {
      return id;
    }
  }
  for (const suffix of ['-spark', '-remix', '-deepen']) {
    if (cleaned.endsWith(suffix)) {
      const stem = cleaned.slice(0, -suffix.length);
      if (slugOk(stem)) return stem;
    }
  }
  return cleaned;
}

function makeBoundedMemberHandle(id, suffix, usedHandles = null) {
  const maxStem = Math.max(1, 48 - suffix.length);
  const baseStem = stripTrailingDashes(String(id || '').slice(0, maxStem)) || 'agent';
  let candidate = `${baseStem}${suffix}`;
  if (usedHandles) {
    let disambig = 2;
    while (usedHandles.has(candidate)) {
      const tag = `-${disambig}`;
      const tagStem = stripTrailingDashes(String(id || '').slice(0, Math.max(1, 48 - suffix.length - tag.length))) || 'agent';
      candidate = `${tagStem}${tag}${suffix}`;
      disambig += 1;
    }
    usedHandles.add(candidate);
  }
  return candidate;
}

function stripTrailingDashes(raw) {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 45) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

function validateBrainstormSlug(rawName, label = 'brainstorm name') {
  const clean = String(rawName ?? '').trim().toLowerCase();
  if (!clean || !slugOk(clean)) {
    throw new Error(`Invalid ${label} "${rawName}": must be a lowercase slug`);
  }
  return clean;
}

function slugifyBrainstormName(rawPrompt, explicitName) {
  if (typeof explicitName === 'string' && explicitName.trim()) {
    return validateBrainstormSlug(explicitName, 'brainstorm name');
  }
  const tokens = String(rawPrompt || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 5);
  const candidate = stripTrailingDashes(`bs-${tokens.join('-') || 'session'}`.slice(0, 48));
  return slugOk(candidate) ? candidate : 'bs-session';
}

function resolveSafeBrainstormCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    throw new Error('Invalid brainstorm working directory: expected non-empty path without null bytes');
  }
  const resolvedCwd = path.resolve(cwd.trim());
  assertNoAncestorSymlinks(resolvedCwd, 'brainstorm working directory');
  assertNotSymlinkIfExists(resolvedCwd, 'brainstorm working directory');
  return resolvedCwd;
}

function assertSafeRepoRelativePath(cwd, relOrAbsPath, label = 'path') {
  if (typeof relOrAbsPath !== 'string' || !relOrAbsPath.trim() || relOrAbsPath.includes('\0')) {
    throw new Error(`Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmed = relOrAbsPath.trim();
  if (trimmed.split(/[\\/]+/).some((seg) => seg === '..')) {
    throw new Error(`Refusing path traversal ("..") in ${label}: ${trimmed}`);
  }
  const resolvedCwd = resolveSafeBrainstormCwd(cwd);
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedCwd, trimmed);
  const rel = path.relative(resolvedCwd, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing ${label} outside workspace root: ${trimmed}`);
  }
  assertNoAncestorSymlinks(abs, label, resolvedCwd);
  assertNotSymlinkIfExists(abs, label);
  return { abs, rel: rel.replace(/\\/g, '/') };
}

function parseBoolEnv(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false;
  if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true;
  return null;
}

// ============================================================================
// 1. PORTABLE MICRO-SPARK TOGGLE CONFIG ($CREW_CONFIG_DIR/microspark.json)
// ============================================================================

function resolveMicroSparkConfigPath(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  const cfgPath = path.join(cfgDir, 'microspark.json');
  assertNoAncestorSymlinks(cfgPath, 'microspark.json');
  assertNotSymlinkIfExists(cfgPath, 'microspark.json');
  return { cfgDir, cfgPath };
}

function normalizeMicroSparkConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_MICROSPARK_CONFIG.enabled;
  const defaultMode = VALID_SPARK_MODES.includes(String(src.defaultMode || '').toLowerCase())
    ? String(src.defaultMode).toLowerCase()
    : DEFAULT_MICROSPARK_CONFIG.defaultMode;
  const standaloneEnabled =
    typeof src.standaloneEnabled === 'boolean'
      ? src.standaloneEnabled
      : DEFAULT_MICROSPARK_CONFIG.standaloneEnabled;
  const defaultLensMode = VALID_LENS_MODES.includes(String(src.defaultLensMode || '').toLowerCase())
    ? String(src.defaultLensMode).toLowerCase()
    : DEFAULT_MICROSPARK_CONFIG.defaultLensMode;

  const personas = {};
  if (src.personas && typeof src.personas === 'object' && !Array.isArray(src.personas)) {
    for (const [k, v] of Object.entries(src.personas)) {
      const id = normalizePersonaId(k);
      if ((Object.prototype.hasOwnProperty.call(PERSONA_MICROSPARK_LENSES, id) || slugOk(id)) && typeof v === 'boolean') {
        personas[id] = v;
      }
    }
  }

  return {
    schema: MICROSPARK_CONFIG_SCHEMA,
    schemaVersion: MICROSPARK_CONFIG_VERSION,
    enabled,
    defaultMode,
    standaloneEnabled,
    defaultLensMode,
    personas,
    ...(typeof src.updatedAtUtc === 'string' && src.updatedAtUtc ? { updatedAtUtc: src.updatedAtUtc } : {}),
  };
}

function readMicroSparkConfig(env = process.env) {
  const { cfgPath } = resolveMicroSparkConfigPath(env);
  let persisted = null;
  let exists = false;
  if (fs.existsSync(cfgPath)) {
    exists = true;
    const raw = readRegularFileBounded(cfgPath, MAX_MICROSPARK_CONFIG_BYTES, 'microspark.json');
    persisted = JSON.parse(raw);
  }
  const cfg = normalizeMicroSparkConfig(persisted || {});

  // Runtime env overrides (never mutate disk)
  const rawSparkEnv = typeof env.CREW_MICROSPARK === 'string' ? env.CREW_MICROSPARK.trim().toLowerCase() : '';
  let envOverride = null;
  if (rawSparkEnv === '0' || rawSparkEnv === 'off' || rawSparkEnv === 'false') {
    cfg.enabled = false;
    cfg.defaultMode = 'off';
    envOverride = 'off';
  } else if (rawSparkEnv === '1' || rawSparkEnv === 'on' || rawSparkEnv === 'true') {
    cfg.enabled = true;
    cfg.defaultMode = 'on';
    envOverride = 'on';
  } else if (rawSparkEnv === 'auto') {
    cfg.enabled = true;
    cfg.defaultMode = 'auto';
    envOverride = 'auto';
  }
  const standaloneEnv = parseBoolEnv(env.CREW_MICROSPARK_STANDALONE);
  if (standaloneEnv !== null) {
    cfg.standaloneEnabled = standaloneEnv;
  }

  return {
    ...cfg,
    exists,
    envOverride,
  };
}

function saveMicroSparkConfig(partial = {}, env = process.env) {
  const { cfgDir, cfgPath } = resolveMicroSparkConfigPath(env);
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(cfgPath, 'microspark.json');
  return withExclusiveLock(
    cfgPath,
    () => {
      assertNoAncestorSymlinks(cfgPath, 'microspark.json');
      assertNotSymlinkIfExists(cfgPath, 'microspark.json');
      let existing = {};
      if (fs.existsSync(cfgPath)) {
        existing = JSON.parse(
          readRegularFileBounded(cfgPath, MAX_MICROSPARK_CONFIG_BYTES, 'microspark.json')
        );
      }
      const mergedPersonas = {
        ...(existing.personas && typeof existing.personas === 'object' ? existing.personas : {}),
        ...(partial.personas && typeof partial.personas === 'object' ? partial.personas : {}),
      };
      const next = normalizeMicroSparkConfig({
        ...existing,
        ...partial,
        personas: mergedPersonas,
        updatedAtUtc: new Date().toISOString(),
      });
      writeAtomicNoFollow(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'microspark.json', 0o600);
      return next;
    },
    { label: 'microspark.json', stopDir: null }
  );
}

function resetMicroSparkConfig(env = process.env) {
  const { cfgDir, cfgPath } = resolveMicroSparkConfigPath(env);
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(cfgPath, 'microspark.json');
  return withExclusiveLock(
    cfgPath,
    () => {
      assertNoAncestorSymlinks(cfgPath, 'microspark.json');
      assertNotSymlinkIfExists(cfgPath, 'microspark.json');
      const next = normalizeMicroSparkConfig({
        ...DEFAULT_MICROSPARK_CONFIG,
        personas: {},
        updatedAtUtc: new Date().toISOString(),
      });
      writeAtomicNoFollow(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'microspark.json', 0o600);
      return next;
    },
    { label: 'microspark.json', stopDir: null }
  );
}

/**
 * Enable, disable, or toggle Micro-Sparks globally or for specific Crew personas.
 */
function setMicroSparkEnabled({
  enabled,
  toggle = false,
  personas = null,
  standalone = undefined,
  defaultMode = undefined,
  defaultLensMode = undefined,
  env = process.env,
} = {}) {
  const current = readMicroSparkConfig(env);
  const patch = {};

  if (Array.isArray(personas) && personas.length > 0) {
    const personaPatch = {};
    for (const rawP of personas) {
      const id = normalizePersonaId(rawP);
      if (!getPersonaLens(id)) {
        throw new Error(
          `Unknown Crew persona "${rawP}" for Micro-Spark toggle (expected one of: ${ALL_PERSONA_IDS.join(', ')})`
        );
      }
      const hasPrevOwn =
        current.personas &&
        typeof current.personas === 'object' &&
        Object.prototype.hasOwnProperty.call(current.personas, id) &&
        typeof current.personas[id] === 'boolean';
      const prevEffective = hasPrevOwn ? current.personas[id] : current.enabled;
      personaPatch[id] = toggle ? !prevEffective : Boolean(enabled);
    }
    patch.personas = personaPatch;
  } else {
    patch.enabled = toggle ? !current.enabled : Boolean(enabled);
    if (defaultMode === undefined) {
      patch.defaultMode = patch.enabled
        ? current.defaultMode === 'off'
          ? 'auto'
          : current.defaultMode
        : 'off';
    }
  }

  if (typeof standalone === 'boolean') {
    patch.standaloneEnabled = standalone;
  }
  if (defaultMode !== undefined) {
    const dm = String(defaultMode).trim().toLowerCase();
    if (!VALID_SPARK_MODES.includes(dm)) {
      throw new Error(`Invalid Micro-Spark mode "${defaultMode}" (expected: ${VALID_SPARK_MODES.join(', ')})`);
    }
    patch.defaultMode = dm;
    if (!Array.isArray(personas) || personas.length === 0) {
      patch.enabled = dm !== 'off';
    }
  }
  if (defaultLensMode !== undefined) {
    const lm = String(defaultLensMode).trim().toLowerCase();
    if (!VALID_LENS_MODES.includes(lm)) {
      throw new Error(`Invalid lens mode "${defaultLensMode}" (expected: ${VALID_LENS_MODES.join(', ')})`);
    }
    patch.defaultLensMode = lm;
  }

  return saveMicroSparkConfig(patch, env);
}

/**
 * Determine whether Micro-Spark is enabled for a given persona (in standalone
 * mode or inside a Crew / CrewFlashMob wave).
 */
function isMicroSparkEnabledForPersona(
  personaId,
  {
    env = process.env,
    standalone = false,
    config = null,
    sparkFlag = null,
    isNativeBare = false,
    nativeBare = false,
    customLens = null,
  } = {}
) {
  if (isNativeBare === true || nativeBare === true) return false;
  const flag = typeof sparkFlag === 'string' && sparkFlag.trim() ? sparkFlag.trim().toLowerCase() : null;
  if (flag === 'off') return false;

  const id = normalizePersonaId(personaId);
  if (!getPersonaLens(id) && !(customLens && customLens.id === id)) return false;

  const cfg = config || readMicroSparkConfig(env);
  const personasMap = cfg && cfg.personas && typeof cfg.personas === 'object' ? cfg.personas : null;
  const hasPersonaOverride = Boolean(
    personasMap &&
      Object.prototype.hasOwnProperty.call(personasMap, id) &&
      typeof personasMap[id] === 'boolean'
  );

  // Explicit per-persona false in microspark.json stays muted across default, auto, and on
  if (hasPersonaOverride && personasMap[id] === false) {
    return false;
  }

  if (flag === 'on') {
    return true;
  }

  // Explicit --spark auto (Priority 2) overrides global disabled config / CREW_MICROSPARK=off (Priorities 3-4)
  if (!cfg.enabled && flag !== 'auto') {
    return false;
  }
  if (standalone && !cfg.standaloneEnabled) {
    return false;
  }
  if (hasPersonaOverride) {
    return personasMap[id];
  }
  return true;
}

function summarizeMicroSparkStatus(env = process.env) {
  const cfg = readMicroSparkConfig(env);
  const enabledPersonas = [];
  const disabledPersonas = [];
  for (const id of ALL_PERSONA_IDS) {
    if (isMicroSparkEnabledForPersona(id, { env, config: cfg })) {
      enabledPersonas.push(id);
    } else {
      disabledPersonas.push(id);
    }
  }
  return {
    schema: MICROSPARK_CONFIG_SCHEMA,
    enabled: cfg.enabled,
    defaultMode: cfg.defaultMode,
    standaloneEnabled: cfg.standaloneEnabled,
    defaultLensMode: cfg.defaultLensMode,
    envOverride: cfg.envOverride,
    persisted: cfg.exists,
    overrides: cfg.personas,
    enabledPersonaCount: enabledPersonas.length,
    disabledPersonaCount: disabledPersonas.length,
    disabledPersonas,
    toggleCommands: {
      disableAll: 'crew-flashmob microspark disable --json',
      enableAll: 'crew-flashmob microspark enable --json',
      togglePersona: 'crew-flashmob microspark toggle --persona <id> --json',
      standaloneOff: 'crew-flashmob microspark enable --standalone=false --json',
    },
  };
}

/**
 * Build a concise (`<= 512 B`, `0 B` when disabled) Micro-Spark directive for a
 * Crew persona working either standalone or inside a Crew/CrewFlashMob wave.
 */
function buildMicroSparkDirective(
  personaId,
  {
    env = process.env,
    standalone = false,
    contextKind = 'general',
    sparkFlag = null,
    config = null,
    maxBytes = MAX_MICROSPARK_DIRECTIVE_BYTES,
    isNativeBare = false,
    nativeBare = false,
    customLens = null,
  } = {}
) {
  if (isNativeBare === true || nativeBare === true) return '';
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return '';
  const id = normalizePersonaId(personaId);
  const meta = getPersonaLens(id) || (customLens && customLens.id === id ? customLens : null);
  if (!meta) return '';
  if (!isMicroSparkEnabledForPersona(id, { env, standalone, config, sparkFlag, isNativeBare, nativeBare, customLens: meta.forged ? meta : null })) {
    return '';
  }

  const safeContextKind = sanitizeInline(contextKind || 'general', 64) || 'general';
  const scopeTag = standalone ? 'standalone' : `crew/${safeContextKind}`;
  const raw =
    `Micro-Spark (${scopeTag}, toggleable via \`crew-flashmob microspark\`): ` +
    `Before locking your final answer, run ONE quick first-principles assumption check (${meta.handle} lens: ${meta.firstPrinciplesQuestion}) ` +
    `and emit 1-3 concise \`SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target=... | hypothesis=... | check=...\` lines only when an unstated assumption creates a real gap or cleaner simplification.`;

  return truncateUtf8WithEllipsis(raw, maxBytes);
}

/**
 * Create a pure `(personaId, role, meta) => string` resolver compatible with
 * `planFlashmob(req, { microSparkResolver })` and Funnel stages.
 * Emits `''` (0 bytes) when Micro-Spark is disabled globally or for that persona.
 */
function createMicroSparkResolver({
  env = process.env,
  contextKind = 'general',
  sparkFlag = null,
  active = null,
  isNativeBare = false,
  nativeBare = false,
  cwd = null,
  configDir = null,
  customAgents = null,
} = {}) {
  if (isNativeBare === true || nativeBare === true) {
    return () => '';
  }
  const effectiveEnv = resolveEffectiveBrainstormEnv(env, configDir);
  const flag = typeof sparkFlag === 'string' && sparkFlag.trim() ? sparkFlag.trim().toLowerCase() : null;
  if (active === false || flag === 'off') {
    return () => '';
  }
  const cfg = readMicroSparkConfig(effectiveEnv);
  if (!cfg.enabled && flag !== 'on' && flag !== 'auto') {
    return () => '';
  }
  let discoveredCustom = null;
  const resolveForgedLens = (id, resolverMeta) => {
    if (resolverMeta && resolverMeta.forged) {
      return buildCustomAgentLens({
        id,
        handle: resolverMeta.handle || id,
        domain: resolverMeta.domain || 'general.specialist',
        archetype: resolverMeta.archetype || 'investigator',
        microsparkLens: resolverMeta.microsparkLens,
      });
    }
    if (!discoveredCustom) {
      discoveredCustom = resolveCustomBrainstormLenses({
        customAgents: customAgents || true,
        cwd,
        configDir,
        env: effectiveEnv,
      }).byId;
    }
    return discoveredCustom.get(id) || null;
  };
  return (personaId, role, resolverMeta) => {
    const id = normalizePersonaId(personaId);
    const builtin = getPersonaLens(id);
    const customLens = builtin ? null : resolveForgedLens(id, resolverMeta);
    if (!builtin && !customLens) return '';
    return buildMicroSparkDirective(id, {
      env: effectiveEnv,
      standalone: false,
      contextKind: role === 'verifier' ? 'testing' : contextKind,
      sparkFlag: flag,
      config: cfg,
      customLens,
    });
  };
}

/**
 * Return the canonical standalone + Crew Micro-Spark contract for one persona
 * or all 16 official Crew personas (so standalone persona skills & Crew Desktop
 * stay 100% parity-locked with CrewFlashMob).
 */
function buildStandalonePersonaContract(personaId = 'all', { env = process.env } = {}) {
  const cfg = readMicroSparkConfig(env);
  const targets =
    !personaId || String(personaId).trim().toLowerCase() === 'all'
      ? ALL_PERSONA_IDS
      : [normalizePersonaId(personaId)];

  const entries = [];
  for (const id of targets) {
    const meta = getPersonaLens(id);
    if (!meta) {
      throw new Error(`Unknown Crew persona "${personaId}" (expected one of: ${ALL_PERSONA_IDS.join(', ')}, all)`);
    }
    const enabledInCrew = isMicroSparkEnabledForPersona(id, { env, standalone: false, config: cfg });
    const enabledStandalone = isMicroSparkEnabledForPersona(id, { env, standalone: true, config: cfg });
    entries.push({
      id: meta.id,
      handle: meta.handle,
      skill: meta.skill,
      pipelinePriority: meta.priority,
      enabledInCrew,
      enabledStandalone,
      allowedInWave1Divergence: meta.allowedInWave1Divergence,
      allowedInWave2Sharpen: meta.allowedInWave2Sharpen,
      lens: meta.lens,
      firstPrinciplesQuestion: meta.firstPrinciplesQuestion,
      standaloneTriggers: [...meta.standaloneTriggers],
      outputFormat: SPARK_HYPOTHESIS_FORMAT_TEMPLATE,
      directivePreview: buildMicroSparkDirective(id, { env, standalone: true, config: cfg }),
      toggleCommands: {
        enable: `crew-flashmob microspark enable --persona ${id} --json`,
        disable: `crew-flashmob microspark disable --persona ${id} --json`,
        toggle: `crew-flashmob microspark toggle --persona ${id} --json`,
      },
    });
  }

  return {
    schema: MICROSPARK_CONFIG_SCHEMA,
    globalEnabled: cfg.enabled,
    standaloneEnabled: cfg.standaloneEnabled,
    defaultMode: cfg.defaultMode,
    defaultLensMode: cfg.defaultLensMode,
    count: entries.length,
    personas: entries,
  };
}

// ============================================================================
// 2. STAGE 0 FIRST-PRINCIPLES STRIP-DOWN & LENS SELECTION ($0.00 DETERMINISTIC)
// ============================================================================

const ASSUMPTION_CUE_RULES = Object.freeze([
  {
    re: /\b(dashboard|portal|admin panel|web ui|ui|screen|modal|page)\b/i,
    assumption: 'Requires a dedicated interactive UI/dashboard that users manually visit.',
  },
  {
    re: /\b(weekly|daily|monthly|cron|schedule|batch|periodic|report)\b/i,
    assumption: 'Must run on a fixed calendar cadence rather than event/exception triggers.',
  },
  {
    re: /\b(manual|form|config|configure|setting|input|fill out|enter)\b/i,
    assumption: 'Users must manually supply or configure data instead of inferring sensible defaults.',
  },
  {
    re: /\b(real[- ]?time|live|websocket|stream|sync|instant)\b/i,
    assumption: 'Requires continuous live synchronization rather than eventual/on-demand updates.',
  },
  {
    re: /\b(database|server|cloud|saas|microservice|queue|api|backend)\b/i,
    assumption: 'Requires always-on centralized server infrastructure rather than local-first or stateless mechanics.',
  },
  {
    re: /\b(subscription|per[- ]?seat|pricing|paywall|freemium|tier)\b/i,
    assumption: 'Must follow standard per-seat subscription packaging instead of outcome/usage alignment.',
  },
  {
    re: /\b(ai|llm|agent|chat|chatbot|prompt|copilot)\b/i,
    assumption: 'Requires an open-ended chat loop where the human drives every step instead of deterministic automation + targeted escalations.',
  },
  {
    re: /\b(test|audit|review|check|verify|coverage|bug|fix)\b/i,
    assumption: 'Checking happy-path contracts in isolation is sufficient without testing cross-boundary state, replays, or negative controls.',
  },
]);

const HARD_CONSTRAINT_CUES = Object.freeze([
  { re: /\b(privacy|pii|gdpr|hipaa|local[- ]?only|offline|air[- ]?gap|enclave)\b/i, text: 'Strict data residency / privacy boundaries cannot be violated.' },
  { re: /\b(zero[- ]?dep|no external|stdlib|offline)\b/i, text: 'Zero external runtime dependencies / self-contained execution.' },
  { re: /\b(latency|fast|low[- ]?latency|millisecond|budget|cheap|token)\b/i, text: 'Bounded latency, token burn, and cost envelopes must be respected.' },
  { re: /\b(security|auth|encrypt|crypto|compliance|legal|audit)\b/i, text: 'Security, cryptographic integrity, and compliance guarantees are non-negotiable.' },
  { re: /\b(backward[- ]?compat|existing|migration|zero[- ]?downtime)\b/i, text: 'Existing callers and persisted artifacts must stay compatible or migrate safely.' },
]);

/**
 * Deterministic Stage 0 First-Principles Strip-Down Frame (`<= 1 KiB`).
 * Extracts the irreducible goal, hard constraints, and 3..5 soft assumptions
 * (`A1..A5`) baked into the prompt so Wave 1 lenses can challenge them cleanly.
 */
function buildFirstPrinciplesFrame(prompt, { constraints = [], assumptions = [], mode = 'balanced' } = {}) {
  const cleanPrompt = sanitizeInline(prompt, 420);
  const hardConstraints = [];
  for (const c of Array.isArray(constraints) ? constraints : []) {
    const clean = sanitizeInline(c, 160);
    if (clean && !hardConstraints.includes(clean)) hardConstraints.push(clean);
  }
  for (const rule of HARD_CONSTRAINT_CUES) {
    if (rule.re.test(cleanPrompt) && !hardConstraints.includes(rule.text)) {
      hardConstraints.push(rule.text);
    }
  }
  if (hardConstraints.length === 0) {
    hardConstraints.push(
      'Solutions must deliver measurable value without unnecessary cognitive, operational, or cost overhead.'
    );
  }

  const softAssumptions = [];
  for (const a of Array.isArray(assumptions) ? assumptions : []) {
    const clean = sanitizeInline(a, 160);
    if (clean && !softAssumptions.includes(clean)) softAssumptions.push(clean);
  }
  for (const rule of ASSUMPTION_CUE_RULES) {
    if (rule.re.test(cleanPrompt) && !softAssumptions.includes(rule.assumption)) {
      softAssumptions.push(rule.assumption);
    }
    if (softAssumptions.length >= 5) break;
  }

  const fallbackAssumptions = [
    'The proposed solution form is the only way to achieve the underlying user outcome.',
    'The user must initiate and drive every step instead of exception-based or automatic triggers.',
    'All current scope/components are required in v1 rather than cutting to the core 20% loop.',
  ];
  for (const fb of fallbackAssumptions) {
    if (softAssumptions.length >= 3) break;
    if (!softAssumptions.includes(fb)) softAssumptions.push(fb);
  }

  return {
    mode: VALID_LENS_MODES.includes(mode) ? mode : 'balanced',
    irreducibleGoal: `Deliver the core underlying outcome behind: "${cleanPrompt || 'the user prompt'}" with minimum friction and maximum leverage.`,
    hardConstraints: hardConstraints.slice(0, 5).map((text, idx) => ({ id: `HC${idx + 1}`, text })),
    softAssumptions: softAssumptions.slice(0, 5).map((text, idx) => ({ id: `A${idx + 1}`, text })),
  };
}

function selectBrainstormLenses(
  prompt,
  {
    requestedPersonas = null,
    customAgents = null,
    domain = null,
    cwd = null,
    slug = null,
    configDir = null,
    withCritique = false,
    maxWave1 = 4,
    env = process.env,
  } = {}
) {
  const effectiveEnv = resolveEffectiveBrainstormEnv(env, configDir);
  const lower = String(prompt || '').toLowerCase();
  const cfg = readMicroSparkConfig(effectiveEnv);

  const hasCustomInput =
    Boolean(customAgents) ||
    Boolean(domain) ||
    Boolean(env && env !== process.env) ||
    (Array.isArray(requestedPersonas) && requestedPersonas.some((p) => !getPersonaLens(normalizePersonaId(p))));
  const customPool =
    hasCustomInput || Boolean(cwd) || Boolean(configDir)
      ? resolveCustomBrainstormLenses({
          prompt,
          customAgents,
          domain,
          requestedPersonas,
          cwd,
          slug,
          configDir,
          env: effectiveEnv,
        })
      : { byId: new Map(), matchedIds: new Set(), explicitIds: new Set() };

  const explicitRequestedSet = new Set(
    Array.isArray(requestedPersonas) ? requestedPersonas.map(normalizePersonaId).filter(Boolean) : []
  );

  const lookupLens = (id) => getPersonaLens(id) || customPool.byId.get(id) || null;
  const getPriority = (id) => {
    const m = lookupLens(id);
    return m && Number.isInteger(m.priority) ? m.priority : 999;
  };
  const customVerifierIds = new Set();
  const matchedCustomDivergers = [];
  const matchedCustomVerifiers = [];
  for (const [cid, cMeta] of customPool.byId.entries()) {
    if (cMeta.isHardVerifier || cMeta.archetype === 'verifier') {
      customVerifierIds.add(cid);
      if (customPool.matchedIds.has(cid)) {
        matchedCustomVerifiers.push(cid);
      }
    } else if (customPool.matchedIds.has(cid)) {
      matchedCustomDivergers.push(cid);
    }
  }

  let wave1 = [];
  if (Array.isArray(requestedPersonas) && requestedPersonas.length > 0) {
    for (const raw of requestedPersonas) {
      const id = normalizePersonaId(raw);
      const meta = lookupLens(id);
      if (!meta) continue;
      // HARD GUARDRAIL: adversarial/audit personas AND forged `verifier` archetypes
      // NEVER appear in Wave 1 blind divergence!
      if (FORBIDDEN_WAVE1_DIVERGERS.has(id) || customVerifierIds.has(id) || !meta.allowedInWave1Divergence) {
        continue;
      }
      if (!wave1.includes(id)) wave1.push(id);
    }
  }

  if (wave1.length === 0) {
    // Always lead with RainMaker (20) + PropellerHead (30) for value + mechanism first principles
    wave1 = ['rainmaker', 'propellerhead'];
    for (const cid of matchedCustomDivergers) {
      if (!wave1.includes(cid)) wave1.push(cid);
    }
    if (/\b(ui|ux|design|app|screen|flow|dashboard|onboarding|mobile|web)\b/.test(lower)) {
      wave1.push('hipster');
    }
    if (/\b(user|customer|support|team|workflow|pain|feedback|adoption|onboarding)\b/.test(lower)) {
      wave1.push('userchamp');
    }
    if (/\b(growth|launch|market|viral|share|brand|copy|story|docs|narrative)\b/.test(lower)) {
      wave1.push(/\b(growth|viral|distribution|acquisition)\b/.test(lower) ? 'cloutchaser' : 'storyteller');
    }
    if (/\b(scale|infra|deploy|latency|cloud|cost|ci|ops|pipeline)\b/.test(lower)) {
      wave1.push('infrasmith');
    }
    if (/\b(metric|experiment|kpi|measure|analytics|telemetry|test)\b/.test(lower)) {
      wave1.push('measureup');
    }
    if (/\b(sales|pricing|enterprise|b2b|deal|buyer|revenue)\b/.test(lower)) {
      wave1.push('dealmaker');
    }
    // Fill to at least 3-4 orthogonal lenses
    for (const fallback of ['hipster', 'userchamp', 'storyteller', 'measureup']) {
      if (wave1.length >= Math.max(3, Math.min(5, maxWave1))) break;
      if (!wave1.includes(fallback)) wave1.push(fallback);
    }
  } else {
    for (const cid of matchedCustomDivergers) {
      if (customPool.explicitIds && customPool.explicitIds.has(cid) && !wave1.includes(cid)) {
        wave1.push(cid);
      }
    }
  }

  const effectiveMaxWave1 = Math.max(2, Math.min(5, maxWave1));
  // Sort Wave 1 by canonical Crew pipelinePriority (rainmaker 20 -> strategist 25 -> propellerhead 30 -> investigator/producer 40..45 -> hipster 50 -> ...)
  // Ensure explicitly requested & matched custom divergers aren't squeezed out if cap is tight
  const sortedWave1 = [...new Set(wave1)].sort((a, b) => getPriority(a) - getPriority(b));
  if (sortedWave1.length > effectiveMaxWave1 && (explicitRequestedSet.size > 0 || matchedCustomDivergers.length > 0)) {
    const kept = [];
    for (const id of sortedWave1) {
      if (explicitRequestedSet.has(id) && kept.length < effectiveMaxWave1) {
        kept.push(id);
      }
    }
    for (const id of sortedWave1) {
      if ((id === 'rainmaker' || id === 'propellerhead' || matchedCustomDivergers.includes(id)) && !kept.includes(id)) {
        if (kept.length < effectiveMaxWave1) kept.push(id);
      }
    }
    for (const id of sortedWave1) {
      if (kept.length >= effectiveMaxWave1) break;
      if (!kept.includes(id)) kept.push(id);
    }
    wave1 = kept.sort((a, b) => getPriority(a) - getPriority(b));
  } else {
    wave1 = sortedWave1.slice(0, effectiveMaxWave1);
  }

  // Wave 2 cross-pollination & constructive sharpening (always post-divergence)
  const wave2 = ['rainmaker', 'propellerhead'];
  for (const cid of matchedCustomDivergers.slice(0, 2)) {
    if (!wave2.includes(cid)) wave2.push(cid);
  }
  if (withCritique || matchedCustomVerifiers.length > 0) {
    if (withCritique && (isMicroSparkEnabledForPersona('edgelord', { env: effectiveEnv, config: cfg }) || withCritique)) {
      wave2.push('edgelord');
    }
    if (withCritique && /\b(privacy|pii|gdpr|hipaa|legal|compliance|policy|license)\b/.test(lower)) {
      wave2.push('redline');
    }
    for (const vid of matchedCustomVerifiers.slice(0, 2)) {
      if (!wave2.includes(vid)) wave2.push(vid);
    }
  }

  return {
    wave1,
    wave2: [...new Set(wave2)].sort((a, b) => getPriority(a) - getPriority(b)),
    customLenses: customPool.byId,
    forbiddenWave1CustomVerifiers: [...customVerifierIds],
  };
}

// ============================================================================
// 3. MICRO-SPARK ROUTING DECISION & 1-SHOT SUB-METHOD PLANNER
// ============================================================================

const EXPLICIT_SPARK_PROMPT_RE =
  /\b(what are we missing|blind ?spots?|stress[- ]?test|edge cases?|alternative approaches?|first principles|micro[- ]?spark|brainstorm)\b/i;

/**
 * Deterministic `$0.00` decision for whether to trigger an embedded Micro-Spark
 * sub-method inside an existing Crew / CrewFlashMob workflow.
 */
function evaluateMicroSparkDecision({
  taskType = 'feature',
  topology = 'flashmob-lean',
  hasTrustBoundary = false,
  crossSubsystemEdges = 0,
  assumptionPairs = 0,
  hasConcurrencySignal = false,
  hasComplianceSignal = false,
  hasScopeTrapSignal = false,
  isRepairWave = false,
  retryAttempt = 0,
  prompt = '',
  sparkFlag = null,
  isNativeBare = false,
  nativeBare = false,
  env = process.env,
} = {}) {
  const cfg = readMicroSparkConfig(env);
  // Priority 1: Native Bare Harness Hard Floor (Contract §2.1) — always off / 0 B
  if (isNativeBare === true || nativeBare === true) {
    return {
      enabled: cfg.enabled,
      active: false,
      mode: 'off',
      triggerStage: null,
      reason: 'Disabled on native bare harness (0 B hard floor).',
      recommendedLenses: [],
      estimatedTokens: 0,
    };
  }
  const explicitFlag =
    typeof sparkFlag === 'string' && VALID_SPARK_MODES.includes(sparkFlag.trim().toLowerCase())
      ? sparkFlag.trim().toLowerCase()
      : null;
  const effectiveMode = explicitFlag || (cfg.enabled ? cfg.defaultMode : 'off');

  if (effectiveMode === 'off' || (!cfg.enabled && explicitFlag !== 'on' && explicitFlag !== 'auto')) {
    return {
      enabled: cfg.enabled,
      active: false,
      mode: 'off',
      triggerStage: null,
      reason:
        explicitFlag === 'off'
          ? 'Explicitly disabled via --spark off.'
          : 'Disabled in $CREW_CONFIG_DIR/microspark.json (or CREW_MICROSPARK=0).',
      recommendedLenses: [],
      estimatedTokens: 0,
    };
  }

  let active = false;
  let triggerStage = null;
  let reason = 'Skipped on low-complexity single-pass task (0 extra tokens).';
  let candidateLenses = ['propellerhead', 'neckbeard'];

  if (effectiveMode === 'on') {
    active = true;
    triggerStage =
      isRepairWave ? 'dispatch_repair'
        : topology === 'funnel' || taskType === 'audit' ? 'stage1_to_stage2'
          : topology === 'crew-rainmaker-gated' ? 'post_rainmaker_cutline'
            : 'pre_execution';
    reason = 'Explicitly enabled via --spark on (or defaultMode=on).';
    candidateLenses =
      isRepairWave
        ? ['propellerhead', 'edgelord']
        : topology === 'crew-rainmaker-gated'
          ? ['rainmaker', 'propellerhead']
          : ['propellerhead', 'neckbeard'];
  } else if (isRepairWave || Number(retryAttempt) >= 2) {
    active = true;
    triggerStage = 'dispatch_repair';
    reason = 'Retry / repair wave detected: triggering Root-Cause Inversion Micro-Spark to break tunnel vision.';
    candidateLenses = ['propellerhead', 'edgelord'];
  } else if (
    (topology === 'funnel' || taskType === 'audit') &&
    (crossSubsystemEdges > 0 || assumptionPairs > 0 || hasTrustBoundary)
  ) {
    active = true;
    triggerStage = 'stage1_to_stage2';
    reason = 'Cross-subsystem edges, assumption pairs, or trust boundaries present: triggering Stage 1->2 Hypothesis Micro-Spark.';
    candidateLenses = ['propellerhead', 'rainmaker', 'tinfoil'];
  } else if (topology === 'crew-rainmaker-gated' || hasScopeTrapSignal) {
    active = true;
    triggerStage = 'post_rainmaker_cutline';
    reason = 'Greenfield / multi-surface / scope-trap workload: triggering First-Principles Simplification Micro-Spark before locking slices.';
    candidateLenses = ['rainmaker', 'propellerhead'];
  } else if (
    topology !== 'single-freehand' &&
    (hasTrustBoundary || hasConcurrencySignal || hasComplianceSignal)
  ) {
    active = true;
    triggerStage = taskType === 'pr-review' ? 'pre_pr_review' : 'pre_test_design';
    reason = 'Trust-boundary, concurrency, or compliance cues detected: triggering Assumption-Breaking Test/Analysis Micro-Spark.';
    candidateLenses = ['propellerhead', 'neckbeard', 'edgelord'];
  } else if (EXPLICIT_SPARK_PROMPT_RE.test(String(prompt || ''))) {
    active = true;
    triggerStage = 'pre_execution';
    reason = 'Prompt explicitly requested blind spots, edge cases, or first-principles alternatives.';
    candidateLenses = ['rainmaker', 'propellerhead'];
  }

  // Filter candidate lenses by per-persona toggle in microspark.json (respecting pipelinePriority!)
  const enabledLenses = candidateLenses
    .filter((id) => isMicroSparkEnabledForPersona(id, { env, config: cfg, sparkFlag: explicitFlag }))
    .sort((a, b) => (PERSONA_MICROSPARK_LENSES[a].priority || 999) - (PERSONA_MICROSPARK_LENSES[b].priority || 999));

  if (active && enabledLenses.length === 0) {
    return {
      enabled: cfg.enabled,
      active: false,
      mode: effectiveMode,
      triggerStage: null,
      reason: 'Micro-Spark triggered, but all selected persona lenses are disabled in microspark.json.',
      recommendedLenses: [],
      estimatedTokens: 0,
    };
  }

  return {
    enabled: cfg.enabled,
    active,
    mode: effectiveMode,
    triggerStage: active ? triggerStage : null,
    reason,
    recommendedLenses: active ? enabledLenses : [],
    estimatedTokens: active ? enabledLenses.length * 3500 : 0,
  };
}

/**
 * Plan a compact, 1-shot, zero-tool Micro-Spark sub-pass for testing, audit,
 * architecture, PR review, repair waves, or standalone persona runs.
 */
function planMicroSpark({
  prompt,
  contextKind = 'general',
  contextSummary = '',
  host = 'codex',
  personas = null,
  customAgents = null,
  domain = null,
  slug = null,
  configDir = null,
  lensMode = null,
  cwd = null,
  env = process.env,
  sparkFlag = null,
  isNativeBare = false,
  nativeBare = false,
} = {}) {
  const effectiveEnv = resolveEffectiveBrainstormEnv(env, configDir);
  const cleanPrompt = sanitizeInline(prompt, 420);
  if (!cleanPrompt) {
    throw new Error('planMicroSpark requires a non-empty prompt');
  }
  const forceNativeBareOff = isNativeBare === true || nativeBare === true;
  const explicitFlag =
    typeof sparkFlag === 'string' && VALID_SPARK_MODES.includes(sparkFlag.trim().toLowerCase())
      ? sparkFlag.trim().toLowerCase()
      : null;
  const kind = VALID_SPARK_CONTEXTS.includes(String(contextKind || '').toLowerCase())
    ? String(contextKind).toLowerCase()
    : 'general';
  const cfg = readMicroSparkConfig(effectiveEnv);
  const mode = VALID_LENS_MODES.includes(String(lensMode || '').toLowerCase())
    ? String(lensMode).toLowerCase()
    : cfg.defaultLensMode;

  const isEnabled =
    !forceNativeBareOff &&
    (explicitFlag === 'on' || explicitFlag === 'auto' || (cfg.enabled && explicitFlag !== 'off'));
  const frame = buildFirstPrinciplesFrame(cleanPrompt, { mode });

  const customPool =
    customAgents ||
    domain ||
    cwd ||
    configDir ||
    (env && env !== process.env) ||
    (Array.isArray(personas) && personas.some((p) => !getPersonaLens(normalizePersonaId(p))))
      ? resolveCustomBrainstormLenses({
          prompt: cleanPrompt,
          customAgents,
          domain,
          requestedPersonas: personas,
          cwd,
          slug,
          configDir,
          env: effectiveEnv,
        })
      : { byId: new Map(), matchedIds: new Set(), explicitIds: new Set() };
  const lookupLens = (id) => getPersonaLens(id) || customPool.byId.get(id) || null;

  const defaultLensesByKind = {
    audit: ['propellerhead', 'rainmaker', 'tinfoil'],
    testing: ['propellerhead', 'neckbeard', 'edgelord'],
    architecture: ['rainmaker', 'propellerhead'],
    repair: ['propellerhead', 'edgelord'],
    'pr-review': ['propellerhead', 'neckbeard'],
    standalone: ['rainmaker', 'propellerhead'],
    general: ['rainmaker', 'propellerhead'],
  };
  let requested;
  if (Array.isArray(personas) && personas.length > 0) {
    requested = personas.map(normalizePersonaId).filter((id) => Boolean(lookupLens(id)));
  } else {
    requested = [...(defaultLensesByKind[kind] || ['rainmaker', 'propellerhead'])];
    for (const cid of customPool.matchedIds) {
      if (!requested.includes(cid)) requested.push(cid);
    }
  }

  const activeLenses = forceNativeBareOff
    ? []
    : requested
        .filter((id) => {
          const meta = lookupLens(id);
          return (
            meta &&
            isMicroSparkEnabledForPersona(id, {
              env: effectiveEnv,
              standalone: kind === 'standalone',
              config: cfg,
              sparkFlag: explicitFlag,
              customLens: meta.forged ? meta : null,
            })
          );
        })
        .sort((a, b) => ((lookupLens(a) && lookupLens(a).priority) || 999) - ((lookupLens(b) && lookupLens(b).priority) || 999))
        .slice(0, 3);

  const builtinActiveLenses = activeLenses.filter((id) => Boolean(getPersonaLens(id)));
  const skillPaths = resolvePersonaSkillPaths(
    effectiveEnv,
    host,
    builtinActiveLenses.map((id) => PERSONA_MICROSPARK_LENSES[id].skill)
  );
  const pluginDirs = resolvePersonaPluginDirs(effectiveEnv, host, builtinActiveLenses);
  const effectiveConfig = host === 'codex' ? resolveEffectiveCodexConfig({ env: effectiveEnv, cwd }) : null;
  const capabilities = host === 'codex' ? discoverHostCapabilities({ host: 'codex', env: effectiveEnv, cwd }) : null;

  const usedSparkHandles = new Set();
  const members = activeLenses.map((id) => {
    const meta = lookupLens(id);
    const memberHandle = makeBoundedMemberHandle(id, '-spark', usedSparkHandles);
    const skillPath = meta.forged ? meta.agentPath || null : skillPaths[meta.skill] || null;
    const executionPolicy =
      host === 'codex'
        ? selectRoleExecutionPolicy({
            host: 'codex',
            personaId: id,
            role: 'microspark',
            kind: 'worker',
            writes: false,
            taskClass: 'bounded',
            capabilities,
            effectiveConfig,
          })
        : null;
    const briefLines = [
      `Role: ${meta.handle} Micro-Spark (${kind}, 1-shot, read-only, zero tool calls).`,
      skillPath ? `Persona methodology: Read ${skillPath} directly with Read tool if needed (never invoke Skill tool).` : null,
      `Goal: ${frame.irreducibleGoal}`,
      `Hard constraints: ${frame.hardConstraints.map((c) => `${c.id}=${c.text}`).join(' | ')}`,
      `Soft assumptions to challenge: ${frame.softAssumptions.map((a) => `${a.id}=${a.text}`).join(' | ')}`,
      contextSummary ? `Compact context: ${sanitizeInline(contextSummary, 600)}` : null,
      `Your lens (${meta.handle}): ${meta.lens}. Core question: ${meta.firstPrinciplesQuestion}`,
      `Output strictly 3-5 single-line items using: ${SPARK_HYPOTHESIS_FORMAT_TEMPLATE}`,
      'Do NOT edit files, do NOT run shell commands, and do NOT emit readiness scores.',
    ].filter(Boolean);

    return {
      handle: memberHandle,
      personaId: id,
      displayName: meta.handle,
      kind: 'spark',
      writes: false,
      recommendedMaxTurns: 4,
      skill: meta.skill,
      ...(meta.forged ? { forged: true, domain: meta.domain, archetype: meta.archetype } : {}),
      ...(skillPath ? { skillPath } : {}),
      ...(!meta.forged && pluginDirs[id] ? { pluginDirs: [pluginDirs[id]] } : {}),
      ...(executionPolicy ? { executionPolicy } : {}),
      lens: meta.lens,
      brief: `${briefLines.join('\n')}\n`,
    };
  });

  return {
    schema: MICROSPARK_CONFIG_SCHEMA,
    mode: 'micro-spark',
    contextKind: kind,
    lensMode: mode,
    enabled: isEnabled && activeLenses.length > 0,
    host,
    writes: false,
    zeroToolLoop: true,
    estimatedTokens: activeLenses.length * 3500,
    firstPrinciplesFrame: frame,
    activePersonas: ['flashmob', ...builtinActiveLenses],
    pluginDirs: Object.values(pluginDirs),
    members,
  };
}

// ============================================================================
// 4. STANDALONE BRAINSTORM ENGINE (PLAN / SYNTHESIZE / DEEPEN / PROMOTE)
// ============================================================================

function inspectOptionalRepoContext(cwd, target) {
  if (!cwd || typeof cwd !== 'string') return null;
  const resolvedCwd = resolveSafeBrainstormCwd(cwd);
  if (!fs.existsSync(resolvedCwd)) return null;
  const targetRel = typeof target === 'string' && target.trim() ? target.trim() : '.';
  const safe = assertSafeRepoRelativePath(resolvedCwd, targetRel, 'brainstorm target');
  if (!fs.existsSync(safe.abs)) return null;

  const summary = {
    target: safe.rel || '.',
    topEntries: [],
    hasPackageJson: fs.existsSync(path.join(resolvedCwd, 'package.json')),
    hasCargoToml: fs.existsSync(path.join(resolvedCwd, 'Cargo.toml')),
    hasPyproject: fs.existsSync(path.join(resolvedCwd, 'pyproject.toml')),
    hasCrewGraph: fs.existsSync(path.join(resolvedCwd, '.crew', 'graph.json')),
  };
  try {
    const st = fs.lstatSync(safe.abs);
    if (st.isDirectory()) {
      summary.topEntries = fs
        .readdirSync(safe.abs)
        .filter((e) => !e.startsWith('.') && e !== 'node_modules' && e !== 'target' && e !== 'dist')
        .sort()
        .slice(0, 16);
    } else if (st.isFile()) {
      summary.topEntries = [safe.rel];
    }
  } catch {
    // Non-fatal lightweight sniff
  }
  return summary;
}

/**
 * Build a cut-down First-Principles Brainstorm plan (1-wave `--depth fast`,
 * 2-wave Diverge -> Remix `--depth standard|deep`), zero file ownership locks,
 * zero 1:4 build verifiers, strictly `writes: false`.
 */
function planBrainstorm({
  name = null,
  prompt,
  host = 'codex',
  mode = 'balanced',
  depth = 'standard',
  withCritique = false,
  personas = null,
  customAgents = null,
  domain = null,
  slug: forgeSlug = null,
  configDir = null,
  constraints = [],
  assumptions = [],
  cwd = null,
  target = null,
  writeArtifacts = false,
  env = process.env,
} = {}) {
  const effectiveEnv = resolveEffectiveBrainstormEnv(env, configDir);
  const cleanPrompt = sanitizeInline(prompt, 500);
  if (!cleanPrompt) {
    throw new Error('planBrainstorm requires a non-empty prompt');
  }
  const effectiveMode = VALID_LENS_MODES.includes(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'balanced';
  const effectiveDepth = VALID_BRAINSTORM_DEPTHS.includes(String(depth || '').toLowerCase())
    ? String(depth).toLowerCase()
    : 'standard';

  const slug = slugifyBrainstormName(cleanPrompt, name);
  const frame = buildFirstPrinciplesFrame(cleanPrompt, {
    constraints,
    assumptions,
    mode: effectiveMode,
  });
  const repoContext = cwd && target ? inspectOptionalRepoContext(cwd, target) : null;
  const lensSelection = selectBrainstormLenses(cleanPrompt, {
    requestedPersonas: personas,
    customAgents,
    domain,
    cwd,
    slug: forgeSlug || slug,
    configDir,
    withCritique: Boolean(withCritique),
    maxWave1: effectiveDepth === 'deep' ? 5 : 4,
    env: effectiveEnv,
  });

  const customLensMap = lensSelection.customLenses || new Map();
  const lookupLens = (id) => getPersonaLens(id) || customLensMap.get(id) || null;
  const isHardVerifierLens = (id) => {
    if (FORBIDDEN_WAVE1_DIVERGERS.has(id)) return true;
    const cm = customLensMap.get(id);
    return Boolean(cm && (cm.isHardVerifier || cm.archetype === 'verifier'));
  };

  const allNeededPersonas = [...new Set([...lensSelection.wave1, ...(effectiveDepth === 'fast' ? [] : lensSelection.wave2)])];
  const builtinNeededPersonas = allNeededPersonas.filter((id) => Boolean(getPersonaLens(id)));
  const skillPaths = resolvePersonaSkillPaths(
    effectiveEnv,
    host,
    builtinNeededPersonas.map((id) => PERSONA_MICROSPARK_LENSES[id].skill)
  );
  const pluginDirsMap = resolvePersonaPluginDirs(effectiveEnv, host, builtinNeededPersonas);
  const effectiveConfig = host === 'codex' ? resolveEffectiveCodexConfig({ env: effectiveEnv, cwd }) : null;
  const capabilities = host === 'codex' ? discoverHostCapabilities({ host: 'codex', env: effectiveEnv, cwd }) : null;

  const boardPath = `.crew/brainstorm/${slug}/board.md`;
  const sessionPath = `.crew/brainstorm/${slug}/session.json`;
  const wave1MaxTurns = effectiveDepth === 'deep' ? 14 : 10;
  const wave2MaxTurns = effectiveDepth === 'deep' ? 12 : 8;

  const modeDirective =
    effectiveMode === 'first-principles'
      ? 'Bias heavily (~75%) toward assumption-breaking first_principles / inversion / adjacent ideas citing breaks=A#, plus 1-2 crisp modifications.'
      : effectiveMode === 'refine'
        ? 'Focus (~75%) on high-leverage modifications and practical additions within the current frame, plus 1 bold assumption-breaker.'
        : 'Split output ~50/50 between practical modifications/additions inside the frame and first_principles/adjacent ideas that explicitly break A1..A5.';

  const buildMemberBrief = (id, waveNum) => {
    const meta = lookupLens(id);
    const skillPath = meta.forged ? meta.agentPath || null : skillPaths[meta.skill] || null;
    const isHardCritique = waveNum === 2 && isHardVerifierLens(id);
    const lines = [
      `Brainstorm Wave ${waveNum} (${waveNum === 1 ? 'Blind Divergence — DO NOT anchor on peer posts' : isHardCritique ? 'Constructive Hard-Constraint Sharpening' : 'Cross-Pollination & Reconstruction'}):`,
      `Persona: ${meta.handle} (${meta.lens})`,
      skillPath ? `Load methodology via direct file Read on: ${skillPath} (never use Skill tool on standby skills).` : null,
      `Prompt: ${cleanPrompt}`,
      `Irreducible Goal: ${frame.irreducibleGoal}`,
      `Hard Constraints (non-negotiable): ${frame.hardConstraints.map((c) => `${c.id}=${c.text}`).join(' | ')}`,
      `Soft Assumptions (challengeable): ${frame.softAssumptions.map((a) => `${a.id}=${a.text}`).join(' | ')}`,
      repoContext ? `Optional workspace grounding (${repoContext.target}): top entries=[${repoContext.topEntries.join(', ')}]` : 'Mode: prompt-only (no repository edits or code scanning required).',
      `First-Principles Question: ${meta.firstPrinciplesQuestion}`,
      waveNum === 1
        ? [
            modeDirective,
            `Emit 3-5 concise ideas using: ${IDEA_FORMAT_TEMPLATE}`,
            `Emit 1-2 blind-spot questions using: ${QUESTION_FORMAT_TEMPLATE}`,
          ].join('\n')
        : isHardCritique
          ? [
              `Read Wave 1 posts on ${boardPath}. Stress-test ideas ONLY against Hard Constraints (${frame.hardConstraints.map((c) => c.id).join(', ')}) — NEVER reject an idea just for breaking a soft convention!`,
              `Every challenge MUST propose a concrete tweak using: ${SHARPEN_FORMAT_TEMPLATE}`,
            ].join('\n')
          : [
              `Read Wave 1 posts on ${boardPath}. Combine strong sparks across personas into buildable hybrids and refine the best ideas.`,
              `Emit 2-4 remixes using: ${BUILD_ON_FORMAT_TEMPLATE}`,
              `Optionally emit 1-2 hard-constraint tweaks using: ${SHARPEN_FORMAT_TEMPLATE}`,
            ].join('\n'),
      'Rules: Strictly read-only (writes: false). Never emit numeric readiness scores or pass/fail verdicts.',
    ].filter(Boolean);
    return `${lines.join('\n')}\n`;
  };

  const usedSessionHandles = new Set();
  const buildWaveMembers = (ids, waveNum) =>
    ids.map((id) => {
      const meta = lookupLens(id);
      const memberHandle = makeBoundedMemberHandle(
        id,
        waveNum === 1 ? '-spark' : '-remix',
        usedSessionHandles
      );
      const skillPath = meta.forged ? meta.agentPath || null : skillPaths[meta.skill] || null;
      const executionPolicy =
        host === 'codex'
          ? selectRoleExecutionPolicy({
              host: 'codex',
              personaId: id,
              role: waveNum === 1 ? 'diverge' : 'remix',
              kind: 'worker',
              writes: false,
              taskClass: waveNum === 2 ? 'reasoning' : 'bounded',
              capabilities,
              effectiveConfig,
            })
          : null;
      return {
        handle: memberHandle,
        personaId: id,
        displayName: meta.handle,
        wave: waveNum,
        kind: waveNum === 1 ? 'diverger' : isHardVerifierLens(id) ? 'sharpener' : 'synthesizer',
        writes: false,
        recommendedMaxTurns: waveNum === 1 ? wave1MaxTurns : wave2MaxTurns,
        skill: meta.skill,
        ...(meta.forged ? { forged: true, domain: meta.domain, archetype: meta.archetype } : {}),
        ...(skillPath ? { skillPath } : {}),
        ...(!meta.forged && pluginDirsMap[id] ? { pluginDirs: [pluginDirsMap[id]] } : {}),
        ...(executionPolicy ? { executionPolicy } : {}),
        lens: meta.lens,
        brief: buildMemberBrief(id, waveNum),
      };
    });

  const wave1Members = buildWaveMembers(lensSelection.wave1, 1);
  const waves = [
    {
      wave: 1,
      phase: 'blind_divergence',
      flashmob: `${slug}-w1`,
      boardPath,
      isolatedFromPeers: true,
      recommendedMaxTurns: wave1MaxTurns,
      activePersonas: ['flashmob', ...lensSelection.wave1.filter((id) => Boolean(getPersonaLens(id)))],
      members: wave1Members,
    },
  ];

  if (effectiveDepth !== 'fast') {
    const wave2Members = buildWaveMembers(lensSelection.wave2, 2);
    waves.push({
      wave: 2,
      phase: 'cross_pollination_and_sharpen',
      flashmob: `${slug}-w2`,
      boardPath,
      isolatedFromPeers: false,
      recommendedMaxTurns: wave2MaxTurns,
      activePersonas: ['flashmob', ...lensSelection.wave2.filter((id) => Boolean(getPersonaLens(id)))],
      members: wave2Members,
    });
  }

  const allMembers = waves.flatMap((w) => w.members);
  const rosterLine = `Roster:${allMembers.map((m) => ` @${m.handle} ${m.kind}`).join('')}`;
  let seededBoard = appendBoardPost(
    '',
    slug,
    1,
    'coordinator',
    'all',
    [
      rosterLine,
      `Brainstorm: ${cleanPrompt}`,
      `Mode: ${effectiveMode} | Depth: ${effectiveDepth} | Critique: ${Boolean(withCritique)}`,
      `Goal: ${frame.irreducibleGoal}`,
      `Hard Constraints: ${frame.hardConstraints.map((c) => `${c.id}=${c.text}`).join(' ; ')}`,
      `Soft Assumptions: ${frame.softAssumptions.map((a) => `${a.id}=${a.text}`).join(' ; ')}`,
    ].join('\n')
  );
  let postNum = 2;
  for (const m of allMembers) {
    seededBoard = appendBoardPost(seededBoard, slug, postNum, 'coordinator', m.handle, m.brief);
    postNum += 1;
  }

  const forbiddenWave1List = [
    ...FORBIDDEN_WAVE1_DIVERGERS,
    ...(Array.isArray(lensSelection.forbiddenWave1CustomVerifiers)
      ? lensSelection.forbiddenWave1CustomVerifiers
      : []),
  ];

  const session = {
    schema: BRAINSTORM_SESSION_SCHEMA,
    mode: 'brainstorm',
    name: slug,
    prompt: cleanPrompt,
    host,
    lensMode: effectiveMode,
    depth: effectiveDepth,
    withCritique: Boolean(withCritique),
    writes: false,
    scoringDisabled: true,
    createdAtUtc: new Date().toISOString(),
    boardPath,
    sessionPath,
    ...(repoContext ? { repoContext } : {}),
    firstPrinciplesFrame: frame,
    pipelineOrdering: {
      coordinator: 'headhoncho',
      wave1Lead: lensSelection.wave1[0] || 'rainmaker',
      wave1Personas: lensSelection.wave1,
      wave2Personas: effectiveDepth === 'fast' ? [] : lensSelection.wave2,
      forbiddenWave1Personas: forbiddenWave1List,
    },
    activePersonas: ['flashmob', ...builtinNeededPersonas],
    pluginDirs: Object.values(pluginDirsMap),
    waveCount: waves.length,
    waves,
    board: seededBoard,
    nextCommands: {
      synthesize: `crew-flashmob brainstorm synthesize --name ${slug} --json`,
      deepen: `crew-flashmob brainstorm deepen --name ${slug} --picks IDEA-01,IDEA-02 --steer "<direction>" --json`,
      promote: `crew-flashmob brainstorm promote --name ${slug} --picks IDEA-01 --host ${host} --json`,
    },
  };

  if (writeArtifacts && cwd) {
    const resolvedCwd = resolveSafeBrainstormCwd(cwd);
    const safeSession = assertSafeRepoRelativePath(resolvedCwd, sessionPath, 'brainstorm session.json');
    const safeBoard = assertSafeRepoRelativePath(resolvedCwd, boardPath, 'brainstorm board.md');
    fs.mkdirSync(path.dirname(safeSession.abs), { recursive: true, mode: 0o700 });
    assertNoAncestorSymlinks(safeSession.abs, 'brainstorm session.json', resolvedCwd);
    const persistedSession = { ...session };
    delete persistedSession.board;
    writeAtomicNoFollow(safeSession.abs, `${JSON.stringify(persistedSession, null, 2)}\n`, 'brainstorm session.json', 0o600, resolvedCwd);
    if (!fs.existsSync(safeBoard.abs)) {
      writeAtomicNoFollow(safeBoard.abs, seededBoard, 'brainstorm board.md', 0o600, resolvedCwd);
    }
  }

  return session;
}

/**
 * O(N) linear parser for structured brainstorm & Micro-Spark lines (`IDEA`,
 * `QUESTION`, `BUILD_ON`, `SHARPEN`, `SPARK_HYPOTHESIS`).
 */
function parseStructuredPipeLine(line, prefix) {
  const trimmed = String(line || '').trim();
  const pLen = prefix.length;
  if (trimmed.length <= pLen + 1) return null;
  if (trimmed.slice(0, pLen).toUpperCase() !== prefix) return null;
  let idx = pLen;
  while (idx < trimmed.length && (trimmed[idx] === ' ' || trimmed[idx] === '\t')) idx += 1;
  if (trimmed[idx] !== '|') return null;

  const fields = Object.create(null);
  const parts = trimmed.slice(idx + 1).split('|');
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const k = seg.slice(0, eq).trim().toLowerCase().replace(/-/g, '_');
    const v = seg.slice(eq + 1).trim();
    if (k && v) fields[k] = v;
  }
  return fields;
}

function parseSparkLinesFromText(rawText, author = null, handleToPersonaMap = null) {
  const ideas = [];
  const questions = [];
  const buildOns = [];
  const sharpens = [];
  const hypotheses = [];

  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let ideaSeq = 0;
  let qSeq = 0;
  let spkSeq = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const ideaFields = parseStructuredPipeLine(trimmed, 'IDEA');
    if (ideaFields && (ideaFields.title || ideaFields.pitch)) {
      ideaSeq += 1;
      const rawKind = String(ideaFields.kind || 'addition').trim().toLowerCase().replace(/-/g, '_');
      const kind = VALID_IDEA_KINDS.includes(rawKind) ? rawKind : 'addition';
      const rawBreaks = String(ideaFields.breaks || 'none').trim();
      const breaksAssumptions =
        rawBreaks && rawBreaks.toLowerCase() !== 'none'
          ? rawBreaks.split(',').map((s) => sanitizeInline(s, 24)).filter(Boolean)
          : [];
      const rawCandidateId = ideaFields.id
        ? sanitizeInline(ideaFields.id, 24).toUpperCase()
        : `IDEA-${String(ideaSeq).padStart(2, '0')}`;
      const validId = VALID_IDEA_ID_RE.test(rawCandidateId) ? rawCandidateId : '';
      ideas.push({
        id: validId,
        kind,
        breaksAssumptions,
        title: sanitizeInline(ideaFields.title || ideaFields.pitch, 140),
        pitch: sanitizeInline(ideaFields.pitch || ideaFields.title, 360),
        upside: sanitizeInline(ideaFields.upside || '', 200),
        effort: sanitizeInline(ideaFields.effort || 'med', 16).toLowerCase(),
        author: author || sanitizeInline(ideaFields.lens || '', 48) || null,
        personaId: normalizeBoardAuthorPersonaId(author || ideaFields.lens || '', handleToPersonaMap),
      });
      if (ideas.length >= MAX_BRAINSTORM_IDEAS) break;
      continue;
    }

    const qFields = parseStructuredPipeLine(trimmed, 'QUESTION');
    if (qFields && qFields.title) {
      qSeq += 1;
      questions.push({
        id: sanitizeInline(qFields.id || `Q-${String(qSeq).padStart(2, '0')}`, 24).toUpperCase(),
        assumption: sanitizeInline(qFields.assumption || 'none', 24),
        title: sanitizeInline(qFields.title, 180),
        whyItMatters: sanitizeInline(qFields.why_it_matters || '', 240),
        author: author || null,
      });
      continue;
    }

    const buildFields = parseStructuredPipeLine(trimmed, 'BUILD_ON');
    if (buildFields && (buildFields.target || buildFields.pitch)) {
      const targets = String(buildFields.target || '')
        .split(',')
        .map((s) => sanitizeInline(s, 24).toUpperCase())
        .filter(Boolean);
      buildOns.push({
        targets,
        kind: sanitizeInline(buildFields.kind || 'remix', 24).toLowerCase(),
        pitch: sanitizeInline(buildFields.pitch || buildFields.note || '', 360),
        author: author || null,
        personaId: normalizeBoardAuthorPersonaId(author || '', handleToPersonaMap),
      });
      continue;
    }

    const sharpenFields = parseStructuredPipeLine(trimmed, 'SHARPEN');
    if (sharpenFields && (sharpenFields.target || sharpenFields.tweak)) {
      sharpens.push({
        target: sanitizeInline(sharpenFields.target || '', 24).toUpperCase(),
        hardConstraint: sanitizeInline(sharpenFields.hard_constraint || '', 24),
        blindspot: sanitizeInline(sharpenFields.blindspot || sharpenFields.risk || '', 240),
        tweak: sanitizeInline(sharpenFields.tweak || sharpenFields.mitigation || '', 240),
        author: author || null,
        personaId: normalizeBoardAuthorPersonaId(author || '', handleToPersonaMap),
      });
      continue;
    }

    const spkFields = parseStructuredPipeLine(trimmed, 'SPARK_HYPOTHESIS');
    if (spkFields && (spkFields.hypothesis || spkFields.target)) {
      spkSeq += 1;
      hypotheses.push({
        id: sanitizeInline(spkFields.id || `SPK-${String(spkSeq).padStart(2, '0')}`, 24).toUpperCase(),
        breaks: sanitizeInline(spkFields.breaks || 'none', 24),
        target: sanitizeInline(spkFields.target || 'system', 120),
        hypothesis: sanitizeInline(spkFields.hypothesis || '', 320),
        check: sanitizeInline(spkFields.check || '', 240),
        author: author || null,
        personaId: normalizeBoardAuthorPersonaId(author || '', handleToPersonaMap),
      });
    }
  }

  return { ideas, questions, buildOns, sharpens, hypotheses };
}

function renderBrainstormMarkdown(synthesis) {
  const lines = [
    `# Brainstorm Idea Map — ${synthesis.name}`,
    '',
    synthesis.prompt ? `> **Prompt:** ${synthesis.prompt}` : null,
    `> **Summary:** ${synthesis.counts.ideas} idea(s), ${synthesis.counts.buildOns} remix(es), ${synthesis.counts.sharpens} hard-constraint sharpening(s), ${synthesis.counts.questions} open question(s) across ${synthesis.participatingPersonas.length} Crew lens(es). *(Unscored generative synthesis — no readiness score or pass/fail gate.)*`,
    '',
  ].filter((x) => x !== null);

  if (synthesis.firstPrinciplesFrame) {
    const f = synthesis.firstPrinciplesFrame;
    lines.push('## Stage 0 · First-Principles Frame', '');
    lines.push(`- **Irreducible Goal:** ${f.irreducibleGoal}`);
    lines.push(`- **Hard Constraints:** ${(f.hardConstraints || []).map((c) => `\`${c.id}\` ${c.text}`).join(' · ')}`);
    lines.push(`- **Soft Assumptions Challenged:** ${(f.softAssumptions || []).map((a) => `\`${a.id}\` ${a.text}`).join(' · ')}`);
    lines.push('');
  }

  const renderBucket = (title, items) => {
    lines.push(`## ${title} (${items.length})`, '');
    if (items.length === 0) {
      lines.push('_None surfaced yet._', '');
      return;
    }
    for (const item of items) {
      const breaksTag = item.breaksAssumptions.length > 0 ? ` · breaks \`${item.breaksAssumptions.join(',')}\`` : '';
      const resTag = item.resonanceCount > 0 ? ` · **${item.resonanceCount} remix/sharpen(s)**` : '';
      lines.push(
        `- **\`${item.id}\` ${item.title}** (*${item.kind}*, effort=${item.effort}${breaksTag}${resTag}${item.author ? `, by @${item.author}` : ''})`
      );
      lines.push(`  - ${item.pitch}${item.upside ? ` — **Upside:** ${item.upside}` : ''}`);
      for (const b of item.buildOns || []) {
        lines.push(`  - **Remix (${b.kind}${b.author ? ` · @${b.author}` : ''}):** ${b.pitch}`);
      }
      for (const s of item.sharpens || []) {
        lines.push(`  - **Sharpen (${s.hardConstraint || 'hard constraint'}${s.author ? ` · @${s.author}` : ''}):** ${s.blindspot} -> **Tweak:** ${s.tweak}`);
      }
    }
    lines.push('');
  };

  renderBucket('Direct Modifications', synthesis.buckets.directModifications);
  renderBucket('High-Leverage Additions', synthesis.buckets.highLeverageAdditions);
  renderBucket('First-Principles Reframes (Assumption-Breakers)', synthesis.buckets.firstPrinciplesReframes);
  renderBucket('Adjacent Opportunities & Hybrids', synthesis.buckets.adjacentOpportunities);

  lines.push(`## Open Questions (${synthesis.questions.length})`, '');
  if (synthesis.questions.length === 0) {
    lines.push('_None recorded._', '');
  } else {
    for (const q of synthesis.questions) {
      lines.push(`- **\`${q.id}\` ${q.title}**${q.assumption && q.assumption !== 'none' ? ` *(assumption ${q.assumption})*` : ''}${q.whyItMatters ? ` — ${q.whyItMatters}` : ''}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Synthesize Wave 1 & Wave 2 brainstorm board posts into clustered buckets
 * ranked by cross-persona resonance. Never emits numeric readiness scores.
 */
function synthesizeBrainstorm({
  name = null,
  boardText = null,
  boardPath = null,
  sessionPath = null,
  cwd = process.cwd(),
  outPath = null,
} = {}) {
  const cleanName = name !== null && name !== undefined && String(name).trim() !== ''
    ? validateBrainstormSlug(name, 'brainstorm --name')
    : null;
  const needsDisk = Boolean(sessionPath || outPath || cleanName || (boardText === null && boardPath));
  const resolvedCwd = needsDisk ? resolveSafeBrainstormCwd(cwd || process.cwd()) : path.resolve(cwd || process.cwd());
  let session = null;
  const effectiveSessionPath = sessionPath || (cleanName ? `.crew/brainstorm/${cleanName}/session.json` : null);
  if (effectiveSessionPath) {
    const safeSession = assertSafeRepoRelativePath(resolvedCwd, effectiveSessionPath, 'brainstorm session.json');
    if (fs.existsSync(safeSession.abs)) {
      session = JSON.parse(readRegularFileBounded(safeSession.abs, MAX_BRAINSTORM_SESSION_BYTES, safeSession.rel, resolvedCwd));
    }
  }

  let rawBoard = typeof boardText === 'string' ? boardText : null;
  const effectiveBoardPath = boardPath || (session && session.boardPath) || (cleanName ? `.crew/brainstorm/${cleanName}/board.md` : null);
  if (rawBoard === null && effectiveBoardPath) {
    const safeBoard = assertSafeRepoRelativePath(resolvedCwd, effectiveBoardPath, 'brainstorm board.md');
    if (!fs.existsSync(safeBoard.abs)) {
      throw new Error(`Brainstorm board not found: ${safeBoard.rel}`);
    }
    rawBoard = readRegularFileBounded(safeBoard.abs, MAX_BRAINSTORM_BOARD_BYTES, safeBoard.rel, resolvedCwd);
  }
  if (!rawBoard) {
    throw new Error('synthesizeBrainstorm requires boardText, boardPath, or a saved brainstorm --name');
  }

  const handleToPersonaMap = new Map();
  if (session && Array.isArray(session.waves)) {
    for (const w of session.waves) {
      for (const m of (w && Array.isArray(w.members) ? w.members : [])) {
        if (m && typeof m.handle === 'string' && typeof m.personaId === 'string') {
          handleToPersonaMap.set(m.handle.toLowerCase(), m.personaId);
        }
      }
    }
  }

  const parsed = parseBoard(rawBoard);
  const allIdeas = [];
  const allQuestions = [];
  const allBuildOns = [];
  const allSharpens = [];
  const allHypotheses = [];
  const participatingSet = new Set();

  for (const post of parsed.posts || []) {
    if (!post || post.number <= 1 || post.from === 'coordinator') continue;
    participatingSet.add(normalizeBoardAuthorPersonaId(post.from, handleToPersonaMap) || post.from);
    const extracted = parseSparkLinesFromText(post.body, post.from, handleToPersonaMap);
    if (allIdeas.length < MAX_BRAINSTORM_IDEAS && extracted.ideas.length > 0) {
      allIdeas.push(...extracted.ideas.slice(0, MAX_BRAINSTORM_IDEAS - allIdeas.length));
    }
    if (allQuestions.length < MAX_BRAINSTORM_IDEAS && extracted.questions.length > 0) {
      allQuestions.push(...extracted.questions.slice(0, MAX_BRAINSTORM_IDEAS - allQuestions.length));
    }
    if (allBuildOns.length < MAX_BRAINSTORM_IDEAS && extracted.buildOns.length > 0) {
      allBuildOns.push(...extracted.buildOns.slice(0, MAX_BRAINSTORM_IDEAS - allBuildOns.length));
    }
    if (allSharpens.length < MAX_BRAINSTORM_IDEAS && extracted.sharpens.length > 0) {
      allSharpens.push(...extracted.sharpens.slice(0, MAX_BRAINSTORM_IDEAS - allSharpens.length));
    }
    if (allHypotheses.length < MAX_BRAINSTORM_IDEAS && extracted.hypotheses.length > 0) {
      allHypotheses.push(...extracted.hypotheses.slice(0, MAX_BRAINSTORM_IDEAS - allHypotheses.length));
    }
  }

  // Assign stable sequential IDs if missing, malformed, or collided across parallel blind posts
  const usedIds = new Set();
  const ideasById = new Map();
  let seq = 1;
  for (const idea of allIdeas) {
    let finalId = idea.id;
    while (!finalId || !VALID_IDEA_ID_RE.test(finalId) || usedIds.has(finalId)) {
      finalId = `IDEA-${String(seq).padStart(2, '0')}`;
      seq += 1;
    }
    usedIds.add(finalId);
    const enriched = {
      ...idea,
      id: finalId,
      buildOns: [],
      sharpens: [],
      resonanceCount: 0,
    };
    ideasById.set(finalId, enriched);
  }

  for (const b of allBuildOns) {
    for (const tid of b.targets) {
      const hit = ideasById.get(tid);
      if (hit) {
        hit.buildOns.push(b);
        hit.resonanceCount += 1;
      }
    }
  }
  for (const s of allSharpens) {
    const hit = ideasById.get(s.target);
    if (hit) {
      hit.sharpens.push(s);
      hit.resonanceCount += 1;
    }
  }

  const rankedIdeas = [...ideasById.values()].sort(
    (a, b) =>
      b.resonanceCount - a.resonanceCount ||
      b.breaksAssumptions.length - a.breaksAssumptions.length ||
      a.id.localeCompare(b.id)
  );

  const buckets = {
    directModifications: [],
    highLeverageAdditions: [],
    firstPrinciplesReframes: [],
    adjacentOpportunities: [],
  };
  for (const idea of rankedIdeas) {
    if (idea.kind === 'first_principles' || idea.kind === 'inversion' || idea.breaksAssumptions.length > 0) {
      buckets.firstPrinciplesReframes.push(idea);
    } else if (idea.kind === 'modification') {
      buckets.directModifications.push(idea);
    } else if (idea.kind === 'adjacent') {
      buckets.adjacentOpportunities.push(idea);
    } else {
      buckets.highLeverageAdditions.push(idea);
    }
  }

  const synthesis = {
    schema: BRAINSTORM_SESSION_SCHEMA,
    mode: 'brainstorm-synthesis',
    name: (session && session.name) || parsed.flashmob || cleanName || 'brainstorm',
    prompt: (session && session.prompt) || null,
    scoringDisabled: true,
    readinessScore: null,
    firstPrinciplesFrame: (session && session.firstPrinciplesFrame) || null,
    participatingPersonas: [...participatingSet].sort(),
    counts: {
      ideas: rankedIdeas.length,
      buildOns: allBuildOns.length,
      sharpens: allSharpens.length,
      questions: allQuestions.length,
      hypotheses: allHypotheses.length,
    },
    buckets,
    rankedIdeas,
    questions: allQuestions,
    buildOns: allBuildOns,
    sharpens: allSharpens,
    ...(allHypotheses.length > 0 ? { hypotheses: allHypotheses } : {}),
  };

  if (outPath) {
    const safeOut = assertSafeRepoRelativePath(resolvedCwd, outPath, 'brainstorm --out');
    fs.mkdirSync(path.dirname(safeOut.abs), { recursive: true, mode: 0o700 });
    writeAtomicNoFollow(safeOut.abs, renderBrainstormMarkdown(synthesis), safeOut.rel, 0o600, resolvedCwd);
    synthesis.outPath = safeOut.rel;
  }

  return synthesis;
}

/**
 * Option C Interactive Deepening: take user-selected IDEA IDs + steering note
 * from a saved brainstorm session and emit a focused follow-up mutation wave.
 */
function deepenBrainstorm({
  name,
  picks = [],
  steer = '',
  host = null,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  if (!name) {
    throw new Error('deepenBrainstorm requires --name <slug>');
  }
  const cleanName = validateBrainstormSlug(name, 'brainstorm --name');
  const resolvedCwd = resolveSafeBrainstormCwd(cwd || process.cwd());
  const safeSession = assertSafeRepoRelativePath(resolvedCwd, `.crew/brainstorm/${cleanName}/session.json`, 'brainstorm session.json');
  if (!fs.existsSync(safeSession.abs)) {
    throw new Error(`No saved brainstorm session found at ${safeSession.rel}`);
  }
  const session = JSON.parse(readRegularFileBounded(safeSession.abs, MAX_BRAINSTORM_SESSION_BYTES, safeSession.rel, resolvedCwd));
  const synth = synthesizeBrainstorm({ name: cleanName, cwd: resolvedCwd });

  const pickSet = new Set(
    (Array.isArray(picks) ? picks : String(picks || '').split(','))
      .map((s) => sanitizeInline(s, 24).toUpperCase())
      .filter(Boolean)
  );
  const selectedIdeas =
    pickSet.size > 0
      ? synth.rankedIdeas.filter((i) => pickSet.has(i.id))
      : synth.rankedIdeas.slice(0, 3);
  if (selectedIdeas.length === 0) {
    throw new Error(`None of the requested picks (${[...pickSet].join(', ')}) were found on ${session.boardPath}`);
  }

  const effectiveHost = host || session.host || 'codex';
  const cleanSteer = sanitizeInline(steer, 320);
  const deepenPersonas = ['rainmaker', 'propellerhead', 'hipster'];
  const skillPaths = resolvePersonaSkillPaths(
    env,
    effectiveHost,
    deepenPersonas.map((id) => PERSONA_MICROSPARK_LENSES[id].skill)
  );
  const pluginDirsMap = resolvePersonaPluginDirs(env, effectiveHost, deepenPersonas);

  const selectedBlock = selectedIdeas
    .map((i) => `- ${i.id} (${i.kind}): ${i.title} — ${i.pitch}`)
    .join('\n');

  const members = deepenPersonas.map((id) => {
    const meta = PERSONA_MICROSPARK_LENSES[id];
    const skillPath = skillPaths[meta.skill] || null;
    const brief = [
      `Brainstorm Deepen Wave (focused mutation on user picks):`,
      `Persona: ${meta.handle} (${meta.lens})`,
      skillPath ? `Load methodology via direct file Read on: ${skillPath} (never use Skill tool on standby skills).` : null,
      `Original Prompt: ${session.prompt}`,
      `Selected Sparks:\n${selectedBlock}`,
      cleanSteer ? `User Steering Direction: ${cleanSteer}` : null,
      `Task: Deepen, mutate, and stress-test ONLY these selected sparks into concrete, buildable options.`,
      `Append to ${session.boardPath} using ${BUILD_ON_FORMAT_TEMPLATE} and ${SHARPEN_FORMAT_TEMPLATE}.`,
    ]
      .filter(Boolean)
      .join('\n');
    return {
      handle: `${id}-deepen`,
      personaId: id,
      displayName: meta.handle,
      kind: 'synthesizer',
      writes: false,
      recommendedMaxTurns: 10,
      skill: meta.skill,
      ...(skillPath ? { skillPath } : {}),
      ...(pluginDirsMap[id] ? { pluginDirs: [pluginDirsMap[id]] } : {}),
      brief: `${brief}\n`,
    };
  });

  return {
    schema: BRAINSTORM_SESSION_SCHEMA,
    mode: 'brainstorm-deepen',
    name: cleanName,
    host: effectiveHost,
    writes: false,
    scoringDisabled: true,
    boardPath: session.boardPath,
    selectedIdeaIds: selectedIdeas.map((i) => i.id),
    steer: cleanSteer || null,
    activePersonas: ['flashmob', ...deepenPersonas],
    pluginDirs: Object.values(pluginDirsMap),
    members,
    promoteCommand: `crew-flashmob brainstorm promote --name ${cleanName} --picks ${selectedIdeas.map((i) => i.id).join(',')} --host ${effectiveHost} --json`,
  };
}

/**
 * Graduate winning brainstorm ideas into a validated `FlashmobRequest`
 * ready for `/crew-plan` or `crew-flashmob plan`, preserving canonical
 * `pipelinePriority` (RainMaker -> PropellerHead -> builders).
 */
function promoteBrainstormToPlanRequest({
  name,
  picks = [],
  host = null,
  targetOwns = null,
  cwd = process.cwd(),
} = {}) {
  if (!name) {
    throw new Error('promoteBrainstormToPlanRequest requires --name <slug>');
  }
  const cleanName = validateBrainstormSlug(name, 'brainstorm --name');
  const resolvedCwd = resolveSafeBrainstormCwd(cwd || process.cwd());
  const safeSession = assertSafeRepoRelativePath(resolvedCwd, `.crew/brainstorm/${cleanName}/session.json`, 'brainstorm session.json');
  if (!fs.existsSync(safeSession.abs)) {
    throw new Error(`No saved brainstorm session found at ${safeSession.rel}`);
  }
  const session = JSON.parse(readRegularFileBounded(safeSession.abs, MAX_BRAINSTORM_SESSION_BYTES, safeSession.rel, resolvedCwd));
  const synth = synthesizeBrainstorm({ name: cleanName, cwd: resolvedCwd });

  const pickSet = new Set(
    (Array.isArray(picks) ? picks : String(picks || '').split(','))
      .map((s) => sanitizeInline(s, 24).toUpperCase())
      .filter(Boolean)
  );
  const chosen =
    pickSet.size > 0
      ? synth.rankedIdeas.filter((i) => pickSet.has(i.id))
      : synth.rankedIdeas.slice(0, 3);
  if (chosen.length === 0) {
    throw new Error(`No brainstorm ideas available to promote for "${cleanName}"`);
  }

  const effectiveHost = host || session.host || 'codex';
  const planSlug = stripTrailingDashes(`${cleanName}-build`.slice(0, 48));
  const safeOwns = Array.isArray(targetOwns) && targetOwns.length > 0 ? targetOwns : null;

  // Preserve canonical pipelinePriority: RainMaker value cutline -> PropellerHead architecture -> NeckBeard/Hipster slices
  const slices = [
    {
      id: 'value-cutline',
      lane: 'value',
      summary: sanitizeInline(`Validate scope and MVP cutline for promoted brainstorm ideas (${chosen.map((c) => c.id).join(', ')}): ${chosen.map((c) => c.title).join('; ')}`, 480),
      owns: safeOwns || ['docs/brainstorm-cutline.md'],
      writes: false,
      doneWhen: 'MVP cutline, non-goals, and success criteria locked.',
    },
    {
      id: 'arch-design',
      lane: 'decompose',
      summary: sanitizeInline(`Decompose promoted brainstorm design: ${chosen.map((c) => `${c.title} (${c.pitch})`).join(' | ')}`, 480),
      owns: ['docs/architecture-plan.md'],
      writes: false,
      doneWhen: 'Interfaces, invariants, and disjoint builder slices defined.',
    },
  ];

  chosen.slice(0, 4).forEach((idea, idx) => {
    const lane =
      idea.personaId === 'hipster'
        ? 'experience'
        : idea.personaId === 'infrasmith'
          ? 'infra'
          : idea.personaId === 'storyteller'
            ? 'narrative'
            : 'implement';
    const docOnly = LANE_SPECS[lane] && !LANE_SPECS[lane].codeWritesAllowed;
    slices.push({
      id: `idea-slice-${idx + 1}`,
      lane,
      summary: sanitizeInline(`Implement promoted idea ${idea.id}: ${idea.title} — ${idea.pitch}`, 480),
      owns: [docOnly ? `docs/idea-${idx + 1}.md` : `src/idea-${idx + 1}`],
      writes: false, // Promoted request starts read-only until coordinator assigns real repo paths!
      doneWhen: sanitizeInline(`Concrete design and implementation path validated for ${idea.id}.`, 240),
    });
  });

  return {
    schema: BRAINSTORM_SESSION_SCHEMA,
    mode: 'brainstorm-promote',
    sourceBrainstorm: cleanName,
    promotedIdeaIds: chosen.map((c) => c.id),
    note: 'Promoted slices default to writes: false with placeholder owns[] until you assign concrete repository paths before running `crew-flashmob plan`.',
    flashmobRequest: {
      name: slugOk(planSlug) ? planSlug : 'brainstorm-build',
      host: effectiveHost,
      slices,
    },
  };
}

/**
 * Axis A cap (`<= 8192` B default, including trailing CLI newline) for all
 * brainstorm & Micro-Spark CLI `--json` outputs.
 */
function capBrainstormOutput(payload, maxBytes = MAX_BRAINSTORM_OUTPUT_BYTES) {
  if (!payload || typeof payload !== 'object') return payload;
  const limit = Number.isInteger(maxBytes) && maxBytes >= 256 ? maxBytes : MAX_BRAINSTORM_OUTPUT_BYTES;
  const fits = (obj) => Buffer.byteLength(`${JSON.stringify(obj)}\n`, 'utf8') <= limit;

  if (fits(payload)) {
    return payload;
  }

  const base = { ...payload, truncated: true };
  if (typeof base.board === 'string') {
    base.boardBytes = Buffer.byteLength(base.board, 'utf8');
    delete base.board;
  }
  if (fits(base)) {
    return base;
  }

  const tiers = [
    { ideas: 16, questions: 10, hypotheses: 10, personas: 16, lensLen: 80, waves: 4, members: 6, slices: 6, textLen: 140 },
    { ideas: 12, questions: 6, hypotheses: 6, personas: 16, lensLen: 60, waves: 3, members: 5, slices: 5, textLen: 110 },
    { ideas: 8, questions: 3, hypotheses: 3, personas: 16, lensLen: 40, waves: 2, members: 4, slices: 4, textLen: 84 },
    { ideas: 5, questions: 1, hypotheses: 1, personas: 12, lensLen: 0, waves: 2, members: 3, slices: 3, textLen: 64 },
    { ideas: 3, questions: 0, hypotheses: 0, personas: 6, lensLen: 0, waves: 1, members: 2, slices: 2, textLen: 48 },
    { ideas: 1, questions: 0, hypotheses: 0, personas: 2, lensLen: 0, waves: 1, members: 1, slices: 1, textLen: 36 },
    { ideas: 0, questions: 0, hypotheses: 0, personas: 0, lensLen: 0, waves: 0, members: 0, slices: 0, textLen: 24 },
  ];

  for (let tIdx = 0; tIdx < tiers.length; tIdx += 1) {
    const t = tiers[tIdx];
    const cand = { ...base };
    if (typeof cand.prompt === 'string') {
      cand.prompt = sanitizeInline(cand.prompt, Math.max(48, t.textLen * 2));
    }
    if (tIdx >= 3 && cand.firstPrinciplesFrame) {
      cand.firstPrinciplesFrame = {
        mode: cand.firstPrinciplesFrame.mode,
        irreducibleGoal: sanitizeInline(cand.firstPrinciplesFrame.irreducibleGoal, Math.max(48, t.textLen)),
      };
    }
    if (tIdx >= 4) {
      delete cand.pluginDirs;
      delete cand.nextCommands;
      delete cand.toggleCommands;
      delete cand.note;
    }
    if (Array.isArray(cand.participatingPersonas)) {
      cand.participatingPersonas = cand.participatingPersonas.slice(0, Math.max(2, t.personas));
    }
    if (Array.isArray(base.waves)) {
      cand.waves = base.waves.slice(0, t.waves).map((w) => ({
        wave: w.wave,
        phase: w.phase,
        flashmob: w.flashmob,
        boardPath: w.boardPath,
        recommendedMaxTurns: w.recommendedMaxTurns,
        members: (w.members || []).slice(0, t.members).map((m) => ({
          handle: m.handle,
          personaId: m.personaId,
          kind: m.kind,
          writes: m.writes,
          skill: m.skill,
          ...(tIdx < 3 && m.skillPath ? { skillPath: m.skillPath } : {}),
          ...(t.lensLen > 0 && m.lens ? { lens: sanitizeInline(m.lens, t.lensLen) } : {}),
        })),
      }));
    }
    if (Array.isArray(base.members)) {
      cand.members = base.members.slice(0, t.members).map((m) => ({
        handle: m.handle,
        personaId: m.personaId,
        kind: m.kind,
        writes: m.writes,
        skill: m.skill,
        ...(tIdx < 3 && m.skillPath ? { skillPath: m.skillPath } : {}),
        ...(t.lensLen > 0 && m.lens ? { lens: sanitizeInline(m.lens, t.lensLen) } : {}),
      }));
    }
    if (Array.isArray(base.personas)) {
      cand.personas = base.personas.slice(0, t.personas).map((p) => ({
        id: p.id,
        handle: p.handle,
        enabledInCrew: p.enabledInCrew,
        enabledStandalone: p.enabledStandalone,
        allowedInWave1Divergence: p.allowedInWave1Divergence,
        ...(t.lensLen > 0 && p.lens ? { lens: sanitizeInline(p.lens, t.lensLen) } : {}),
      }));
    }
    if (Array.isArray(base.rankedIdeas)) {
      cand.rankedIdeas = base.rankedIdeas.slice(0, t.ideas).map((i) => ({
        id: i.id,
        kind: i.kind,
        breaksAssumptions: (i.breaksAssumptions || []).slice(0, 5),
        title: sanitizeInline(i.title, t.textLen),
        effort: i.effort,
        resonanceCount: i.resonanceCount,
      }));
      delete cand.buckets;
      delete cand.buildOns;
      delete cand.sharpens;
    }
    if (Array.isArray(base.questions)) {
      if (t.questions > 0) {
        cand.questions = base.questions.slice(0, t.questions).map((q) => ({
          id: q.id,
          assumption: q.assumption,
          title: sanitizeInline(q.title, t.textLen),
        }));
      } else {
        delete cand.questions;
      }
    }
    if (Array.isArray(base.hypotheses)) {
      if (t.hypotheses > 0) {
        cand.hypotheses = base.hypotheses.slice(0, t.hypotheses).map((h) => ({
          id: h.id,
          breaks: h.breaks,
          target: sanitizeInline(h.target, 48),
          hypothesis: sanitizeInline(h.hypothesis, t.textLen),
        }));
      } else {
        delete cand.hypotheses;
      }
    }
    if (cand.flashmobRequest && Array.isArray(cand.flashmobRequest.slices)) {
      cand.flashmobRequest = {
        ...cand.flashmobRequest,
        slices: cand.flashmobRequest.slices.slice(0, t.slices).map((s) => ({
          id: s.id,
          lane: s.lane,
          owns: (s.owns || []).slice(0, 4),
          writes: s.writes,
          summary: sanitizeInline(s.summary, t.textLen),
        })),
      };
    }

    if (fits(cand)) {
      return cand;
    }
  }

  return {
    schema: payload.schema || BRAINSTORM_SESSION_SCHEMA,
    ...(payload.mode ? { mode: payload.mode } : {}),
    ...(typeof payload.name === 'string' ? { name: sanitizeInline(payload.name, 48) } : {}),
    ...(typeof payload.writes === 'boolean' ? { writes: payload.writes } : {}),
    ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
    ...(payload.scoringDisabled === true ? { scoringDisabled: true } : {}),
    ...(payload.readinessScore === null ? { readinessScore: null } : {}),
    ...(payload.counts ? { counts: payload.counts } : {}),
    ...(typeof payload.count === 'number' ? { count: payload.count } : {}),
    truncated: true,
  };
}

module.exports = {
  MICROSPARK_CONFIG_SCHEMA,
  BRAINSTORM_SESSION_SCHEMA,
  MAX_BRAINSTORM_OUTPUT_BYTES,
  MAX_MICROSPARK_DIRECTIVE_BYTES,
  MAX_MICROSPARK_CONFIG_BYTES,
  MAX_BRAINSTORM_BOARD_BYTES,
  MAX_BRAINSTORM_SESSION_BYTES,
  MAX_BRAINSTORM_IDEAS,
  VALID_SPARK_MODES,
  VALID_LENS_MODES,
  VALID_BRAINSTORM_DEPTHS,
  VALID_IDEA_KINDS,
  VALID_SPARK_CONTEXTS,
  FORBIDDEN_WAVE1_DIVERGERS,
  IDEA_FORMAT_TEMPLATE,
  QUESTION_FORMAT_TEMPLATE,
  BUILD_ON_FORMAT_TEMPLATE,
  SHARPEN_FORMAT_TEMPLATE,
  SPARK_HYPOTHESIS_FORMAT_TEMPLATE,
  PERSONA_MICROSPARK_LENSES,
  ALL_PERSONA_IDS,
  DEFAULT_MICROSPARK_CONFIG,
  resolveMicroSparkConfigPath,
  readMicroSparkConfig,
  saveMicroSparkConfig,
  resetMicroSparkConfig,
  setMicroSparkEnabled,
  isMicroSparkEnabledForPersona,
  summarizeMicroSparkStatus,
  buildMicroSparkDirective,
  createMicroSparkResolver,
  buildStandalonePersonaContract,
  buildFirstPrinciplesFrame,
  selectBrainstormLenses,
  evaluateMicroSparkDecision,
  planMicroSpark,
  parseSparkLinesFromText,
  renderBrainstormMarkdown,
  planBrainstorm,
  synthesizeBrainstorm,
  deepenBrainstorm,
  promoteBrainstormToPlanRequest,
  capBrainstormOutput,
};
