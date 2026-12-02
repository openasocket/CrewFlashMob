---
name: crew-mob
description: >
  Shorthand alias for `/crew-flashmob` (`/crew mob`): assemble disjoint Crew
  personas, one verifier per four producing slices, and one shared board to
  execute parallel independent work cleanly.
argument-hint: "<goal or approved plan>"
---

# Crew Mob (`/crew-mob` · `/crew mob`)

`crew-mob` is the shorthand entry point for **Crew Flashmob**.

1. Read and follow `skills/crew-flashmob/SKILL.md` in full.
2. Use `crew-flashmob plan --json` (or `crew-mob plan --json`, or `crew flashmob plan --json` if the full Crew CLI is on `PATH`) to validate slices, ownership, verifiers, and working-copy isolation before starting workers.
3. On Antigravity, keep all workers at `1x` billing by launching writers via built-in `self` and read-only checkers via built-in `research` — never `define_subagent` or custom plugin agents.
