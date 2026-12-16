'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const INSTALL_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'install-all.js');
const REPO_PERSONA_PATH = path.resolve(__dirname, '..', 'crew-persona.json');

const {
  PLUGIN_ID,
  VALID_CLAUDE_MARKETPLACE_SOURCES,
  SKILL_SLUGS,
  HARNESS_LABELS,
  MAX_CONFIG_BYTES,
  ConfigFormatError,
  assertValidClaudeMarketplaceSource,
  validateCodexTomlSanity,
  mergeGrokEnabledPluginsToml,
  parseCliArgs,
  formatUsage,
  formatSyncReport,
  syncAllHarnesses,
  AGY_BRIDGE_START,
  AGY_BRIDGE_END,
  buildAntigravityDiscoveryBridgeBody,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityDiscoveryBridge,
  syncAntigravityGlobalRule,
  bundleItemsForHarness,
  assertNoAncestorSymlinks,
  copyHarnessBundle,
  syncStandaloneSkillsDir,
  pruneDuplicateStandaloneSkills,
  findBinaryOnPath,
  maybeAutoPullRepo,
  scrubChildEnv,
  shellSingleQuote,
  formatWindowsCmdShim,
  isEphemeralTempPath,
  resolveStandaloneCliDir,
  installLocalBinShims,
  detectIsolatedHomeWarning,
  loadAndValidatePersonaManifest,
  registerCrewPresence,
} = require('../scripts/install-all');
const { STANDALONE_CLI_BUNDLE_ITEMS } = require('../lib/harness');

test('parseCliArgs handles --antigravity-mode, --mirror-skills, --harness/--harnesses, and fails closed on invalid values', () => {
  assert.equal(parseCliArgs(['--antigravity-skills']).antigravityMode, 'skills');
  assert.equal(parseCliArgs(['--antigravity-agents']).antigravityMode, 'agents');
  assert.equal(parseCliArgs(['--antigravity-mode=agents']).antigravityMode, 'agents');
  assert.equal(parseCliArgs(['--mirror-skills']).mirrorSkills, true);
  assert.deepEqual(parseCliArgs(['--harness', 'claude,antigravity,copilot,pi,opencode']).harnesses, [
    'claude',
    'antigravity',
    'copilot',
    'pi',
    'opencode',
  ]);
  assert.deepEqual(parseCliArgs(['--harness=claude,codex', '--harnesses', 'grok', '--harnesses=gemini,cursor,claude']).harnesses, [
    'claude',
    'codex',
    'grok',
    'gemini',
    'cursor',
  ]);
  assert.throws(() => parseCliArgs(['--antigravity-mode=']), /Invalid --antigravity-mode/);
  assert.throws(() => parseCliArgs(['--antigravity-mode=bogus']), /Invalid --antigravity-mode/);
  assert.throws(() => parseCliArgs(['--harness']), /Missing value for --harness/);
  assert.throws(() => parseCliArgs(['--harness=']), /Empty value for --harness/);
  assert.throws(() => parseCliArgs(['--harnesses=']), /Empty value for --harnesses/);
  assert.throws(() => parseCliArgs(['--harness', '   ']), /Empty value for --harness/);
  assert.throws(() => parseCliArgs(['--harness', ' , ']), /Empty harness entry/);
  assert.throws(() => parseCliArgs(['--harness', 'claude,']), /Empty harness entry/);
  assert.throws(() => parseCliArgs(['--harness', 'bogus']), /Unsupported harness/);
  assert.throws(() => parseCliArgs(['--harnesses=bogus']), /Unsupported harness/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown installer option/);

  // --help documents --harness and all 9 harness labels exist without undefined
  const usage = formatUsage();
  assert.match(usage, /--harness <id\[,id\.\.\.\]>/);
  for (const id of ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor']) {
    assert.ok(typeof HARNESS_LABELS[id] === 'string' && HARNESS_LABELS[id].length > 0, `missing label for ${id}`);
  }
});

