'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  PROMPT_COMPILER_SCHEMA,
  MAX_PROMPT_COMPILE_OUTPUT_BYTES,
  MAX_FORGED_DIRECTIVE_BYTES,
  MAX_COMPILED_PROMPT_BYTES,
  MAX_CUSTOM_GUIDANCE_CHARS,
  VALID_PROMPT_WEIGHTS,
  VALID_PROMPT_STYLES,
  VALID_BOARD_CEREMONIES,
  VALID_ZTCP_MODES,
  PERSONA_PROMPT_SPECS,
  PERSONA_ALIASES,
  resolvePersonaPromptSpec,
  compilePersonaPrompt,
  compileCustomPersonaPrompt,
  capPromptCompileOutput,
} = require('../lib/prompt-compiler');
const { parseBoard } = require('../lib/flashmob');

const CORE_PERSONAS = [
  'coordinator',
  'neckbeard',
  'edgelord-redteam',
  'hipster',
  'hipster-verifier',
  'rainmaker',
  'propellerhead',
  'infrasmith',
];

test('PERSONA_PROMPT_SPECS exports frozen single-source-of-truth specs for all 8 core Crew roles', () => {
  assert.deepEqual(VALID_PROMPT_WEIGHTS, ['ultra-lean', 'lean', 'guided', 'strict']);
  assert.deepEqual(VALID_PROMPT_STYLES, [
    'invariant-contract',
    'imperative-checklist',
    'xml-structured',
    'tool-first-minimal',
  ]);
  assert.deepEqual(VALID_BOARD_CEREMONIES, ['off', 'minimal', 'full']);
  assert.equal(Object.isFrozen(VALID_PROMPT_WEIGHTS), true);
  assert.equal(Object.isFrozen(VALID_PROMPT_STYLES), true);
  assert.equal(Object.isFrozen(PERSONA_PROMPT_SPECS), true);

  for (const personaId of CORE_PERSONAS) {
    const spec = PERSONA_PROMPT_SPECS[personaId];
    assert.ok(spec, `Missing PERSONA_PROMPT_SPECS[${personaId}]`);
    assert.equal(Object.isFrozen(spec), true, `${personaId} spec must be frozen`);
    assert.equal(typeof spec.role, 'string');
    assert.ok(spec.role.length >= 40, `${personaId} role should be descriptive`);
    for (const field of ['cliGates', 'invariants', 'gates', 'antiPatterns', 'protocol', 'examples']) {
      assert.equal(Array.isArray(spec[field]), true, `${personaId}.${field} must be an array`);
      assert.equal(Object.isFrozen(spec[field]), true, `${personaId}.${field} must be frozen`);
      assert.ok(spec[field].length >= 3, `${personaId}.${field} must contain >= 3 items`);
      for (const item of spec[field]) {
        assert.equal(typeof item, 'string');
        assert.ok(item.trim().length > 0);
      }
    }
  }
});

test('compilePersonaPrompt is byte-for-byte deterministic with stable SHA-256 across all 384 matrix combinations', () => {
  for (const persona of CORE_PERSONAS) {
    for (const promptWeight of VALID_PROMPT_WEIGHTS) {
      for (const promptStyle of VALID_PROMPT_STYLES) {
        for (const boardCeremony of VALID_BOARD_CEREMONIES) {
          const first = compilePersonaPrompt({
            persona,
            promptWeight,
            promptStyle,
            boardCeremony,
          });
          const second = compilePersonaPrompt({
            persona,
            promptWeight,
            promptStyle,
            boardCeremony,
          });

          assert.deepEqual(first, second);
          assert.equal(first.byteLength, Buffer.byteLength(first.text, 'utf8'));
          assert.equal(first.estimatedTokens, Math.ceil(first.byteLength / 4));
          assert.ok(first.byteLength <= MAX_COMPILED_PROMPT_BYTES);
          const expectedSha = crypto.createHash('sha256').update(first.text, 'utf8').digest('hex');
          assert.equal(first.sha256, expectedSha);
          assert.equal(first.text.includes('<!--'), false, 'must never emit raw HTML open comment');
          assert.equal(first.text.includes('-->'), false, 'must never emit raw HTML close comment');
        }
      }
    }
  }
});

