---
name: crew-flashmob
description: Coordinate parallel disjoint Crew persona slices and read-only verifiers on .crew/flashmob/<name>/board.md.
argument-hint: "<goal or approved plan>"
disable-model-invocation: true
---

# Crew Flashmob (`/crew-flashmob` · `/crew mob`)

You are the coordinator. You name the flashmob, assign disjoint slices, start the workers, and report the result. You do not edit the workers' files. If you were already given one slice, do that slice only and do not start another flashmob.

A flashmob is a short assembly of named Crew personas. Workers are the installed personas. A session persona is a one-flashmob card when no official lane fits. It is not installed and it has no repository link. This runs standalone on Claude Code, Codex, Cursor, Grok, Gemini, Antigravity, Copilot, Pi, OpenCode, and inside the Crew app.

## Plan

Run the deterministic planner and follow its output — do not invent a different roster:

1. If `crew-flashmob` is on `PATH`, pipe the JSON request to `crew-flashmob plan --json`.
2. Else if `crew` (the full Crew CLI) is on `PATH`, pipe to `crew flashmob plan --json`.
3. Else run `node <plugin-dir>/bin/crew-flashmob.js plan --json`, or apply the lane table below yourself.

```json
{
  "name": "date-utils",
  "host": "antigravity",
  "slices": [
    {
      "id": "date-tests",
      "lane": "implement",
      "summary": "Add unit tests for the date helpers",
      "owns": ["src/utils/date.test.ts"],
      "writes": true,
      "doneWhen": "npm test exits 0"
    }
  ]
}
```

`host` is one of `antigravity`, `claude`, `codex`, `cursor`, `grok`, `gemini`, `copilot`, `pi`, `opencode`, `crew` (or omit `host` / set `"auto"` so `crew-flashmob plan` auto-detects the active harness from the environment or `--host`). Use 1 to 8 slices. Each slice has exactly one of `lane` or `persona`. Paths are relative, with no `..`. Two writers conflict when their paths are equal or one contains the other, ignoring ASCII case.

## Lanes

| Lane | Persona | Worker skill | Role | May write | Checker handle (skill) |
| --- | --- | --- | --- | --- | --- |
| `value` | RainMaker | `rainmaker` | value | no | RainMaker is the value check |
| `decompose` | PropellerHead | `propellerhead` | decompose | code/specs | `propellerhead-postmortem` (`propellerhead-postmortem`) |
| `implement` | NeckBeard | `neckbeard` | implement | code | `neckbeard-reviewer` (`neckbeard-review`) |
| `experience` | Hipster | `hipster` | experience | UI code | `hipster-verifier` (`hipster-verify`) |
| `audit` | EdgeLord | `edgelord-redteam` | audit | no | EdgeLord is the adversarial check |
| `infra` | InfraSmith | `infrasmith` | implement | infra code | `infrasmith-auditor` (`infrasmith`) |
| `policy` | RedLine | `redline-review` | audit | no | RedLine is the policy check |
| `support` | UserChamp | `userchamp` | support | docs/non-code | `userchamp-triage` (`userchamp-triage`) |
| `narrative` | StoryTeller | `storyteller` | narrative | docs/non-code | `storyteller-auditor` (`storyteller`) |
| `growth` | CloutChaser | `cloutchaser` | growth | docs/non-code | `cloutchaser-reviewer` (`cloutchaser`) |
| `metrics` | MeasureUp | `measureup` | metrics | docs/non-code | `measureup-auditor` (`measureup`) |
| `sales` | DealMaker | `dealmaker` | sales | docs/non-code | `dealmaker-reviewer` (`dealmaker`) |
| `progress` | PaceMaker | `pacemaker` | progress | docs/non-code | `pacemaker-auditor` (`pacemaker-audit`) |
| `appsec` | TinFoil | `tinfoil-audit` | audit | no | TinFoil is the formal AppSec verification check |
| `crypto` | CipherPunk | `cipherpunk` | crypto | crypto code | `cipherpunk-verifier` (`cipherpunk-verify`) |