test('syncAllHarnesses deploys harness-tailored bundles, prunes duplicate standalone skills, and supports all 9 harnesses', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n', 'utf8');
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '<!-- existing -->\nKeepClaude\n', 'utf8');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '', 'utf8');
  fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'GEMINI.md'), '<!-- existing -->\nKeep\n', 'utf8');
  fs.mkdirSync(path.join(home, '.gemini', 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grok', 'config.toml'), '[plugins]\nenabled = ["neckbeard"]\n', 'utf8');
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(home, '.copilot'), { recursive: true });
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });

  // Seed stale duplicate standalone skills in Claude/Codex/Grok/Cursor to verify automatic pruning
  for (const dir of [
    path.join(home, '.claude', 'skills', 'crew'),
    path.join(home, '.codex', 'skills', 'crew-flashmob'),
    path.join(home, '.grok', 'skills', 'crew-mob'),
    path.join(home, '.cursor', 'skills', 'crew-plan'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'stale\n', 'utf8');
  }

  const env = { HOME: home, USERPROFILE: home, PATH: '' };

  // Dry run must write nothing
  const dry = syncAllHarnesses({ env, dryRun: true, autoPull: false });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.antigravityMode, 'skills');
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', PLUGIN_ID)), false);

  // Real sync in default skills-only & plugin-only (no duplicate mirrors) mode
  const res = syncAllHarnesses({ env, autoPull: false });
  assert.equal(res.antigravityMode, 'skills');
  assert.equal(res.mirrorSkills, false);
  assert.equal(res.cliBin.installed, true);

  const claudeCache = path.join(home, '.claude', 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID, res.version);
  const codexCache = path.join(home, '.codex', 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID, res.version);
  const grokPlugin = path.join(home, '.grok', 'installed-plugins', `${PLUGIN_ID}-local`);
  const agyDir = path.join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);

  // Harness-tailored manifests (no cross-harness manifest pollution)
  assert.equal(fs.existsSync(path.join(claudeCache, '.claude-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(claudeCache, '.codex-plugin')), false);
  assert.equal(fs.existsSync(path.join(claudeCache, '.grok-plugin')), false);
  assert.equal(fs.existsSync(path.join(claudeCache, 'rules')), false);
  assert.equal(fs.existsSync(path.join(claudeCache, 'skills', 'crew', 'agents', 'openai.yaml')), false);

  assert.equal(fs.existsSync(path.join(codexCache, '.codex-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(codexCache, '.claude-plugin')), false);
  assert.equal(fs.existsSync(path.join(codexCache, 'rules')), false);
  assert.equal(fs.existsSync(path.join(codexCache, 'skills', 'crew', 'agents', 'openai.yaml')), true);

  assert.equal(fs.existsSync(path.join(grokPlugin, '.grok-plugin', 'marketplace.json')), true);
  assert.equal(fs.existsSync(path.join(grokPlugin, 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(grokPlugin, '.claude-plugin')), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, 'rules')), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, 'skills', 'crew', 'agents', 'openai.yaml')), false);

  // Antigravity: skills + rules/AGENTS.md bridge present, zero agents/, zero openai.yaml, GEMINI.md fenced block preserved
  assert.equal(fs.existsSync(path.join(agyDir, 'agents')), false);
  assert.equal(fs.existsSync(path.join(agyDir, 'skills', 'crew', 'agents', 'openai.yaml')), false);
  const agyBridgeSkillsPath = path.join(agyDir, 'rules', 'AGENTS.md');
  assert.equal(fs.existsSync(agyBridgeSkillsPath), true);
  const agyBridgeSkills = fs.readFileSync(agyBridgeSkillsPath, 'utf8');
  assert.ok(agyBridgeSkills.includes(AGY_BRIDGE_START));
  assert.ok(agyBridgeSkills.includes(AGY_BRIDGE_END));
  assert.ok(agyBridgeSkills.includes('disable-model-invocation: true'));
  assert.ok(agyBridgeSkills.includes('~/.gemini/config/plugins/<role>/skills/'));
  assert.ok(agyBridgeSkills.includes('define_subagent'));
  for (const slug of SKILL_SLUGS) {
    assert.equal(fs.existsSync(path.join(agyDir, 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(claudeCache, 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(codexCache, 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(grokPlugin, 'skills', slug, 'SKILL.md')), true);
    // Standalone duplicates must be absent / pruned by default
    assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', slug)), false);
    assert.equal(fs.existsSync(path.join(home, '.codex', 'skills', slug)), false);
    assert.equal(fs.existsSync(path.join(home, '.grok', 'skills', slug)), false);
    assert.equal(fs.existsSync(path.join(home, '.cursor', 'skills', slug)), false);
    // Skills-only harnesses (Pi & OpenCode) receive skills without openai.yaml
    assert.equal(fs.existsSync(path.join(home, '.pi', 'agent', 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'skills', slug, 'SKILL.md')), true);
  }
  assert.equal(fs.existsSync(path.join(home, '.copilot', 'plugins', PLUGIN_ID, '.github', 'plugin', 'plugin.json')), true);

  const gmdSkills = fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(gmdSkills.includes('Keep'));
  assert.ok(gmdSkills.includes('<!-- crew-antigravity-1x:start -->'));
  assert.ok(gmdSkills.includes('crew-flashmob plan --json'));

  // Claude settings, standby discovery bridge & registry
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`], true);
  const claudeMd = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.ok(claudeMd.includes('KeepClaude'));
  assert.ok(claudeMd.includes('<!-- crew-claude-bridge:start -->'));
  assert.ok(claudeMd.includes('disable-model-invocation: true'));
  assert.ok(claudeMd.includes('never invoke the `Skill` tool'));

  // Codex config.toml uses canonical .git suffix
  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes(`[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]`));
  assert.ok(codexToml.includes('source = "https://github.com/openasocket/CrewFlashMob.git"'));

  // Grok config.toml preserved neckbeard + added crew-flashmob
  const grokToml = fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8');
  assert.ok(grokToml.includes('"neckbeard"'));
  assert.ok(grokToml.includes(`"${PLUGIN_ID}"`));

  // CLI shims use single-quoted safe path
  const shimBody = fs.readFileSync(path.join(home, '.local', 'bin', 'crew-flashmob'), 'utf8');
  assert.match(shimBody, /exec node '[^']+crew-flashmob\.js' "\$@"/);

  // Reversible flip to agents mode removes GEMINI.md block cleanly and drops ONLY the 1x define_subagent line in rules/AGENTS.md
  const resAgents = syncAllHarnesses({ env, autoPull: false, harnesses: ['antigravity'], antigravityMode: 'agents' });
  assert.equal(resAgents.antigravityMode, 'agents');
  const gmdAgents = fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(gmdAgents.includes('Keep'));
  assert.equal(gmdAgents.includes('crew-antigravity-1x'), false);
  const agyBridgeAgents = fs.readFileSync(agyBridgeSkillsPath, 'utf8');
  assert.ok(agyBridgeAgents.includes(AGY_BRIDGE_START));
  assert.ok(agyBridgeAgents.includes(AGY_BRIDGE_END));
  assert.ok(agyBridgeAgents.includes('disable-model-invocation: true'));
  assert.ok(agyBridgeAgents.includes('~/.gemini/config/plugins/<role>/skills/'));
  assert.equal(agyBridgeAgents.includes('define_subagent'), false);

  // Formatted report displays proper labels for every harness (never "undefined (cursor)")
  const formatted = formatSyncReport(res);
  assert.equal(formatted.includes('undefined'), false);
  assert.ok(formatted.includes('Cursor'));
  assert.ok(formatted.includes('GitHub Copilot CLI'));
  assert.ok(formatted.includes('OpenCode'));
});

test('CLI --harness claude targets ONLY claude, rejects --harness bogus, and strips installerTargets from drop-in registry JSON', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-selective-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const crewConfigDir = path.join(home, 'crew-config');
  // Seed ALL 9 harness roots on disk so every harness would be detected if not filtered
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n', 'utf8');
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '<!-- existing -->\nKeepClaude\n', 'utf8');

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '# codex sentinel\n', 'utf8');
  fs.mkdirSync(path.join(home, '.codex', 'skills', 'crew'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'skills', 'crew', 'SKILL.md'), 'keep-untouched\n', 'utf8');

  fs.mkdirSync(path.join(home, '.copilot'), { recursive: true });
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grok', 'config.toml'), '# grok sentinel\n', 'utf8');
  fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'sentinel-gemini\n', 'utf8');
  fs.mkdirSync(path.join(home, '.gemini', 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });

  const isolatedEnv = {
    HOME: home,
    USERPROFILE: home,
    CREW_CONFIG_DIR: crewConfigDir,
    PATH: '',
  };

  // 1. Invalid --harness bogus fails closed (exit 1) without mutating anything
  const bogusRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--harness', 'bogus', '--no-pull', '--no-bin-link'], {
    env: isolatedEnv,
    encoding: 'utf8',
  });
  assert.equal(bogusRes.status, 1);
  assert.match(bogusRes.stderr, /Unsupported harness: bogus/);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json')), false);
  assert.equal(fs.existsSync(path.join(crewConfigDir, 'registry', 'personas', 'flashmob.json')), false);

  // 2. --harness claude targets ONLY claude and leaves all unselected harnesses untouched
  const claudeRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--harness', 'claude', '--no-pull', '--no-bin-link', '--json'], {
    env: isolatedEnv,
    encoding: 'utf8',
  });
  assert.equal(claudeRes.status, 0, claudeRes.stderr);
  const report = JSON.parse(claudeRes.stdout);
  assert.deepEqual(report.selectedHarnesses, ['claude']);
  assert.deepEqual(report.results.map((r) => r.id), ['claude']);
  assert.equal(report.results[0].detected, true);

  // Claude WAS synced
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`], true);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID, report.version)), true);

  // All unselected harnesses MUST remain completely untouched
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), '# codex sentinel\n');
  assert.equal(fs.existsSync(path.join(home, '.codex', 'plugins')), false);
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'skills', 'crew', 'SKILL.md'), 'utf8'), 'keep-untouched\n');
  assert.equal(fs.existsSync(path.join(home, '.copilot', 'plugins')), false);
  assert.equal(fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8'), '# grok sentinel\n');
  assert.equal(fs.existsSync(path.join(home, '.grok', 'installed-plugins')), false);
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', PLUGIN_ID)), false);
  assert.equal(fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8'), 'sentinel-gemini\n');
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'extensions', PLUGIN_ID)), false);
  assert.equal(fs.existsSync(path.join(home, '.pi', 'agent', 'skills')), false);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'skills')), false);
  assert.equal(fs.existsSync(path.join(home, '.cursor', 'plugins')), false);

  // 3. Drop-in registry descriptor exists and strips installerTargets for Rust #[serde(deny_unknown_fields)]
  const dropInPath = path.join(crewConfigDir, 'registry', 'personas', 'flashmob.json');
  assert.equal(fs.existsSync(dropInPath), true);
  const dropIn = JSON.parse(fs.readFileSync(dropInPath, 'utf8'));
  assert.equal(dropIn.id, 'flashmob');
  assert.equal(Object.prototype.hasOwnProperty.call(dropIn, 'installerTargets'), false);

  // Repo crew-persona.json retains installerTargets intact
  const repoPersona = JSON.parse(fs.readFileSync(REPO_PERSONA_PATH, 'utf8'));
  assert.ok(repoPersona.installerTargets && repoPersona.installerTargets.schemaVersion === 1);

  // Presence JSONL written cleanly as a single line
  const presenceLines = fs.readFileSync(path.join(crewConfigDir, 'registry', 'presence.jsonl'), 'utf8').trim().split('\n');
  assert.equal(presenceLines.length, 1);
  assert.equal(JSON.parse(presenceLines[0]).id, 'flashmob');
});

