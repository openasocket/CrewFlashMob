'use strict';
/**
 * Canonical 2-letter Crew Roster shorthand & live engaged-roster detector.
 *
 * Keeps terminal status bars and Claude Code AbovePrompt HUDs compact
 * (e.g. `PH NB HP EL` instead of verbose full persona names) while mapping
 * personas, lanes, checker handles, slash commands, and board posts cleanly.
 *
 * Zero external dependencies. Fail-closed against symlinks via `lib/fs-safe.js`.
 */

const fs = require('fs');
const path = require('path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
} = require('./fs-safe');

const MAX_BOARD_SCAN_BYTES = 512 * 1024;
const MAX_PLAN_SCAN_BYTES = 128 * 1024;
const MAX_BOARD_DIRS = 32;

const ROSTER_DIRECTORY = Object.freeze([
  { id: 'headhoncho', code: 'HH', handle: 'HeadHoncho' },
  { id: 'rainmaker', code: 'RM', handle: 'RainMaker' },
  { id: 'propellerhead', code: 'PH', handle: 'PropellerHead' },
  { id: 'neckbeard', code: 'NB', handle: 'NeckBeard' },
  { id: 'hipster', code: 'HP', handle: 'Hipster' },
  { id: 'edgelord', code: 'EL', handle: 'EdgeLord' },
  { id: 'tinfoil', code: 'TF', handle: 'TinFoil' },
  { id: 'cipherpunk', code: 'CP', handle: 'CipherPunk' },
  { id: 'infrasmith', code: 'IS', handle: 'InfraSmith' },
  { id: 'redline', code: 'RL', handle: 'RedLine' },
  { id: 'storyteller', code: 'ST', handle: 'StoryTeller' },
  { id: 'cloutchaser', code: 'CC', handle: 'CloutChaser' },
  { id: 'userchamp', code: 'UC', handle: 'UserChamp' },
  { id: 'measureup', code: 'MU', handle: 'MeasureUp' },
  { id: 'dealmaker', code: 'DM', handle: 'DealMaker' },
  { id: 'pacemaker', code: 'PM', handle: 'PaceMaker' },
  { id: 'flashmob', code: 'FM', handle: 'CrewFlashMob' },
]);

const BY_ID = new Map(ROSTER_DIRECTORY.map((e) => [e.id, e]));
const BY_CODE = new Map(ROSTER_DIRECTORY.map((e) => [e.code, e]));

const LANE_TO_PERSONA = Object.freeze({
  value: 'rainmaker',
  decompose: 'propellerhead',
  implement: 'neckbeard',
  experience: 'hipster',
  audit: 'edgelord',
  infra: 'infrasmith',
  policy: 'redline',
  support: 'userchamp',
  narrative: 'storyteller',
  growth: 'cloutchaser',
  metrics: 'measureup',
  sales: 'dealmaker',
  progress: 'pacemaker',
  appsec: 'tinfoil',
  crypto: 'cipherpunk',
});

const ALIAS_TO_PERSONA = Object.freeze({
  'crew-flashmob': 'flashmob',
  'crew-mob': 'flashmob',
  'crew-plan': 'flashmob',
  'crew-brainstorm': 'flashmob',
  brainstorm: 'flashmob',
  crew: 'flashmob',
  coordinator: 'flashmob',
});

/**
 * Resolve any persona ID, handle, 2-letter code, lane name, checker handle,
 * slash command, or skill path into its canonical `{ id, code, handle }` entry.
 */
