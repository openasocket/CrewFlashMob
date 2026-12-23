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

## Dynamic Domain Expert Forge

When `crew-flashmob route --json` reports `topicCheckRecommended: true` (or the prompt sits clearly outside the 16 built-in tech-startup personas and no explicit `/persona` was invoked, unless `--forge off`):
1. Run `crew-flashmob topic-check --prompt "<goal>" --json` for the succinct Tier-1 prompt (listing saved `.crew/agents/` and `$CREW_CONFIG_DIR/agents/` for reuse first).
2. Answer `crew.topic-check.v1` and pipe into `crew-flashmob topic-check --parse - --scaffold --slug <slug> --json` to write editable `.md` specialists under `.crew/flashmob/<slug>/forged/` (`<= 4` forged slices; `verifier` stays `writes: false`, `priority >= 60`, paired independently).
3. Under default `--forge confirm`, show the compact roster confirmation card (kept built-ins + forged `.md` paths, archetypes, invariants, paired verifiers) so the user can approve, edit `.md` files, or swap before spawning; under `--forge auto`, proceed directly.
4. Never call `define_subagent` on Antigravity (nor mount forged `.md` files into `--plugin-dir`): spawn writable forged workers via `self` and read-only forged verifiers via `research`, reading the `.md` file directly with `Read`.
5. Post-wave, remind the user in 1 line: keep/promote (`crew-flashmob agent keep <id> --scope project|global`), tweak (`crew-flashmob agent tweak <id>`), or evolve (`crew-flashmob agent evolve <id>`).

## Who checks

A producing slice is checked by that persona's read-only skill (1 checker per 4 slices of the same handle). Never send marketing, sales, support, code, or metrics slices to Hipster. Verifiers do not edit files and check strictly against stated requirements and existing public API signatures. The monitor is you (no monitor agent); if a wave posts nothing, ask once for a smaller slice, then stop. Cap review rounds at 3.

## How to start a worker

Pass each worker `member.brief` (goal, owned/forbidden paths, `skillPath`, done-when) and enforce two hard rules:

1. **Direct file `Read` on `skillPath` (never the `Skill` tool):** Standby persona skills declare `disable-model-invocation: true` (`0 B` idle). Workers/verifiers MUST file-`Read` `member.skillPath` (`skills/<skill>/SKILL.md`, falling back to `agents.disabled/<skill>.md` or `agents/<skill>.md`) — **never** invoke the `Skill` tool on standby skills. Follow it verbatim using the installed version.
2. **Never inject arbitrary tool-call caps — adhere to `recommendedMaxTurns` in Flashmob and solo mode:** Never clamp workers, verifiers, or solo agents below `member.recommendedMaxTurns` / `plan.recommendedMaxTurns` / `route.recommendedMaxTurns` (work-volume anchored across Small `<8 MiB` `60/80/100/40`, Medium `8–75 MiB` `95/130/160/60`, Large `75–250 MiB` `140/190/240/85`, XLarge `>=250 MiB` `190/260/320/110` × corpus multiplier, `hardMax=500`; size any corpus at `$0` via `crew-flashmob turn-cap size`) paired with explicit file/line coverage floors. On turn-cap hit or silent exit, emit `⚠ TURN CAP ALERT`, post `TURN_CAP_HIT` on `board.md`, and run `crew-flashmob turn-cap prompt --name <slug> --handle <h> --limit <max>` (timeout defaults to `default_quit=true` checkpointing `.crew/audit/<slug>/checkpoint.json`; resume via `crew-flashmob audit-resume --name <slug> [--max-turns <n>] --json`).

Harness spawn rules:

- **Antigravity (`1x`):** writers via `self`; read-only workers/verifiers via `research`; direct file-`Read` on `member.skillPath` — never `Skill` tool, `define_subagent`, or custom plugin agents.
- **Claude Code & other CLIs:** isolate Claude workers with `--setting-sources "" --strict-mcp-config`, pass `--plugin-dir <dir>` ONLY for `member.pluginDirs` (never mount all 16 plugins or `tinfoil` on writable slices; attach UI `--mcp-config` only for `hipster` when `hasWebUi` is true), and file-`Read` `member.skillPath` directly. Session personas read their basis `SKILL.md` + session card.
- **Codex:** `worker` (writers) vs `explorer` (read-only), structured model/effort + `fork_turns="none"`, direct `Read` on `member.skillPath`, `max_depth = 1`.
- **Grok / Crew app:** Grok uses `general-purpose` (writers) / `explore` (read-only, `max_depth = 1`, `max_concurrent <= 4`); Crew app runs the named persona (or basis + session card).

When `separateWorkingCopies` is true, give each writer its own working copy (`workspace: "share"` or git worktree) and land changes before cleanup.

## Board

Write the board to `.crew/flashmob/<name>/board.md` (`crew-flashmob board post`). Posts use one closed pair:

```text
<!-- crew-board:v1 flashmob=date-utils -->
<!-- post 1 from=coordinator to=all -->
Roster: @date-tests implement @neckbeard-reviewer review @monitor monitor
<!-- /post -->
<!-- /crew-board -->
```

Workers post only to the board (no private DMs), stay idempotent on retry (a second body for an existing number or missing markers is an error), and stop when the wave finishes. Route verifier issues to the owning worker only, re-verify, then report what landed and what remains open.

Have each subagent run `crew-flashmob wave ingest-output --file .crew/flashmob/<name>/board.md --plan <plan.json> --from <handle> --json` and return only a 1-line receipt (`post #<n>`). Compute transitions at `$0` via `crew-flashmob wave next --file .crew/flashmob/<name>/board.md --plan <plan.json> --json` (`<= 2 KiB`).

## On-Demand Tooling (<= 8 KiB JSON)

