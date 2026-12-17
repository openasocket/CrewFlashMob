#!/usr/bin/env node
'use strict';

/**
 * CrewFlashMob — Release Title, Notes & Manifest Lockstep Hard Release Gate
 * (`scripts/release-gate.js`)
 *
 * Prevents publishing any GitHub release whose title contains only the product
 * name and/or version number (e.g. "CrewFlashMob v0.8.17") or whose release
 * notes / 11 versioned manifests violate CrewFlashMob release policy.
 *
 * Zero external dependencies (Node >= 18 stdlib only), fail-closed symlink
 * checks via `lib/fs-safe.js`, no `shell: true`, and `<= 8192` B JSON output.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
} = require('../lib/fs-safe');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_RELEASE_TITLE_CHARS = 160;
const MIN_HEADLINE_WORDS = 3;
const MIN_HEADLINE_NON_WS_CHARS = 12;
const MAX_RELEASE_NOTES_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_GATE_JSON_BYTES = 8192;

const BUILT_WITH_CREW_BADGE =
  '[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)';

const SEMVER_PATTERN = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

const GENERIC_PLACEHOLDER_HEADLINES = new Set([
  'release',
  'new release',
  'latest release',
  'version bump',
  'bump',
  'bump version',
  'update',
  'updates',
  'minor update',
  'patch update',
  'fix',
  'fixes',
  'bug fix',
  'bug fixes',
  'bugfix',
  'bugfixes',
  'changes',
  'misc',
  'misc fixes',
  'maintenance',
  'maintenance release',
  'initial release',
  'hotfix',
  'patch',
  'tbd',
  'todo',
  'wip',
  'release notes',
]);

const VERSIONED_MANIFESTS = Object.freeze([
  { path: 'package.json', readVersion: (j) => j.version },
  { path: 'plugin.json', readVersion: (j) => j.version },
  { path: 'crew-persona.json', readVersion: (j) => j.version },
  { path: 'gemini-extension.json', readVersion: (j) => j.version },
  { path: '.claude-plugin/plugin.json', readVersion: (j) => j.version },
  { path: '.claude-plugin/marketplace.json', readVersion: (j) => j.plugins && j.plugins[0] && j.plugins[0].version },
  { path: '.codex-plugin/plugin.json', readVersion: (j) => j.version },
  { path: '.cursor-plugin/plugin.json', readVersion: (j) => j.version },
  { path: '.cursor-plugin/marketplace.json', readVersion: (j) => j.version },
  {
    path: '.cursor-plugin/marketplace.json#plugins[0]',
    filePath: '.cursor-plugin/marketplace.json',
    readVersion: (j) => j.plugins && j.plugins[0] && j.plugins[0].version,
  },
  { path: '.grok-plugin/marketplace.json', readVersion: (j) => j.plugins && j.plugins[0] && j.plugins[0].version },
  { path: '.github/plugin/plugin.json', readVersion: (j) => j.version },
]);

function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(SEMVER_PATTERN);
  return match ? match[1] : null;
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const SEPARATOR_CHARS = new Set(['—', '–', '-', ':', '|', '/', '•', '·']);

function isEdgeSeparator(ch) {
  return ch.trim() === '' || SEPARATOR_CHARS.has(ch);
}

function stripEdgeSeparators(str) {
  let start = 0;
  let end = str.length;
  while (start < end && isEdgeSeparator(str[start])) start += 1;
  while (end > start && isEdgeSeparator(str[end - 1])) end -= 1;
  return str.slice(start, end);
}

function extractHeadlineFromTitle(title, version) {
  let rest = title.trim();
  // Remove leading product label ("CrewFlashMob", "crew-flashmob", "Crew Flashmob")
  rest = rest.replace(/^(?:crew[\s-]?flashmob)\b/i, '').trim();
  // Remove version token (exact version if known, or leading semver)
  if (version) {
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rest = rest.replace(new RegExp(`\\bv?${escaped}\\b`, 'gi'), '').trim();
  } else {
    rest = rest.replace(/\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b/g, '').trim();
  }
  // Strictly O(N) strip of leading/trailing punctuation separators (ReDoS-safe)
  return stripEdgeSeparators(rest);
}

function countMeaningfulWords(text) {
  if (!text) return 0;
  const tokens = text
    .split(/[^A-Za-z0-9]+/)
    .filter((tok) => tok.length >= 2 || /^\d+$/.test(tok));
  return tokens.length;
}

function validateReleaseTitle(title, expectedVersion = null) {
  const errors = [];
  if (typeof title !== 'string' || !title.trim()) {
    return {
      ok: false,
      title: String(title ?? ''),
      version: normalizeSemver(expectedVersion) || null,
      headline: '',
      wordCount: 0,
      errors: ['Release title must be a non-empty string (e.g., "CrewFlashMob v0.9.0 — Descriptive Summary").'],
    };
  }

  const trimmed = title.trim();
  if (hasControlChars(trimmed)) {
    errors.push('Release title must be a single line with no control characters.');
  }
  if (trimmed.length > MAX_RELEASE_TITLE_CHARS) {
    errors.push(`Release title exceeds ${MAX_RELEASE_TITLE_CHARS} characters (${trimmed.length}).`);
  }

  const normalizedExpected = expectedVersion !== null && expectedVersion !== undefined
    ? normalizeSemver(String(expectedVersion))
    : null;
  if (expectedVersion !== null && expectedVersion !== undefined && !normalizedExpected) {
    errors.push(`Invalid expected semver version: "${expectedVersion}".`);
  }

  let detectedVersion = null;
  if (normalizedExpected) {
    const escaped = normalizedExpected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const verRe = new RegExp(`\\bv${escaped}\\b`);
    if (!verRe.test(trimmed)) {
      errors.push(`Release title must include the release version "v${normalizedExpected}".`);
    } else {
      detectedVersion = normalizedExpected;
    }
  } else {
    const m = trimmed.match(/\bv(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/);
    if (!m) {
      errors.push('Release title must include a semver tag like "v0.9.0".');
    } else {
      detectedVersion = m[1];
    }
  }

  const headline = extractHeadlineFromTitle(trimmed, normalizedExpected || detectedVersion);
  const nonWsLen = headline.replace(/\s+/g, '').length;
  const wordCount = countMeaningfulWords(headline);
  const normalizedLower = headline.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  if (!headline) {
    errors.push(
      'Release title contains only the product name and/or version number; add a descriptive headline (e.g., "CrewFlashMob v0.9.0 — First-Principles Brainstorm & Embedded Micro-Spark").',
    );
  } else {
    if (GENERIC_PLACEHOLDER_HEADLINES.has(normalizedLower)) {
      errors.push(`Release title headline "${headline}" is a generic placeholder; describe the actual features or fixes shipped.`);
    }
    if (wordCount < MIN_HEADLINE_WORDS) {
      errors.push(
        `Release title headline "${headline}" is too brief (${wordCount} meaningful words; require at least ${MIN_HEADLINE_WORDS} words describing what shipped).`,
      );
    }
    if (nonWsLen < MIN_HEADLINE_NON_WS_CHARS) {
      errors.push(
        `Release title headline "${headline}" is too short (${nonWsLen} non-whitespace chars; require at least ${MIN_HEADLINE_NON_WS_CHARS}).`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    title: trimmed,
    version: detectedVersion || normalizedExpected,
    headline,
    wordCount,
    errors,
  };
}

function validateReleaseNotes(notes, expectedVersion = null) {
  const errors = [];
  if (typeof notes !== 'string' || !notes.trim()) {
    return {
      ok: false,
      errors: ['Release notes must be non-empty Markdown written explicitly (never bare --generate-notes).'],
    };
  }
  const trimmed = notes.trim();
  if (trimmed.length < 120) {
    errors.push(`Release notes are too short (${trimmed.length} chars; require >= 120 chars with highlights and verification).`);
  }
  if (!/^##\s+What's Changed\b/m.test(trimmed)) {
    errors.push('Release notes must include a "## What\'s Changed" section.');
  }
  if (!/(?:^#{2,3}\s+Verification\b|\*\*Verification\*\*|Verification:)/im.test(trimmed)) {
    errors.push('Release notes must include a Verification section with concrete test results.');
  }
  if (!/(?:\*\*Full Changelog\*\*|\/compare\/v\d+\.\d+\.\d+)/i.test(trimmed)) {
    errors.push('Release notes must include a compare link / "**Full Changelog**" line.');
  }
  if (!trimmed.includes(BUILT_WITH_CREW_BADGE)) {
    errors.push(`Release notes must include the Built with The Crew badge: ${BUILT_WITH_CREW_BADGE}`);
  }
  const normalizedExpected = expectedVersion ? normalizeSemver(String(expectedVersion)) : null;
  if (normalizedExpected && !trimmed.includes(normalizedExpected)) {
    errors.push(`Release notes must reference version ${normalizedExpected}.`);
  }
  return {
    ok: errors.length === 0,
    errors,
  };
}

function validateManifestVersionLockstep(repoRoot = REPO_ROOT, expectedVersion = null) {
  const resolvedRoot = path.resolve(repoRoot);
  const errors = [];
  const versions = {};

  const pkgPath = path.join(resolvedRoot, 'package.json');
  assertNoAncestorSymlinks(pkgPath, 'package.json', resolvedRoot);
  assertNotSymlinkIfExists(pkgPath, 'package.json');
  const pkgJson = JSON.parse(readRegularFileBounded(pkgPath, MAX_MANIFEST_BYTES, 'package.json'));
  const targetVersion = expectedVersion ? normalizeSemver(String(expectedVersion)) : normalizeSemver(pkgJson.version);

  if (!targetVersion) {
    errors.push(`Invalid package.json version: "${pkgJson.version}".`);
  }

  for (const spec of VERSIONED_MANIFESTS) {
    const relFile = spec.filePath || spec.path;
    const fullPath = path.join(resolvedRoot, relFile);
    try {
      assertNoAncestorSymlinks(fullPath, relFile, resolvedRoot);
      assertNotSymlinkIfExists(fullPath, relFile);
      const parsed = JSON.parse(readRegularFileBounded(fullPath, MAX_MANIFEST_BYTES, relFile));
      const found = spec.readVersion(parsed);
      versions[spec.path] = found ?? null;
      if (targetVersion && found !== targetVersion) {
        errors.push(`Manifest ${spec.path} version "${found}" does not match target "${targetVersion}".`);
      }
    } catch (err) {
      errors.push(`Failed to read manifest ${spec.path}: ${err.message}`);
    }
  }

  return {
    ok: errors.length === 0,
    version: targetVersion,
    checkedCount: VERSIONED_MANIFESTS.length,
    versions,
    errors,
  };
}

function parseCliArgs(argv) {
  const args = {
    mode: 'check',
    title: '',
    version: '',
    tag: '',
    notesFile: '',
    notesEnv: '',
    dryRun: false,
    json: false,
    repoRoot: REPO_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--check') args.mode = 'check';
    else if (tok === '--publish') args.mode = 'publish';
    else if (tok === '--dry-run') args.dryRun = true;
    else if (tok === '--json') args.json = true;
    else if (tok === '--title' && i + 1 < argv.length) args.title = argv[++i];
    else if (tok === '--version' && i + 1 < argv.length) args.version = argv[++i];
    else if (tok === '--tag' && i + 1 < argv.length) args.tag = argv[++i];
    else if (tok === '--notes-file' && i + 1 < argv.length) args.notesFile = argv[++i];
    else if (tok === '--notes-env' && i + 1 < argv.length) args.notesEnv = argv[++i];
    else if (tok === '--repo-root' && i + 1 < argv.length) args.repoRoot = path.resolve(argv[++i]);
    else if (tok === '--help' || tok === '-h') args.mode = 'help';
    else throw new Error(`Unknown argument: ${tok}`);
  }
  return args;
}

function emitOutput(payload, asJson) {
  if (asJson) {
    let serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_GATE_JSON_BYTES) {
      const compact = {
        ok: payload.ok,
        mode: payload.mode,
        version: payload.version || null,
        errors: Array.isArray(payload.errors) ? payload.errors.slice(0, 12) : [],
      };
      serialized = JSON.stringify(compact);
    }
    process.stdout.write(`${serialized}\n`);
    return;
  }
  if (payload.ok) {
    process.stdout.write(`PASS: release gate succeeded (${payload.mode}${payload.version ? ` v${payload.version}` : ''})\n`);
  } else {
    process.stderr.write(`FAIL: release gate blocked (${payload.mode})\n`);
    for (const err of payload.errors) {
      process.stderr.write(`  - ${err}\n`);
    }
  }
}

function runCli(argv = process.argv.slice(2), env = process.env) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    emitOutput({ ok: false, mode: 'parse', errors: [err.message] }, argv.includes('--json'));
    return 2;
  }

  if (args.mode === 'help') {
    process.stdout.write(
      [
        'Usage:',
        '  node scripts/release-gate.js --check --title "<title>" [--version <vX.Y.Z>] [--notes-file <path> | --notes-env <ENV>] [--json]',
        '  node scripts/release-gate.js --publish --tag <vX.Y.Z> --title "<title>" --notes-file <path> [--dry-run] [--json]',
        '',
        'Example title:',
        '  "CrewFlashMob v0.9.0 — First-Principles Brainstorm, Embedded Micro-Spark & Prompt Compiler"',
      ].join('\n') + '\n',
    );
    return 0;
  }

  const versionInput = args.version || args.tag || null;
  const titleCheck = validateReleaseTitle(args.title, versionInput);
  const errors = [...titleCheck.errors];

  let notesCheck = null;
  let notesContent = null;
  if (args.notesFile) {
    try {
      const resolvedNotes = path.resolve(args.notesFile);
      assertNoAncestorSymlinks(resolvedNotes, 'notes-file');
      assertNotSymlinkIfExists(resolvedNotes, 'notes-file');
      notesContent = readRegularFileBounded(resolvedNotes, MAX_RELEASE_NOTES_BYTES, 'notes-file');
      notesCheck = validateReleaseNotes(notesContent, versionInput || titleCheck.version);
      errors.push(...notesCheck.errors);
    } catch (err) {
      errors.push(`Unable to read --notes-file: ${err.message}`);
    }
  } else if (args.notesEnv) {
    notesContent = typeof env[args.notesEnv] === 'string' ? env[args.notesEnv] : '';
    notesCheck = validateReleaseNotes(notesContent, versionInput || titleCheck.version);
    errors.push(...notesCheck.errors);
  } else if (args.mode === 'publish') {
    errors.push('--publish requires --notes-file <path> with explicit written Markdown release notes.');
  }

  let manifestCheck = null;
  if (args.mode === 'publish') {
    if (!args.tag || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(args.tag)) {
      errors.push('--publish requires a valid semver --tag like "v0.9.0".');
    }
    manifestCheck = validateManifestVersionLockstep(args.repoRoot, args.tag || versionInput);
    errors.push(...manifestCheck.errors);
  }

  if (errors.length > 0) {
    emitOutput(
      {
        ok: false,
        mode: args.mode,
        version: titleCheck.version || normalizeSemver(versionInput),
        titleCheck,
        ...(notesCheck ? { notesCheck } : {}),
        ...(manifestCheck ? { manifestCheck: { ok: manifestCheck.ok, version: manifestCheck.version, checkedCount: manifestCheck.checkedCount } } : {}),
        errors,
      },
      args.json,
    );
    return 1;
  }

  if (args.mode === 'publish' && !args.dryRun) {
    try {
      execFileSync('npm', ['run', 'test:release'], {
        cwd: args.repoRoot,
        stdio: args.json ? 'pipe' : 'inherit',
        env,
      });
    } catch (err) {
      errors.push(`npm run test:release failed before publish: ${err.message}`);
      emitOutput({ ok: false, mode: args.mode, version: titleCheck.version, errors }, args.json);
      return 1;
    }

    try {
      const ghArgs = ['release', 'create', args.tag, '--title', titleCheck.title, '--notes-file', path.resolve(args.notesFile)];
      execFileSync('gh', ghArgs, {
        cwd: args.repoRoot,
        stdio: args.json ? 'pipe' : 'inherit',
        env,
      });
    } catch (err) {
      errors.push(`gh release create failed: ${err.message}`);
      emitOutput({ ok: false, mode: args.mode, version: titleCheck.version, errors }, args.json);
      return 1;
    }
  }

  emitOutput(
    {
      ok: true,
      mode: args.mode,
      dryRun: args.dryRun,
      version: titleCheck.version,
      title: titleCheck.title,
      headline: titleCheck.headline,
      wordCount: titleCheck.wordCount,
      ...(notesCheck ? { notesOk: notesCheck.ok } : {}),
      ...(manifestCheck ? { manifestsChecked: manifestCheck.checkedCount } : {}),
      errors: [],
    },
    args.json,
  );
  return 0;
}

if (require.main === module) {
  process.exit(runCli(process.argv.slice(2), process.env));
}

module.exports = {
  BUILT_WITH_CREW_BADGE,
  MAX_RELEASE_TITLE_CHARS,
  MIN_HEADLINE_WORDS,
  MIN_HEADLINE_NON_WS_CHARS,
  VERSIONED_MANIFESTS,
  normalizeSemver,
  extractHeadlineFromTitle,
  validateReleaseTitle,
  validateReleaseNotes,
  validateManifestVersionLockstep,
  runCli,
};
