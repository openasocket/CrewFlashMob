'use strict';
/**
 * Cross-Repo Contract Verification Suite (Tier 2).
 *
 * Verifies wire-level compatibility across sibling Crew repositories when they
 * are present alongside CrewFlashMob, and skips gracefully in standalone
 * single-repo CI checkouts where sibling repos are not checked out.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const { PUBLIC_PERSONAS, readPersonaManifestSafe, resolveSafeInstallerPath } = require('../scripts/install-personas');

const ROOT = path.resolve(__dirname, '..');
const SIBLING_ROOT = path.dirname(ROOT);

function siblingPath(...parts) {
  return path.join(SIBLING_ROOT, ...parts);
}

test('PropellerHead slice-verify buildFlashmobPlan output validates cleanly in CrewFlashMob planFlashmob', (t) => {
  const phScript = siblingPath('PropellerHead', 'engine', 'slice-verify.js');
  if (!fs.existsSync(phScript)) {
    t.skip('Sibling PropellerHead repo not present in standalone checkout');
    return;
  }
  const { buildFlashmobPlan } = require(phScript);
  const slices = [
    {
      id: 'S-1',
      parentTaskId: 'CONTRACT-01',
      owner: 'NeckBeard',
      goal: 'Implement auth boundary check',
      files: ['src/auth/guard.js'],
      doneWhenCommand: 'npm test',
      dependsOn: [],
    },
    {
      id: 'S-2',
      parentTaskId: 'CONTRACT-01',
      owner: 'Hipster',
      goal: 'Polish login error banner',
      files: ['src/ui/login.css'],
      doneWhenCommand: 'npm run verify:ui',
      dependsOn: [],
    },
    {
      id: 'S-3',
      parentTaskId: 'CONTRACT-01',
      owner: 'EdgeLord',
      goal: 'Red-team auth boundary',
      files: ['src/auth/guard.js'],
      doneWhenCommand: 'npm run test:redteam',
      dependsOn: ['S-1'],
    },
  ];
  const dag = { depths: { 'S-1': 0, 'S-2': 0, 'S-3': 1 }, waves: [['S-1', 'S-2'], ['S-3']] };
  const emitted = buildFlashmobPlan(slices, dag, {
    rootDir: ROOT,
    host: 'antigravity',
    wave: 0,
    name: 'ph-contract-wave',
  });
  assert.ok(emitted && emitted.plan && Array.isArray(emitted.plan.slices) && emitted.plan.slices.length === 2, `Wave 0 should emit 2 parallel slices: ${JSON.stringify(emitted)}`);

  const planned = planFlashmob(emitted.plan);
  assert.equal(planned.name, 'ph-contract-wave');
  assert.equal(planned.host, 'antigravity');
  assert.equal(planned.separateWorkingCopies, true);
  assert.ok(planned.members.some((m) => m.role === 'review'), 'writer slices must auto-pair with read-only verifiers');
});

test('RedLine web-scanner live loopback SARIF 2.1.0 report ingests cleanly into TinFoil ingestSarifText', async (t) => {
  const rlScannerPath = siblingPath('RedLine', 'engine', 'web-scanner.js');
  const tfSarifPath = siblingPath('TinFoil', 'engine', 'ingest', 'sarif.js');
  if (!fs.existsSync(rlScannerPath) || !fs.existsSync(tfSarifPath)) {
    t.skip('Sibling RedLine and/or TinFoil repos not present in standalone checkout');
    return;
  }

  const { runWebPrivacyScan } = require(rlScannerPath);
  const { ingestSarifText } = require(tfSarifPath);

  const server = http.createServer((req, res) => {
    if (req.url === '/privacy') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Privacy Policy</h1><p>We do not use cookies or third-party analytics trackers.</p></body></html>');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': ['_ga=GA1.1.123456.789; Path=/', '_fbp=fb.1.12345.6789; Path=/'],
    });
    res.end('<html><head><script src="https://www.googletagmanager.com/gtag/js?id=G-TEST12345"></script></head><body><a href="/privacy">Privacy</a></body></html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const scanOut = await runWebPrivacyScan(`http://127.0.0.1:${port}/`, {
      policyUrl: `http://127.0.0.1:${port}/privacy`,
      httpOnly: true,
      noWrite: true,
    });
    const sarif = scanOut && scanOut.sarif;
    assert.ok(sarif && sarif.version === '2.1.0', 'RedLine web scanner must emit SARIF 2.1.0');
    const rawSarifResults = sarif.runs.reduce((n, r) => n + (Array.isArray(r.results) ? r.results.length : 0), 0);
    assert.ok(rawSarifResults > 0, 'RedLine audit of leaky loopback page must emit >= 1 SARIF result');

    const ingested = ingestSarifText(JSON.stringify(sarif));
    assert.ok(ingested && Array.isArray(ingested.findings), 'TinFoil ingestSarifText must return findings array');
    assert.equal(ingested.findings.length, rawSarifResults, 'TinFoil must preserve every RedLine SARIF finding');
    for (const f of ingested.findings) {
      assert.ok(typeof f.title === 'string' && f.title.length > 0, 'TinFoil finding must preserve title');
      assert.ok(typeof f.severity === 'string' && f.severity.length > 0, 'TinFoil finding must map severity');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('all 16 sibling public Crew personas satisfy install-personas contract (manifest, installerTargets, AGPL-3.0-only)', (t) => {
  const present = PUBLIC_PERSONAS.filter((p) => fs.existsSync(siblingPath(p.repo, 'crew-persona.json')));
  if (present.length === 0) {
    t.skip('No sibling public persona repos present in standalone checkout');
    return;
  }
  for (const persona of present) {
    const repoDir = siblingPath(persona.repo);
    const manifest = readPersonaManifestSafe(repoDir, persona.id);
    assert.ok(manifest, `${persona.repo}: missing crew-persona.json`);
    assert.equal(manifest.id, persona.id);
    assert.ok(manifest.installerTargets && manifest.installerTargets.flag === '--harness', `${persona.repo}: must declare --harness installerTargets`);
    assert.equal(manifest.installerTargets.harnesses.length, 9, `${persona.repo}: must declare all 9 canonical harnesses`);

    const installer = resolveSafeInstallerPath(repoDir, manifest);
    assert.ok(fs.existsSync(installer.abs), `${persona.repo}: missing ${installer.rel}`);

    const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
    assert.equal(pkg.license, 'AGPL-3.0-only', `${persona.repo}: package.json license must be AGPL-3.0-only`);
  }
});