test('compilePersonaPrompt enforces strict monotonic token growth and calibrated token target bands', () => {
  for (const persona of CORE_PERSONAS) {
    for (const promptStyle of VALID_PROMPT_STYLES) {
      for (const boardCeremony of VALID_BOARD_CEREMONIES) {
        const ultraLean = compilePersonaPrompt({
          persona,
          promptWeight: 'ultra-lean',
          promptStyle,
          boardCeremony,
        });
        const lean = compilePersonaPrompt({
          persona,
          promptWeight: 'lean',
          promptStyle,
          boardCeremony,
        });
        const guided = compilePersonaPrompt({
          persona,
          promptWeight: 'guided',
          promptStyle,
          boardCeremony,
        });
        const strict = compilePersonaPrompt({
          persona,
          promptWeight: 'strict',
          promptStyle,
          boardCeremony,
        });

        assert.ok(
          ultraLean.estimatedTokens < lean.estimatedTokens,
          `${persona}/${promptStyle}/${boardCeremony}: ultra-lean (${ultraLean.estimatedTokens}) must be < lean (${lean.estimatedTokens})`
        );
        assert.ok(
          lean.estimatedTokens < guided.estimatedTokens,
          `${persona}/${promptStyle}/${boardCeremony}: lean (${lean.estimatedTokens}) must be < guided (${guided.estimatedTokens})`
        );
        assert.ok(
          guided.estimatedTokens < strict.estimatedTokens,
          `${persona}/${promptStyle}/${boardCeremony}: guided (${guided.estimatedTokens}) must be < strict (${strict.estimatedTokens})`
        );

        // Calibrated token target bands
        assert.ok(
          ultraLean.estimatedTokens >= 250 && ultraLean.estimatedTokens <= 400,
          `${persona}/${promptStyle}/${boardCeremony}: ultra-lean tokens ${ultraLean.estimatedTokens} out of 250..400 band`
        );
        assert.ok(
          lean.estimatedTokens >= 800 && lean.estimatedTokens <= 1200,
          `${persona}/${promptStyle}/${boardCeremony}: lean tokens ${lean.estimatedTokens} out of 800..1200 band`
        );
        assert.ok(
          guided.estimatedTokens >= 2000 && guided.estimatedTokens <= 3000,
          `${persona}/${promptStyle}/${boardCeremony}: guided tokens ${guided.estimatedTokens} out of 2000..3000 band`
        );
        assert.ok(
          strict.estimatedTokens >= 3500,
          `${persona}/${promptStyle}/${boardCeremony}: strict tokens ${strict.estimatedTokens} must be >= 3500`
        );

        // Verify tier content separation: ultra-lean omits verbose antiPatterns/examples
        const spec = PERSONA_PROMPT_SPECS[persona];
        assert.equal(ultraLean.text.includes(spec.examples[0].slice(0, 32)), false);
        assert.equal(lean.text.includes('[APPROVED]'), true);
        assert.equal(lean.text.includes('[PUSHBACK]'), true);
        assert.equal(lean.text.includes('[FIXED]'), true);
        assert.equal(guided.text.includes(spec.antiPatterns[0].slice(0, 24)), true);
        assert.equal(strict.text.includes(spec.examples[0].slice(0, 24)), true);
      }
    }
  }
});

