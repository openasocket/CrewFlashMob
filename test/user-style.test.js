'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCli } = require('../bin/crew-flashmob');
const { planFlashmob } = require('../lib/flashmob');
const {
  DEFAULT_MAX_DIRECTIVE_BYTES,
  extractStyleFromSamples,
  compileUserStyleDirective,
  createUserStyleResolver,
  lintTextAgainstUserStyle,
  readUserStyleProfile,
  saveUserStyleProfile,
} = require('../lib/user-style');

function makeTempEnv(prefix = 'cfm-style-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(dir, 'crew-cfg');
  const env = { ...process.env, HOME: dir, CREW_CONFIG_DIR: cfgDir };
  delete env.CREW_USER_STYLE;
  return { dir, cfgDir, env };
}

test('1. zero overhead when unconfigured: 0 bytes added to plan/audit-plan briefs and exact crew-core parity preserved', () => {
  const { dir, env } = makeTempEnv('cfm-style-zero-');
  try {
    const req = {
      name: 'parity-check',
      host: 'claude',
      slices: [
        { id: 'story-copy', lane: 'narrative', summary: 'Draft release note', owns: ['README.md'], writes: true, doneWhen: 'Draft ready' },
        { id: 'sec-check', lane: 'appsec', summary: 'Audit auth', owns: ['src/auth.js'], writes: false, doneWhen: 'Board posted' },
      ],
    };
    const pure = planFlashmob(req);
    const withEmptyResolver = planFlashmob(req, { userStyleResolver: createUserStyleResolver(env) });
    assert.deepEqual(withEmptyResolver, pure, 'unconfigured userStyleResolver must be byte-identical to pure planFlashmob');

    const showRes = runCli(['style', 'show', '--json'], { cwd: dir, env });
    assert.equal(showRes.ok, true);
    const showJson = JSON.parse(showRes.stdout);
    assert.equal(showJson.configured, false);
    assert.equal(showJson.directiveBytes, 0);
    assert.equal(showJson.compiledDirective, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. $0 stylometric trainer extracts cadence, contractions, thinking heuristics, and AI-slop bans from user files & scopes cleanly across agents', () => {
  const { dir, cfgDir, env } = makeTempEnv('cfm-style-train-');
  try {
    const samplePath = path.join(dir, 'my-notes.md');
    fs.writeFileSync(
      samplePath,
      [
        '# Bottom Line',
        '',
        "We don't ship code without measured proof. Lead with the risk and the blast radius first.",
        "- Keep diffs small and fail closed on bad input.",
        "- Don't guess tradeoffs when you can benchmark latency and cost.",
        "- Verify every edge case with a regression test.",
        "If an abstraction doesn't pay for its overhead, cut it. We're optimizing for clarity, not fluff.",
      ].join('\n'),
      'utf8'
    );

    const trainRes = runCli(
      ['style', 'train', '--cwd', dir, '--from-files', 'my-notes.md', '--json'],
      { cwd: dir, env }
    );
    assert.equal(trainRes.ok, true);
    const trained = JSON.parse(trainRes.stdout);
    assert.equal(trained.llmTokensUsedForTraining, 0);
    assert.ok(trained.directiveBytes > 0 && trained.directiveBytes <= DEFAULT_MAX_DIRECTIVE_BYTES);
    assert.equal(trained.profile.writingVoice.useContractions, true);
    assert.equal(trained.profile.writingVoice.useBullets, true);
    assert.equal(trained.profile.writingVoice.useEmoji, false);
    assert.ok(trained.profile.writingVoice.avoid.includes('delve'));
    assert.ok(trained.profile.thinkingStyle.heuristics.some((h) => /BLUF|risk-first/i.test(h)));

    const cfgPath = path.join(cfgDir, 'user-style.json');
    assert.ok(fs.existsSync(cfgPath));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }

    // Default scope: thinking=all, voice=comms
    // -> storyteller gets BOTH thinking + voice; tinfoil gets ONLY thinking (0 voice tokens!)
    const storyDir = compileUserStyleDirective('storyteller', { env });
    const tinfoilDir = compileUserStyleDirective('tinfoil', { env });
    assert.ok(storyDir && storyDir.includes('thinking=[') && storyDir.includes('voice=['));
    assert.ok(tinfoilDir && tinfoilDir.includes('thinking=[') && !tinfoilDir.includes('voice=['));
    assert.ok(Buffer.byteLength(storyDir, 'utf8') <= DEFAULT_MAX_DIRECTIVE_BYTES);

    // Deterministic KV-cache stability: two calls produce byte-identical output
    assert.equal(compileUserStyleDirective('storyteller', { env }), storyDir);

    // Wired automatically into `crew-flashmob plan --json` and `audit-plan --json`
    const planReq = JSON.stringify({
      name: 'styled-wave',
      host: 'claude',
      slices: [
        { id: 'copy', lane: 'narrative', summary: 'Write launch notes', owns: ['README.md'], writes: true, doneWhen: 'Done' },
        { id: 'sec', lane: 'appsec', summary: 'Audit auth', owns: ['src/auth.js'], writes: false, doneWhen: 'Done' },
      ],
    });
    const cliPlan = runCli(['plan', '--json'], { cwd: dir, env, readStdin: () => planReq });
    assert.equal(cliPlan.ok, true);
    const parsedPlan = JSON.parse(cliPlan.stdout);
    const copyMember = parsedPlan.members.find((m) => m.handle === 'copy');
    const secMember = parsedPlan.members.find((m) => m.handle === 'sec');
    assert.ok(copyMember.brief.includes('User style (non-overriding; never weaken safety/verification gates):'));
    assert.ok(copyMember.brief.includes('voice=['));
    assert.ok(secMember.brief.includes('thinking=['));
    assert.equal(secMember.brief.includes('voice=['), false, 'engineering/appsec agent gets 0 voice tokens under default comms scope');

    // Kill-switch CREW_USER_STYLE=0 restores 0 bytes immediately
    assert.equal(compileUserStyleDirective('storyteller', { env: { ...env, CREW_USER_STYLE: '0' } }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. single-agent style override applies ONLY to that agent (0 bytes on all other agents) and $0 style lint detects drift', () => {
  const { dir, env } = makeTempEnv('cfm-style-agent-');
  try {
    const setRes = runCli(
      [
        'style', 'set',
        '--agent', 'cloutchaser',
        '--tone', 'sharp founder voice',
        '--avoid', 'delve,synergy,game-changer',
        '--contractions', 'true',
        '--emoji', 'false',
        '--exclamations', 'false',
        '--json',
      ],
      { cwd: dir, env }
    );
    assert.equal(setRes.ok, true);

    // Only cloutchaser gets a directive; every other persona pays 0 bytes
    assert.ok(compileUserStyleDirective('cloutchaser', { env }).includes('sharp founder voice'));
    assert.equal(compileUserStyleDirective('neckbeard', { env }), null);
    assert.equal(compileUserStyleDirective('storyteller', { env }), null);

    // $0 style drift linter catches banned words, emoji, and stiff non-contractions
    const badDraft = [
      'Let us delve into this game-changer with true synergy! 🚀',
      'We do not compromise and it is not acceptable to miss this!',
      'We cannot ignore that we are building something amazing!',
      'It is clear that you are going to love this!',
    ].join('\n');
    const badLint = runCli(['style', 'lint', '--agent', 'cloutchaser', '--stdin', '--json'], {
      cwd: dir,
      env,
      readStdin: () => badDraft,
    });
    assert.equal(badLint.exitCode, 1);
    const badReport = JSON.parse(badLint.stdout);
    assert.equal(badReport.ok, false);
    assert.ok(badReport.violations.some((v) => v.rule === 'avoid_term'));
    assert.ok(badReport.violations.some((v) => v.rule === 'no_emoji'));
    assert.ok(badReport.violations.some((v) => v.rule === 'prefer_contractions'));

    const goodDraft = "We don't ship fluff. Here's the real benchmark, the risk, and the fix.";
    const goodLint = lintTextAgainstUserStyle(goodDraft, { agentId: 'cloutchaser', env });
    assert.equal(goodLint.ok, true);
    assert.equal(goodLint.score, 100);

    // Reset removes override cleanly
    const resetRes = runCli(['style', 'reset', '--agent', 'cloutchaser', '--json'], { cwd: dir, env });
    assert.equal(resetRes.ok, true);
    assert.equal(readUserStyleProfile(env, 'cloutchaser'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. red-team: symlinked user-style.json, symlinked sample files, and path traversal fail closed', () => {
  const { dir, cfgDir, env } = makeTempEnv('cfm-style-sec-');
  try {
    assert.throws(
      () => runCli(['style', 'train', '--cwd', dir, '--from-files', '../escape.md'], { cwd: dir, env }),
      /traversal/i
    );
    if (process.platform !== 'win32') {
      fs.mkdirSync(cfgDir, { recursive: true });
      const outside = path.join(dir, 'outside.json');
      fs.writeFileSync(outside, '{"enabled":true}', 'utf8');
      fs.symlinkSync(outside, path.join(cfgDir, 'user-style.json'));
      assert.throws(() => readUserStyleProfile(env, null), /symlink/i);
      assert.throws(() => saveUserStyleProfile(extractStyleFromSamples('Direct concise prose.'), { env }), /symlink/i);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
