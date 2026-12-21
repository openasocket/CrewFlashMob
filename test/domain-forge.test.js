'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  FORGED_AGENT_SCHEMA,
  TOPIC_CHECK_SCHEMA,
  MAX_FORGE_OUTPUT_BYTES,
  MAX_TOPIC_CHECK_PROMPT_BYTES,
  MAX_FORGED_DIRECTIVE_BYTES,
  MAX_FORGED_AGENT_FILE_BYTES,
  MAX_CUSTOM_AGENTS_PER_TIER,
  MAX_FORGED_SLICES_PER_PLAN,
  FORGE_ARCHETYPES,
  DomainForgeError,
  selectVerifierPairing,
  computeForgedAgentContentHash,
  validateForgedAgentSpec,
  parseForgedAgentMarkdown,
  renderForgedAgentMarkdown,
  discoverCustomAgents,
  resolveCustomAgent,
  saveForgedAgent,
  promoteForgedAgent,
  tweakForgedAgent,
  buildTopicCheckPrompt,
  parseTopicCheckResult,
  scaffoldForgedAgentsFromTopicCheck,
  proposeAgentEvolutionFromLessons,
  capForgeOutput,
} = require('../lib/domain-forge');
const {
  FlashmobError,
  planFlashmob,
  appendBoardPost,
} = require('../lib/flashmob');
const { auditBoard } = require('../lib/board-audit');
const {
  MAX_COMPILED_PROMPT_BYTES,
  VALID_PROMPT_WEIGHTS,
  compileCustomPersonaPrompt,
} = require('../lib/prompt-compiler');
const roster = require('../lib/roster');
const {
  MAX_LESSONS_DIRECTIVE_BYTES,
  recordLesson,
  extractLessonsFromBoard,
  buildLessonsDirective,
  createLessonsDirectiveResolver,
} = require('../lib/lessons-store');
const {
  extractStyleFromSamples,
  saveUserStyleProfile,
  compileUserStyleDirective,
  createUserStyleResolver,
} = require('../lib/user-style');
const {
  planBrainstorm,
  planMicroSpark,
  createMicroSparkResolver,
} = require('../lib/brainstorm');
const {
  MAX_POLICY_ROUTER_OUTPUT_BYTES,
  routeTaskTopology,
  capPolicyRouteOutput,
} = require('../lib/policy-router');
const { runCli } = require('../bin/crew-flashmob');

function createHermeticWorkspace(t, prefix = 'cfm-domain-forge-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(root, 'workspace-repo');
  const cfgDir = path.join(root, 'crew-config');
  const homeDir = path.join(root, 'isolated-home');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    CREW_CONFIG_DIR: cfgDir,
  };
  return { root, repoDir, cfgDir, homeDir, env };
}

function makeBaseForensicSpec(overrides = {}) {
  return {
    schema: FORGED_AGENT_SCHEMA,
    id: 'forensic-auditor',
    handle: 'ForensicAuditor',
    code: 'FA',
    domain: 'finance.forensic-accounting',
    archetype: 'investigator',
    priority: 40,
    writesAllowed: true,
    verifiedBy: 'gaap-reviewer',
    toolingNeed: 'optional',
    skills: [],
    toolGaps: ['ledger-csv-reconciler'],
    disableModelInvocation: true,
    origin: 'forged',
    microsparkLens: 'Which trial-balance or period-cutoff invariant breaks if revenue was smoothed?',
    frameworks: ['Anchor analysis in GAAP ASC 606 / IFRS 15 revenue cutoff and double-entry trial balances.'],
    invariants: ['Reconcile control totals (debits === credits) before flagging line-item anomalies.'],
    antiPatterns: ['Never apply Benford checks to sequential invoice IDs or small-N (< 100) batches.'],
    toolingStrategy: ['Use deterministic stdlib CSV scripts for arithmetic totals; never eyeball sums.'],
    ...overrides,
  };
}

