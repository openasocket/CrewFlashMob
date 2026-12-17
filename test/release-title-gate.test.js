'use strict';

/**
 * HARD RELEASE GATE: Release Title, Release Notes & Manifest Lockstep
 *
 * Ensures CrewFlashMob NEVER ships a GitHub Release with a bare version-only
 * title (e.g. "CrewFlashMob v0.8.17" or "v0.8.17"), missing release notes, or
 * drifted manifest versions. Wired into `npm run test:release` and GitHub CI.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BUILT_WITH_CREW_BADGE,
  validateReleaseTitle,
  validateReleaseNotes,
  validateManifestVersionLockstep,
} = require('../scripts/release-gate');

const REPO_ROOT = path.resolve(__dirname, '..');
const RELEASE_GATE_CLI = path.join(REPO_ROOT, 'scripts', 'release-gate.js');

const VALID_SAMPLE_NOTES = [
  "## What's Changed",
  '',
  '- Added First-Principles Brainstorm (`/crew-brainstorm`) and toggleable Embedded Micro-Spark (`--spark auto|on|off`).',
  '- Added Frontier Model Prompt Compiler and calibration profile importer.',
  '',
  '## Verification',
  '',
  '- `npm run test:release`: PASS (all 5 Hard Release Gates + full suite green).',
  '',
  '**Full Changelog**: https://github.com/openasocket/CrewFlashMob/compare/v0.8.17...v0.9.0',
  '',
  BUILT_WITH_CREW_BADGE,
  '',
].join('\n');

test('HARD GATE 1: validateReleaseTitle rejects bare version-only and placeholder release titles', () => {
  const rejected = [
    ['', '0.8.17'],
    ['CrewFlashMob v0.8.17', '0.8.17'],
    ['CrewFlashMob v0.8.16', '0.8.16'],
    ['v0.8.17', '0.8.17'],
    ['0.8.17', '0.8.17'],
    ['CrewFlashMob v0.9.0 —', '0.9.0'],
    ['CrewFlashMob v0.9.0 - release', '0.9.0'],
    ['CrewFlashMob v0.9.0 — new release', '0.9.0'],
    ['CrewFlashMob v0.9.0 — version bump', '0.9.0'],
    ['CrewFlashMob v0.9.0 — bug fixes', '0.9.0'],
    ['CrewFlashMob v0.9.0 — quick fix', '0.9.0'],
    ['CrewFlashMob v0.8.16 — First-Principles Brainstorm & Micro-Spark', '0.9.0'],
    ['First-Principles Brainstorm & Micro-Spark', '0.9.0'],
    ['CrewFlashMob v0.9.0 — First-Principles\nBrainstorm & Micro-Spark', '0.9.0'],
  ];

  for (const [title, ver] of rejected) {
    const res = validateReleaseTitle(title, ver);
    assert.equal(res.ok, false, `Expected title "${title}" (v${ver}) to be REJECTED`);
    assert.ok(res.errors.length >= 1, `Expected concrete error reason for "${title}"`);
  }
});

test('HARD GATE 2: validateReleaseTitle accepts descriptive CrewFlashMob release titles', () => {
  const accepted = [
    ['CrewFlashMob v0.9.0 — First-Principles Brainstorm, Embedded Micro-Spark & Prompt Compiler', '0.9.0'],
    ['v0.8.11 — Swarm Resilience & Evidence Provenance', '0.8.11'],
    ['CrewFlashMob v0.8.9 — Auto-Update for All Harnesses & Verified Skills', '0.8.9'],
    ['CrewFlashMob v0.8.18: Codex Dispatch Hardening & Release Title Gate', '0.8.18'],
  ];

  for (const [title, ver] of accepted) {
    const res = validateReleaseTitle(title, ver);
    assert.equal(res.ok, true, `Expected title "${title}" to PASS, got errors: ${res.errors.join('; ')}`);
    assert.equal(res.version, ver);
    assert.ok(res.wordCount >= 3);
  }
});

test('HARD GATE 3: validateReleaseNotes enforces structured notes, verification, compare link & Crew badge', () => {
  const good = validateReleaseNotes(VALID_SAMPLE_NOTES, '0.9.0');
  assert.equal(good.ok, true, `Expected valid notes to pass, got: ${good.errors.join('; ')}`);

  const missingBadge = validateReleaseNotes(VALID_SAMPLE_NOTES.replace(BUILT_WITH_CREW_BADGE, ''), '0.9.0');
  assert.equal(missingBadge.ok, false);
  assert.ok(missingBadge.errors.some((e) => e.includes('Built with The Crew')));

  const missingHeading = validateReleaseNotes(VALID_SAMPLE_NOTES.replace("## What's Changed", '## Summary'), '0.9.0');
  assert.equal(missingHeading.ok, false);
  assert.ok(missingHeading.errors.some((e) => e.includes("What's Changed")));

  const missingVerification = validateReleaseNotes(VALID_SAMPLE_NOTES.replace('## Verification', '## Notes'), '0.9.0');
  assert.equal(missingVerification.ok, false);
  assert.ok(missingVerification.errors.some((e) => e.includes('Verification')));

  const missingChangelog = validateReleaseNotes(
    VALID_SAMPLE_NOTES.replace('**Full Changelog**: https://github.com/openasocket/CrewFlashMob/compare/v0.8.17...v0.9.0', ''),
    '0.9.0',
  );
  assert.equal(missingChangelog.ok, false);
  assert.ok(missingChangelog.errors.some((e) => e.includes('Full Changelog')));
});

test('HARD GATE 4: CLI --publish --dry-run blocks bare version titles and passes valid descriptive release', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const currentTag = `v${pkg.version}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-release-gate-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const notesPath = path.join(tmpDir, 'notes.md');
  const currentNotes = VALID_SAMPLE_NOTES.replace(/0\.9\.0/g, pkg.version);
  fs.writeFileSync(notesPath, currentNotes, 'utf8');

  // Bare version-only title MUST exit non-zero
  let blocked = false;
  try {
    execFileSync(
      process.execPath,
      [RELEASE_GATE_CLI, '--publish', '--dry-run', '--tag', currentTag, '--title', `CrewFlashMob ${currentTag}`, '--notes-file', notesPath, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
  } catch (err) {
    blocked = err.status === 1;
    const payload = JSON.parse(String(err.stdout || '{}'));
    assert.equal(payload.ok, false);
    assert.ok(payload.errors.some((e) => /only the product name|descriptive headline/i.test(e)));
  }
  assert.equal(blocked, true, 'Bare version-only title must fail --publish --dry-run with exit code 1');

  // Descriptive title + valid notes + manifest lockstep MUST exit 0
  const okOut = execFileSync(
    process.execPath,
    [
      RELEASE_GATE_CLI,
      '--publish',
      '--dry-run',
      '--tag',
      currentTag,
      '--title',
      `CrewFlashMob ${currentTag} — First-Principles Brainstorm & Embedded Micro-Spark`,
      '--notes-file',
      notesPath,
      '--json',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  const parsed = JSON.parse(okOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.version, pkg.version);
  assert.ok(parsed.manifestsChecked >= 11);
  assert.ok(Buffer.byteLength(okOut, 'utf8') <= 8192);
});

test('HARD GATE 5: All 11 manifests match, package.json & CI workflows enforce release-title gate', () => {
  const lockstep = validateManifestVersionLockstep(REPO_ROOT);
  assert.equal(lockstep.ok, true, `Manifest version drift detected: ${lockstep.errors.join('; ')}`);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['test:release-title'], 'package.json must define test:release-title');
  assert.ok(
    pkg.scripts['test:release'].includes('test:release-title'),
    'package.json test:release must include npm run test:release-title',
  );
  assert.ok(pkg.scripts['release:publish'], 'package.json must define release:publish gated publisher');

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('npm run test:release-title'), '.github/workflows/ci.yml must run npm run test:release-title');

  const releaseWorkflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'release-title-gate.yml');
  assert.equal(fs.existsSync(releaseWorkflowPath), true, '.github/workflows/release-title-gate.yml must exist');
  const relYml = fs.readFileSync(releaseWorkflowPath, 'utf8');
  assert.ok(relYml.includes('release:'), 'release-title-gate.yml must trigger on GitHub release events');
  assert.ok(relYml.includes('scripts/release-gate.js'), 'release-title-gate.yml must invoke scripts/release-gate.js');
});