test('security hardening: rejects ancestor symlinks, scrubs child env, and safely quotes hostile POSIX shim paths', (t) => {
  const scrubbed = scrubChildEnv({
    PATH: '/usr/bin',
    NODE_OPTIONS: '--require=/tmp/evil.js',
    GIT_SSH_COMMAND: 'touch /tmp/pwned',
    BASH_ENV: '/tmp/evil.sh',
    LD_PRELOAD: '/tmp/evil.so',
  });
  assert.equal(scrubbed.NODE_OPTIONS, undefined);
  assert.equal(scrubbed.GIT_SSH_COMMAND, undefined);
  assert.equal(scrubbed.BASH_ENV, undefined);
  assert.equal(scrubbed.LD_PRELOAD, undefined);
  assert.equal(scrubbed.GIT_TERMINAL_PROMPT, '0');

  assert.equal(shellSingleQuote("/tmp/a'b/$(id)/x.js"), "'/tmp/a'\\''b/$(id)/x.js'");

  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-sym-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const pluginDir = path.join(tmp, 'plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.symlinkSync(outside, path.join(pluginDir, 'agents'));
  assert.throws(() => applyAntigravityPluginMode(pluginDir, 'skills'), /symlink/i);

  const geminiDir = path.join(tmp, '.gemini');
  const targetMd = path.join(outside, 'GEMINI.md');
  fs.writeFileSync(targetMd, 'orig', 'utf8');
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.symlinkSync(targetMd, path.join(geminiDir, 'GEMINI.md'));
  assert.throws(() => syncAntigravityGlobalRule(tmp, 'skills'), /symlink/i);

  // Ancestor symlink inside .cursor/plugins must fail closed
  const symCursor = path.join(tmp, '.cursor');
  fs.symlinkSync(outside, symCursor);
  assert.throws(() => assertNoAncestorSymlinks(path.join(symCursor, 'plugins', PLUGIN_ID), 'Cursor plugin', tmp), /symlink/i);

  // Hostile shim target path containing shell substitution must be single-quoted
  fs.mkdirSync(path.join(tmp, '.local', 'bin'), { recursive: true });
  installLocalBinShims(tmp, { targetScript: "/tmp/$(touch /tmp/pwned)/'crew'.js" });
  const shim = fs.readFileSync(path.join(tmp, '.local', 'bin', 'crew-flashmob'), 'utf8');
  assert.ok(shim.includes("exec node '/tmp/$(touch /tmp/pwned)/'\\''crew'\\''.js' \"$@\""));

  // Symlink at $CREW_CONFIG_DIR/registry/personas/flashmob.json must fail closed
  const crewCfg = path.join(tmp, 'crew-sym');
  const personasDir = path.join(crewCfg, 'registry', 'personas');
  fs.mkdirSync(personasDir, { recursive: true });
  const outsideJson = path.join(outside, 'target.json');
  fs.writeFileSync(outsideJson, '{}\n', 'utf8');
  fs.symlinkSync(outsideJson, path.join(personasDir, 'flashmob.json'));
  assert.throws(
    () => registerCrewPresence({ env: { HOME: tmp, CREW_CONFIG_DIR: crewCfg }, dryRun: false }),
    /symlink/i
  );
});

test('Claude marketplace schema validation & cross-harness ghost flashmob cleanup + multiline Grok TOML', (t) => {
  // 1. Invalid Claude discriminator ('local') must fail closed
  assert.throws(
    () => assertValidClaudeMarketplaceSource({ source: 'local', id: 'flashmob' }),
    /Invalid Claude marketplace source\.source/
  );
  assert.equal(VALID_CLAUDE_MARKETPLACE_SOURCES.has('local'), false);
  assert.equal(VALID_CLAUDE_MARKETPLACE_SOURCES.has('github'), true);
  assert.equal(VALID_CLAUDE_MARKETPLACE_SOURCES.has('directory'), true);

  // 2. Multiline Grok TOML preserves existing plugins and strips orphan 'flashmob'
  const multiToml = '[plugins]\nenabled = [\n  "neckbeard",\n  "hipster",\n  "flashmob",\n]\n';
  const merged = mergeGrokEnabledPluginsToml(multiToml, 'crew-flashmob', { removeNames: ['flashmob'] });
  assert.equal(merged, '[plugins]\nenabled = ["neckbeard", "hipster", "crew-flashmob"]\n');
  assert.throws(
    () => mergeGrokEnabledPluginsToml('[plugins]\nenabled = [\n  "neckbeard"\n', 'crew-flashmob'),
    /unclosed TOML array/i
  );

  // 3. End-to-end sync scrubs broken/orphan 'flashmob' across Claude, Codex, and Grok while keeping peers intact
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-heal-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    `${JSON.stringify({
      enabledPlugins: {
        'neckbeard@neckbeard': true,
        'crew-flashmob@crew-flashmob': true,
        'flashmob@flashmob': true,
      },
      extraKnownMarketplaces: {
        neckbeard: { source: { source: 'github', repo: 'openasocket/NeckBeard' } },
        flashmob: { source: { source: 'local', id: 'flashmob' } },
      },
    }, null, 2)}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(home, '.claude', 'plugins', 'known_marketplaces.json'),
    `${JSON.stringify({
      neckbeard: {
        source: { source: 'github', repo: 'openasocket/NeckBeard' },
        installLocation: path.join(home, '.claude', 'plugins', 'marketplaces', 'neckbeard'),
      },
      flashmob: {
        source: { source: 'local', id: 'flashmob' },
        installLocation: path.join(home, '.claude', 'plugins', 'marketplaces', 'flashmob'),
      },
    }, null, 2)}\n`,
    'utf8'
  );

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    [
      '[marketplaces.neckbeard]',
      'source_type = "git"',
      'source = "https://github.com/openasocket/NeckBeard.git"',
      '',
      '[plugins."neckbeard@neckbeard"]',
      'enabled = true',
      '',
      '[plugins."flashmob@flashmob"]',
      'enabled = true',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.grok', 'config.toml'),
    '[plugins]\nenabled = [\n  "neckbeard",\n  "flashmob",\n]\n',
    'utf8'
  );

  const env = { HOME: home, USERPROFILE: home, CREW_CONFIG_DIR: path.join(home, 'crew-cfg'), PATH: '' };
  syncAllHarnesses({ env, harnesses: ['claude', 'codex', 'grok'], autoPull: false, linkBin: false });

  // Claude: broken 'flashmob' scrubbed, valid 'crew-flashmob' + 'neckbeard' preserved
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(claudeSettings.extraKnownMarketplaces, 'flashmob'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(claudeSettings.enabledPlugins, 'flashmob@flashmob'), false);
  assert.deepEqual(claudeSettings.extraKnownMarketplaces['crew-flashmob'], {
    source: { source: 'github', repo: 'openasocket/CrewFlashMob' },
  });
  assert.equal(claudeSettings.enabledPlugins['crew-flashmob@crew-flashmob'], true);
  assert.equal(claudeSettings.enabledPlugins['neckbeard@neckbeard'], true);
  for (const [mpKey, mpVal] of Object.entries(claudeSettings.extraKnownMarketplaces)) {
    assert.ok(VALID_CLAUDE_MARKETPLACE_SOURCES.has(mpVal.source.source), `invalid source for ${mpKey}`);
  }

  const knownMp = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(knownMp, 'flashmob'), false);
  assert.equal(knownMp['crew-flashmob'].source.source, 'github');
  assert.equal(knownMp.neckbeard.source.source, 'github');

  // Codex: orphan [plugins."flashmob@flashmob"] removed, crew-flashmob & neckbeard intact
  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.equal(codexToml.includes('[plugins."flashmob@flashmob"]'), false);
  assert.ok(codexToml.includes('[plugins."crew-flashmob@crew-flashmob"]'));
  assert.ok(codexToml.includes('[marketplaces.crew-flashmob]'));
  assert.ok(codexToml.includes('[plugins."neckbeard@neckbeard"]'));

  // Grok: orphan 'flashmob' stripped, multiline parsed cleanly, crew-flashmob & neckbeard intact
  const grokToml = fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8');
  assert.equal(grokToml.includes('"flashmob"'), false);
  assert.ok(grokToml.includes('"crew-flashmob"'));
  assert.ok(grokToml.includes('"neckbeard"'));
});

test('nested directory and file symlinks in plugin bundles, standalone skills, caches, and configs fail closed', (t) => {
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-nested-sym-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideKeep = path.join(outsideDir, 'keep.txt');
  fs.writeFileSync(outsideKeep, 'do-not-touch\n', 'utf8');
  const victimFile = path.join(outsideDir, 'victim.txt');
  fs.writeFileSync(victimFile, 'untouched-victim\n', 'utf8');

  const home = path.join(tmp, 'home');
  const crewCfg = path.join(tmp, 'crew-cfg');
  const env = { HOME: home, USERPROFILE: home, CREW_CONFIG_DIR: crewCfg, PATH: '' };
  const pkgVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')).version;

  // 1. Nested directory symlink inside destination plugin bundle (skills/crew -> outside/)
  const claudeCacheSkills = path.join(
    home,
    '.claude',
    'plugins',
    'cache',
    PLUGIN_ID,
    PLUGIN_ID,
    pkgVersion,
    'skills'
  );
  fs.mkdirSync(claudeCacheSkills, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(claudeCacheSkills, 'crew'));
  assert.throws(
    () => syncAllHarnesses({ env, harnesses: ['claude'], autoPull: false, linkBin: false }),
    /symlink/i
  );
  assert.equal(fs.existsSync(path.join(outsideDir, 'SKILL.md')), false);
  assert.equal(fs.readFileSync(outsideKeep, 'utf8'), 'do-not-touch\n');
  assert.deepEqual(
    fs.readdirSync(path.dirname(claudeCacheSkills)).filter((n) => n.endsWith('.tmp')),
    []
  );
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });

  // 2. Nested file symlink inside destination plugin bundle (skills/crew/SKILL.md -> victim.txt)
  const grokCrewSkillDir = path.join(home, '.grok', 'installed-plugins', `${PLUGIN_ID}-local`, 'skills', 'crew');
  fs.mkdirSync(grokCrewSkillDir, { recursive: true });
  fs.symlinkSync(victimFile, path.join(grokCrewSkillDir, 'SKILL.md'));
  assert.throws(
    () => syncAllHarnesses({ env, harnesses: ['grok'], autoPull: false, linkBin: false }),
    /symlink/i
  );
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'untouched-victim\n');
  fs.rmSync(path.join(home, '.grok'), { recursive: true, force: true });

  // 3. Nested directory & file symlinks inside standalone skills dirs (--pi / --opencode / --mirror-skills)
  const piSkillsDir = path.join(home, '.pi', 'agent', 'skills');
  fs.mkdirSync(piSkillsDir, { recursive: true });
  // Sibling non-Crew symlinked skill is allowed, while crew* symlink MUST fail closed
  const userCustomSkillDir = path.join(tmp, 'user-custom-skill');
  fs.mkdirSync(userCustomSkillDir, { recursive: true });
  fs.symlinkSync(userCustomSkillDir, path.join(piSkillsDir, 'my-custom-skill'));
  fs.symlinkSync(outsideDir, path.join(piSkillsDir, 'crew'));
  assert.throws(
    () => syncStandaloneSkillsDir(piSkillsDir, 'Pi skills dir', 'pi', home),
    /symlink/i
  );
  assert.equal(fs.existsSync(path.join(outsideDir, 'SKILL.md')), false);
  fs.unlinkSync(path.join(piSkillsDir, 'crew'));

  fs.mkdirSync(path.join(piSkillsDir, 'crew'), { recursive: true });
  fs.symlinkSync(victimFile, path.join(piSkillsDir, 'crew', 'SKILL.md'));
  assert.throws(
    () => syncStandaloneSkillsDir(piSkillsDir, 'Pi skills dir', 'pi', home),
    /symlink/i
  );
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'untouched-victim\n');
  fs.rmSync(path.join(piSkillsDir, 'crew'), { recursive: true, force: true });

  // Once crew* has no symlinks, syncStandaloneSkillsDir succeeds and preserves sibling symlink
  syncStandaloneSkillsDir(piSkillsDir, 'Pi skills dir', 'pi', home);
  assert.equal(fs.lstatSync(path.join(piSkillsDir, 'my-custom-skill')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(piSkillsDir, 'crew', 'SKILL.md')), true);

  // 4. Nested symlink inside stale version cache directory fails closed before rmSync
  const codexStaleSkill = path.join(home, '.codex', 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID, '0.0.1', 'skills');
  fs.mkdirSync(codexStaleSkill, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(codexStaleSkill, 'crew'));
  assert.throws(
    () => syncAllHarnesses({ env, harnesses: ['codex'], autoPull: false, linkBin: false }),
    /symlink/i
  );
  assert.equal(fs.readFileSync(outsideKeep, 'utf8'), 'do-not-touch\n');
  fs.rmSync(path.join(home, '.codex'), { recursive: true, force: true });

  // 5. Nested symlink inside duplicate standalone skill dir fails closed during prune
  const cursorCrewDir = path.join(home, '.cursor', 'skills', 'crew');
  fs.mkdirSync(cursorCrewDir, { recursive: true });
  fs.symlinkSync(victimFile, path.join(cursorCrewDir, 'SKILL.md'));
  assert.throws(
    () => pruneDuplicateStandaloneSkills(path.join(home, '.cursor', 'skills'), 'Cursor skills dir', home),
    /symlink/i
  );
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'untouched-victim\n');
  fs.rmSync(path.join(home, '.cursor'), { recursive: true, force: true });

  // 6. Symlinked Codex & Grok config.toml fail closed EVEN WHEN content already has crew-flashmob (changed === false)
  const extCodexToml = path.join(outsideDir, 'codex-already-enabled.toml');
  fs.writeFileSync(
    extCodexToml,
    '[marketplaces.crew-flashmob]\nsource_type = "git"\nsource = "https://github.com/openasocket/CrewFlashMob.git"\n\n[plugins."crew-flashmob@crew-flashmob"]\nenabled = true\n',
    'utf8'
  );
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.symlinkSync(extCodexToml, path.join(home, '.codex', 'config.toml'));
  assert.throws(
    () => syncAllHarnesses({ env, harnesses: ['codex'], autoPull: false, linkBin: false }),
    /Refusing symlink/
  );
  fs.rmSync(path.join(home, '.codex'), { recursive: true, force: true });

  const extGrokToml = path.join(outsideDir, 'grok-already-enabled.toml');
  fs.writeFileSync(extGrokToml, '[plugins]\nenabled = ["crew-flashmob"]\n', 'utf8');
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.symlinkSync(extGrokToml, path.join(home, '.grok', 'config.toml'));
  assert.throws(
    () => syncAllHarnesses({ env, harnesses: ['grok'], autoPull: false, linkBin: false }),
    /Refusing symlink/
  );
  fs.rmSync(path.join(home, '.grok'), { recursive: true, force: true });

  // 7. Oversized (>1 MB) config file & non-regular presence.jsonl fail closed
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.grok', 'config.toml'),
    `# ${'x'.repeat(MAX_CONFIG_BYTES + 32)}\n`,
    'utf8'
  );
  assert.throws(
    () => syncAllHarnesses({ env, harnesses: ['grok'], autoPull: false, linkBin: false }),
    /exceeds .* byte limit/
  );
  fs.rmSync(path.join(home, '.grok'), { recursive: true, force: true });

  // Non-regular presence.jsonl (directory) fails closed without hanging or corrupting state
  fs.mkdirSync(path.join(crewCfg, 'registry', 'presence.jsonl'), { recursive: true });
  assert.throws(
    () => registerCrewPresence({ env, dryRun: false }),
    /must be a regular file/
  );
});

