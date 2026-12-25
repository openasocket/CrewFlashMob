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

let _domainForgeMod = null;
function getDomainForge() {
  if (!_domainForgeMod) {
    _domainForgeMod = require('./domain-forge');
  }
  return _domainForgeMod;
}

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
  'crew-teams': 'flashmob',
  brainstorm: 'flashmob',
  crew: 'flashmob',
  coordinator: 'flashmob',
});

const BUILTIN_HANDLES_LOWER = new Set(ROSTER_DIRECTORY.map((e) => e.handle.toLowerCase()));
const RESERVED_ROSTER_IDS = new Set(['all', 'coordinator', 'monitor', 'verifier']);

function collapseAlnumLower(str) {
  let out = '';
  const s = String(str || '').toLowerCase();
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
      out += s[i];
    }
  }
  return out;
}

const COLLAPSED_FORBIDDEN_ROSTER_TOKENS = (() => {
  const set = new Set();
  for (const e of ROSTER_DIRECTORY) {
    set.add(collapseAlnumLower(e.id));
    set.add(collapseAlnumLower(e.handle));
    set.add(collapseAlnumLower(e.code));
  }
  for (const k of Object.keys(LANE_TO_PERSONA)) set.add(collapseAlnumLower(k));
  for (const k of Object.keys(ALIAS_TO_PERSONA)) set.add(collapseAlnumLower(k));
  for (const k of RESERVED_ROSTER_IDS) set.add(collapseAlnumLower(k));
  return Object.freeze(set);
})();

const EMPTY_CUSTOM_ROSTER_INDEX = Object.freeze({
  __isCustomRosterIndex: true,
  list: Object.freeze([]),
  byId: new Map(),
  byCode: new Map(),
  byHandle: new Map(),
  byCollapsedHandle: new Map(),
});

function normalizeSingleCustomRosterEntry(raw, usedCodes = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!id || !/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(id)) return null;
  if (
    BY_ID.has(id) ||
    BY_CODE.has(id.toUpperCase()) ||
    RESERVED_ROSTER_IDS.has(id) ||
    id.startsWith('verifier-') ||
    Object.prototype.hasOwnProperty.call(LANE_TO_PERSONA, id) ||
    Object.prototype.hasOwnProperty.call(ALIAS_TO_PERSONA, id) ||
    COLLAPSED_FORBIDDEN_ROSTER_TOKENS.has(collapseAlnumLower(id))
  ) {
    return null;
  }
  for (const builtin of ROSTER_DIRECTORY) {
    if (id.startsWith(`${builtin.id}-`) || id.startsWith(`${builtin.id}_`)) {
      return null;
    }
  }

  const rawHandle =
    typeof raw.handle === 'string' && raw.handle.trim()
      ? raw.handle.trim()
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : typeof raw.displayName === 'string' && raw.displayName.trim()
          ? raw.displayName.trim()
          : '';
  const collapsedHandle = collapseAlnumLower(rawHandle);
  if (
    !rawHandle ||
    rawHandle.length > 64 ||
    !collapsedHandle ||
    BUILTIN_HANDLES_LOWER.has(rawHandle.toLowerCase()) ||
    COLLAPSED_FORBIDDEN_ROSTER_TOKENS.has(collapsedHandle)
  ) {
    return null;
  }

  const rawCodeSource =
    typeof raw.code === 'string' && raw.code.trim()
      ? raw.code.trim().toUpperCase()
      : typeof raw.hudCode === 'string' && raw.hudCode.trim()
        ? raw.hudCode.trim().toUpperCase()
        : '';
  const activeUsedCodes = usedCodes instanceof Set ? usedCodes : new Set(BY_CODE.keys());
  let code = rawCodeSource;
  if (!code || activeUsedCodes.has(code)) {
    if (rawCodeSource && BY_CODE.has(rawCodeSource)) {
      return null;
    }
    if (!rawCodeSource) {
      try {
        code = getDomainForge().deriveSafeHudCode('', rawHandle, activeUsedCodes);
      } catch {
        return null;
      }
    } else if (activeUsedCodes.has(rawCodeSource)) {
      try {
        code = getDomainForge().deriveSafeHudCode('', rawHandle, activeUsedCodes);
      } catch {
        return null;
      }
    }
  }
  if (!/^[A-Z0-9]{2,3}$/.test(code) || BY_CODE.has(code)) {
    return null;
  }
  activeUsedCodes.add(code);

  const entry = {
    id,
    code,
    handle: rawHandle,
    custom: true,
  };
  if (typeof raw.domain === 'string' && raw.domain.trim()) {
    entry.domain = raw.domain.trim().toLowerCase();
  }
  if (typeof raw.archetype === 'string' && raw.archetype.trim()) {
    entry.archetype = raw.archetype.trim().toLowerCase();
  }
  if (Number.isInteger(raw.priority)) {
    entry.priority = raw.priority;
  }
  return Object.freeze(entry);
}

