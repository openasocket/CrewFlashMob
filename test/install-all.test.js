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
} = require('../scripts/install-all');

test('parseCliArgs handles --antigravity-mode, shorthands, --harness, and fails closed on invalid values', () => {
  assert.equal(parseCliArgs(['--antigravity-skills']).antigravityMode, 'skills');
  assert.equal(parseCliArgs(['--antigravity-agents']).antigravityMode, 'agents');
  assert.equal(parseCliArgs(['--antigravity-mode=agents']).antigravityMode, 'agents');
  assert.deepEqual(parseCliArgs(['--harness', 'claude,antigravity']).harnesses, ['claude', 'antigravity']);
  assert.throws(() => parseCliArgs(['--antigravity-mode=']), /Invalid --antigravity-mode/);
  assert.throws(() => parseCliArgs(['--antigravity-mode=bogus']), /Invalid --antigravity-mode/);
  assert.throws(() => parseCliArgs(['--harness', 'unknown']), /Unsupported harness/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown installer option/);
});

test('syncAllHarnesses installs across Claude, Codex, Antigravity (1x), Grok, Gemini, Cursor and ~/.local/bin cleanly', (t) => {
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
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });

  const env = { HOME: home, USERPROFILE: home, PATH: '' };

  // Dry run must write nothing
  const dry = syncAllHarnesses({ env, dryRun: true, autoPull: false });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.antigravityMode, 'skills');
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', PLUGIN_ID)), false);

  // Real sync in default 1x skills mode
  const res = syncAllHarnesses({ env, autoPull: false });
  assert.equal(res.antigravityMode, 'skills');
  assert.equal(res.cliBin.installed, true);

  // Antigravity: skills present, zero agents/, GEMINI.md fenced block added while keeping existing content
  const agyDir = path.join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
  assert.equal(fs.existsSync(path.join(agyDir, 'agents')), false);
  for (const slug of SKILL_SLUGS) {
    assert.equal(fs.existsSync(path.join(agyDir, 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(home, '.codex', 'skills', slug, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(home, '.grok', 'skills', slug, 'SKILL.md')), true);
  }
  const gmdSkills = fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(gmdSkills.includes('Keep'));
  assert.ok(gmdSkills.includes('<!-- crew-antigravity-1x:start -->'));
  assert.ok(gmdSkills.includes('crew-flashmob plan --json'));

  // Claude settings & registry
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`], true);

  // Codex config.toml
  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes(`[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]`));

  // Grok config.toml preserved neckbeard + added crew-flashmob
  const grokToml = fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8');
  assert.ok(grokToml.includes('"neckbeard"'));
  assert.ok(grokToml.includes(`"${PLUGIN_ID}"`));

  // CLI shims
  assert.equal(fs.existsSync(path.join(home, '.local', 'bin', 'crew-flashmob')), true);
  assert.equal(fs.existsSync(path.join(home, '.local', 'bin', 'crew-mob')), true);

  // Reversible flip to agents mode removes GEMINI.md block cleanly
  const resAgents = syncAllHarnesses({ env, autoPull: false, harnesses: ['antigravity'], antigravityMode: 'agents' });
  assert.equal(resAgents.antigravityMode, 'agents');
  const gmdAgents = fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(gmdAgents.includes('Keep'));
  assert.equal(gmdAgents.includes('crew-antigravity-1x'), false);
});

test('Antigravity mode helpers reject symlinks fail-closed', (t) => {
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
  fs.mkdirSync(geminiDir, { recursive: true });
  const targetMd = path.join(outside, 'GEMINI.md');
  fs.writeFileSync(targetMd, 'orig', 'utf8');
  fs.symlinkSync(targetMd, path.join(geminiDir, 'GEMINI.md'));
  assert.throws(() => syncAntigravityGlobalRule(tmp, 'skills'), /symlink/i);
});
