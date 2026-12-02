'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PLUGIN_ID,
  SKILL_SLUGS,
  parseCliArgs,
  syncAllHarnesses,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
  assertNoAncestorSymlinks,
  scrubChildEnv,
  shellSingleQuote,
  installLocalBinShims,
} = require('../scripts/install-all');

test('parseCliArgs handles --antigravity-mode, --mirror-skills, --harness, and fails closed on invalid values', () => {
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
  assert.throws(() => parseCliArgs(['--antigravity-mode=']), /Invalid --antigravity-mode/);
  assert.throws(() => parseCliArgs(['--antigravity-mode=bogus']), /Invalid --antigravity-mode/);
  assert.throws(() => parseCliArgs(['--harness', 'unknown']), /Unsupported harness/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown installer option/);
});

test('syncAllHarnesses deploys harness-tailored bundles, prunes duplicate standalone skills, and supports all 9 harnesses', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n', 'utf8');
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
  assert.equal(fs.existsSync(path.join(claudeCache, 'skills', 'crew', 'agents', 'openai.yaml')), false);

  assert.equal(fs.existsSync(path.join(codexCache, '.codex-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(codexCache, '.claude-plugin')), false);
  assert.equal(fs.existsSync(path.join(codexCache, 'skills', 'crew', 'agents', 'openai.yaml')), true);

  assert.equal(fs.existsSync(path.join(grokPlugin, '.grok-plugin', 'marketplace.json')), true);
  assert.equal(fs.existsSync(path.join(grokPlugin, 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(grokPlugin, '.claude-plugin')), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, 'skills', 'crew', 'agents', 'openai.yaml')), false);

  // Antigravity: skills present, zero agents/, zero openai.yaml, GEMINI.md fenced block preserved
  assert.equal(fs.existsSync(path.join(agyDir, 'agents')), false);
  assert.equal(fs.existsSync(path.join(agyDir, 'skills', 'crew', 'agents', 'openai.yaml')), false);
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

  // Claude settings & registry
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`], true);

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

  // Reversible flip to agents mode removes GEMINI.md block cleanly
  const resAgents = syncAllHarnesses({ env, autoPull: false, harnesses: ['antigravity'], antigravityMode: 'agents' });
  assert.equal(resAgents.antigravityMode, 'agents');
  const gmdAgents = fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(gmdAgents.includes('Keep'));
  assert.equal(gmdAgents.includes('crew-antigravity-1x'), false);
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
});
