'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertNoAncestorSymlinks } = require('../lib/fs-safe');
const { planFlashmob } = require('../lib/flashmob');
const {
  MAX_SEMANTIC_OUTPUT_BYTES,
  capSemanticReport,
} = require('../lib/semantic-overlap');
const {
  MAX_SLICE_AUDIT_OUTPUT_BYTES,
  capSliceAuditReport,
} = require('../lib/slice-audit');
const {
  MAX_TELEMETRY_OUTPUT_BYTES,
  capSummaryReport,
  capRecommendReport,
} = require('../lib/wave-telemetry');
const {
  MAX_BOARD_AUDIT_OUTPUT_BYTES,
  capBoardAuditReport,
} = require('../lib/board-audit');
const {
  MAX_DOCTOR_OUTPUT_BYTES,
  MAX_DATASET_QUERY_OUTPUT_BYTES,
  DEFAULT_FENCE_MAX_BYTES,
  capDoctorReport,
  runDoctor,
} = require('../lib/crew-infra');
const { buildAntigravityDiscoveryBridgeBody } = require('../scripts/antigravity-mode');
const { runCli } = require('../bin/crew-flashmob');

const ROOT = path.resolve(__dirname, '..');
const MAX_SKILL_DESCRIPTION_BYTES = 140;
const MAX_CONTEXT_FILE_BYTES = 24 * 1024; // 24 KiB hard ceiling
const MAX_DEFAULT_JSON_BYTES = 8192; // 8 KiB default query/report cap

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function listJsFiles(relDir) {
  const fullDir = path.join(ROOT, relDir);
  return fs
    .readdirSync(fullDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.posix.join(relDir, entry.name))
    .sort();
}

function parseFrontmatter(markdown, label) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  assert.ok(normalized.startsWith('---\n'), `${label}: missing opening YAML frontmatter delimiter`);
  const endIdx = normalized.indexOf('\n---\n', 4);
  assert.ok(endIdx > 4, `${label}: missing closing YAML frontmatter delimiter`);
  const block = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);
  return { block, body };
}

function assertNoInlineDatasetBlobs(text, label) {
  const normalized = text.replace(/\r\n/g, '\n');

  // Reject oversized fenced JSON/CSV/TSV blocks (> 2 KiB) that resemble embedded datasets
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRe.exec(normalized)) !== null) {
    const lang = (match[1] || '').toLowerCase();
    const content = match[2] || '';
    if (['json', 'jsonl', 'ndjson', 'csv', 'tsv'].includes(lang)) {
      assert.ok(
        Buffer.byteLength(content, 'utf8') <= 2048,
        `${label}: fenced ${lang} block exceeds 2 KiB (${Buffer.byteLength(content, 'utf8')} B) — inline dataset blob not allowed`,
      );
    }
    if (lang === 'csv' || lang === 'tsv') {
      const nonEmptyLines = content.split('\n').filter((l) => l.trim().length > 0);
      assert.ok(
        nonEmptyLines.length < 10,
        `${label}: fenced ${lang} block has ${nonEmptyLines.length} rows — inline dataset table not allowed`,
      );
    }
  }

  // Reject long raw CSV/JSONL runs outside code fences (>= 12 consecutive comma-separated rows)
  let consecutiveCsvRows = 0;
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    const commaCount = (trimmed.match(/,/g) || []).length;
    if (
      trimmed.length > 0 &&
      !trimmed.startsWith('|') &&
      !trimmed.startsWith('-') &&
      !trimmed.startsWith('#') &&
      commaCount >= 4 &&
      !/\s{2,}/.test(trimmed)
    ) {
      consecutiveCsvRows += 1;
      assert.ok(
        consecutiveCsvRows < 12,
        `${label}: detected >= 12 consecutive CSV-like rows — inline dataset not allowed`,
      );
    } else {
      consecutiveCsvRows = 0;
    }
  }
}

