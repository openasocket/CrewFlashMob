# CrewFlashMob Specification (`SPEC.md`)

## 1. Coordinator Invariants

1. **Coordinator never writes worker files (`coordinatorDoesTheWork: false`):** The coordinator plans slices, spawns workers, routes verifier findings, and summarizes outcomes.
2. **Strict schema validation:** Requests (`name`, `host`, `slices`), slices (`id`, `lane`, `persona`, `summary`, `owns`, `writes`, `doneWhen`), and session personas (`id`, `name`, `basis`, `role`) reject unexpected keys with `UnknownField` (and non-object inputs with `InvalidShape`).
3. **Disjoint writer ownership:** Every slice must name 1–32 normalized relative repo paths (`<= 200` chars, no leading `/`, no `\` anywhere, no `:`, no `..`, no glob `*`/`?`, no control characters; each path segment must match `/^[A-Za-z0-9._\-+@ ]+$/` with no leading or trailing spaces). Any two write-enabled slices whose paths are equal or ancestor/descendant (ASCII case-insensitive) fail closed with `Overlap`.
4. **Bounded fan-out:** A flashmob has 1–8 slices. Reserved handles (`all`, `coordinator`, `monitor`, `verifier`, `verifier-*`, and checker handles/prefixes) fail closed with `ReservedHandle`.
5. **Read-only lanes stay read-only:** `value`, `audit`, `policy`, and `appsec` lanes (and `review`/`audit`/`value` session roles) force `writes: false` and record `writesForcedOff: true` if `writes: true` was requested.
6. **Grouped verifiers:** Every producing slice receives its persona's dedicated read-only checker, grouped 1 verifier per 4 slices of the same checker handle (loading the real installed checker `skill`).
7. **Ephemeral session personas:** Only minted when no official lane fits (`version: "0.0.0-session"`, `ephemeral: true`, `session.id === slice.id`, `basis` must be one of the 14 worker personas — never `headhoncho` — and `role` must be one of `VALID_SESSION_ROLES`: `implement`, `review`, `audit`, `value`, `decompose`). Never written to any persona repo or registry.
8. **Working-copy isolation:** `separateWorkingCopies` is `true` whenever `> 1` slice has `writes: true`.
9. **Host spawn rules:** Supported `VALID_HOSTS` (10) are `antigravity`, `claude`, `codex`, `cursor`, `grok`, `gemini`, `copilot`, `pi`, `opencode`, and `crew`. On `host: "antigravity"`, writers map to `spawn: "self"` and readers/verifiers map to `spawn: "research"` (never `define_subagent` or custom plugin agents). On `host: "codex"`, writers map to `spawn: "worker"` and readers/verifiers map to `spawn: "explorer"` (lighter subagent model, low reasoning effort). On `host: "grok"`, writers map to `spawn: "general-purpose"` and read-only workers/verifiers map to `spawn: "explore"` (read-only, no shell, no edits; `max_depth = 1`, `max_concurrent <= 4`). On the remaining 7 hosts (`claude`, `cursor`, `gemini`, `copilot`, `pi`, `opencode`, `crew`), official workers and verifiers default to `spawn: "persona-skill"` and ephemeral session personas default to `spawn: "self"`. Across all hosts, the `monitor` member maps to `spawn: "coordinator"`.
10. **Attribution, provenance & release notes contract:** Every validated plan computes `plan.gitTrailer` (a single-line `Crew: ...` attribution trailer over non-monitor members sorted by persona ID, omitting the `<personaId>-` skill prefix; single official persona links `<https://thecrewis.here/<id>>`, multi-persona plans with at least one official persona link `<https://thecrewis.here>`, and ephemeral-only plans emit no URL) and `plan.provenanceBadge` (`[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)` when at least one official non-monitor persona participates, otherwise `null`). Any agent landing a commit MUST include structured commit notes (bulleted change + verification summary) and the single-line `Crew:` trailer (unless opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false`), and every release MUST pass explicit written Markdown release notes (`--notes` / `--notes-file`, never bare `--generate-notes`).

## 2. Shared Board Wire Format (`.crew/flashmob/<slug>/board.md`)

```text
<!-- crew-board:v1 flashmob=<slug> -->
<!-- post 1 from=coordinator to=all -->
Roster: @slice-a implement @neckbeard-reviewer review @monitor monitor
<!-- /post -->
<!-- /crew-board -->
```

- Line endings (`\r\n` and stray `\r`) are normalized to canonical `\n` on parse and write.
- Exactly one opening `<!-- crew-board:v1 flashmob=<slug> -->` and one closing `<!-- /crew-board -->` on its own line.
- Each post header uses single spaces, canonical positive ASCII numerals `1..=200` (no `+` or leading `0`), a non-`all` slug for `from=`, and `all` or a slug for `to=`. Closing `<!-- /post -->` markers must appear on their own line.
- Post numbers are strictly sequential (`1..200`); missing `#1`, `#0`, or skipped numbers fail with `PostGap`, duplicates or backwards numbers fail with `PostExists`, and `>200` posts fail with `TooManyPosts`.
- Replaying the exact same `(number, from, to, body)` is idempotent and returns canonical LF bytes.
- Posting a different body/sender/recipient for an existing post number fails with `PostExists`.
- Empty bodies, `from=all`, or bodies containing `<!--` fail with `PostShape` (or `HalfOpenBoard` on malformed headers during parse).
- CLI I/O & filesystem security bounds: stdin reads (`plan` and `board post` without `--body`) are capped at `256 KiB`; board file reads and updated writes are capped at `512 KiB`; all board reads perform full ancestor symlink validation (`lstatSync`) and `O_NOFOLLOW` bounded regular-file reads; all board writes validate the full ancestor symlink chain and swap atomically via an exclusive (`wx`) sibling `.tmp` file (`0o600` mode) + leaf `lstatSync` re-check + `renameSync` (cleaning up `.tmp` on failure).

## 3. Parity with `crew-core::flashmob`

`lib/flashmob.js` mirrors `crates/crew-core/src/flashmob.rs` so standalone users get identical JSON plans, error handling, and board serialization without installing the Rust/Tauri Crew application.