**Engineering vs Non-Code Write Fence (hard rule):** Never assign application source code (`src/`, `app/`, `server/`, `.ts`, `.tsx`, `.js`, `.py`, `.sql`, `.css`, etc.) with `writes: true` to non-developer lanes (`support`, `narrative`, `growth`, `metrics`, `sales`, `progress`) or session personas based on them — route production code to `implement` (NeckBeard), `experience` (Hipster — UI/UX/DX/graphics), `infra` (InfraSmith), or `crypto` (CipherPunk) so engineering verifiers check every code change. Non-dev lanes write only non-code docs/copy/specs (`docs/`, `content/`, `*.md`) or inspect code read-only (`writes: false`). `value`, `audit`, `policy`, and `appsec` are read-only checks. HeadHoncho is the coordinator posture, not a worker.

**Pipeline-Priority Lead & Decomposition Order (mandatory):** Frame and decompose work in `pipelinePriority` order: **HeadHoncho** (`10`, coordinator) → **RainMaker** (`20`, `value` cutline for greenfield, full-app, or multi-surface builds) → **PropellerHead** (`30`, `decompose` architecture & boundaries) → producing workers → read-only verifiers (**EdgeLord** `60` is strictly a post-plan/post-build adversarial check — **never** spawn EdgeLord first to decompose or analyze a build). Check `crew-flashmob route --json` (`recommendedLead` + `stageOrder`) before assembling waves.

## Session persona

Use a session persona only when none of the fifteen lanes fit. Keep the official lane when it does fit.

```json
"persona": {
  "id": "date-tests",
  "name": "Date Tests",
  "basis": "neckbeard",
  "role": "implement"
}
```

The persona `id` matches the slice `id`. `basis` is one of the fifteen worker personas. `role` is `implement`, `review`, `audit`, `value`, or `decompose`. The version is `0.0.0-session`. Do not write the card into a persona repo, `crew-persona.json`, or the registry. Do not give it a URL. `review`, `audit`, and `value` stay read-only.

## Who checks

A producing slice is checked by that persona's own read-only skill, one checker per four slices of the same checker handle. Load the skill named on the plan. Do not send a marketing, sales, support, code, or metrics slice to Hipster. Verifiers do not change files, and verifiers check strictly against the stated requirements and existing public API/function signatures (never push back to demand unrequested breaking required parameters, headers, or schema additions outside the spec).

The monitor is you. Do not start a monitor agent. If a wave returns no board post, ask that owner once for a smaller slice, then stop. Cap review rounds at 3.

## How to start a worker

Pass each worker its planned `member.brief`: goal, owned/inspected paths, forbidden paths, `skillPath` (when resolved by `crew-flashmob plan --json` or `audit-plan --json`), and done-when. Enforce two non-negotiable brief rules:

1. **Direct file `Read` on `skillPath` (never the `Skill` tool):** Standby Crew persona skills declare `disable-model-invocation: true` to keep idle context at 0 bytes. Every worker and verifier MUST load its persona methodology by calling the file `Read` tool directly on `member.skillPath` (or locating the installed `skills/<skill>/SKILL.md` on disk, falling back to `agents.disabled/<skill>.md` or `agents/<skill>.md` when a read-only checker ships as an agent file) — **never** invoke the `Skill` tool on standby skills (which triggers CLI refusal traps). Follow that `SKILL.md` verbatim, use the installed persona version, and never invent a version or a link.
2. **Never inject arbitrary tool-call caps — adhere to work-volume-anchored `recommendedMaxTurns` in BOTH Flashmob waves and solo mode:** Never add soft tool-call caps (e.g., *"aim for at most 20 tool calls"*) and never clamp spawned workers, verifiers, or solo agents below `member.recommendedMaxTurns` / `plan.recommendedMaxTurns` / `route.recommendedMaxTurns`. Completion beats premature truncation: anchor `max_turns` to real-world total data volume across Small (`<8 MiB` & `<1,000` items → audit `60`, worker `80`, solo `100`, verifier `40`), Medium (`8–75 MiB` or `1k–10k` items, Maestro-class apps → `95 / 130 / 160 / 60`), Large (`75–250 MiB` or `10k–30k` items → `140 / 190 / 240 / 85`), and XLarge (`>=250 MiB` or `>=30k` items → `190 / 260 / 320 / 110`), scaled by corpus complexity (`documents 1.0x`, `data 1.05x`, `mixed 1.1x`, `code 1.2x` + greenfield build floor + dense-slice/trust-boundary/cross-context boosts, `hardMax=500`; compute any folder/corpus at `$0` via `crew-flashmob turn-cap size`). Persist audit plans via `audit-plan --write-artifacts` and pass `member.recommendedMaxTurns` paired with explicit file/line coverage floors. **Turn-Cap Alert, Timer & Resume (mandatory):** if any spawned agent hits its turn cap (or exits without posting to `board.md`), immediately emit a visible `⚠ TURN CAP ALERT`, record `TURN_CAP_HIT | handle=<h> | turns=<n> | limit=<max> | remaining=<files>` on `board.md`, and run `crew-flashmob turn-cap prompt --name <slug> --handle <h> --limit <max>` so the user has a countdown timer to accept a raised cap or supply a custom limit. If the timer expires, obey `default_quit` (defaults to `true` => stop cleanly and checkpoint `.crew/audit/<slug>/checkpoint.json` + boards on disk). Resume later with zero redone work via `crew-flashmob audit-resume --name <slug> [--max-turns <n>] --json`.

