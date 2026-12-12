'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  LANE_SPECS,
  NON_CODE_ONLY_PERSONAS,
  FlashmobError,
  isSourceCodePath,
  recommendEngineeringLaneForCodePath,
  planFlashmob,
} = require('../lib/flashmob');

const REPO_ROOT = path.resolve(__dirname, '..');

test('1. LANE_SPECS cleanly separates code-writing engineering lanes from non-code artifact lanes and read-only gates', () => {
  const codeLanes = Object.entries(LANE_SPECS)
    .filter(([, spec]) => spec.codeWritesAllowed)
    .map(([lane]) => lane)
    .sort();
  assert.deepEqual(codeLanes, ['crypto', 'decompose', 'experience', 'implement', 'infra']);

  const nonCodeWriteLanes = Object.entries(LANE_SPECS)
    .filter(([, spec]) => spec.writesAllowed && !spec.codeWritesAllowed)
    .map(([lane]) => lane)
    .sort();
  assert.deepEqual(nonCodeWriteLanes, ['growth', 'metrics', 'narrative', 'progress', 'sales', 'support']);

  const readOnlyLanes = Object.entries(LANE_SPECS)
    .filter(([, spec]) => !spec.writesAllowed)
    .map(([lane]) => lane)
    .sort();
  assert.deepEqual(readOnlyLanes, ['appsec', 'audit', 'policy', 'value']);

  for (const lane of nonCodeWriteLanes) {
    assert.equal(NON_CODE_ONLY_PERSONAS.has(LANE_SPECS[lane].persona), true);
  }
});

test('2. isSourceCodePath accurately classifies source code vs docs/copy/assets', () => {
  const codePaths = [
    'src/api/billing.ts',
    'src/app/page.tsx',
    'src/components/HelpCenter.jsx',
    'server/routes/status.js',
    'db/migrations/004_kpi.sql',
    'src/billing',
    'app/dashboard',
    'package.json',
    'Dockerfile',
    'next.config.mjs',
    'infra/main.tf',
    'styles/theme.scss',
    'src/booking-ui.html',
  ];
  for (const p of codePaths) {
    assert.equal(isSourceCodePath(p), true, `expected source code path: ${p}`);
  }

  const nonCodePaths = [
    'README.md',
    'docs/pricing-brief.md',
    'content/launch-copy.mdx',
    'deliverables/q2-brief.md',
    'docs/support/runbook.txt',
    'src/README.md',
    'marketing/hero.svg',
    'docs/kpis.csv',
    'content/pricing-tiers.json',
    'site/index.html',
  ];
  for (const p of nonCodePaths) {
    assert.equal(isSourceCodePath(p), false, `expected non-code path: ${p}`);
  }

  assert.equal(recommendEngineeringLaneForCodePath('src/pages/Pricing.tsx'), 'experience (Hipster)');
  assert.equal(recommendEngineeringLaneForCodePath('infra/main.tf'), 'infra (InfraSmith)');
  assert.equal(recommendEngineeringLaneForCodePath('src/crypto/envelope.ts'), 'crypto (CipherPunk)');
  assert.equal(recommendEngineeringLaneForCodePath('src/api/billing.ts'), 'implement (NeckBeard)');
});

