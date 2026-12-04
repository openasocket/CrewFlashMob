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
  assert.deepEqual(persona.installerTargets, {
    schemaVersion: 1,
    flag: '--harness',
    format: 'csv',
    harnesses: ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor'],
  });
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

  // plugin.json (and every harness plugin manifest) must not point "agents" at a nonexistent directory;
  // CrewFlashMob is a skills-only coordinator plugin with zero custom agents.
  const rootPlugin = readJson('plugin.json');
  assert.equal(
    Object.prototype.hasOwnProperty.call(rootPlugin, 'agents'),
    false,
    'plugin.json must not declare "agents" (CrewFlashMob is a skills-only coordinator plugin)',
  );
  for (const manifestRel of [
    'plugin.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    '.github/plugin/plugin.json',
  ]) {
    const manifest = readJson(manifestRel);
    if (manifest.agents !== undefined) {
      assert.equal(typeof manifest.agents, 'string', `${manifestRel} agents must be a string path`);
      assert.equal(
        fs.existsSync(path.join(ROOT, manifest.agents)),
        true,
        `${manifestRel} agents path missing: ${manifest.agents}`,
      );
    }
  }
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

function assertWellFormedSvgXml(xml, label) {
  const trimmed = xml.replace(/^\uFEFF/, '').replace(/^<\?xml[\s\S]*?\?>\s*/, '').trim();
  assert.match(trimmed, /^<svg\b/, `${label}: must start with <svg> root element`);
  assert.match(trimmed, /<\/svg>$/, `${label}: must end with </svg> closing tag`);

  const withoutComments = trimmed.replace(/<!--[\s\S]*?-->/g, (comment) => {
    const inner = comment.slice(4, -3);
    assert.equal(inner.includes('--'), false, `${label}: XML comment must not contain "--"`);
    return '';
  });
  assert.equal(withoutComments.includes('<!--'), false, `${label}: unclosed XML comment`);
  assert.equal(withoutComments.includes('-->'), false, `${label}: stray XML comment terminator`);

  // Reject any bare '&' outside valid XML entities (&amp;, &lt;, &gt;, &quot;, &apos;, &#...;, &#x...;)
  const badAmp = withoutComments.match(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/);
  assert.equal(badAmp, null, `${label}: unescaped "&" entity found`);

  const stack = [];
  let rootCount = 0;
  let i = 0;
  while (i < withoutComments.length) {
    const lt = withoutComments.indexOf('<', i);
    if (lt === -1) {
      const trailing = withoutComments.slice(i);
      assert.equal(trailing.trim(), '', `${label}: unexpected trailing text outside root`);
      break;
    }
    const textChunk = withoutComments.slice(i, lt);
    assert.equal(textChunk.includes('>'), false, `${label}: stray ">" in text content`);
    if (stack.length === 0) {
      assert.equal(textChunk.trim(), '', `${label}: unexpected text outside root <svg>`);
    }

    let quote = null;
    let gt = -1;
    for (let j = lt + 1; j < withoutComments.length; j += 1) {
      const ch = withoutComments[j];
      if (quote) {
        if (ch === quote) quote = null;
        else if (ch === '<') assert.fail(`${label}: unescaped "<" inside attribute value`);
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '<') {
        assert.fail(`${label}: unescaped "<" inside tag`);
      } else if (ch === '>') {
        gt = j;
        break;
      }
    }
    assert.ok(gt > lt, `${label}: unclosed tag starting at offset ${lt}`);
    assert.equal(quote, null, `${label}: unclosed attribute quote`);

    const rawTag = withoutComments.slice(lt + 1, gt).trim();
    assert.ok(rawTag.length > 0, `${label}: empty tag <>`);

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim();
      assert.match(closeName, /^[A-Za-z_][A-Za-z0-9:._-]*$/, `${label}: invalid closing tag </${closeName}>`);
      const expected = stack.pop();
      assert.equal(closeName, expected, `${label}: mismatched closing tag </${closeName}> (expected </${expected}>)`);
    } else {
      const selfClosing = rawTag.endsWith('/');
      const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
      const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9:._-]*)(.*)$/s);
      assert.ok(nameMatch, `${label}: invalid opening tag <${body}>`);
      const tagName = nameMatch[1];
      let attrs = nameMatch[2].trim();
      const attrNames = new Set();
      while (attrs.length > 0) {
        const attrMatch = attrs.match(/^([A-Za-z_][A-Za-z0-9:._-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(.*)$/s);
        assert.ok(attrMatch, `${label}: malformed attribute syntax in <${tagName}>: ${attrs.slice(0, 40)}`);
        assert.equal(attrNames.has(attrMatch[1]), false, `${label}: duplicate attribute "${attrMatch[1]}" on <${tagName}>`);
        attrNames.add(attrMatch[1]);
        attrs = attrMatch[4];
      }
      if (stack.length === 0) {
        rootCount += 1;
        assert.equal(tagName, 'svg', `${label}: root element must be <svg>, got <${tagName}>`);
      }
      if (!selfClosing) {
        stack.push(tagName);
      }
    }
    i = gt + 1;
  }

  assert.equal(rootCount, 1, `${label}: must have exactly one <svg> root element`);
  assert.deepEqual(stack, [], `${label}: unclosed XML tags: ${stack.join(', ')}`);
}

test('all assets/*.svg files are well-formed XML with escaped entities and balanced <svg> root', () => {
  const assetsDir = path.join(ROOT, 'assets');
  const svgFiles = fs.readdirSync(assetsDir)
    .filter((name) => name.endsWith('.svg'))
    .sort();

  assert.ok(svgFiles.length >= 6, `Expected at least 6 SVG brand assets, found ${svgFiles.length}`);
  for (const name of svgFiles) {
    const rel = path.posix.join('assets', name);
    const content = fs.readFileSync(path.join(assetsDir, name), 'utf8');
    assertWellFormedSvgXml(content, rel);
  }

  // Negative self-checks proving the validator catches malformed XML
  assert.throws(
    () => assertWellFormedSvgXml('<svg><title>Coordinated & Verified</title></svg>', 'bad-amp'),
    /unescaped "&"/,
  );
  assert.throws(
    () => assertWellFormedSvgXml('<svg><title>Unclosed</svg>', 'bad-nesting'),
    /mismatched closing tag/,
  );
  assert.throws(
    () => assertWellFormedSvgXml('<svg aria-label="bad "quote""></svg>', 'bad-attr'),
    /malformed attribute syntax/,
  );
});
