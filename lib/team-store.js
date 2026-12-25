'use strict';
/**
 * Reusable Saved Crew Teams (`crew.team.v1`) — Editable Single-File Markdown Store.
 *
 * Allows users to persist, name, edit, rename, promote, export/import, and delete
 * reusable multi-agent teams combining any mix of the 16 built-in Crew personas and
 * saved forged/custom `.md` domain specialists (`lib/domain-forge.js`).
 *
 * Storage (2-tier overlay registry, highest precedence first):
 *   1. `project`: `<repoRoot>/.crew/teams/<id>.md`
 *   2. `global`:  `$CREW_CONFIG_DIR/teams/<id>.md`
 *
 * Invariants:
 *   - Zero external npm dependencies (Node >= 18 stdlib only).
 *   - Strictly O(N) linear parsing (reusing `lib/domain-forge.js` linear YAML helpers).
 *   - Fail-closed symlink/path-traversal protection via `lib/fs-safe.js` (`0o700` dirs, `0o600` files).
 *   - Canonical Axis A (`<= 8192 B` CLI stdout) vs Axis B (`16384 B` file cap, `128` teams/tier).
 *   - Canonical Crew Universe `pipelinePriority` ordering when resolving team members.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  isPathInsideDir,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  resolveCrewConfigDir,
} = require('./fs-safe');
const { OFFICIAL_HANDLES } = require('./flashmob');
const { PERSONA_PIPELINE_PRIORITY } = require('./roster');
const { VALID_PROMPT_WEIGHTS } = require('./prompt-compiler');
const {
  VALID_FORGE_MODES,
  BUILTIN_PERSONA_SUMMARIES,
  validateDomainSlug,
  validateCustomAgentId,
  discoverCustomAgents,
  quoteYamlString,
  unquoteYamlScalarLinear,
  stripUnquotedYamlCommentLinear,
  parseInlineYamlArrayLinear,
  formatInlineYamlArray,
  hasDisallowedDocumentControlChars,
  hasSingleLineControlChars,
  containsBoardCommentMarkers,
  hasLoneSurrogate,
  sliceUtf8Bounded,
  isFatalFsSecurityError,
  FORBIDDEN_PROTO_KEYS,
} = require('./domain-forge');

const TEAM_SCHEMA = 'crew.team.v1';

// Axis A: LLM-facing CLI stdout cap (mirrors MAX_FORGE_OUTPUT_BYTES / MAX_CLI_JSON_BYTES)
const MAX_TEAM_OUTPUT_BYTES = 8192;

// Axis B: Disk read & registry caps (mirrors MAX_CONFIG_FILE_BYTES & MAX_CUSTOM_AGENTS_PER_TIER)
const MAX_TEAM_FILE_BYTES = 16 * 1024;
const MAX_TEAMS_PER_TIER = 128;
const MAX_TEAM_MEMBERS = 16;
const MAX_TEAM_NAME_CHARS = 96;
const MAX_TEAM_DESCRIPTION_CHARS = 240;
const MAX_TEAM_NOTES_ITEMS = 16;
const MAX_TEAM_NOTE_CHARS = 320;

const VALID_TEAM_SCOPES = Object.freeze(['project', 'global']);
const VALID_TEAM_SCOPE_SET = new Set(VALID_TEAM_SCOPES);
const VALID_SPARK_MODES = Object.freeze(['auto', 'on', 'off']);
const VALID_SPARK_MODE_SET = new Set(VALID_SPARK_MODES);
const VALID_FORGE_MODE_SET = new Set(VALID_FORGE_MODES);
const VALID_PROMPT_WEIGHT_SET = new Set(VALID_PROMPT_WEIGHTS);

const RESERVED_TEAM_IDS = Object.freeze(
  new Set(['all', 'default', 'none', 'coordinator', 'monitor', 'verifier', 'menu', 'manage', 'new', 'create', 'list'])
);

const BUILTIN_PERSONA_MAP = Object.freeze(
  BUILTIN_PERSONA_SUMMARIES.reduce((acc, entry) => {
    acc[entry.id] = entry;
    return acc;
  }, Object.create(null))
);

const OFFICIAL_ID_SET = new Set(Object.keys(OFFICIAL_HANDLES).map((k) => k.toLowerCase()));
const OFFICIAL_HANDLE_TO_ID = Object.freeze(
  Object.entries(OFFICIAL_HANDLES).reduce((acc, [id, handle]) => {
    acc[handle.toLowerCase()] = id;
    return acc;
  }, Object.create(null))
);

class TeamStoreError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'TeamStoreError';
    this.code = code;
    if (details) this.details = details;
  }
}

function isValidSlugSegment(str, minLen, maxLen) {
  if (typeof str !== 'string') return false;
  if (str.length < minLen || str.length > maxLen) return false;
  const first = str.charCodeAt(0);
  const last = str.charCodeAt(str.length - 1);
  if (!(first >= 97 && first <= 122)) return false;
  if (!((last >= 97 && last <= 122) || (last >= 48 && last <= 57))) return false;
  let prevDash = false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    const isLower = c >= 97 && c <= 122;
    const isDigit = c >= 48 && c <= 57;
    const isDash = c === 45;
    if (!isLower && !isDigit && !isDash) return false;
    if (isDash && prevDash) return false;
    prevDash = isDash;
  }
  return true;
}

function validateTeamId(rawId) {
  if (typeof rawId !== 'string') {
    return { ok: false, error: 'Team id must be a string' };
  }
  const trimmed = rawId.trim().toLowerCase();
  if (!isValidSlugSegment(trimmed, 2, 48)) {
    return {
      ok: false,
      error: `Invalid team id '${rawId}': expected 2..48 lowercase letters, digits, or single hyphens starting with a letter`,
    };
  }
  if (RESERVED_TEAM_IDS.has(trimmed)) {
    return { ok: false, error: `Team id '${trimmed}' is reserved` };
  }
  return { ok: true, value: trimmed };
}

function validateSingleLineField(raw, label, maxChars, { required = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) return { ok: false, error: `${label} is required` };
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a string` };
  }
  if (hasLoneSurrogate(raw)) {
    return { ok: false, error: `${label} contains lone UTF-16 surrogates` };
  }
  if (hasSingleLineControlChars(raw)) {
    return { ok: false, error: `${label} must be single-line text without control characters` };
  }
  const trimmed = raw.trim();
  if (required && !trimmed) {
    return { ok: false, error: `${label} cannot be empty` };
  }
  if (trimmed.length > maxChars) {
    return { ok: false, error: `${label} exceeds ${maxChars} characters` };
  }
  if (containsBoardCommentMarkers(trimmed)) {
    return { ok: false, error: `${label} must not contain raw HTML comment delimiters (<!-- or -->)` };
  }
  return { ok: true, value: trimmed };
}

function normalizeMemberToken(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Team member id must be a string' };
  }
  let clean = raw.trim();
  if (clean.startsWith('@') || clean.startsWith('/')) clean = clean.slice(1);
  const lower = clean.toLowerCase();
  if (!lower) {
    return { ok: false, error: 'Team member id cannot be empty' };
  }
  if (OFFICIAL_ID_SET.has(lower)) {
    return { ok: true, value: lower };
  }
  if (OFFICIAL_HANDLE_TO_ID[lower]) {
    return { ok: true, value: OFFICIAL_HANDLE_TO_ID[lower] };
  }
  const customCheck = validateCustomAgentId(lower);
  if (customCheck.ok) {
    return { ok: true, value: customCheck.value };
  }
  return {
    ok: false,
    error: `Invalid team member '${raw}': must be one of the 16 built-in Crew personas or a valid custom agent slug`,
  };
}

function validateMembersList(rawMembers) {
  if (!Array.isArray(rawMembers)) {
    return { ok: false, error: 'Team members must be a non-empty array' };
  }
  if (rawMembers.length === 0) {
    return { ok: false, error: 'Team must contain at least 1 member' };
  }
  if (rawMembers.length > MAX_TEAM_MEMBERS) {
    return { ok: false, error: `Team cannot exceed ${MAX_TEAM_MEMBERS} members` };
  }
  const deduped = [];
  const seen = new Set();
  for (let i = 0; i < rawMembers.length; i += 1) {
    const check = normalizeMemberToken(rawMembers[i]);
    if (!check.ok) {
      return { ok: false, error: `members[${i}]: ${check.error}` };
    }
    if (!seen.has(check.value)) {
      seen.add(check.value);
      deduped.push(check.value);
    }
  }
  return { ok: true, value: deduped };
}

function validateNotesList(rawNotes) {
  if (rawNotes === undefined || rawNotes === null) {
    return { ok: true, value: [] };
  }
  const list = Array.isArray(rawNotes) ? rawNotes : typeof rawNotes === 'string' ? rawNotes.split(/\r?\n/) : null;
  if (!list) {
    return { ok: false, error: 'Team notes must be an array of strings or multiline text' };
  }
  const out = [];
  for (const rawLine of list) {
    if (typeof rawLine !== 'string') {
      return { ok: false, error: 'Team notes items must be strings' };
    }
    const stripped = rawLine.trim().replace(/^[-*]\s+/, '').trim();
    if (!stripped) continue;
    const check = validateSingleLineField(stripped, 'notes item', MAX_TEAM_NOTE_CHARS, { required: true });
    if (!check.ok) return check;
    if (out.length >= MAX_TEAM_NOTES_ITEMS) {
      return { ok: false, error: `Team notes cannot exceed ${MAX_TEAM_NOTES_ITEMS} items` };
    }
    out.push(check.value);
  }
  return { ok: true, value: out };
}

function computeTeamContentHash(spec) {
  const canonical = {
    schema: TEAM_SCHEMA,
    id: spec.id,
    name: spec.name,
    description: spec.description || '',
    domain: spec.domain || null,
    members: Array.isArray(spec.members) ? [...spec.members] : [],
    defaultPromptWeight: spec.defaultPromptWeight || null,
    defaultSpark: spec.defaultSpark || null,
    defaultForge: spec.defaultForge || null,
    notes: Array.isArray(spec.notes) ? [...spec.notes] : [],
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function validateTeamSpec(rawSpec) {
  const errors = [];
  if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
    return { ok: false, errors: ['Team spec must be a plain object'] };
  }
  for (const key of Object.keys(rawSpec)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      return { ok: false, errors: [`Forbidden prototype key '${key}' in team spec`] };
    }
  }

  const schema = rawSpec.schema !== undefined ? String(rawSpec.schema).trim() : TEAM_SCHEMA;
  if (schema !== TEAM_SCHEMA) {
    errors.push(`Unsupported team schema '${schema}': expected '${TEAM_SCHEMA}'`);
  }

  const idRes = validateTeamId(rawSpec.id);
  if (!idRes.ok) errors.push(idRes.error);

  const nameRes = validateSingleLineField(rawSpec.name, 'name', MAX_TEAM_NAME_CHARS, { required: true });
  if (!nameRes.ok) errors.push(nameRes.error);

  const descRes = validateSingleLineField(rawSpec.description, 'description', MAX_TEAM_DESCRIPTION_CHARS, {
    required: false,
  });
  if (!descRes.ok) errors.push(descRes.error);

  let domain = null;
  if (rawSpec.domain !== undefined && rawSpec.domain !== null && String(rawSpec.domain).trim() !== '') {
    const domRes = validateDomainSlug(rawSpec.domain);
    if (!domRes.ok) errors.push(domRes.error);
    else domain = domRes.value;
  }

  const membersRes = validateMembersList(rawSpec.members);
  if (!membersRes.ok) errors.push(membersRes.error);

  const rawPromptWeight =
    rawSpec.defaultPromptWeight !== undefined ? rawSpec.defaultPromptWeight : rawSpec.default_prompt_weight;
  let defaultPromptWeight = null;
  if (rawPromptWeight !== undefined && rawPromptWeight !== null && String(rawPromptWeight).trim() !== '') {
    const pw = String(rawPromptWeight).trim().toLowerCase();
    if (!VALID_PROMPT_WEIGHT_SET.has(pw)) {
      errors.push(
        `Invalid default_prompt_weight '${rawPromptWeight}': expected one of ${VALID_PROMPT_WEIGHTS.join(', ')}`
      );
    } else {
      defaultPromptWeight = pw;
    }
  }

  const rawSpark = rawSpec.defaultSpark !== undefined ? rawSpec.defaultSpark : rawSpec.default_spark;
  let defaultSpark = null;
  if (rawSpark !== undefined && rawSpark !== null && String(rawSpark).trim() !== '') {
    const sp = String(rawSpark).trim().toLowerCase();
    if (!VALID_SPARK_MODE_SET.has(sp)) {
      errors.push(`Invalid default_spark '${rawSpark}': expected one of ${VALID_SPARK_MODES.join(', ')}`);
    } else {
      defaultSpark = sp;
    }
  }

  const rawForge = rawSpec.defaultForge !== undefined ? rawSpec.defaultForge : rawSpec.default_forge;
  let defaultForge = null;
  if (rawForge !== undefined && rawForge !== null && String(rawForge).trim() !== '') {
    const fg = String(rawForge).trim().toLowerCase();
    if (!VALID_FORGE_MODE_SET.has(fg)) {
      errors.push(`Invalid default_forge '${rawForge}': expected one of ${VALID_FORGE_MODES.join(', ')}`);
    } else {
      defaultForge = fg;
    }
  }

  const notesRes = validateNotesList(rawSpec.notes);
  if (!notesRes.ok) errors.push(notesRes.error);

  const rawUpdated = rawSpec.updatedAtUtc !== undefined ? rawSpec.updatedAtUtc : rawSpec.updated_at_utc;
  let updatedAtUtc = new Date().toISOString();
  if (rawUpdated !== undefined && rawUpdated !== null && String(rawUpdated).trim() !== '') {
    const cleanTs = String(rawUpdated).trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(cleanTs)) {
      errors.push(`Invalid updated_at_utc '${rawUpdated}': expected ISO-8601 UTC timestamp`);
    } else {
      updatedAtUtc = cleanTs;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const normalized = {
    schema: TEAM_SCHEMA,
    id: idRes.value,
    name: nameRes.value,
    description: descRes.value,
    domain,
    members: membersRes.value,
    defaultPromptWeight,
    defaultSpark,
    defaultForge,
    notes: notesRes.value,
    updatedAtUtc,
  };
  normalized.contentHash = computeTeamContentHash(normalized);

  return { ok: true, normalized };
}

function renderTeamMarkdown(teamSpec) {
  const check = validateTeamSpec(teamSpec);
  if (!check.ok) {
    throw new TeamStoreError('InvalidTeamSpec', `Invalid team spec: ${check.errors.join('; ')}`, {
      errors: check.errors,
    });
  }
  const n = check.normalized;
  const fmLines = [
    '---',
    `schema: ${TEAM_SCHEMA}`,
    `id: ${n.id}`,
    `name: ${quoteYamlString(n.name)}`,
  ];
  if (n.description) fmLines.push(`description: ${quoteYamlString(n.description)}`);
  if (n.domain) fmLines.push(`domain: ${n.domain}`);
  fmLines.push(`members: ${formatInlineYamlArray(n.members)}`);
  if (n.defaultPromptWeight) fmLines.push(`default_prompt_weight: ${n.defaultPromptWeight}`);
  if (n.defaultSpark) fmLines.push(`default_spark: ${n.defaultSpark}`);
  if (n.defaultForge) fmLines.push(`default_forge: ${n.defaultForge}`);
  fmLines.push(`content_hash: ${n.contentHash}`);
  fmLines.push(`updated_at_utc: ${n.updatedAtUtc}`);
  fmLines.push('---');

  const bodyLines = [
    '',
    `# ${n.name} (${n.id})`,
    '',
  ];
  if (n.description) {
    bodyLines.push(n.description, '');
  }
  bodyLines.push('## Notes');
  if (n.notes.length > 0) {
    for (const item of n.notes) {
      bodyLines.push(`- ${item}`);
    }
  } else {
    bodyLines.push(`- Reusable Crew team (${n.members.join(', ')}).`);
  }
  bodyLines.push('');

  const rendered = `${fmLines.join('\n')}\n${bodyLines.join('\n')}`;
  if (Buffer.byteLength(rendered, 'utf8') > MAX_TEAM_FILE_BYTES) {
    throw new TeamStoreError(
      'TeamFileTooLarge',
      `Rendered team Markdown exceeds ${MAX_TEAM_FILE_BYTES} bytes`
    );
  }
  return rendered;
}

function parseTeamMarkdown(rawText, meta = {}) {
  if (typeof rawText !== 'string') {
    throw new TeamStoreError('InvalidTeamMarkdown', 'Team Markdown input must be a string');
  }
  const byteLen = Buffer.byteLength(rawText, 'utf8');
  if (byteLen === 0 || byteLen > MAX_TEAM_FILE_BYTES) {
    throw new TeamStoreError(
      'InvalidTeamFileSize',
      `Team Markdown file must be 1..${MAX_TEAM_FILE_BYTES} bytes (got ${byteLen})`
    );
  }
  if (hasLoneSurrogate(rawText)) {
    throw new TeamStoreError('InvalidEncoding', 'Team Markdown contains lone UTF-16 surrogates');
  }
  if (hasDisallowedDocumentControlChars(rawText)) {
    throw new TeamStoreError('InvalidControlChars', 'Team Markdown contains disallowed control characters');
  }
  if (containsBoardCommentMarkers(rawText)) {
    throw new TeamStoreError('ForbiddenCommentMarker', 'Team Markdown must not contain <!-- or --> markers');
  }

  const normalizedText = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalizedText.split('\n');
  if (lines[0].trim() !== '---') {
    throw new TeamStoreError('MissingFrontmatter', 'Team Markdown must begin with YAML frontmatter (---)');
  }
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 1) {
    throw new TeamStoreError('UnterminatedFrontmatter', 'Team Markdown frontmatter is missing closing ---');
  }

  const fm = Object.create(null);
  let activeListKey = null;
  for (let i = 1; i < endIdx; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (activeListKey && /^\s+-\s+/.test(rawLine)) {
      const itemRaw = stripUnquotedYamlCommentLinear(rawLine.replace(/^\s+-\s+/, '').trim());
      fm[activeListKey].push(unquoteYamlScalarLinear(itemRaw));
      continue;
    }
    activeListKey = null;

    const colonIdx = rawLine.indexOf(':');
    if (colonIdx <= 0) {
      throw new TeamStoreError('InvalidFrontmatterLine', `Invalid frontmatter line ${i + 1}`);
    }
    const key = rawLine.slice(0, colonIdx).trim();
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new TeamStoreError('ForbiddenKey', `Forbidden frontmatter key '${key}'`);
    }
    const valRaw = stripUnquotedYamlCommentLinear(rawLine.slice(colonIdx + 1).trim());
    if (valRaw === '') {
      fm[key] = [];
      activeListKey = key;
      continue;
    }
    if (valRaw.startsWith('[')) {
      fm[key] = parseInlineYamlArrayLinear(valRaw);
    } else {
      fm[key] = unquoteYamlScalarLinear(valRaw);
    }
  }

  // Parse body notes under `## Notes` (linear scan)
  const notes = [];
  let inNotes = false;
  for (let i = endIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('## ')) {
      const heading = trimmed.slice(3).trim().toLowerCase();
      inNotes = heading === 'notes' || heading === 'routing notes' || heading === 'purpose';
      continue;
    }
    if (trimmed.startsWith('# ')) continue;
    if (inNotes) {
      const item = trimmed.replace(/^[-*]\s+/, '').trim();
      if (item && notes.length < MAX_TEAM_NOTES_ITEMS) {
        notes.push(item);
      }
    }
  }

  const candidate = {
    schema: fm.schema,
    id: fm.id,
    name: fm.name,
    description: fm.description || '',
    domain: fm.domain || null,
    members: Array.isArray(fm.members) ? fm.members : [],
    defaultPromptWeight: fm.default_prompt_weight || fm.defaultPromptWeight || null,
    defaultSpark: fm.default_spark || fm.defaultSpark || null,
    defaultForge: fm.default_forge || fm.defaultForge || null,
    notes,
    updatedAtUtc: fm.updated_at_utc || fm.updatedAtUtc,
  };

  const check = validateTeamSpec(candidate);
  if (!check.ok) {
    throw new TeamStoreError(
      'InvalidTeamSpec',
      `Invalid team file${meta.filePath ? ` (${meta.filePath})` : ''}: ${check.errors.join('; ')}`,
      { errors: check.errors }
    );
  }
  if (meta.expectedId && check.normalized.id !== meta.expectedId) {
    throw new TeamStoreError(
      'TeamIdFilenameMismatch',
      `Team frontmatter id '${check.normalized.id}' does not match filename stem '${meta.expectedId}'`
    );
  }

  return {
    ...check.normalized,
    ...(meta.scope ? { scope: meta.scope } : {}),
    ...(meta.filePath ? { path: meta.filePath } : {}),
  };
}

function resolveTeamDirs(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;

  const rawCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : process.cwd();
  assertNoAncestorSymlinks(rawCwd, 'workspace directory');
  assertNotSymlinkIfExists(rawCwd, 'workspace directory');
  const resolvedCwd = path.resolve(rawCwd);

  const rawConfigDir =
    typeof opts.configDir === 'string' && opts.configDir.trim()
      ? opts.configDir.trim()
      : resolveCrewConfigDir(env);
  assertNoAncestorSymlinks(rawConfigDir, 'Crew config directory');
  assertNotSymlinkIfExists(rawConfigDir, 'Crew config directory');
  const resolvedConfigDir = path.resolve(rawConfigDir);

  const projectDir = path.join(resolvedCwd, '.crew', 'teams');
  if (!isPathInsideDir(projectDir, resolvedCwd)) {
    throw new TeamStoreError('PathEscape', 'Resolved project teams directory escaped workspace root');
  }
  assertNoAncestorSymlinks(projectDir, '.crew/teams', resolvedCwd);
  assertNotSymlinkIfExists(projectDir, '.crew/teams');

  const globalDir = path.join(resolvedConfigDir, 'teams');
  if (!isPathInsideDir(globalDir, resolvedConfigDir)) {
    throw new TeamStoreError('PathEscape', 'Resolved global teams directory escaped config root');
  }
  assertNoAncestorSymlinks(globalDir, '$CREW_CONFIG_DIR/teams', resolvedConfigDir);
  assertNotSymlinkIfExists(globalDir, '$CREW_CONFIG_DIR/teams');

  return {
    cwd: resolvedCwd,
    configDir: resolvedConfigDir,
    projectDir,
    globalDir,
  };
}

function resolveScopeDirInfo(dirs, scope) {
  if (scope === 'project') {
    return { dir: dirs.projectDir, stopDir: dirs.cwd, label: '.crew/teams' };
  }
  if (scope === 'global') {
    return { dir: dirs.globalDir, stopDir: dirs.configDir, label: '$CREW_CONFIG_DIR/teams' };
  }
  throw new TeamStoreError(
    'InvalidTeamScope',
    `Invalid scope '${scope}': expected one of ${VALID_TEAM_SCOPES.join(', ')}`
  );
}

function scanTeamTierDir(dirPath, scope, stopDir, label) {
  assertNoAncestorSymlinks(dirPath, label, stopDir);
  const dirStat = assertNotSymlinkIfExists(dirPath, label);
  if (!dirStat) return [];
  if (!dirStat.isDirectory()) {
    throw new TeamStoreError('InvalidTeamsDirectory', `Expected directory at ${label}: ${dirPath}`);
  }

  const rawEntries = fs.readdirSync(dirPath).sort();
  const teams = [];
  let mdCount = 0;
  for (const name of rawEntries) {
    if (name.endsWith('.lock') || name.endsWith('.recover') || name.endsWith('.tmp')) {
      continue;
    }
    const entryPath = path.join(dirPath, name);
    const st = assertNotSymlinkIfExists(entryPath, `${label}/${name}`);
    if (!st || !st.isFile() || !name.endsWith('.md')) continue;
    mdCount += 1;
    if (mdCount > MAX_TEAMS_PER_TIER) break;

    const stem = name.slice(0, -3);
    const idCheck = validateTeamId(stem);
    if (!idCheck.ok) {
      throw new TeamStoreError('InvalidTeamFilename', `Invalid team filename '${name}': ${idCheck.error}`);
    }
    const rawMd = readRegularFileBounded(entryPath, MAX_TEAM_FILE_BYTES, `${label}/${name}`, stopDir);
    const parsed = parseTeamMarkdown(rawMd, {
      expectedId: idCheck.value,
      scope,
      filePath: entryPath,
    });
    teams.push(parsed);
  }
  return teams;
}

/**
 * Discover saved Crew teams across `project` (`.crew/teams`) and `global`
 * (`$CREW_CONFIG_DIR/teams`) with `project` taking precedence over `global`.
 */
