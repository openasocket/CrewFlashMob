'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');

const {
  KNOWN_PERSONAS,
  DEFAULT_CHILD_TIMEOUT_MS,
  DEFAULT_TOTAL_BUDGET_MS,
  getHookTelemetryPath,
  matchPromptTargetPersona,
  resolvePersonaPluginDir,
  dispatchEvent,
} = require('../hooks/crew-hook-dispatcher');
const {
  HOOK_BACKSTOP_TIMEOUT_SEC,
  MANAGED_SKILLS_MANIFEST_FILE,
  applyManagedPersonasMode,
  normalizePersonaMode,
  normalizePersonaCommands,
} = require('../scripts/managed-personas-mode');
const {
  summarizeHookTelemetry,
  summarizeTelemetry,
} = require('../lib/wave-telemetry');
const {
  PUBLIC_PERSONAS,
  parseCliArgs: parsePersonasCliArgs,
  installPersonas,
} = require('../scripts/install-personas');
const {
  parseCliArgs: parseInstallAllCliArgs,
  syncAllHarnesses,
} = require('../scripts/install-all');
const {
  runDoctor,
  resolvePersonaPluginDirs,
  resolvePersonaSkillPaths,
} = require('../lib/crew-infra');

const DISPATCHER_SCRIPT = path.resolve(__dirname, '..', 'hooks', 'crew-hook-dispatcher.js');