test('3. planFlashmob rejects writes=true on application source code for all 6 non-developer lanes and non-dev session bases', () => {
  const nonDevCodeAttempts = [
    { id: 'billing-api', lane: 'sales', owns: ['src/api/billing.ts'] },
    { id: 'landing-ui', lane: 'growth', owns: ['src/app/page.tsx'] },
    { id: 'tracker-sdk', lane: 'metrics', owns: ['src/analytics/tracker.ts'] },
    { id: 'help-drawer', lane: 'support', owns: ['src/components/HelpCenter.tsx'] },
    { id: 'changelog-ui', lane: 'narrative', owns: ['src/pages/Changelog.jsx'] },
    { id: 'status-api', lane: 'progress', owns: ['server/routes/status.js'] },
    { id: 'billing-dir', lane: 'sales', owns: ['src/billing'] },
    { id: 'kpi-sql', lane: 'metrics', owns: ['db/migrations/004_kpi.sql'] },
  ];

  for (const attempt of nonDevCodeAttempts) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'guardrail-check',
          host: 'claude',
          slices: [
            {
              id: attempt.id,
              lane: attempt.lane,
              summary: 'Build application code',
              owns: attempt.owns,
              writes: true,
              doneWhen: 'tests pass',
            },
          ],
        }),
      (err) =>
        err instanceof FlashmobError &&
        err.code === 'NonCodeLaneCodeWrite' &&
        Array.isArray(err.details.codePaths) &&
        err.details.codePaths.length === 1 &&
        typeof err.details.recommendedLane === 'string'
    );
  }

  // Non-dev session persona with role='implement' and writes=true on source code is also rejected
  for (const nonDevBasis of ['dealmaker', 'cloutchaser', 'measureup', 'userchamp', 'storyteller', 'pacemaker']) {
    assert.throws(
      () =>
        planFlashmob({
          name: 'session-guardrail',
          host: 'claude',
          slices: [
            {
              id: `custom-${nonDevBasis}`,
              persona: {
                id: `custom-${nonDevBasis}`,
                name: 'Custom Builder',
                basis: nonDevBasis,
                role: 'implement',
              },
              summary: 'Implement service module',
              owns: ['src/service/index.ts'],
              writes: true,
              doneWhen: 'tests green',
            },
          ],
        }),
      (err) => err instanceof FlashmobError && err.code === 'NonCodeLaneCodeWrite'
    );
  }
});

test('4. Non-developer lanes STILL succeed on non-code docs/copy/deliverables AND read-only source code inspection', () => {
  const plan = planFlashmob({
    name: 'hybrid-web-app',
    host: 'claude',
    slices: [
      { id: 'auth-api', lane: 'crypto', summary: 'Auth session JWT envelope', owns: ['src/crypto/jwt.ts'], writes: true, doneWhen: 'KAT green' },
      { id: 'billing-api', lane: 'implement', summary: 'Stripe billing routes', owns: ['src/api/billing.ts'], writes: true, doneWhen: 'unit tests green' },
      { id: 'landing-ui', lane: 'experience', summary: 'Landing & pricing UI', owns: ['src/pages/Pricing.tsx'], writes: true, doneWhen: 'a11y green' },
      { id: 'pricing-doc', lane: 'sales', summary: 'Pricing tier brief', owns: ['docs/pricing-brief.md'], writes: true, doneWhen: 'reviewed' },
      { id: 'launch-copy', lane: 'growth', summary: 'Launch blog post', owns: ['content/launch.mdx'], writes: true, doneWhen: 'reviewed' },
      { id: 'kpi-audit', lane: 'metrics', summary: 'Inspect tracker schema read-only', owns: ['src/analytics/tracker.ts'], writes: false, doneWhen: 'spec posted' },
      { id: 'support-docs', lane: 'support', summary: 'Support runbook', owns: ['docs/support/runbook.md'], writes: true, doneWhen: 'complete' },
      { id: 'rel-notes', lane: 'narrative', summary: 'Release notes', owns: ['docs/release-notes.md'], writes: true, doneWhen: 'complete' },
    ],
  });

  const codeWorkers = plan.members.filter((m) => m.kind === 'worker' && m.writes && m.owns.some((p) => isSourceCodePath(p)));
  assert.deepEqual(
    codeWorkers.map((m) => m.personaId).sort(),
    ['cipherpunk', 'hipster', 'neckbeard'],
    'every source-code writer must be an engineering persona'
  );

  // Every code writer is verified by an engineering verifier
  const codeVerifiers = plan.members
    .filter((m) => m.kind === 'verifier' && m.checks.some((h) => codeWorkers.some((w) => w.handle === h)))
    .map((m) => m.handle)
    .sort();
  assert.deepEqual(codeVerifiers, ['cipherpunk-verifier', 'hipster-verifier', 'neckbeard-reviewer']);
});

test('5. Coordinator SKILL.md files explicitly document the engineering vs non-code write boundary', () => {
  const crewPlanSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'crew-plan', 'SKILL.md'), 'utf8');
  const crewMobSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'crew-flashmob', 'SKILL.md'), 'utf8');
  const crewSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'crew', 'SKILL.md'), 'utf8');

  assert.match(crewPlanSkill, /NonCodeLaneCodeWrite/);
  assert.match(crewPlanSkill, /non-developer lanes/i);
  assert.match(crewMobSkill, /Engineering vs Non-Code Write Fence/);
  assert.match(crewMobSkill, /docs\/non-code/);
  assert.match(crewSkill, /non-developer lanes/i);
});