function discoverTeams(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const dirs = resolveTeamDirs(opts);
  const requestedScope =
    opts.scope !== undefined && opts.scope !== null ? String(opts.scope).trim().toLowerCase() : 'all';

  if (requestedScope !== 'all' && !VALID_TEAM_SCOPE_SET.has(requestedScope)) {
    throw new TeamStoreError(
      'InvalidTeamScope',
      `Invalid scope '${opts.scope}': expected all, project, or global`
    );
  }

  const orderedScopes = requestedScope === 'all' ? ['project', 'global'] : [requestedScope];
  const byId = new Map();
  const byTier = { project: [], global: [] };

  for (const sc of orderedScopes) {
    const info = resolveScopeDirInfo(dirs, sc);
    const tierTeams = scanTeamTierDir(info.dir, sc, info.stopDir, info.label);
    byTier[sc] = tierTeams;
    for (const team of tierTeams) {
      if (!byId.has(team.id)) {
        byId.set(team.id, { ...team, shadowedScopes: [] });
      } else {
        byId.get(team.id).shadowedScopes.push(sc);
      }
    }
  }

  const teams = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { teams, byTier, dirs };
}

/**
 * Resolve a single team's member list against the 16 built-in Crew personas and
 * discovered custom/forged `.md` agents, sorted in canonical `pipelinePriority` order.
 */
