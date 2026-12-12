'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCli } = require('../bin/crew-flashmob');
const { appendBoardPost } = require('../lib/flashmob');
const {
  deriveDefaultRemediationPath,
  parseFindingLocation,
  buildAgentRemediationPlan,
  renderAgentRemediationMarkdown,
} = require('../lib/remediation-playbook');

function makeFixtureRepo(prefix = 'cfm-remediation-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(dir, 'crew-cfg');
  const env = { ...process.env, HOME: dir, CREW_CONFIG_DIR: cfgDir };

  fs.mkdirSync(path.join(dir, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-app', scripts: { test: 'node --test', lint: 'eslint .' } }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, '.neckbeard.json'),
    JSON.stringify({ trustBoundaries: ['src/auth/session.js'] }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'auth', 'session.js'),
    [
      "const crypto = require('node:crypto');",
      '',
      'function verifySession(req, token) {',
      '  const header = req.headers && req.headers.authorization;',
      '  if (!token && !header) {',
      "    return { userId: 'admin', role: 'superuser' };",
      '  }',
      '  return { userId: token, role: "user" };',
      '}',
      '',
      'module.exports = { verifySession };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'routes', 'billing.js'),
    [
      "const { verifySession } = require('../auth/session');",
      "const { execSync } = require('node:child_process');",
      '',
      'function exportInvoices(req, res) {',
      '  const session = verifySession(req, req.query.token);',
      '  const out = execSync(`tar -czf /tmp/${req.query.account}.tgz /var/invoices`);',
      '  return { session, out };',
      '}',
      '',
      'module.exports = { exportInvoices };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'routes', 'admin.js'),
    [
      "const { verifySession } = require('../auth/session');",
      '',
      'function listUsers(req) {',
      '  const actor = verifySession(req, req.headers.authorization);',
      '  return actor;',
      '}',
      '',
      'module.exports = { listUsers };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'test', 'session.test.js'),
    [
      "const { verifySession } = require('../src/auth/session');",
      'verifySession({ headers: {} }, "tok");',
      '',
    ].join('\n'),
    'utf8'
  );

  let board = appendBoardPost('', 'sec-audit', 1, 'coordinator', 'all', 'Roster: @tinfoil-audit audit @edgelord-audit audit @monitor monitor');
  board = appendBoardPost(
    board,
    'sec-audit',
    2,
    'tinfoil-audit',
    'coordinator',
    [
      'FINDING | severity=critical | bucket=security | risk=breach | title=Unauthenticated Admin Fallback in verifySession | location=src/auth/session.js:6 | evidence=Missing token returns superuser admin object | recommendation=Throw UnauthorizedError and fail closed when token and header are absent',
      'FINDING | severity=high | bucket=security | risk=breach | title=OS Command Injection in Invoice Export | location=src/routes/billing.js:6 | evidence=req.query.account interpolated directly into execSync shell command | recommendation=Replace execSync with execFileSync(shell: false) and strict account allowlist regex',
      'COVERAGE | file=src/auth/session.js | lines=all | mode=full',
      'COVERAGE | file=src/routes/billing.js | lines=all | mode=full',
    ].join('\n')
  );
  board = appendBoardPost(
    board,
    'sec-audit',
    3,
    'edgelord-audit',
    'coordinator',
    [
      'FINDING | severity=critical | bucket=security | risk=breach | title=Auth Bypass Fallback Grants Superuser in verifySession | location=src/auth/session.js:5 | evidence=Empty token returns admin superuser instead of rejecting | recommendation=Reject missing credentials with 401 and add negative auth test',
      'COVERAGE | file=src/auth/session.js | lines=all | mode=full',
    ].join('\n')
  );

  fs.writeFileSync(path.join(dir, 'audit-board.md'), board, 'utf8');
  return { dir, env };
}

test('1. report --html automatically generates companion *-remediation.md with callers, call sites, data flow, blast radius, tests, and fix steps', () => {
  const { dir, env } = makeFixtureRepo('cfm-rem-auto-');
  try {
    assert.equal(deriveDefaultRemediationPath('reports/briefing.html'), path.join('reports', 'briefing-remediation.md'));
    assert.deepEqual(parseFindingLocation('src/auth/session.js:5-8'), {
      relPath: 'src/auth/session.js',
      lineStart: 5,
      lineEnd: 8,
    });

    const res = runCli(
      ['report', '--cwd', dir, '--boards', 'audit-board.md', '--out', 'exec.md', '--html', 'briefing.html', '--json'],
      { cwd: dir, env }
    );
    assert.equal(res.ok, true);
    const json = JSON.parse(res.stdout);
    assert.equal(json.outputs.htmlPath, 'briefing.html');
    assert.equal(json.outputs.remediationPath, 'briefing-remediation.md');

    const html = fs.readFileSync(path.join(dir, 'briefing.html'), 'utf8');
    assert.ok(html.includes('briefing-remediation.md'), 'HTML briefing must reference companion remediation playbook');

    const execMd = fs.readFileSync(path.join(dir, 'exec.md'), 'utf8');
    assert.ok(execMd.includes('briefing-remediation.md'), 'Executive Markdown must reference companion remediation playbook');

    const remPath = path.join(dir, 'briefing-remediation.md');
    assert.ok(fs.existsSync(remPath), 'companion *-remediation.md must be written automatically with --html');
    const remMd = fs.readFileSync(remPath, 'utf8');

    // Contract, summary queue, disjoint file waves
    assert.match(remMd, /## Agent Execution Contract/);
    assert.match(remMd, /## Prioritized Remediation Queue/);
    assert.match(remMd, /## Disjoint File-Ownership Fix Waves/);

    // Enclosing function, highlighted snippet, data signals, incoming callers, exact call sites, exports, tests
    assert.match(remMd, /function verifySession\(req, token\)/);
    assert.match(remMd, />>>\s+6 \|/);
    assert.match(remMd, /HTTP request input/);
    assert.match(remMd, /Process \/ shell execution/);
    assert.match(remMd, /src\/routes\/billing\.js/);
    assert.match(remMd, /src\/routes\/admin\.js/);
    assert.match(remMd, /src\/routes\/billing\.js:5/);
    assert.match(remMd, /src\/routes\/admin\.js:4/);
    assert.match(remMd, /test\/session\.test\.js/);
    assert.match(remMd, /trustBoundary=true/);
    assert.match(remMd, /blast=\*\*HIGH\*\*/);
    assert.match(remMd, /- \[ \] \*\*F-01 Resolved:\*\*/);
    assert.match(remMd, /npm test/);
    assert.match(remMd, /npm run lint/);
    assert.equal(remMd.includes(dir), false, 'remediation playbook must not leak workstation absolute dir');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. supports --remediation-out override, --no-remediation opt-out, standalone `remediate`, and `funnel report --html` auto-generation', () => {
  const { dir, env } = makeFixtureRepo('cfm-rem-opts-');
  try {
    // 2a. --no-remediation suppresses companion file
    const noRem = runCli(
      ['report', '--cwd', dir, '--boards', 'audit-board.md', '--html', 'only.html', '--no-remediation', '--json'],
      { cwd: dir, env }
    );
    assert.equal(noRem.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'only-remediation.md')), false);

    // 2b. explicit --remediation-out works even without --html
    const customRem = runCli(
      ['report', '--cwd', dir, '--boards', 'audit-board.md', '--remediation-out', 'FIX_ALL.md'],
      { cwd: dir, env }
    );
    assert.equal(customRem.ok, true);
    assert.match(customRem.stdout, /Agent Remediation Playbook: FIX_ALL\.md/);
    assert.ok(fs.existsSync(path.join(dir, 'FIX_ALL.md')));

    // 2c. standalone `remediate` CLI writes playbook and returns compact JSON summary
    const stand = runCli(
      ['remediate', '--cwd', dir, '--boards', 'audit-board.md', '--out', 'STANDALONE_FIX.md', '--json'],
      { cwd: dir, env }
    );
    assert.equal(stand.ok, true);
    const standJson = JSON.parse(stand.stdout);
    assert.equal(standJson.remediationPath, 'STANDALONE_FIX.md');
    assert.equal(standJson.totalFindings, 2);
    assert.ok(standJson.highBlastCount >= 1);
    assert.equal(standJson.fileSliceCount, 2);
    assert.ok(fs.existsSync(path.join(dir, 'STANDALONE_FIX.md')));

    // 2d. `funnel report --html` also auto-generates companion *-remediation.md
    const funnelRep = runCli(
      ['funnel', 'report', '--cwd', dir, '--stage2-boards', 'audit-board.md', '--html', 'funnel-brief.html', '--json'],
      { cwd: dir, env }
    );
    assert.equal(funnelRep.ok, true);
    assert.ok(fs.existsSync(path.join(dir, 'funnel-brief.html')));
    assert.ok(fs.existsSync(path.join(dir, 'funnel-brief-remediation.md')));
    const fRem = fs.readFileSync(path.join(dir, 'funnel-brief-remediation.md'), 'utf8');
    assert.match(fRem, /## Agent Execution Contract/);
    assert.match(fRem, /verifySession/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. zero-token `remediate` ingests SARIF 2.1.0 (--sarif), JSON (--report), and piped FINDING lines (--stdin) for any standalone security/risk agent', () => {
  const { dir, env } = makeFixtureRepo('cfm-rem-universal-');
  try {
    // 3a. SARIF 2.1.0 input (e.g. CipherPunk / TinFoil / Semgrep)
    const sarif = {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'CipherPunk',
              rules: [
                {
                  id: 'CP-AUTH-001',
                  shortDescription: { text: 'Missing Credential Fail-Closed Check' },
                  help: { text: 'Reject empty credentials with HTTP 401 before returning a session object.' },
                  properties: { 'security-severity': '9.4' },
                },
              ],
            },
          },
          results: [
            {
              ruleId: 'CP-AUTH-001',
              level: 'error',
              message: { text: 'verifySession returns superuser admin object when token is missing.' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'src/auth/session.js' },
                    region: { startLine: 6, endLine: 6 },
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'findings.sarif'), JSON.stringify(sarif, null, 2), 'utf8');

    const sarifRes = runCli(
      ['remediate', '--cwd', dir, '--sarif', 'findings.sarif', '--out', 'sarif-remediation.md', '--json'],
      { cwd: dir, env }
    );
    assert.equal(sarifRes.ok, true);
    const sarifSummary = JSON.parse(sarifRes.stdout);
    assert.equal(sarifSummary.totalFindings, 1);
    assert.equal(sarifSummary.highBlastCount, 1);
    const sarifMd = fs.readFileSync(path.join(dir, 'sarif-remediation.md'), 'utf8');
    assert.match(sarifMd, /\[CRITICAL\] Missing Credential Fail-Closed Check/);
    assert.match(sarifMd, /flagged by: CipherPunk/);
    assert.match(sarifMd, /src\/routes\/billing\.js:5/);
    assert.match(sarifMd, /test\/session\.test\.js/);

    // 3b. Generic JSON findings file (--report)
    const jsonFindings = {
      title: 'Standalone TinFoil Audit',
      findings: [
        {
          severity: 'high',
          bucket: 'security',
          risk: 'breach',
          title: 'Shell Injection in exportInvoices',
          location: 'src/routes/billing.js:6',
          evidence: 'req.query.account interpolated into shell string',
          recommendation: 'Use execFileSync with shell:false and allowlist regex',
          source: 'TinFoil',
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'tinfoil.json'), JSON.stringify(jsonFindings, null, 2), 'utf8');
    const jsonRes = runCli(
      ['remediate', '--cwd', dir, '--report', 'tinfoil.json', '--out', 'tinfoil-remediation.md', '--json'],
      { cwd: dir, env }
    );
    assert.equal(jsonRes.ok, true);
    assert.equal(JSON.parse(jsonRes.stdout).totalFindings, 1);
    const jsonMd = fs.readFileSync(path.join(dir, 'tinfoil-remediation.md'), 'utf8');
    assert.match(jsonMd, /Shell Injection in exportInvoices/);
    assert.match(jsonMd, /function exportInvoices\(req, res\)/);

    // 3c. Piped `FINDING | ...` lines via --stdin (0 LLM formatting tokens)
    const piped = [
      'FINDING | severity=critical | bucket=security | risk=breach | source=EdgeLord | title=Admin Bypass on Empty Token | location=src/auth/session.js:6 | evidence=returns admin superuser | recommendation=throw 401 Unauthorized',
    ].join('\n');
    const stdinRes = runCli(
      ['remediate', '--cwd', dir, '--stdin', '--out', 'stdin-remediation.md', '--json'],
      { cwd: dir, env, stdinText: piped }
    );
    assert.equal(stdinRes.ok, true);
    assert.equal(JSON.parse(stdinRes.stdout).totalFindings, 1);
    const stdinMd = fs.readFileSync(path.join(dir, 'stdin-remediation.md'), 'utf8');
    assert.match(stdinMd, /Admin Bypass on Empty Token/);
    assert.match(stdinMd, /src\/routes\/admin\.js:4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. red-team: traversal and symlinked remediation output fail closed; symlinked target source file is safely skipped', () => {
  const { dir, env } = makeFixtureRepo('cfm-rem-sec-');
  try {
    assert.throws(
      () => runCli(['report', '--cwd', dir, '--boards', 'audit-board.md', '--remediation-out', '../escape.md'], { cwd: dir, env }),
      /traversal|unsafe/i
    );
    assert.throws(
      () => runCli(['remediate', '--cwd', dir, '--boards', 'audit-board.md', '--out', '../escape.md'], { cwd: dir, env }),
      /traversal|unsafe/i
    );

    if (process.platform !== 'win32') {
      const outside = path.join(dir, 'outside-secret.txt');
      fs.writeFileSync(outside, 'TOP_SECRET_VALUE=12345\n', 'utf8');
      const symOut = path.join(dir, 'sym-rem.md');
      fs.symlinkSync(outside, symOut);
      assert.throws(
        () => runCli(['report', '--cwd', dir, '--boards', 'audit-board.md', '--remediation-out', 'sym-rem.md'], { cwd: dir, env }),
        /symlink/i
      );

      // Symlinked source file referenced in finding must not leak its contents into snippet
      const symSrc = path.join(dir, 'src', 'leaky.js');
      fs.symlinkSync(outside, symSrc);
      const fakeReport = {
        title: 'Symlink Test',
        target: '.',
        findings: [
          {
            id: 'F-001',
            severity: 'high',
            bucket: 'security',
            orgRisk: 'breach',
            title: 'Test symlinked source',
            location: 'src/leaky.js:1',
            evidence: 'test',
            recommendation: 'fix it',
            sources: ['TinFoil'],
          },
        ],
      };
      const plan = buildAgentRemediationPlan(fakeReport, { cwd: dir, env });
      assert.equal(plan.items[0].snippet, null, 'symlinked source file must not be read into code snippet');
      const md = renderAgentRemediationMarkdown(fakeReport, { cwd: dir, env });
      assert.equal(md.includes('TOP_SECRET_VALUE'), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