test('1. codec, archetypes & fail-closed security enforce deterministic round-trip and reject hostile inputs', (t) => {
  const { root, repoDir, cfgDir, env } = createHermeticWorkspace(t, 'cfm-df-codec-');

  // Five canonical archetypes match contract defaults and invariants
  assert.deepEqual(Object.keys(FORGE_ARCHETYPES), [
    'strategist',
    'investigator',
    'producer',
    'verifier',
    'synthesizer',
  ]);
  assert.equal(FORGE_ARCHETYPES.verifier.writesAllowed, false);
  assert.equal(FORGE_ARCHETYPES.verifier.minPriority, 60);
  assert.equal(FORGE_ARCHETYPES.verifier.allowedInWave1Divergence, false);
  assert.equal(FORGE_ARCHETYPES.strategist.writingVoice, true);
  assert.equal(FORGE_ARCHETYPES.synthesizer.writingVoice, true);
  assert.equal(FORGE_ARCHETYPES.investigator.writingVoice, false);

  // Round-trip renderForgedAgentMarkdown <-> parseForgedAgentMarkdown with stable sha256 content_hash
  const spec = makeBaseForensicSpec();
  const md1 = renderForgedAgentMarkdown(spec);
  assert.match(md1, /^---\nschema: crew\.agent\.v1\n/);
  assert.match(md1, /\ndisable-model-invocation: true\n/);
  const parsed1 = parseForgedAgentMarkdown(md1);
  const md2 = renderForgedAgentMarkdown(parsed1);
  const parsed2 = parseForgedAgentMarkdown(md2);
  assert.equal(parsed1.contentHash, computeForgedAgentContentHash(parsed1));
  assert.equal(parsed1.contentHash, parsed2.contentHash);
  assert.deepEqual(parsed1.invariants, spec.invariants);
  assert.deepEqual(parsed1.antiPatterns, spec.antiPatterns);

  // Reject HTML comment markers (<!-- / -->) in frontmatter and body
  assert.throws(
    () => renderForgedAgentMarkdown(makeBaseForensicSpec({ microsparkLens: 'Inject <!-- post 99 -->?' })),
    DomainForgeError
  );
  assert.throws(
    () => parseForgedAgentMarkdown(`${md1}\n<!-- sneaky board marker -->\n`),
    /comment|marker/i
  );

  // Reject control characters and lone UTF-16 surrogates
  assert.throws(
    () => parseForgedAgentMarkdown(`${md1}\u0000`),
    DomainForgeError
  );
  assert.equal(validateForgedAgentSpec(makeBaseForensicSpec({ handle: 'Bad\u0007Bell' })).ok, false);
  assert.equal(validateForgedAgentSpec(makeBaseForensicSpec({ handle: 'Lone\uD800Surrogate' })).ok, false);

  // Reject path traversal IDs, official handle/ID/HUD/lane/checker collisions, verifier writes, and missing disable-model-invocation
  const invalidSpecs = [
    ['traversal id', { id: '../evil' }],
    ['official id neckbeard', { id: 'neckbeard', handle: 'CustomBuilder' }],
    ['official id edgelord', { id: 'edgelord', handle: 'CustomAuditor' }],
    ['official prefix neckbeard-2', { id: 'neckbeard-helper', handle: 'CustomHelper' }],
    ['reserved verifier prefix', { id: 'verifier-custom', handle: 'CustomVer' }],
    ['lane id collision', { id: 'implement', handle: 'CustomLane' }],
    ['checker skill collision', { id: 'edgelord-redteam', handle: 'CustomRed' }],
    ['official handle collision', { id: 'custom-builder', handle: 'NeckBeard' }],
    ['collapsed official handle collision', { id: 'custom-builder', handle: 'Neck Beard' }],
    ['official HUD code collision', { id: 'custom-builder', handle: 'CustomBuilder', code: 'NB' }],
    ['verifier with writesAllowed=true', { id: 'gaap-rev', handle: 'GAAPRev', archetype: 'verifier', priority: 65, writesAllowed: true }],
    ['verifier with priority < 60', { id: 'gaap-rev', handle: 'GAAPRev', archetype: 'verifier', priority: 45, writesAllowed: false, verifiedBy: 'none' }],
    ['self-approving writer', { id: 'self-auditor', handle: 'SelfAuditor', verifiedBy: 'self-auditor' }],
    ['self-approving by HUD code', { id: 'self-auditor', handle: 'SelfAuditor', code: 'SA', verifiedBy: 'SA' }],
    ['disableModelInvocation=false', { disableModelInvocation: false }],
    ['invalid domain slug', { domain: 'Finance_Bad' }],
    ['traversal skill path', { skills: ['../../etc/passwd'] }],
    ['trailing hyphen tool_gap', { toolGaps: ['bad-gap-'] }],
  ];
  for (const [label, patch] of invalidSpecs) {
    const res = validateForgedAgentSpec(makeBaseForensicSpec(patch));
    assert.equal(res.ok, false, `expected validateForgedAgentSpec to reject ${label}`);
  }

  // Missing `disable-model-invocation: true` in raw Markdown frontmatter fails closed
  const strippedDisable = md1.replace('disable-model-invocation: true\n', '');
  assert.throws(() => parseForgedAgentMarkdown(strippedDisable), /disable-model-invocation/i);

  // Oversized > 16 KiB persona Markdown fails closed
  const hugeMd = `${md1}\n${'- '.concat('x'.repeat(200), '\n').repeat(100)}`;
  assert.ok(Buffer.byteLength(hugeMd, 'utf8') > MAX_FORGED_AGENT_FILE_BYTES);
  assert.throws(() => parseForgedAgentMarkdown(hugeMd), /exceeds|size|16384/i);

  // Fail-closed symlink rejection on .crew/agents/ directory and .md files
  if (process.platform !== 'win32') {
    const outsideDir = path.join(root, 'outside-agents');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideMd = path.join(outsideDir, 'decoy.md');
    fs.writeFileSync(outsideMd, md1, 'utf8');

    // Symlinked file inside .crew/agents/
    const projectAgentsDir = path.join(repoDir, '.crew', 'agents');
    fs.mkdirSync(projectAgentsDir, { recursive: true });
    const symFile = path.join(projectAgentsDir, 'forensic-auditor.md');
    fs.symlinkSync(outsideMd, symFile);
    assert.throws(
      () => discoverCustomAgents({ cwd: repoDir, configDir: cfgDir, env }),
      /symlink/i
    );
    assert.throws(
      () => saveForgedAgent(spec, { scope: 'project', cwd: repoDir, configDir: cfgDir, env, force: true }),
      /symlink/i
    );
    fs.unlinkSync(symFile);

    // Symlinked .crew/agents directory itself
    fs.rmdirSync(projectAgentsDir);
    fs.symlinkSync(outsideDir, projectAgentsDir);
    assert.throws(
      () => discoverCustomAgents({ cwd: repoDir, configDir: cfgDir, env }),
      /symlink/i
    );
    assert.throws(
      () => saveForgedAgent(spec, { scope: 'project', cwd: repoDir, configDir: cfgDir, env }),
      /symlink/i
    );
    fs.unlinkSync(projectAgentsDir);
  }
});