function resolveTeamMembers(members, options = {}) {
  const customDisc = discoverCustomAgents({
    cwd: options.cwd,
    slug: options.slug,
    scope: 'all',
    configDir: options.configDir,
    env: options.env,
  });
  const customById = new Map(customDisc.agents.map((a) => [a.id, a]));

  const resolvedMembers = [];
  const missingCustomMembers = [];

  for (const memberId of Array.isArray(members) ? members : []) {
    if (BUILTIN_PERSONA_MAP[memberId]) {
      const b = BUILTIN_PERSONA_MAP[memberId];
      resolvedMembers.push({
        id: b.id,
        handle: b.handle,
        kind: 'builtin',
        priority: Number.isInteger(PERSONA_PIPELINE_PRIORITY[b.id]) ? PERSONA_PIPELINE_PRIORITY[b.id] : b.priority,
        summary: b.summary,
      });
    } else if (customById.has(memberId)) {
      const c = customById.get(memberId);
      resolvedMembers.push({
        id: c.id,
        handle: c.handle,
        code: c.code,
        kind: 'custom',
        domain: c.domain,
        archetype: c.archetype,
        priority: c.priority,
        writesAllowed: c.writesAllowed,
        verifiedBy: c.verifiedBy,
        scope: c.scope,
        path: c.path,
      });
    } else {
      missingCustomMembers.push(memberId);
    }
  }

  // Canonical pipelinePriority ordering: HeadHoncho (10) -> RainMaker (20) -> PropellerHead (30)
  // -> builders/specialists (40..50) -> read-only verifiers (60..210)
  resolvedMembers.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    orderedMemberIds: resolvedMembers.map((m) => m.id),
    resolvedMembers,
    missingCustomMembers,
  };
}