Harness spawn rules:

- **Antigravity (`1x`):** writers use built-in `self`; read-only workers/verifiers use built-in `research`. Have the helper file-`Read` `member.skillPath` (or `skills/<skill>/SKILL.md` / `agents.disabled/<role>.md`) directly — never invoke the `Skill` tool on standby skills, and never call `define_subagent` or custom plugin agents.
- **Claude Code & other CLIs:** isolate spawned Claude workers from global plugins/hooks via `--setting-sources "" --strict-mcp-config`, pass `--plugin-dir <dir>` ONLY for `member.pluginDirs` (never mount all 16 plugins eagerly; never mount `tinfoil` on writable slices; attach UI `--mcp-config` only when `hasWebUi` is true and `hipster` is active), and have each worker file-`Read` `member.skillPath` (or its installed `skills/<skill>/SKILL.md` / `agents.disabled/<role>.md`) directly — **never** invoke the `Skill` tool on standby skills. A session persona file-`Read`s its basis `SKILL.md` directly and includes the session card.
- **Codex:** separate persona, write permission (`worker` for writers vs `explorer`/read-only sandbox), model, and reasoning effort — read-only audits, decomposition, and verifiers can require high reasoning effort and capable models. Pass structured model/effort choices and use `fork_turns="none"` for explicit models with the persona brief, scope, and acceptance criteria; read `member.skillPath` / persona `SKILL.md` directly and schedule within actual host limits (`max_concurrent_threads_per_session`, `max_depth = 1`) with the coordinator owning all dispatch and verification.
- **Grok:** use `general-purpose` for writers and `explore` for read-only workers/verifiers (`max_depth = 1`, `max_concurrent <= 4`), reading `member.skillPath` / persona `SKILL.md` directly.
- **Crew app:** start an official worker on the named persona. A session persona uses its basis persona plus the session card.

When the plan says `separateWorkingCopies`, give each writer its own working copy (e.g., `workspace: "share"` or git worktree) and land those changes before removing the copy. One writer may use the current workspace.

## Board

Write the plan's board to `.crew/flashmob/<name>/board.md` (or update it with `crew-flashmob board post`). Posts use one closed pair:

```text
<!-- crew-board:v1 flashmob=date-utils -->
<!-- post 1 from=coordinator to=all -->
Roster: @date-tests implement @neckbeard-reviewer review @monitor monitor
<!-- /post -->
<!-- /crew-board -->
```

Workers post results to the board. They do not message each other privately. The same post twice stays byte-identical. A second body for an existing number is an error. A missing marker pair is an error; do not open a second board.

Workers finish the wave and stop. The board is how the next wave wakes the right owner. Waiting does not keep a worker billed.

When the verifier reports a problem, send that note to the owning worker only, let that worker post the fix, then run the verifier again. Then tell the user what landed and what is still open.

Do not re-read or manually transcribe subagent outputs onto `board.md`: have each spawned worker/verifier subagent run `crew-flashmob wave ingest-output --file .crew/flashmob/<name>/board.md --plan <plan.json> --from <handle> --json` directly before exiting and return only a 1-line post receipt (`post #<n>`) to the coordinator.
Compute each wave transition deterministically at `$0` LLM cost via `crew-flashmob wave next --file .crew/flashmob/<name>/board.md --plan <plan.json> --json` (`<= 2 KiB` state verdict and next action).

