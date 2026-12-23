'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  CLAUDE_DEFAULT_IMPORT_LINE,
  syncClaudeStandbyDiscoveryBridge,
  resolvePersonaPluginDirs,
  resolvePersonaSkillPaths,
  runDoctor,
  MAX_DOCTOR_OUTPUT_BYTES,
} = require('../lib/crew-infra');
const { syncAllHarnesses } = require('../scripts/install-all');
const { installPersonas } = require('../scripts/install-personas');
const { resolvePersonaPluginDir } = require('../hooks/crew-hook-dispatcher');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function seedCachedPersona(claudeRoot, personaId, version = '1.0.0') {
  const dir = path.join(claudeRoot, 'plugins', 'cache', personaId, personaId, version);
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'skills', personaId), { recursive: true });
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: personaId, version }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'skills', personaId, 'SKILL.md'),
    `---\nname: ${personaId}\ndescription: Test ${personaId}\ndisable-model-invocation: true\n---\n# ${personaId}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'hooks', 'prompt.js'), "'use strict';\n", 'utf8');
  return dir;
}

test('1. syncClaudeStandbyDiscoveryBridge links @~/.claude/CLAUDE.md and deduplicates bridge tokens on secondary profiles', () => {
  const tmp = makeTempDir('cfm-claude-bridge-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const secondaryRoot = path.join(tmp, '.claude-fyc');
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(secondaryRoot, { recursive: true });

    // Primary profile has user instructions + Crew bridge
    fs.writeFileSync(path.join(defaultRoot, 'CLAUDE.md'), '## Global User Rule\nKeep it concise.\n', 'utf8');
    const primarySync = syncClaudeStandbyDiscoveryBridge(defaultRoot, tmp);
    assert.equal(primarySync.changed, true);
    const primaryText = fs.readFileSync(path.join(defaultRoot, 'CLAUDE.md'), 'utf8');
    assert.ok(primaryText.includes(CLAUDE_BRIDGE_START));
    assert.ok(primaryText.includes('$CLAUDE_CONFIG_DIR/plugins/cache'));

    // Secondary profile initially has an old duplicate bridge + profile-specific note
    fs.writeFileSync(
      path.join(secondaryRoot, 'CLAUDE.md'),
      `Profile note.\n\n${CLAUDE_BRIDGE_START}\nold bridge\n${CLAUDE_BRIDGE_END}\n`,
      'utf8'
    );
    const secSync = syncClaudeStandbyDiscoveryBridge(secondaryRoot, tmp, {
      defaultClaudeRoot: defaultRoot,
      env: {},
    });
    assert.equal(secSync.changed, true);
    assert.equal(secSync.inheritedDefaultClaudeMd, true);
    assert.equal(secSync.deduplicatedBridge, true);

    const secText = fs.readFileSync(path.join(secondaryRoot, 'CLAUDE.md'), 'utf8');
    assert.ok(secText.startsWith(`${CLAUDE_DEFAULT_IMPORT_LINE}\n`));
    assert.ok(secText.includes('Profile note.'));
    assert.equal(secText.includes(CLAUDE_BRIDGE_START), false, 'duplicate Crew bridge must be stripped to avoid double token burn');

    // Second run is strictly idempotent
    const secSync2 = syncClaudeStandbyDiscoveryBridge(secondaryRoot, tmp, {
      defaultClaudeRoot: defaultRoot,
      env: {},
    });
    assert.equal(secSync2.changed, false);

    // Explicit opt-out via CREW_CLAUDE_NO_IMPORT=1 preserves self-contained bridge without @import
    const isolatedRoot = path.join(tmp, '.claude-iso');
    fs.mkdirSync(isolatedRoot, { recursive: true });
    const isoSync = syncClaudeStandbyDiscoveryBridge(isolatedRoot, tmp, {
      defaultClaudeRoot: defaultRoot,
      env: { CREW_CLAUDE_NO_IMPORT: '1' },
    });
    assert.equal(isoSync.inheritedDefaultClaudeMd, false);
    assert.equal(isoSync.deduplicatedBridge, false);
    const isoText = fs.readFileSync(path.join(isolatedRoot, 'CLAUDE.md'), 'utf8');
    assert.equal(isoText.includes(CLAUDE_DEFAULT_IMPORT_LINE), false);
    assert.ok(isoText.includes(CLAUDE_BRIDGE_START));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. syncAllHarnesses syncs multi-profile Claude roots with zero duplicate bridge blocks', () => {
  const tmp = makeTempDir('cfm-install-multi-claude-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const fycRoot = path.join(tmp, '.claude-fyc');
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(fycRoot, { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(defaultRoot, 'CLAUDE.md'), '## User Rule\nPrefer clarity.\n', 'utf8');
    fs.writeFileSync(
      path.join(fycRoot, 'CLAUDE.md'),
      `${CLAUDE_BRIDGE_START}\nstale copy\n${CLAUDE_BRIDGE_END}\n`,
      'utf8'
    );

    const res = syncAllHarnesses({
      home: tmp,
      env: { HOME: tmp, CREW_CONFIG_DIR: path.join(tmp, '.config', 'crew') },
      harnesses: ['claude'],
      linkBin: false,
      noStatusBar: true,
    });
    const claudeRes = res.results.find((r) => r.id === 'claude');
    assert.ok(claudeRes && claudeRes.detected);

    const primaryMd = fs.readFileSync(path.join(defaultRoot, 'CLAUDE.md'), 'utf8');
    const fycMd = fs.readFileSync(path.join(fycRoot, 'CLAUDE.md'), 'utf8');
    assert.ok(primaryMd.includes('## User Rule'));
    assert.ok(primaryMd.includes(CLAUDE_BRIDGE_START));
    assert.equal(fycMd.trim(), CLAUDE_DEFAULT_IMPORT_LINE);
    assert.equal(fycMd.includes(CLAUDE_BRIDGE_START), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. resolvePersonaPluginDirs, resolvePersonaSkillPaths & crew-hook-dispatcher fall back safely from CLAUDE_CONFIG_DIR to ~/.claude', () => {
  const tmp = makeTempDir('cfm-claude-fallback-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const secondaryRoot = path.join(tmp, '.claude-iquint');
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(secondaryRoot, { recursive: true });

    const defaultNbDir = seedCachedPersona(defaultRoot, 'neckbeard', '2.0.0');
    const secElDir = seedCachedPersona(secondaryRoot, 'edgelord', '1.5.0');
    seedCachedPersona(defaultRoot, 'edgelord', '1.0.0');

    const env = { HOME: tmp, CLAUDE_CONFIG_DIR: secondaryRoot };

    // Plugin dirs: secondaryRoot wins when present, falls back to ~/.claude when absent
    const pluginDirs = resolvePersonaPluginDirs(env, 'claude', ['neckbeard', 'edgelord'], {
      includeRepoRootFallback: false,
    });
    assert.equal(pluginDirs.edgelord, secElDir, 'secondary profile takes priority when installed locally');
    assert.equal(pluginDirs.neckbeard, defaultNbDir, 'missing persona falls back cleanly to ~/.claude');

    // Skill paths: same precedence & fallback
    const skillPaths = resolvePersonaSkillPaths(env, 'claude', ['neckbeard', 'edgelord'], {
      includeRepoRootFallback: false,
    });
    assert.equal(skillPaths.edgelord, path.join(secElDir, 'skills', 'edgelord', 'SKILL.md'));
    assert.equal(skillPaths.neckbeard, path.join(defaultNbDir, 'skills', 'neckbeard', 'SKILL.md'));

    // JIT hook dispatcher: resolves hooks from secondaryRoot first, falls back to ~/.claude
    assert.equal(resolvePersonaPluginDir('edgelord', 'prompt.js', env, 'claude'), secElDir);
    assert.equal(resolvePersonaPluginDir('neckbeard', 'prompt.js', env, 'claude'), defaultNbDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. installPersonas fans out --harness claude across all discovered secondary Claude profiles', () => {
  const tmp = makeTempDir('cfm-personas-multiclaude-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const fycRoot = path.join(tmp, '.claude-fyc');
    const iquintRoot = path.join(tmp, '.claude-iquint');
    for (const r of [defaultRoot, fycRoot, iquintRoot]) {
      fs.mkdirSync(r, { recursive: true });
      fs.writeFileSync(path.join(r, 'settings.json'), '{}\n', 'utf8');
    }

    const reposDir = path.join(tmp, 'repos');
    const nbRepo = path.join(reposDir, 'NeckBeard');
    fs.mkdirSync(path.join(nbRepo, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(nbRepo, 'crew-persona.json'),
      JSON.stringify({
        id: 'neckbeard',
        version: '1.2.3',
        installerTargets: { flag: '--harness', harnesses: ['claude', 'codex'] },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(nbRepo, 'scripts', 'install-all.js'),
      "// supports --harness --no-pull --no-hooks --dry-run\nconsole.log('ok');\n",
      'utf8'
    );

    const calls = [];
    const out = installPersonas({
      home: tmp,
      env: { HOME: tmp, CREW_CONFIG_DIR: path.join(tmp, '.config', 'crew') },
      reposDir,
      siblingRoot: path.join(tmp, 'no-siblings'),
      personas: ['neckbeard'],
      harnesses: ['claude', 'codex'],
      includeFlashmob: false,
      autoPull: false,
      gitBin: null,
      runProcess: (_bin, argv, childEnv) => {
        calls.push({ argv, claudeConfigDir: childEnv.CLAUDE_CONFIG_DIR || null });
        return { ok: true, status: 0, stdout: 'ok', stderr: '' };
      },
    });

    assert.equal(out.ok, true);
    assert.equal(calls.length, 3, 'primary pass + 2 secondary Claude profiles');
    assert.equal(calls[0].claudeConfigDir, defaultRoot);
    assert.ok(calls[0].argv.includes('claude,codex'));
    assert.equal(calls[1].claudeConfigDir, fycRoot);
    assert.ok(calls[1].argv.includes('claude') && !calls[1].argv.includes('codex'));
    assert.equal(calls[2].claudeConfigDir, iquintRoot);
    assert.ok(calls[2].argv.includes('claude') && !calls[2].argv.includes('codex'));
    assert.ok(out.results[0].installAction.includes('+2 Claude profiles'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. runDoctor diagnoses Claude 2.1.356+ CLAUDE_CONFIG_DIR isolation gaps and clears them once synced', () => {
  const tmp = makeTempDir('cfm-doctor-claude-iso-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const secondaryRoot = path.join(tmp, '.claude-fyc');
    fs.mkdirSync(path.join(defaultRoot, 'rules'), { recursive: true });
    fs.mkdirSync(secondaryRoot, { recursive: true });

    fs.writeFileSync(
      path.join(defaultRoot, 'CLAUDE.md'),
      `## Global Rule\nKeep diffs small.\n\n${CLAUDE_BRIDGE_START}\nbridge\n${CLAUDE_BRIDGE_END}\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(defaultRoot, 'rules', 'global.md'), '# Global Rule\n', 'utf8');
    seedCachedPersona(defaultRoot, 'neckbeard', '1.0.0');

    // Misconfigured secondary profile: no @~/.claude/CLAUDE.md, no rules, missing neckbeard
    fs.writeFileSync(path.join(secondaryRoot, 'CLAUDE.md'), `${CLAUDE_BRIDGE_START}\nbridge\n${CLAUDE_BRIDGE_END}\n`, 'utf8');

    const report1 = runDoctor({
      cwd: tmp,
      homeDir: tmp,
      env: { HOME: tmp, CLAUDE_CONFIG_DIR: secondaryRoot, CREW_CONFIG_DIR: path.join(tmp, '.config', 'crew') },
      crewConfigDir: path.join(tmp, '.config', 'crew'),
      spawnFn: () => ({ status: 1, stdout: '', stderr: '' }),
    });
    assert.ok(Buffer.byteLength(JSON.stringify(report1), 'utf8') <= MAX_DOCTOR_OUTPUT_BYTES);
    const codes1 = new Set((report1.warnings || []).map((w) => w.code));
    assert.ok(codes1.has('CLAUDE_CONFIG_DIR_CLAUDE_MD_ISOLATED'));
    assert.ok(codes1.has('CLAUDE_CONFIG_DIR_RULES_ISOLATED'));
    assert.ok(codes1.has('CLAUDE_PROFILE_MISSING_PERSONAS'));

    // Duplicate bridge detection if user manually added @~/.claude/CLAUDE.md without stripping bridge
    fs.writeFileSync(
      path.join(secondaryRoot, 'CLAUDE.md'),
      `${CLAUDE_DEFAULT_IMPORT_LINE}\n\n${CLAUDE_BRIDGE_START}\ndup\n${CLAUDE_BRIDGE_END}\n`,
      'utf8'
    );
    const reportDup = runDoctor({
      cwd: tmp,
      homeDir: tmp,
      env: { HOME: tmp, CLAUDE_CONFIG_DIR: secondaryRoot, CREW_CONFIG_DIR: path.join(tmp, '.config', 'crew') },
      crewConfigDir: path.join(tmp, '.config', 'crew'),
      spawnFn: () => ({ status: 1, stdout: '', stderr: '' }),
    });
    assert.ok((reportDup.warnings || []).some((w) => w.code === 'CLAUDE_DUPLICATE_STANDBY_BRIDGE'));

    // Fix everything: sync bridge (deduplicates), copy rule, cache persona
    syncClaudeStandbyDiscoveryBridge(secondaryRoot, tmp, { defaultClaudeRoot: defaultRoot, env: {} });
    fs.mkdirSync(path.join(secondaryRoot, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(secondaryRoot, 'rules', 'global.md'), '# Global Rule\n', 'utf8');
    seedCachedPersona(secondaryRoot, 'neckbeard', '1.0.0');

    const reportClean = runDoctor({
      cwd: tmp,
      homeDir: tmp,
      env: { HOME: tmp, CLAUDE_CONFIG_DIR: secondaryRoot, CREW_CONFIG_DIR: path.join(tmp, '.config', 'crew') },
      crewConfigDir: path.join(tmp, '.config', 'crew'),
      spawnFn: () => ({ status: 1, stdout: '', stderr: '' }),
    });
    const cleanCodes = new Set((reportClean.warnings || []).map((w) => w.code));
    assert.equal(cleanCodes.has('CLAUDE_CONFIG_DIR_CLAUDE_MD_ISOLATED'), false);
    assert.equal(cleanCodes.has('CLAUDE_DUPLICATE_STANDBY_BRIDGE'), false);
    assert.equal(cleanCodes.has('CLAUDE_CONFIG_DIR_RULES_ISOLATED'), false);
    assert.equal(cleanCodes.has('CLAUDE_PROFILE_MISSING_PERSONAS'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