/**
 * Resolve a saved team by exact `id` or case-insensitive display `name`.
 */
function resolveTeam(idOrName, options = {}) {
  if (typeof idOrName !== 'string' || !idOrName.trim()) return null;
  const query = idOrName.trim().toLowerCase();
  const { teams } = discoverTeams(options);
  let found = null;
  for (const t of teams) {
    if (t.id === query || t.name.toLowerCase() === query) {
      found = t;
      break;
    }
  }
  if (!found) return null;
  if (options.includeMemberDetails === false) return found;
  const details = resolveTeamMembers(found.members, options);
  return {
    ...found,
    orderedMemberIds: details.orderedMemberIds,
    resolvedMembers: details.resolvedMembers,
    missingCustomMembers: details.missingCustomMembers,
  };
}

function saveTeam(spec, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const scope = opts.scope !== undefined ? String(opts.scope).trim().toLowerCase() : 'project';
  if (!VALID_TEAM_SCOPE_SET.has(scope)) {
    throw new TeamStoreError(
      'InvalidTeamScope',
      `saveTeam scope must be one of ${VALID_TEAM_SCOPES.join(', ')}, got '${opts.scope}'`
    );
  }
  const force = Boolean(opts.force);

  const check = validateTeamSpec({
    ...spec,
    updatedAtUtc: (spec && (spec.updatedAtUtc || spec.updated_at_utc)) || new Date().toISOString(),
  });
  if (!check.ok) {
    throw new TeamStoreError('InvalidTeamSpec', `Cannot save invalid team: ${check.errors.join('; ')}`, {
      errors: check.errors,
    });
  }
  const normalized = check.normalized;
  const dirs = resolveTeamDirs(opts);
  const dirInfo = resolveScopeDirInfo(dirs, scope);
  const targetPath = path.join(dirInfo.dir, `${normalized.id}.md`);
  if (!isPathInsideDir(targetPath, dirInfo.dir)) {
    throw new TeamStoreError('PathEscape', `Target path escaped ${dirInfo.label}`);
  }

  assertNoAncestorSymlinks(targetPath, `${dirInfo.label}/${normalized.id}.md`, dirInfo.stopDir);
  fs.mkdirSync(dirInfo.dir, { recursive: true, mode: 0o700 });

  const markdown = renderTeamMarkdown(normalized);

  return withExclusiveLock(
    targetPath,
    () => {
      const existingStat = assertNotSymlinkIfExists(targetPath, `${dirInfo.label}/${normalized.id}.md`);
      if (existingStat && !existingStat.isFile()) {
        throw new TeamStoreError('InvalidTeamFile', `Expected regular file at ${targetPath}`);
      }
      if (existingStat && opts.createOnly && !force) {
        throw new TeamStoreError(
          'TeamAlreadyExists',
          `Team '${normalized.id}' already exists in ${scope} scope (pass --force to overwrite)`
        );
      }
      writeAtomicNoFollow(targetPath, markdown, `${dirInfo.label}/${normalized.id}.md`, 0o600);
      return {
        ok: true,
        scope,
        path: targetPath,
        team: { ...normalized, scope, path: targetPath },
      };
    },
    { label: `${normalized.id}.md`, stopDir: dirInfo.stopDir }
  );
}