function assertChromeCdpFlagsSafe(sourceText, label) {
  const chromeTriggerRe = /\b(?:google-chrome|chromium(?:-browser)?|chrome-headless-shell|headless-shell)\b|--remote-debugging-port\b/i;
  if (!chromeTriggerRe.test(sourceText)) {
    return;
  }
  assert.match(
    sourceText,
    /--use-mock-keychain/,
    `${label}: Chrome/CDP launcher reference must include --use-mock-keychain`,
  );
  assert.match(
    sourceText,
    /--password-store=basic/,
    `${label}: Chrome/CDP launcher reference must include --password-store=basic`,
  );
}

test('all skills/*/SKILL.md and sibling openai.yaml satisfy minimal standby context-cost invariants', () => {
  const skillsDir = path.join(ROOT, 'skills');
  const skillNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(skillNames, ['crew', 'crew-flashmob', 'crew-mob', 'crew-plan']);

  for (const skillName of skillNames) {
    const skillDir = path.join(skillsDir, skillName);
    const skillMdRel = `skills/${skillName}/SKILL.md`;
    const skillMdPath = path.join(ROOT, skillMdRel);
    const openaiYamlRel = `skills/${skillName}/agents/openai.yaml`;
    const openaiYamlPath = path.join(ROOT, openaiYamlRel);

    assertNoAncestorSymlinks(skillMdPath, skillMdRel, ROOT);
    const mdStat = fs.lstatSync(skillMdPath);
    assert.equal(mdStat.isSymbolicLink(), false, `${skillMdRel} must not be a symlink`);
    assert.equal(mdStat.isFile(), true, `${skillMdRel} must be a regular file`);

    const raw = fs.readFileSync(skillMdPath, 'utf8');
    const totalBytes = Buffer.byteLength(raw, 'utf8');
    assert.ok(
      totalBytes > 0 && totalBytes <= MAX_CONTEXT_FILE_BYTES,
      `${skillMdRel} must be <= ${MAX_CONTEXT_FILE_BYTES} bytes, got ${totalBytes}`,
    );

    const { block, body } = parseFrontmatter(raw, skillMdRel);

    // Single-line description <= 140 UTF-8 bytes (reject multiline scalars | or > or indented continuations)
    const lines = block.split('\n');
    const descIdx = lines.findIndex((line) => /^description:\s*/.test(line));
    assert.ok(descIdx >= 0, `${skillMdRel}: missing description frontmatter field`);
    const descLine = lines[descIdx];
    const descValue = descLine.replace(/^description:\s*/, '').trim();
    assert.ok(descValue.length > 0, `${skillMdRel}: description must be non-empty`);
    assert.equal(
      /^[|>][+-]?$/.test(descValue),
      false,
      `${skillMdRel}: description must be single-line (no YAML block scalar)`,
    );
    if (descIdx + 1 < lines.length) {
      assert.equal(
        /^\s+\S/.test(lines[descIdx + 1]),
        false,
        `${skillMdRel}: description must not wrap across multiple lines`,
      );
    }
    const descBytes = Buffer.byteLength(descValue, 'utf8');
    assert.ok(
      descBytes <= MAX_SKILL_DESCRIPTION_BYTES,
      `${skillMdRel}: description is ${descBytes} UTF-8 bytes (limit ${MAX_SKILL_DESCRIPTION_BYTES})`,
    );

    // Explicit invocation only
    assert.match(
      block,
      /^disable-model-invocation:\s*true$/m,
      `${skillMdRel}: frontmatter must declare disable-model-invocation: true`,
    );

    // Zero inline dataset blobs
    assertNoInlineDatasetBlobs(body, skillMdRel);

    // Sibling agents/openai.yaml parity
    assertNoAncestorSymlinks(openaiYamlPath, openaiYamlRel, ROOT);
    const ymlStat = fs.lstatSync(openaiYamlPath);
    assert.equal(ymlStat.isSymbolicLink(), false, `${openaiYamlRel} must not be a symlink`);
    assert.equal(ymlStat.isFile(), true, `${openaiYamlRel} must be a regular file`);
    const ymlRaw = fs.readFileSync(openaiYamlPath, 'utf8');
    assert.ok(Buffer.byteLength(ymlRaw, 'utf8') <= 2048, `${openaiYamlRel} must stay compact (<= 2 KiB)`);
    assert.match(ymlRaw, /^policy:\s*$/m, `${openaiYamlRel}: missing policy block`);
    assert.match(
      ymlRaw,
      /^\s+allow_implicit_invocation:\s*false\s*$/m,
      `${openaiYamlRel}: must declare policy.allow_implicit_invocation: false`,
    );

    // Ensure no dataset artifacts (.csv, .tsv, .jsonl, .sqlite, .db) live under skills/<skill>/
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(child);
        } else {
          assert.equal(
            /\.(?:csv|tsv|jsonl|ndjson|sqlite|sqlite3|db)$/i.test(entry.name),
            false,
            `Unexpected dataset file in skills tree: ${path.relative(ROOT, child)}`,
          );
          assert.ok(
            fs.lstatSync(child).size <= MAX_CONTEXT_FILE_BYTES,
            `File in skills tree exceeds 24 KiB: ${path.relative(ROOT, child)}`,
          );
        }
      }
    };
    walk(skillDir);
  }

  // Negative self-checks proving inline dataset blob detection fails closed
  assert.throws(
    () => assertNoInlineDatasetBlobs(`\`\`\`json\n${'{"k":"v"},'.repeat(250)}\n\`\`\``, 'bad-json-blob'),
    /inline dataset blob not allowed/,
  );
  assert.throws(
    () =>
      assertNoInlineDatasetBlobs(
        `\`\`\`csv\n${Array.from({ length: 12 }, (_, i) => `m${i},1,2,3,4`).join('\n')}\n\`\`\``,
        'bad-csv-blob',
      ),
    /inline dataset table not allowed/,
  );
});

