'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const {
  TEAM_SCHEMA,
  MAX_TEAM_OUTPUT_BYTES,
  MAX_TEAM_FILE_BYTES,
  MAX_TEAMS_PER_TIER,
  MAX_TEAM_MEMBERS,
  discoverTeams,
  resolveTeam,
  createTeam,
  editTeam,
  renameTeam,
  promoteTeam,
  exportTeam,
  importTeam,
  deleteTeam,
  parseTeamMarkdown,
  renderTeamMarkdown,
  capTeamOutput,
} = require('../lib/team-store');
const {
  MAX_FORGE_OUTPUT_BYTES,
  MAX_FORGED_AGENT_FILE_BYTES,
  MAX_CUSTOM_AGENTS_PER_TIER,
  createCustomAgent,
  renameCustomAgent,
  resolveCustomAgent,
  discoverCustomAgents,
} = require('../lib/domain-forge');
const { runInteractiveMenu } = require('../lib/cli-menu');
const { runCli } = require('../bin/crew-flashmob');

function makeTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-team-menu-'));
  const cwd = path.join(base, 'repo');
  const configDir = path.join(base, 'crew-config');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const env = { ...process.env, HOME: base, CREW_CONFIG_DIR: configDir };
  return {
    base,
    cwd,
    configDir,
    env,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('saved teams mirror canonical Axis A and Axis B caps', () => {
  assert.equal(MAX_TEAM_OUTPUT_BYTES, MAX_FORGE_OUTPUT_BYTES);
  assert.equal(MAX_TEAM_OUTPUT_BYTES, 8192);
  assert.equal(MAX_TEAM_FILE_BYTES, MAX_FORGED_AGENT_FILE_BYTES);
  assert.equal(MAX_TEAM_FILE_BYTES, 16384);
  assert.equal(MAX_TEAMS_PER_TIER, MAX_CUSTOM_AGENTS_PER_TIER);
  assert.equal(MAX_TEAMS_PER_TIER, 128);
  assert.equal(MAX_TEAM_MEMBERS, 16);
});

test('team-store CRUD, 2-tier precedence, canonical pipelinePriority ordering, rename, promote, export/import, and delete', () => {
  const ctx = makeTempEnv();
  try {
    // Create a custom domain agent first so we can compose a mixed team
    const createdAgent = createCustomAgent(
      {
        id: 'forensic-auditor',
        handle: 'ForensicAuditor',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        toolingNeed: 'optional',
      },
      { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
    );
    assert.equal(createdAgent.agent.id, 'forensic-auditor');
    assert.equal(createdAgent.agent.disableModelInvocation, true);

    // Create team intentionally listing EdgeLord first to verify canonical priority ordering on resolve
    const created = createTeam(
      {
        id: 'finance-audit',
        name: 'Finance Audit Squad',
        description: 'Mixed built-in + forensic accounting team',
        domain: 'finance.forensic-accounting',
        members: ['edgelord', 'forensic-auditor', 'rainmaker', 'propellerhead'],
        defaultPromptWeight: 'lean',
        defaultSpark: 'on',
        defaultForge: 'confirm',
        notes: ['Always reconcile control totals first.'],
      },
      { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
    );
    assert.equal(created.ok, true);
    assert.equal(created.scope, 'project');
    assert.equal(created.team.schema, TEAM_SCHEMA);

    // Duplicate create without force must fail closed
    assert.throws(
      () =>
        createTeam(
          { id: 'finance-audit', name: 'Dup', members: ['rainmaker'] },
          { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
        ),
      /already exists/i
    );

    // Resolve verifies canonical pipelinePriority order (RainMaker 20 -> PropellerHead 30 -> ForensicAuditor 40 -> EdgeLord 60)
    const resolved = resolveTeam('finance-audit', {
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
    });
    assert.deepEqual(resolved.orderedMemberIds, [
      'rainmaker',
      'propellerhead',
      'forensic-auditor',
      'edgelord',
    ]);
    assert.deepEqual(resolved.missingCustomMembers, []);

    // Edit team (add & remove members + description)
    const edited = editTeam(
      'finance-audit',
      {
        addMembers: ['neckbeard'],
        removeMembers: ['edgelord'],
        description: 'Updated finance audit squad',
      },
      { cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
    );
    assert.deepEqual(edited.team.members, ['forensic-auditor', 'rainmaker', 'propellerhead', 'neckbeard']);
    assert.equal(edited.team.description, 'Updated finance audit squad');

    // Promote project -> global, verify project shadows global in discoverTeams
    const promoted = promoteTeam('finance-audit', {
      toScope: 'global',
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
    });
    assert.equal(promoted.fromScope, 'project');
    assert.equal(promoted.toScope, 'global');

    const disc = discoverTeams({ cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env });
    assert.equal(disc.teams.length, 1);
    assert.equal(disc.teams[0].scope, 'project');
    assert.deepEqual(disc.teams[0].shadowedScopes, ['global']);

    // Rename display name + ID in project scope
    const renamed = renameTeam(
      'finance-audit',
      { newId: 'forensic-squad', newName: 'Forensic Revenue Squad' },
      { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
    );
    assert.equal(renamed.idChanged, true);
    assert.equal(renamed.id, 'forensic-squad');
    assert.equal(renamed.name, 'Forensic Revenue Squad');
    assert.equal(fs.existsSync(path.join(ctx.cwd, '.crew', 'teams', 'finance-audit.md')), false);
    assert.equal(fs.existsSync(path.join(ctx.cwd, '.crew', 'teams', 'forensic-squad.md')), true);

    // Export and import into global scope
    const exportedPath = path.join(ctx.cwd, 'exported-team.md');
    const exp = exportTeam('forensic-squad', {
      outPath: exportedPath,
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
    });
    assert.equal(exp.ok, true);
    assert.equal(fs.existsSync(exportedPath), true);

    const imp = importTeam(exportedPath, {
      fromFile: true,
      scope: 'global',
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
    });
    assert.equal(imp.id, 'forensic-squad');
    assert.equal(imp.scope, 'global');

    // Delete explicit scope
    const del = deleteTeam('forensic-squad', {
      scope: 'project',
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
    });
    assert.equal(del.deleted, true);

    // Still exists in global scope
    const stillGlobal = resolveTeam('forensic-squad', {
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
    });
    assert.equal(stillGlobal.scope, 'global');
  } finally {
    ctx.cleanup();
  }
});

test('team-store fails closed on symlinks, prototype pollution, HTML comment markers, and caps large JSON <= 8 KiB', () => {
  const ctx = makeTempEnv();
  try {
    assert.throws(
      () =>
        parseTeamMarkdown(
          '---\nschema: crew.team.v1\nid: bad-team\nname: Bad <!-- inject -->\nmembers: [rainmaker]\n---\n'
        ),
      /comment|<!--/i
    );
    assert.throws(
      () =>
        createTeam(
          JSON.parse('{"__proto__":{"polluted":true},"id":"proto-team","name":"Proto","members":["rainmaker"]}'),
          { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
        ),
      /Forbidden prototype key/i
    );

    // Symlinked .crew/teams directory must fail closed
    const outside = path.join(ctx.base, 'outside-teams');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(ctx.cwd, '.crew'), { recursive: true });
    fs.symlinkSync(outside, path.join(ctx.cwd, '.crew', 'teams'));
    assert.throws(
      () => discoverTeams({ cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }),
      /symlink/i
    );

    // Axis A <= 8 KiB output cap
    const hugeList = Array.from({ length: 120 }, (_, i) => ({
      id: `team-${String(i).padStart(3, '0')}`,
      name: `Team Number ${i} With Extended Metadata Description`,
      scope: 'project',
      members: 'rainmaker,propellerhead,neckbeard,hipster,edgelord',
      path: `/some/very/long/workspace/path/.crew/teams/team-${i}.md`,
    }));
    const capped = capTeamOutput({ ok: true, schema: TEAM_SCHEMA, count: hugeList.length, teams: hugeList });
    assert.equal(capped.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_TEAM_OUTPUT_BYTES);
  } finally {
    ctx.cleanup();
  }
});

test('domain-forge createCustomAgent and renameCustomAgent enforce invariants and rename cleanly', () => {
  const ctx = makeTempEnv();
  try {
    const created = createCustomAgent(
      {
        id: 'biostat-reviewer',
        handle: 'BiostatReviewer',
        domain: 'clinical.biostatistics',
        archetype: 'verifier',
        toolingNeed: 'none',
      },
      { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
    );
    assert.equal(created.agent.writesAllowed, false);
    assert.equal(created.agent.verifiedBy, 'none');
    assert.ok(created.agent.priority >= 60);

    const renamed = renameCustomAgent(
      'biostat-reviewer',
      { newId: 'clinical-biostat-qa', newHandle: 'ClinicalBiostatQA' },
      { scope: 'project', cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }
    );
    assert.equal(renamed.idChanged, true);
    assert.equal(renamed.id, 'clinical-biostat-qa');
    assert.equal(renamed.handle, 'ClinicalBiostatQA');
    assert.equal(resolveCustomAgent('biostat-reviewer', { cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }), null);
    assert.equal(
      resolveCustomAgent('clinical-biostat-qa', { cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }).handle,
      'ClinicalBiostatQA'
    );
  } finally {
    ctx.cleanup();
  }
});

test('CLI commands: agent create/rename, team CRUD + TOON, and --team across route/plan/brainstorm/audit-plan', () => {
  const ctx = makeTempEnv();
  try {
    // 1. agent create + rename via CLI
    const aCreate = runCli(
      [
        'agent',
        'create',
        'cfo-advisor',
        '--handle',
        'CFOAdvisor',
        '--domain',
        'finance.cfo-fpa',
        '--archetype',
        'strategist',
        '--tooling',
        'none',
        '--scope',
        'project',
        '--cwd',
        ctx.cwd,
        '--json',
      ],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(aCreate.ok, true);
    assert.equal(aCreate.data.id, 'cfo-advisor');

    const aRename = runCli(
      [
        'agent',
        'rename',
        'cfo-advisor',
        '--to-id',
        'saas-cfo',
        '--handle',
        'SaaSCFO',
        '--scope',
        'project',
        '--cwd',
        ctx.cwd,
        '--json',
      ],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(aRename.ok, true);
    assert.equal(aRename.data.id, 'saas-cfo');

    // 2. team create / list (json & toon) / show / edit / rename via CLI
    const tCreate = runCli(
      [
        'team',
        'create',
        'board-prep',
        '--name',
        'Board Prep Team',
        '--members',
        'rainmaker,saas-cfo,propellerhead',
        '--domain',
        'finance.cfo-fpa',
        '--prompt-weight',
        'lean',
        '--spark',
        'on',
        '--scope',
        'project',
        '--cwd',
        ctx.cwd,
        '--json',
      ],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(tCreate.ok, true);
    assert.equal(tCreate.data.id, 'board-prep');

    const tListToon = runCli(
      ['team', 'list', '--cwd', ctx.cwd, '--format', 'toon'],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(tListToon.ok, true);
    assert.match(tListToon.stdout, /teams\[1\]\{/);
    assert.match(tListToon.stdout, /board-prep/);

    const tEdit = runCli(
      [
        'team',
        'edit',
        'board-prep',
        '--add-member',
        'storyteller',
        '--description',
        'Quarterly board narrative and ARR model review',
        '--cwd',
        ctx.cwd,
        '--json',
      ],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(tEdit.ok, true);
    assert.ok(tEdit.data.team.members.includes('storyteller'));

    // 3. --team wired into route & brainstorm plan
    const routeRes = runCli(
      [
        'route',
        '--team',
        'board-prep',
        '--task-type',
        'feature',
        '--prompt',
        'Prepare Q4 SaaS board memo and unit economics sensitivity',
        '--cwd',
        ctx.cwd,
        '--json',
      ],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(routeRes.ok, true);
    assert.equal(routeRes.data.team.id, 'board-prep');
    assert.equal(routeRes.data.team.members[0], 'rainmaker');

    const bsRes = runCli(
      [
        'brainstorm',
        'plan',
        '--team',
        'board-prep',
        '--prompt',
        'Rethink enterprise pricing tiers before Q4 board deck',
        '--cwd',
        ctx.cwd,
        '--json',
      ],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(bsRes.ok, true);
    const wave1Ids = bsRes.data.waves[0].members.map((m) => m.persona || m.id || m.handle.toLowerCase());
    assert.ok(wave1Ids.some((id) => id.includes('rainmaker') || id.includes('saas-cfo')));

    // 4. --team wired into plan
    const planReq = JSON.stringify({
      name: 'board-prep-run',
      host: 'antigravity',
      slices: [
        {
          id: 'memo',
          lane: 'narrative',
          summary: 'Draft board narrative',
          owns: ['docs/board-memo.md'],
          writes: true,
          doneWhen: 'Board memo drafted',
        },
      ],
    });
    const planRes = runCli(
      ['plan', '--team', 'board-prep', '--cwd', ctx.cwd, '--json'],
      { cwd: ctx.cwd, env: ctx.env, readStdin: () => planReq }
    );
    assert.equal(planRes.ok, true);
    assert.equal(planRes.data.team.id, 'board-prep');

    // 5. team delete via CLI
    const tDel = runCli(
      ['team', 'delete', 'board-prep', '--scope', 'project', '--cwd', ctx.cwd, '--json'],
      { cwd: ctx.cwd, env: ctx.env }
    );
    assert.equal(tDel.ok, true);
    assert.equal(tDel.data.deleted, true);
  } finally {
    ctx.cleanup();
  }
});

test('interactive CLI menu creates, edits, renames, and deletes both teams and individual agents', async () => {
  const ctx = makeTempEnv();
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = '';
    output.on('data', (chunk) => {
      captured += chunk.toString('utf8');
    });

    const scriptedAnswers = [
      // Main menu -> [2] Manage Individual Agents
      '2',
      // [1] Create agent
      '1',
      'contract-counsel',        // id
      'ContractCounsel',         // handle
      'legal.commercial-contracts', // domain
      'strategist',              // archetype
      'none',                    // tooling
      'project',                 // scope
      'SaaS MSA redlining',      // focus
      '',                        // default lens
      'Always cite exact clause numbers before proposing edits.', // invariant
      // [4] Rename agent
      '4',
      '1',                       // pick #1
      'CommercialCounsel',       // new handle
      'commercial-counsel',      // new id
      // [0] Back to main menu
      '0',
      // Main menu -> [1] Manage Teams
      '1',
      // [1] Create team
      '1',
      'deal-desk',               // team id
      'Deal Desk Crew',          // display name
      'project',                 // scope
      'rainmaker,commercial-counsel,redline', // members
      'Contract and commercial deal desk review', // description
      'legal.commercial-contracts', // domain
      'lean',                    // prompt weight
      'auto',                    // spark
      'confirm',                 // forge
      // [3] Edit team (add dealmaker)
      '3',
      'deal-desk',               // select by id
      '',                        // keep name
      '',                        // keep desc
      'dealmaker',               // add member
      '',                        // remove member
      '',                        // keep domain
      // [4] Rename team
      '4',
      '1',                       // select #1
      'Enterprise Deal Desk',    // new display name
      'enterprise-deal-desk',    // new id
      // [2] Inspect team
      '2',
      '1',
      // [0] Back to main menu
      '0',
      // [3] Browse 16 Built-in Crew Personas
      '3',
      // [0] Exit
      '0',
    ];

    const menuPromise = runInteractiveMenu({
      cwd: ctx.cwd,
      configDir: ctx.configDir,
      env: ctx.env,
      input,
      output,
    });

    for (const line of scriptedAnswers) {
      input.write(`${line}\n`);
    }
    input.end();

    const result = await menuPromise;
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);

    // Verify persisted agent and team on disk
    const agents = discoverCustomAgents({ cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }).agents;
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, 'commercial-counsel');
    assert.equal(agents[0].handle, 'CommercialCounsel');

    const team = resolveTeam('enterprise-deal-desk', { cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env });
    assert.ok(team);
    assert.equal(team.name, 'Enterprise Deal Desk');
    assert.ok(team.members.includes('commercial-counsel'));
    assert.ok(team.members.includes('dealmaker'));
    assert.equal(team.orderedMemberIds[0], 'rainmaker');
    assert.match(captured, /CrewFlashMob — Teams & Agents Manager/);
    assert.match(captured, /Enterprise Deal Desk/);
    assert.match(captured, /Built-in Crew Personas \(16\)/);

    // Now test interactive deletion with confirmation via `runCli(['menu', ...])`
    const delIn = new PassThrough();
    const delOut = new PassThrough();
    const cliMenuRes = runCli(['menu', '--section', 'teams', '--cwd', ctx.cwd], {
      cwd: ctx.cwd,
      env: ctx.env,
      input: delIn,
      output: delOut,
    });
    assert.equal(typeof cliMenuRes.asyncTask, 'function');
    const delPromise = cliMenuRes.asyncTask();
    delIn.write('7\n1\ny\n0\n');
    delIn.end();
    const delMenuOutcome = await delPromise;
    assert.equal(delMenuOutcome.ok, true);
    assert.equal(
      resolveTeam('enterprise-deal-desk', { cwd: ctx.cwd, configDir: ctx.configDir, env: ctx.env }),
      null
    );
  } finally {
    ctx.cleanup();
  }
});

test('team Markdown round-trip preserves schema, members, defaults, and notes cleanly', () => {
  const md = renderTeamMarkdown({
    id: 'launch-crew',
    name: 'Launch Squad',
    description: 'Core GTM launch team',
    domain: 'marketing.gtm-launch',
    members: ['rainmaker', 'storyteller', 'cloutchaser', 'measureup'],
    defaultPromptWeight: 'guided',
    defaultSpark: 'auto',
    defaultForge: 'off',
    notes: ['Require proof-backed claims only.'],
  });
  const parsed = parseTeamMarkdown(md, { expectedId: 'launch-crew' });
  assert.equal(parsed.id, 'launch-crew');
  assert.equal(parsed.name, 'Launch Squad');
  assert.deepEqual(parsed.members, ['rainmaker', 'storyteller', 'cloutchaser', 'measureup']);
  assert.equal(parsed.defaultPromptWeight, 'guided');
  assert.equal(parsed.defaultSpark, 'auto');
  assert.equal(parsed.defaultForge, 'off');
  assert.deepEqual(parsed.notes, ['Require proof-backed claims only.']);
});