function buildCustomRosterIndex(options, extraRawEntries = null) {
  if (!options && (!Array.isArray(extraRawEntries) || extraRawEntries.length === 0)) {
    return EMPTY_CUSTOM_ROSTER_INDEX;
  }
  if (
    options &&
    typeof options === 'object' &&
    options.__isCustomRosterIndex === true &&
    (!Array.isArray(extraRawEntries) || extraRawEntries.length === 0)
  ) {
    return options;
  }

  const rawCandidates = [];
  if (Array.isArray(options)) {
    rawCandidates.push(...options);
  } else if (options && typeof options === 'object') {
    if (options.__isCustomRosterIndex === true && Array.isArray(options.list)) {
      rawCandidates.push(...options.list);
    } else {
      if (Array.isArray(options.customAgents)) {
        rawCandidates.push(...options.customAgents);
      }
      if (typeof options.cwd === 'string' && options.cwd.trim()) {
        const res = getDomainForge().discoverCustomAgents({
          cwd: options.cwd,
          slug: options.slug,
          configDir: options.configDir,
          env: options.env,
        });
        const discovered = Array.isArray(res) ? res : (res && Array.isArray(res.agents) ? res.agents : []);
        rawCandidates.push(...discovered);
      }
    }
  }
  if (Array.isArray(extraRawEntries) && extraRawEntries.length > 0) {
    rawCandidates.push(...extraRawEntries);
  }
  if (rawCandidates.length === 0) {
    return EMPTY_CUSTOM_ROSTER_INDEX;
  }

  const list = [];
  const byId = new Map();
  const byCode = new Map();
  const byHandle = new Map();
  const byCollapsedHandle = new Map();
  const usedCodes = new Set(BY_CODE.keys());

  for (const raw of rawCandidates) {
    let entry = null;
    if (raw && raw.custom === true && raw.id && raw.code && raw.handle && Object.isFrozen(raw) && !usedCodes.has(raw.code)) {
      usedCodes.add(raw.code);
      entry = raw;
    } else {
      entry = normalizeSingleCustomRosterEntry(raw, usedCodes);
    }
    if (!entry) continue;
    if (byId.has(entry.id)) continue;
    byId.set(entry.id, entry);
    if (!byCode.has(entry.code)) {
      byCode.set(entry.code, entry);
    }
    const lowerHandle = entry.handle.toLowerCase();
    if (!byHandle.has(lowerHandle)) {
      byHandle.set(lowerHandle, entry);
    }
    const collapsed = collapseAlnumLower(entry.handle);
    if (collapsed && !byCollapsedHandle.has(collapsed)) {
      byCollapsedHandle.set(collapsed, entry);
    }
    list.push(entry);
  }

  if (list.length === 0) {
    return EMPTY_CUSTOM_ROSTER_INDEX;
  }

  return {
    __isCustomRosterIndex: true,
    list,
    byId,
    byCode,
    byHandle,
    byCollapsedHandle,
  };
}

