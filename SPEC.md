# CrewFlashMob Specification (`SPEC.md`)

## 1. Coordinator Invariants

1. **Coordinator never writes worker files (`coordinatorDoesTheWork: false`):** The coordinator plans slices, spawns workers, routes verifier findings, and summarizes outcomes.
2. **Disjoint writer ownership:** Every slice must name 1–32 normalized relative repo paths (`<= 200` chars, no leading `/` or `\`, no `:`, no `..`, no glob `*`/`?`, no control characters). Any two write-enabled slices whose paths are equal or ancestor/descendant (ASCII case-insensitive) fail closed with `Overlap`.
3. **Bounded fan-out:** A flashmob has 1–8 slices. Reserved handles (`all`, `coordinator`, `monitor`, `verifier`, `verifier-*`, and checker handles/prefixes) fail closed with `ReservedHandle`.
4. **Read-only lanes stay read-only:** `value`, `audit`, and `policy` lanes (and `review`/`audit`/`value` session roles) force `writes: false` and record `writesForcedOff: true` if `writes: true` was requested.
5. **Grouped verifiers:** Every producing slice receives its persona's dedicated read-only checker, grouped 1 verifier per 4 slices of the same checker handle (loading the real installed checker `skill`).
6. **Ephemeral session personas:** Only minted when no official lane fits (`version: "0.0.0-session"`, `ephemeral: true`, `basis` must be one of the 12 worker personas — never `headhoncho`). Never written to any persona repo or registry.
7. **Working-copy isolation:** `separateWorkingCopies` is `true` whenever `> 1` slice has `writes: true`.
8. **Host spawn rules:** On `host: "antigravity"`, writers map to `spawn: "self"` and readers/verifiers map to `spawn: "research"` (never `define_subagent` or custom plugin agents). On `host: "codex"`, writers map to `spawn: "worker"` and readers/verifiers map to `spawn: "explorer"` (lighter subagent model, low reasoning effort). On `host: "grok"`, writers map to `spawn: "general-purpose"` and read-only workers/verifiers map to `spawn: "explore"` (read-only, no shell, no edits; `max_depth = 1`, `max_concurrent <= 4`).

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
- All CLI board writes validate the symlink chain (`lstatSync`) and swap atomically via temp file + `renameSync`.

## 3. Parity with `crew-core::flashmob`

`lib/flashmob.js` mirrors `crates/crew-core/src/flashmob.rs` so standalone users get identical JSON plans, error handling, and board serialization without installing the Rust/Tauri Crew application.