test('all 4 promptStyles produce structurally distinct framings with non-colliding hashes', () => {
  for (const promptWeight of VALID_PROMPT_WEIGHTS) {
    const invariantOut = compilePersonaPrompt({
      persona: 'neckbeard',
      promptWeight,
      promptStyle: 'invariant-contract',
      boardCeremony: 'minimal',
    });
    const checklistOut = compilePersonaPrompt({
      persona: 'neckbeard',
      promptWeight,
      promptStyle: 'imperative-checklist',
      boardCeremony: 'minimal',
    });
    const xmlOut = compilePersonaPrompt({
      persona: 'neckbeard',
      promptWeight,
      promptStyle: 'xml-structured',
      boardCeremony: 'minimal',
    });
    const toolOut = compilePersonaPrompt({
      persona: 'neckbeard',
      promptWeight,
      promptStyle: 'tool-first-minimal',
      boardCeremony: 'minimal',
    });

    const hashes = new Set([
      invariantOut.sha256,
      checklistOut.sha256,
      xmlOut.sha256,
      toolOut.sha256,
    ]);
    assert.equal(hashes.size, 4, `All 4 promptStyles must yield distinct outputs at weight=${promptWeight}`);

    assert.match(invariantOut.text, /INVARIANTS \(MUST \/ NEVER\):/);
    assert.match(invariantOut.text, /- INV-1:/);

    assert.match(checklistOut.text, /^CHECKLIST:/);
    assert.match(checklistOut.text, /\n1\. \[ \] /);

    assert.match(xmlOut.text, /^<persona_prompt id="neckbeard"/);
    assert.match(xmlOut.text, /<role>[\s\S]+<\/role>/);
    assert.match(xmlOut.text, /<invariants>[\s\S]+<\/invariants>/);
    assert.match(xmlOut.text, /<\/persona_prompt>$/);

    assert.match(toolOut.text, /style=tool-first-minimal\]/);
    assert.match(toolOut.text, /\$0 Gates:/);
  }

  // auto resolves cleanly to invariant-contract
  const autoOut = compilePersonaPrompt({
    persona: 'neckbeard',
    promptWeight: 'lean',
    promptStyle: 'auto',
    boardCeremony: 'minimal',
  });
  const defaultOut = compilePersonaPrompt({
    persona: 'neckbeard',
    promptWeight: 'lean',
    promptStyle: 'invariant-contract',
    boardCeremony: 'minimal',
  });
  assert.equal(autoOut.promptStyle, 'invariant-contract');
  assert.equal(autoOut.sha256, defaultOut.sha256);
});

test('boardCeremony modes adjust verbosity cleanly and remain 100% parseBoard-safe inside board.md posts', () => {
  const off = compilePersonaPrompt({
    persona: 'propellerhead',
    promptWeight: 'lean',
    promptStyle: 'xml-structured',
    boardCeremony: 'off',
    ztcpMode: 'pack-and-gate',
    customGuidance: 'Keep <tags> & <!-- malicious --> markers neutralized!\n\tExtra   spaces.',
  });
  const minimal = compilePersonaPrompt({
    persona: 'propellerhead',
    promptWeight: 'lean',
    promptStyle: 'xml-structured',
    boardCeremony: 'minimal',
    ztcpMode: 'pack-and-gate',
  });
  const full = compilePersonaPrompt({
    persona: 'propellerhead',
    promptWeight: 'lean',
    promptStyle: 'xml-structured',
    boardCeremony: 'full',
    ztcpMode: 'pack-and-gate',
  });

  assert.notEqual(off.sha256, minimal.sha256);
  assert.notEqual(minimal.sha256, full.sha256);
  assert.ok(off.byteLength < full.byteLength);
  assert.match(off.text, /&lt;tags&gt; &amp; &lt; !-- malicious -- &gt;/);

  // Embed compiled XML prompt inside a real crew-board post and prove parseBoard succeeds
  const sampleBoard = [
    '<!-- crew-board:v1 flashmob=compiler-safety-check -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @slice-a decompose @propellerhead-postmortem audit @monitor monitor',
    '<!-- /post -->',
    '<!-- post 2 from=coordinator to=slice-a -->',
    off.text,
    '<!-- /post -->',
    '<!-- /crew-board -->',
    '',
  ].join('\n');

  const parsed = parseBoard(sampleBoard);
  assert.equal(parsed.flashmob, 'compiler-safety-check');
  assert.equal(parsed.posts.length, 2);
  assert.equal(parsed.posts[1].body.trim(), off.text.trim());
});