/**
 * Resolve any persona ID, handle, 2–3 char HUD code, lane name, checker handle,
 * slash command, skill path, or custom/forged `.md` agent into `{ id, code, handle }`.
 */
function resolveRosterEntry(raw, options = undefined) {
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

  const customIdx = options ? buildCustomRosterIndex(options) : EMPTY_CUSTOM_ROSTER_INDEX;

  // Subpath match for skill paths or forged .md paths like ".crew/agents/forensic-auditor.md"
  if (token.includes('/') || token.includes('\\')) {
    const segments = token.split(/[\\/]+/);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      let seg = segments[i];
      if (!seg) continue;
      if (seg.toLowerCase().endsWith('.md') && seg.length > 3 && seg.toLowerCase() !== 'skill.md') {
        seg = seg.slice(0, -3);
      }
      const hit = resolveRosterEntry(seg, customIdx);
      if (hit) return hit;
    }
  }

  if (customIdx.list.length > 0) {
    const strippedMd = lower.endsWith('.md') && lower.length > 3 ? lower.slice(0, -3) : lower;
    if (customIdx.byCode.has(upper)) return customIdx.byCode.get(upper);
    if (customIdx.byId.has(strippedMd)) return customIdx.byId.get(strippedMd);
    if (customIdx.byHandle.has(strippedMd)) return customIdx.byHandle.get(strippedMd);
    const collapsed = collapseAlnumLower(strippedMd);
    if (collapsed && customIdx.byCollapsedHandle.has(collapsed)) {
      return customIdx.byCollapsedHandle.get(collapsed);
    }
    for (const entry of customIdx.list) {
      if (strippedMd.startsWith(`${entry.id}-`)) {
        const suffix = strippedMd.slice(entry.id.length + 1);
        if (/^\d+$/.test(suffix) || suffix === 'verifier' || suffix === 'reviewer' || suffix === 'auditor' || suffix === 'qa') {
          return entry;
        }
      }
    }
  }

  return null;
}

/**
 * Deduplicate and order engaged roster entries canonically (preserving
 * built-in pipeline/directory order first, followed by engaged custom/forged
 * agents ordered by `(priority, id)`) and format compact console shorthand.
 */
