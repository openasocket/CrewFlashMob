#!/usr/bin/env node
'use strict';
/**
 * Standalone Crew Flashmob CLI (`crew-flashmob` / `crew-mob`).
 *
 * Commands:
 *   crew-flashmob plan [--json]                         Read JSON FlashmobRequest on stdin, emit validated plan.
 *   crew-flashmob mob plan [--json]                     Alias for `plan`.
 *   crew-flashmob board validate --file <path>          Validate a `.crew/flashmob/<name>/board.md` file.
 *   crew-flashmob board post --file <path> --flashmob <slug> --number <n> --from <h> --to <h> [--body <text>]
 *   crew-flashmob status [--json] [--cwd <dir>]         List installed Crew personas and active flashmob boards.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  OFFICIAL_HANDLES,
  planFlashmob,
  parseBoard,
  appendBoardPost,
  slugOk,
} = require('../lib/flashmob');

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_BOARD_BYTES = 512 * 1024;

function readStdinBounded(maxBytes = MAX_STDIN_BYTES) {
  const raw = fs.readFileSync(0, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new Error(`Input exceeds ${maxBytes} byte limit`);
  }
  return raw;
}

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function assertNoSymlinkChain(targetPath, stopDir = null) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const stop = stopDir ? path.resolve(stopDir) : root;
  let current = resolved;
  const chain = [];
  while (true) {
    chain.push(current);
    if (current === stop || current === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const p of chain.reverse()) {
    if (process.platform === 'darwin' && p !== resolved && DARWIN_SYSTEM_SYMLINKS.has(p)) {
      continue;
    }
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink path: ${p}`);
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
  }
}

function writeFileAtomicNoFollow(filePath, content) {
  const dir = path.dirname(path.resolve(filePath));
  assertNoSymlinkChain(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function detectInstalledPersonas(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const claudeRoot = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codexRoot = env.CODEX_HOME || path.join(home, '.codex');
  const agyPlugins = path.join(home, '.gemini', 'config', 'plugins');
  const grokPlugins = path.join(home, '.grok', 'installed-plugins');

  const personas = [];
  for (const [id, displayName] of Object.entries(OFFICIAL_HANDLES)) {
    const harnesses = [];
    if (fs.existsSync(path.join(claudeRoot, 'plugins', 'cache', id)) || fs.existsSync(path.join(claudeRoot, 'plugins', 'marketplaces', id))) {
      harnesses.push('claude');
    }
    if (fs.existsSync(path.join(codexRoot, 'plugins', 'cache', id))) {
      harnesses.push('codex');
    }
    if (fs.existsSync(path.join(agyPlugins, id))) {
      harnesses.push('antigravity');
    }
    if (fs.existsSync(grokPlugins)) {
      try {
        const entries = fs.readdirSync(grokPlugins);
        if (entries.some((e) => e === id || e === `${id}-local` || e.startsWith(`${id}-`))) {
          harnesses.push('grok');
        }
      } catch {}
    }
    if (harnesses.length > 0) {
      personas.push({ id, displayName, harnesses });
    }
  }
  return personas;
}

function discoverActiveBoards(cwd = process.cwd()) {
  const root = path.join(path.resolve(cwd), '.crew', 'flashmob');
  const boards = [];
  if (!fs.existsSync(root)) return boards;
  try {
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return boards;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !slugOk(entry.name)) continue;
      const boardFile = path.join(root, entry.name, 'board.md');
      try {
        const st = fs.lstatSync(boardFile);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BOARD_BYTES) continue;
        const parsed = parseBoard(fs.readFileSync(boardFile, 'utf8'));
        boards.push({
          flashmob: parsed.flashmob,
          path: path.relative(path.resolve(cwd), boardFile),
          postCount: parsed.posts.length,
          lastPost: parsed.posts.length > 0 ? parsed.posts[parsed.posts.length - 1].number : 0,
        });
      } catch (err) {
        boards.push({
          flashmob: entry.name,
          path: path.relative(path.resolve(cwd), boardFile),
          error: err.message,
        });
      }
    }
  } catch {}
  return boards;
}

function formatPlanHuman(plan) {
  const lines = [
    `Flashmob Plan: ${plan.name} (host=${plan.host}, separateWorkingCopies=${plan.separateWorkingCopies})`,
    `Host rule: ${plan.hostRule}`,
    'Members:',
  ];
  for (const m of plan.members) {
    const mode = m.writes ? 'write' : 'read-only';
    const scope = m.owns.length > 0 ? ` owns=[${m.owns.join(', ')}]` : '';
    const checks = m.checks.length > 0 ? ` checks=[${m.checks.join(', ')}]` : '';
    lines.push(`  - @${m.handle} [${m.kind}] persona=${m.personaId} skill=${m.skill} spawn=${m.spawn} (${mode})${scope}${checks}`);
  }
  return lines.join('\n');
}

function formatUsage() {
  return [
    'Usage: crew-flashmob <command> [options]',
    '',
    'Commands:',
    '  plan [--json]                Validate a JSON FlashmobRequest on stdin and emit the plan',
    '  mob plan [--json]            Alias for `plan`',
    '  board validate --file <p>    Validate a closed-marker Crew flashmob board file',
    '  board post --file <p> --flashmob <slug> --number <n> --from <h> --to <h> [--body <text>]',
    '                               Atomically append an idempotent post (reads stdin if --body omitted)',
    '  status [--json] [--cwd <d>]  List installed Crew personas and active .crew/flashmob boards',
    '  -h, --help                   Show this help message',
  ].join('\n');
}

function getFlagValue(args, name) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return null;
}

function runCli(argv, io = {}) {
  const env = io.env || process.env;
  const readStdin = io.readStdin || readStdinBounded;
  const args = [...argv];
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    return { ok: true, stdout: `${formatUsage()}\n` };
  }

  let cmd = args.shift();
  if (cmd === 'mob' || cmd === 'flashmob') {
    cmd = args.shift() || '';
  }
  const asJson = args.includes('--json');

  if (cmd === 'plan') {
    const raw = readStdin();
    let req;
    try {
      req = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON on stdin: ${err.message}`);
    }
    const plan = planFlashmob(req);
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(plan, null, 2)}\n` : `${formatPlanHuman(plan)}\n`,
      data: plan,
    };
  }

  if (cmd === 'board') {
    const sub = args.shift();
    const file = getFlagValue(args, '--file');
    if (!file) throw new Error('Missing required --file <path>');
    if (sub === 'validate') {
      assertNoSymlinkChain(file);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_BOARD_BYTES) {
        throw new Error('Board file must be a regular file within size limit');
      }
      const parsed = parseBoard(fs.readFileSync(file, 'utf8'));
      const summary = { ok: true, flashmob: parsed.flashmob, postCount: parsed.posts.length };
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(summary, null, 2)}\n`
          : `Board OK: flashmob=${parsed.flashmob} posts=${parsed.posts.length}\n`,
        data: summary,
      };
    }
    if (sub === 'post') {
      const flashmob = getFlagValue(args, '--flashmob');
      const numberRaw = getFlagValue(args, '--number');
      const from = getFlagValue(args, '--from');
      const to = getFlagValue(args, '--to');
      let body = getFlagValue(args, '--body');
      if (body === null) body = readStdin();
      const number = Number.parseInt(String(numberRaw || ''), 10);
      assertNoSymlinkChain(file);
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const updated = appendBoardPost(existing, flashmob, number, from, to, body);
      writeFileAtomicNoFollow(file, updated);
      const result = { ok: true, file, flashmob, number, from, to };
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(result, null, 2)}\n` : `Posted #${number} (${from} -> ${to}) to ${file}\n`,
        data: result,
      };
    }
    throw new Error(`Unknown board subcommand: ${sub || '(missing)'}`);
  }

  if (cmd === 'status') {
    const cwd = getFlagValue(args, '--cwd') || process.cwd();
    const personas = detectInstalledPersonas(env);
    const boards = discoverActiveBoards(cwd);
    const payload = { personas, boards };
    if (asJson) {
      return { ok: true, stdout: `${JSON.stringify(payload, null, 2)}\n`, data: payload };
    }
    const lines = [
      `Installed Crew Personas (${personas.length}):`,
      ...personas.map((p) => `  - ${p.displayName} (${p.id}): ${p.harnesses.join(', ')}`),
      `Active Flashmob Boards (${boards.length}):`,
      ...(boards.length === 0
        ? ['  (none in .crew/flashmob/)']
        : boards.map((b) =>
            b.error
              ? `  - ${b.flashmob} (${b.path}): INVALID (${b.error})`
              : `  - ${b.flashmob} (${b.path}): ${b.postCount} posts (last #${b.lastPost})`
          )),
    ];
    return { ok: true, stdout: `${lines.join('\n')}\n`, data: payload };
  }

  throw new Error(`Unknown command: ${cmd}`);
}

if (require.main === module) {
  try {
    const res = runCli(process.argv.slice(2));
    process.stdout.write(res.stdout);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  runCli,
  detectInstalledPersonas,
  discoverActiveBoards,
  assertNoSymlinkChain,
  writeFileAtomicNoFollow,
};