test('AGENTS.md and rules/AGENTS.md stay <= 24 KiB and rules/AGENTS.md matches Antigravity bridge generator', () => {
  const agentsMdPath = path.join(ROOT, 'AGENTS.md');
  const rulesAgentsMdPath = path.join(ROOT, 'rules', 'AGENTS.md');

  for (const [rel, full] of [
    ['AGENTS.md', agentsMdPath],
    ['rules/AGENTS.md', rulesAgentsMdPath],
  ]) {
    assertNoAncestorSymlinks(full, rel, ROOT);
    const st = fs.lstatSync(full);
    assert.equal(st.isSymbolicLink(), false, `${rel} must not be a symlink`);
    assert.equal(st.isFile(), true, `${rel} must be a regular file`);
    assert.ok(st.size > 0 && st.size <= MAX_CONTEXT_FILE_BYTES, `${rel} must be <= ${MAX_CONTEXT_FILE_BYTES} bytes`);
    assertNoInlineDatasetBlobs(fs.readFileSync(full, 'utf8'), rel);
  }

  const actualRulesBuf = fs.readFileSync(rulesAgentsMdPath);
  const expectedRulesBuf = Buffer.from(`${buildAntigravityDiscoveryBridgeBody('skills')}\n`, 'utf8');
  assert.equal(
    Buffer.compare(actualRulesBuf, expectedRulesBuf),
    0,
    'rules/AGENTS.md must be byte-identical to buildAntigravityDiscoveryBridgeBody("skills") + "\\n"',
  );
});