## On-Demand Tooling (<= 8 KiB JSON)

Run only when needed (zero standby cost; no auto-installs):

- **Pre-wave coupling check:** `crew-flashmob plan --semantic-check --json` (or `semantic-check --json`) flags cross-slice imports/exports (`<= 8 KiB`).
- **Deterministic `$0` topology router:** `crew-flashmob route --task-type bugfix|feature|refactor|audit|pr-review [--files <p1,p2>] [--base <ref>] [--model <id>] --json` selects `single-freehand` vs `flashmob-lean` vs `crew-rainmaker-gated` vs `funnel` in `< 10 ms` from `.crew/graph.json` blast radius, `.neckbeard.json` trust boundaries, and SQLite `model_runs`.
- **Post-wave Gate 1/2 diff check:** `crew-flashmob verify-diff --handle <h|all> --plan <p> --json` enforces disjoint writer ownership and read-only verifiers.
- **Pre-landing Gate 1/2/3 board audit:** `crew-flashmob board audit --file .crew/flashmob/<name>/board.md --json` verifies roster, ownership, verifiers, and `<= 3` rounds.
- **Pre-baked slice context pack:** `crew-flashmob pack --files <p1,p2> [--pattern <expr>] [--include-sinks] --json` (or `--plan <p> --slice <h> --json`) pre-bakes target metadata, 1-hop `.crew/graph.json` `rdeps`/`deps`, exported signatures, optional `crew-graph` blast-radius matches/sinks, and matching test files (`<= 8 KiB`, or `<= 16 KiB` via `--out <p>`) so workers skip cold-start `ls`/`grep` turns.
- **Graph-scoped structural search, sinks & pipelines (`$0`):** `crew-flashmob graph build|match|paths|batch` (auto-capped via `CREW_GRAPH_JOBS` / `limits` `--jobs <n>`) or `crew-graph match <pat> --in-blast-radius <f> --jobs $CREW_GRAPH_JOBS --json`, `stores`/`dataflow`/`batch --json` (`<= 8 KiB`), and `--paths-only`/`-0` piped into `xargs -0 sg`/`rg` (0 B when empty).
- **Mechanical pre-review gate:** `crew-flashmob gate --plan <p> --handle <h> [--max-added-lines <n>] [--max-files <n>] [--test-cmd <cmd>] [--graph-pattern <expr>] [--graph-sinks] --json` bounces out-of-scope diffs, LOC bloat, added security sinks, or condensed (`<= 1 KiB`) test failures straight back to the writer before waking any reviewer LLM.
- **Slice-bounded post-edit autofix (opt-in):** `crew-flashmob autofix [--files <p1,p2>] [--in-blast-radius <file>] [--plan <p> --handle <h>] [--dry-run] [--check-manifests] --json` runs local project formatters (`prettier`, `eslint`, `rustfmt`, `ruff`) strictly inside `member.owns` when project formatter configs or Crew plugin manifests exist via shell-free `execFileSync` (`--enclave` safe, `$0` tokens, `<= 8 KiB`).
- **Graph-scored "For You" board feed:** `crew-flashmob board feed --file .crew/flashmob/<name>/board.md --for <handle> --advance-cursor --json` catches up Wave 2+ / pushback workers in `<= 4 KiB` (and `--urgent-only` emits `0` bytes when quiet to preserve KV-cache hits).
- **Incremental PR funnel review:** `crew-flashmob funnel pr-plan --base <ref> --name <slug> --write-artifacts --json` skips unchanged `treeHash`-cached subsystems (`0` Stage 1 slices) and scopes Stage 2 specialists strictly to mutated subsystems + 1-hop `.crew/graph.json` neighbors + affected `Source -> Sink` chains while preserving 100% verifiable `COVERAGE`.
- **Wave telemetry, backfill & durable lessons (closed-loop, `$0`):** `board post`, `board audit`, `wave ingest-output`, `wave next`, and `Stop`/`SessionEnd` hooks automatically record `.local/wave-telemetry.sqlite`, `model_runs`, `wins.jsonl`, and `.crew/lessons.jsonl` (+ global `$CREW_CONFIG_DIR/telemetry/lessons.jsonl`) even for read-only verifiers and general-purpose workers reading `SKILL.md` (resolved back to the main repo root when run inside git worktrees). At merge/closeout, run `crew-flashmob telemetry backfill --json` to guarantee every wave board under `.crew/flashmob/**` is indexed, record coordinator-only lessons via `crew-flashmob lessons record --category coordination --title "<title>" --lesson "<rule>" --json`, and include a `LESSON | category=<c> | <rule>` line in worker/verifier board posts when reusable pitfalls appear. `crew-flashmob plan` automatically injects a `<= 512 B` past-lessons & telemetry guardrail block into future briefs (0 bytes when none exist) and persists durable coordinator templates under `.crew/flashmob/templates/` via `--write-artifacts` / `--write-templates`. Inspect trends with `crew-flashmob telemetry summary --json`, `crew-flashmob telemetry recommend --json`, and `crew-flashmob lessons list --json`.
- **Full-Crew Executive Audit, Visual Report & Zero-Token Remediation Playbook Formatter:** `crew-flashmob audit-plan --write-artifacts --json` batches all installed personas into read-only waves (`<= 8`/wave) with resolved `skillPath` direct-`Read` briefs; `crew-flashmob report --boards <b1,b2> --out report.md --html briefing.html --assets-dir charts` aggregates findings into 4 buckets, 7 SVG/HTML charts (`<= 8 KiB` JSON), **and deterministically writes `<briefing>-remediation.md` at `$0` LLM formatting tokens** (override `--remediation-out <md>`). Any standalone security/risk agent MUST spend tokens only on analysis and pipe compact findings (boards, JSON, SARIF 2.1.0, or `FINDING | ...` via `--stdin`) into `$0` `crew-flashmob remediate (--boards|--report|--sarif|--stdin) --out remediation.md --json` — never hand-format remediation playbooks in LLM output.
- **Zero-token local User Style & Thinking Profile:** `crew-flashmob style train (--from-files <p1,p2>|--from-git|--stdin) [--agent <id>] [--scope-thinking all|none|<list>] [--scope-voice all|comms|none|<list>]` distills writing voice & thinking heuristics at `$0` LLM tokens into `$CREW_CONFIG_DIR/user-style.json` (and per-agent overrides), injecting a KV-cache-stable `<= 480 B` directive only into in-scope briefs (`0` bytes when unset/out-of-scope); `crew-flashmob style lint --file <md>` catches drift at `$0`.
- **Readiness & optional local CLIs:** `crew-flashmob doctor --json` checks Antigravity `1x` drift and tool/dataset readiness; `node <plugin-dir>/scripts/install-tools.js --check` checks optional CLIs.