test('quote-aware mergeGrokEnabledPluginsToml preserves # and ] inside quotes and rejects malformed TOML without overwriting', (t) => {
  const complexToml = [
    '# Header comment',
    'note = """',
    '[plugins]',
    'enabled = ["decoy"]',
    '"""',
    '',
    '[plugins] # inline section comment',
    'auto_update = false',
    'enabled = [',
    '  "neckbeard", # inline comment with ] and "quotes"',
    '  "foo#bar", "after#hash",',
    '  "plugin]bracket",',
    "  'bar',",
    "  'C:\\literal\\path',",
    '  "escaped\\"quote",',
    '  "uni\\u0023hash\\U0000005D",',
    '  "flashmob",',
    '] # trailing array comment',
    '',
    '[plugins.sub]',
    'flag = true',
    '',
  ].join('\n');

  const merged = mergeGrokEnabledPluginsToml(complexToml, 'crew-flashmob', {
    removeNames: ['flashmob'],
  });

  // Decoy multiline string untouched, inline comment on [plugins] preserved, no double-escaping
  assert.ok(merged.includes('note = """\n[plugins]\nenabled = ["decoy"]\n"""'));
  assert.ok(merged.includes('[plugins] # inline section comment'));
  assert.ok(merged.includes('auto_update = false'));
  assert.ok(merged.includes('[plugins.sub]\nflag = true'));

  const expectedEnabled =
    'enabled = ["neckbeard", "foo#bar", "after#hash", "plugin]bracket", "bar", "C:\\\\literal\\\\path", "escaped\\"quote", "uni#hash]", "crew-flashmob"]';
  assert.ok(merged.includes(expectedEnabled), `Unexpected merged output:\n${merged}`);

  // Idempotent re-merge produces identical TOML (no double-escaping on second pass)
  assert.equal(mergeGrokEnabledPluginsToml(merged, 'crew-flashmob'), merged);

  // Rejects hostile / malformed TOML constructs with ConfigFormatError
  const invalidCases = [
    '[plugins]\nenabled = [\n  "unclosed-array",\n',
    '[plugins]\nenabled = [\n  "unclosed-quote\n]\n',
    "[plugins]\nenabled = [\n  'unclosed-literal\n]\n",
    '[plugins]\nenabled = ["missing" "comma"]\n',
    '[plugins]\nenabled = [bare_token]\n',
    '[plugins]\nenabled = [true]\n',
    '[plugins]\nenabled = [123]\n',
    '[plugins]\nenabled = [["nested"]]\n',
    '[plugins]\nenabled = "not-an-array"\n',
    '[plugins]\nenabled = ["ok"] trailing_garbage\n',
    '[plugins]\nenabled = ["a"]\nenabled = ["b"]\n',
    '[plugins]\nenabled = ["a"]\n[plugins]\nenabled = ["b"]\n',
  ];
  for (const badToml of invalidCases) {
    assert.throws(
      () => mergeGrokEnabledPluginsToml(badToml, 'crew-flashmob'),
      (err) => err instanceof ConfigFormatError,
      `Expected ConfigFormatError for:\n${badToml}`
    );
  }

  // End-to-end: unclosed multiline Grok config.toml fails closed for Grok without overwriting config.toml
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-bad-grok-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  const brokenGrok = '[plugins]\nenabled = [\n  "neckbeard",\n';
  const grokCfgPath = path.join(home, '.grok', 'config.toml');
  fs.writeFileSync(grokCfgPath, brokenGrok, 'utf8');

  const env = { HOME: home, USERPROFILE: home, CREW_CONFIG_DIR: path.join(home, 'crew-cfg'), PATH: '' };
  const report = syncAllHarnesses({ env, harnesses: ['grok'], autoPull: false, linkBin: false });
  assert.equal(report.results.length, 1);
  assert.ok(report.results[0].error);
  assert.match(report.results[0].action, /^error:/);
  assert.match(formatSyncReport(report), /✗ Grok CLI/);
  assert.equal(fs.readFileSync(grokCfgPath, 'utf8'), brokenGrok);
});