function createTeam(spec, options = {}) {
  return saveTeam(spec, { ...options, createOnly: true });
}

function editTeam(id, patch, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('editTeam patch must be a plain object');
  }
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new TeamStoreError('ForbiddenPatchKey', `Forbidden prototype key '${key}' in editTeam`);
    }
  }

  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const lookupScope = opts.scope ? String(opts.scope).trim().toLowerCase() : 'all';
  const current = resolveTeam(id, { ...opts, scope: lookupScope, includeMemberDetails: false });
  if (!current) {
    throw new TeamStoreError('TeamNotFound', `Saved team '${id}' not found`);
  }

  const targetScope = opts.scope ? String(opts.scope).trim().toLowerCase() : current.scope;

  let nextMembers = Array.isArray(patch.members) ? [...patch.members] : [...current.members];
  if (Array.isArray(patch.addMembers) && patch.addMembers.length > 0) {
    for (const m of patch.addMembers) {
      const norm = normalizeMemberToken(m);
      if (!norm.ok) throw new TeamStoreError('InvalidMember', norm.error);
      if (!nextMembers.includes(norm.value)) nextMembers.push(norm.value);
    }
  }
  if (Array.isArray(patch.removeMembers) && patch.removeMembers.length > 0) {
    const toRemove = new Set();
    for (const m of patch.removeMembers) {
      const norm = normalizeMemberToken(m);
      if (!norm.ok) throw new TeamStoreError('InvalidMember', norm.error);
      toRemove.add(norm.value);
    }
    nextMembers = nextMembers.filter((m) => !toRemove.has(m));
  }

  let nextNotes = Array.isArray(patch.notes) ? [...patch.notes] : [...current.notes];
  if (Array.isArray(patch.addNotes) && patch.addNotes.length > 0) {
    const seen = new Set(nextNotes.map((n) => n.toLowerCase()));
    for (const item of patch.addNotes) {
      if (typeof item === 'string' && item.trim() && !seen.has(item.trim().toLowerCase())) {
        seen.add(item.trim().toLowerCase());
        nextNotes.push(item.trim());
      }
    }
  }

  const updatedSpec = {
    schema: TEAM_SCHEMA,
    id: current.id,
    name: patch.name !== undefined ? patch.name : current.name,
    description: patch.description !== undefined ? patch.description : current.description,
    domain: patch.domain !== undefined ? (patch.domain === '' ? null : patch.domain) : current.domain,
    members: nextMembers,
    defaultPromptWeight:
      patch.defaultPromptWeight !== undefined
        ? patch.defaultPromptWeight === ''
          ? null
          : patch.defaultPromptWeight
        : current.defaultPromptWeight,
    defaultSpark:
      patch.defaultSpark !== undefined
        ? patch.defaultSpark === ''
          ? null
          : patch.defaultSpark
        : current.defaultSpark,
    defaultForge:
      patch.defaultForge !== undefined
        ? patch.defaultForge === ''
          ? null
          : patch.defaultForge
        : current.defaultForge,
    notes: nextNotes,
    updatedAtUtc: new Date().toISOString(),
  };

  return saveTeam(updatedSpec, { ...opts, scope: targetScope, force: true });
}

