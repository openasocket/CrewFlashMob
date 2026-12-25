'use strict';
/**
 * Interactive Zero-Dependency CLI Menu for Managing Crew Teams & Individual Agents.
 *
 * Entry points:
 *   - `crew-flashmob menu` / `crew-flashmob manage`
 *   - `crew-flashmob team menu`
 *   - `crew-flashmob agent menu`
 *
 * Uses Node stdlib `node:readline` with clean injectable `{ input, output }` streams
 * for deterministic hermetic testing. Never hangs on non-interactive stdin without
 * explicit stream injection.
 */

const readline = require('node:readline');

const {
  VALID_ARCHETYPES,
  VALID_TOOLING_NEEDS,
  BUILTIN_PERSONA_SUMMARIES,
  discoverCustomAgents,
  resolveCustomAgent,
  createCustomAgent,
  tweakForgedAgent,
  renameCustomAgent,
  promoteForgedAgent,
  proposeAgentEvolutionFromLessons,
  exportCustomAgent,
  deleteCustomAgent,
  renderForgedAgentMarkdown,
} = require('./domain-forge');
const {
  discoverTeams,
  resolveTeam,
  createTeam,
  editTeam,
  renameTeam,
  promoteTeam,
  exportTeam,
  deleteTeam,
} = require('./team-store');

function splitCsvInput(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function createLinePrompter(input, output) {
  const isTerminal = Boolean(input && input.isTTY && output && output.isTTY);
  const rl = readline.createInterface({
    input,
    output,
    terminal: isTerminal,
  });

  const queuedLines = [];
  const waitingResolvers = [];
  let closed = false;

  rl.on('line', (line) => {
    if (waitingResolvers.length > 0) {
      const resolve = waitingResolvers.shift();
      resolve(line);
    } else {
      queuedLines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waitingResolvers.length > 0) {
      const resolve = waitingResolvers.shift();
      resolve(null);
    }
  });

  async function ask(promptText) {
    if (closed && queuedLines.length === 0) return null;
    if (output && typeof output.write === 'function') {
      output.write(promptText);
    }
    if (queuedLines.length > 0) {
      return queuedLines.shift();
    }
    if (closed) return null;
    return new Promise((resolve) => {
      waitingResolvers.push(resolve);
    });
  }

  function writeLine(text = '') {
    if (output && typeof output.write === 'function') {
      output.write(`${text}\n`);
    }
  }

  function close() {
    try {
      rl.close();
    } catch {
      // ignore close race
    }
  }

  return { ask, writeLine, close };
}

function formatTeamListLines(teams) {
  if (teams.length === 0) {
    return ['  (no saved teams yet — choose [1] to create one)'];
  }
  return teams.map(
    (t, idx) =>
      `  ${idx + 1}. ${t.name} [${t.id}] (${t.scope} · ${t.members.length} members: ${t.members.join(', ')})`
  );
}

function formatAgentListLines(agents) {
  if (agents.length === 0) {
    return ['  (no custom/forged agents yet — choose [1] to create one)'];
  }
  return agents.map(
    (a, idx) =>
      `  ${idx + 1}. [${a.code}] ${a.handle} (${a.id} · ${a.domain} · ${a.archetype} · ${a.scope} · origin=${a.origin})`
  );
}

async function pickByIndexOrId(io, items, label, keyField = 'id') {
  if (items.length === 0) {
    io.writeLine(`No ${label} available.`);
    return null;
  }
  const ans = await io.ask(`Select ${label} (# or ${keyField}, blank to cancel): `);
  if (ans === null) return null;
  const trimmed = ans.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1;
    if (idx >= 0 && idx < items.length) return items[idx];
  }
  const lower = trimmed.toLowerCase();
  const matched = items.find(
    (item) =>
      String(item[keyField] || '').toLowerCase() === lower ||
      String(item.name || item.handle || '').toLowerCase() === lower
  );
  if (!matched) {
    io.writeLine(`  ! Not found: '${trimmed}'`);
    return null;
  }
  return matched;
}

