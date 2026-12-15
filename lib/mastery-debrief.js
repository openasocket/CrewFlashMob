'use strict';
/**
 * Crew Mastery Debrief Engine (`lib/mastery-debrief.js`) — Free / OSS Single-Run Tier
 *
 * Combats AI skill atrophy and protects The Validation Tether (Lovett 2026,
 * arXiv:2607.29380, "The Tragedy of the Cognitive Commons") by transforming
 * real multi-persona swarm artifacts (`board.md`, `plan.json`, `claims.md`,
 * `report.json`) into structured educational Decision / Pushback / Cutline /
 * Repair / Finding Cards with:
 *   - 3 adaptive depth tiers (`foundations`, `practitioner`, `principal`)
 *   - Plain-English analogies & inline glossary for non-technical users
 *   - Concrete trade-offs (pros/cons/rejected alternatives) & failure models for builders/seniors
 *   - Active "Validation Tether" self-checks (question, revealable answer, local verify command)
 *   - Open portable `crew.debrief.v1` JSON schema archived to
 *     `$CREW_CONFIG_DIR/telemetry/debriefs/` for seamless Crew Desktop ingestion.
 *
 * Zero external dependencies, $0.00 deterministic extraction, fail-closed `lstatSync`
 * symlink safety, O(N) non-backtracking parsers, and <= 8192 B CLI JSON cap.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('./fs-safe');
const { parseBoard } = require('./flashmob');

const DEBRIEF_SCHEMA = 'crew.debrief.v1';
const DEBRIEF_SCHEMA_VERSION = 1;
const MAX_DEBRIEF_OUTPUT_BYTES = 8192; // Axis A: CLI --json stdout cap
const MAX_DEBRIEF_FILE_BYTES = 4 * 1024 * 1024; // Axis B: mirrors MAX_BOARD_FILE_BYTES
const MAX_DEBRIEF_INDEX_LINE_BYTES = 4096;
const MAX_CARDS = 24;
const VALID_DEPTHS = Object.freeze(['foundations', 'practitioner', 'principal']);
const VALID_KINDS = Object.freeze(['build', 'audit', 'run']);

/**
 * Curated $0.00 concept knowledge base powering 3-tier explanations,
 * plain-English analogies, inline glossaries, and Validation Tether checks.
 */