function resolveRosterEntry(raw) {
  if (typeof raw !== 'string') return null;
  let token = raw.trim();
  if (!token) return null;

  // Strip leading @ or / or plugin namespace prefix (e.g. "neckbeard:neckbeard-review")
  if (token.startsWith('@') || token.startsWith('/')) token = token.slice(1);
  if (token.includes(':')) {
    const parts = token.split(':');
    token = parts[0] || parts[1] || token;
  }
  const upper = token.toUpperCase();
  if (BY_CODE.has(upper)) return BY_CODE.get(upper);

  const lower = token.toLowerCase();
  if (BY_ID.has(lower)) return BY_ID.get(lower);
  if (Object.prototype.hasOwnProperty.call(LANE_TO_PERSONA, lower)) {
    return BY_ID.get(LANE_TO_PERSONA[lower]) || null;
  }
  if (Object.prototype.hasOwnProperty.call(ALIAS_TO_PERSONA, lower)) {
    return BY_ID.get(ALIAS_TO_PERSONA[lower]) || null;
  }

  // Prefix match for checker handles / skills (e.g. "propellerhead-postmortem", "neckbeard-reviewer", "edgelord-redteam")
  for (const entry of ROSTER_DIRECTORY) {
    if (lower.startsWith(`${entry.id}-`) || lower.startsWith(`${entry.id}_`) || lower.endsWith(`-${entry.id}`)) {
      return entry;
    }
  }
  // Subpath match for skill paths like "plugins/propellerhead/skills/..." or "skills/hipster-verify/SKILL.md"
  if (lower.includes('/')) {
    for (const seg of lower.split('/')) {
      const hit = resolveRosterEntry(seg);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Deduplicate and order engaged roster entries canonically (preserving
 * pipeline/directory order) and format compact console shorthand.
 */
function formatEngagedRoster(entries, options = {}) {
  const maxVisible = Number.isInteger(options.maxVisible) && options.maxVisible > 0 ? options.maxVisible : 6;
  const includeCoordinator = Boolean(options.includeCoordinator);
  const seen = new Set();
  for (const item of Array.isArray(entries) ? entries : []) {
    const resolved = item && typeof item === 'object' && item.id ? BY_ID.get(item.id) : resolveRosterEntry(item);
    if (!resolved) continue;
    if (!includeCoordinator && resolved.id === 'flashmob') continue;
    seen.add(resolved.id);
  }
  const ordered = ROSTER_DIRECTORY.filter((e) => seen.has(e.id));
  const codes = ordered.map((e) => e.code);
  let compact = '';
  if (codes.length > 0) {
    compact =
      codes.length <= maxVisible
        ? codes.join(' ')
        : `${codes.slice(0, maxVisible).join(' ')} +${codes.length - maxVisible}`;
  }
  return {
    engaged: ordered,
    codes,
    compact,
    count: ordered.length,
  };
}

/**
 * Extract engaged Crew personas from a `.crew/flashmob/<slug>/board.md` file.
 * Strictly O(N) line scanning (zero polynomial regex backtracking).
 */
function parseRosterFromBoardText(rawBoard) {
  const found = [];
  const text = String(rawBoard || '');
  if (!text) return found;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Post open headers: <!-- post 3 from=neckbeard-reviewer to=booking-core -->
    if (line.startsWith('<!-- post ') && line.endsWith('-->')) {
      const fromIdx = line.indexOf('from=');
      if (fromIdx >= 0) {
        const rest = line.slice(fromIdx + 5);
        const endIdx = rest.indexOf(' ');
        const fromHandle = (endIdx >= 0 ? rest.slice(0, endIdx) : rest).trim();
        const hit = resolveRosterEntry(fromHandle);
        if (hit) found.push(hit);
      }
      continue;
    }

    // 2. Roster declaration line: "Roster: @booking-contract decompose @booking-core implement ..."
    if (line.startsWith('Roster:')) {
      const tokens = line.slice(7).split(/\s+/);
      for (const tok of tokens) {
        const hit = resolveRosterEntry(tok);
        if (hit) found.push(hit);
      }
      continue;
    }

    // 3. Coordinator role brief line: "You are PropellerHead (decompose) in flashmob ..."
    if (line.startsWith('You are ')) {
      const rest = line.slice(8);
      const sp = rest.indexOf(' ');
      const who = (sp >= 0 ? rest.slice(0, sp) : rest).replace(/[^A-Za-z0-9-]/g, '');
      const hit = resolveRosterEntry(who);
      if (hit) found.push(hit);
      continue;
    }

    // 4. Persona wire tags: [NECKBEARD-DONE], [EDGELORD-REPORT], [HIPSTER-VERIFIED], etc.
    if (line.startsWith('[') && line.includes('-')) {
      const closeBracket = line.indexOf(']');
      if (closeBracket > 2 && closeBracket < 40) {
        const tag = line.slice(1, closeBracket);
        const dash = tag.indexOf('-');
        if (dash > 1) {
          const hit = resolveRosterEntry(tag.slice(0, dash));
          if (hit) found.push(hit);
        }
      }
    }
  }
  return found;
}

/**
 * Extract engaged Crew personas from a flashmob `plan.json` object.
 */
function parseRosterFromPlanObject(planObj) {
  const found = [];
  if (!planObj || typeof planObj !== 'object') return found;
  const slices = Array.isArray(planObj.slices) ? planObj.slices : [];
  for (const s of slices) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.lane === 'string') {
      const hit = resolveRosterEntry(s.lane);
      if (hit) found.push(hit);
    }
    if (s.persona && typeof s.persona === 'object' && typeof s.persona.basis === 'string') {
      const hit = resolveRosterEntry(s.persona.basis);
      if (hit) found.push(hit);
    }
    if (typeof s.id === 'string') {
      const hit = resolveRosterEntry(s.id);
      if (hit) found.push(hit);
    }
  }
  const members = Array.isArray(planObj.members) ? planObj.members : [];
  for (const m of members) {
    if (!m || typeof m !== 'object') continue;
    for (const candidate of [m.persona, m.lane, m.skill, m.handle]) {
      if (typeof candidate === 'string') {
        const hit = resolveRosterEntry(candidate);
        if (hit) found.push(hit);
      }
    }
  }
  return found;
}