test('formatWindowsCmdShim rejects quotes/control chars and escapes %VAR% with DisableDelayedExpansion', () => {
  for (const badTarget of [
    null,
    undefined,
    123,
    '',
    '   ',
    'C:\\Program Files\\evil"quote\\crew-flashmob.js',
    'C:\\Temp\\inject\r\ncalc.exe',
    'C:\\Temp\\inject\ncalc.exe',
    'C:\\Temp\\null\0byte.js',
    'C:\\Temp\\ctrl\x1bchar.js',
    'C:\\Temp\\del\x7fchar.js',
  ]) {
    assert.throws(
      () => formatWindowsCmdShim(badTarget),
      /Unsafe Windows shim/
    );
  }

  const winTarget = ['C:', 'Users', '%USERNAME%', 'AppData', '%TEMP%', 'crew-flashmob.js'].join('\\');
  const winExpected = ['C:', 'Users', '%%USERNAME%%', 'AppData', '%%TEMP%%', 'crew-flashmob.js'].join('\\');
  const shim = formatWindowsCmdShim(winTarget);
  assert.equal(
    shim,
    `@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "${winExpected}" %*\r\n`
  );
});

test('fresh $HOME binary detection creates configs, isolates malformed harness configs, and trims env overrides', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-fresh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeBin = path.join(tmp, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const isWin = process.platform === 'win32';
  for (const tool of ['claude', 'codex', 'grok']) {
    const binFile = path.join(fakeBin, isWin ? `${tool}.cmd` : tool);
    fs.writeFileSync(binFile, isWin ? '@echo off\r\n' : '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });
    if (!isWin) fs.chmodSync(binFile, 0o755);
  }

  // 1. Fresh $HOME with ONLY claude, codex, grok binaries on PATH creates settings.json and both config.toml files
  const freshHome = path.join(tmp, 'fresh-home');
  fs.mkdirSync(path.join(freshHome, '.local', 'bin'), { recursive: true });
  const freshCrewCfg = path.join(tmp, 'fresh-crew-cfg');
  const freshEnv = {
    HOME: freshHome,
    USERPROFILE: freshHome,
    CREW_CONFIG_DIR: freshCrewCfg,
    CLAUDE_CONFIG_DIR: '   ',
    CODEX_HOME: '   ',
    COPILOT_HOME: '   ',
    PATH: fakeBin,
  };

  const freshRes = syncAllHarnesses({ env: freshEnv, autoPull: false });
  const byId = Object.fromEntries(freshRes.results.map((r) => [r.id, r]));
  assert.equal(byId.claude.detected, true);
  assert.equal(byId.claude.error, undefined);
  assert.equal(byId.codex.detected, true);
  assert.equal(byId.codex.error, undefined);
  assert.equal(byId.grok.detected, true);
  assert.equal(byId.grok.error, undefined);
  assert.equal(byId.copilot.detected, false);

  const claudeSettingsPath = path.join(freshHome, '.claude', 'settings.json');
  const codexTomlPath = path.join(freshHome, '.codex', 'config.toml');
  const grokTomlPath = path.join(freshHome, '.grok', 'config.toml');
  assert.equal(fs.existsSync(claudeSettingsPath), true);
  assert.equal(fs.existsSync(codexTomlPath), true);
  assert.equal(fs.existsSync(grokTomlPath), true);
  if (!isWin) {
    assert.equal(fs.lstatSync(claudeSettingsPath).mode & 0o777, 0o600);
    assert.equal(fs.lstatSync(codexTomlPath).mode & 0o777, 0o600);
    assert.equal(fs.lstatSync(grokTomlPath).mode & 0o777, 0o600);
  }

  const createdClaudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(createdClaudeSettings.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`], true);
  assert.deepEqual(createdClaudeSettings.extraKnownMarketplaces[PLUGIN_ID], {
    source: { source: 'github', repo: 'openasocket/CrewFlashMob' },
  });

  const createdCodexToml = fs.readFileSync(codexTomlPath, 'utf8');
  assert.ok(createdCodexToml.includes(`[marketplaces.${PLUGIN_ID}]`));
  assert.ok(createdCodexToml.includes(`[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]\nenabled = true`));

  const createdGrokToml = fs.readFileSync(grokTomlPath, 'utf8');
  assert.equal(createdGrokToml, `[plugins]\nenabled = ["${PLUGIN_ID}"]\n`);

  // 2. Malformed Claude settings.json (broken JSON, [] array root, non-object nested map/hooks/statusLine) isolates error to Claude with zero partial writes
  for (const badSettingsContent of [
    '{\n  "broken": true\n',
    '[]\n',
    '"primitive-root"\n',
    'null\n',
    '{"enabledPlugins": ["not-a-map"]}\n',
    '{"hooks": ["not-a-map"]}\n',
    '{"statusLine": ["not-an-object"]}\n',
  ]) {
    const isoHome = fs.mkdtempSync(path.join(tmp, 'iso-home-'));
    fs.mkdirSync(path.join(isoHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(isoHome, '.local', 'bin'), { recursive: true });
    const badSettingsPath = path.join(isoHome, '.claude', 'settings.json');
    fs.writeFileSync(badSettingsPath, badSettingsContent, 'utf8');

    const isoCrewCfg = path.join(isoHome, 'crew-cfg');
    const isoRes = syncAllHarnesses({
      env: { HOME: isoHome, USERPROFILE: isoHome, CREW_CONFIG_DIR: isoCrewCfg, PATH: fakeBin },
      autoPull: false,
    });
    const isoById = Object.fromEntries(isoRes.results.map((r) => [r.id, r]));

    // Claude reported error WITHOUT overwriting settings.json or creating partial plugin artifacts
    assert.equal(isoById.claude.detected, true);
    assert.ok(typeof isoById.claude.error === 'string' && isoById.claude.error.length > 0);
    assert.match(isoById.claude.action, /^error:/);
    assert.match(formatSyncReport(isoRes), /✗ Claude Code/);
    assert.equal(fs.readFileSync(badSettingsPath, 'utf8'), badSettingsContent);
    assert.equal(fs.existsSync(path.join(isoHome, '.claude', 'plugins', 'known_marketplaces.json')), false);
    assert.equal(fs.existsSync(path.join(isoHome, '.claude', 'plugins', 'installed_plugins.json')), false);
    assert.equal(fs.existsSync(path.join(isoHome, '.claude', 'plugins', 'marketplaces', PLUGIN_ID)), false);
    assert.equal(fs.existsSync(path.join(isoHome, '.claude', 'CLAUDE.md')), false);

    // Peer harnesses (Codex, Grok), CLI shims, and Crew registry STILL synced cleanly
    assert.equal(isoById.codex.error, undefined);
    assert.equal(fs.existsSync(path.join(isoHome, '.codex', 'config.toml')), true);
    assert.equal(isoById.grok.error, undefined);
    assert.equal(fs.existsSync(path.join(isoHome, '.grok', 'config.toml')), true);
    assert.equal(isoRes.cliBin.installed, true);
    assert.equal(isoRes.registry.registered, true);
    assert.equal(fs.existsSync(path.join(isoCrewCfg, 'registry', 'personas', 'flashmob.json')), true);
  }

  // 3. Malformed Codex config.toml fails closed per-harness without overwriting Codex config.toml
  assert.throws(() => validateCodexTomlSanity('[plugins."unclosed]\nenabled = true\n'), ConfigFormatError);
  assert.throws(() => validateCodexTomlSanity('key = "unclosed\n'), ConfigFormatError);
  const badCodexHome = path.join(tmp, 'bad-codex-home');
  fs.mkdirSync(badCodexHome, { recursive: true });
  const badCodexToml = '[broken_header\nsource = "x"\n';
  fs.writeFileSync(path.join(badCodexHome, 'config.toml'), badCodexToml, 'utf8');
  const codexOverrideHome = path.join(tmp, 'override-home');
  const customCopilot = path.join(tmp, 'custom-copilot');
  fs.mkdirSync(customCopilot, { recursive: true });
  const overrideRes = syncAllHarnesses({
    env: {
      HOME: codexOverrideHome,
      USERPROFILE: codexOverrideHome,
      CREW_CONFIG_DIR: path.join(codexOverrideHome, 'crew-cfg'),
      CODEX_HOME: `  ${badCodexHome}  `,
      COPILOT_HOME: `  ${customCopilot}  `,
      PATH: fakeBin,
    },
    harnesses: ['codex', 'grok', 'copilot'],
    autoPull: false,
    linkBin: false,
  });
  const ovById = Object.fromEntries(overrideRes.results.map((r) => [r.id, r]));
  assert.ok(ovById.codex.error);
  assert.equal(fs.readFileSync(path.join(badCodexHome, 'config.toml'), 'utf8'), badCodexToml);
  assert.equal(ovById.grok.error, undefined);
  assert.equal(ovById.copilot.error, undefined);
  assert.equal(fs.existsSync(path.join(customCopilot, 'plugins', PLUGIN_ID, '.github', 'plugin', 'plugin.json')), true);
});

test('findBinaryOnPath enforces POSIX X_OK and maybeAutoPullRepo guards branch, origin, status, and HEAD advance', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-bin-git-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  if (process.platform !== 'win32') {
    const dirA = path.join(tmp, 'bin-a');
    const dirB = path.join(tmp, 'bin-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    // Non-executable 0o644 file on PATH must be ignored (even for 'claude')
    const nonExecClaude = path.join(dirA, 'claude');
    fs.writeFileSync(nonExecClaude, '#!/usr/bin/env sh\nexit 0\n', { mode: 0o644 });
    fs.chmodSync(nonExecClaude, 0o644);
    assert.equal(findBinaryOnPath('claude', { HOME: tmp, PATH: dirA }), null);

    // Falls through 0o644 candidate in dirA to executable 0o755 candidate in dirB
    const execClaude = path.join(dirB, 'claude');
    fs.writeFileSync(execClaude, '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(execClaude, 0o755);
    assert.equal(findBinaryOnPath('claude', { HOME: tmp, PATH: `${dirA}:${dirB}` }), execClaude);
  }

  // Mocked runner checks for maybeAutoPullRepo: non-main branch, missing origin, dirty tree, unchanged HEAD, advanced HEAD
  const fakeRepo = path.join(tmp, 'mock-repo');
  fs.mkdirSync(path.join(fakeRepo, '.git'), { recursive: true });

  const makeRunner = ({ branch = 'main', remotes = 'origin', status = '', beforeSha = '1111111deadbeef', afterSha = '1111111deadbeef' }) => {
    const calls = [];
    const runner = (_bin, args) => {
      const cmd = args.slice(6).join(' ');
      calls.push(cmd);
      if (cmd === 'rev-parse --abbrev-ref HEAD') return { ok: true, status: 0, stdout: branch, stderr: '' };
      if (cmd === 'remote') return { ok: true, status: 0, stdout: remotes, stderr: '' };
      if (cmd === 'status --porcelain') return { ok: true, status: 0, stdout: status, stderr: '' };
      if (cmd === 'rev-parse HEAD') {
        const isAfterPull = calls.some((c) => c.startsWith('pull '));
        return { ok: true, status: 0, stdout: isAfterPull ? afterSha : beforeSha, stderr: '' };
      }
      if (cmd === 'pull --ff-only origin main --tags') return { ok: true, status: 0, stdout: 'Fast-forward', stderr: '' };
      return { ok: false, status: 1, stdout: '', stderr: `unexpected ${cmd}` };
    };
    return { runner, calls };
  };

  // 1. Non-main branch skips pull
  const nonMain = makeRunner({ branch: 'feat/hardening' });
  assert.equal(maybeAutoPullRepo({ gitBin: '/usr/bin/git', rootDir: fakeRepo, runner: nonMain.runner }), null);
  assert.equal(nonMain.calls.some((c) => c.startsWith('pull ')), false);

  // 2. Missing origin remote (only upstream / origin-fork) skips pull
  const noOrigin = makeRunner({ remotes: 'upstream\norigin-fork' });
  assert.equal(maybeAutoPullRepo({ gitBin: '/usr/bin/git', rootDir: fakeRepo, runner: noOrigin.runner }), null);
  assert.equal(noOrigin.calls.some((c) => c.startsWith('pull ')), false);

  // 3. Dirty working tree skips pull
  const dirty = makeRunner({ status: 'M scripts/install-all.js' });
  assert.equal(maybeAutoPullRepo({ gitBin: '/usr/bin/git', rootDir: fakeRepo, runner: dirty.runner }), null);
  assert.equal(dirty.calls.some((c) => c.startsWith('pull ')), false);

  // 4. Clean main + origin with unchanged HEAD runs pull and returns null
  const unchanged = makeRunner({});
  assert.equal(maybeAutoPullRepo({ gitBin: '/usr/bin/git', rootDir: fakeRepo, runner: unchanged.runner }), null);
  assert.equal(unchanged.calls.includes('pull --ff-only origin main --tags'), true);

  // 5. Clean main + origin with advanced HEAD returns update note & renders in formatSyncReport
  const advanced = makeRunner({
    beforeSha: 'aaaaaaa111111111111111111111111111111111',
    afterSha: 'bbbbbbb222222222222222222222222222222222',
  });
  const note = maybeAutoPullRepo({ gitBin: '/usr/bin/git', rootDir: fakeRepo, runner: advanced.runner });
  assert.equal(note, 'updated main (aaaaaaa -> bbbbbbb)');
  const formattedWithPull = formatSyncReport({
    version: '0.1.1',
    platform: 'test',
    dryRun: false,
    autoPullNote: note,
    skills: SKILL_SLUGS,
    antigravityMode: 'skills',
    cliBin: { action: 'skipped' },
    registry: { action: 'registered' },
    results: [],
  });
  assert.match(formattedWithPull, /Repo update\s*:\s*updated main \(aaaaaaa -> bbbbbbb\)/);
});

test('Antigravity discovery bridge: rules/AGENTS.md stays in lockstep across skills|agents modes, preserves custom text, and fails closed on symlinks', (t) => {
  const repoBridgePath = path.resolve(__dirname, '..', 'rules', 'AGENTS.md');
  const repoBridge = fs.readFileSync(repoBridgePath, 'utf8');
  assert.equal(repoBridge, `${buildAntigravityDiscoveryBridgeBody('skills')}\n`);
  assert.ok(repoBridge.trim().split('\n').length <= 8, 'rules/AGENTS.md must stay compact (~6 lines)');
  assert.ok(repoBridge.includes(AGY_BRIDGE_START));
  assert.ok(repoBridge.includes(AGY_BRIDGE_END));
  assert.ok(repoBridge.includes('disable-model-invocation: true'));
  assert.ok(repoBridge.includes('~/.gemini/config/plugins/<role>/skills/'));
  assert.ok(repoBridge.includes('SKILL.md'));
  assert.ok(repoBridge.includes('/crew'));
  assert.ok(repoBridge.includes('AGENTS.md'));
  assert.ok(repoBridge.includes('define_subagent'));
  assert.ok(repoBridge.includes('research'));
  assert.ok(repoBridge.includes('self'));

  // Bundle allowlist includes 'rules' ONLY for antigravity
  assert.equal(bundleItemsForHarness('antigravity').includes('rules'), true);
  for (const h of ['claude', 'codex', 'grok', 'gemini', 'cursor', 'copilot', 'pi', 'opencode']) {
    assert.equal(bundleItemsForHarness(h).includes('rules'), false, `unexpected rules/ in ${h} bundle`);
  }

  // package.json publishes rules/
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.files.includes('rules/'), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-agy-bridge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pluginDir = path.join(tmp, 'crew-flashmob');
  const rulesDir = path.join(pluginDir, 'rules');
  const rulesMdPath = path.join(rulesDir, 'AGENTS.md');
  fs.mkdirSync(rulesDir, { recursive: true });
  fs.writeFileSync(rulesMdPath, `# Local Custom Note\nPreserve me.\n\n${repoBridge}`, 'utf8');

  // Idempotent in skills mode
  const rSame = syncAntigravityDiscoveryBridge(pluginDir, 'skills', tmp);
  assert.equal(rSame.changed, false);

  // applyAntigravityPluginMode flips to agents mode: drops ONLY the 1x define_subagent line while keeping standby discovery & custom note
  const rAgents = applyAntigravityPluginMode(pluginDir, 'agents', tmp);
  assert.equal(rAgents.mode, 'agents');
  assert.equal(rAgents.changed, true);
  assert.equal(rAgents.bridgeChanged, true);
  const agentsMd = fs.readFileSync(rulesMdPath, 'utf8');
  assert.ok(agentsMd.includes('# Local Custom Note\nPreserve me.'));
  assert.ok(agentsMd.includes(AGY_BRIDGE_START));
  assert.ok(agentsMd.includes(AGY_BRIDGE_END));
  assert.ok(agentsMd.includes('disable-model-invocation: true'));
  assert.ok(agentsMd.includes('~/.gemini/config/plugins/<role>/skills/'));
  assert.ok(agentsMd.includes('SKILL.md'));
  assert.equal(agentsMd.includes('define_subagent'), false);
  assert.equal(agentsMd.includes('4x'), false);

  // Repeat call in agents mode is a no-op
  assert.equal(syncAntigravityDiscoveryBridge(pluginDir, 'agents', tmp).changed, false);

  // Flip back to skills mode restores 1x define_subagent guidance while preserving custom note
  const rBack = applyAntigravityPluginMode(pluginDir, 'skills', tmp);
  assert.equal(rBack.mode, 'skills');
  assert.equal(rBack.changed, true);
  assert.equal(rBack.bridgeChanged, true);
  const skillsMd = fs.readFileSync(rulesMdPath, 'utf8');
  assert.ok(skillsMd.includes('# Local Custom Note\nPreserve me.'));
  assert.ok(skillsMd.includes('define_subagent'));

  // Non-regular rules/AGENTS.md (directory) fails closed
  fs.rmSync(rulesMdPath);
  fs.mkdirSync(rulesMdPath);
  assert.throws(
    () => syncAntigravityDiscoveryBridge(pluginDir, 'skills', tmp),
    /must be a regular file/
  );
  fs.rmSync(rulesMdPath, { recursive: true, force: true });

  // Symlink at rules/AGENTS.md and rules/ fails closed
  if (process.platform !== 'win32') {
    const outside = path.join(tmp, 'outside.md');
    fs.writeFileSync(outside, 'outside\n', 'utf8');
    fs.symlinkSync(outside, rulesMdPath);
    assert.throws(() => syncAntigravityDiscoveryBridge(pluginDir, 'skills', tmp), /symlink/i);
    assert.throws(() => applyAntigravityPluginMode(pluginDir, 'agents', tmp), /symlink/i);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');

    fs.rmSync(rulesDir, { recursive: true, force: true });
    const outsideDir = path.join(tmp, 'outside-rules');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, rulesDir);
    assert.throws(() => syncAntigravityDiscoveryBridge(pluginDir, 'skills', tmp), /symlink/i);
  }
});

test('loadAndValidatePersonaManifest wraps malformed crew-persona.json and normalizeAntigravityMode fails closed (#12 tail, #16 tail)', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-manifest-agy-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Malformed JSON in crew-persona.json throws filename-tagged ConfigFormatError (never a raw SyntaxError)
  const malformedPath = path.join(tmp, 'malformed-persona.json');
  fs.writeFileSync(malformedPath, '{ "schemaVersion": 1, "id": "flashmob",\n', 'utf8');
  assert.throws(
    () => loadAndValidatePersonaManifest(malformedPath),
    (err) => {
      assert.ok(err instanceof ConfigFormatError, `expected ConfigFormatError, got ${err && err.name}`);
      assert.equal(err instanceof SyntaxError, false);
      assert.match(err.message, /Invalid JSON in crew-persona\.json:/);
      return true;
    }
  );
  assert.throws(
    () => registerCrewPresence({ manifestPath: malformedPath, dryRun: true, env: { HOME: tmp } }),
    (err) => err instanceof ConfigFormatError && /Invalid JSON in crew-persona\.json:/.test(err.message)
  );

  // Non-object JSON roots also fail closed with filename-tagged ConfigFormatError
  for (const nonObjectBody of ['[]\n', 'null\n', '"flashmob"\n', '42\n']) {
    const nonObjPath = path.join(tmp, 'non-object-persona.json');
    fs.writeFileSync(nonObjPath, nonObjectBody, 'utf8');
    assert.throws(
      () => loadAndValidatePersonaManifest(nonObjPath),
      (err) => err instanceof ConfigFormatError && /Invalid crew-persona\.json: root must be a JSON object/.test(err.message)
    );
  }

  // normalizeAntigravityMode / resolveAntigravityMode handle aliases and throw cleanly on invalid modes
  assert.equal(normalizeAntigravityMode(undefined), 'skills');
  assert.equal(normalizeAntigravityMode('  1X  '), 'skills');
  assert.equal(normalizeAntigravityMode('4x'), 'agents');
  assert.equal(normalizeAntigravityMode('custom'), 'agents');
  assert.throws(
    () => normalizeAntigravityMode('', '--antigravity-mode', { requireValue: true }),
    /^Error: Invalid --antigravity-mode: expected skills or agents$/
  );
  assert.throws(
    () => normalizeAntigravityMode('bogus', '--antigravity-mode'),
    /^Error: Invalid --antigravity-mode: expected skills or agents$/
  );
  assert.throws(
    () => resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: 'invalid-mode' }),
    /^Error: Invalid CREW_ANTIGRAVITY_MODE: expected skills or agents$/
  );
  assert.throws(
    () => parseCliArgs(['--antigravity-mode=nope']),
    /^Error: Invalid --antigravity-mode: expected skills or agents$/
  );
});