function formatEngagedRoster(entries, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const maxVisible = Number.isInteger(opts.maxVisible) && opts.maxVisible > 0 ? opts.maxVisible : 6;
  const includeCoordinator = Boolean(opts.includeCoordinator);
  const customIdx = buildCustomRosterIndex(options);
  const seenBuiltin = new Set();
  const seenCustom = new Map();
  const usedCodes = new Set([...BY_CODE.keys(), ...customIdx.byCode.keys()]);

  for (const item of Array.isArray(entries) ? entries : []) {
    let resolved = null;
    if (item && typeof item === 'object' && item.id) {
      const lowerId = String(item.id).trim().toLowerCase();
      if (BY_ID.has(lowerId)) {
        resolved = BY_ID.get(lowerId);
      } else if (customIdx.byId.has(lowerId)) {
        resolved = customIdx.byId.get(lowerId);
      } else {
        resolved = normalizeSingleCustomRosterEntry(item, usedCodes);
      }
    } else {
      resolved = resolveRosterEntry(item, customIdx);
    }
    if (!resolved) continue;
    if (!includeCoordinator && resolved.id === 'flashmob') continue;
    if (BY_ID.has(resolved.id)) {
      seenBuiltin.add(resolved.id);
    } else if (resolved.custom) {
      if (!seenCustom.has(resolved.id)) {
        seenCustom.set(resolved.id, resolved);
      }
    }
  }

  const orderedBuiltins = ROSTER_DIRECTORY.filter((e) => seenBuiltin.has(e.id));
  const orderedCustom = [...seenCustom.values()].sort((a, b) => {
    const pa = Number.isInteger(a.priority) ? a.priority : 100;
    const pb = Number.isInteger(b.priority) ? b.priority : 100;
    if (pa !== pb) return pa - pb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const ordered = [...orderedBuiltins, ...orderedCustom];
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
 * Extract engaged Crew (and forged/custom) personas from a `.crew/flashmob/<slug>/board.md` file.
 * Strictly O(N) line scanning (zero polynomial regex backtracking).
 */
function parseRosterFromBoardText(rawBoard, options = undefined) {
  const found = [];
  const text = String(rawBoard || '');
  if (!text) return found;
  const customIdx = options ? buildCustomRosterIndex(options) : EMPTY_CUSTOM_ROSTER_INDEX;
  const deferredRosterRoles = new Map();
  const briefedHandles = new Set();
  let currentCoordinatorTarget = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === '<!-- /post -->') {
      currentCoordinatorTarget = null;
      continue;
    }

    // 1. Post open headers: <!-- post 3 from=neckbeard-reviewer to=booking-core -->
    if (line.startsWith('<!-- post ') && line.endsWith('-->')) {
      currentCoordinatorTarget = null;
      const fromIdx = line.indexOf('from=');
      let fromHandle = '';
      if (fromIdx >= 0) {
        const rest = line.slice(fromIdx + 5);
        const endIdx = rest.indexOf(' ');
        fromHandle = (endIdx >= 0 ? rest.slice(0, endIdx) : rest).trim();
        const hit = resolveRosterEntry(fromHandle, customIdx);
        if (hit && fromHandle !== 'coordinator') found.push(hit);
      }
      if (fromHandle === 'coordinator') {
        const toIdx = line.indexOf('to=');
        if (toIdx >= 0) {
          const toRest = line.slice(toIdx + 3, -3).trim();
          const sp = toRest.indexOf(' ');
          const toHandle = (sp >= 0 ? toRest.slice(0, sp) : toRest).trim();
          if (toHandle && toHandle !== 'all') {
            currentCoordinatorTarget = toHandle;
          }
        }
      }
      continue;
    }

    // 2. Roster declaration line: "Roster: @booking-contract decompose @booking-core implement ..."
    if (line.startsWith('Roster:')) {
      const tokens = line.slice(7).trim().split(/\s+/).filter(Boolean);
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok.startsWith('@')) {
          const cleanHandle = tok.slice(1);
          const nextRole = i + 1 < tokens.length && !tokens[i + 1].startsWith('@') ? tokens[i + 1] : null;
          if (nextRole !== null) i += 1;
          if (cleanHandle === 'monitor' || cleanHandle === 'coordinator' || cleanHandle === 'all') {
            continue;
          }
          const handleHit = resolveRosterEntry(tok, customIdx);
          if (handleHit) {
            found.push(handleHit);
          } else if (nextRole) {
            deferredRosterRoles.set(cleanHandle, nextRole);
          }
          continue;
        }
        const hit = resolveRosterEntry(tok, customIdx);
        if (hit) found.push(hit);
      }
      continue;
    }

    // 3. Coordinator role brief line: "You are PropellerHead (decompose) in flashmob ..."
    if (line.startsWith('You are ')) {
      const rest = line.slice(8);
      const parenIdx = rest.indexOf(' (');
      const rawWho = parenIdx > 0 ? rest.slice(0, parenIdx).trim() : (rest.split(/\s+/)[0] || '');
      const hit = resolveRosterEntry(rawWho, customIdx) || resolveRosterEntry(rawWho.replace(/[^A-Za-z0-9-]/g, ''), customIdx);
      if (hit) {
        found.push(hit);
        if (currentCoordinatorTarget) briefedHandles.add(currentCoordinatorTarget);
      }
      continue;
    }

    // 4. Forged/standby methodology path line: "Load your persona methodology by reading <path> directly..."
    if (customIdx.list.length > 0 && line.startsWith('Load your persona methodology by reading ')) {
      const rest = line.slice('Load your persona methodology by reading '.length);
      const endIdx = rest.indexOf(' directly');
      const candidatePath = (endIdx > 0 ? rest.slice(0, endIdx) : rest).trim();
      const hit = resolveRosterEntry(candidatePath, customIdx);
      if (hit) {
        found.push(hit);
        if (currentCoordinatorTarget) briefedHandles.add(currentCoordinatorTarget);
      }
      continue;
    }

    // 5. Persona wire tags: [NECKBEARD-DONE], [FORENSICAUDITOR-DONE], [EDGELORD-REPORT], etc.
    if (line.startsWith('[') && line.includes('-')) {
      const closeBracket = line.indexOf(']');
      if (closeBracket > 2 && closeBracket < 56) {
        const tag = line.slice(1, closeBracket);
        const dash = tag.indexOf('-');
        if (dash > 1) {
          const hit = resolveRosterEntry(tag.slice(0, dash), customIdx);
          if (hit) found.push(hit);
        }
      }
    }
  }

  for (const [sliceHandle, roleTok] of deferredRosterRoles.entries()) {
    if (!briefedHandles.has(sliceHandle)) {
      const roleHit = resolveRosterEntry(roleTok, customIdx);
      if (roleHit) found.push(roleHit);
    }
  }

  return found;
}