/**
 * Detect the engaged Crew roster for the active workspace by inspecting:
 *   1. `.crew/flashmob/<slug>/board.md` and `.crew/flashmob/<slug>/plan.json`
 *   2. Workspace-root `plan.json` (if present and looks like a flashmob plan)
 *   3. Optional `extraHandles` passed from live harness session activity
 */
function detectEngagedRoster(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const collected = [];
  let activeBoards = 0;
  let activeSlug = null;
  let latestMtimeMs = -1;

  if (Array.isArray(opts.extraHandles)) {
    for (const h of opts.extraHandles) {
      const hit = resolveRosterEntry(h);
      if (hit) collected.push(hit);
    }
  }

  try {
    const flashmobRoot = path.join(resolvedCwd, '.crew', 'flashmob');
    assertNoAncestorSymlinks(flashmobRoot, 'flashmob root', resolvedCwd);
    const rootSt = assertNotSymlinkIfExists(flashmobRoot, 'flashmob root');
    if (rootSt && rootSt.isDirectory()) {
      const dirs = fs.readdirSync(flashmobRoot, { withFileTypes: true }).slice(0, MAX_BOARD_DIRS);
      for (const entry of dirs) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const slugDir = path.join(flashmobRoot, entry.name);
        const boardPath = path.join(slugDir, 'board.md');
        const planPath = path.join(slugDir, 'plan.json');

        try {
          const bst = assertNotSymlinkIfExists(boardPath, 'board.md');
          if (bst && bst.isFile() && bst.size > 0 && bst.size <= MAX_BOARD_SCAN_BYTES) {
            activeBoards += 1;
            if (bst.mtimeMs >= latestMtimeMs) {
              latestMtimeMs = bst.mtimeMs;
              activeSlug = entry.name;
            }
            const raw = readRegularFileBounded(boardPath, MAX_BOARD_SCAN_BYTES, 'board.md', resolvedCwd);
            collected.push(...parseRosterFromBoardText(raw));
          }
        } catch {
          // ignore unreadable board
        }

        try {
          const pst = assertNotSymlinkIfExists(planPath, 'plan.json');
          if (pst && pst.isFile() && pst.size > 0 && pst.size <= MAX_PLAN_SCAN_BYTES) {
            const raw = readRegularFileBounded(planPath, MAX_PLAN_SCAN_BYTES, 'plan.json', resolvedCwd);
            collected.push(...parseRosterFromPlanObject(JSON.parse(raw)));
          }
        } catch {
          // ignore unreadable plan
        }
      }
    }
  } catch {
    // ignore missing or symlinked .crew/flashmob
  }

  // Fallback: check workspace-root plan.json only if no board roster was found yet
  if (collected.length === 0) {
    try {
      const rootPlan = path.join(resolvedCwd, 'plan.json');
      const pst = assertNotSymlinkIfExists(rootPlan, 'workspace plan.json');
      if (pst && pst.isFile() && pst.size > 0 && pst.size <= MAX_PLAN_SCAN_BYTES) {
        const parsed = JSON.parse(readRegularFileBounded(rootPlan, MAX_PLAN_SCAN_BYTES, 'workspace plan.json', resolvedCwd));
        if (parsed && Array.isArray(parsed.slices)) {
          collected.push(...parseRosterFromPlanObject(parsed));
        }
      }
    } catch {
      // ignore
    }
  }

  const formatted = formatEngagedRoster(collected, {
    maxVisible: opts.maxVisible,
    includeCoordinator: opts.includeCoordinator,
  });

  return {
    ...formatted,
    activeBoards,
    activeSlug,
  };
}