test('checker aliases resolve to read-only overlays and invalid inputs / prototype keys fail closed', () => {
  const reviewerSpec = resolvePersonaPromptSpec('@neckbeard-reviewer');
  assert.equal(reviewerSpec.writesAllowed, false);
  assert.equal(reviewerSpec.id, 'neckbeard-reviewer');

  const postmortemCompiled = compilePersonaPrompt({
    persona: 'propellerhead-postmortem',
    promptWeight: 'ultra-lean',
    promptStyle: 'invariant-contract',
  });
  assert.equal(postmortemCompiled.persona, 'propellerhead-postmortem');
  assert.match(postmortemCompiled.text, /READ-ONLY-FENCED/);

  for (const ztcpMode of VALID_ZTCP_MODES) {
    const res = compilePersonaPrompt({
      persona: 'infrasmith',
      promptWeight: 'ultra-lean',
      ztcpMode,
    });
    assert.match(res.text, new RegExp(`ZTCP \\(${ztcpMode}\\):`));
  }

  // Prototype-chain keys and malformed values must throw deterministically
  for (const badPersona of ['__proto__', 'constructor', 'toString', 'valueOf', 'unknown-role']) {
    assert.throws(
      () => compilePersonaPrompt({ persona: badPersona }),
      RangeError,
      `Expected RangeError for persona=${badPersona}`
    );
  }
  assert.throws(() => compilePersonaPrompt(null), TypeError);
  assert.throws(() => compilePersonaPrompt([]), TypeError);
  assert.throws(() => compilePersonaPrompt({ persona: '' }), TypeError);
  assert.throws(() => compilePersonaPrompt({ persona: 'neckbeard', promptWeight: 'mega-heavy' }), RangeError);
  assert.throws(() => compilePersonaPrompt({ persona: 'neckbeard', promptStyle: 'yaml-prose' }), RangeError);
  assert.throws(() => compilePersonaPrompt({ persona: 'neckbeard', boardCeremony: 'loud' }), RangeError);
  assert.throws(() => compilePersonaPrompt({ persona: 'neckbeard', ztcpMode: 'invalid-ztcp' }), RangeError);
  assert.throws(() => compilePersonaPrompt({ persona: 'neckbeard', customGuidance: 12345 }), TypeError);
});