function renameTeam(id, changes = {}, options = {}) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new TypeError('renameTeam changes must be a plain object');
  }
  for (const key of Object.keys(changes)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new TeamStoreError('ForbiddenPatchKey', `Forbidden prototype key '${key}' in renameTeam`);
    }
  }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const lookupScope = opts.scope ? String(opts.scope).trim().toLowerCase() : 'all';
  const current = resolveTeam(id, { ...opts, scope: lookupScope, includeMemberDetails: false });
  if (!current) {
    throw new TeamStoreError('TeamNotFound', `Saved team '${id}' not found`);
  }

  const targetScope = opts.scope ? String(opts.scope).trim().toLowerCase() : current.scope;
  const rawNewId = changes.newId !== undefined ? changes.newId : changes.toId;
  const rawNewName = changes.newName !== undefined ? changes.newName : changes.name;

  if (
    (rawNewId === undefined || String(rawNewId).trim() === '') &&
    (rawNewName === undefined || String(rawNewName).trim() === '')
  ) {
    throw new TeamStoreError('MissingRenameTarget', 'renameTeam requires newId and/or newName');
  }

  let nextId = current.id;
  if (rawNewId !== undefined && String(rawNewId).trim() !== '') {
    const idCheck = validateTeamId(rawNewId);
    if (!idCheck.ok) throw new TeamStoreError('InvalidTeamId', idCheck.error);
    nextId = idCheck.value;
  }

  let nextName = current.name;
  if (rawNewName !== undefined && String(rawNewName).trim() !== '') {
    const nameCheck = validateSingleLineField(rawNewName, 'name', MAX_TEAM_NAME_CHARS, { required: true });
    if (!nameCheck.ok) throw new TeamStoreError('InvalidTeamName', nameCheck.error);
    nextName = nameCheck.value;
  }

  const idChanged = nextId !== current.id;
  if (idChanged) {
    const existing = discoverTeams({ ...opts, scope: targetScope });
    if (existing.teams.some((t) => t.id === nextId) && !opts.force) {
      throw new TeamStoreError(
        'TeamAlreadyExists',
        `Cannot rename team '${current.id}' to '${nextId}': target already exists in ${targetScope} scope (pass --force to overwrite)`
      );
    }
  }

  const saved = saveTeam(
    {
      ...current,
      id: nextId,
      name: nextName,
      updatedAtUtc: new Date().toISOString(),
    },
    { ...opts, scope: targetScope, force: true }
  );

  if (idChanged) {
    deleteTeam(current.id, { ...opts, scope: targetScope });
  }

  return {
    ok: true,
    previousId: current.id,
    previousName: current.name,
    id: saved.team.id,
    name: saved.team.name,
    scope: targetScope,
    path: saved.path,
    idChanged,
    team: saved.team,
  };
}