const PERSONA_PIPELINE_PRIORITY = Object.freeze({
  headhoncho: 10,
  rainmaker: 20,
  propellerhead: 30,
  neckbeard: 40,
  hipster: 50,
  edgelord: 60,
  infrasmith: 70,
  storyteller: 80,
  cloutchaser: 90,
  userchamp: 100,
  redline: 110,
  measureup: 120,
  pacemaker: 125,
  dealmaker: 130,
  flashmob: 200,
  tinfoil: 200,
  cipherpunk: 210,
});

const FORBIDDEN_INITIAL_DECOMPOSERS = Object.freeze(['edgelord', 'tinfoil', 'redline']);

const VERIFIER_STAGE_HANDLES = Object.freeze(new Set([
  'edgelord-redteam',
  'neckbeard-reviewer',
  'hipster-verifier',
  'propellerhead-postmortem',
  'infrasmith-auditor',
  'redline-auditor',
  'userchamp-triage',
  'storyteller-auditor',
  'cloutchaser-reviewer',
  'measureup-auditor',
  'dealmaker-reviewer',
  'pacemaker-auditor',
  'tinfoil-auditor',
  'cipherpunk-verifier',
]));

const BUILDER_PERSONA_IDS = Object.freeze(new Set([
  'neckbeard',
  'hipster',
  'infrasmith',
  'storyteller',
  'cloutchaser',
  'userchamp',
  'measureup',
  'pacemaker',
  'dealmaker',
  'cipherpunk',
]));

/**
 * Deterministic runtime & release-gate validator for agent/coordinator stage ordering.
 * Enforces canonical Crew Universe `pipelinePriority`:
 *   headhoncho (10) -> rainmaker (20) -> propellerhead (30) -> builders (40+) -> verifiers/edgelord (60+).
 */
