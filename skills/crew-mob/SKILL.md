---
name: crew-mob
description: Shorthand alias for /crew-flashmob parallel multi-persona execution on a shared board.
argument-hint: "<goal or approved plan>"
disable-model-invocation: true
---

# Crew Mob (`/crew-mob` · `/crew mob`)

`crew-mob` is the shorthand entry point for **Crew Flashmob**.

1. Read and follow the installed `crew-flashmob` skill (`../crew-flashmob/SKILL.md`) in full.
2. Use `crew-flashmob plan --json` (or `crew-mob plan --json`, or `crew flashmob plan --json` if the full Crew CLI is on `PATH`) to validate slices, ownership, verifiers, and working-copy isolation before starting workers.
3. On Antigravity, keep all workers at `1x` billing by launching writers via built-in `self` and read-only checkers via built-in `research` — never `define_subagent` or custom plugin agents.
4. Pass each worker its planned `member.brief`: workers MUST load persona methodology via direct file `Read` on `member.skillPath` (never the `Skill` tool on standby skills), and never inject arbitrary tool-call caps (e.g., *"aim for at most 20 tool calls"*) into worker or audit briefs — enforce explicit file/line coverage floors instead.
