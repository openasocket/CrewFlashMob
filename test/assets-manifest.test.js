'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

test('crew-persona.json satisfies Crew Universe schema v1 invariants and version parity', () => {
  const pkg = readJson('package.json');
  const persona = readJson('crew-persona.json');

  assert.equal(persona.schemaVersion, 1);
  assert.match(persona.id, /^[a-z][a-z0-9-]{1,47}$/);
  assert.equal(persona.version, pkg.version);
  assert.equal(persona.storeFile, `.${persona.id}.json`);
  assert.equal(persona.memoryNamespace, `memory/agents/${persona.id}`);
  assert.match(persona.wireEnvelope, /^\[[A-Z][A-Z0-9-]{2,40}\]$/);
  assert.ok(['universal', 'domaincraft', 'community'].includes(persona.kind));
  assert.ok(['governance', 'build', 'ops', 'growth', 'domaincraft'].includes(persona.squad));
  assert.ok(persona.pipelinePriority >= 200, 'non-official persona must use pipelinePriority >= 200');
  assert.ok(['dual-adaptive', 'dark-only', 'multi-theme'].includes(persona.themePosture));
  assert.ok(Array.isArray(persona.alterEgos) && persona.alterEgos.length >= 1 && persona.alterEgos.length <= 8);
  assert.ok(Array.isArray(persona.gates) && persona.gates.length >= 1 && persona.gates.length <= 8);
  assert.deepEqual(persona.skills, ['crew', 'crew-plan', 'crew-flashmob', 'crew-mob']);
  assert.equal(fs.existsSync(path.join(ROOT, persona.installerScript)), true);
});

test('all versioned plugin & marketplace manifests stay in lockstep with package.json', () => {
  const version = readJson('package.json').version;
  assert.equal(readJson('plugin.json').version, version);
  assert.equal(readJson('crew-persona.json').version, version);
  assert.equal(readJson('gemini-extension.json').version, version);
  assert.equal(readJson('.claude-plugin/plugin.json').version, version);
  assert.equal(readJson('.claude-plugin/marketplace.json').plugins[0].version, version);
  assert.equal(readJson('.codex-plugin/plugin.json').version, version);
  assert.equal(readJson('.cursor-plugin/plugin.json').version, version);
  assert.equal(readJson('.cursor-plugin/marketplace.json').version, version);
  assert.equal(readJson('.cursor-plugin/marketplace.json').plugins[0].version, version);
  assert.equal(readJson('.grok-plugin/marketplace.json').plugins[0].version, version);
  assert.equal(readJson('.github/plugin/plugin.json').version, version);
});

test('multi-theme README and Crew UI brand assets exist and are non-empty', () => {
  const requiredAssets = [
    'favicon.ico',
    'assets/favicon.ico',
    'assets/logo.png',
    'assets/logo-dark.png',
    'assets/sticker.png',
    'assets/hero.png',
    'assets/hero-dark.png',
    'assets/mark.svg',
    'assets/mark-dark.svg',
    'assets/badge.png',
    'assets/badge.svg',
    'assets/badge-dark.png',
    'assets/badge-dark.svg',
    'assets/seal.png',
    'assets/seal.svg',
    'assets/seal-dark.png',
    'assets/seal-dark.svg',
    'assets/icons/favicon-16x16.png',
    'assets/icons/favicon-32x32.png',
    'assets/icons/favicon-48x48.png',
    'assets/icons/apple-touch-icon.png',
    'assets/icons/icon-192.png',
    'assets/icons/icon-512.png',
    'assets/icons/icon-1024.png',
    'assets/icons/icon-dark-512.png',
    'assets/icons/icon-dark-1024.png',
    'assets/cast/rainmaker.png',
    'assets/cast/propellerhead.png',
    'assets/cast/neckbeard.png',
    'assets/cast/hipster-samuel.png',
    'assets/cast/edgelord.png',
    'assets/cast/storyteller.png',
    'assets/cast/infrasmith.png',
    'assets/cast/redline.png',
    'assets/cast/measureup.png',
  ];

  for (const rel of requiredAssets) {
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true, `Missing required asset: ${rel}`);
    assert.ok(fs.statSync(full).size > 0, `Asset must be non-empty: ${rel}`);
  }
});