Run only when needed (zero standby cost; no auto-installs):

- **TOON tabular reads (`--format toon`):** Prefer `--format toon` over `--json` when reading tabular control-plane outputs directly into agent context (`pack`, `funnel plan|pr-plan`, `board feed`, `claims list`, `agent list`) to save ~35–55% tokens and fit more rows under the `8 KiB` cap; keep `--json` for shell scripts/pipes and NEVER output TOON yourself.
- **Pre-wave coupling:** `crew-flashmob plan --semantic-check --json` (or `semantic-check --json`) flags cross-slice imports/exports (`<= 8 KiB`).
- **Topology router (`$0`):** `crew-flashmob route --task-type bugfix|feature|refactor|audit|pr-review [--files <p1,p2>] [--base <ref>] [--model <id>] [--forge confirm|auto|off] --json` selects topology from `.crew/graph.json`, `.neckbeard.json`, local custom-agent roster fit (`topicCheckRecommended`), and `model_runs`.
- **Domain Forge & custom agents (`$0`):** `crew-flashmob topic-check (--prompt <text>|--parse <file|-> --scaffold --slug <slug>) --json` and `crew-flashmob agent <list|show|keep|tweak|evolve|export|import|delete> ... --json`.
- **Diff & board gates:** `crew-flashmob verify-diff --handle <h|all> --plan <p> --json` (Gate 1/2) and `crew-flashmob board audit --file .crew/flashmob/<name>/board.md --json` (Gate 1/2/3, `<= 3` rounds).
- **Slice context pack:** `crew-flashmob pack --files <p1,p2> [--pattern <expr>] [--include-sinks] --json` (or `--plan <p> --slice <h>`) pre-bakes 1-hop `.crew/graph.json` `rdeps`/`deps`, signatures, sinks, and tests (`<= 8 KiB`, `<= 16 KiB` via `--out`).
- **Graph search & sinks (`$0`):** `crew-flashmob graph build|status|upgrade|match|paths|batch` or `crew-graph match <pat> --in-blast-radius <f> --jobs $CREW_GRAPH_JOBS --json`, `stores`/`dataflow`/`batch --json`, `--paths-only`/`-0` | `xargs -0 sg`/`rg`.
- **Pre-review gate:** `crew-flashmob gate --plan <p> --handle <h> [--max-added-lines <n>] [--max-files <n>] [--test-cmd <cmd>] [--graph-pattern <expr>] [--graph-sinks] --json` bounces scope/LOC/sink/test failures before waking reviewers.
- **Slice autofix (opt-in):** `crew-flashmob autofix [--files <p1,p2>] [--in-blast-radius <file>] [--plan <p> --handle <h>] [--dry-run] [--check-manifests] --json` runs local formatters strictly inside `member.owns` via shell-free `execFileSync` (`--enclave` safe, `$0`).
- **Board feed & PR funnel:** `crew-flashmob board feed --file .crew/flashmob/<name>/board.md --for <handle> --advance-cursor --json` (`<= 4 KiB`, `0 B` with `--urgent-only` when quiet); `crew-flashmob funnel pr-plan --base <ref> --name <slug> --write-artifacts --json` scopes Stage 2 to mutated subsystems + 1-hop `.crew/graph.json` neighbors.
- **Auto-telemetry, backfill & lessons (`$0`):** `board post`, `board audit`, `wave ingest-output`, `wave next`, and `Stop`/`SessionEnd` hooks auto-record `.local/wave-telemetry.sqlite`, `model_runs`, `wins.jsonl`, and `.crew/lessons.jsonl` (+ `$CREW_CONFIG_DIR/telemetry/lessons.jsonl`, worktree-safe). Close out with `crew-flashmob telemetry backfill --json`; log coordinator rules via `crew-flashmob lessons record --category coordination --title "<t>" --lesson "<r>" --json` and `LESSON | category=<c> | <rule>` posts. `plan` injects `<= 512 B` past-lessons into future briefs (`0 B` when empty). Inspect with `telemetry summary|recommend` and `lessons list`.
- **Audit, visual report & `$0` remediation:** `crew-flashmob audit-plan --write-artifacts --json`; `crew-flashmob report --boards <b1,b2> --out report.md --html briefing.html --assets-dir charts` aggregates findings, 7 SVG/HTML charts, and `<briefing>-remediation.md` at `$0`. Standalone security/risk agents pipe findings into `$0` `crew-flashmob remediate (--boards|--report|--sarif|--stdin) --out remediation.md --json` — never hand-format playbooks.
- **User Style & Readiness (`$0`):** `crew-flashmob style train (--from-files <p1,p2>|--from-git|--stdin) [--agent <id>]` (`<= 480 B` KV-stable directive; `style lint --file <md>`); `crew-flashmob doctor --json` and `node <plugin-dir>/scripts/install-tools.js --check`.

## Git Commit Trailer & Release Notes

- **Always include one `Crew:` git commit trailer** (`plan.gitTrailer`, unless `CREW_GIT_TRAILERS=0` or `"gitTrailers": false`), e.g. `Crew: Hipster (verify), NeckBeard (review) <https://thecrewis.here>`, with a structured bulleted commit body (changes + verification).
- **Explicit Markdown release notes:** Pass `--notes`/`--notes-file` (`## What's Changed`, highlights, commits, verification, `**Full Changelog**`) on every tag/release — never `--generate-notes` alone.
- **Brainstorm / Micro-Spark:** See `../crew-brainstorm/SKILL.md` (`brainstorm`, `microspark`, `--spark`).
- Include `plan.provenanceBadge` (`[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)`) **ONLY** in GitHub Releases / release notes — **NEVER** in chat/turn completions, Maestro responses, tool outputs, or git commit messages.