test('all 11 versioned manifests stay in lockstep, crew-persona.json.tooling is repo-contained, and zero custom plugin agents/ exist', () => {
  const pkg = readJson('package.json');
  const version = pkg.version;
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);

  const versionChecks = [
    ['package.json', pkg.version],
    ['plugin.json', readJson('plugin.json').version],
    ['crew-persona.json', readJson('crew-persona.json').version],
    ['gemini-extension.json', readJson('gemini-extension.json').version],
    ['.claude-plugin/plugin.json', readJson('.claude-plugin/plugin.json').version],
    ['.claude-plugin/marketplace.json', readJson('.claude-plugin/marketplace.json').plugins[0].version],
    ['.codex-plugin/plugin.json', readJson('.codex-plugin/plugin.json').version],
    ['.cursor-plugin/plugin.json', readJson('.cursor-plugin/plugin.json').version],
    ['.cursor-plugin/marketplace.json (root)', readJson('.cursor-plugin/marketplace.json').version],
    ['.cursor-plugin/marketplace.json (plugins[0])', readJson('.cursor-plugin/marketplace.json').plugins[0].version],
    ['.grok-plugin/marketplace.json', readJson('.grok-plugin/marketplace.json').plugins[0].version],
    ['.github/plugin/plugin.json', readJson('.github/plugin/plugin.json').version],
  ];

  for (const [label, manifestVersion] of versionChecks) {
    assert.equal(manifestVersion, version, `${label} version drift: expected ${version}, got ${manifestVersion}`);
  }

  // Zero custom plugin agents/ directory or manifest declarations (Antigravity 1x discipline)
  assert.equal(
    fs.existsSync(path.join(ROOT, 'agents')),
    false,
    'Repository root must not ship a custom plugin agents/ directory',
  );
  for (const manifestRel of [
    'plugin.json',
    'crew-persona.json',
    'gemini-extension.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    '.github/plugin/plugin.json',
  ]) {
    const manifest = readJson(manifestRel);
    assert.equal(
      Object.prototype.hasOwnProperty.call(manifest, 'agents'),
      false,
      `${manifestRel} must not declare custom "agents" (CrewFlashMob is skills-only)`,
    );
  }

  // crew-persona.json.tooling strict repo-containment checks
  const persona = readJson('crew-persona.json');
  assert.ok(persona.tooling && typeof persona.tooling === 'object', 'crew-persona.json.tooling must exist');
  const declaredPaths = [
    persona.tooling.engine.cli,
    ...persona.tooling.engine.modules,
    persona.tooling.toolInstaller.script,
  ];
  for (const relPath of declaredPaths) {
    assert.equal(typeof relPath, 'string');
    assert.equal(relPath.startsWith('/'), false, `tooling path must be relative: ${relPath}`);
    assert.equal(relPath.startsWith('~'), false, `tooling path must not reference home (~): ${relPath}`);
    assert.equal(relPath.includes('..'), false, `tooling path must not traverse parent dirs: ${relPath}`);
    assert.equal(relPath.includes('\\'), false, `tooling path must use POSIX separators: ${relPath}`);
    assert.equal(relPath.includes(':'), false, `tooling path must not contain drive/scheme colon: ${relPath}`);
    const full = path.resolve(ROOT, relPath);
    const relBack = path.relative(ROOT, full);
    assert.ok(relBack.length > 0 && !relBack.startsWith('..') && !path.isAbsolute(relBack));
    assertNoAncestorSymlinks(full, `crew-persona.json.tooling:${relPath}`, ROOT);
    const st = fs.lstatSync(full);
    assert.equal(st.isSymbolicLink(), false, `tooling path must not be a symlink: ${relPath}`);
    assert.equal(st.isFile(), true, `tooling path must be a regular file: ${relPath}`);
  }
  assert.ok(
    Number.isInteger(persona.tooling.engine.maxOutputBytes) &&
      persona.tooling.engine.maxOutputBytes > 0 &&
      persona.tooling.engine.maxOutputBytes <= MAX_DEFAULT_JSON_BYTES,
    `tooling.engine.maxOutputBytes must be in 1..${MAX_DEFAULT_JSON_BYTES}`,
  );
});

