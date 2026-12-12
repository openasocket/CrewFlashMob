'use strict';
/**
 * Hard Release Gate: Lazy / Scoped Persona Plugin Loading & Per-Agent On-Demand Verification.
 *
 * Blocks any release or PR that:
 *   1. Greedily mounts all 16 Crew plugins (or any inactive persona) into coordinator or worker turns.
 *   2. Drops Claude Code global-plugin isolation (`--setting-sources ""` + `--strict-mcp-config`).
 *   3. Leaks read-only write-fencing plugins (`tinfoil`) into writable slices or default mounts.
 *   4. Attaches UI MCP servers (`--mcp-config`) or `hipster` on non-UI tasks.
 *   5. Fails to resolve and load ANY Crew persona (all 16 official personas + all 15 worker lanes +
 *      all 14 paired checkers + `crew-flashmob` coordinator) accurately on demand when needed.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  OFFICIAL_HANDLES,
  LANE_SPECS,
  CHECKERS,
  collectFlashmobRequestPersonas,
  collectFlashmobRequestSkills,
  planFlashmob,
} = require('../lib/flashmob');
const {
  HARNESS_ADAPTERS,
  invokeLocalHarness,
} = require('../lib/agent-runner');
const {
  buildClaudeStandbyDiscoveryBridgeBody,
  resolvePersonaPluginDirs,
  resolvePersonaSkillPaths,
  runDoctor,
} = require('../lib/crew-infra');
const {
  runStage0Index,
  planStage1SubsystemWaves,
  planStage2SpecialistWaves,
  planStage3VerifierWave,
} = require('../lib/funnel-audit');
const { appendBoardPost } = require('../lib/flashmob');
const { runCli } = require('../bin/crew-flashmob');

const REPO_ROOT = path.resolve(__dirname, '..');
const ALL_OFFICIAL_PERSONAS = Object.freeze(Object.keys(OFFICIAL_HANDLES).sort());
const ALL_WORKER_LANES = Object.freeze(Object.entries(LANE_SPECS));

function getFlagValues(args, flag) {
  const vals = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      vals.push(args[i + 1]);
    }
  }
  return vals;
}

/**
 * Populate a complete hermetic Claude Code environment with ALL 17 Crew plugins
 * (`crew-flashmob` + all 16 official personas), realistic `agents/*.md`,
 * `skills/<skill>/SKILL.md`, `hooks/hooks.json`, `installed_plugins.json`, and
 * `settings.json` with every plugin globally enabled (simulating worst-case
 * greedy-load host state).
 */
function buildFull17PluginFleetFixture(rootDir) {
  const fakeHome = path.join(rootDir, 'home');
  const claudeRoot = path.join(fakeHome, '.claude');
  const cacheRoot = path.join(claudeRoot, 'plugins', 'cache');
  const pluginDirs = {};
  const skillPaths = {};
  const installedPlugins = {};
  const enabledPlugins = {};

  const writePlugin = (pluginId, version, { agentFiles = [], skills = [] }) => {
    const dir = path.join(cacheRoot, pluginId, pluginId, version);
    fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: pluginId, version }),
      'utf8'
    );
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8');

    if (agentFiles.length > 0) {
      fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
      for (const ag of agentFiles) {
        fs.writeFileSync(path.join(dir, 'agents', `${ag}.md`), `# ${ag}\n`, 'utf8');
      }
    }

    for (const skill of skills) {
      const skillFile = path.join(dir, 'skills', skill, 'SKILL.md');
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.writeFileSync(
        skillFile,
        `---\nname: ${skill}\ndescription: Standby skill for ${pluginId}/${skill}.\ndisable-model-invocation: true\n---\n\n# ${pluginId} :: ${skill}\nMARKER:${pluginId}:${skill}\n`,
        'utf8'
      );
      skillPaths[skill] = skillFile;
    }

    pluginDirs[pluginId] = dir;
    const key = `${pluginId}@${pluginId}`;
    installedPlugins[key] = [{ scope: 'user', installPath: dir, version }];
    enabledPlugins[key] = true;
    return dir;
  };

  // Coordinator plugin (`crew-flashmob`)
  const flashmobDir = writePlugin('crew-flashmob', '0.6.0', {
    agentFiles: [],
    skills: ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob'],
  });
  pluginDirs.flashmob = flashmobDir;

  // All 16 official Crew personas with their worker + paired checker skills
  const skillsByPersona = new Map();
  for (const personaId of ALL_OFFICIAL_PERSONAS) {
    skillsByPersona.set(personaId, new Set([personaId]));
  }
  for (const [, spec] of ALL_WORKER_LANES) {
    skillsByPersona.get(spec.persona).add(spec.skill);
  }
  for (const checker of CHECKERS) {
    skillsByPersona.get(checker.persona).add(checker.skill);
  }

  for (const personaId of ALL_OFFICIAL_PERSONAS) {
    const checker = CHECKERS.find((c) => c.persona === personaId);
    const agentFiles = checker ? [personaId, checker.handle] : [personaId];
    writePlugin(personaId, '0.5.0', {
      agentFiles,
      skills: [...skillsByPersona.get(personaId)].sort(),
    });
  }

  fs.mkdirSync(path.join(claudeRoot, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeRoot, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: installedPlugins }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(claudeRoot, 'settings.json'),
    JSON.stringify({ enabledPlugins }, null, 2),
    'utf8'
  );

  return {
    fakeHome,
    env: { HOME: fakeHome, USERPROFILE: fakeHome, PATH: process.env.PATH || '' },
    flashmobDir,
    pluginDirs,
    skillPaths,
  };
}