async function runTeamsMenu(io, ctx) {
  let running = true;
  while (running) {
    const { teams } = discoverTeams(ctx);
    io.writeLine('');
    io.writeLine('=== Manage Teams ===');
    for (const line of formatTeamListLines(teams)) io.writeLine(line);
    io.writeLine('');
    io.writeLine('  [1] Create team       [2] Inspect team     [3] Edit team');
    io.writeLine('  [4] Rename team       [5] Promote scope    [6] Export team');
    io.writeLine('  [7] Delete team       [0] Back');

    const choice = await io.ask('Teams > ');
    if (choice === null) return { eof: true };
    const cmd = choice.trim().toLowerCase();

    if (cmd === '0' || cmd === 'b' || cmd === 'back' || cmd === 'q') {
      running = false;
      continue;
    }

    try {
      if (cmd === '1' || cmd === 'create') {
        const id = await io.ask('Team ID slug (e.g. vendor-resilience): ');
        if (id === null) return { eof: true };
        if (!id.trim()) continue;
        const name = await io.ask('Display name (e.g. Supply Chain & Procurement Squad): ');
        if (name === null) return { eof: true };
        const scopeRaw = await io.ask('Scope [project/global] (default: project): ');
        if (scopeRaw === null) return { eof: true };
        const scope = (scopeRaw.trim() || 'project').toLowerCase();

        const customAgents = discoverCustomAgents({ ...ctx, scope: 'all' }).agents;
        io.writeLine(
          `  Built-ins: ${BUILTIN_PERSONA_SUMMARIES.map((p) => p.id).join(', ')}`
        );
        if (customAgents.length > 0) {
          io.writeLine(`  Custom agents: ${customAgents.map((a) => a.id).join(', ')}`);
        }
        const membersRaw = await io.ask('Members (comma-separated IDs, e.g. rainmaker,propellerhead,neckbeard): ');
        if (membersRaw === null) return { eof: true };
        const description = await io.ask('Description (optional, Enter to skip): ');
        if (description === null) return { eof: true };
        const domain = await io.ask('Domain tag <category>.<specialty> (optional, Enter to skip): ');
        if (domain === null) return { eof: true };
        const promptWeight = await io.ask('Default prompt-weight [ultra-lean/lean/guided/strict] (optional): ');
        if (promptWeight === null) return { eof: true };
        const spark = await io.ask('Default Micro-Spark [auto/on/off] (optional): ');
        if (spark === null) return { eof: true };
        const forge = await io.ask('Default Forge mode [confirm/auto/off] (optional): ');
        if (forge === null) return { eof: true };

        const created = createTeam(
          {
            id: id.trim(),
            name: name.trim(),
            members: splitCsvInput(membersRaw),
            description: description.trim(),
            ...(domain.trim() ? { domain: domain.trim() } : {}),
            ...(promptWeight.trim() ? { defaultPromptWeight: promptWeight.trim() } : {}),
            ...(spark.trim() ? { defaultSpark: spark.trim() } : {}),
            ...(forge.trim() ? { defaultForge: forge.trim() } : {}),
          },
          { ...ctx, scope }
        );
        io.writeLine(`  Created team '${created.team.name}' [${created.team.id}] (${created.scope}): ${created.path}`);
      } else if (cmd === '2' || cmd === 'show' || cmd === 'inspect') {
        const picked = await pickByIndexOrId(io, teams, 'team', 'id');
        if (!picked) continue;
        const resolved = resolveTeam(picked.id, { ...ctx, scope: picked.scope });
        io.writeLine('');
        io.writeLine(`Team: ${resolved.name} [${resolved.id}] (${resolved.scope})`);
        io.writeLine(`Path: ${resolved.path}`);
        if (resolved.description) io.writeLine(`Description: ${resolved.description}`);
        if (resolved.domain) io.writeLine(`Domain: ${resolved.domain}`);
        io.writeLine(
          `Defaults: prompt-weight=${resolved.defaultPromptWeight || 'auto'}, spark=${resolved.defaultSpark || 'auto'}, forge=${resolved.defaultForge || 'confirm'}`
        );
        io.writeLine('Members (canonical pipelinePriority order):');
        for (const m of resolved.resolvedMembers) {
          io.writeLine(
            `  - ${m.handle} (${m.id}, ${m.kind}, priority=${m.priority}${m.domain ? `, ${m.domain}` : ''})`
          );
        }
        if (resolved.missingCustomMembers.length > 0) {
          io.writeLine(`  ! Missing custom agents: ${resolved.missingCustomMembers.join(', ')}`);
        }
      } else if (cmd === '3' || cmd === 'edit') {
        const picked = await pickByIndexOrId(io, teams, 'team', 'id');
        if (!picked) continue;
        io.writeLine(`Editing '${picked.name}' [${picked.id}] (current members: ${picked.members.join(', ')})`);
        const name = await io.ask(`New name (Enter to keep '${picked.name}'): `);
        if (name === null) return { eof: true };
        const desc = await io.ask(`New description (Enter to keep): `);
        if (desc === null) return { eof: true };
        const addRaw = await io.ask('Add member IDs (comma-separated, Enter to skip): ');
        if (addRaw === null) return { eof: true };
        const remRaw = await io.ask('Remove member IDs (comma-separated, Enter to skip): ');
        if (remRaw === null) return { eof: true };
        const domain = await io.ask(`Domain tag (Enter to keep '${picked.domain || 'none'}'): `);
        if (domain === null) return { eof: true };

        const patch = {};
        if (name.trim()) patch.name = name.trim();
        if (desc.trim()) patch.description = desc.trim();
        const addMembers = splitCsvInput(addRaw);
        const removeMembers = splitCsvInput(remRaw);
        if (addMembers.length > 0) patch.addMembers = addMembers;
        if (removeMembers.length > 0) patch.removeMembers = removeMembers;
        if (domain.trim()) patch.domain = domain.trim();

        if (Object.keys(patch).length === 0) {
          io.writeLine('  No changes supplied.');
          continue;
        }
        const saved = editTeam(picked.id, patch, { ...ctx, scope: picked.scope });
        io.writeLine(
          `  Updated team '${saved.team.name}' [${saved.team.id}] (${saved.team.members.length} members: ${saved.team.members.join(', ')})`
        );
      } else if (cmd === '4' || cmd === 'rename') {
        const picked = await pickByIndexOrId(io, teams, 'team', 'id');
        if (!picked) continue;
        const newName = await io.ask(`New display name (Enter to keep '${picked.name}'): `);
        if (newName === null) return { eof: true };
        const newId = await io.ask(`New ID slug (Enter to keep '${picked.id}'): `);
        if (newId === null) return { eof: true };
        if (!newName.trim() && !newId.trim()) {
          io.writeLine('  No rename values supplied.');
          continue;
        }
        const res = renameTeam(
          picked.id,
          {
            ...(newName.trim() ? { newName: newName.trim() } : {}),
            ...(newId.trim() ? { newId: newId.trim() } : {}),
          },
          { ...ctx, scope: picked.scope }
        );
        io.writeLine(`  Renamed team '${res.previousId}' -> '${res.id}' ('${res.name}') [${res.scope}]`);
      } else if (cmd === '5' || cmd === 'promote' || cmd === 'keep') {
        const picked = await pickByIndexOrId(io, teams, 'team', 'id');
        if (!picked) continue;
        const defaultTarget = picked.scope === 'project' ? 'global' : 'project';
        const targetRaw = await io.ask(`Target scope [project/global] (default: ${defaultTarget}): `);
        if (targetRaw === null) return { eof: true };
        const toScope = (targetRaw.trim() || defaultTarget).toLowerCase();
        const promoted = promoteTeam(picked.id, {
          ...ctx,
          fromScope: picked.scope,
          toScope,
          force: true,
        });
        io.writeLine(`  Copied team '${promoted.id}' (${promoted.fromScope} -> ${promoted.toScope}): ${promoted.path}`);
      } else if (cmd === '6' || cmd === 'export') {
        const picked = await pickByIndexOrId(io, teams, 'team', 'id');
        if (!picked) continue;
        const outPath = await io.ask(`Export file path (blank to print Markdown): `);
        if (outPath === null) return { eof: true };
        const exported = exportTeam(picked.id, {
          ...ctx,
          scope: picked.scope,
          ...(outPath.trim() ? { outPath: outPath.trim() } : {}),
        });
        if (exported.outPath) {
          io.writeLine(`  Exported '${exported.id}' (${exported.byteLength} B) -> ${exported.outPath}`);
        } else {
          io.writeLine(exported.markdown);
        }
      } else if (cmd === '7' || cmd === 'delete') {
        const picked = await pickByIndexOrId(io, teams, 'team', 'id');
        if (!picked) continue;
        const confirm = await io.ask(`Delete team '${picked.id}' from ${picked.scope} scope? [y/N]: `);
        if (confirm === null) return { eof: true };
        if (!['y', 'yes'].includes(confirm.trim().toLowerCase())) {
          io.writeLine('  Cancelled.');
          continue;
        }
        const del = deleteTeam(picked.id, { ...ctx, scope: picked.scope });
        io.writeLine(del.deleted ? `  Deleted team '${del.id}' (${del.scope}).` : `  Team '${del.id}' not found.`);
      } else {
        io.writeLine(`  Unknown option '${choice.trim()}'. Enter 0-7.`);
      }
    } catch (err) {
      io.writeLine(`  ! Error: ${err && err.message ? err.message : String(err)}`);
    }
  }
  return { eof: false };
}