test('static safety scan over lib/, bin/, and scripts/install-tools.js confirms zero shell:true, zero pipe-to-shell, and safe Chrome/CDP flags', () => {
  const scannedFiles = [
    ...listJsFiles('lib'),
    ...listJsFiles('bin'),
    'scripts/install-tools.js',
  ];
  assert.ok(scannedFiles.length >= 10, `Expected at least 10 JS files to scan, got ${scannedFiles.length}`);

  for (const relPath of scannedFiles) {
    const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8');

    assert.equal(
      /\bshell\s*:\s*true\b/.test(source),
      false,
      `${relPath}: forbidden "shell: true" detected`,
    );
    assert.equal(
      /\b(?:curl|wget)\b[^\n|]*\|\s*(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\b/i.test(source),
      false,
      `${relPath}: forbidden curl|sh or wget|sh pipe detected`,
    );
    const localHome = os.homedir();
    if (localHome && localHome.length > 1) {
      assert.equal(
        source.includes(localHome),
        false,
        `${relPath}: leaked local home directory detected`,
      );
    }
    const codeLinesOnly = source
      .split('\n')
      .filter((line) => !/^\s*(?:\/\/|\*)/.test(line))
      .join('\n');
    assert.equal(
      /\/Users\/[^/\s"'`]+\/|C:\\Users\\[^\\\s"'`]+\\/i.test(codeLinesOnly),
      false,
      `${relPath}: hardcoded user-home path detected in code`,
    );
    assertChromeCdpFlagsSafe(source, relPath);
  }

  // Negative self-checks proving the Chrome/CDP flag guardrail catches missing keychain flags
  assert.throws(
    () => assertChromeCdpFlagsSafe("spawn('chromium', ['--remote-debugging-port=9222'])", 'bad-cdp-1'),
    /--use-mock-keychain/,
  );
  assert.throws(
    () => assertChromeCdpFlagsSafe("spawn('google-chrome', ['--use-mock-keychain'])", 'bad-cdp-2'),
    /--password-store=basic/,
  );
  assert.doesNotThrow(
    () =>
      assertChromeCdpFlagsSafe(
        "spawn('chromium', ['--remote-debugging-port=9222', '--use-mock-keychain', '--password-store=basic'])",
        'good-cdp',
      ),
  );
});

test('lib/flashmob.js planFlashmob schema stays parity-locked when semantic checking is off, and all engines enforce <= 8 KiB JSON caps', () => {
  const req = {
    name: 'parity-guard',
    host: 'antigravity',
    slices: [
      {
        id: 'writer-a',
        lane: 'implement',
        summary: 'Implement core parity helper',
        owns: ['lib/flashmob.js'],
        writes: true,
        doneWhen: 'npm test exits 0',
      },
      {
        id: 'writer-b',
        lane: 'experience',
        summary: 'Update CLI prompt formatting',
        owns: ['skills/crew-plan/SKILL.md'],
        writes: true,
        doneWhen: 'skill checks exit 0',
      },
    ],
  };

  const plan = planFlashmob(req);
  assert.deepEqual(Object.keys(plan), [
    'name',
    'host',
    'coordinatorDoesTheWork',
    'separateWorkingCopies',
    'hostRule',
    'gitTrailer',
    'provenanceBadge',
    'members',
    'board',
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'semanticCheck'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'semanticWarnings'), false);
  assert.deepEqual(Object.keys(plan.members[0]), [
    'handle',
    'kind',
    'personaId',
    'displayName',
    'role',
    'ephemeral',
    'skill',
    'basisPersona',
    'writes',
    'writesForcedOff',
    'spawn',
    'owns',
    'mustNotTouch',
    'doneWhen',
    'brief',
    'checks',
  ]);

  // CLI `plan --json` without `--semantic-check` must emit identical top-level keys to planFlashmob
  const cliRes = runCli(['plan', '--json'], {
    readStdin: () => JSON.stringify(req),
    cwd: ROOT,
  });
  assert.equal(cliRes.ok, true);
  const parsedCliPlan = JSON.parse(cliRes.stdout);
  assert.deepEqual(Object.keys(parsedCliPlan), Object.keys(plan));
  assert.equal(Object.prototype.hasOwnProperty.call(parsedCliPlan, 'semanticCheck'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedCliPlan, 'semanticWarnings'), false);

  // Verify default cap constants across every upgraded engine
  assert.equal(MAX_SEMANTIC_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_SLICE_AUDIT_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_TELEMETRY_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_BOARD_AUDIT_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_DOCTOR_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_DATASET_QUERY_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(DEFAULT_FENCE_MAX_BYTES, MAX_DEFAULT_JSON_BYTES);

  // Stress-test every runtime capper with oversized (> 25 KiB) synthetic reports
  const bloatedSemantic = capSemanticReport({
    engine: 'fallback',
    graphPath: null,
    scannedFiles: 300,
    warnings: Array.from({ length: 180 }, (_, i) => ({
      severity: 'warn',
      score: 100 - (i % 20),
      sliceA: `slice-${i}`,
      sliceB: `slice-${i + 1}`,
      fileA: `src/module_${i}.js`,
      fileB: `src/module_${i + 1}.js`,
      symbol: `sharedHelperSymbol_${i}_${'x'.repeat(40)}`,
      reason: 'Cross-slice import edge detected during semantic check',
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedSemantic), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedSemantic.truncated, true);

  const bloatedSliceAudit = capSliceAuditReport({
    schemaVersion: 1,
    ok: false,
    handle: 'writer-a',
    baseRef: 'HEAD',
    violations: Array.from({ length: 160 }, (_, i) => ({
      code: 'OUTSIDE_OWNED_PATH',
      severity: 'error',
      handle: 'writer-a',
      path: `src/unowned/file_${i}_${'b'.repeat(50)}.js`,
      message: 'Modified path outside declared owns[]',
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedSliceAudit), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedSliceAudit.truncated, true);

  const bloatedSummary = capSummaryReport({
    schemaVersion: 1,
    backend: 'node:sqlite',
    totalEvents: 250,
    acceptedSlices: 200,
    rejectedSlices: 50,
    totalRetries: 30,
    medianDurationMs: 1200,
    p95DurationMs: 4800,
    totalTokensIn: 500000,
    totalTokensOut: 120000,
    totalCostUsd: 1.25,
    costPerAcceptedSliceUsd: 0.00625,
    flashmobs: Array.from({ length: 140 }, (_, i) => ({
      flashmob: `fm-${i}-${'p'.repeat(40)}`,
      events: 10,
      accepted: 8,
      rejected: 2,
      retries: 1,
      medianDurationMs: 1100,
      totalCostUsd: 0.05,
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedSummary), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedSummary.truncated, true);

  const bloatedRecommend = capRecommendReport({
    schemaVersion: 1,
    backend: 'node:sqlite',
    sampleSize: 200,
    sliceSizing: {
      flaggedSlices: Array.from({ length: 80 }, (_, i) => ({
        personaId: `neckbeard-${i}`,
        filesOwnedCount: 15,
        rejectionRate: 0.45,
        detail: `Oversized slice ${'s'.repeat(60)}`,
      })),
    },
    reviewerPairing: {
      matrix: [],
      recommendedPairings: Array.from({ length: 60 }, (_, i) => ({
        writerFamily: `family-a-${i}`,
        verifierFamily: `family-b-${i}`,
        rejectionRate: 0.25,
      })),
    },
    recommendations: Array.from({ length: 120 }, (_, i) => ({
      kind: 'slice-sizing',
      severity: 'warn',
      title: `Split oversized slice ${i}`,
      detail: `Observed elevated retry/rejection rate across ${'d'.repeat(80)}`,
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedRecommend), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedRecommend.truncated, true);

  const bloatedBoardAudit = capBoardAuditReport({
    schemaVersion: 1,
    flashmob: 'stress-board',
    boardPath: '.crew/flashmob/stress-board/board.md',
    readyToLand: false,
    missingWorkers: Array.from({ length: 80 }, (_, i) => `worker-${i}-${'w'.repeat(20)}`),
    missingVerifiers: Array.from({ length: 80 }, (_, i) => `verifier-${i}-${'v'.repeat(20)}`),
    unverifiedSlices: Array.from({ length: 80 }, (_, i) => `slice-${i}-${'s'.repeat(20)}`),
    reviewRoundsExceeded: [],
    unknownSenders: Array.from({ length: 140 }, (_, i) => ({
      number: i + 2,
      from: `spoof-${i}-${'z'.repeat(20)}`,
      to: 'coordinator',
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedBoardAudit), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedBoardAudit.truncated, true);

  const bloatedDoctor = capDoctorReport({
    schemaVersion: 1,
    ok: false,
    enclaveMode: false,
    harness: 'antigravity',
    antigravity1xClean: false,
    tools: {},
    graph: { present: false },
    telemetry: { present: false },
    datasets: {},
    warnings: Array.from({ length: 160 }, (_, i) => `Doctor warning ${i}: ${'w'.repeat(80)}`),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedDoctor), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedDoctor.truncated, true);

  // Live runDoctor on the repo itself must stay strictly <= 8 KiB
  const liveDoctor = runDoctor({ cwd: ROOT });
  assert.ok(
    Buffer.byteLength(JSON.stringify(liveDoctor), 'utf8') <= MAX_DEFAULT_JSON_BYTES,
    'live runDoctor({ cwd: ROOT }) exceeded 8 KiB',
  );
  assert.equal(liveDoctor.antigravity1xClean, true);
});