test('RELEASE GATE 1: coordinator and single-slice turns NEVER greedily mount all 16 Crew plugins', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-gate-no-greedy-'));
  try {
    const fleet = buildFull17PluginFleetFixture(tmp);
    assert.equal(ALL_OFFICIAL_PERSONAS.length, 16, 'expected all 16 official Crew personas');

    // 1a. Coordinator-only Claude invocation mounts ONLY CrewFlashMob (1 plugin, never 16/17)
    const coordInv = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Coordinate wave 1',
      env: fleet.env,
    });
    assert.deepEqual(getFlagValues(coordInv.args, '--setting-sources'), ['']);
    assert.ok(coordInv.args.includes('--strict-mcp-config'));
    const coordDirs = getFlagValues(coordInv.args, '--plugin-dir');
    assert.deepEqual(coordDirs, [fleet.flashmobDir], 'coordinator must mount ONLY crew-flashmob');
    assert.equal(coordDirs.length, 1);

    // 1b. single-freehand mounts strictly 0 plugins
    const freehandInv = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Freehand baseline',
      topology: 'single-freehand',
      env: fleet.env,
    });
    assert.deepEqual(getFlagValues(freehandInv.args, '--setting-sources'), ['']);
    assert.ok(freehandInv.args.includes('--strict-mcp-config'));
    assert.deepEqual(getFlagValues(freehandInv.args, '--plugin-dir'), []);

    // 1c. Every single worker slice mounts ONLY [crew-flashmob, owningPersona] (<= 2 plugins) — NEVER any other persona
    for (const [lane, spec] of ALL_WORKER_LANES) {
      const inv = HARNESS_ADAPTERS.claude.buildInvocation({
        prompt: `Execute ${lane} slice`,
        slicePersona: spec.persona,
        writes: spec.writesAllowed,
        hasWebUi: spec.persona === 'hipster',
        mcpConfig: '/tmp/chrome-devtools.mcp.json',
        env: fleet.env,
      });

      assert.deepEqual(getFlagValues(inv.args, '--setting-sources'), [''], `${lane}: missing --setting-sources ""`);
      assert.ok(inv.args.includes('--strict-mcp-config'), `${lane}: missing --strict-mcp-config`);

      const mountedDirs = getFlagValues(inv.args, '--plugin-dir');
      assert.equal(
        mountedDirs.length,
        2,
        `${lane} (${spec.persona}) must mount strictly 2 plugins (flashmob + self), got ${mountedDirs.length}`
      );
      assert.deepEqual(mountedDirs, [fleet.flashmobDir, fleet.pluginDirs[spec.persona]]);

      // Explicitly verify none of the other 15 inactive personas were mounted
      for (const otherPersona of ALL_OFFICIAL_PERSONAS) {
        if (otherPersona === spec.persona) continue;
        assert.equal(
          mountedDirs.includes(fleet.pluginDirs[otherPersona]),
          false,
          `${lane} greedily leaked inactive persona '${otherPersona}' into --plugin-dir`
        );
      }

      // MCP config must attach ONLY for hipster with hasWebUi: true
      const mcpArgs = getFlagValues(inv.args, '--mcp-config');
      if (spec.persona === 'hipster') {
        assert.deepEqual(mcpArgs, ['/tmp/chrome-devtools.mcp.json']);
      } else {
        assert.deepEqual(mcpArgs, [], `${lane} (${spec.persona}) must NOT attach UI --mcp-config`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RELEASE GATE 2: EVERY Crew agent (all 16 personas, all 15 worker lanes, all 14 checkers, and coordinator) loads accurately on demand when needed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-gate-per-agent-'));
  try {
    const fleet = buildFull17PluginFleetFixture(tmp);

    // 2a. Coordinator (`crew-flashmob`) & executive (`headhoncho`) resolve accurately on demand
    const coordSkills = resolvePersonaSkillPaths(fleet.env, 'claude', ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob', 'headhoncho']);
    assert.equal(coordSkills.crew, fleet.skillPaths.crew);
    assert.equal(coordSkills['crew-plan'], fleet.skillPaths['crew-plan']);
    assert.equal(coordSkills['crew-flashmob'], fleet.skillPaths['crew-flashmob']);
    assert.equal(coordSkills['crew-mob'], fleet.skillPaths['crew-mob']);
    assert.equal(coordSkills.headhoncho, fleet.skillPaths.headhoncho);

    const coordAndExecDirs = resolvePersonaPluginDirs(fleet.env, 'claude', ['flashmob', 'crew-flashmob', 'headhoncho']);
    assert.equal(coordAndExecDirs.flashmob, fleet.flashmobDir);
    assert.equal(coordAndExecDirs['crew-flashmob'], fleet.flashmobDir);
    assert.equal(coordAndExecDirs.headhoncho, fleet.pluginDirs.headhoncho);

    const headHonchoInv = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Run executive architecture review',
      slicePersona: 'headhoncho',
      writes: false,
      env: fleet.env,
    });
    assert.deepEqual(headHonchoInv.activePersonas, ['flashmob', 'headhoncho']);
    assert.deepEqual(getFlagValues(headHonchoInv.args, '--plugin-dir'), [fleet.flashmobDir, fleet.pluginDirs.headhoncho]);

    // 2b. Every single one of the 15 official worker lanes + paired read-only checkers loads cleanly through:
    //     (i) resolvePersonaSkillPaths + resolvePersonaPluginDirs
    //     (ii) planFlashmob
    //     (iii) CLI `crew-flashmob plan --host claude --json`
    //     (iv) HARNESS_ADAPTERS.claude.buildInvocation
    for (const [lane, spec] of ALL_WORKER_LANES) {
      const sliceId = `${spec.persona}-slice`;
      const slicePath = spec.codeWritesAllowed || !spec.writesAllowed
        ? `src/${spec.persona}/module.js`
        : `docs/${spec.persona}/artifact.md`;
      const req = {
        name: `load-${spec.persona}`,
        host: 'claude',
        slices: [
          {
            id: sliceId,
            lane,
            summary: `Run ${spec.persona} (${lane}) on demand`,
            owns: [slicePath],
            writes: spec.writesAllowed,
            doneWhen: 'Checks pass',
          },
        ],
      };

      const neededSkills = collectFlashmobRequestSkills(req);
      const neededPersonas = collectFlashmobRequestPersonas(req);
      assert.ok(neededSkills.includes(spec.skill), `${lane}: missing worker skill '${spec.skill}'`);
      assert.deepEqual(neededPersonas, ['flashmob', spec.persona].sort());

      const resolvedSkills = resolvePersonaSkillPaths(fleet.env, 'claude', neededSkills);
      const resolvedPlugins = resolvePersonaPluginDirs(fleet.env, 'claude', neededPersonas);
      assert.equal(resolvedSkills[spec.skill], fleet.skillPaths[spec.skill], `${lane}: worker SKILL.md mismatch`);
      assert.equal(resolvedPlugins[spec.persona], fleet.pluginDirs[spec.persona], `${lane}: worker pluginDir mismatch`);
      assert.equal(resolvedPlugins.flashmob, fleet.flashmobDir);

      // Pure planner verification
      const plan = planFlashmob(req, {
        skillPaths: resolvedSkills,
        pluginDirs: resolvedPlugins,
        hasWebUi: true,
      });
      const worker = plan.members.find((m) => m.handle === sliceId);
      const monitor = plan.members.find((m) => m.kind === 'monitor');
      assert.ok(worker, `${lane}: missing worker member`);
      assert.equal(worker.personaId, spec.persona);
      assert.equal(worker.skill, spec.skill);
      assert.equal(worker.skillPath, fleet.skillPaths[spec.skill]);
      assert.deepEqual(worker.activePersonas, [spec.persona]);
      assert.deepEqual(worker.pluginDirs, [fleet.pluginDirs[spec.persona]]);
      assert.ok(worker.brief.includes(fleet.skillPaths[spec.skill]), `${lane}: brief missing resolved skillPath`);
      assert.match(worker.brief, /do NOT invoke the Skill tool/);

      // Verify SKILL.md at resolved skillPath is actually readable and matches the expected persona marker
      const skillBody = fs.readFileSync(worker.skillPath, 'utf8');
      assert.ok(skillBody.includes(`MARKER:${spec.persona}:${spec.skill}`), `${lane}: wrong SKILL.md content loaded`);

      // Coordinator monitor mounts strictly flashmob (+ rainmaker ONLY for value lane)
      const expectedMonitorPersonas = spec.persona === 'rainmaker' ? ['flashmob', 'rainmaker'] : ['flashmob'];
      assert.deepEqual(monitor.activePersonas, expectedMonitorPersonas);
      assert.deepEqual(
        monitor.pluginDirs,
        expectedMonitorPersonas.map((p) => fleet.pluginDirs[p])
      );

      // Paired read-only checker verification for every producing lane
      if (spec.needsCheck) {
        const checker = CHECKERS.find((c) => c.persona === spec.persona);
        assert.ok(checker, `${lane}: missing paired checker registration`);
        const verifier = plan.members.find((m) => m.kind === 'verifier' && m.handle === checker.handle);
        assert.ok(verifier, `${lane}: missing verifier member ${checker.handle}`);
        assert.equal(verifier.writes, false);
        assert.equal(verifier.skill, checker.skill);
        assert.equal(verifier.skillPath, fleet.skillPaths[checker.skill]);
        assert.deepEqual(verifier.activePersonas, [checker.persona]);
        assert.deepEqual(verifier.pluginDirs, [fleet.pluginDirs[checker.persona]]);
        const checkerBody = fs.readFileSync(verifier.skillPath, 'utf8');
        assert.ok(checkerBody.includes(`MARKER:${checker.persona}:${checker.skill}`));
      }

      // End-to-end CLI `plan --json` verification for this agent
      const cliRes = runCli(['plan', '--host', 'claude', '--json'], {
        env: fleet.env,
        readStdin: () => JSON.stringify(req),
      });
      assert.equal(cliRes.ok, true, `${lane}: CLI plan failed`);
      const cliWorker = cliRes.data.members.find((m) => m.handle === sliceId);
      assert.equal(cliWorker.skillPath, fleet.skillPaths[spec.skill]);
      assert.deepEqual(cliWorker.activePersonas, [spec.persona]);
      assert.deepEqual(cliWorker.pluginDirs, [fleet.pluginDirs[spec.persona]]);
    }

    // 2c. Verify every single checker in CHECKERS resolves both its SKILL.md and owning pluginDir
    assert.equal(CHECKERS.length, 14, 'expected all 14 registered checkers');
    const allCheckerSkills = resolvePersonaSkillPaths(
      fleet.env,
      'claude',
      CHECKERS.map((c) => c.skill)
    );
    const allCheckerPlugins = resolvePersonaPluginDirs(
      fleet.env,
      'claude',
      CHECKERS.map((c) => c.persona)
    );
    for (const checker of CHECKERS) {
      assert.equal(allCheckerSkills[checker.skill], fleet.skillPaths[checker.skill]);
      assert.equal(allCheckerPlugins[checker.persona], fleet.pluginDirs[checker.persona]);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RELEASE GATE 3: spawned Claude process receives isolated minimal --plugin-dir and reads its own SKILL.md on demand', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-gate-spawn-'));
  try {
    const fleet = buildFull17PluginFleetFixture(tmp);
    const sandboxDir = path.join(tmp, 'sandbox');
    fs.mkdirSync(sandboxDir, { recursive: true });

    // Mock claude binary that asserts isolation flags, counts --plugin-dir mounts,
    // and loads the active agent's SKILL.md from the mounted plugin directory.
    const mockClaude = path.join(tmp, 'mock-claude');
    fs.writeFileSync(
      mockClaude,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const getVals = (flag) => {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) out.push(args[i + 1]);
  }
  return out;
};
const settingSources = getVals('--setting-sources');
const strictMcp = args.includes('--strict-mcp-config');
const pluginDirs = getVals('--plugin-dir');
const mcpConfigs = getVals('--mcp-config');
if (settingSources.length !== 1 || settingSources[0] !== '') {
  console.error('FAIL: missing --setting-sources ""');
  process.exit(10);
}
if (!strictMcp) {
  console.error('FAIL: missing --strict-mcp-config');
  process.exit(11);
}
const loadedPlugins = pluginDirs.map((d) => JSON.parse(fs.readFileSync(path.join(d, '.claude-plugin', 'plugin.json'), 'utf8')).name);
const loadedMarkers = [];
for (const d of pluginDirs) {
  const skillsDir = path.join(d, 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const s of fs.readdirSync(skillsDir)) {
      const f = path.join(skillsDir, s, 'SKILL.md');
      if (fs.existsSync(f)) {
        const body = fs.readFileSync(f, 'utf8');
        const m = body.match(/MARKER:[^\\n]+/);
        if (m) loadedMarkers.push(m[0]);
      }
    }
  }
}
console.log(JSON.stringify({ loadedPlugins, loadedMarkers, mcpConfigs }));
`,
      'utf8'
    );
    fs.chmodSync(mockClaude, 0o755);

    // Writable NeckBeard slice (must NOT load tinfoil or hipster or MCP)
    const nbRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: mockClaude,
      prompt: 'Implement feature',
      cwd: sandboxDir,
      artifactsDir: path.join(tmp, 'art-nb'),
      activePersonas: ['neckbeard', 'tinfoil', 'hipster'],
      writes: true,
      hasWebUi: false,
      mcpConfig: '/tmp/chrome-devtools.mcp.json',
      env: fleet.env,
    });
    assert.equal(nbRes.exitCode, 0);
    const nbLog = fs.readFileSync(nbRes.transcriptPath, 'utf8');
    const nbJson = JSON.parse(nbLog.split('\n').find((l) => l.startsWith('{"loadedPlugins"')));
    assert.deepEqual(nbJson.loadedPlugins, ['crew-flashmob', 'neckbeard']);
    assert.ok(nbJson.loadedMarkers.includes('MARKER:neckbeard:neckbeard'));
    assert.deepEqual(nbJson.mcpConfigs, []);

    // Read-only TinFoil slice (MUST load tinfoil when explicitly requested for read-only audit)
    const tfRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: mockClaude,
      prompt: 'Audit AppSec',
      cwd: sandboxDir,
      artifactsDir: path.join(tmp, 'art-tf'),
      slicePersona: 'tinfoil',
      writes: false,
      env: fleet.env,
    });
    assert.equal(tfRes.exitCode, 0);
    const tfLog = fs.readFileSync(tfRes.transcriptPath, 'utf8');
    const tfJson = JSON.parse(tfLog.split('\n').find((l) => l.startsWith('{"loadedPlugins"')));
    assert.deepEqual(tfJson.loadedPlugins, ['crew-flashmob', 'tinfoil']);
    assert.ok(tfJson.loadedMarkers.includes('MARKER:tinfoil:tinfoil-audit'));

    // UI Hipster slice (MUST load hipster + attach UI MCP when hasWebUi: true)
    const hipRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: mockClaude,
      prompt: 'Verify web UI',
      cwd: sandboxDir,
      artifactsDir: path.join(tmp, 'art-hip'),
      slicePersona: 'hipster',
      writes: true,
      hasWebUi: true,
      mcpConfig: '/tmp/chrome-devtools.mcp.json',
      env: fleet.env,
    });
    assert.equal(hipRes.exitCode, 0);
    const hipLog = fs.readFileSync(hipRes.transcriptPath, 'utf8');
    const hipJson = JSON.parse(hipLog.split('\n').find((l) => l.startsWith('{"loadedPlugins"')));
    assert.deepEqual(hipJson.loadedPlugins, ['crew-flashmob', 'hipster']);
    assert.ok(hipJson.loadedMarkers.includes('MARKER:hipster:hipster'));
    assert.deepEqual(hipJson.mcpConfigs, ['/tmp/chrome-devtools.mcp.json']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RELEASE GATE 4: Funnel stages, AGENTS.md rule, Claude standby bridge, and doctor guard against greedy-loading regressions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-gate-rules-'));
  try {
    const fleet = buildFull17PluginFleetFixture(tmp);
    const repoDir = path.join(tmp, 'backend-repo');
    fs.mkdirSync(path.join(repoDir, 'src', 'core'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'core', 'exec.js'),
      "const { execSync } = require('child_process');\nmodule.exports = (c) => execSync(c, { shell: true });\n",
      'utf8'
    );

    // 4a. Funnel stages stay minimally scoped on a backend-only repo
    const stage0 = runStage0Index(repoDir);
    assert.equal(stage0.hasWebUi, false);

    const s1 = planStage1SubsystemWaves(stage0, { name: 'gate-audit', host: 'claude', cwd: repoDir, env: fleet.env });
    assert.deepEqual(s1.coordinatorActivePersonas, ['flashmob']);
    assert.deepEqual(s1.activePersonas, ['flashmob', 'propellerhead']);
    assert.deepEqual(s1.pluginDirs, [fleet.flashmobDir, fleet.pluginDirs.propellerhead]);

    const s2 = planStage2SpecialistWaves(stage0, { dossiers: {} }, { name: 'gate-audit', host: 'claude', cwd: repoDir, env: fleet.env });
    assert.equal(s2.activePersonas.includes('hipster'), false, 'non-UI Stage 2 must not mount hipster');
    for (const wave of s2.waves) {
      for (const worker of wave.plan.members.filter((m) => m.kind === 'worker')) {
        assert.equal(worker.activePersonas.length, 1, `Stage 2 worker ${worker.handle} must mount strictly 1 persona`);
        assert.equal(worker.pluginDirs.length, 1, `Stage 2 worker ${worker.handle} must mount strictly 1 pluginDir`);
      }
    }

    const s2BoardPath = path.join(repoDir, '.crew/flashmob/gate-audit-s2-w1/board.md');
    fs.mkdirSync(path.dirname(s2BoardPath), { recursive: true });
    let s2Board = appendBoardPost('', 'gate-audit-s2-w1', 1, 'coordinator', 'all', 'Roster: @tinfoil-investigator worker');
    s2Board = appendBoardPost(
      s2Board,
      'gate-audit-s2-w1',
      2,
      'tinfoil-investigator',
      'coordinator',
      'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Shell exec | location=src/core/exec.js:2 | evidence=execSync shell:true | recommendation=Use execFileSync'
    );
    fs.writeFileSync(s2BoardPath, s2Board, 'utf8');

    const s3 = planStage3VerifierWave([s2BoardPath], { name: 'gate-audit', host: 'claude', cwd: repoDir, env: fleet.env });
    assert.deepEqual(s3.activePersonas, ['flashmob', 'edgelord']);
    assert.deepEqual(s3.pluginDirs, [fleet.flashmobDir, fleet.pluginDirs.edgelord]);

    // 4b. runDoctor detects all 16 eagerly enabled global Crew plugins + TinFoil global fence
    const doc = runDoctor({ cwd: repoDir, env: fleet.env, includeDefaultDirs: false });
    assert.equal(doc.ok, true);
    assert.equal(doc.claudeStandby.installedCrewPlugins, 17);
    assert.equal(doc.claudeStandby.eagerlyEnabledCrewPlugins, 16);
    assert.ok(doc.claudeStandby.eagerAgentCount >= 16);
    assert.deepEqual(doc.claudeStandby.globalReadOnlyFencePlugins, ['tinfoil']);
    assert.ok(doc.warnings.some((w) => w.code === 'CLAUDE_EAGER_PLUGINS_ACTIVE'));
    assert.ok(doc.warnings.some((w) => w.code === 'CLAUDE_GLOBAL_READONLY_FENCE_ENABLED'));

    // 4c. AGENTS.md and Claude standby bridge codify the non-greedy rule and hard release gate
    const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /Never Greedily Mount All Plugins/i);
    assert.match(agentsMd, /--setting-sources ""/);
    assert.match(agentsMd, /--strict-mcp-config/);
    assert.match(agentsMd, /--plugin-dir/);
    assert.match(agentsMd, /test:lazy-loading/);

    const bridge = buildClaudeStandbyDiscoveryBridgeBody();
    assert.ok(Buffer.byteLength(bridge, 'utf8') <= 1024);
    assert.match(bridge, /--setting-sources ""/);
    assert.match(bridge, /--strict-mcp-config/);
    assert.match(bridge, /--plugin-dir/);
    assert.match(bridge, /Read/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