test('capPromptCompileOutput strictly enforces <= 8192 UTF-8 bytes even on strict prompts and multi-byte UTF-8', () => {
  const strictCompiled = compilePersonaPrompt({
    persona: 'coordinator',
    promptWeight: 'strict',
    promptStyle: 'invariant-contract',
    boardCeremony: 'full',
    customGuidance: '🔥'.repeat(200),
  });

  assert.ok(strictCompiled.byteLength > MAX_PROMPT_COMPILE_OUTPUT_BYTES);
  const capped = capPromptCompileOutput(strictCompiled, { outputPath: '.local/compiled.txt' });
  const serialized = JSON.stringify(capped);
  const serializedBytes = Buffer.byteLength(serialized, 'utf8');

  assert.equal(capped.schema, PROMPT_COMPILER_SCHEMA);
  assert.equal(capped.truncated, true);
  assert.equal(capped.byteLength, strictCompiled.byteLength);
  assert.equal(capped.estimatedTokens, strictCompiled.estimatedTokens);
  assert.equal(capped.sha256, strictCompiled.sha256);
  assert.equal(capped.outputPath, '.local/compiled.txt');
  assert.ok(
    serializedBytes <= MAX_PROMPT_COMPILE_OUTPUT_BYTES,
    `Serialized JSON must be <= ${MAX_PROMPT_COMPILE_OUTPUT_BYTES} B, got ${serializedBytes} B`
  );
  // Must round-trip cleanly with zero broken UTF-8 replacement characters from mid-surrogate cuts
  const reparsed = JSON.parse(serialized);
  assert.equal(reparsed.text.includes('\uFFFD'), false);

  // Ultra-lean fits without truncation
  const ultraCompiled = compilePersonaPrompt({
    persona: 'neckbeard',
    promptWeight: 'ultra-lean',
    promptStyle: 'tool-first-minimal',
  });
  const uncapped = capPromptCompileOutput(ultraCompiled);
  assert.equal(uncapped.truncated, false);
  assert.equal(uncapped.text, ultraCompiled.text);
  assert.ok(Buffer.byteLength(JSON.stringify(uncapped), 'utf8') <= MAX_PROMPT_COMPILE_OUTPUT_BYTES);

  // Linear O(N) performance check on large 128 KiB guidance string
  const t0 = performance.now();
  const largeGuidanceOut = compilePersonaPrompt({
    persona: 'edgelord-redteam',
    promptWeight: 'ultra-lean',
    customGuidance: 'a '.repeat(65536),
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `Expected linear O(N) guidance sanitization < 250ms, took ${elapsedMs}ms`);
  assert.ok(largeGuidanceOut.text.length > 0);
  assert.ok(MAX_CUSTOM_GUIDANCE_CHARS === 240);
});

test('INV-PROMPT-COMPILER-01 regression: UTF-16 surrogate boundary safety, oversized outputPath capping, case-insensitive AUTO style, and deep-frozen PERSONA_ALIASES', () => {
  // 1. Astral surrogate pair straddling index 240 + pre-existing unpaired high/low surrogates
  const boundaryAstral = compilePersonaPrompt({
    persona: 'neckbeard',
    promptWeight: 'ultra-lean',
    customGuidance: `${'a'.repeat(239)}🔥`,
  });
  assert.equal(Buffer.from(boundaryAstral.text, 'utf8').toString('utf8'), boundaryAstral.text);
  assert.equal(boundaryAstral.text.includes('\uFFFD'), false);

  const loneSurrogateIn = compilePersonaPrompt({
    persona: 'neckbeard',
    promptWeight: 'ultra-lean',
    customGuidance: 'bad\uD83Dhigh and bad\uDD25low plus valid 🔥 pair',
  });
  assert.equal(Buffer.from(loneSurrogateIn.text, 'utf8').toString('utf8'), loneSurrogateIn.text);
  assert.equal(loneSurrogateIn.text.includes('\uFFFD'), false);
  assert.equal(loneSurrogateIn.text.includes('🔥'), true);

  // 2. Oversized outputPath and null/invalid options in capPromptCompileOutput
  const hugePathCapped = capPromptCompileOutput(boundaryAstral, {
    outputPath: 'x'.repeat(9000),
  });
  const hugePathBytes = Buffer.byteLength(JSON.stringify(hugePathCapped), 'utf8');
  assert.ok(
    hugePathBytes <= MAX_PROMPT_COMPILE_OUTPUT_BYTES,
    `Expected <= ${MAX_PROMPT_COMPILE_OUTPUT_BYTES} B, got ${hugePathBytes} B`
  );
  assert.equal(hugePathCapped.outputPathTruncated, true);

  const tightBudgetCapped = capPromptCompileOutput(boundaryAstral, {
    maxBytes: 512,
    outputPath: `/tmp/${'a'.repeat(260)}`,
  });
  const tightBytes = Buffer.byteLength(JSON.stringify(tightBudgetCapped), 'utf8');
  assert.ok(tightBytes <= 512, `Expected <= 512 B under maxBytes=512, got ${tightBytes} B`);

  const controlCharPathCapped = capPromptCompileOutput(
    {
      ...boundaryAstral,
      persona: `\u0001${'p'.repeat(500)}`,
      sha256: `\u0002${'f'.repeat(500)}`,
    },
    {
      maxBytes: 512,
      outputPath: '\u0001'.repeat(500),
    }
  );
  const controlCharBytes = Buffer.byteLength(JSON.stringify(controlCharPathCapped), 'utf8');
  assert.ok(
    controlCharBytes <= 512,
    `Expected <= 512 B even with 6x JSON control-char expansion, got ${controlCharBytes} B`
  );
  assert.equal(controlCharPathCapped.outputPathTruncated, true);

  const nullOptionsCapped = capPromptCompileOutput(boundaryAstral, null);
  assert.equal(nullOptionsCapped.schema, PROMPT_COMPILER_SCHEMA);
  assert.throws(() => capPromptCompileOutput(null), TypeError);
  assert.throws(() => capPromptCompileOutput(boundaryAstral, 'bad-opts'), TypeError);

  // 3. Whitespace/case-insensitive ' AUTO ' promptStyle normalization
  const autoPadded = compilePersonaPrompt({
    persona: 'neckbeard',
    promptWeight: ' ULTRA-LEAN ',
    promptStyle: ' AUTO ',
  });
  assert.equal(autoPadded.promptWeight, 'ultra-lean');
  assert.equal(autoPadded.promptStyle, 'invariant-contract');

  // 4. Deep-frozen PERSONA_ALIASES descriptors
  assert.equal(Object.isFrozen(PERSONA_ALIASES), true);
  for (const [aliasKey, desc] of Object.entries(PERSONA_ALIASES)) {
    assert.equal(Object.isFrozen(desc), true, `PERSONA_ALIASES.${aliasKey} must be frozen`);
  }
});

test('compileCustomPersonaPrompt compiles deterministic forged personas across all 4x4x3 combinations, pure non-tool anchoring, JIT skill refs, and <= 512 B ultra-lean cap', () => {
  assert.equal(MAX_FORGED_DIRECTIVE_BYTES, 512);

  const cfoPureAnchor = {
    id: 'cfo-strategist',
    handle: 'CFOStrategist',
    code: 'CF',
    domain: 'finance.cfo-fpa',
    archetype: 'strategist',
    priority: 25,
    writesAllowed: true,
    verifiedBy: 'edgelord-redteam',
    toolingNeed: 'none',
    skills: [],
    frameworks: ['Anchor analysis in SaaS Rule of 40, LTV:CAC payback cohorts, and gross-margin burn multiples.'],
    invariants: ['Reconcile ARR bridge (beginning + new + expansion - churn === ending) before board commentary.'],
    antiPatterns: ['Never blend gross revenue and net revenue retention without cohort vintage disclosure.'],
  };

  for (const promptStyle of VALID_PROMPT_STYLES) {
    for (const boardCeremony of VALID_BOARD_CEREMONIES) {
      const weights = {};
      for (const promptWeight of VALID_PROMPT_WEIGHTS) {
        const first = compileCustomPersonaPrompt(cfoPureAnchor, {
          promptWeight,
          promptStyle,
          boardCeremony,
          ztcpMode: 'pack-and-gate',
          customGuidance: 'Check <!-- comment --> & edge quotes "x"',
        });
        const second = compileCustomPersonaPrompt(cfoPureAnchor, {
          promptWeight,
          promptStyle,
          boardCeremony,
          ztcpMode: 'pack-and-gate',
          customGuidance: 'Check <!-- comment --> & edge quotes "x"',
        });
        assert.deepEqual(first, second);
        assert.equal(first.text.includes('<!--'), false);
        assert.equal(first.text.includes('-->'), false);
        assert.equal(first.byteLength, Buffer.byteLength(first.text, 'utf8'));
        assert.ok(Buffer.byteLength(first.summaryDirective, 'utf8') <= MAX_FORGED_DIRECTIVE_BYTES);
        // Pure domain anchoring (toolingNeed === 'none'): zero fake CLI/code gates
        assert.equal(/crew-flashmob pack|crew-flashmob gate|node --test|\$0 Gates/i.test(first.text), false);
        weights[promptWeight] = first;
      }
      assert.ok(weights['ultra-lean'].byteLength <= MAX_FORGED_DIRECTIVE_BYTES);
      assert.ok(weights['ultra-lean'].byteLength < weights.lean.byteLength);
      assert.ok(weights.lean.byteLength < weights.guided.byteLength);
      assert.ok(weights.guided.byteLength < weights.strict.byteLength);
      assert.ok(weights.strict.byteLength <= MAX_COMPILED_PROMPT_BYTES);
    }
  }

  // Non-empty skills emit concise JIT Read(<skillPath>) references
  const forensicSpec = {
    id: 'forensic-auditor',
    handle: 'ForensicAuditor',
    domain: 'finance.forensic-accounting',
    archetype: 'investigator',
    toolingNeed: 'optional',
    verifiedBy: 'gaap-reviewer',
    skills: ['ledger-audit', 'skills/csv/SKILL.md'],
  };
  const compiledWithSkills = compileCustomPersonaPrompt(forensicSpec, {
    promptWeight: 'lean',
    skillPaths: { 'ledger-audit': '/opt/skills/ledger-audit/SKILL.md' },
  });
  assert.match(compiledWithSkills.text, /Read\(\/opt\/skills\/ledger-audit\/SKILL\.md\)/);
  assert.match(compiledWithSkills.text, /Read\(skills\/csv\/SKILL\.md\)/);

  // Fail-closed verifier & self-approval invariants
  assert.throws(
    () =>
      compileCustomPersonaPrompt({
        id: 'bad-verifier',
        handle: 'BadVerifier',
        domain: 'finance.forensic-accounting',
        archetype: 'verifier',
        writesAllowed: true,
      }),
    RangeError
  );
  assert.throws(
    () =>
      compileCustomPersonaPrompt({
        id: 'low-prio-verifier',
        handle: 'LowPrioVerifier',
        domain: 'finance.forensic-accounting',
        archetype: 'verifier',
        priority: 30,
        writesAllowed: false,
      }),
    RangeError
  );
  assert.throws(
    () =>
      compileCustomPersonaPrompt({
        id: 'self-approver',
        handle: 'SelfApprover',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        writesAllowed: true,
        verifiedBy: 'self-approver',
      }),
    RangeError
  );
  assert.throws(
    () =>
      compileCustomPersonaPrompt({
        id: 'bad-skill',
        handle: 'BadSkill',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        skills: ['../secret'],
      }),
    RangeError
  );
  assert.throws(
    () =>
      compileCustomPersonaPrompt({
        id: 'abs-skill',
        handle: 'AbsSkill',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        skills: ['/etc/passwd'],
      }),
    RangeError
  );
  assert.throws(
    () =>
      compileCustomPersonaPrompt({
        id: 'home-skill',
        handle: 'HomeSkill',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        skills: ['~/secret-skill'],
      }),
    RangeError
  );

  // Reject official persona IDs, lane IDs, checker handles, and official handle collisions
  for (const colliding of [
    { id: 'storyteller', handle: 'CustomStory' },
    { id: 'implement', handle: 'CustomImpl' },
    { id: 'userchamp-triage', handle: 'CustomTriage' },
    { id: 'custom-nb', handle: 'NeckBeard' },
    { id: 'custom-nb2', handle: 'Neck Beard' },
  ]) {
    assert.throws(
      () =>
        compileCustomPersonaPrompt({
          id: colliding.id,
          handle: colliding.handle,
          domain: 'finance.cfo-fpa',
          archetype: 'strategist',
        }),
      RangeError
    );
  }

  // Pathological quote-heavy handle in xml-structured ultra-lean still closes </persona_prompt> within <= 512 B
  const quoteHeavyXml = compileCustomPersonaPrompt(
    {
      id: 'a'.repeat(48),
      handle: `A${'"'.repeat(30)}`,
      domain: `${'a'.repeat(28)}.${'b'.repeat(34)}`,
      archetype: 'investigator',
      priority: 190,
      writesAllowed: false,
      verifiedBy: 'none',
      toolingNeed: 'optional',
    },
    {
      promptWeight: 'ultra-lean',
      promptStyle: 'xml-structured',
      boardCeremony: 'full',
    }
  );
  assert.ok(quoteHeavyXml.byteLength <= MAX_FORGED_DIRECTIVE_BYTES);
  assert.ok(quoteHeavyXml.text.endsWith('</persona_prompt>'));
});