async function runAgentsMenu(io, ctx) {
  let running = true;
  while (running) {
    const { agents } = discoverCustomAgents({ ...ctx, scope: 'all' });
    io.writeLine('');
    io.writeLine('=== Manage Individual Agents ===');
    for (const line of formatAgentListLines(agents)) io.writeLine(line);
    io.writeLine('');
    io.writeLine('  [1] Create agent      [2] Inspect agent    [3] Edit / tweak agent');
    io.writeLine('  [4] Rename agent      [5] Keep / promote   [6] Evolve from lessons');
    io.writeLine('  [7] Export agent      [8] Delete agent     [0] Back');

    const choice = await io.ask('Agents > ');
    if (choice === null) return { eof: true };
    const cmd = choice.trim().toLowerCase();

    if (cmd === '0' || cmd === 'b' || cmd === 'back' || cmd === 'q') {
      running = false;
      continue;
    }

    try {
      if (cmd === '1' || cmd === 'create') {
        const id = await io.ask('Agent ID slug (e.g. supply-chain-auditor): ');
        if (id === null) return { eof: true };
        if (!id.trim()) continue;
        const handle = await io.ask('Display handle (e.g. SupplyChainAuditor, Enter for auto): ');
        if (handle === null) return { eof: true };
        const domain = await io.ask('Domain <category>.<specialty> (e.g. operations.supply-chain-risk): ');
        if (domain === null) return { eof: true };
        const archRaw = await io.ask(
          `Archetype [${VALID_ARCHETYPES.join('/')}] (default: strategist): `
        );
        if (archRaw === null) return { eof: true };
        const toolingRaw = await io.ask(
          `Tooling need [${VALID_TOOLING_NEEDS.join('/')}] (default: none): `
        );
        if (toolingRaw === null) return { eof: true };
        const scopeRaw = await io.ask('Scope [project/global] (default: project): ');
        if (scopeRaw === null) return { eof: true };
        const focus = await io.ask('Domain focus / anchor (optional, Enter for default): ');
        if (focus === null) return { eof: true };
        const lens = await io.ask('Micro-Spark first-principles question (optional, Enter for default): ');
        if (lens === null) return { eof: true };
        const inv = await io.ask('Initial hard invariant (optional, Enter for default): ');
        if (inv === null) return { eof: true };

        const saved = createCustomAgent(
          {
            id: id.trim(),
            ...(handle.trim() ? { handle: handle.trim() } : {}),
            domain: domain.trim(),
            archetype: (archRaw.trim() || 'strategist').toLowerCase(),
            toolingNeed: (toolingRaw.trim() || 'none').toLowerCase(),
            ...(focus.trim() ? { anchorFocus: focus.trim() } : {}),
            ...(lens.trim() ? { microsparkLens: lens.trim() } : {}),
            ...(inv.trim() ? { invariants: [inv.trim()] } : {}),
          },
          { ...ctx, scope: (scopeRaw.trim() || 'project').toLowerCase() }
        );
        io.writeLine(
          `  Created agent [${saved.agent.code}] ${saved.agent.handle} (${saved.agent.id}, ${saved.scope}): ${saved.path}`
        );
      } else if (cmd === '2' || cmd === 'show' || cmd === 'inspect') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        const full = resolveCustomAgent(picked.id, { ...ctx, scope: picked.scope });
        io.writeLine('');
        io.writeLine(`# Scope: ${full.scope} (${full.path})`);
        io.writeLine(renderForgedAgentMarkdown(full).trimEnd());
      } else if (cmd === '3' || cmd === 'edit' || cmd === 'tweak') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        io.writeLine(`Editing [${picked.code}] ${picked.handle} (${picked.id}, ${picked.scope})`);
        const addInv = await io.ask('Add hard invariant (Enter to skip): ');
        if (addInv === null) return { eof: true };
        const addAnti = await io.ask('Add anti-pattern (Enter to skip): ');
        if (addAnti === null) return { eof: true };
        const addFw = await io.ask('Add framework anchor (Enter to skip): ');
        if (addFw === null) return { eof: true };
        const setLens = await io.ask('Set Micro-Spark lens (Enter to keep): ');
        if (setLens === null) return { eof: true };
        const setTooling = await io.ask(
          `Set tooling [${VALID_TOOLING_NEEDS.join('/')}] (Enter to keep '${picked.toolingNeed}'): `
        );
        if (setTooling === null) return { eof: true };
        const setDomain = await io.ask(`Set domain (Enter to keep '${picked.domain}'): `);
        if (setDomain === null) return { eof: true };

        const patch = {};
        if (addInv.trim()) patch.addInvariants = [addInv.trim()];
        if (addAnti.trim()) patch.addAntiPatterns = [addAnti.trim()];
        if (addFw.trim()) patch.addFrameworks = [addFw.trim()];
        if (setLens.trim()) patch.microsparkLens = setLens.trim();
        if (setTooling.trim()) patch.toolingNeed = setTooling.trim().toLowerCase();
        if (setDomain.trim()) patch.domain = setDomain.trim();

        if (Object.keys(patch).length === 0) {
          io.writeLine('  No changes supplied.');
          continue;
        }
        const saved = tweakForgedAgent(picked.id, patch, { ...ctx, scope: picked.scope });
        io.writeLine(`  Tweaked '${saved.agent.id}' (scope=${saved.scope}, origin=${saved.agent.origin}).`);
      } else if (cmd === '4' || cmd === 'rename') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        const newHandle = await io.ask(`New display handle (Enter to keep '${picked.handle}'): `);
        if (newHandle === null) return { eof: true };
        const newId = await io.ask(`New ID slug (Enter to keep '${picked.id}'): `);
        if (newId === null) return { eof: true };
        if (!newHandle.trim() && !newId.trim()) {
          io.writeLine('  No rename values supplied.');
          continue;
        }
        const res = renameCustomAgent(
          picked.id,
          {
            ...(newHandle.trim() ? { newHandle: newHandle.trim() } : {}),
            ...(newId.trim() ? { newId: newId.trim() } : {}),
          },
          { ...ctx, scope: picked.scope }
        );
        io.writeLine(`  Renamed agent '${res.previousId}' -> '${res.id}' (${res.handle}) [${res.scope}]`);
      } else if (cmd === '5' || cmd === 'keep' || cmd === 'promote') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        const defaultTarget = picked.scope === 'project' ? 'global' : 'project';
        const targetRaw = await io.ask(`Target scope [project/global] (default: ${defaultTarget}): `);
        if (targetRaw === null) return { eof: true };
        const toScope = (targetRaw.trim() || defaultTarget).toLowerCase();
        const promoted = promoteForgedAgent(picked.id, {
          ...ctx,
          fromScope: picked.scope,
          toScope,
          force: true,
        });
        io.writeLine(`  Promoted '${promoted.id}' (${promoted.fromScope} -> ${promoted.toScope}): ${promoted.path}`);
      } else if (cmd === '6' || cmd === 'evolve') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        const preview = proposeAgentEvolutionFromLessons(picked.id, { ...ctx, scope: picked.scope, apply: false });
        io.writeLine(
          `  Matched lessons: ${preview.matchedLessonsCount} · Proposed invariants: ${preview.proposals.invariants.length} · Anti-patterns: ${preview.proposals.antiPatterns.length}`
        );
        if (preview.proposals.invariants.length + preview.proposals.antiPatterns.length > 0) {
          for (const x of preview.proposals.invariants) io.writeLine(`    + [invariant] ${x}`);
          for (const x of preview.proposals.antiPatterns) io.writeLine(`    + [anti-pattern] ${x}`);
          const applyAns = await io.ask('Apply these proposals now? [y/N]: ');
          if (applyAns === null) return { eof: true };
          if (['y', 'yes'].includes(applyAns.trim().toLowerCase())) {
            proposeAgentEvolutionFromLessons(picked.id, { ...ctx, scope: picked.scope, apply: true });
            io.writeLine(`  Applied evolution updates to '${picked.id}'.`);
          }
        }
      } else if (cmd === '7' || cmd === 'export') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        const outPath = await io.ask('Export file path (blank to print Markdown): ');
        if (outPath === null) return { eof: true };
        const exported = exportCustomAgent(picked.id, {
          ...ctx,
          scope: picked.scope,
          ...(outPath.trim() ? { outPath: outPath.trim() } : {}),
        });
        if (exported.outPath) {
          io.writeLine(`  Exported '${exported.id}' (${exported.byteLength} B) -> ${exported.outPath}`);
        } else {
          io.writeLine(exported.markdown);
        }
      } else if (cmd === '8' || cmd === 'delete') {
        const picked = await pickByIndexOrId(io, agents, 'agent', 'id');
        if (!picked) continue;
        const confirm = await io.ask(`Delete agent '${picked.id}' from ${picked.scope} scope? [y/N]: `);
        if (confirm === null) return { eof: true };
        if (!['y', 'yes'].includes(confirm.trim().toLowerCase())) {
          io.writeLine('  Cancelled.');
          continue;
        }
        const del = deleteCustomAgent(picked.id, { ...ctx, scope: picked.scope });
        io.writeLine(del.deleted ? `  Deleted agent '${del.id}' (${del.scope}).` : `  Agent '${del.id}' not found.`);
      } else {
        io.writeLine(`  Unknown option '${choice.trim()}'. Enter 0-8.`);
      }
    } catch (err) {
      io.writeLine(`  ! Error: ${err && err.message ? err.message : String(err)}`);
    }
  }
  return { eof: false };
}