function promoteTeam(id, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const toScope = opts.toScope !== undefined ? String(opts.toScope).trim().toLowerCase() : 'global';
  if (!VALID_TEAM_SCOPE_SET.has(toScope)) {
    throw new TeamStoreError(
      'InvalidPromoteTargetScope',
      `promoteTeam toScope must be 'project' or 'global', got '${toScope}'`
    );
  }
  const source = resolveTeam(id, {
    ...opts,
    scope: opts.fromScope || 'all',
    includeMemberDetails: false,
  });
  if (!source) {
    throw new TeamStoreError('TeamNotFound', `Saved team '${id}' not found`);
  }
  const saved = saveTeam(
    {
      ...source,
      updatedAtUtc: new Date().toISOString(),
    },
    {
      ...opts,
      scope: toScope,
      createOnly: !opts.force,
      force: Boolean(opts.force),
    }
  );
  return {
    ok: true,
    id: saved.team.id,
    name: saved.team.name,
    fromScope: source.scope,
    toScope,
    path: saved.path,
    team: saved.team,
  };
}

function deleteTeam(id, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const idCheck = validateTeamId(id);
  if (!idCheck.ok) {
    throw new TeamStoreError('InvalidTeamId', idCheck.error);
  }
  if (!opts.scope || !VALID_TEAM_SCOPE_SET.has(String(opts.scope).trim().toLowerCase())) {
    throw new TeamStoreError(
      'MissingDeleteScope',
      `deleteTeam requires an explicit scope (${VALID_TEAM_SCOPES.join(' | ')})`
    );
  }
  const scope = String(opts.scope).trim().toLowerCase();
  const dirs = resolveTeamDirs(opts);
  const dirInfo = resolveScopeDirInfo(dirs, scope);
  const targetPath = path.join(dirInfo.dir, `${idCheck.value}.md`);

  assertNoAncestorSymlinks(targetPath, `${dirInfo.label}/${idCheck.value}.md`, dirInfo.stopDir);
  const existing = assertNotSymlinkIfExists(targetPath, `${dirInfo.label}/${idCheck.value}.md`);
  if (!existing) {
    return { ok: true, deleted: false, id: idCheck.value, scope, path: targetPath };
  }

  return withExclusiveLock(
    targetPath,
    () => {
      const st = assertNotSymlinkIfExists(targetPath, `${dirInfo.label}/${idCheck.value}.md`);
      if (!st) {
        return { ok: true, deleted: false, id: idCheck.value, scope, path: targetPath };
      }
      if (!st.isFile()) {
        throw new TeamStoreError('InvalidTeamFile', `Refusing to delete non-regular file: ${targetPath}`);
      }
      fs.unlinkSync(targetPath);
      return { ok: true, deleted: true, id: idCheck.value, scope, path: targetPath };
    },
    { label: `${idCheck.value}.md`, stopDir: dirInfo.stopDir }
  );
}

