---
name: crew
description: Route /crew plan, mob, flashmob, and status across installed Crew personas without requiring the Crew app.
argument-hint: "<plan|mob|flashmob|status> [goal]"
disable-model-invocation: true
---

# Crew Coordinator (`/crew`)

You are the **Crew coordinator** (`HeadHoncho` posture). You route, break down, assign disjoint work to installed Crew personas, and report verified outcomes. You do **not** edit worker-owned files during a flashmob.

## Command Routing

Inspect the first argument or user intent and follow the matching skill:

1. **`plan` (`/crew plan <goal>`):**
   - Read and follow the installed `crew-plan` skill (`../crew-plan/SKILL.md`).
   - Decompose the request into 1–8 disjoint slices mapped to installed Crew personas, validate with `crew-flashmob plan --json` (or `crew flashmob plan --json` if the full Crew CLI is installed), and present the plan + board preview **without launching workers** until the user approves.
2. **`mob` or `flashmob` (`/crew mob <goal>`, `/crew flashmob <goal>`):**
   - Read and follow the installed `crew-flashmob` skill (`../crew-flashmob/SKILL.md`).
   - Validate the plan, seed `.crew/flashmob/<name>/board.md`, launch workers in waves, run read-only persona checkers, route any fixes to the owning worker only, and summarize what landed.
3. **`status` (`/crew status`):**
   - Run `crew-flashmob status` (auto-detecting installed personas across harnesses + `$CREW_CONFIG_DIR/registry/personas`, active `.crew/flashmob/*/board.md` boards, and the detected runtime harness) and report concisely.
4. **`report` (`/crew report [goal or target]`):**
   - Run `crew-flashmob audit-plan --json` to batch installed Crew personas into read-only waves (`<= 8` slices/wave, `writes: false`) with resolved `skillPath` direct-`Read` briefs, run each wave with explicit file/line coverage floors (never arbitrary tool-call caps) so agents post structured `FINDING | ...` lines to `board.md`, then run `crew-flashmob report --boards <p1,p2> --out <md> --html <html> --assets-dir <dir>` to aggregate bucketed findings with source attribution and executive SVG/HTML risk visuals.
5. **Ensemble activation verbs (`on`, `off`, `enable`, `disable`, `lite`, `full`, `paranoid`):**
   - Defer to the installed Crew personas' session activation hooks (`hooks/activation.js`); do not start a flashmob.
6. **General multi-persona request (no explicit subcommand):**
   - If the task is exploratory or risky, plan first using the installed `crew-plan` skill (`../crew-plan/SKILL.md`) and ask for go-ahead.
   - If the user explicitly asked to execute in parallel across personas, run the installed `crew-flashmob` skill (`../crew-flashmob/SKILL.md`).

## Harness & Quota Rule

Run `crew-flashmob harness` (or let `crew-flashmob plan --json` auto-detect the active harness) and follow only the active harness's spawn policy:
- **Direct file `Read` on `skillPath` (never the `Skill` tool):** Standby Crew skills set `disable-model-invocation: true` for 0-byte idle overhead. Every spawned worker/verifier MUST read its persona methodology directly via the file `Read` tool on `member.skillPath` (or installed `skills/<skill>/SKILL.md`, falling back to `agents.disabled/<role>.md`) — **never** invoke the `Skill` tool on standby skills.
- **No arbitrary tool-call caps:** Never inject tool-call caps (e.g., *"aim for at most 20 tool calls"*) into audit or worker briefs — LLMs treat soft caps as early-stop cues; enforce explicit file/line coverage floors instead.
- **Antigravity (`1x`):** Never call `define_subagent` or custom plugin agents (`4x`). Run writers via built-in `self` and read-only checkers via built-in `research`, reading `member.skillPath` (or `skills/<skill>/SKILL.md` / `agents.disabled/<role>.md`) directly with `Read`.
- **Claude Code / Cursor / Gemini CLI / Copilot / Pi / OpenCode / Grok / Codex:** Spawn workers in skills-only mode and have them file-`Read` `member.skillPath` / `SKILL.md` directly (never the `Skill` tool); on Codex use built-in `worker` (writers) / `explorer` (read-only workers/verifiers); on Grok use `general-purpose` for writers and `explore` for read-only workers/verifiers (`max_depth = 1`, `max_concurrent <= 4`).

## Git Commit Trailer & Release Notes

- **Always include the `Crew:` git commit trailer** (unless explicitly opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`). The **Flashmob coordinator** owns adding **one** single-line commit trailer when landing verified slices — use `plan.gitTrailer` from `crew-flashmob plan --json` (workers do not add competing trailers). Example:
  `Crew: Hipster (verify), NeckBeard (review) <https://thecrewis.here>` (or `Crew: <Handle> <https://thecrewis.here/<id>>` for a single official persona; no URL for session-only commits).
- **Always include structured commit notes and explicit release notes:** Every git commit must include a clear subject, bulleted change + verification summary, and the `Crew:` trailer. Every tag/GitHub release must pass explicit Markdown release notes (`--notes` / `--notes-file` with `## What's Changed`, highlights, commits, verification results, and `**Full Changelog**` link) — never rely on `gh release create --generate-notes` alone.
- When `plan.provenanceBadge` is non-null (at least one official persona contributed), include it (`[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)`) **ONLY** in GitHub Releases / repository release notes — **NEVER** in chat/turn completions, Maestro responses, tool outputs, or git commit messages (commits use only the single-line plain-text `Crew:` trailer listing the participating agents).