const CONCEPT_LIBRARY = Object.freeze({
  'symlink-safety': {
    label: 'Symlink & Path-Traversal Safety (TOCTOU)',
    domain: 'security',
    keywords: ['symlink', 'lstat', 'o_nofollow', 'path traversal', 'realpath', 'toctou', 'ancestor'],
    foundations: {
      why: 'Prevents an attacker or buggy script from tricking the tool into reading or overwriting sensitive files outside the project folder using shortcut links.',
      analogy: 'Like checking the actual street address of a house before delivering a key, instead of blindly following a handwritten forwarding sign stuck to the mailbox.',
      glossary: [
        { term: 'Symlink', definition: 'A filesystem shortcut that points one file path to a different file or folder anywhere on the computer.' },
        { term: 'Fail-Closed', definition: 'Refusing to proceed whenever a safety check is uncertain, rather than guessing and continuing.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Checking `lstatSync` on every ancestor and using `O_NOFOLLOW` adds microseconds of syscall overhead but eliminates arbitrary file-overwrite classes.',
      whenToChooseAlternative: 'Only follow symlinks explicitly for user-configured read-only asset paths after verifying the resolved target stays inside an allowlisted root.',
    },
    principal: {
      failureModel: 'Following symlinks during atomic staging or config writes lets an unprivileged writer redirect `0o600` config updates into `~/.ssh` or shell profiles.',
      edgeCases: ['Parent directory swapped to symlink between stat and open (TOCTOU)', 'macOS OS-level `/var` -> `/private/var` intermediate symlinks'],
    },
    invariant: 'Inspect with `lstat` (never `stat`) and write atomically with `O_NOFOLLOW` inside verified non-symlink parent directories.',
    tether: {
      question: 'Why does checking `fs.statSync()` fail to catch a symlink pointing outside the workspace?',
      answer: '`statSync()` automatically follows the symlink and reports the target as a regular file; only `lstatSync()` inspects the link itself.',
      verifyCommand: 'node --test test/fs-safe.test.js',
    },
  },
  'sandbox-isolation': {
    label: 'Harness-Level Sandbox & Read-Only Enforcement',
    domain: 'security',
    keywords: ['sandbox', 'read-only', 'readonly', 'seatbelt', 'workspace-write', 'opencode_config', 'plugin-dir', 'tinfoil', 'fence'],
    foundations: {
      why: 'Ensures an AI checker tasked with only reading and reviewing your code physically cannot edit files or delete data by accident.',
      analogy: 'Like giving a building inspector a clipboard and flashlight instead of a master key to the breaker room and a sledgehammer.',
      glossary: [
        { term: 'Sandbox', definition: 'An OS- or tool-enforced boundary restricting which folders and commands a program is allowed to touch.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Harness-enforced read-only sandboxes require per-harness flags/configs, whereas prompt-only instructions ("do not edit") are easy to write but routinely bypassed under complex tasks.',
      whenToChooseAlternative: 'Use writable workspace sandboxes only on producing worker slices with disjoint file ownership; keep all verifiers strictly read-only.',
    },
    principal: {
      failureModel: 'Prompt-only write restrictions collapse when an agent invokes shell redirection, patch utilities, or scripts during verification.',
      edgeCases: ['Child processes inheriting ambient global plugins or write-enabled credentials', 'Worktree metadata `.git` writes vs. working-tree confinement'],
    },
    invariant: 'Enforce read-only verifier boundaries at the OS/harness boundary, never solely in system prompt prose.',
    tether: {
      question: 'If a read-only verifier is told in its prompt "do not modify files" without a harness sandbox, what commonly breaks that rule?',
      answer: 'The agent can still run shell commands (e.g. `sed -i`, formatters, auto-fixers, or git commands) or invoke write tools unless blocked by the harness/sandbox.',
      verifyCommand: 'npm run test:lazy-loading',
    },
  },
  'least-privilege': {
    label: 'Lazy Loading & Least-Privilege Scoping',
    domain: 'architecture',
    keywords: ['lazy', 'standby', 'plugin', 'eager', 'disable-model-invocation', 'scoped', 'dispatcher', 'jit', '1x'],
    foundations: {
      why: 'Loads only the exact specialist needed for the task instead of waking up 16 agents at once—keeping responses fast, cheaper, and avoiding timeouts.',
      analogy: 'Like calling only the electrician when an outlet sparks instead of summoning 16 contractors into your kitchen for every chore.',
      glossary: [
        { term: 'JIT (Just-In-Time)', definition: 'Loading tools or instructions only at the exact moment a request actually needs them.' },
        { term: 'Context Window', definition: 'The finite working memory an AI model reads on each turn; cluttering it slows replies and reduces accuracy.' },
      ],
    },
    practitioner: {
      tradeoffs: 'JIT routing adds a tiny thin router/dispatcher layer, but eliminates 16× process startup storms, context-window bloat, and cross-plugin interference.',
      whenToChooseAlternative: 'Eager loading only makes sense for a single standalone plugin with minimal hooks and zero sibling peers.',
    },
    principal: {
      failureModel: 'Globally enabling N plugins multiplies startup latency, hook spawn contention under parallel subagents, and system-prompt token overhead linearly with N.',
      edgeCases: ['Concurrent subagents starving CPU so 10s hook timeouts fire silently', 'Global read-only fence plugins blocking writable worker turns'],
    },
    invariant: 'Keep inactive capabilities in zero-cost standby and mount strictly the slice’s active persona and minimal tools.',
    tether: {
      question: 'Why did setting `disable-model-invocation: true` in SKILL.md fail to stop 16 plugins from slowing down every prompt?',
      answer: 'Because globally enabled plugins still register lifecycle hooks (`UserPromptSubmit` / `PreToolUse`) and agent stubs that run on every turn regardless of skill invocation.',
      verifyCommand: 'node --test test/managed-personas-and-dispatcher.test.js',
    },
  },
  'atomic-writes': {
    label: 'Atomic File Writes & Lock Serialization',
    domain: 'ops',
    keywords: ['atomic', 'rename', 'lock', 'concurrent', 'corrupt', 'partial write', 'sqlite', 'jsonl'],
    foundations: {
      why: 'Guarantees that if the computer crashes or two agents finish at the exact same second, your config or progress file is never left half-written and broken.',
      analogy: 'Like printing a full new page on a clean sheet and swapping it into the binder in one instant, instead of erasing half a page while someone else is reading it.',
      glossary: [
        { term: 'Atomic Write', definition: 'Writing to a temporary file first and swapping it into place in a single indivisible filesystem step.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Temp-file + `renameSync` (and exclusive lockfiles for appends) adds a few lines of plumbing but prevents silent JSON corruption under parallel workers.',
      whenToChooseAlternative: 'For append-only logs with small `<4 KiB` lines, POSIX `O_APPEND` writes avoid rewriting the entire file.',
    },
    principal: {
      failureModel: 'Direct `writeFileSync` truncates the target before writing bytes; concurrent readers observe empty/truncated JSON and parallel writers interleave bytes.',
      edgeCases: ['Cross-device `EXDEV` renames if temp file is in `/tmp` instead of target directory', 'Stale lockfiles left after `SIGKILL`'],
    },
    invariant: 'Stage writes in the target directory and atomically rename; serialize read-modify-write cycles with bounded locks.',
    tether: {
      question: 'Why must the temporary file for an atomic rename be created in the same directory as the destination file?',
      answer: 'Putting it in a different filesystem (like `/tmp`) causes `rename` to fail with `EXDEV` or lose atomicity.',
      verifyCommand: 'node --test test/wave-driver.test.js',
    },
  },
  'zero-token-control-plane': {
    label: 'Zero-Token Deterministic Control Plane ($0.00)',
    domain: 'scale',
    keywords: ['zero-token', 'deterministic', 'ztcp', 'budget', 'cap', '8 kib', '8192', 'graph', 'crew-graph'],
    foundations: {
      why: 'Handles mechanical checks (file maps, diff validation, byte limits, routing) with fast local code instead of paying an AI model to guess them.',
      analogy: 'Like using a calculator and a checklist for accounting instead of paying a consultant by the minute to add numbers in their head.',
      glossary: [
        { term: 'Deterministic', definition: 'Producing the exact same reliable answer every single time for the same input, with zero randomness.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Building deterministic CLI guards takes upfront engineering, but cuts token burn, removes hallucinated checks, and keeps CLI `--json` outputs strictly `<= 8 KiB`.',
      whenToChooseAlternative: 'Reserve LLM turns for ambiguous synthesis, architecture trade-offs, and novel code generation.',
    },
    principal: {
      failureModel: 'Conflating Axis A (LLM stdout caps <= 8 KiB) with Axis B (disk/export caps) either floods agent context windows or silently truncates real audit artifacts.',
      edgeCases: ['Large repos exceeding naive JSON output buffers', 'Background hooks emitting stray stdout bytes that corrupt JSON protocol framing'],
    },
    invariant: 'Move mechanical routing, diffing, graph lookup, and validation into `$0.00` deterministic tools with strict `<= 8 KiB` LLM stdout caps.',
    tether: {
      question: 'Why should an LLM-facing CLI `--json` summary stay <= 8 KiB even when the full artifact on disk is 10 MiB?',
      answer: 'Inline CLI output goes straight into the agent’s context window (Axis A); capping it preserves reasoning quality while pointing to the full on-disk artifact (Axis B).',
      verifyCommand: 'npm run test:ztcp',
    },
  },
  'redos-bounds': {
    label: 'Linear-Time Parsing & ReDoS Protection',
    domain: 'security',
    keywords: ['redos', 'backtracking', 'regex', 'o(n)', 'bounded', 'timeout', 'deadline', 'dos', 'unbounded'],
    foundations: {
      why: 'Prevents a weirdly formatted file or large input from freezing the program or burning 100% CPU for minutes.',
      analogy: 'Like installing a circuit breaker and a speed governor so one jammed gear can’t overheat the whole factory.',
      glossary: [
        { term: 'ReDoS', definition: 'Regular Expression Denial of Service—a pattern bug where tricky text makes a search take exponential time.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Plain substring scans, bounded byte reads, and explicit deadlines are slightly more verbose than clever nested regexes, but guarantee predictable `O(N)` latency.',
      whenToChooseAlternative: 'Use regexes only without nested quantifiers and always bound input size before matching.',
    },
    principal: {
      failureModel: 'Catastrophic backtracking or unbounded directory walks inside synchronous hooks block the single-threaded event loop past harness timeouts.',
      edgeCases: ['Adversarial 50 KiB pathological strings with trailing non-matching sentinel', 'Synchronous scans whose internal timeout exceeds the outer hook timeout'],
    },
    invariant: 'Every parser and hook must run in bounded `O(N)` time with an internal deadline strictly shorter than the caller’s timeout.',
    tether: {
      question: 'What happens if a hook’s internal scan timeout is 15 seconds while the host harness enforces a 10-second hook timeout?',
      answer: 'The harness kills the hook at 10s, discards all its output, and surfaces a timeout error before the hook can degrade gracefully.',
      verifyCommand: 'node --test test/redos-runaway-guardrails.test.js',
    },
  },
  'scope-cutline': {
    label: 'Value-First Scope Cutline (YAGNI)',
    domain: 'product',
    keywords: ['cutline', 'scope', 'yagni', 'rainmaker', 'cut', 'defer', 'mvp', 'value'],
    foundations: {
      why: 'Deliberately cutting low-value extras lets you ship the core 20% that delivers 80% of user value—faster, cleaner, and with fewer bugs to maintain.',
      analogy: 'Like packing only what fits in a carry-on bag so you make your flight instead of missing departure waiting on checked luggage.',
      glossary: [
        { term: 'Scope Cutline', definition: 'An explicit line separating must-have features for this release from nice-to-haves deferred for later.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Saying no to speculative abstractions feels restrictive upfront, but prevents dead code, extra test surface, and premature coupling.',
      whenToChooseAlternative: 'Invest in extensibility only when a concrete second consumer already exists (e.g., an open schema consumed by both CLI and Desktop).',
    },
    principal: {
      failureModel: 'Unbounded feature creep expands attack surface, context budget, and regression probability superlinearly with slice count.',
      edgeCases: ['Cutting trust-boundary checks disguised as "MVP simplification" (security invariants are never cuttable)'],
    },
    invariant: 'Cut speculative features aggressively, but never cut trust-boundary checks, data-loss prevention, or verification proofs.',
    tether: {
      question: 'Which kinds of requirements are NEVER allowed to be cut when enforcing an 80% MVP scope cutline?',
      answer: 'Trust-boundary authorization checks, secret handling, input validation, and error handling that prevents data loss or corruption.',
      verifyCommand: 'npm run test:agent-ordering',
    },
  },
  'dag-decomposition': {
    label: 'Conflict-Free Slice Decomposition & Verification',
    domain: 'architecture',
    keywords: ['slice', 'dag', 'owns', 'disjoint', 'wave', 'verifier', 'checker', 'pipeline', 'propellerhead'],
    foundations: {
      why: 'Gives each worker clear ownership of its own files so multiple agents can work in parallel without overwriting each other’s changes.',
      analogy: 'Like assigning one chef to sauces and another to grilling on separate stations, with an expediter tasting every plate before it goes out.',
      glossary: [
        { term: 'Disjoint Ownership', definition: 'Ensuring no two parallel workers are allowed to edit the same file at the same time.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Splitting work into disjoint file-ownership slices requires upfront design, but prevents merge conflicts and enables deterministic `verify-diff` ownership checks.',
      whenToChooseAlternative: 'For tiny 1-file tweaks, skip multi-worker fan-out and run a single focused slice.',
    },
    principal: {
      failureModel: 'Overlapping writable slices produce silent clobbers and nondeterministic test failures; self-reviewing workers suffer correlated blind spots.',
      edgeCases: ['Shared manifest files (`package.json`) touched by multiple parallel waves', 'Same-model worker and checker missing correlated flaws'],
    },
    invariant: 'Keep parallel writers strictly disjoint in file ownership and always pair every producing slice with an independent read-only verifier.',
    tether: {
      question: 'Why does CrewFlashMob separate producing writer slices from read-only checker slices instead of letting writers self-approve?',
      answer: 'Independent verification catches blind spots, enforces proof-first acceptance, and prevents a writer from silently editing tests to hide a bug.',
      verifyCommand: 'node --test test/wave-lifecycle.test.js',
    },
  },
  'auth-injection': {
    label: 'Trust Boundaries, Auth & Injection Defense',
    domain: 'security',
    keywords: ['sql', 'injection', 'xss', 'auth', 'token', 'secret', 'shell', 'command injection', 'csrf', 'ssrf', 'bypass'],
    foundations: {
      why: 'Keeps user input strictly separated from executable commands and database queries so untrusted text can never hijack the application.',
      analogy: 'Like writing a customer’s name on a sticky note instead of letting them type directly into the bank teller’s command terminal.',
      glossary: [
        { term: 'Trust Boundary', definition: 'Any place where data crosses from untrusted outside input into privileged code, databases, or OS commands.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Passing argument arrays directly to spawnSync (without shell parsing) and using parameterized SQL queries requires zero extra dependencies and eliminates whole classes of injection bugs.',
      whenToChooseAlternative: 'Never interpolate untrusted strings into shells or SQL; if shell semantics are unavoidable, allowlist fixed subcommands strictly.',
    },
    principal: {
      failureModel: 'String-interpolated shell/SQL calls allow metacharacters (`;`, `$()`, quotes, `OR 1=1`) to break out of data context into control plane execution.',
      edgeCases: ['Windows `cmd.exe` `%VAR%` expansion', 'Environment variable injection (`NODE_OPTIONS`, `LD_PRELOAD`, `GIT_SSH_COMMAND`) into child processes'],
    },
    invariant: 'Spawn child processes with explicit argv arrays (no shell wrapper), scrub dangerous env vars, and parameterize every query.',
    tether: {
      question: 'Why is calling `spawnSync("git", args)` without a shell wrapper fundamentally safer than string-interpolated shell commands?',
      answer: 'Passing an argv array directly to `execve` skips shell parsing completely, so metacharacters like `;`, `|`, or `$(...)` are treated as literal text.',
      verifyCommand: 'node --test test/context-budget-guardrails.test.js',
    },
  },
  'ux-a11y': {
    label: 'Live-Glass UX, Containment & WCAG AA Contrast',
    domain: 'ux',
    keywords: ['wcag', 'contrast', 'a11y', 'hipster', 'overflow', 'mobile', 'layout', 'glass', 'modal', 'ui'],
    foundations: {
      why: 'Ensures every user—on desktop, mobile, dark mode, or light mode—can read text comfortably without clipped tables or broken overlays.',
      analogy: 'Like testing a store sign from across the street in both bright sunlight and at night before hanging it up.',
      glossary: [
        { term: 'WCAG AA Contrast', definition: 'An accessibility standard requiring text to stand out clearly (>= 4.5:1 ratio) against its real background color.' },
      ],
    },
    practitioner: {
      tradeoffs: 'Auditing real rendered pixels across desktop (`1440×900`) and mobile (`390×844`) takes a quick pass but catches CSS overflow and translucent contrast bugs code review misses.',
      whenToChooseAlternative: 'Never rely on raw CSS hex values alone when elements use semi-transparent backgrounds; compute alpha-composited contrast.',
    },
    principal: {
      failureModel: 'Semi-transparent badge fills over dark/light surfaces invert effective luminance; wide monospace strings break fixed tables without `overflow-wrap: anywhere`.',
      edgeCases: ['Alpha-composited foreground/background contrast (`out = fg * a + bg * (1 - a)`)', 'Print-to-PDF pagination splitting cards awkwardly'],
    },
    invariant: 'Verify UI surfaces live in dark + light themes at desktop + mobile viewports for zero overflow and alpha-composited WCAG AA contrast.',
    tether: {
      question: 'Why can a badge look accessible in CSS hex values yet still fail WCAG AA contrast in the browser?',
      answer: 'Translucent backgrounds (`rgba(...)`) blend with the underlying card color, shifting the actual rendered contrast ratio.',
      verifyCommand: 'node --test test/hq-dashboard.test.js',
    },
  },
});

const DEFAULT_CONCEPT = Object.freeze({
  label: 'Engineering Trade-off & Verification',
  domain: 'architecture',
  foundations: {
    why: 'Documents the reasoning behind this change so you understand both what was built and how to verify it keeps working.',
    analogy: 'Like keeping the blueprint and inspection notes alongside a renovated room so future repairs aren’t guesswork.',
    glossary: [
      { term: 'Invariant', definition: 'A rule that must always stay true for the system to remain safe and reliable.' },
    ],
  },
  practitioner: {
    tradeoffs: 'Balances implementation simplicity, runtime reliability, and maintainability against alternative approaches.',
    whenToChooseAlternative: 'Revisit the rejected option only if your scale, compliance, or latency constraints change materially.',
  },
  principal: {
    failureModel: 'Unverified assumptions drift silently across refactors unless pinned by an explicit invariant and automated regression test.',
    edgeCases: ['Boundary/empty inputs', 'Partial failure and concurrent access'],
  },
  invariant: 'Pin every critical design decision with an automated regression test so future edits cannot silently undo it.',
  tether: {
    question: 'What automated check proves this decision still holds after a future refactor?',
    answer: 'Run the test suite targeting this slice’s owned paths and verify the invariant fails loudly if the guard is removed.',
    verifyCommand: 'npm run test:release',
  },
});

function sanitizeText(raw, maxLen = 400) {
  return String(raw || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeDepth(raw, fallback = 'practitioner') {
  const val = String(raw || '').trim().toLowerCase();
  if (VALID_DEPTHS.includes(val)) return val;
  if (val === 'beginner' || val === 'simple' || val === 'non-technical' || val === 'nontechnical' || val === 'founder') {
    return 'foundations';
  }
  if (val === 'builder' || val === 'dev' || val === 'developer' || val === 'intermediate') {
    return 'practitioner';
  }
  if (val === 'senior' || val === 'staff' || val === 'expert' || val === 'deep') {
    return 'principal';
  }
  return fallback;
}

function detectConcepts(text) {
  const lower = String(text || '').toLowerCase();
  const matched = [];
  for (const [slug, spec] of Object.entries(CONCEPT_LIBRARY)) {
    if (spec.keywords.some((kw) => lower.includes(kw))) {
      matched.push(slug);
    }
  }
  return matched.slice(0, 4);
}

function inferDomain(rawDomain, concepts, text) {
  const d = String(rawDomain || '').trim().toLowerCase();
  const allowed = new Set(['security', 'architecture', 'scale', 'ux', 'ops', 'product', 'compliance', 'analytics']);
  if (allowed.has(d)) return d;
  if (d === 'scalability' || d === 'performance') return 'scale';
  if (d === 'usability' || d === 'experience' || d === 'design') return 'ux';
  if (d === 'infra' || d === 'devops' || d === 'sre') return 'ops';
  if (d === 'legal' || d === 'privacy' || d === 'policy') return 'compliance';
  if (d === 'metrics' || d === 'data') return 'analytics';
  if (concepts.length > 0 && CONCEPT_LIBRARY[concepts[0]]) {
    return CONCEPT_LIBRARY[concepts[0]].domain;
  }
  const lower = String(text || '').toLowerCase();
  if (lower.includes('security') || lower.includes('tinfoil') || lower.includes('edgelord') || lower.includes('cipherpunk')) return 'security';
  if (lower.includes('hipster') || lower.includes('wcag') || lower.includes('ui')) return 'ux';
  if (lower.includes('rainmaker') || lower.includes('cutline') || lower.includes('scope')) return 'product';
  if (lower.includes('infrasmith') || lower.includes('deploy') || lower.includes('install')) return 'ops';
  if (lower.includes('measureup') || lower.includes('telemetry') || lower.includes('metric')) return 'analytics';
  if (lower.includes('redline') || lower.includes('license') || lower.includes('gdpr')) return 'compliance';
  return 'architecture';
}

function parsePipeKeyValues(line) {
  const out = {};
  const parts = String(line || '').split('|').slice(1);
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function splitListField(raw) {
  if (Array.isArray(raw)) return raw.map((x) => sanitizeText(x, 220)).filter(Boolean);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(/[;,]/)
    .map((s) => sanitizeText(s, 220))
    .filter(Boolean)
    .slice(0, 6);
}

function trimEdgeDashes(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 45) end -= 1;
  return value.slice(start, end);
}

function buildCard({
  id,
  kind,
  title,
  domain,
  personas = [],
  locations = [],
  chosen = '',
  rejected = [],
  pros = [],
  cons = [],
  invariant = '',
  whyOverride = '',
  verifyCommand = '',
  rawEvidence = '',
}) {
  const corpus = [title, chosen, rejected.join(' '), pros.join(' '), cons.join(' '), invariant, rawEvidence, locations.join(' ')].join(' ');
  const concepts = detectConcepts(corpus);
  const primarySpec = concepts.length > 0 ? CONCEPT_LIBRARY[concepts[0]] : DEFAULT_CONCEPT;
  const resolvedDomain = inferDomain(domain, concepts, corpus);
  const cleanChosen = sanitizeText(chosen || title, 320);
  const cleanRejected = splitListField(rejected);
  const cleanPros = splitListField(pros);
  const cleanCons = splitListField(cons);
  const cleanInvariant = sanitizeText(invariant || primarySpec.invariant, 240);

  const glossary = [];
  const seenTerms = new Set();
  for (const c of concepts) {
    for (const item of CONCEPT_LIBRARY[c].foundations.glossary || []) {
      if (!seenTerms.has(item.term)) {
        seenTerms.add(item.term);
        glossary.push(item);
      }
    }
  }
  if (glossary.length === 0) {
    glossary.push(...DEFAULT_CONCEPT.foundations.glossary);
  }

  const effectivePros = cleanPros.length > 0
    ? cleanPros
    : [sanitizeText(whyOverride || primarySpec.foundations.why, 200)];
  const effectiveCons = cleanCons.length > 0
    ? cleanCons
    : [sanitizeText(primarySpec.practitioner.tradeoffs, 200)];

  return {
    id,
    kind,
    domain: resolvedDomain,
    title: sanitizeText(title, 160),
    personas: [...new Set(personas.map((p) => sanitizeText(p, 48).toLowerCase()).filter(Boolean))].slice(0, 6),
    locations: [...new Set(locations.map((l) => sanitizeText(l, 160)).filter(Boolean))].slice(0, 6),
    concepts: concepts.length > 0 ? concepts : ['engineering-tradeoff'],
    chosen: cleanChosen,
    rejected: cleanRejected,
    pros: effectivePros,
    cons: effectiveCons,
    invariant: cleanInvariant,
    tiers: {
      foundations: {
        why: sanitizeText(whyOverride || primarySpec.foundations.why, 300),
        analogy: primarySpec.foundations.analogy,
        glossary: glossary.slice(0, 4),
      },
      practitioner: {
        why: sanitizeText(whyOverride || `${cleanChosen}. ${primarySpec.practitioner.tradeoffs}`, 340),
        tradeoffs: primarySpec.practitioner.tradeoffs,
        whenToChooseAlternative: primarySpec.practitioner.whenToChooseAlternative,
      },
      principal: {
        why: sanitizeText(rawEvidence || primarySpec.principal.failureModel, 340),
        failureModel: primarySpec.principal.failureModel,
        edgeCases: primarySpec.principal.edgeCases,
      },
    },
    validationTether: {
      question: primarySpec.tether.question,
      answer: primarySpec.tether.answer,
      verifyCommand: sanitizeText(verifyCommand || primarySpec.tether.verifyCommand, 160),
    },
  };
}

function extractCardsFromBoardText(boardText) {
  const cards = [];
  const counts = { decisions: 0, pushbacks: 0, cutlines: 0, repairs: 0, findings: 0 };
  if (typeof boardText !== 'string' || !boardText.trim()) {
    return { cards, counts, personas: [] };
  }

  let posts = [];
  try {
    const parsed = parseBoard(boardText);
    if (parsed && Array.isArray(parsed.posts)) {
      posts = parsed.posts;
    }
  } catch {
    posts = [];
  }

  const personas = new Set();
  const seenTitles = new Set();

  for (const post of posts) {
    const from = sanitizeText(post.from || '', 48).toLowerCase();
    const to = sanitizeText(post.to || '', 48).toLowerCase();
    if (from && from !== 'coordinator' && from !== 'user') personas.add(from);
    const body = String(post.body || '');
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    for (const line of lines) {
      // 1. Explicit DECISION | ... lines
      if (/^DECISION\s*\|/i.test(line)) {
        const kv = parsePipeKeyValues(line);
        const title = kv.title || kv.decision || 'Key Architecture Decision';
        const key = `decision:${title.toLowerCase()}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        counts.decisions += 1;
        cards.push(buildCard({
          id: `card-${cards.length + 1}`,
          kind: 'decision',
          title,
          domain: kv.domain || kv.bucket,
          personas: [from, to].filter((p) => p && p !== 'coordinator'),
          locations: kv.location ? [kv.location] : [],
          chosen: kv.chosen || kv.decision || title,
          rejected: kv.rejected ? splitListField(kv.rejected) : [],
          pros: kv.pros ? splitListField(kv.pros) : [],
          cons: kv.cons ? splitListField(kv.cons) : [],
          invariant: kv.invariant || '',
          whyOverride: kv.why || '',
          verifyCommand: kv.verify || '',
          rawEvidence: kv.evidence || '',
        }));
        continue;
      }

      // 2. [CREW-PUSHBACK] or REJECTED / NEEDS_FIX friction lines
      if (/\[CREW-PUSHBACK\]|^PUSHBACK\s*\|/i.test(line)) {
        const kv = line.includes('|') ? parsePipeKeyValues(line) : {};
        const title = kv.title || sanitizeText(line.replace(/\[CREW-PUSHBACK\]/i, ''), 120) || `Reviewer pushback from ${from}`;
        const key = `pushback:${title.toLowerCase()}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        counts.pushbacks += 1;
        cards.push(buildCard({
          id: `card-${cards.length + 1}`,
          kind: 'pushback',
          title,
          domain: kv.domain || kv.bucket,
          personas: [from, to].filter((p) => p && p !== 'coordinator'),
          locations: kv.location ? [kv.location] : [],
          chosen: kv.fix || kv.recommendation || 'Resolved pushback before landing',
          rejected: [kv.rejected || sanitizeText(line.replace(/\[CREW-PUSHBACK\]/i, ''), 200)],
          pros: ['Caught defect during multi-persona verification before shipping'],
          cons: ['Required an extra review/repair iteration'],
          invariant: kv.invariant || '',
          rawEvidence: line,
        }));
        continue;
      }

      // 3. RainMaker cutline / scope cut lines
      if (/^CUTLINE\s*\||\[RAINMAKER-CUTLINE\]|\bcutline\b.*\bdeferred\b/i.test(line)) {
        const kv = line.includes('|') ? parsePipeKeyValues(line) : {};
        const title = kv.title || sanitizeText(line.replace(/\[RAINMAKER-CUTLINE\]/i, ''), 120) || 'Scope Cutline Decision';
        const key = `cutline:${title.toLowerCase()}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        counts.cutlines += 1;
        cards.push(buildCard({
          id: `card-${cards.length + 1}`,
          kind: 'cutline',
          title,
          domain: 'product',
          personas: [from || 'rainmaker'],
          chosen: kv.kept || kv.chosen || 'Focused on core 20% delivering 80% user value',
          rejected: [kv.cut || kv.deferred || sanitizeText(line, 200)],
          pros: ['Faster delivery, leaner surface area, lower maintenance risk'],
          cons: ['Deferred non-critical enhancements to a follow-up wave'],
          invariant: kv.invariant || CONCEPT_LIBRARY['scope-cutline'].invariant,
          rawEvidence: line,
        }));
        continue;
      }

      // 4. Repair wave / verification failure recovery
      if (/^REPAIR\s*\||VERDICT\s*:\s*(?:REJECTED|NEEDS_FIX)/i.test(line)) {
        const kv = line.includes('|') ? parsePipeKeyValues(line) : {};
        const title = kv.title || `Repair Wave Triggered by ${from || 'verifier'}`;
        const key = `repair:${title.toLowerCase()}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        counts.repairs += 1;
        cards.push(buildCard({
          id: `card-${cards.length + 1}`,
          kind: 'repair',
          title,
          domain: kv.domain || kv.bucket,
          personas: [from, to].filter((p) => p && p !== 'coordinator'),
          locations: kv.location ? [kv.location] : [],
          chosen: kv.fix || kv.recommendation || 'Remediated finding and re-verified cleanly',
          rejected: [kv.issue || sanitizeText(line, 200)],
          rawEvidence: line,
        }));
        continue;
      }

      // 5. FINDING | ... lines
      if (/^FINDING\s*\|/i.test(line)) {
        const kv = parsePipeKeyValues(line);
        const sev = String(kv.severity || 'medium').toLowerCase();
        if (!['critical', 'high', 'medium'].includes(sev)) continue;
        const title = kv.title || 'Verified Audit Finding';
        const key = `finding:${title.toLowerCase()}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        counts.findings += 1;
        cards.push(buildCard({
          id: `card-${cards.length + 1}`,
          kind: 'finding',
          title: `[${sev.toUpperCase()}] ${title}`,
          domain: kv.bucket || kv.domain,
          personas: [from],
          locations: kv.location ? [kv.location] : [],
          chosen: kv.recommendation || `Remediate ${title}`,
          rejected: [kv.evidence || 'Leaving unmitigated behavior in place'],
          pros: [`Eliminates ${sev} ${kv.risk || kv.bucket || 'operational'} risk`],
          cons: ['Requires targeted implementation and regression test'],
          whyOverride: kv.evidence || '',
          rawEvidence: `${kv.evidence || ''} ${kv.recommendation || ''}`,
        }));
      }
    }
  }

  return { cards, counts, personas: [...personas] };
}

function extractCardsFromReport(report, existingTitles) {
  const cards = [];
  if (!report || typeof report !== 'object') return cards;
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 };
  const sorted = [...findings]
    .filter((f) => f && f.adversarialVerification?.verdict !== 'false_positive')
    .sort((a, b) => (sevRank[String(a.severity || 'low').toLowerCase()] ?? 3) - (sevRank[String(b.severity || 'low').toLowerCase()] ?? 3));

  for (const f of sorted.slice(0, 8)) {
    const title = sanitizeText(f.title || 'Audit Finding', 140);
    const sev = String(f.severity || 'medium').toUpperCase();
    const key = `finding:${title.toLowerCase()}`;
    if (existingTitles.has(key)) continue;
    existingTitles.add(key);
    cards.push(buildCard({
      id: `card-r-${cards.length + 1}`,
      kind: 'finding',
      title: `[${sev}] ${title}`,
      domain: f.bucket || 'security',
      personas: Array.isArray(f.reportedBy) ? f.reportedBy : (f.agent ? [f.agent] : []),
      locations: f.location ? [f.location] : [],
      chosen: f.recommendation || `Address ${title}`,
      rejected: [f.evidence || 'Shipping without addressing this finding'],
      whyOverride: f.evidence || '',
      rawEvidence: `${f.evidence || ''} ${f.recommendation || ''}`,
    }));
  }
  return cards;
}

function extractCardsFromPlan(plan, existingTitles) {
  const cards = [];
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.members)) return cards;
  const workers = plan.members.filter((m) => m && m.kind === 'worker');
  const checkers = plan.members.filter((m) => m && (m.kind === 'checker' || (m.kind !== 'worker' && m.writes === false) || m.role === 'audit' || m.role === 'review'));

  if (workers.length >= 2) {
    const title = `Disjoint ${workers.length}-Slice Parallel Decomposition with ${checkers.length} Read-Only Verifier(s)`;
    const key = `decision:${title.toLowerCase()}`;
    if (!existingTitles.has(key)) {
      existingTitles.add(key);
      cards.push(buildCard({
        id: `card-p-dag`,
        kind: 'decision',
        title,
        domain: 'architecture',
        personas: [...new Set(plan.members.map((m) => m.personaId || m.displayName).filter(Boolean))],
        locations: workers.flatMap((w) => (Array.isArray(w.owns) ? w.owns : [])).slice(0, 6),
        chosen: `Split work into ${workers.length} disjoint writable/read-only slices (${workers.map((w) => w.handle).join(', ')}) verified by independent read-only checkers`,
        rejected: ['Single monolithic prompt editing all files simultaneously with self-review'],
        pros: ['Zero merge/write conflicts between parallel workers', 'Independent read-only verification catches blind spots'],
        cons: ['Requires explicit upfront file-ownership boundaries'],
        invariant: CONCEPT_LIBRARY['dag-decomposition'].invariant,
      }));
    }
  }

  for (const w of workers.slice(0, 6)) {
    const title = sanitizeText(w.handle || w.summary || 'Key Feature Slice', 120);
    const key = `feature:${title.toLowerCase()}`;
    if (existingTitles.has(key)) continue;
    existingTitles.add(key);
    cards.push(buildCard({
      id: `card-f-${cards.length + 1}`,
      kind: 'feature',
      title: `Feature Slice: ${title}`,
      domain: w.personaId === 'hipster' ? 'ux' : w.personaId === 'infrasmith' ? 'ops' : w.personaId === 'rainmaker' ? 'product' : 'architecture',
      personas: [w.personaId || w.displayName].filter(Boolean),
      locations: Array.isArray(w.owns) ? w.owns : [],
      chosen: sanitizeText(w.doneWhen || w.summary || title, 260),
      rejected: ['Bundling unrelated concerns into a single unverified edit'],
      whyOverride: sanitizeText(w.summary || '', 260),
    }));
  }
  return cards;
}

function buildMasteryDebrief(options = {}) {
  const rawSlug = sanitizeText(options.slug || options.plan?.name || options.report?.slug || 'crew-run', 80)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const slug = trimEdgeDashes(rawSlug) || 'crew-run';
  const cwd = options.cwd || process.cwd();
  const project = sanitizeText(options.project || path.basename(path.resolve(cwd)) || 'workspace', 80);
  const kind = VALID_KINDS.includes(String(options.kind || '').toLowerCase())
    ? String(options.kind).toLowerCase()
    : (options.report && Array.isArray(options.report.findings) ? 'audit' : 'build');
  const harness = sanitizeText(options.harness || options.plan?.host || 'auto', 32).toLowerCase();
  const generatedAt = options.generatedAt || new Date().toISOString();

  const boardExtracted = extractCardsFromBoardText(options.boardText || '');
  const existingTitles = new Set(boardExtracted.cards.map((c) => `${c.kind}:${c.title.toLowerCase().replace(/^\[[a-z]+\]\s*/, '')}`));
  const reportCards = extractCardsFromReport(options.report, existingTitles);
  const planCards = extractCardsFromPlan(options.plan, existingTitles);

  const combined = [...boardExtracted.cards, ...reportCards, ...planCards]
    .slice(0, MAX_CARDS)
    .map((card, idx) => ({ ...card, id: `card-${idx + 1}` }));

  if (combined.length === 0) {
    combined.push(buildCard({
      id: 'card-1',
      kind: 'decision',
      title: `Run Summary for ${project}`,
      domain: 'architecture',
      chosen: 'Completed Crew run with deterministic verification',
      rejected: ['Skipping post-run review and verification'],
    }));
  }

  const personasSet = new Set(boardExtracted.personas);
  if (options.plan && Array.isArray(options.plan.members)) {
    for (const m of options.plan.members) {
      if (m && m.personaId) personasSet.add(String(m.personaId).toLowerCase());
    }
  }
  for (const c of combined) {
    for (const p of c.personas) personasSet.add(p);
  }
  const personas = [...personasSet].sort();

  const conceptsSet = new Set();
  for (const c of combined) {
    for (const concept of c.concepts) conceptsSet.add(concept);
  }
  const conceptsCovered = [...conceptsSet].sort();

  const decisionsCount = combined.filter((c) => c.kind === 'decision' || c.kind === 'feature').length;
  const pushbacksCount = combined.filter((c) => c.kind === 'pushback').length;
  const cutlinesCount = combined.filter((c) => c.kind === 'cutline').length;
  const repairWavesCount = combined.filter((c) => c.kind === 'repair').length;
  const findingsCount = combined.filter((c) => c.kind === 'finding').length;

  const runHash = crypto
    .createHash('sha256')
    .update(`${slug}:${project}:${generatedAt.slice(0, 19)}:${combined.length}`)
    .digest('hex')
    .slice(0, 12);
  const runId = `${slug}-${runHash}`;

  return {
    schema: DEBRIEF_SCHEMA,
    schemaVersion: DEBRIEF_SCHEMA_VERSION,
    runId,
    slug,
    project,
    kind,
    generatedAt,
    sourceMode: 'deterministic',
    harness,
    personas,
    summary: {
      headline: `${project} (${slug}): ${combined.length} key takeaway(s) — ${decisionsCount} decision/feature(s), ${findingsCount} finding(s), ${pushbacksCount} pushback(s), ${cutlinesCount} cutline(s), ${repairWavesCount} repair(s).`,
      foundationsSummary: `In plain terms: the Crew completed a ${kind} on ${project} and captured ${combined.length} key choices so you can see why each change matters and how to spot if anything breaks later.`,
      practitionerSummary: `Architecture & trade-off debrief across ${conceptsCovered.length} core engineering concept(s) (${conceptsCovered.slice(0, 5).join(', ')}) extracted at $0.00 directly from board/plan/report artifacts.`,
      principalSummary: `Failure-model & boundary audit covering ${personas.length || 1} Crew persona(s) with explicit invariants, rejected alternatives, and executable Validation Tether verification commands.`,
      decisionsCount,
      findingsCount,
      pushbacksCount,
      cutlinesCount,
      repairWavesCount,
      conceptsCovered,
    },
    cards: combined,
  };
}

function renderDebriefMarkdown(debrief, options = {}) {
  const depth = normalizeDepth(options.depth, 'practitioner');
  const lines = [
    `# Crew Mastery Debrief — ${debrief.project} (\`${debrief.slug}\`)`,
    '',
    `> **Why & Learn (Anti-Atrophy Debrief · \`${debrief.schema}\`)** — Depth: **${depth}** · Mode: \`${debrief.sourceMode}\` · Personas: ${debrief.personas.join(', ') || 'crew'}`,
    '',
    `**Summary:** ${debrief.summary[`${depth}Summary`] || debrief.summary.headline}`,
    '',
    `- **Takeaways:** ${debrief.cards.length} cards (${debrief.summary.decisionsCount} decisions/features, ${debrief.summary.findingsCount || 0} findings, ${debrief.summary.pushbacksCount} pushbacks, ${debrief.summary.cutlinesCount} cutlines, ${debrief.summary.repairWavesCount} repairs)`,
    `- **Concepts Covered:** ${debrief.summary.conceptsCovered.map((c) => `\`${c}\``).join(', ')}`,
    '',
  ];

  for (const card of debrief.cards) {
    lines.push(`## ${card.title}`);
    lines.push(`- **Type:** \`${card.kind}\` · **Domain:** \`${card.domain}\`${card.locations.length ? ` · **Where:** ${card.locations.map((l) => `\`${l}\``).join(', ')}` : ''}`);
    lines.push(`- **Chosen:** ${card.chosen}`);
    if (card.rejected.length > 0) {
      lines.push(`- **Rejected / Avoided:** ${card.rejected.join('; ')}`);
    }
    if (depth === 'foundations') {
      lines.push(`- **Why It Matters:** ${card.tiers.foundations.why}`);
      lines.push(`- **Analogy:** ${card.tiers.foundations.analogy}`);
      if (card.tiers.foundations.glossary.length > 0) {
        lines.push(`- **Key Terms:** ${card.tiers.foundations.glossary.map((g) => `**${g.term}** (${g.definition})`).join(' · ')}`);
      }
    } else if (depth === 'principal') {
      lines.push(`- **Failure Model:** ${card.tiers.principal.failureModel}`);
      lines.push(`- **Edge Cases:** ${card.tiers.principal.edgeCases.join('; ')}`);
      lines.push(`- **Pros:** ${card.pros.join('; ')} | **Cons:** ${card.cons.join('; ')}`);
    } else {
      lines.push(`- **Why & Trade-offs:** ${card.tiers.practitioner.why}`);
      lines.push(`- **Pros:** ${card.pros.join('; ')}`);
      lines.push(`- **Cons:** ${card.cons.join('; ')}`);
      lines.push(`- **When to Choose the Alternative:** ${card.tiers.practitioner.whenToChooseAlternative}`);
    }
    lines.push(`- **Reusable Invariant:** ${card.invariant}`);
    lines.push(`- **Validation Tether Check:** *${card.validationTether.question}*`);
    lines.push(`  - **Answer:** ${card.validationTether.answer}`);
    if (card.validationTether.verifyCommand) {
      lines.push(`  - **Verify locally:** \`${card.validationTether.verifyCommand}\``);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

function renderDebriefHtmlSection(debrief) {
  if (!debrief || !Array.isArray(debrief.cards) || debrief.cards.length === 0) return '';
  const cardsHtml = debrief.cards.map((card) => {
    const glossaryHtml = (card.tiers.foundations.glossary || [])
      .map((g) => `<span class="debrief-chip" title="${escapeHtml(g.definition)}"><strong>${escapeHtml(g.term)}</strong>: ${escapeHtml(g.definition)}</span>`)
      .join(' ');
    const rejectedHtml = card.rejected.length
      ? `<p><strong>Rejected / Avoided:</strong> ${escapeHtml(card.rejected.join('; '))}</p>`
      : '';
    const locHtml = card.locations.length
      ? `<p class="muted"><strong>Where:</strong> ${card.locations.map((l) => `<code>${escapeHtml(l)}</code>`).join(', ')}</p>`
      : '';
    return [
      `<article class="debrief-card">`,
      `<div class="debrief-card-head"><span class="pill">${escapeHtml(card.kind)}</span> <span class="pill">${escapeHtml(card.domain)}</span> <h3>${escapeHtml(card.title)}</h3></div>`,
      `<p><strong>Chosen:</strong> ${escapeHtml(card.chosen)}</p>`,
      rejectedHtml,
      locHtml,
      `<div class="debrief-tier debrief-tier-foundations">`,
      `<p><strong>Why it matters:</strong> ${escapeHtml(card.tiers.foundations.why)}</p>`,
      `<p><strong>Analogy:</strong> ${escapeHtml(card.tiers.foundations.analogy)}</p>`,
      glossaryHtml ? `<div class="debrief-glossary">${glossaryHtml}</div>` : '',
      `</div>`,
      `<div class="debrief-tier debrief-tier-practitioner">`,
      `<p><strong>Pros:</strong> ${escapeHtml(card.pros.join('; '))}</p>`,
      `<p><strong>Cons:</strong> ${escapeHtml(card.cons.join('; '))}</p>`,
      `<p><strong>When to pick the alternative:</strong> ${escapeHtml(card.tiers.practitioner.whenToChooseAlternative)}</p>`,
      `</div>`,
      `<div class="debrief-tier debrief-tier-principal">`,
      `<p><strong>Failure model:</strong> ${escapeHtml(card.tiers.principal.failureModel)}</p>`,
      `<p><strong>Edge cases:</strong> ${escapeHtml((card.tiers.principal.edgeCases || []).join('; '))}</p>`,
      `</div>`,
      `<p class="debrief-invariant"><strong>Reusable Invariant:</strong> ${escapeHtml(card.invariant)}</p>`,
      `<details class="debrief-tether"><summary>Validation Tether Check (15s self-test): ${escapeHtml(card.validationTether.question)}</summary>`,
      `<p><strong>Answer:</strong> ${escapeHtml(card.validationTether.answer)}</p>`,
      card.validationTether.verifyCommand ? `<p><strong>Verify locally:</strong> <code>${escapeHtml(card.validationTether.verifyCommand)}</code></p>` : '',
      `</details>`,
      `</article>`,
    ].join('');
  }).join('\n');

  return [
    `<section class="card mastery-debrief" data-debrief-depth="practitioner" aria-label="Why and Learn Mastery Debrief">`,
    `<div class="debrief-header">`,
    `<div><h2>Why &amp; Learn — Mastery Debrief</h2><p class="muted">${escapeHtml(debrief.summary.headline)}</p></div>`,
    `<div class="debrief-depth-controls" role="group" aria-label="Explanation depth">`,
    `<button type="button" class="debrief-btn" data-set-depth="foundations">Foundations</button>`,
    `<button type="button" class="debrief-btn is-active" data-set-depth="practitioner">Practitioner</button>`,
    `<button type="button" class="debrief-btn" data-set-depth="principal">Principal</button>`,
    `</div></div>`,
    `<style>`,
    `.mastery-debrief .debrief-header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px}`,
    `.mastery-debrief .debrief-depth-controls{display:flex;gap:6px;flex-wrap:wrap}`,
    `.mastery-debrief .debrief-btn{padding:6px 12px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font-size:12px;font-weight:600}`,
    `.mastery-debrief .debrief-btn.is-active{background:#2563eb;border-color:#2563eb;color:#ffffff}`,
    `.mastery-debrief .debrief-card{border:1px solid rgba(148,163,184,0.3);border-radius:10px;padding:14px 16px;margin-bottom:12px;overflow-wrap:anywhere}`,
    `.mastery-debrief .debrief-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}`,
    `.mastery-debrief .debrief-card-head h3{margin:0;font-size:15px}`,
    `.mastery-debrief .debrief-tier{display:none;margin:8px 0}`,
    `.mastery-debrief[data-debrief-depth="foundations"] .debrief-tier-foundations{display:block}`,
    `.mastery-debrief[data-debrief-depth="practitioner"] .debrief-tier-practitioner{display:block}`,
    `.mastery-debrief[data-debrief-depth="principal"] .debrief-tier-principal{display:block}`,
    `.mastery-debrief .debrief-glossary{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}`,
    `.mastery-debrief .debrief-chip{font-size:12px;padding:4px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35)}`,
    `.mastery-debrief .debrief-invariant{padding:8px 10px;border-left:3px solid #2563eb;margin:8px 0}`,
    `.mastery-debrief .debrief-tether{margin-top:8px;padding:8px 10px;border-radius:6px;border:1px dashed rgba(148,163,184,0.45)}`,
    `.mastery-debrief .debrief-tether summary{cursor:pointer;font-weight:600}`,
    `</style>`,
    cardsHtml,
    `<script>(function(){var sec=document.currentScript&&document.currentScript.parentElement;if(!sec)return;var btns=sec.querySelectorAll('[data-set-depth]');btns.forEach(function(b){b.addEventListener('click',function(){var d=b.getAttribute('data-set-depth');sec.setAttribute('data-debrief-depth',d);btns.forEach(function(x){x.classList.toggle('is-active',x===b);});});});})();</script>`,
    `</section>`,
  ].join('\n');
}

function renderDebriefStandaloneHtml(debrief, options = {}) {
  const isLight = String(options.theme || 'dark').toLowerCase() === 'light';
  const bg = isLight ? '#f8fafc' : '#0b1220';
  const cardBg = isLight ? '#ffffff' : '#111b2e';
  const fg = isLight ? '#0f172a' : '#e2e8f0';
  const muted = isLight ? '#475569' : '#94a3b8';
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>Crew Mastery Debrief — ${escapeHtml(debrief.project)} (${escapeHtml(debrief.slug)})</title>`,
    `<style>body{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:${bg};color:${fg};line-height:1.5}.wrap{max-width:960px;margin:0 auto}.card{background:${cardBg};border-radius:12px;padding:20px;box-shadow:0 4px 20px rgba(0,0,0,0.18)}.muted{color:${muted}}.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid rgba(148,163,184,0.45)}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.9em}</style>`,
    '</head><body><main class="wrap">',
    renderDebriefHtmlSection(debrief),
    '</main></body></html>',
  ].join('\n');
}

function archiveMasteryDebrief(debrief, options = {}) {
  const env = options.env || process.env;
  const crewDir = resolveCrewConfigDir(env);
  const debriefsDir = path.join(crewDir, 'telemetry', 'debriefs');
  const stopDir = path.dirname(crewDir);
  assertNoAncestorSymlinks(debriefsDir, 'Crew debriefs archive dir', stopDir);
  fs.mkdirSync(debriefsDir, { recursive: true, mode: 0o700 });

  const safeRunId = String(debrief.runId || 'crew-run').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 96);
  const jsonPath = path.join(debriefsDir, `${safeRunId}.json`);
  const payload = `${JSON.stringify(debrief, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_DEBRIEF_FILE_BYTES) {
    throw new Error(`Debrief payload exceeds ${MAX_DEBRIEF_FILE_BYTES} bytes`);
  }
  writeAtomicNoFollow(jsonPath, payload, 'Crew mastery debrief JSON', 0o600, stopDir);

  const indexPath = path.join(debriefsDir, 'index.jsonl');
  assertNoAncestorSymlinks(indexPath, 'Crew debriefs index', stopDir);
  const indexSt = assertNotSymlinkIfExists(indexPath, 'Crew debriefs index');
  if (indexSt && !indexSt.isFile()) {
    throw new Error(`Invalid debrief index path: ${indexPath}`);
  }
  const indexEntry = {
    schema: DEBRIEF_SCHEMA,
    runId: debrief.runId,
    slug: debrief.slug,
    project: debrief.project,
    kind: debrief.kind,
    generatedAt: debrief.generatedAt,
    harness: debrief.harness,
    personas: debrief.personas,
    cardCount: debrief.cards.length,
    conceptsCovered: debrief.summary.conceptsCovered,
    file: `${safeRunId}.json`,
  };
  const line = `${JSON.stringify(indexEntry).replace(/[\r\n]/g, ' ')}\n`;
  if (Buffer.byteLength(line, 'utf8') >= MAX_DEBRIEF_INDEX_LINE_BYTES) {
    throw new Error(`Debrief index line exceeds ${MAX_DEBRIEF_INDEX_LINE_BYTES} bytes`);
  }
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(indexPath, openFlags, 0o600);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) throw new Error(`Invalid debrief index fd: ${indexPath}`);
    fs.writeSync(fd, line, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  return { archived: true, jsonPath, indexPath };
}

function capDebriefCliOutput(debrief, maxBytes = MAX_DEBRIEF_OUTPUT_BYTES, extra = {}) {
  const limit = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_DEBRIEF_OUTPUT_BYTES;
  const allCards = Array.isArray(debrief.cards) ? debrief.cards : [];
  const base = { ...debrief, ...extra, truncated: false, omittedCount: 0 };
  if (Buffer.byteLength(JSON.stringify(base), 'utf8') <= limit) {
    return base;
  }

  // Compact cards first (strip verbose nested tiers to fit more cards inside <= 8 KiB)
  const compactCards = allCards.map((c) => ({
    id: c.id,
    kind: c.kind,
    domain: c.domain,
    title: c.title,
    chosen: c.chosen,
    rejected: c.rejected.slice(0, 2),
    invariant: c.invariant,
    concepts: c.concepts,
    validationQuestion: c.validationTether?.question || '',
  }));

  let lo = 0;
  let hi = compactCards.length;
  let best = { ...debrief, ...extra, cards: [], truncated: true, omittedCount: allCards.length };
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = {
      ...debrief,
      ...extra,
      cards: compactCards.slice(0, mid),
      truncated: true,
      omittedCount: allCards.length - mid,
    };
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= limit) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function discoverFlashmobRunFiles(cwd, explicitSlug = null) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const flashmobRoot = path.join(resolvedCwd, '.crew', 'flashmob');
  assertNoAncestorSymlinks(flashmobRoot, 'flashmob runs dir', resolvedCwd);
  const rootSt = assertNotSymlinkIfExists(flashmobRoot, 'flashmob runs dir');
  if (!rootSt || !rootSt.isDirectory()) return null;

  let targetSlug = explicitSlug;
  if (!targetSlug) {
    const dirs = fs.readdirSync(flashmobRoot)
      .map((name) => {
        const full = path.join(flashmobRoot, name);
        const st = assertNotSymlinkIfExists(full, `flashmob run ${name}`);
        return st && st.isDirectory() ? { name, mtimeMs: st.mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (dirs.length === 0) return null;
    targetSlug = dirs[0].name;
  }

  const runDir = path.join(flashmobRoot, targetSlug);
  assertNoAncestorSymlinks(runDir, 'flashmob run dir', resolvedCwd);
  const runSt = assertNotSymlinkIfExists(runDir, 'flashmob run dir');
  if (!runSt || !runSt.isDirectory()) return null;

  const optFile = (name) => {
    const p = path.join(runDir, name);
    const st = assertNotSymlinkIfExists(p, `flashmob ${name}`);
    return st && st.isFile() ? p : null;
  };
  return {
    slug: targetSlug,
    runDir,
    boardPath: optFile('board.md'),
    planPath: optFile('plan.json'),
    claimsPath: optFile('claims.md'),
    reportPath: optFile('report.json'),
  };
}

function loadMasteryDebriefFromDisk(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const discovered = discoverFlashmobRunFiles(cwd, options.run || options.slug || null);
  const boardPath = options.boardPath ? path.resolve(cwd, options.boardPath) : (discovered && discovered.boardPath);
  const planPath = options.planPath ? path.resolve(cwd, options.planPath) : (discovered && discovered.planPath);
  const reportPath = options.reportPath ? path.resolve(cwd, options.reportPath) : (discovered && discovered.reportPath);

  const readOptText = (p, label) => {
    if (!p) return '';
    assertNoAncestorSymlinks(p, label, cwd);
    return readRegularFileBounded(p, MAX_DEBRIEF_FILE_BYTES, label, cwd);
  };
  const readOptJson = (p, label) => {
    const txt = readOptText(p, label);
    if (!txt) return null;
    try {
      return JSON.parse(txt);
    } catch {
      return null;
    }
  };

  const boardText = readOptText(boardPath, 'flashmob board.md');
  const plan = readOptJson(planPath, 'flashmob plan.json');
  const report = readOptJson(reportPath, 'flashmob report.json');

  return buildMasteryDebrief({
    boardText,
    plan,
    report,
    slug: options.run || options.slug || (discovered && discovered.slug) || (plan && plan.name) || undefined,
    project: options.project,
    kind: options.kind,
    harness: options.harness,
    cwd,
  });
}

module.exports = {
  DEBRIEF_SCHEMA,
  DEBRIEF_SCHEMA_VERSION,
  MAX_DEBRIEF_OUTPUT_BYTES,
  MAX_DEBRIEF_FILE_BYTES,
  MAX_DEBRIEF_INDEX_LINE_BYTES,
  VALID_DEPTHS,
  CONCEPT_LIBRARY,
  normalizeDepth,
  detectConcepts,
  buildMasteryDebrief,
  renderDebriefMarkdown,
  renderDebriefHtmlSection,
  renderDebriefStandaloneHtml,
  archiveMasteryDebrief,
  capDebriefCliOutput,
  discoverFlashmobRunFiles,
  loadMasteryDebriefFromDisk,
};