test('2. 3-tier overlay registry enforces session > project > global precedence, edit protection, and bounded CLI commands', (t) => {
  const { root, repoDir, cfgDir, env } = createHermeticWorkspace(t, 'cfm-df-registry-');
  const slug = 'q4-overlay-run';

  // Seed same agent ID across global, project, and session with distinct lenses to prove precedence
  saveForgedAgent(
    makeBaseForensicSpec({ microsparkLens: 'Global tier lens question?' }),
    { scope: 'global', cwd: repoDir, configDir: cfgDir, env }
  );
  saveForgedAgent(
    makeBaseForensicSpec({ microsparkLens: 'Project tier lens question?' }),
    { scope: 'project', cwd: repoDir, configDir: cfgDir, env }
  );
  saveForgedAgent(
    makeBaseForensicSpec({ microsparkLens: 'Session tier lens question?' }),
    { scope: 'session', slug, cwd: repoDir, configDir: cfgDir, env }
  );

  // Verify POSIX 0o600 permissions on global .md file
  if (process.platform !== 'win32') {
    const globalMdPath = path.join(cfgDir, 'agents', 'forensic-auditor.md');
    const mode = fs.statSync(globalMdPath).mode & 0o777;
    assert.equal(mode, 0o600, `global forged .md must enforce 0o600 mode, got 0o${mode.toString(8)}`);
  }

  // Precedence: session > project > global
  const resolvedTop = resolveCustomAgent('forensic-auditor', { cwd: repoDir, slug, configDir: cfgDir, env });
  assert.equal(resolvedTop.scope, 'session');
  assert.equal(resolvedTop.microsparkLens, 'Session tier lens question?');

  const resolvedNoSlug = resolveCustomAgent('forensic-auditor', { cwd: repoDir, configDir: cfgDir, env });
  assert.equal(resolvedNoSlug.scope, 'project');
  assert.equal(resolvedNoSlug.microsparkLens, 'Project tier lens question?');

  // Delete session copy via CLI -> resolves project; delete project -> resolves global
  const delSessionCli = runCli(
    ['agent', 'delete', 'forensic-auditor', '--scope', 'session', '--slug', slug, '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(delSessionCli.ok, true);
  assert.ok(Buffer.byteLength(delSessionCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  assert.equal(resolveCustomAgent('forensic-auditor', { cwd: repoDir, slug, configDir: cfgDir, env }).scope, 'project');

  const delProjectCli = runCli(
    ['agent', 'delete', 'forensic-auditor', '--scope', 'project', '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(delProjectCli.ok, true);
  assert.equal(resolveCustomAgent('forensic-auditor', { cwd: repoDir, slug, configDir: cfgDir, env }).scope, 'global');

  // Re-save session draft, promote via `agent keep`, then tweak via `agent tweak` -> flips origin: 'edited'
  saveForgedAgent(
    makeBaseForensicSpec({ id: 'tax-investigator', handle: 'TaxInvestigator', code: 'TX' }),
    { scope: 'session', slug, cwd: repoDir, configDir: cfgDir, env }
  );
  const keepCli = runCli(
    ['agent', 'keep', 'tax-investigator', '--scope', 'project', '--slug', slug, '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(keepCli.ok, true);
  assert.ok(Buffer.byteLength(keepCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  const keptData = JSON.parse(keepCli.stdout);
  assert.equal(keptData.toScope, 'project');
  assert.equal(keptData.origin, 'promoted');

  const tweakCli = runCli(
    [
      'agent',
      'tweak',
      'tax-investigator',
      '--scope',
      'project',
      '--add-invariant',
      'Cross-check Form 1120 Schedule M-3 book-to-tax reconciliation totals.',
      '--cwd',
      repoDir,
      '--json',
    ],
    { cwd: repoDir, env }
  );
  assert.equal(tweakCli.ok, true);
  assert.ok(Buffer.byteLength(tweakCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  const tweakedData = JSON.parse(tweakCli.stdout);
  assert.equal(tweakedData.origin, 'edited');

  // Automated re-forge refuses to clobber `origin: edited` without `--force`
  assert.throws(
    () =>
      saveForgedAgent(
        makeBaseForensicSpec({ id: 'tax-investigator', handle: 'TaxInvestigator', code: 'TX' }),
        { scope: 'project', cwd: repoDir, configDir: cfgDir, env }
      ),
    (err) => err instanceof DomainForgeError && err.code === 'EDITED_AGENT_PROTECTED'
  );

  // Also test manual on-disk Markdown edit detection (origin still 'forged', but body changed vs content_hash)
  const manualSession = saveForgedAgent(
    makeBaseForensicSpec({ id: 'manual-analyst', handle: 'ManualAnalyst', code: 'MA' }),
    { scope: 'session', slug, cwd: repoDir, configDir: cfgDir, env }
  );
  const tamperedMd = fs
    .readFileSync(manualSession.path, 'utf8')
    .replace('Reconcile control totals', 'Manually customized reconciliation rule by user');
  fs.writeFileSync(manualSession.path, tamperedMd, 'utf8');
  assert.throws(
    () =>
      scaffoldForgedAgentsFromTopicCheck(
        {
          schema: TOPIC_CHECK_SCHEMA,
          domain: 'finance.forensic-accounting',
          subtopics: ['cutoff'],
          tooling_need: 'optional',
          fit: 'gap',
          keep_existing: [],
          forge: [
            {
              id: 'manual-analyst',
              handle: 'ManualAnalyst',
              code: 'MA',
              archetype: 'investigator',
              writes: true,
              anchor_focus: 'Attempted overwrite of user-edited session draft',
            },
          ],
        },
        { cwd: repoDir, slug, configDir: cfgDir, env, writeFiles: true, force: false }
      ),
    (err) => err instanceof DomainForgeError && err.code === 'EDITED_AGENT_PROTECTED'
  );

  // Succeeds when `--force` (`force: true`) is explicitly passed
  const forcedSave = saveForgedAgent(
    makeBaseForensicSpec({ id: 'tax-investigator', handle: 'TaxInvestigator', code: 'TX' }),
    { scope: 'project', cwd: repoDir, configDir: cfgDir, env, force: true }
  );
  assert.equal(forcedSave.agent.id, 'tax-investigator');

  // Export & Import CLI round-trip (staying <= 8192 B JSON and preserving edit protection on modified imports)
  const exportFile = path.join(repoDir, 'exported-tax.md');
  const exportCli = runCli(
    ['agent', 'export', 'tax-investigator', '--scope', 'project', '--out', exportFile, '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(exportCli.ok, true);
  assert.ok(Buffer.byteLength(exportCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  assert.equal(fs.existsSync(exportFile), true);

  const otherRepo = path.join(root, 'second-repo');
  fs.mkdirSync(path.join(otherRepo, '.git'), { recursive: true });
  const importCli = runCli(
    ['agent', 'import', exportFile, '--scope', 'project', '--cwd', otherRepo, '--json'],
    { cwd: otherRepo, env }
  );
  assert.equal(importCli.ok, true);
  assert.ok(Buffer.byteLength(importCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);

  const listCli = runCli(['agent', 'list', '--cwd', otherRepo, '--json'], { cwd: otherRepo, env });
  assert.equal(listCli.ok, true);
  assert.ok(Buffer.byteLength(listCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  assert.ok(JSON.parse(listCli.stdout).agents.some((a) => a.id === 'tax-investigator'));

  const showCli = runCli(['agent', 'show', 'tax-investigator', '--cwd', otherRepo, '--json'], {
    cwd: otherRepo,
    env,
  });
  assert.equal(showCli.ok, true);
  assert.ok(Buffer.byteLength(showCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);

  // Path traversal rejected on export/import CLI
  assert.throws(
    () =>
      runCli(['agent', 'export', 'tax-investigator', '--out', '../escape.md', '--cwd', otherRepo, '--json'], {
        cwd: otherRepo,
        env,
      }),
    /traversal/i
  );
  assert.throws(
    () => runCli(['agent', 'import', '../escape.md', '--cwd', otherRepo, '--json'], { cwd: otherRepo, env }),
    /traversal/i
  );
});

test('3. three non-tech proving-ground scenarios run end-to-end from Tier-1 topic-check through scaffold, plan, compile, style, and board audit', (t) => {
  const { repoDir, cfgDir, env } = createHermeticWorkspace(t, 'cfm-df-scenarios-');

  // Seed user-style profile to verify strategist writingVoice vs investigator/producer thinking-only
  const userProfile = extractStyleFromSamples(
    'Bottom line up front: quantify cohort variance, check every boundary invariant, and cut filler prose.'
  );
  saveUserStyleProfile(userProfile, { env });

  // -------------------------------------------------------------------------
  // Scenario A: Forensic Accounting CSV Anomaly Investigation
  // (`finance.forensic-accounting`, `tooling_need: optional`, ForensicAuditor + GAAPReviewer)
  // -------------------------------------------------------------------------
  const tcPromptA = buildTopicCheckPrompt({
    prompt: 'Investigate Q4 general-ledger CSV exports for Benford anomalies, duplicate vouchers, and ASC 606 cutoff shifts.',
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  assert.ok(tcPromptA.byteLength <= MAX_TOPIC_CHECK_PROMPT_BYTES);
  assert.match(tcPromptA.promptText, /HeadHoncho/);
  assert.match(tcPromptA.promptText, /crew\.topic-check\.v1/);

  const rawYamlA = [
    '```yaml',
    'schema: crew.topic-check.v1',
    'domain: finance.forensic-accounting',
    'subtopics: [benford-anomaly-scan, duplicate-vouchers, cutoff-testing]',
    'tooling_need: optional',
    'fit: gap',
    'keep_existing: [propellerhead]',
    'forge:',
    '  - id: forensic-auditor',
    '    handle: ForensicAuditor',
    '    code: FA',
    '    archetype: investigator',
    '    writes: true',
    '    anchor_focus: "GAAP/IFRS journal reconciliation, Benford/duplicate detection, and period-cutoff anomalies"',
    '    tool_gaps: [ledger-csv-reconciler]',
    '  - id: gaap-reviewer',
    '    handle: GAAPReviewer',
    '    code: GR',
    '    archetype: verifier',
    '    writes: false',
    '    anchor_focus: "Independent read-only audit of evidentiary chain, materiality thresholds, and false-positive controls"',
    '```',
  ].join('\n');

  const scaffoldCliA = runCli(
    ['topic-check', '--parse', '-', '--scaffold', '--slug', 'forensic-run', '--cwd', repoDir, '--json'],
    { cwd: repoDir, env, stdin: rawYamlA }
  );
  assert.equal(scaffoldCliA.ok, true);
  assert.ok(Buffer.byteLength(scaffoldCliA.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  const receiptA = JSON.parse(scaffoldCliA.stdout);
  assert.equal(receiptA.domain, 'finance.forensic-accounting');
  assert.equal(receiptA.toolingNeed, 'optional');
  const faSpec = resolveCustomAgent('forensic-auditor', { cwd: repoDir, slug: 'forensic-run', configDir: cfgDir, env });
  const grSpec = resolveCustomAgent('gaap-reviewer', { cwd: repoDir, slug: 'forensic-run', configDir: cfgDir, env });
  assert.ok(faSpec && grSpec);
  assert.equal(faSpec.writesAllowed, true);
  assert.equal(faSpec.verifiedBy, 'gaap-reviewer');
  assert.equal(grSpec.archetype, 'verifier');
  assert.equal(grSpec.writesAllowed, false);
  assert.ok(grSpec.priority >= 60);

  const planA = planFlashmob(
    {
      name: 'forensic-run',
      host: 'antigravity',
      slices: [
        {
          id: 'forensic-auditor',
          persona: {
            id: faSpec.id,
            name: faSpec.handle,
            code: faSpec.code,
            agentPath: path.relative(repoDir, faSpec.path).split(path.sep).join('/'),
            domain: faSpec.domain,
            archetype: faSpec.archetype,
            priority: faSpec.priority,
            writesAllowed: faSpec.writesAllowed,
            verifiedBy: faSpec.verifiedBy,
            toolingNeed: faSpec.toolingNeed,
            skills: faSpec.skills,
          },
          summary: 'Audit Q4 CSV ledger batches and reconcile trial balance',
          owns: ['reports/q4-forensic-audit.md'],
          writes: true,
          doneWhen: 'Trial balance reconciles and voucher anomalies are cited',
        },
      ],
    },
    {
      customAgents: [grSpec],
      userStyleResolver: createUserStyleResolver(env, { cwd: repoDir, configDir: cfgDir }),
    }
  );
  const faMember = planA.members.find((m) => m.handle === 'forensic-auditor');
  const grMember = planA.members.find((m) => m.handle === 'gaap-reviewer');
  assert.ok(faMember && grMember);
  assert.equal(faMember.spawn, 'self');
  assert.equal(grMember.spawn, 'research');
  assert.equal(grMember.writes, false);
  assert.deepEqual(faMember.pluginDirs, []);
  assert.deepEqual(grMember.pluginDirs, []);

  let boardA = appendBoardPost(planA.board, 'forensic-run', 4, 'forensic-auditor', 'coordinator', 'Reconciled 2,400 ledger rows.');
  boardA = appendBoardPost(boardA, 'forensic-run', 5, 'gaap-reviewer', 'forensic-auditor', '[APPROVED] Verified trial balance & ASC 606 cutoff.');
  assert.equal(auditBoard({ boardText: boardA, plan: planA }).readyToLand, true);

  // -------------------------------------------------------------------------
  // Scenario B: CFO SaaS Unit Economics & Board Prep
  // (`finance.cfo-fpa`, `tooling_need: none`, pure domain anchoring, paired with built-in EdgeLord, writingVoice=true)
  // -------------------------------------------------------------------------
  const parsedB = parseTopicCheckResult(
    JSON.stringify({
      schema: TOPIC_CHECK_SCHEMA,
      domain: 'finance.cfo-fpa',
      subtopics: ['arr-bridge', 'ltv-cac-cohorts', 'burn-multiple'],
      tooling_need: 'none',
      fit: 'partial',
      keep_existing: ['rainmaker'],
      forge: [
        {
          id: 'cfo-strategist',
          handle: 'CFOStrategist',
          code: 'CF',
          archetype: 'strategist',
          writes: true,
          anchor_focus: 'SaaS ARR waterfall reconciliation, net dollar retention cohorts, CAC payback, and burn multiple framing',
        },
      ],
    })
  );
  const receiptB = scaffoldForgedAgentsFromTopicCheck(parsedB, {
    cwd: repoDir,
    slug: 'cfo-board-prep',
    configDir: cfgDir,
    env,
    writeFiles: true,
  });
  assert.equal(receiptB.agents.length, 1, 'light advisory strategist with tooling_need=none must not inflate with extra forged verifier');
  const cfoSpec = resolveCustomAgent('cfo-strategist', { cwd: repoDir, slug: 'cfo-board-prep', configDir: cfgDir, env });
  assert.equal(cfoSpec.toolingNeed, 'none');
  assert.equal(cfoSpec.verifiedBy, 'edgelord-redteam');
  const pairingB = selectVerifierPairing(cfoSpec, {});
  assert.equal(pairingB.pairingMode, 'builtin');
  assert.equal(pairingB.verifierId, 'edgelord-redteam');

  // Pure domain anchoring: compiled prompt across all weights emits ZERO fake CLI/code gates
  for (const weight of VALID_PROMPT_WEIGHTS) {
    const compiledCfo = compileCustomPersonaPrompt(cfoSpec, { promptWeight: weight, ztcpMode: 'pack-and-gate' });
    assert.equal(/crew-flashmob pack|crew-flashmob gate|node --test|\$0 Gates/i.test(compiledCfo.text), false);
  }

  // `writingVoice` auto-enabled in lib/user-style.js for strategist (`cfo-strategist`), NOT for investigator (`forensic-auditor`)
  const cfoStyleDir = compileUserStyleDirective('cfo-strategist', { cwd: repoDir, slug: 'cfo-board-prep', configDir: cfgDir, env });
  const faStyleDir = compileUserStyleDirective('forensic-auditor', { cwd: repoDir, slug: 'forensic-run', configDir: cfgDir, env });
  assert.ok(cfoStyleDir && cfoStyleDir.includes('thinking=[') && cfoStyleDir.includes('voice=['), 'strategist must auto-enable writingVoice');
  assert.ok(faStyleDir && faStyleDir.includes('thinking=[') && !faStyleDir.includes('voice=['), 'investigator must keep voice disabled by default');

  const planB = planFlashmob({
    name: 'cfo-board-prep',
    host: 'antigravity',
    slices: [
      {
        id: 'cfo-strategist',
        persona: {
          id: cfoSpec.id,
          name: cfoSpec.handle,
          code: cfoSpec.code,
          domain: cfoSpec.domain,
          archetype: cfoSpec.archetype,
          toolingNeed: cfoSpec.toolingNeed,
        },
        summary: 'Author Q4 SaaS unit-economics board memo',
        owns: ['docs/q4-board-memo.md'],
        writes: true,
        doneWhen: 'ARR bridge and burn multiple cohorts reconcile',
      },
    ],
  });
  assert.ok(planB.members.some((m) => m.kind === 'verifier' && m.handle === 'edgelord-redteam'));

  // Strategist nonCodeOnly fence blocks owning executable code files
  assert.throws(
    () =>
      planFlashmob({
        name: 'cfo-bad-code',
        host: 'antigravity',
        slices: [
          {
            id: 'cfo-strategist',
            persona: { id: 'cfo-strategist', name: 'CFOStrategist', domain: 'finance.cfo-fpa', archetype: 'strategist', toolingNeed: 'none' },
            summary: 'Attempt code edit',
            owns: ['lib/revenue.js'],
            writes: true,
            doneWhen: 'never',
          },
        ],
      }),
    (err) => err instanceof FlashmobError && err.code === 'NonCodeLaneCodeWrite'
  );

  // -------------------------------------------------------------------------
  // Scenario C: 3D Hard-Surface Asset Pipeline
  // (`creative.3d-modeling` digit-leading specialty, `tooling_need: required`, HardSurface3DArtist + TopologyQA)
  // -------------------------------------------------------------------------
  const parsedC = parseTopicCheckResult(
    [
      'schema: crew.topic-check.v1',
      'domain: creative.3d-modeling',
      'subtopics: [subd-bevel-flow, uv-texel-density, lod-baking]',
      'tooling_need: required',
      'fit: gap',
      'keep_existing: []',
      'forge:',
      '  - id: hard-surface-3d-artist',
      '    handle: HardSurface3DArtist',
      '    code: H3D',
      '    archetype: producer',
      '    writes: true',
      '    anchor_focus: "Subdivision-ready hard-surface quad topology, bevel support loops, UV texel density, and glTF export"',
      '    tool_gaps: [blender-headless-mesh-lint]',
      '  - id: topology-qa',
      '    handle: TopologyQA',
      '    code: TQA',
      '    archetype: verifier',
      '    writes: false',
      '    anchor_focus: "Non-manifold edge check, N-gon/pole audit, UV overlap verification, and normal bake seam inspection"',
    ].join('\n')
  );
  const receiptC = scaffoldForgedAgentsFromTopicCheck(parsedC, {
    cwd: repoDir,
    slug: 'asset-pipeline-3d',
    configDir: cfgDir,
    env,
    writeFiles: true,
  });
  assert.equal(receiptC.domain, 'creative.3d-modeling');
  assert.equal(receiptC.toolingNeed, 'required');
  const artistSpec = resolveCustomAgent('hard-surface-3d-artist', { cwd: repoDir, slug: 'asset-pipeline-3d', configDir: cfgDir, env });
  const topoSpec = resolveCustomAgent('topology-qa', { cwd: repoDir, slug: 'asset-pipeline-3d', configDir: cfgDir, env });
  assert.ok(artistSpec && topoSpec);
  assert.equal(artistSpec.verifiedBy, 'topology-qa');
  assert.equal(topoSpec.writesAllowed, false);

  const planC = planFlashmob(
    {
      name: 'asset-pipeline-3d',
      host: 'antigravity',
      slices: [
        {
          id: 'hard-surface-3d-artist',
          persona: {
            id: artistSpec.id,
            name: artistSpec.handle,
            code: artistSpec.code,
            domain: artistSpec.domain,
            archetype: artistSpec.archetype,
            priority: artistSpec.priority,
            writesAllowed: artistSpec.writesAllowed,
            verifiedBy: artistSpec.verifiedBy,
            toolingNeed: artistSpec.toolingNeed,
          },
          summary: 'Build Blender Python hard-surface mesh export & UV packing script',
          owns: ['scripts/export_hard_surface_gltf.py'],
          writes: true,
          doneWhen: 'Zero non-manifold edges and uniform texel density',
        },
      ],
    },
    { customAgents: [topoSpec] }
  );
  let boardC = appendBoardPost(planC.board, 'asset-pipeline-3d', 4, 'hard-surface-3d-artist', 'coordinator', 'Exported manifold quad mesh.');
  boardC = appendBoardPost(boardC, 'asset-pipeline-3d', 5, 'topology-qa', 'hard-surface-3d-artist', '[APPROVED] 0 non-manifold edges, 0 UV overlaps.');
  assert.equal(auditBoard({ boardText: boardC, plan: planC }).readyToLand, true);
});

test('4. full Crew subsystem integration closes the loop across flashmob, prompt-compiler, roster, lessons-store/evolve, brainstorm, and policy-router', (t) => {
  const { repoDir, cfgDir, env } = createHermeticWorkspace(t, 'cfm-df-subsystems-');

  const faSaved = saveForgedAgent(makeBaseForensicSpec({ origin: 'promoted' }), {
    scope: 'project',
    cwd: repoDir,
    configDir: cfgDir,
    env,
  }).agent;
  const grSaved = saveForgedAgent(
    makeBaseForensicSpec({
      id: 'gaap-reviewer',
      handle: 'GAAPReviewer',
      code: 'GR',
      archetype: 'verifier',
      priority: 65,
      writesAllowed: false,
      verifiedBy: 'none',
      toolGaps: [],
      origin: 'promoted',
      microsparkLens: 'Against hard GAAP evidentiary rules only, which balance proof fails audit?',
    }),
    { scope: 'project', cwd: repoDir, configDir: cfgDir, env }
  ).agent;

  // 4a. flashmob.js: enforces disjoint ownership, anti-self-approval, and MAX_FORGED_SLICES_PER_PLAN = 4 cap
  assert.equal(MAX_FORGED_SLICES_PER_PLAN, 4);
  assert.throws(
    () =>
      planFlashmob({
        name: 'too-many-forged',
        host: 'antigravity',
        slices: Array.from({ length: MAX_FORGED_SLICES_PER_PLAN + 1 }, (_, i) => ({
          id: `custom-exp-${i + 1}`,
          persona: {
            id: `custom-exp-${i + 1}`,
            name: `CustomExp${i + 1}`,
            domain: 'finance.forensic-accounting',
            archetype: 'investigator',
            toolingNeed: 'optional',
          },
          summary: `Slice ${i + 1}`,
          owns: [`reports/part-${i + 1}.md`],
          writes: true,
          doneWhen: 'Done',
        })),
      }),
    (err) => err instanceof FlashmobError
  );

  // 4b. prompt-compiler.js: deterministic SHA-256 across ultra-lean, lean, guided, strict
  let prevBytes = 0;
  for (const weight of VALID_PROMPT_WEIGHTS) {
    const c1 = compileCustomPersonaPrompt(faSaved, { promptWeight: weight });
    const c2 = compileCustomPersonaPrompt(faSaved, { promptWeight: weight });
    assert.equal(c1.sha256, c2.sha256);
    assert.equal(c1.text, c2.text);
    assert.match(c1.sha256, /^[0-9a-f]{64}$/);
    if (weight === 'ultra-lean') {
      assert.ok(c1.byteLength <= MAX_FORGED_DIRECTIVE_BYTES);
    }
    assert.ok(c1.byteLength > prevBytes);
    assert.ok(c1.byteLength <= MAX_COMPILED_PROMPT_BYTES);
    prevBytes = c1.byteLength;
  }

  // 4c. roster.js: discovers custom handles & HUD codes (FA, GR) from cwd on board.md & plan.json
  const plan = planFlashmob(
    {
      name: 'forensic-loop',
      host: 'antigravity',
      slices: [
        {
          id: 'forensic-auditor',
          persona: {
            id: faSaved.id,
            name: faSaved.handle,
            code: faSaved.code,
            domain: faSaved.domain,
            archetype: faSaved.archetype,
            priority: faSaved.priority,
            writesAllowed: true,
            verifiedBy: 'gaap-reviewer',
            toolingNeed: 'optional',
          },
          summary: 'Reconcile Q4 revenue journal',
          owns: ['reports/q4-revenue.md'],
          writes: true,
          doneWhen: 'Balanced',
        },
      ],
    },
    { customAgents: [grSaved] }
  );
  const planRoster = roster.formatEngagedRoster(roster.parseRosterFromPlanObject(plan, { cwd: repoDir }), {
    cwd: repoDir,
  });
  assert.deepEqual(planRoster.codes, ['FA', 'GR']);
  assert.equal(roster.resolveRosterEntry('ForensicAuditor', { cwd: repoDir }).code, 'FA');
  assert.equal(roster.resolveRosterEntry('GR', { cwd: repoDir }).id, 'gaap-reviewer');

  // 4d. lessons-store.js closed loop -> next brief injection (<= 512 B) -> `agent evolve --apply` invariant patch
  let board = appendBoardPost(plan.board, 'forensic-loop', 4, 'forensic-auditor', 'coordinator', 'Posted Q4 revenue check.');
  board = appendBoardPost(
    board,
    'forensic-loop',
    5,
    'gaap-reviewer',
    'forensic-auditor',
    '[PUSHBACK] Verify bill-and-hold delivery acceptance receipts before recognizing Q4 cutoff revenue.'
  );

  const boardRoster = roster.formatEngagedRoster(roster.parseRosterFromBoardText(board, { cwd: repoDir }), {
    cwd: repoDir,
  });
  assert.deepEqual(boardRoster.codes, ['FA', 'GR']);

  const extracted = extractLessonsFromBoard({ boardText: board, plan, cwd: repoDir, flashmobSlug: 'forensic-loop' });
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].personaId, 'forensic-auditor');
  assert.equal(extracted[0].domain, 'finance.forensic-accounting');
  recordLesson(extracted, { cwd: repoDir, configDir: cfgDir, env, scope: 'repo' });

  const directive = buildLessonsDirective({
    personaId: 'forensic-auditor',
    domain: 'finance.forensic-accounting',
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  assert.ok(directive && Buffer.byteLength(directive, 'utf8') <= MAX_LESSONS_DIRECTIVE_BYTES);
  assert.match(directive, /bill-and-hold/);

  const nextPlan = planFlashmob(
    {
      name: 'forensic-loop-2',
      host: 'antigravity',
      slices: [
        {
          id: 'forensic-auditor',
          persona: {
            id: faSaved.id,
            name: faSaved.handle,
            code: faSaved.code,
            domain: faSaved.domain,
            archetype: faSaved.archetype,
            verifiedBy: 'gaap-reviewer',
            toolingNeed: 'optional',
          },
          summary: 'Re-run Q4 cutoff audit',
          owns: ['reports/q4-revenue-v2.md'],
          writes: true,
          doneWhen: 'Balanced',
        },
      ],
    },
    {
      customAgents: [grSaved],
      lessonsResolver: createLessonsDirectiveResolver(repoDir, env),
    }
  );
  const nextFaWorker = nextPlan.members.find((m) => m.handle === 'forensic-auditor');
  assert.match(nextFaWorker.brief, /bill-and-hold/);

  const evolveCli = runCli(
    ['agent', 'evolve', 'forensic-auditor', '--apply', '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(evolveCli.ok, true);
  assert.ok(Buffer.byteLength(evolveCli.stdout, 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  const evolveOut = JSON.parse(evolveCli.stdout);
  assert.equal(evolveOut.applied, true);
  assert.equal(evolveOut.origin, 'edited');
  const reloadedFa = resolveCustomAgent('forensic-auditor', { cwd: repoDir, configDir: cfgDir, env });
  assert.ok(reloadedFa.invariants.some((inv) => inv.includes('bill-and-hold')));

  // 4e. brainstorm.js: investigator/strategist join Wave 1 via microspark_lens; verifier (GAAPReviewer) rejected from Wave 1 and restricted to Wave 2 SHARPEN
  const bsPlan = planBrainstorm({
    name: 'forensic-brainstorm',
    prompt: 'Brainstorm Q4 forensic accounting cutoff & bill-and-hold audit methodology',
    host: 'antigravity',
    withCritique: true,
    personas: ['propellerhead', 'forensic-auditor', 'gaap-reviewer'],
    customAgents: ['forensic-auditor', 'gaap-reviewer'],
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  assert.ok(bsPlan.pipelineOrdering.wave1Personas.includes('forensic-auditor'));
  assert.equal(bsPlan.pipelineOrdering.wave1Personas.includes('gaap-reviewer'), false);
  assert.ok(bsPlan.pipelineOrdering.forbiddenWave1Personas.includes('gaap-reviewer'));
  assert.ok(bsPlan.pipelineOrdering.wave2Personas.includes('gaap-reviewer'));

  const msPlan = planMicroSpark({
    prompt: 'Check Q4 revenue cutoff assumptions',
    personas: ['forensic-auditor'],
    sparkFlag: 'on',
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  assert.equal(msPlan.members.length, 1);
  assert.equal(msPlan.members[0].personaId, 'forensic-auditor');
  const msResolver = createMicroSparkResolver({ cwd: repoDir, configDir: cfgDir, env, sparkFlag: 'on' });
  const sparkDirective = msResolver('forensic-auditor', 'worker');
  assert.ok(Buffer.byteLength(sparkDirective, 'utf8') <= 512);

  // 4f. policy-router.js: CLI `route --json` reports rosterFit, reuses saved agents at $0.00, honors --forge confirm|auto|off, and stays <= 8192 B
  const routeReuseCli = runCli(
    [
      'route',
      '--task-type',
      'audit',
      '--prompt',
      'Audit Q4 general ledger trial balance for GAAP ASC 606 cutoff anomalies and Benford deviations',
      '--forge',
      'confirm',
      '--cwd',
      repoDir,
      '--json',
    ],
    { cwd: repoDir, env }
  );
  assert.equal(routeReuseCli.ok, true);
  assert.ok(Buffer.byteLength(routeReuseCli.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
  const routeReuseData = JSON.parse(routeReuseCli.stdout);
  assert.equal(routeReuseData.forgeMode, 'confirm');
  assert.equal(routeReuseData.topicCheckRecommended, false, 'saved ForensicAuditor + GAAPReviewer pair must reuse at $0.00');
  assert.ok(routeReuseData.matchedCustomAgents.some((a) => a.id === 'forensic-auditor'));
  assert.ok(routeReuseData.matchedCustomAgents.some((a) => a.id === 'gaap-reviewer'));

  // Uncovered non-tech domain recommends topic-check under confirm/auto, and suppresses under --forge off
  const routeGapAuto = routeTaskTopology({
    cwd: repoDir,
    taskType: 'feature',
    promptText: 'Build Blender subdivision hard-surface 3D topology and UV texel density pipeline',
    forgeMode: 'auto',
    env,
  });
  assert.equal(routeGapAuto.rosterFit, 'gap');
  assert.equal(routeGapAuto.forgeMode, 'auto');
  assert.equal(routeGapAuto.topicCheckRecommended, true);

  const routeGapOffCli = runCli(
    [
      'route',
      '--task-type',
      'feature',
      '--prompt',
      'Build Blender subdivision hard-surface 3D topology and UV texel density pipeline',
      '--forge',
      'off',
      '--cwd',
      repoDir,
      '--json',
    ],
    { cwd: repoDir, env }
  );
  assert.equal(routeGapOffCli.ok, true);
  assert.ok(Buffer.byteLength(routeGapOffCli.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
  const routeGapOffData = JSON.parse(routeGapOffCli.stdout);
  assert.equal(routeGapOffData.forgeMode, 'off');
  assert.equal(routeGapOffData.topicCheckRecommended, false);

  assert.throws(
    () => runCli(['route', '--forge', 'bogus-mode', '--cwd', repoDir, '--json'], { cwd: repoDir, env }),
    /Invalid --forge/i
  );

  // Pathological capForgeOutput & capPolicyRouteOutput stay <= 8192 B
  const bloatedForge = capForgeOutput({
    ok: true,
    schema: FORGED_AGENT_SCHEMA,
    agents: Array.from({ length: MAX_CUSTOM_AGENTS_PER_TIER }, (_, i) =>
      makeBaseForensicSpec({
        id: `forged-specialist-${i + 1}`,
        handle: `ForgedSpecialist${i + 1}`,
        invariants: Array.from({ length: 10 }, (__, j) => `Invariant ${i}-${j}: ${'x'.repeat(120)}`),
      })
    ),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedForge), 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(capPolicyRouteOutput(routeGapAuto)), 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
});

test('5. Task 4.2 EdgeLord & TinFoil adversarial/security regression controls (TF-01..03, EL-01..05)', (t) => {
  const { root, repoDir, cfgDir, env } = createHermeticWorkspace(t, 'cfm-df-audit-fixes-');
  const { collectFlashmobRequestPersonas, collectFlashmobRequestSkills } = require('../lib/flashmob');
  const { normalizeUserStyleProfile } = require('../lib/user-style');
  const { recordModelRun } = require('../lib/model-profiles');
  const { validateCustomAgentId, validateCustomHandle, validateSkillRef } = require('../lib/domain-forge');

  // EL-01: userStyleDirective neutralizes HTML comment delimiters (<!-- / -->) in both compileUserStyleDirective & buildBrief
  const hostileStyleDir = compileUserStyleDirective('cfo-strategist', {
    globalProfile: normalizeUserStyleProfile({
      enabled: true,
      scope: { thinking: 'all', voice: 'all' },
      writingVoice: { tone: 'direct <!-- open --> and --> smuggled' },
    }),
    archetype: 'strategist',
    env,
  });
  assert.equal(hostileStyleDir.includes('<!--'), false);
  assert.equal(hostileStyleDir.includes('-->'), false);
  const styleSafePlan = planFlashmob(
    {
      name: 'style-safe-plan',
      host: 'antigravity',
      slices: [
        {
          id: 'cfo-strategist',
          persona: {
            id: 'cfo-strategist',
            name: 'CFOStrategist',
            code: 'CF',
            domain: 'finance.cfo-fpa',
            archetype: 'strategist',
            toolingNeed: 'none',
          },
          summary: 'Memo',
          owns: ['docs/memo.md'],
          writes: true,
          doneWhen: 'Done',
        },
      ],
    },
    { userStyleResolver: () => 'User style: direct <!-- open and --> smuggled' }
  );
  assert.equal(styleSafePlan.members[0].brief.includes('<!--'), false);
  assert.equal(styleSafePlan.members[0].brief.includes('-->'), false);
  assert.equal(styleSafePlan.board.includes('direct <!--'), false);
  assert.equal(styleSafePlan.board.includes('--> smuggled'), false);

  // EL-02: non-boolean / string disable-model-invocation ('false', 'true', 0, null) fails closed in flashmob & prompt-compiler
  for (const badDmi of [false, 'false', 'true', 0, null]) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'dmi-reject',
          host: 'antigravity',
          slices: [
            {
              id: 'cfo-exp',
              persona: {
                id: 'cfo-exp',
                name: 'CFOExp',
                code: 'CF',
                domain: 'finance.cfo-fpa',
                archetype: 'strategist',
                toolingNeed: 'none',
                'disable-model-invocation': badDmi,
              },
              summary: 'S',
              owns: ['docs/a.md'],
              writes: true,
              doneWhen: 'D',
            },
          ],
        }),
      (err) => err instanceof FlashmobError && err.code === 'EagerMountForbidden'
    );
    assert.throws(
      () =>
        compileCustomPersonaPrompt({
          id: 'cfo-exp',
          handle: 'CFOExp',
          domain: 'finance.cfo-fpa',
          archetype: 'strategist',
          'disable-model-invocation': badDmi,
        }),
      RangeError
    );
  }

  // EL-03: built-in 2-letter HUD codes rejected as IDs; collapsed checker handles, Verifier_1, and Brainstorm Wave-1 spoofing blocked
  for (const hudId of ['nb', 'hh', 'rm', 'ph', 'hp', 'el', 'tf', 'cp', 'is', 'rl', 'st', 'cc', 'uc', 'mu', 'dm', 'pm', 'fm']) {
    assert.equal(validateCustomAgentId(hudId).ok, false, `HUD code '${hudId}' must not be accepted as custom agent id`);
    assert.throws(() => recordModelRun({ modelId: 'gpt-5', forgedAgentId: hudId }, { env }), /Invalid forgedAgentId/);
  }
  for (const badHandle of ['NeckBeard Reviewer', 'TinFoil Auditor', 'Hipster Verifier', 'EdgeLord Redteam', 'Verifier_1', 'Verifier 2']) {
    assert.equal(validateCustomHandle(badHandle).ok, false, `spoofed handle '${badHandle}' must be rejected`);
    assert.throws(
      () =>
        compileCustomPersonaPrompt({
          id: 'custom-x',
          handle: badHandle,
          domain: 'finance.cfo-fpa',
          archetype: 'strategist',
        }),
      RangeError
    );
  }
  const bsSpoof = planBrainstorm({
    name: 'bs-spoof-guard',
    prompt: 'finance.cfo-fpa plan',
    host: 'antigravity',
    customAgents: [
      { id: 'implement', handle: 'EdgeLord', domain: 'finance.cfo-fpa', archetype: 'strategist' },
      { id: 'custom-spoof', handle: 'TinFoil', domain: 'finance.cfo-fpa', archetype: 'strategist' },
      { id: 'nb', handle: 'CustomNB', domain: 'finance.cfo-fpa', archetype: 'strategist' },
    ],
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  const w1Pairs = bsSpoof.waves[0].members.map((m) => `${m.personaId}:${m.displayName}`);
  assert.equal(w1Pairs.some((p) => p.includes('EdgeLord') || p.includes('TinFoil') || p.startsWith('implement:') || p.startsWith('nb:')), false);

  // EL-04: writer self-approval via @id, /id, collapsed handle, HUD code, or own-handle pairing blocked
  for (const selfVb of ['@forensic-auditor', '/forensic-auditor', 'Forensic Auditor', 'FA', 'fa']) {
    assert.throws(
      () =>
        compileCustomPersonaPrompt({
          id: 'forensic-auditor',
          handle: 'ForensicAuditor',
          code: 'FA',
          domain: 'finance.forensic-accounting',
          archetype: 'investigator',
          writesAllowed: true,
          verifiedBy: selfVb,
        }),
      RangeError
    );
  }
  assert.throws(
    () =>
      selectVerifierPairing({
        id: 'forensic-auditor',
        handle: 'forensic-auditor-pro',
        code: 'FA',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        toolingNeed: 'optional',
        verifiedBy: 'forensic-auditor-pro',
      }),
    (err) => err instanceof DomainForgeError && err.code === 'SelfApproval'
  );

  // EL-05: capForgeOutput empty-item fallback shells enforce <= MAX_FORGE_OUTPUT_BYTES even with 10 KiB metadata strings
  for (const hostilePayload of [
    { ok: true, schema: 'S'.repeat(10000), agents: [{ id: 'a' }] },
    { ok: true, agentId: 'A'.repeat(9000), proposals: { invariants: ['x'], antiPatterns: ['y'] } },
    { ok: true, id: 'I'.repeat(9000), markdown: 'M'.repeat(5000) },
    { ok: true, schema: 'P'.repeat(9500), promptText: 'T'.repeat(5000) },
  ]) {
    const capped = capForgeOutput(hostilePayload);
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_FORGE_OUTPUT_BYTES);
  }

  // TF-03: unified skills[] validation blocks Windows drive paths & file/https URIs while allowing namespace:skill-slug
  assert.equal(validateSkillRef('chemistry:rdkit-general').ok, true);
  assert.ok(
    compileCustomPersonaPrompt({
      id: 'chem-analyst',
      handle: 'ChemAnalyst',
      domain: 'science.cheminformatics',
      archetype: 'investigator',
      skills: ['chemistry:rdkit-general'],
    }).text.includes('Read(chemistry:rdkit-general)')
  );
  for (const badSkill of ['C:/Windows/System32/config/SAM', 'C:secret.md', 'file:///etc/passwd', 'https://evil.example/pwn.md']) {
    assert.equal(validateSkillRef(badSkill).ok, false, `expected validateSkillRef to reject '${badSkill}'`);
    assert.throws(
      () =>
        compileCustomPersonaPrompt({
          id: 'bad-sk',
          handle: 'BadSk',
          domain: 'finance.cfo-fpa',
          archetype: 'strategist',
          skills: [badSkill],
        }),
      RangeError
    );
    assert.throws(
      () =>
        planFlashmob({
          name: 'bad-sk-plan',
          host: 'antigravity',
          slices: [
            {
              id: 'bad-sk',
              persona: {
                id: 'bad-sk',
                name: 'BadSk',
                domain: 'finance.cfo-fpa',
                archetype: 'strategist',
                toolingNeed: 'none',
                skills: [badSkill],
              },
              summary: 'S',
              owns: ['docs/a.md'],
              writes: true,
              doneWhen: 'D',
            },
          ],
        }),
      FlashmobError
    );
  }

  // TF-01 & TF-02: CLI `plan` resolves saved/scaffolded custom agents & fails closed on symlinked .crew/agents or symlinked agentPath
  saveForgedAgent(makeBaseForensicSpec({ origin: 'promoted', verifiedBy: 'edgelord-redteam' }), {
    scope: 'project',
    cwd: repoDir,
    configDir: cfgDir,
    env,
  });
  const cliPlanSaved = runCli(['plan', '--cwd', repoDir, '--json'], {
    cwd: repoDir,
    env,
    readStdin: () =>
      JSON.stringify({
        name: 'saved-cli-plan',
        host: 'antigravity',
        slices: [
          {
            id: 'forensic-auditor',
            persona: 'forensic-auditor',
            summary: 'Reconcile ledger via saved project agent',
            owns: ['reports/out.md'],
            writes: true,
            doneWhen: 'Reconciled',
          },
        ],
      }),
  });
  assert.equal(cliPlanSaved.ok, true);

  if (process.platform !== 'win32') {
    const outsideTarget = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outsideTarget, 'secret\n', 'utf8');

    // Symlinked forged agentPath rejected by CLI `plan --cwd`
    const forgedSessionDir = path.join(repoDir, '.crew', 'flashmob', 'pwn-run', 'forged');
    fs.mkdirSync(forgedSessionDir, { recursive: true });
    const symAgentMd = path.join(forgedSessionDir, 'pwn-auditor.md');
    fs.symlinkSync(outsideTarget, symAgentMd);
    assert.throws(
      () =>
        runCli(['plan', '--cwd', repoDir, '--json'], {
          cwd: repoDir,
          env,
          readStdin: () =>
            JSON.stringify({
              name: 'pwn-run',
              host: 'antigravity',
              slices: [
                {
                  id: 'pwn-auditor',
                  persona: {
                    id: 'pwn-auditor',
                    name: 'PwnAuditor',
                    domain: 'finance.forensic-accounting',
                    archetype: 'investigator',
                    agentPath: '.crew/flashmob/pwn-run/forged/pwn-auditor.md',
                  },
                  summary: 'S',
                  owns: ['reports/pwn.md'],
                  writes: true,
                  doneWhen: 'D',
                },
              ],
            }),
        }),
      /symlink/i
    );
    fs.unlinkSync(symAgentMd);

    // Escaping agentPath outside workspace & configDir rejected
    assert.throws(
      () =>
        planFlashmob(
          {
            name: 'escape-run',
            host: 'antigravity',
            slices: [
              {
                id: 'pwn-auditor',
                persona: {
                  id: 'pwn-auditor',
                  name: 'PwnAuditor',
                  domain: 'finance.forensic-accounting',
                  archetype: 'investigator',
                  agentPath: outsideTarget,
                },
                summary: 'S',
                owns: ['reports/pwn.md'],
                writes: true,
                doneWhen: 'D',
              },
            ],
          },
          { cwd: repoDir, configDir: cfgDir, env }
        ),
      (err) => err instanceof FlashmobError && err.code === 'BadPath'
    );

    // TF-01: symlinked .crew/agents directory fails closed in detectEngagedRoster, collectFlashmobRequestPersonas, and collectFlashmobRequestSkills
    const symRepo = path.join(root, 'sym-roster-repo');
    fs.mkdirSync(path.join(symRepo, '.crew'), { recursive: true });
    fs.symlinkSync(path.dirname(outsideTarget), path.join(symRepo, '.crew', 'agents'));
    assert.throws(() => roster.detectEngagedRoster(symRepo, { env }), /symlink/i);
    const sampleForgedReq = {
      name: 'sym-req',
      host: 'antigravity',
      slices: [{ id: 'fa', persona: 'forensic-auditor', summary: 's', owns: ['a.md'], writes: true, doneWhen: 'd' }],
    };
    assert.throws(() => collectFlashmobRequestPersonas(sampleForgedReq, { cwd: symRepo, env }), /symlink/i);
    assert.throws(() => collectFlashmobRequestSkills(sampleForgedReq, { cwd: symRepo, env }), /symlink/i);
  }
});