function buildFullMultiHarnessFixture(tmpRoot) {
  const home = path.join(tmpRoot, 'home');
  const claudeRoot = path.join(home, '.claude');
  const cursorRoot = path.join(home, '.cursor');
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const piRoot = path.join(home, '.pi', 'agent');
  const openCodeRoot = path.join(home, '.config', 'opencode');

  const installedPlugins = {};
  const enabledPlugins = {
    'crew-flashmob@crew-flashmob': true,
    'stripe@anthropic-plugin-directory': true,
  };

  // Seed CrewFlashMob cached bundle with the real dispatcher script
  const fmCacheDir = path.join(claudeRoot, 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', '0.8.11');
  fs.mkdirSync(path.join(fmCacheDir, 'hooks'), { recursive: true });
  fs.copyFileSync(DISPATCHER_SCRIPT, path.join(fmCacheDir, 'hooks', 'crew-hook-dispatcher.js'));
  installedPlugins['crew-flashmob@crew-flashmob'] = [{ scope: 'user', installPath: fmCacheDir, version: '0.8.11' }];

  const cursorFmDir = path.join(cursorRoot, 'plugins', 'crew-flashmob');
  fs.mkdirSync(path.join(cursorFmDir, 'hooks'), { recursive: true });
  fs.copyFileSync(DISPATCHER_SCRIPT, path.join(cursorFmDir, 'hooks', 'crew-hook-dispatcher.js'));

  const cursorHooks = {
    version: 1,
    hooks: {
      sessionStart: [],
      subagentStart: [],
      beforeSubmitPrompt: [{ command: '/usr/local/bin/custom-user-hook.sh', timeout: 5 }],
      preToolUse: [],
    },
  };

  for (const id of KNOWN_PERSONAS) {
    // 1. Claude cache bundle with primary skill + secondary skill + agents + hooks
    const cacheDir = path.join(claudeRoot, 'plugins', 'cache', id, id, '0.5.0');
    fs.mkdirSync(path.join(cacheDir, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, 'skills', id), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, 'skills', `${id}-audit`), { recursive: true });

    fs.writeFileSync(
      path.join(cacheDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: id, version: '0.5.0', hooks: ['./hooks/claude-hooks.json'] }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cacheDir, 'hooks', 'claude-hooks.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/prompt.js"', timeout: 10 }] }],
        },
      }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cacheDir, 'hooks', 'prompt.js'),
      `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'JIT:${id}' } }));\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(cacheDir, 'hooks', 'guard.js'),
      id === 'tinfoil'
        ? `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'tinfoil read-only fence' } }));\n`
        : '',
      'utf8'
    );
    fs.writeFileSync(path.join(cacheDir, 'agents', `${id}.md`), `# ${id} agent\n`, 'utf8');
    fs.writeFileSync(
      path.join(cacheDir, 'skills', id, 'SKILL.md'),
      `---\nname: ${id}\ndescription: Primary command for ${id}.\ndisable-model-invocation: true\n---\n# ${id}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(cacheDir, 'skills', `${id}-audit`, 'SKILL.md'),
      `---\nname: ${id}-audit\ndescription: Subcommand for ${id}.\ndisable-model-invocation: true\n---\n# ${id}-audit\n`,
      'utf8'
    );

    installedPlugins[`${id}@${id}`] = [{ scope: 'user', installPath: cacheDir, version: '0.5.0' }];
    enabledPlugins[`${id}@${id}`] = true;

    // 2. Cursor plugin + 4 hooks per persona in hooks.json
    const cDir = path.join(cursorRoot, 'plugins', id);
    fs.mkdirSync(path.join(cDir, '.cursor-plugin'), { recursive: true });
    fs.mkdirSync(path.join(cDir, 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(cDir, '.cursor-plugin', 'plugin.json'),
      JSON.stringify({ name: id, skills: './skills', hooks: './hooks/cursor-hooks.json' }, null, 2),
      'utf8'
    );
    fs.writeFileSync(path.join(cDir, 'hooks', 'cursor-hooks.json'), '{}\n', 'utf8');
    for (const evt of ['sessionStart', 'subagentStart', 'beforeSubmitPrompt', 'preToolUse']) {
      cursorHooks.hooks[evt].push({
        command: `node "${path.join(cDir, 'hooks', 'cursor-adapter.js')}" ${evt}`,
        timeout: 10,
      });
    }

    // 3. Gemini extension with eager AGENTS.md
    const gDir = path.join(geminiExtRoot, id);
    fs.mkdirSync(gDir, { recursive: true });
    fs.writeFileSync(
      path.join(gDir, 'gemini-extension.json'),
      JSON.stringify({ name: id, version: '0.5.0', contextFileName: 'AGENTS.md' }, null, 2),
      'utf8'
    );
    fs.writeFileSync(path.join(gDir, 'AGENTS.md'), `# ${id}\n`, 'utf8');

    // 4. Pi & OpenCode hook scripts
    fs.mkdirSync(path.join(piRoot, 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(piRoot, 'extensions', `${id}.js`), '// hook\n', 'utf8');
    fs.mkdirSync(path.join(openCodeRoot, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(openCodeRoot, 'plugins', `${id}.mjs`), '// hook\n', 'utf8');
  }

  // Non-Crew user skill & user hooks that must NEVER be touched
  fs.mkdirSync(path.join(claudeRoot, 'skills', 'my-custom-skill'), { recursive: true });
  fs.writeFileSync(path.join(claudeRoot, 'skills', 'my-custom-skill', 'SKILL.md'), '# custom\n', 'utf8');
  fs.writeFileSync(path.join(piRoot, 'extensions', 'custom-user-ext.js'), '// user\n', 'utf8');
  fs.writeFileSync(path.join(openCodeRoot, 'plugins', 'custom-user-plugin.mjs'), '// user\n', 'utf8');

  fs.mkdirSync(path.join(claudeRoot, 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeRoot, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: installedPlugins }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(claudeRoot, 'settings.json'),
    JSON.stringify({
      enabledPlugins,
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: '/Users/me/.claude/hooks/st-rewrite.sh' }] },
          { matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash', hooks: [{ type: 'command', command: 'node "/old/Crew/scripts/crew-hook-dispatcher.js" pre-tool-use', timeout: 10 }] },
        ],
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'node "/old/Crew/scripts/crew-hook-dispatcher.js" user-prompt-submit', timeout: 10 }] },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'node "/some/crew-telemetry-hook.js" --harness claude --event stop' }] },
        ],
      },
    }, null, 2),
    'utf8'
  );
  fs.writeFileSync(path.join(cursorRoot, 'hooks.json'), JSON.stringify(cursorHooks, null, 2), 'utf8');

  return {
    home,
    claudeRoot,
    cursorRoot,
    geminiExtRoot,
    piRoot,
    openCodeRoot,
    env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: process.env.PATH || '' },
  };
}

