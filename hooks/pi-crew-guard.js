'use strict';
const fs = require('node:fs'), path = require('node:path'), setOf = (s) => new Set(s.split(' '));
const WRITE_TOOLS = setOf('write edit write_file edit_file create_file delete_file remove_file move_file rename_file patch apply_patch ast_edit multi_edit notebook_edit replace'), SHELL_TOOLS = setOf('bash shell sh exec run_command terminal command');
const WRAPPERS = setOf('sudo env command nohup time xargs nice'), REMOTE_FETCH_BINS = setOf('curl wget irm iwr invoke-restmethod invoke-webrequest'), EXEC_SINK_BINS = setOf('sh bash zsh dash ash ksh iex invoke-expression eval source python python3 node perl ruby');
const MUTATING_BINS = setOf('rm mv cp mkdir rmdir touch chmod chown chgrp ln unlink install truncate dd tee patch sponge'), MUTATING_GIT = setOf('commit push add rm mv reset checkout switch restore clean merge rebase cherry-pick revert stash tag apply am');
const CTRL_RE = /[\x00-\x1f\x7f]/, PROTECTED_REL_RE = /^(?:\.crew\.json|\.ai-audit(?:\/|$))/i, PROTECTED_CMD_RE = /(?:^|[\s'"=(/\\])(?:\.crew\.json|\.ai-audit)(?:$|[\s'"/\\,;)])/i;
const INLINE_WRITE_RE = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|(?:rm|rmdir|unlink|mkdir|rename|copyFile)Sync|fs\.(?:promises\.)?(?:rm|rmdir|unlink|mkdir|rename|copyFile)|shutil\.|os\.(?:remove|unlink|rename)|write_(?:text|bytes))\b|\bopen\s*\([^)\n]{0,120},\s*['"][wax+]/;
function normalizeRelPath(targetPath, cwd) {
  if (typeof targetPath !== 'string') return null;
  const raw = targetPath.trim(), posixRaw = raw.replace(/\\/g, '/');
  if (!raw || raw.startsWith('~') || CTRL_RE.test(raw) || (process.platform !== 'win32' && /^[A-Za-z]:\//.test(posixRaw))) return null;
  const base = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd()), rel = path.relative(base, path.resolve(base, posixRaw)).replace(/\\/g, '/');
  return (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) ? null : rel;
}
function parseSliceOwns(rawOwns) {
  const seen = new Set(), out = [];
  for (const item of Array.isArray(rawOwns) ? rawOwns : typeof rawOwns === 'string' ? rawOwns.split(',') : []) {
    let p = typeof item === 'string' && item.length <= 1024 ? item.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '') : '', e = p.length;
    while (e > 0 && p[e - 1] === '/') e -= 1; p = p.slice(0, e);
    if (p && !p.startsWith('/') && !p.startsWith('~') && !/^[A-Za-z]:/.test(p) && !CTRL_RE.test(p) && !p.split('/').some((s) => !s || s === '.' || s === '..') && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out;
}
function matchSeg(pat, str) {
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === str[si])) { pi += 1; si += 1; }
    else if (pi < pat.length && pat[pi] === '*') { star = pi++; mark = si; }
    else if (star !== -1) { pi = star + 1; si = ++mark; } else return false;
  }
  while (pi < pat.length && pat[pi] === '*') pi += 1;
  return pi === pat.length;
}
function matchPattern(pat, rel) {
  if (!pat.includes('*') && !pat.includes('?')) return rel === pat || rel.startsWith(`${pat}/`);
  const p = pat.split('/'), r = rel.split('/'), seen = new Uint8Array((p.length + 1) * (r.length + 1));
  const walk = (i, j) => { const k = i * (r.length + 1) + j; if (seen[k]) return false; if (i === p.length) return j === r.length; return (p[i] === '**' ? (walk(i + 1, j) || (j < r.length && walk(i, j + 1))) : (j < r.length && matchSeg(p[i], r[j]) && walk(i + 1, j + 1))) || (seen[k] = 1, false); };
  return walk(0, 0);
}
function checkPathEscape(targetPath, cwd) {
  const raw = typeof targetPath === 'string' ? targetPath.trim() : '', posixRaw = raw.replace(/\\/g, '/');
  if (!raw || raw.startsWith('~') || CTRL_RE.test(raw)) return 0;
  const base = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd());
  let baseReal = base;
  try { if (fs.lstatSync(base).isSymbolicLink()) return 1; baseReal = fs.realpathSync(base); } catch (e) { if (!e || e.code !== 'ENOENT') return 1; }
  const abs = path.resolve(base, posixRaw), rel = normalizeRelPath(targetPath, base);
  if (rel) { let cur = base; for (const seg of rel.split('/')) { cur = path.join(cur, seg); try { if (fs.lstatSync(cur).isSymbolicLink()) return 1; } catch (e) { if (e && e.code === 'ENOENT') break; return 1; } } }
  else { try { if (fs.lstatSync(abs).isSymbolicLink()) return 1; } catch (e) { if (!e || e.code !== 'ENOENT') return 1; } }
  let anc = abs; while (!fs.existsSync(anc)) { const next = path.dirname(anc); if (next === anc) return 0; anc = next; }
  try { const rr = path.relative(baseReal, path.join(fs.realpathSync(anc), path.relative(anc, abs))).replace(/\\/g, '/'); return rr && !rr.startsWith('../') && PROTECTED_REL_RE.test(rr) ? 2 : 0; } catch { return 1; }
}
function isPathAllowedByOwns(targetPath, owns, options) {
  const cwd = typeof options === 'string' ? options : options && options.cwd, rel = normalizeRelPath(targetPath, cwd);
  return Boolean(rel && !checkPathEscape(targetPath, cwd) && !PROTECTED_REL_RE.test(rel) && (rel === '.crew/flashmob' || rel.startsWith('.crew/flashmob/') || parseSliceOwns(owns).some((pat) => matchPattern(pat, rel))));
}
function unwrapTokens(seg) {
  const clean = (t) => { const s = String(t || ''); let a = 0, b = s.length; while (a < b && '\'"(`'.includes(s[a])) a += 1; while (b > a && '\'");`'.includes(s[b - 1])) b -= 1; return path.posix.basename(s.slice(a, b)).toLowerCase(); }, toks = seg.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  for (; i < toks.length; i += 1) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) continue;
    if (!WRAPPERS.has(clean(toks[i]))) break;
    while (i + 1 < toks.length && toks[i + 1].startsWith('-')) i += toks[i + 1] === '-u' ? 2 : 1;
  }
  return { bin: clean(toks[i]), rest: toks.slice(i + 1) };
}
function hasFileRedirect(cmd) {
  for (let i = 0; i < cmd.length; i += 1) {
    if (cmd[i] !== '>' || cmd[i - 1] === '>' || cmd[i - 1] === '=' || cmd[i - 1] === '-' || cmd[i + 1] === '=') continue;
    let j = cmd[i + 1] === '>' || cmd[i + 1] === '|' ? i + 2 : i + 1;
    if (cmd[j] === '&' && /[0-9-]/.test(cmd[j + 1] || '')) continue;
    while (j < cmd.length && (cmd[j] === ' ' || cmd[j] === '\t')) j += 1;
    let k = j; while (k < cmd.length && !/[\s;|&)]/.test(cmd[k])) k += 1;
    if (cmd.slice(j, k).replace(/^['"]|['"]$/g, '') !== '/dev/null') return true;
  }
  return false;
}
function hasMutatingSegment(cmd) {
  for (const seg of cmd.split(/(?:;|&&|\|\||\|(?!\|)|&(?![>&])|\n|\$\(|`|\()/)) {
    const { bin, rest } = unwrapTokens(seg);
    if (!bin) continue;
    if (MUTATING_BINS.has(bin) || (bin === 'sed' && rest.some((a) => a === '-i' || a.startsWith('-i') || a.startsWith('--in-place'))) || (bin === 'perl' && rest.some((a) => /^-[A-Za-z]*i/.test(a)))) return true;
    if (bin === 'git') {
      let gi = 0; while (gi < rest.length && rest[gi].startsWith('-')) gi += /^-(?:C|c|-git-dir|-work-tree)$/.test(rest[gi]) ? 2 : 1;
      const sub = (rest[gi] || '').toLowerCase();
      if (MUTATING_GIT.has(sub) || (sub === 'branch' && rest.slice(gi + 1).some((a) => /^-(?:[dDmMcC]|-(?:delete|move|copy))$/.test(a)))) return true;
    }
    if (/^(?:npm|pnpm|yarn|bun|pip3?|cargo)$/.test(bin) && rest.some((a) => /^(?:i|install|add|remove|uninstall|rm|update|init|publish)$/.test(a))) return true;
  }
  return false;
}
function classifyShell(command, readOnly) {
  if (typeof command !== 'string') return 'Invalid shell command payload';
  const cmd = command.trim();
  if (!cmd) return null;
  if (/(?:^|\s)--no-verify(?:\s|=|$)/.test(cmd)) return 'Blocked --no-verify git hook bypass';
  let sawFetch = false;
  for (const stage of cmd.split(/(?<!\|)\|&?(?!\|)/)) { const { bin } = unwrapTokens(stage); if (sawFetch && EXEC_SINK_BINS.has(bin)) return 'Blocked remote pipe-to-interpreter execution'; if (REMOTE_FETCH_BINS.has(bin)) sawFetch = true; }
  if (cmd.includes('<(') || cmd.includes('$(') || cmd.includes('`')) {
    const bins = cmd.split(/(?:;|&&|\|\||<\(|\$\(|`|\n)/).map((s) => unwrapTokens(s).bin);
    if (bins.some((b) => REMOTE_FETCH_BINS.has(b)) && bins.some((b) => EXEC_SINK_BINS.has(b))) return 'Blocked remote substitution execution';
  }
  const mutates = hasFileRedirect(cmd) || hasMutatingSegment(cmd) || INLINE_WRITE_RE.test(cmd);
  if (mutates && PROTECTED_CMD_RE.test(cmd)) return 'Blocked write to protected .crew.json or .ai-audit path';
  return (readOnly && mutates) ? 'Blocked mutating shell command in read-only slice (CREW_SLICE_READONLY=1)' : null;
}
function isDangerousShellCommand(command, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return Boolean(classifyShell(command, Boolean(opts.readOnly || (opts.env && opts.env.CREW_SLICE_READONLY === '1'))));
}
function extractPaths(input) {
  if (!input || typeof input !== 'object') return [];
  const out = ['path', 'file_path', 'filePath', 'file', 'target', 'destination', 'to', 'from'].map((k) => input[k]);
  for (const e of Array.isArray(input.edits) ? input.edits : []) if (e) out.push(e.path || e.filePath || e.file_path);
  for (const f of Array.isArray(input.files) ? input.files : []) out.push(typeof f === 'string' ? f : f && (f.path || f.filePath));
  for (const b of [input.patch, input.diff]) if (typeof b === 'string') for (const ln of b.split('\n')) { const m = /^(?:\*\*\* (?:Update|Add|Delete) File:|\+\+\+ b\/|@@:open)\s*(\S+)/.exec(ln.trim()); if (m) out.push(m[1]); }
  return out.filter((v) => typeof v === 'string' && v.trim());
}
function evaluatePiToolCall(toolNameOrEvent, input, options = {}) {
  const isEv = toolNameOrEvent && typeof toolNameOrEvent === 'object', opts = (isEv ? input : options) || {}, env = opts.env || process.env, cwd = opts.cwd || process.cwd();
  const tool = String(isEv ? toolNameOrEvent.toolName || toolNameOrEvent.name || '' : toolNameOrEvent || '').trim().toLowerCase(), args = isEv ? toolNameOrEvent.input || toolNameOrEvent.args || {} : input;
  const readOnly = Boolean(opts.readOnly || env.CREW_SLICE_READONLY === '1'), deny = (reason) => ({ allowed: false, block: true, reason });
  if (WRITE_TOOLS.has(tool)) {
    if (readOnly) return deny(`Tool '${tool}' denied in read-only slice (CREW_SLICE_READONLY=1)`);
    const paths = extractPaths(args), rawOwns = opts.owns !== undefined ? opts.owns : env.CREW_SLICE_OWNS;
    for (const p of paths) { const rel = normalizeRelPath(p, cwd), esc = checkPathEscape(p, cwd); if (esc === 1) return deny(`Write through symlink '${p}' denied`); if (esc === 2 || (rel && PROTECTED_REL_RE.test(rel)) || /(?:^|[\\/])(?:\.crew\.json|\.ai-audit)(?:$|[\\/])/i.test(p)) return deny(`Write to protected path '${p}' denied`); }
    if (Array.isArray(rawOwns) ? rawOwns.length > 0 : (typeof rawOwns === 'string' && Boolean(rawOwns.trim()))) {
      const owns = parseSliceOwns(rawOwns); if (!paths.length) return deny(`Tool '${tool}' missing target path under CREW_SLICE_OWNS`);
      for (const p of paths) if (!isPathAllowedByOwns(p, owns, { cwd })) return deny(`Path '${p}' outside slice owns (${owns.join(', ')})`);
    }
  } else if (SHELL_TOOLS.has(tool)) { const reason = classifyShell(String(typeof args === 'string' ? args : args && (args.command ?? args.cmd ?? args.script ?? '')), readOnly); if (reason) return deny(reason); }
  return { allowed: true, block: false, reason: null };
}
function createCrewPiGuardExtension(defaultOptions = {}) {
  return function registerCrewPiGuard(pi) {
    if (!pi || typeof pi.on !== 'function') return pi;
    const getEnv = () => (defaultOptions && defaultOptions.env) || process.env, syncTools = () => {
      if (getEnv().CREW_SLICE_READONLY !== '1' || typeof pi.setActiveTools !== 'function') return;
      const base = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : ['read', 'bash', 'grep', 'find', 'ls'];
      if (Array.isArray(base)) pi.setActiveTools(base.filter((t) => !WRITE_TOOLS.has(String(t || '').toLowerCase())));
    };
    pi.on('session_start', syncTools); pi.on('before_agent_start', syncTools);
    pi.on('tool_call', (event, ctx) => { const res = evaluatePiToolCall(event, { env: getEnv(), cwd: (ctx && ctx.cwd) || (defaultOptions && defaultOptions.cwd) || process.cwd() }); return res.block ? { block: true, reason: res.reason } : undefined; });
    return pi;
  };
}
const defaultExtension = createCrewPiGuardExtension();
module.exports = Object.assign(defaultExtension, { default: defaultExtension, parseSliceOwns, isPathAllowedByOwns, isDangerousShellCommand, evaluatePiToolCall, createCrewPiGuardExtension });