/**
 * Extract engaged Crew (and forged/custom) personas from a flashmob `plan.json` object.
 */
function parseRosterFromPlanObject(planObj, options = undefined) {
  const found = [];
  if (!planObj || typeof planObj !== 'object') return found;
  const slices = Array.isArray(planObj.slices) ? planObj.slices : [];
  const members = Array.isArray(planObj.members) ? planObj.members : [];

  const inlineCustomRaw = [];
  for (const s of slices) {
    if (!s || typeof s !== 'object') continue;
    const p = s.persona;
    if (p && typeof p === 'object' && !Array.isArray(p) && !p.basis && (p.archetype || p.domain || p.code || p.agentPath)) {
      inlineCustomRaw.push({
        id: p.id || s.id,
        handle: p.handle || p.name || p.id || s.id,
        code: p.code,
        domain: p.domain,
        archetype: p.archetype,
        priority: p.priority,
      });
    }
  }
  for (const m of members) {
    if (!m || typeof m !== 'object') continue;
    if (m.forged === true || m.hudCode || m.archetype) {
      inlineCustomRaw.push({
        id: m.personaId || m.handle,
        handle: m.displayName || m.personaId || m.handle,
        code: m.hudCode || m.code,
        domain: m.domain,
        archetype: m.archetype,
        priority: m.priority,
      });
    }
  }

  const customIdx = buildCustomRosterIndex(options, inlineCustomRaw);

  for (const s of slices) {
    if (!s || typeof s !== 'object') continue;
    const isForgedSlice =
      typeof s.persona === 'string' ||
      Boolean(s.persona && typeof s.persona === 'object' && !Array.isArray(s.persona) && !s.persona.basis);
    if (typeof s.lane === 'string') {
      const hit = resolveRosterEntry(s.lane, customIdx);
      if (hit) found.push(hit);
    }
    if (typeof s.persona === 'string') {
      const hit = resolveRosterEntry(s.persona, customIdx);
      if (hit) found.push(hit);
    } else if (s.persona && typeof s.persona === 'object') {
      if (typeof s.persona.basis === 'string') {
        const hit = resolveRosterEntry(s.persona.basis, customIdx);
        if (hit) found.push(hit);
      } else if (typeof s.persona.id === 'string') {
        const hit = resolveRosterEntry(s.persona.id, customIdx);
        if (hit) found.push(hit);
      }
    }
    if (!isForgedSlice && typeof s.id === 'string') {
      const hit = resolveRosterEntry(s.id, customIdx);
      if (hit) found.push(hit);
    }
  }
  for (const m of members) {
    if (!m || typeof m !== 'object') continue;
    const isForgedMember = Boolean(m.forged === true || m.hudCode || m.archetype);
    const candidates = isForgedMember
      ? [m.personaId, m.displayName, m.hudCode, m.agentPath]
      : [m.personaId, m.persona, m.lane, m.skill, m.handle];
    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const hit = resolveRosterEntry(candidate, customIdx);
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
function isFatalFsSecurityError(err) {
  if (!err) return false;
  if (err.code === 'ELOOP') return true;
  const msg = `${String(err.code || '')} ${String(err.message || '')}`;
  return /symlink|PathEscape|PathTraversal/i.test(msg);
}

function detectEngagedRoster(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const collected = [];
  let activeBoards = 0;
  let activeSlug = null;
  let latestMtimeMs = -1;

  let baseCustomIdx = EMPTY_CUSTOM_ROSTER_INDEX;
  try {
    baseCustomIdx = buildCustomRosterIndex({
      customAgents: opts.customAgents,
      cwd: resolvedCwd,
      slug: opts.slug,
      configDir: opts.configDir,
      env: opts.env,
    });
  } catch (err) {
    if (isFatalFsSecurityError(err)) throw err;
    baseCustomIdx = Array.isArray(opts.customAgents)
      ? buildCustomRosterIndex(opts.customAgents)
      : EMPTY_CUSTOM_ROSTER_INDEX;
  }

  if (Array.isArray(opts.extraHandles)) {
    for (const h of opts.extraHandles) {
      const hit = resolveRosterEntry(h, baseCustomIdx);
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
        if (entry.isSymbolicLink()) {
          throw new Error(`Refusing symlink in flashmob root: ${path.join(flashmobRoot, entry.name)}`);
        }
        if (!entry.isDirectory()) continue;
        const slugDir = path.join(flashmobRoot, entry.name);
        const boardPath = path.join(slugDir, 'board.md');
        const planPath = path.join(slugDir, 'plan.json');
        let slugCustomIdx = baseCustomIdx;
        try {
          slugCustomIdx = buildCustomRosterIndex({
            customAgents: opts.customAgents,
            cwd: resolvedCwd,
            slug: entry.name,
            configDir: opts.configDir,
            env: opts.env,
          });
        } catch (err) {
          if (isFatalFsSecurityError(err)) throw err;
          slugCustomIdx = baseCustomIdx;
        }

        try {
          const bst = assertNotSymlinkIfExists(boardPath, 'board.md');
          if (bst && bst.isFile() && bst.size > 0 && bst.size <= MAX_BOARD_SCAN_BYTES) {
            activeBoards += 1;
            if (bst.mtimeMs >= latestMtimeMs) {
              latestMtimeMs = bst.mtimeMs;
              activeSlug = entry.name;
            }
            const raw = readRegularFileBounded(boardPath, MAX_BOARD_SCAN_BYTES, 'board.md', resolvedCwd);
            collected.push(...parseRosterFromBoardText(raw, slugCustomIdx));
          }
        } catch (err) {
          if (isFatalFsSecurityError(err)) throw err;
        }

        try {
          const pst = assertNotSymlinkIfExists(planPath, 'plan.json');
          if (pst && pst.isFile() && pst.size > 0 && pst.size <= MAX_PLAN_SCAN_BYTES) {
            const raw = readRegularFileBounded(planPath, MAX_PLAN_SCAN_BYTES, 'plan.json', resolvedCwd);
            collected.push(...parseRosterFromPlanObject(JSON.parse(raw), slugCustomIdx));
          }
        } catch (err) {
          if (isFatalFsSecurityError(err)) throw err;
        }
      }
    }
  } catch (err) {
    if (isFatalFsSecurityError(err)) throw err;
  }

  // Fallback: check workspace-root plan.json only if no board roster was found yet
  if (collected.length === 0) {
    try {
      const rootPlan = path.join(resolvedCwd, 'plan.json');
      const pst = assertNotSymlinkIfExists(rootPlan, 'workspace plan.json');
      if (pst && pst.isFile() && pst.size > 0 && pst.size <= MAX_PLAN_SCAN_BYTES) {
        const parsed = JSON.parse(readRegularFileBounded(rootPlan, MAX_PLAN_SCAN_BYTES, 'workspace plan.json', resolvedCwd));
        if (parsed && (Array.isArray(parsed.slices) || Array.isArray(parsed.members))) {
          collected.push(...parseRosterFromPlanObject(parsed, baseCustomIdx));
        }
      }
    } catch (err) {
      if (isFatalFsSecurityError(err)) throw err;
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
  const customIdx = opts && (opts.customAgents || opts.cwd) ? buildCustomRosterIndex(opts) : EMPTY_CUSTOM_ROSTER_INDEX;
  const customVerifierIds = new Set();
  const customBuilderIds = new Set();
  const customStrategistIds = new Set();
  for (const entry of customIdx.list) {
    if (entry.archetype === 'verifier') {
      customVerifierIds.add(entry.id);
    } else if (entry.archetype === 'strategist') {
      customStrategistIds.add(entry.id);
    } else if (entry.archetype === 'investigator' || entry.archetype === 'producer' || entry.archetype === 'synthesizer') {
      customBuilderIds.add(entry.id);
    }
  }
  const normalized = stageOrder.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
  const resolvedIds = normalized.map((tok) => {
    const entry = resolveRosterEntry(tok, customIdx);
    return entry ? entry.id : tok;
  });

  const requireCoordinatorFirst = opts.requireCoordinatorFirst !== false;
  const requireRainmaker = Boolean(opts.requireRainmaker);
  const isBuildTask = opts.isBuildTask !== false;
  const forbiddenSet = new Set([...FORBIDDEN_INITIAL_DECOMPOSERS, ...customVerifierIds]);

  if (requireCoordinatorFirst && resolvedIds[0] !== 'headhoncho') {
    violations.push(`stageOrder[0] must be 'headhoncho' coordinator, got '${normalized[0]}'`);
  }

  // First non-coordinator persona must NEVER be a forbidden initial decomposer (e.g. edgelord/tinfoil/redline or forged verifier)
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
    const strategistIndices = [];
    const verifierIndices = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const tok = normalized[i];
      const id = resolvedIds[i];
      const isVerifierTok =
        VERIFIER_STAGE_HANDLES.has(tok) ||
        id === 'edgelord' ||
        id === 'tinfoil' ||
        id === 'redline' ||
        customVerifierIds.has(id);
      if (isVerifierTok) {
        verifierIndices.push({ idx: i, tok });
      } else if (customStrategistIds.has(id)) {
        strategistIndices.push({ idx: i, tok, id });
      } else if (BUILDER_PERSONA_IDS.has(id) || customBuilderIds.has(id)) {
        builderIndices.push({ idx: i, tok, id });
      }
    }

    const firstBuilder = builderIndices.length > 0 ? builderIndices[0] : null;
    const lastBuilder = builderIndices.length > 0 ? builderIndices[builderIndices.length - 1] : null;
    const lastStrategist = strategistIndices.length > 0 ? strategistIndices[strategistIndices.length - 1] : null;

    if (rmIdx >= 0 && firstBuilder && rmIdx > firstBuilder.idx) {
      violations.push(`rainmaker (idx=${rmIdx}) must precede builder '${firstBuilder.tok}' (idx=${firstBuilder.idx})`);
    }
    if (phIdx >= 0 && firstBuilder && phIdx > firstBuilder.idx) {
      violations.push(`propellerhead (idx=${phIdx}) must precede builder '${firstBuilder.tok}' (idx=${firstBuilder.idx})`);
    }
    if (lastStrategist) {
      for (const v of verifierIndices) {
        if (v.idx < lastStrategist.idx) {
          violations.push(
            `verifier/adversarial check '${v.tok}' (idx=${v.idx}) must appear after strategist '${lastStrategist.tok}' (idx=${lastStrategist.idx})`
          );
        }
      }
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