test('JIT dispatcher standby fast path spawns ZERO children on ordinary prompts and tool calls (Claude + Cursor)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-disp-standby-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);
    let spawnCount = 0;
    const spyRunner = () => {
      spawnCount += 1;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    };

    const claudePrompt = dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-standby', prompt: 'please fix the login form validation', cwd: tmp }),
      { env: fx.env, harness: 'claude', runPersonaHook: spyRunner }
    );
    assert.equal(claudePrompt.standby, true);
    assert.equal(claudePrompt.stdout, '');
    assert.equal(spawnCount, 0);

    const claudeTool = dispatchEvent(
      'pre-tool-use',
      JSON.stringify({ session_id: 's-standby', tool_name: 'Edit', tool_input: { file_path: 'a.js' } }),
      { env: fx.env, harness: 'claude', runPersonaHook: spyRunner }
    );
    assert.equal(claudeTool.standby, true);
    assert.equal(spawnCount, 0);

    const cursorPrompt = dispatchEvent(
      'beforeSubmitPrompt',
      JSON.stringify({ conversation_id: 'c-standby', prompt: 'explain this function', workspace_roots: [tmp] }),
      { env: fx.env, harness: 'cursor', runPersonaHook: spyRunner }
    );
    assert.equal(cursorPrompt.standby, true);
    assert.deepEqual(JSON.parse(cursorPrompt.stdout), { continue: true });
    assert.equal(spawnCount, 0);

    const cursorTool = dispatchEvent(
      'preToolUse',
      JSON.stringify({ conversation_id: 'c-standby', tool_name: 'Shell', command: 'ls' }),
      { env: fx.env, harness: 'cursor', runPersonaHook: spyRunner }
    );
    assert.equal(cursorTool.standby, true);
    assert.equal(cursorTool.exitCode, 0);
    assert.deepEqual(JSON.parse(cursorTool.stdout), { permission: 'allow' });
    assert.equal(spawnCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('JIT dispatcher routes /commands & aliases ONLY to the single target persona and ignores /crew-plan passthrough', () => {
  assert.equal(matchPromptTargetPersona('/neckbeard audit src/'), 'neckbeard');
  assert.equal(matchPromptTargetPersona('/larry full'), 'neckbeard');
  assert.equal(matchPromptTargetPersona('/hipster-verify'), 'hipster');
  assert.equal(matchPromptTargetPersona('/jules license'), 'redline');
  assert.equal(matchPromptTargetPersona('$tinfoil audit'), 'tinfoil');
  assert.equal(matchPromptTargetPersona('@quint plan'), 'cipherpunk');
  assert.equal(matchPromptTargetPersona('/crew on'), 'crew');
  assert.equal(matchPromptTargetPersona('stop edgelord'), 'edgelord');
  assert.equal(matchPromptTargetPersona('/crew-plan build a cli'), null);
  assert.equal(matchPromptTargetPersona('/crew-flashmob run'), null);
  assert.equal(matchPromptTargetPersona('refactor this function'), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-disp-jit-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);

    // Claude JIT route to neckbeard ONLY (1 persona, not 16)
    const res = dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-jit', prompt: '/neckbeard review auth.js', cwd: tmp }),
      { env: fx.env, harness: 'claude' }
    );
    assert.equal(res.standby, false);
    assert.deepEqual(res.dispatched, ['neckbeard']);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.equal(parsed.hookSpecificOutput.additionalContext, 'JIT:neckbeard');

    // Cursor JIT route via alias `/jules` -> redline ONLY
    const curRes = dispatchEvent(
      'beforeSubmitPrompt',
      JSON.stringify({ conversation_id: 'c-jit', prompt: '/jules status', workspace_roots: [tmp] }),
      { env: fx.env, harness: 'cursor' }
    );
    assert.deepEqual(curRes.dispatched, ['redline']);
    assert.deepEqual(JSON.parse(curRes.stdout), { continue: true, additional_context: 'JIT:redline' });

    // Active tinfoil session propagates PreToolUse deny in both Claude & Cursor protocols
    const envWithTinfoil = { ...fx.env, CREW_ACTIVE_PERSONA: 'tinfoil' };
    const claudeDeny = dispatchEvent(
      'pre-tool-use',
      JSON.stringify({ session_id: 's-tf', tool_name: 'Write', tool_input: { file_path: 'x.js' } }),
      { env: envWithTinfoil, harness: 'claude' }
    );
    assert.equal(claudeDeny.blockedBy, 'tinfoil');
    assert.equal(JSON.parse(claudeDeny.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const cursorDeny = dispatchEvent(
      'preToolUse',
      JSON.stringify({ conversation_id: 'c-tf', tool_name: 'Write', file_path: 'x.js' }),
      { env: envWithTinfoil, harness: 'cursor' }
    );
    assert.equal(cursorDeny.exitCode, 2);
    assert.equal(cursorDeny.blockedBy, 'tinfoil');
    assert.equal(JSON.parse(cursorDeny.stdout).permission, 'deny');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('JIT dispatcher prevents open-stdin hangs (redline-style) and cuts off slow persona scans strictly below 10s', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-disp-timeout-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);

    // 1. Simulate redline@0.2.3 prompt.js: reads stdin, does NOT call process.exit(0)
    const redlinePrompt = path.join(fx.claudeRoot, 'plugins', 'cache', 'redline', 'redline', '0.5.0', 'hooks', 'prompt.js');
    fs.writeFileSync(
      redlinePrompt,
      [
        'let raw = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { raw += c; });',
        'process.stdin.on("end", () => {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "REDLINE_EOF_OK" } }));',
        '});',
      ].join('\n'),
      'utf8'
    );
    const t0 = Date.now();
    const r1 = dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-rl', prompt: '/redline status', cwd: tmp }),
      { env: fx.env, harness: 'claude' }
    );
    assert.ok(Date.now() - t0 < 2000, 'closed stdin must finish immediately without hanging');
    assert.equal(JSON.parse(r1.stdout).hookSpecificOutput.additionalContext, 'REDLINE_EOF_OK');

    // 2. Simulate slow neckbeard scan (>10s): dispatcher cuts off at childTimeoutMs cleanly
    const nbPrompt = path.join(fx.claudeRoot, 'plugins', 'cache', 'neckbeard', 'neckbeard', '0.5.0', 'hooks', 'prompt.js');
    fs.writeFileSync(nbPrompt, 'setTimeout(() => {}, 15000);\n', 'utf8');
    const t1 = Date.now();
    const r2 = dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-slow', prompt: '/neckbeard map', cwd: tmp }),
      { env: fx.env, harness: 'claude', childTimeoutMs: 350, totalBudgetMs: 600 }
    );
    const elapsed = Date.now() - t1;
    assert.ok(elapsed < 2000, `expected bounded cutoff, took ${elapsed}ms`);
    assert.deepEqual(r2.timedOutPersonas, ['neckbeard']);
    assert.equal(r2.exitCode, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('applyManagedPersonasMode enforces Option A (primary 16 /commands + 0 per-persona hooks + single JIT dispatcher) and reverses cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-managed-mode-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);

    // Run managed mode (default: Option A primary commands + shared JIT dispatcher)
    const report = applyManagedPersonasMode({
      env: fx.env,
      home: fx.home,
      claudeRoots: [fx.claudeRoot],
    });
    assert.equal(report.personaMode, 'managed');
    assert.equal(report.personaCommands, 'primary');

    // Claude Code assertions
    const settings = JSON.parse(fs.readFileSync(path.join(fx.claudeRoot, 'settings.json'), 'utf8'));
    assert.equal(settings.enabledPlugins['crew-flashmob@crew-flashmob'], true);
    assert.equal(settings.enabledPlugins['stripe@anthropic-plugin-directory'], true);
    for (const id of KNOWN_PERSONAS) {
      assert.equal(settings.enabledPlugins[`${id}@${id}`], false, `${id} must be disabled globally in managed mode`);
    }

    // Stale external Crew dispatcher migrated cleanly -> exactly 1 CrewFlashMob dispatcher per event, user hooks preserved
    for (const evt of ['SessionStart', 'SubagentStart', 'UserPromptSubmit', 'PreToolUse']) {
      const dispEntries = settings.hooks[evt].filter((g) =>
        g.hooks.some((h) => h.command.includes('crew-hook-dispatcher.js'))
      );
      assert.equal(dispEntries.length, 1, `${evt} must have exactly 1 dispatcher entry`);
      assert.ok(
        dispEntries[0].hooks[0].command.includes(path.join('crew-flashmob', 'crew-flashmob', '0.8.11', 'hooks', 'crew-hook-dispatcher.js')),
        `${evt} dispatcher must point to CrewFlashMob cache, not external Crew repo`
      );
    }
    assert.ok(
      settings.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.command.includes('st-rewrite.sh'))),
      'non-Crew user PreToolUse hook must be preserved'
    );
    assert.ok(
      settings.hooks.Stop.some((g) => g.hooks.some((h) => h.command.includes('crew-telemetry-hook.js'))),
      'CrewFlashMob telemetry hook must be preserved'
    );

    // Option A: ONLY the 16 primary /<persona> skills mirrored (NOT *-audit subskills), user custom skill untouched
    const mirroredDirs = fs.readdirSync(path.join(fx.claudeRoot, 'skills')).filter((e) => !e.startsWith('.')).sort();
    assert.deepEqual(mirroredDirs, [...KNOWN_PERSONAS, 'my-custom-skill'].sort());
    assert.equal(fs.existsSync(path.join(fx.claudeRoot, 'skills', 'neckbeard-audit')), false);
    assert.ok(fs.existsSync(path.join(fx.claudeRoot, 'skills', MANAGED_SKILLS_MANIFEST_FILE)));

    // Cached plugins remain 100% intact for on-demand --plugin-dir & Read(skillPath) AND doctor has 0 eager-plugin warnings
    const resolvedDirs = resolvePersonaPluginDirs(fx.env, 'claude', ['neckbeard', 'tinfoil']);
    assert.ok(resolvedDirs.neckbeard && fs.existsSync(path.join(resolvedDirs.neckbeard, 'hooks', 'claude-hooks.json')));
    assert.ok(resolvedDirs.tinfoil && fs.existsSync(path.join(resolvedDirs.tinfoil, 'hooks', 'guard.js')));
    const resolvedSkills = resolvePersonaSkillPaths(fx.env, 'claude', ['neckbeard', 'neckbeard-audit']);
    assert.ok(resolvedSkills.neckbeard && resolvedSkills['neckbeard-audit']);

    const doctor = runDoctor({ env: fx.env, cwd: tmp });
    const eagerWarn = (doctor.warnings || []).filter((w) =>
      w.code === 'CLAUDE_EAGER_PLUGINS_ACTIVE' || w.code === 'CLAUDE_GLOBAL_READONLY_FENCE_ENABLED'
    );
    assert.deepEqual(eagerWarn, [], 'managed mode must eliminate all Claude eager-plugin and global-tinfoil doctor warnings');

    // Cursor: all 64 per-persona adapter hooks pruned, user hook preserved, 1 JIT dispatcher per event, plugin.json hooks stripped
    const cursorHooks = JSON.parse(fs.readFileSync(path.join(fx.cursorRoot, 'hooks.json'), 'utf8'));
    for (const evt of ['sessionStart', 'subagentStart', 'beforeSubmitPrompt', 'preToolUse']) {
      const adapterHooks = cursorHooks.hooks[evt].filter((h) => h.command.includes('cursor-adapter.js'));
      const dispHooks = cursorHooks.hooks[evt].filter((h) => h.command.includes('crew-hook-dispatcher.js'));
      assert.equal(adapterHooks.length, 0, `Cursor ${evt} must have 0 per-persona adapter hooks`);
      assert.equal(dispHooks.length, 1, `Cursor ${evt} must have 1 shared dispatcher hook`);
    }
    assert.ok(
      cursorHooks.hooks.beforeSubmitPrompt.some((h) => h.command === '/usr/local/bin/custom-user-hook.sh'),
      'Cursor non-Crew user hook must be preserved'
    );
    const nbCursorManifest = JSON.parse(
      fs.readFileSync(path.join(fx.cursorRoot, 'plugins', 'neckbeard', '.cursor-plugin', 'plugin.json'), 'utf8')
    );
    assert.equal(nbCursorManifest.hooks, undefined);
    assert.equal(nbCursorManifest.skills, './skills');

    // Gemini: eager contextFileName removed from all 16 persona extensions
    const nbGeminiManifest = JSON.parse(
      fs.readFileSync(path.join(fx.geminiExtRoot, 'neckbeard', 'gemini-extension.json'), 'utf8')
    );
    assert.equal(nbGeminiManifest.contextFileName, undefined);

    // Pi & OpenCode: per-persona hooks moved to *.disabled, user extensions preserved
    assert.equal(fs.existsSync(path.join(fx.piRoot, 'extensions', 'neckbeard.js')), false);
    assert.equal(fs.existsSync(path.join(fx.piRoot, 'extensions.disabled', 'neckbeard.js')), true);
    assert.equal(fs.existsSync(path.join(fx.piRoot, 'extensions', 'custom-user-ext.js')), true);
    assert.equal(fs.existsSync(path.join(fx.openCodeRoot, 'plugins', 'neckbeard.mjs')), false);
    assert.equal(fs.existsSync(path.join(fx.openCodeRoot, 'plugins.disabled', 'neckbeard.mjs')), true);
    assert.equal(fs.existsSync(path.join(fx.openCodeRoot, 'plugins', 'custom-user-plugin.mjs')), true);

    // Full reversibility: switching to standalone restores plugins, removes dispatcher, prunes ONLY managed skills
    const rev = applyManagedPersonasMode({
      env: fx.env,
      home: fx.home,
      claudeRoots: [fx.claudeRoot],
      personaMode: 'standalone',
    });
    assert.equal(rev.personaMode, 'standalone');
    const revSettings = JSON.parse(fs.readFileSync(path.join(fx.claudeRoot, 'settings.json'), 'utf8'));
    for (const id of KNOWN_PERSONAS) {
      assert.equal(revSettings.enabledPlugins[`${id}@${id}`], true);
    }
    assert.equal(
      (revSettings.hooks.UserPromptSubmit || []).some((g) => g.hooks.some((h) => h.command.includes('crew-hook-dispatcher.js'))),
      false
    );
    assert.equal(fs.existsSync(path.join(fx.claudeRoot, 'skills', 'neckbeard')), false);
    assert.equal(fs.existsSync(path.join(fx.claudeRoot, 'skills', 'my-custom-skill', 'SKILL.md')), true);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fx.cursorRoot, 'plugins', 'neckbeard', '.cursor-plugin', 'plugin.json'), 'utf8')).hooks,
      './hooks/cursor-hooks.json'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fx.geminiExtRoot, 'neckbeard', 'gemini-extension.json'), 'utf8')).contextFileName,
      'AGENTS.md'
    );
    assert.equal(fs.existsSync(path.join(fx.piRoot, 'extensions', 'neckbeard.js')), true);
    assert.equal(fs.existsSync(path.join(fx.openCodeRoot, 'plugins', 'neckbeard.mjs')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('managed mode fails closed on symlinked configs and CLI parsers validate persona-mode & persona-commands flags', () => {
  assert.equal(normalizePersonaMode('managed'), 'managed');
  assert.equal(normalizePersonaMode('standalone'), 'standalone');
  assert.throws(() => normalizePersonaMode('bogus', '--persona-mode', { requireValue: true }));
  assert.equal(normalizePersonaCommands('primary'), 'primary');
  assert.equal(normalizePersonaCommands('all'), 'all');
  assert.equal(normalizePersonaCommands('none'), 'none');
  assert.throws(() => normalizePersonaCommands('bogus', '--persona-commands', { requireValue: true }));

  const pOpts = parsePersonasCliArgs(['--optimize-hooks', '--persona-mode=managed', '--persona-commands=primary', '--no-hook-dispatcher']);
  assert.equal(pOpts.mode, 'optimize-hooks');
  assert.equal(pOpts.personaMode, 'managed');
  assert.equal(pOpts.personaCommands, 'primary');
  assert.equal(pOpts.noDispatcher, true);

  const aOpts = parseInstallAllCliArgs(['--optimize-hooks', '--persona-commands=all']);
  assert.equal(aOpts.optimizeHooks, true);
  assert.equal(aOpts.personaCommands, 'all');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-managed-sym-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);
    const evilTarget = path.join(tmp, 'outside.json');
    fs.writeFileSync(evilTarget, '{}\n', 'utf8');
    fs.unlinkSync(path.join(fx.claudeRoot, 'settings.json'));
    fs.symlinkSync(evilTarget, path.join(fx.claudeRoot, 'settings.json'));

    assert.throws(
      () => applyManagedPersonasMode({ env: fx.env, home: fx.home, claudeRoots: [fx.claudeRoot] }),
      /symlink/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installPersonas passes CREW_MANAGED_INSTALL=1 + --no-hooks (when supported) and runs managed post-install pass', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-inst-managed-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);
    const reposDir = path.join(tmp, 'repos');
    const persona = PUBLIC_PERSONAS.find((p) => p.id === 'neckbeard');
    const repoDir = path.join(reposDir, persona.repo);
    fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'crew-persona.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'neckbeard',
        handle: 'NeckBeard',
        version: '0.4.5',
        kind: 'universal',
        squad: 'build',
        installerScript: 'scripts/install-all.js',
        installerTargets: { schemaVersion: 1, flag: '--harness', format: 'csv', harnesses: ['claude'] },
      }),
      'utf8'
    );
    const invLog = path.join(repoDir, 'inv.json');
    fs.writeFileSync(
      path.join(repoDir, 'scripts', 'install-all.js'),
      [
        '#!/usr/bin/env node',
        '// supports --no-hooks --no-pull --antigravity-mode --dry-run --harness',
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(invLog)}, JSON.stringify({ argv: process.argv.slice(2), managed: process.env.CREW_MANAGED_INSTALL }));`,
      ].join('\n'),
      { mode: 0o755 }
    );

    const res = installPersonas({
      env: fx.env,
      home: fx.home,
      reposDir,
      siblingRoot: null,
      personas: ['neckbeard'],
      harnesses: ['claude'],
      autoPull: false,
      linkBin: false,
      includeFlashmob: false,
    });

    assert.equal(res.ok, true);
    assert.equal(res.personaMode, 'managed');
    assert.equal(res.personaCommands, 'primary');
    const logged = JSON.parse(fs.readFileSync(invLog, 'utf8'));
    assert.equal(logged.managed, '1');
    assert.ok(logged.argv.includes('--no-hooks'));

    // Post-install normalization disabled neckbeard globally and wired 1 dispatcher
    const settings = JSON.parse(fs.readFileSync(path.join(fx.claudeRoot, 'settings.json'), 'utf8'));
    assert.equal(settings.enabledPlugins['neckbeard@neckbeard'], false);
    assert.equal(
      settings.hooks.UserPromptSubmit.filter((g) => g.hooks.some((h) => h.command.includes('crew-hook-dispatcher.js'))).length,
      1
    );

    // End-to-end CLI invocation of the dispatcher binary in standby exits 0 with empty stdout
    const cliRes = spawnSync(process.execPath, [DISPATCHER_SCRIPT, '--harness', 'claude', '--event', 'user-prompt-submit'], {
      input: JSON.stringify({ session_id: 'cli-test', prompt: 'hello world', cwd: tmp }),
      env: fx.env,
      encoding: 'utf8',
    });
    assert.equal(cliRes.status, 0);
    assert.equal(cliRes.stdout, '');

    // Dispatcher resolves cached plugin dir safely even when disabled in settings.json
    assert.ok(resolvePersonaPluginDir('neckbeard', 'prompt.js', fx.env, 'claude'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('load-aware backoff skips ambient hydration under high load, never skips explicit /command or PreToolUse, and records hook telemetry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-disp-backoff-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);
    const env = { ...fx.env, CREW_CONFIG_DIR: path.join(tmp, 'crew-cfg'), CREW_ENABLED: '1' };

    // Verify internal deadlines are strictly well below the 30s backstop timeout
    assert.ok(DEFAULT_CHILD_TIMEOUT_MS <= 3000);
    assert.ok(DEFAULT_TOTAL_BUDGET_MS <= 5000);
    assert.equal(HOOK_BACKSTOP_TIMEOUT_SEC, 30);

    // 1. Ambient prompt under high load (loadRatio=2.5 > 1.25) backs off immediately with 0 child spawns
    let calls = 0;
    const spyRunner = () => {
      calls += 1;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    };
    const backedOff = dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-load', prompt: 'ordinary prompt during busy audit', cwd: tmp }),
      { env, harness: 'claude', loadRatio: 2.5, runPersonaHook: spyRunner }
    );
    assert.equal(backedOff.backedOffUnderLoad, true);
    assert.equal(calls, 0);
    assert.equal(backedOff.exitCode, 0);

    // 2. Explicit `/neckbeard` command STILL dispatches even under high load
    const explicit = dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-load', prompt: '/neckbeard review', cwd: tmp }),
      { env, harness: 'claude', loadRatio: 2.5 }
    );
    assert.equal(explicit.backedOffUnderLoad, false);
    assert.deepEqual(explicit.dispatched, ['neckbeard']);

    // 3. PreToolUse security guard NEVER backs off under high load
    const guardRes = dispatchEvent(
      'pre-tool-use',
      JSON.stringify({ session_id: 's-load', tool_name: 'Write', tool_input: { file_path: 'a.js' } }),
      { env: { ...env, CREW_ACTIVE_PERSONA: 'tinfoil' }, harness: 'claude', loadRatio: 2.5 }
    );
    assert.equal(guardRes.backedOffUnderLoad, false);
    assert.equal(guardRes.blockedBy, 'tinfoil');

    // 4. Slow/timed-out hook records named persona into hook-events.jsonl and surfaces in summarizeTelemetry().hookHealth
    const slowPrompt = path.join(fx.claudeRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.5.0', 'hooks', 'prompt.js');
    fs.writeFileSync(slowPrompt, 'setTimeout(() => {}, 10000);\n', 'utf8');
    dispatchEvent(
      'user-prompt-submit',
      JSON.stringify({ session_id: 's-slow-tel', prompt: '/measureup status', cwd: tmp }),
      { env, harness: 'claude', childTimeoutMs: 250, totalBudgetMs: 500, loadRatio: 0.2 }
    );

    const logPath = getHookTelemetryPath(env);
    assert.ok(fs.existsSync(logPath), 'hook-events.jsonl must be written');

    const hookHealth = summarizeHookTelemetry({ env });
    assert.ok(hookHealth && hookHealth.totalEvents >= 3);
    assert.ok(hookHealth.backoffCount >= 1);
    assert.ok(hookHealth.timeoutCount >= 1);
    assert.equal(hookHealth.byPersona[0].personaId, 'measureup', 'timed-out persona must rank first by name');
    assert.equal(hookHealth.byPersona[0].timeouts, 1);

    const telSummary = summarizeTelemetry({
      dbPath: path.join(tmp, 'wave-telemetry.sqlite'),
      env,
      cwd: tmp,
    });
    assert.ok(telSummary.hookHealth);
    assert.equal(telSummary.hookHealth.byPersona[0].personaId, 'measureup');

    // 5. Doctor warns with exact one-line fix before managed mode, and reports jitDispatcherWired after
    const rawSettingsBefore = JSON.parse(fs.readFileSync(path.join(fx.claudeRoot, 'settings.json'), 'utf8'));
    delete rawSettingsBefore.hooks.UserPromptSubmit;
    fs.writeFileSync(path.join(fx.claudeRoot, 'settings.json'), JSON.stringify(rawSettingsBefore, null, 2), 'utf8');

    const docBefore = runDoctor({ env: fx.env, cwd: tmp });
    const eagerWarn = (docBefore.warnings || []).find((w) => w.code === 'CLAUDE_EAGER_PLUGINS_ACTIVE');
    assert.ok(eagerWarn && eagerWarn.message.includes('--optimize-hooks'), 'doctor must print --optimize-hooks fix');
    assert.equal(docBefore.claudeStandby.jitDispatcherWired, false);

    applyManagedPersonasMode({ env: fx.env, home: fx.home, claudeRoots: [fx.claudeRoot] });
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(fx.claudeRoot, 'settings.json'), 'utf8'));
    assert.equal(settingsAfter.hooks.UserPromptSubmit[0].hooks[0].timeout, 30);
    const cursorAfter = JSON.parse(fs.readFileSync(path.join(fx.cursorRoot, 'hooks.json'), 'utf8'));
    assert.equal(cursorAfter.hooks.beforeSubmitPrompt.find((h) => h.command.includes('crew-hook-dispatcher.js')).timeout, 30);

    const docAfter = runDoctor({ env: fx.env, cwd: tmp });
    assert.equal(docAfter.claudeStandby.jitDispatcherWired, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CI LOAD REGRESSION GATE: 16 concurrent JIT dispatcher invocations under 8 busy CPU workers each finish <2s and burst <5s', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-disp-stress-'));
  const workers = [];
  try {
    const fx = buildFullMultiHarnessFixture(tmp);
    const env = { ...fx.env, CREW_CONFIG_DIR: path.join(tmp, 'crew-cfg'), CREW_HOOK_TELEMETRY: '0' };

    // Spin up 8 synthetic CPU-busy workers simulating an active 8-subagent flashmob audit
    const busyCode = 'let x = 0; const end = Date.now() + 8000; while (Date.now() < end) { x = (x + 1) | 0; }';
    for (let i = 0; i < 8; i += 1) {
      workers.push(new Worker(busyCode, { eval: true }));
    }

    const runOne = (idx) =>
      new Promise((resolve, reject) => {
        const t0 = Date.now();
        const child = spawn(
          process.execPath,
          [DISPATCHER_SCRIPT, '--harness', 'claude', '--event', 'user-prompt-submit'],
          { env, stdio: ['pipe', 'pipe', 'pipe'] }
        );
        let stdout = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => { stdout += c; });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ idx, code, stdout, elapsedMs: Date.now() - t0 });
        });
        child.stdin.end(JSON.stringify({ session_id: `stress-${idx}`, prompt: `ordinary audit turn ${idx}`, cwd: tmp }));
      });

    const burstStart = Date.now();
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => runOne(i)));
    const burstMs = Date.now() - burstStart;

    for (const r of results) {
      assert.equal(r.code, 0, `invocation ${r.idx} exited with ${r.code}`);
      assert.equal(r.stdout, '', `standby invocation ${r.idx} emitted unexpected stdout`);
      assert.ok(r.elapsedMs < 2000, `invocation ${r.idx} took ${r.elapsedMs}ms under 8-worker CPU load (budget < 2000ms)`);
    }
    assert.ok(burstMs < 5000, `16 concurrent invocations took ${burstMs}ms under 8-worker CPU load (budget < 5000ms)`);
  } finally {
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('field auto-recovery: plain syncAllHarnesses() (install-all / auto-update) automatically fixes 16-persona installs and stale dispatcher paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-field-recovery-'));
  try {
    const fx = buildFullMultiHarnessFixture(tmp);
    const res = syncAllHarnesses({
      env: fx.env,
      harnesses: ['claude', 'cursor', 'gemini', 'pi', 'opencode'],
      autoPull: false,
      linkBin: false,
      skipDashboard: true,
      noResourceLimits: true,
    });
    assert.ok(res.managedHooks, 'syncAllHarnesses must auto-trigger managed recovery when >=2 personas or stale dispatcher exist');
    assert.equal(res.managedHooks.autoRecovered, true);
    assert.ok(res.managedHooks.recoveryReasons.length >= 2);

    const settings = JSON.parse(fs.readFileSync(path.join(fx.claudeRoot, 'settings.json'), 'utf8'));
    for (const id of KNOWN_PERSONAS) {
      assert.equal(settings.enabledPlugins[`${id}@${id}`], false, `field recovery must disable ${id} globally`);
    }
    const dispCmd = settings.hooks.UserPromptSubmit[0].hooks[0].command;
    assert.ok(dispCmd.includes(path.join('crew-flashmob', 'crew-flashmob', res.version, 'hooks', 'crew-hook-dispatcher.js')));
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].timeout, 30);

    const cursorHooks = JSON.parse(fs.readFileSync(path.join(fx.cursorRoot, 'hooks.json'), 'utf8'));
    assert.equal(
      cursorHooks.hooks.beforeSubmitPrompt.filter((h) => h.command.includes('cursor-adapter.js')).length,
      0
    );
    assert.equal(
      cursorHooks.hooks.beforeSubmitPrompt.filter((h) => h.command.includes('crew-hook-dispatcher.js')).length,
      1
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