function validateAgentStageOrder(stageOrder, opts = {}) {
  const violations = [];
  if (!Array.isArray(stageOrder) || stageOrder.length === 0) {
    return { ok: false, violations: ['stageOrder must be a non-empty array'] };
  }
  const normalized = stageOrder.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
  const resolvedIds = normalized.map((tok) => {
    const entry = resolveRosterEntry(tok);
    return entry ? entry.id : tok;
  });

  const requireCoordinatorFirst = opts.requireCoordinatorFirst !== false;
  const requireRainmaker = Boolean(opts.requireRainmaker);
  const isBuildTask = opts.isBuildTask !== false;
  const forbiddenSet = new Set(FORBIDDEN_INITIAL_DECOMPOSERS);

  if (requireCoordinatorFirst && resolvedIds[0] !== 'headhoncho') {
    violations.push(`stageOrder[0] must be 'headhoncho' coordinator, got '${normalized[0]}'`);
  }

  // First non-coordinator persona must NEVER be a forbidden initial decomposer (e.g. edgelord/tinfoil/redline)
  const firstNonCoordIdx = resolvedIds.findIndex((id) => id !== 'headhoncho' && id !== 'flashmob');
  if (firstNonCoordIdx >= 0 && forbiddenSet.has(resolvedIds[firstNonCoordIdx])) {
    violations.push(
      `initial worker/decomposer cannot be '${normalized[firstNonCoordIdx]}' (resolved='${resolvedIds[firstNonCoordIdx]}'); lead with headhoncho/rainmaker/propellerhead`
    );
  }
  if (forbiddenSet.has(resolvedIds[0])) {
    violations.push(`stageOrder[0] cannot be forbidden initial decomposer '${normalized[0]}'`);
  }

  const idxOf = (id) => resolvedIds.indexOf(id);
  const rmIdx = idxOf('rainmaker');
  const phIdx = idxOf('propellerhead');

  if (requireRainmaker && rmIdx < 0) {
    violations.push('rainmaker-gated / greenfield build must include rainmaker in stageOrder');
  }
  if (rmIdx >= 0 && phIdx >= 0 && rmIdx > phIdx) {
    violations.push(`rainmaker (idx=${rmIdx}, priority=20) must precede propellerhead (idx=${phIdx}, priority=30)`);
  }

  if (isBuildTask) {
    const builderIndices = [];
    const verifierIndices = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const tok = normalized[i];
      const id = resolvedIds[i];
      const isVerifierTok = VERIFIER_STAGE_HANDLES.has(tok) || id === 'edgelord' || id === 'tinfoil' || id === 'redline';
      if (isVerifierTok) {
        verifierIndices.push({ idx: i, tok });
      } else if (BUILDER_PERSONA_IDS.has(id)) {
        builderIndices.push({ idx: i, tok, id });
      }
    }

    const firstBuilder = builderIndices.length > 0 ? builderIndices[0] : null;
    const lastBuilder = builderIndices.length > 0 ? builderIndices[builderIndices.length - 1] : null;

    if (rmIdx >= 0 && firstBuilder && rmIdx > firstBuilder.idx) {
      violations.push(`rainmaker (idx=${rmIdx}) must precede builder '${firstBuilder.tok}' (idx=${firstBuilder.idx})`);
    }
    if (phIdx >= 0 && firstBuilder && phIdx > firstBuilder.idx) {
      violations.push(`propellerhead (idx=${phIdx}) must precede builder '${firstBuilder.tok}' (idx=${firstBuilder.idx})`);
    }
    if (lastBuilder) {
      for (const v of verifierIndices) {
        if (v.idx < lastBuilder.idx) {
          violations.push(
            `verifier/adversarial check '${v.tok}' (idx=${v.idx}) must appear after builder '${lastBuilder.tok}' (idx=${lastBuilder.idx})`
          );
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

module.exports = {
  ROSTER_DIRECTORY,
  LANE_TO_PERSONA,
  PERSONA_PIPELINE_PRIORITY,
  FORBIDDEN_INITIAL_DECOMPOSERS,
  VERIFIER_STAGE_HANDLES,
  resolveRosterEntry,
  validateAgentStageOrder,
  formatEngagedRoster,
  parseRosterFromBoardText,
  parseRosterFromPlanObject,
  detectEngagedRoster,
};