## Git Commit Trailer & Release Notes

- **Always include the `Crew:` git commit trailer** (unless explicitly opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`). The **Flashmob coordinator** owns adding **one** single-line commit trailer when landing verified slices — use `plan.gitTrailer` from `crew-flashmob plan --json` (workers do not add competing trailers). Example:
  `Crew: Hipster (verify), NeckBeard (review) <https://thecrewis.here>` (or `Crew: <Handle> <https://thecrewis.here/<id>>` for a single official persona; no URL for session-only commits).
- **Always include structured commit notes on every git commit:** Write a clear subject line plus a concise bulleted body covering what changed and how it was verified, followed by the `Crew:` trailer. Never make bare one-line commits without context.
- **Always write explicit Markdown release notes on every tag and GitHub release:** Pass explicit release notes (`gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file`) containing `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link — **never** rely on `gh release create --generate-notes` alone (which omits direct-to-`main` commits).
- **Brainstorm / Micro-Spark:** See `../crew-brainstorm/SKILL.md` (`brainstorm`, `microspark`, `--spark`).
- When `plan.provenanceBadge` is non-null (at least one official persona contributed), include it (`[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)`) **ONLY** in GitHub Releases / repository release notes — **NEVER** in chat/turn completions, Maestro responses, tool outputs, or git commit messages (commits use only the single-line plain-text `Crew:` trailer listing the participating agents).