function exportTeam(id, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const team = resolveTeam(id, { ...opts, includeMemberDetails: false });
  if (!team) {
    throw new TeamStoreError('TeamNotFound', `Saved team '${id}' not found`);
  }
  const dirs = resolveTeamDirs(opts);
  const dirInfo = resolveScopeDirInfo(dirs, team.scope);
  const markdown = readRegularFileBounded(
    team.path,
    MAX_TEAM_FILE_BYTES,
    `${dirInfo.label}/${team.id}.md`,
    dirInfo.stopDir
  );
  // Fail-closed re-parse before exporting
  parseTeamMarkdown(markdown, { expectedId: team.id, scope: team.scope, filePath: team.path });

  let outPath = null;
  if (opts.outPath !== undefined && opts.outPath !== null) {
    if (typeof opts.outPath !== 'string' || !opts.outPath.trim() || opts.outPath.includes('\0')) {
      throw new TeamStoreError('InvalidExportPath', 'exportTeam outPath must be a non-empty string');
    }
    if (opts.outPath.trim().split(/[\\/]+/).includes('..')) {
      throw new TeamStoreError('PathTraversal', `Refusing path traversal ("..") in outPath: ${opts.outPath}`);
    }
    outPath = path.resolve(dirs.cwd, opts.outPath.trim());
    assertNoAncestorSymlinks(outPath, 'team export output file');
    assertNotSymlinkIfExists(outPath, 'team export output file');
    writeAtomicNoFollow(outPath, markdown, 'team export output file', 0o600);
  }

  return {
    ok: true,
    id: team.id,
    name: team.name,
    scope: team.scope,
    markdown,
    byteLength: Buffer.byteLength(markdown, 'utf8'),
    ...(outPath ? { outPath } : {}),
  };
}

function importTeam(rawMarkdownOrPath, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const scope = opts.scope !== undefined ? String(opts.scope).trim().toLowerCase() : 'project';
  if (!VALID_TEAM_SCOPE_SET.has(scope)) {
    throw new TeamStoreError(
      'InvalidImportScope',
      `importTeam scope must be one of ${VALID_TEAM_SCOPES.join(', ')}, got '${opts.scope}'`
    );
  }

  let rawMarkdown = rawMarkdownOrPath;
  if (opts.fromFile === true) {
    if (typeof rawMarkdownOrPath !== 'string' || !rawMarkdownOrPath.trim() || rawMarkdownOrPath.includes('\0')) {
      throw new TeamStoreError('InvalidImportPath', 'importTeam requires a non-empty file path');
    }
    if (rawMarkdownOrPath.trim().split(/[\\/]+/).includes('..')) {
      throw new TeamStoreError(
        'PathTraversal',
        `Refusing path traversal ("..") in import path: ${rawMarkdownOrPath}`
      );
    }
    const baseCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : process.cwd();
    const resolvedImportPath = path.resolve(baseCwd, rawMarkdownOrPath.trim());
    assertNoAncestorSymlinks(resolvedImportPath, 'imported team Markdown file');
    assertNotSymlinkIfExists(resolvedImportPath, 'imported team Markdown file');
    rawMarkdown = readRegularFileBounded(
      resolvedImportPath,
      MAX_TEAM_FILE_BYTES,
      'imported team Markdown file'
    );
  }

  const parsed = parseTeamMarkdown(rawMarkdown);
  const saved = saveTeam(
    {
      ...parsed,
      updatedAtUtc: new Date().toISOString(),
    },
    {
      ...opts,
      scope,
      createOnly: !opts.force,
      force: Boolean(opts.force),
    }
  );
  return {
    ok: true,
    id: saved.team.id,
    name: saved.team.name,
    scope: saved.scope,
    path: saved.path,
    team: saved.team,
  };
}

/**
 * Cap any Team Store JSON CLI payload cleanly under Axis A `<= 8192 B`.
 */
function capTeamOutput(payload, maxBytes = MAX_TEAM_OUTPUT_BYTES) {
  const budget = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_TEAM_OUTPUT_BYTES;
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= budget) {
    return payload;
  }
  const copy = { ...payload, truncated: true };
  if (Array.isArray(copy.teams)) {
    let lo = 0;
    let hi = copy.teams.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const probe = { ...copy, teams: copy.teams.slice(0, mid), totalTeams: copy.teams.length };
      if (Buffer.byteLength(JSON.stringify(probe), 'utf8') <= budget) lo = mid;
      else hi = mid - 1;
    }
    return { ...copy, teams: copy.teams.slice(0, lo), totalTeams: copy.teams.length };
  }
  if (typeof copy.markdown === 'string') {
    const overhead = Buffer.byteLength(JSON.stringify({ ...copy, markdown: '' }), 'utf8') + 64;
    const avail = Math.max(0, budget - overhead);
    copy.markdown = sliceUtf8Bounded(copy.markdown, avail);
    if (Buffer.byteLength(JSON.stringify(copy), 'utf8') <= budget) return copy;
  }
  return {
    ok: Boolean(payload && payload.ok),
    schema: TEAM_SCHEMA,
    truncated: true,
    ...(payload && payload.id ? { id: payload.id } : {}),
    ...(payload && payload.scope ? { scope: payload.scope } : {}),
  };
}

module.exports = {
  TEAM_SCHEMA,
  MAX_TEAM_OUTPUT_BYTES,
  MAX_TEAM_FILE_BYTES,
  MAX_TEAMS_PER_TIER,
  MAX_TEAM_MEMBERS,
  VALID_TEAM_SCOPES,
  VALID_SPARK_MODES,
  BUILTIN_PERSONA_MAP,
  TeamStoreError,
  validateTeamId,
  normalizeMemberToken,
  validateTeamSpec,
  computeTeamContentHash,
  renderTeamMarkdown,
  parseTeamMarkdown,
  resolveTeamDirs,
  discoverTeams,
  resolveTeamMembers,
  resolveTeam,
  saveTeam,
  createTeam,
  editTeam,
  renameTeam,
  promoteTeam,
  deleteTeam,
  exportTeam,
  importTeam,
  capTeamOutput,
};