function printBuiltinPersonas(io) {
  io.writeLine('');
  io.writeLine('=== Built-in Crew Personas (16) ===');
  for (const p of BUILTIN_PERSONA_SUMMARIES) {
    io.writeLine(`  - ${p.id.padEnd(14)} ${p.handle.padEnd(14)} (P${String(p.priority).padStart(3, ' ')})  ${p.summary}`);
  }
}

/**
 * Run the interactive Crew Teams & Agents CLI menu.
 */
async function runInteractiveMenu(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const isCustomStream = Boolean(opts.input);

  if (!isCustomStream && (!input || !input.isTTY)) {
    const hint = [
      'Interactive menu requires a TTY terminal.',
      'Use scriptable subcommands instead:',
      '  crew-flashmob team <list|show|create|edit|rename|keep|export|import|delete>',
      '  crew-flashmob agent <list|show|create|tweak|rename|keep|evolve|export|import|delete>',
    ].join('\n');
    return { ok: false, exitCode: 1, stdout: `${hint}\n` };
  }

  const ctx = {
    cwd: opts.cwd || process.cwd(),
    slug: opts.slug,
    configDir: opts.configDir,
    env: opts.env || process.env,
  };
  const section = String(opts.section || 'main').trim().toLowerCase();
  const io = createLinePrompter(input, output);

  try {
    if (section === 'teams' || section === 'team') {
      await runTeamsMenu(io, ctx);
      return { ok: true, exitCode: 0 };
    }
    if (section === 'agents' || section === 'agent') {
      await runAgentsMenu(io, ctx);
      return { ok: true, exitCode: 0 };
    }

    let running = true;
    while (running) {
      const teamDisc = discoverTeams(ctx);
      const agentDisc = discoverCustomAgents({ ...ctx, scope: 'all' });
      io.writeLine('');
      io.writeLine('==============================================');
      io.writeLine('  CrewFlashMob — Teams & Agents Manager');
      io.writeLine('==============================================');
      io.writeLine(
        `  Saved Teams: ${teamDisc.teams.length} (project=${teamDisc.byTier.project.length}, global=${teamDisc.byTier.global.length})  |  Custom Agents: ${agentDisc.agents.length}  |  Built-ins: ${BUILTIN_PERSONA_SUMMARIES.length}`
      );
      io.writeLine('');
      io.writeLine('  [1] Manage Teams (create, inspect, edit, rename, promote, export, delete)');
      io.writeLine('  [2] Manage Individual Agents (create, inspect, tweak, rename, keep, evolve, export, delete)');
      io.writeLine('  [3] Browse 16 Built-in Crew Personas');
      io.writeLine('  [0] Exit');

      const choice = await io.ask('Menu > ');
      if (choice === null) break;
      const cmd = choice.trim().toLowerCase();

      if (cmd === '0' || cmd === 'q' || cmd === 'quit' || cmd === 'exit') {
        running = false;
      } else if (cmd === '1' || cmd === 'teams' || cmd === 'team') {
        const res = await runTeamsMenu(io, ctx);
        if (res.eof) break;
      } else if (cmd === '2' || cmd === 'agents' || cmd === 'agent') {
        const res = await runAgentsMenu(io, ctx);
        if (res.eof) break;
      } else if (cmd === '3' || cmd === 'builtins' || cmd === 'personas') {
        printBuiltinPersonas(io);
      } else {
        io.writeLine(`  Unknown option '${choice.trim()}'. Enter 0-3.`);
      }
    }
    io.writeLine('Done.');
    return { ok: true, exitCode: 0 };
  } finally {
    io.close();
  }
}

module.exports = {
  runInteractiveMenu,
};