test('syncClaudeCode syncs sibling ~/.claude-* multi-account profile dirs and skips symlinks/non-Claude dirs', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-claude-profiles-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const home = path.join(tmp, 'home');
  const cfgDir = path.join(tmp, 'crew-cfg');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n', 'utf8');

  // Sibling profile 1 (e.g. Trogdor multi-account profile)
  fs.mkdirSync(path.join(home, '.claude-work', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-work', 'settings.json'), '{}\n', 'utf8');

  // Non-Claude directory matching prefix without Claude markers must be ignored
  fs.mkdirSync(path.join(home, '.claude-notes'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-notes', 'readme.txt'), 'not a profile\n', 'utf8');

  // Symlinked directory must be skipped safely
  if (process.platform !== 'win32') {
    const outside = path.join(tmp, 'outside-profile');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'settings.json'), '{}\n', 'utf8');
    fs.symlinkSync(outside, path.join(home, '.claude-symlink'));
  }

  const res = syncAllHarnesses({
    env: { HOME: home, USERPROFILE: home, CREW_CONFIG_DIR: cfgDir, PATH: '' },
    harnesses: ['claude'],
    autoPull: false,
    skipDashboard: true,
    linkBin: false,
  });

  const claudeRes = res.results.find((r) => r.id === 'claude');
  assert.equal(claudeRes.detected, true);
  assert.deepEqual(claudeRes.profiles, ['.claude', '.claude-work']);
  assert.match(claudeRes.action, /across 2 profiles/);

  for (const profile of ['.claude', '.claude-work']) {
    const settings = JSON.parse(fs.readFileSync(path.join(home, profile, 'settings.json'), 'utf8'));
    assert.equal(settings.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`], true);
    assert.ok(settings.statusLine && settings.statusLine.command.includes('crew-statusline.js'));
    assert.ok(fs.existsSync(path.join(home, profile, 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID, res.version, 'hooks', 'band', 'register.tsx')));
  }

  // Non-Claude folder and symlink target must remain untouched
  assert.equal(fs.existsSync(path.join(home, '.claude-notes', 'settings.json')), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.readFileSync(path.join(tmp, 'outside-profile', 'settings.json'), 'utf8'), '{}\n');
  }
});

test('install-all run from an ephemeral os.tmpdir() clone persists standalone CLI and never points shims at deleted temp dir', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-temp-home-'));
  const ephemeralTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-auto-update-deadbeef-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ephemeralTmp, { recursive: true, force: true });
  });

  const repoRoot = path.resolve(__dirname, '..');
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  const ephemeralRepo = path.join(ephemeralTmp, 'repo');
  fs.mkdirSync(ephemeralRepo, { recursive: true });
  for (const item of STANDALONE_CLI_BUNDLE_ITEMS) {
    const src = path.join(repoRoot, item);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(ephemeralRepo, item), { recursive: true, dereference: false });
  }

  // Unit assertions on temp-path detection & explicit cfm-auto-update-* rejection
  assert.equal(isEphemeralTempPath(ephemeralRepo, home), true);
  assert.equal(isEphemeralTempPath(resolveStandaloneCliDir(home), home), false);
  assert.equal(isEphemeralTempPath(repoRoot, home), false);

  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  assert.throws(
    () =>
      installLocalBinShims(home, {
        targetScript: path.join(ephemeralRepo, 'bin', 'crew-flashmob.js'),
      }),
    /ephemeral temp CLI shim target/i
  );

  // Simulate legacy auto-update running install-all.js directly from inside os.tmpdir()
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n', 'utf8');
  const cfgDir = path.join(home, 'crew-cfg');
  const run = spawnSync(
    process.execPath,
    [path.join(ephemeralRepo, 'scripts', 'install-all.js'), '--no-pull', '--harness', 'claude', '--skip-dashboard', '--json'],
    {
      cwd: ephemeralRepo,
      env: {
        HOME: home,
        USERPROFILE: home,
        CREW_CONFIG_DIR: cfgDir,
        PATH: '',
      },
      encoding: 'utf8',
      timeout: 20000,
    }
  );
  assert.equal(run.status, 0, `install-all from ephemeral clone failed: ${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.cliBin.installed, true);
  assert.equal(report.cliBin.persisted, true);

  // Immediately delete the ephemeral temp clone, mirroring auto-update finally{}
  fs.rmSync(ephemeralTmp, { recursive: true, force: true });
  assert.equal(fs.existsSync(ephemeralRepo), false);

  const expectedCliBin = path.join(resolveStandaloneCliDir(home), 'bin', 'crew-flashmob.js');
  assert.equal(fs.existsSync(expectedCliBin), true);
  const shimExt = process.platform === 'win32' ? '.cmd' : '';
  for (const name of ['crew-flashmob', 'crew-mob']) {
    const shimPath = path.join(binDir, `${name}${shimExt}`);
    const shimBody = fs.readFileSync(shimPath, 'utf8');
    assert.equal(shimBody.includes('cfm-auto-update-'), false);
    assert.equal(shimBody.includes(ephemeralRepo), false);
    assert.ok(shimBody.includes(expectedCliBin));

    if (process.platform !== 'win32') {
      const execRes = spawnSync(shimPath, ['update', 'status', '--json'], {
        env: { HOME: home, CREW_CONFIG_DIR: cfgDir, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(execRes.status, 0, `${name} update status failed after temp dir cleanup: ${execRes.stderr}`);
      assert.equal(JSON.parse(execRes.stdout).installedVersion, expectedVersion);
    }
  }
});

test('detectIsolatedHomeWarning flags /.crew-homes/ profiles safely and CLI handles --json vs human stderr cleanly', (t) => {
  // 1. Unit checks: empty/null/normal HOME -> null
  assert.equal(detectIsolatedHomeWarning(null), null);
  assert.equal(detectIsolatedHomeWarning({}), null);
  assert.equal(detectIsolatedHomeWarning({ HOME: '' }), null);
  assert.equal(detectIsolatedHomeWarning({ HOME: '   ' }), null);
  assert.equal(detectIsolatedHomeWarning({ HOME: '/Users/alice' }), null);
  assert.equal(detectIsolatedHomeWarning({ HOME: 'C:\\Users\\alice' }), null);

  // 2. Isolated POSIX and Windows /.crew-homes/ paths emit clear non-hardcoded notice
  const posixNotice = detectIsolatedHomeWarning({ HOME: '/Users/alice/.crew-homes/antigravity-profile/' });
  assert.equal(
    posixNotice,
    '[crew-flashmob install] Notice: HOME points to an isolated profile directory (antigravity-profile). Prefix with HOME=/Users/<user> (or your real user HOME) to sync real host ~/.claude / ~/.local/bin installations.'
  );
  const winNotice = detectIsolatedHomeWarning({ HOME: 'C:\\Users\\alice\\.crew-homes\\win-profile\\' });
  assert.match(winNotice, /\(win-profile\)\./);

  // 3. Strips C0, DEL (0x7f), and C1 (0x80-0x9f incl. 8-bit CSI \u009b) control chars and clamps to 128 chars
  const hostileProfile = `\x00\x1b[31m\n\r\t\x7f\u0080\u009b2J\u009f${'p'.repeat(500)}`;
  const sanitized = detectIsolatedHomeWarning({ HOME: `/tmp/.crew-homes/${hostileProfile}` });
  assert.ok(typeof sanitized === 'string');
  assert.equal(/[\x00-\x1f\x7f\u0080-\u009f]/.test(sanitized), false);
  const labelMatch = sanitized.match(/directory \(([^)]+)\)\./);
  assert.ok(labelMatch, `expected profile label in: ${sanitized}`);
  assert.equal(labelMatch[1].length, 128);
  assert.equal(labelMatch[1], `[31m2J${'p'.repeat(122)}`);

  // 4. Subprocess CLI checks under temp /.crew-homes/test-profile vs normal temp HOME
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-iso-home-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const isolatedHome = path.join(tmpRoot, '.crew-homes', 'test-profile');
  const normalHome = path.join(tmpRoot, 'normal-home');
  fs.mkdirSync(isolatedHome, { recursive: true });
  fs.mkdirSync(normalHome, { recursive: true });

  const isoEnv = { HOME: isolatedHome, USERPROFILE: isolatedHome, PATH: '' };
  const isoJsonRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--dry-run', '--no-pull', '--json'], {
    env: isoEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(isoJsonRes.status, 0, isoJsonRes.stderr);
  assert.equal(isoJsonRes.stderr, '');
  const isoJsonPayload = JSON.parse(isoJsonRes.stdout);
  assert.match(
    isoJsonPayload.isolatedHomeWarning,
    /^\[crew-flashmob install\] Notice: HOME points to an isolated profile directory \(test-profile\)\./
  );

  const isoHumanRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--dry-run', '--no-pull'], {
    env: isoEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(isoHumanRes.status, 0);
  assert.match(
    isoHumanRes.stderr,
    /\[crew-flashmob install\] Notice: HOME points to an isolated profile directory \(test-profile\)\./
  );

  const normalEnv = { HOME: normalHome, USERPROFILE: normalHome, PATH: '' };
  const normJsonRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--dry-run', '--no-pull', '--json'], {
    env: normalEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(normJsonRes.status, 0, normJsonRes.stderr);
  assert.equal(normJsonRes.stderr, '');
  const normJsonPayload = JSON.parse(normJsonRes.stdout);
  assert.equal(Object.prototype.hasOwnProperty.call(normJsonPayload, 'isolatedHomeWarning'), false);

  const normHumanRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--dry-run', '--no-pull'], {
    env: normalEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(normHumanRes.status, 0);
  assert.equal(normHumanRes.stderr, '');
});

test('isolated Codex plugin install bundles scripts/install-tools.js so cached SKILL.md tool checks execute cleanly', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-codex-tools-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const home = path.join(tmpRoot, 'home');
  const codexHome = path.join(home, '.codex');
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  const env = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codexHome,
    CREW_CONFIG_DIR: cfgDir,
    PATH: '/usr/bin:/bin',
  };
  const installRes = spawnSync(
    process.execPath,
    [INSTALL_SCRIPT, '--harness', 'codex', '--no-pull', '--no-bin-link', '--json'],
    { env, encoding: 'utf8', timeout: 20000 }
  );
  assert.equal(installRes.status, 0, `Codex install failed: ${installRes.stderr}`);

  const version = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')).version;
  const cachedPluginDir = path.join(codexHome, 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', version);
  const cachedInstallTools = path.join(cachedPluginDir, 'scripts', 'install-tools.js');
  assert.equal(fs.existsSync(cachedInstallTools), true, `Expected ${cachedInstallTools} in cached Codex plugin`);

  const checkRes = spawnSync(process.execPath, [cachedInstallTools, '--check', '--json'], {
    cwd: cachedPluginDir,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(checkRes.status, 0, `Cached install-tools.js --check failed: ${checkRes.stderr}`);
  const parsed = JSON.parse(checkRes.stdout);
  assert.equal(parsed.checkOnly, true);
  assert.ok(Array.isArray(parsed.results) && parsed.results.length >= 4);
});
