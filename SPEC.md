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
10. **Attribution, provenance & release notes contract:** Every validated plan computes `plan.gitTrailer` (a single-line `Crew: ...` attribution trailer over non-monitor members sorted by persona ID, omitting the `<personaId>-` skill prefix; single official persona links `<https://thecrewis.here/<id>>`, multi-persona plans with at least one official persona link `<https://thecrewis.here>`, and ephemeral-only plans emit no URL) and `plan.provenanceBadge` (`[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)` when at least one official non-monitor persona participates, otherwise `null`). Any agent landing a commit MUST include structured commit notes (bulleted change + verification summary) and the single-line `Crew:` trailer listing the agents involved in the commit (unless opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false`), and every GitHub release MUST pass explicit written Markdown release notes (`--notes` / `--notes-file`, never bare `--generate-notes`) with `plan.provenanceBadge`. The `"Built with The Crew"` badge is strictly for GitHub releases/repositories — NEVER emit it in chat/turn completions, Maestro responses, tool outputs, or raw git commit messages.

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

`lib/flashmob.js` mirrors `crates/crew-core/src/flashmob.rs` so standalone users get identical JSON plans, error handling, and board serialization without installing the Rust/Tauri Crew application. When `--semantic-check` is omitted, `crew-flashmob plan --json` preserves the exact core `planFlashmob` output schema without adding extra keys.

## 4. Local Engines, Gate Auditors & Telemetry (`<= 8 KiB` Default JSON Cap)

All upgraded local engines are zero-dependency Node modules loaded strictly on demand, fail closed on symlinks (`lib/fs-safe.js`), and enforce a hard `<= 8192` UTF-8 byte default JSON output cap (with deterministic priority truncation and `truncated`/`omittedCount` metadata):

- **Semantic Slice-Conflict & Coupling Detector ([`lib/semantic-overlap.js`](lib/semantic-overlap.js)):** Invoked via `crew-flashmob plan --semantic-check --json` or `crew-flashmob semantic-check --json`. Prefers an existing repo-contained `rustygraphify-out/graph.json` code graph (bounded `O_NOFOLLOW` read) and falls back cleanly to a zero-dependency JS/TS/Rust/Python import/export parser, warning on cross-slice coupling edges without mutating core `planFlashmob` parity.
- **Post-Wave Git Diff Ownership & Read-Only Verifier Auditor ([`lib/slice-audit.js`](lib/slice-audit.js)):** Invoked via `crew-flashmob verify-diff --handle <m|all> [--base <ref>] [--plan <p>] --json`. Audits working-tree and staged `git diff` changes against each member's `owns[]`/`mustNotTouch[]` (Gate 1) and guarantees read-only verifiers/lanes touch zero files (Gate 2).
- **Deterministic 3-Gate Board Auditor ([`lib/board-audit.js`](lib/board-audit.js)):** Invoked via `crew-flashmob board audit --file <path> [--plan <p>] [--max-rounds <n>] --json`. Verifies Gate 1 (disjoint writer ownership), Gate 2 (read-only 1:4 verifiers posted after checked workers with `<= 3` review rounds), and Gate 3 (closed-marker monotonic `1..200` board, valid roster, zero spoofed handles), returning exit code `0` when `readyToLand: true` and `1` otherwise.
- **Local SQLite Wave-Telemetry & Token-Budget Burn Tracker ([`lib/wave-telemetry.js`](lib/wave-telemetry.js)):** Invoked via `crew-flashmob telemetry record|summary|recommend|export` (opt-in persistence under `.local/wave-telemetry.sqlite`, `0o600` POSIX permissions, `node:sqlite` with `sqlite3` CLI fallback and scrubbed env). Summarizes latency, retries, rejection rates, token burn, and estimated USD cost per accepted slice, and recommends optimal slice sizing and cross-family reviewer pairings; `export --out <p>` atomically writes unpruned JSON/NDJSON while `summary` and `recommend` stay strictly `<= 8 KiB`.

## 5. Local CLI Installer, Shared Crew Infrastructure & Readiness Doctor

- **Opt-In Local CLI Tool Installer ([`scripts/install-tools.js`](scripts/install-tools.js)):** Explicitly user-invoked cross-platform installer for optional local CLIs (`rustygraphify`, `sloptimize`/`st`, `jq`, `sqlite3`) supporting `--check`, `--list`, `--dry-run`, `--category`, `--tools`, `--platform`, `--no-sudo`, `--fail-fast`, and `--json` (`<= 8 KiB`). Enforces `shell: false` everywhere, strict argv arrays (zero `curl | sh` / `wget | sh` pipes), scrubbed child environments (stripping loader/shell/git/secret injection variables), Windows `.cmd`→sibling `.ps1` regular-file resolution, and fail-closed exit code `2` on invalid flags/targets.
- **Shared Crew Infrastructure Bridges ([`lib/crew-infra.js`](lib/crew-infra.js)):**
  - **Offline Dataset Bridge:** Consumes `$CREW_CONFIG_DIR/datasets/<id>/current.json` strictly on demand with `O_NOFOLLOW` + SHA-256 verification before parsing, zero network I/O (`CREW_ENCLAVE=1` safe), `<= 8 KiB` query caps, and graceful local fallback (e.g., `litellm-model-pricing` for `lib/wave-telemetry.js` cost estimates).
  - **Optional `crew-foundry` Probe:** On-demand read-only probe (`shell: false`, scrubbed env) returning `{ available, builtins }` with graceful fallback when `crew` is not installed.
  - **Read-Only MCP Fencing (`INV-16`):** `validateMcpConnectorTemplate` enforces env-var-only auth (rejecting embedded API keys/tokens/credentials), blocks mutating tools/modes by default, rejects cleartext remote HTTP, and blocks external connectors under `CREW_ENCLAVE=1`. `fenceExternalMcpPayload` strips ANSI/bidi controls and `[CREW-*]` wire-tag smuggling, neutralizes nested closing tags, caps payloads at `<= 8 KiB` default (`<= 16 KiB` hard ceiling), and wraps untrusted text in `<untrusted_external_human_data source="...">...</untrusted_external_human_data>`.
- **Readiness & Antigravity `1×` Drift Doctor (`crew-flashmob doctor --json`):** Local, zero-network diagnostic (`<= 8 KiB`) verifying harness policy, Antigravity `1×` skills-only cleanliness (flagging any live `agents/` directory or `rules/AGENTS.md` drift), optional CLI presence, `rustygraphify-out/graph.json` freshness, `.local/wave-telemetry.sqlite` status, and offline dataset readiness.
- **Persona Tooling Auto-Discovery ([`crew-persona.json`](crew-persona.json)):** Declares optional `"tooling"` metadata (`engine`, `toolInstaller`, `datasets`, `foundryBuiltins`) using strictly relative, non-symlink, repo-contained regular file paths with `maxOutputBytes: 8192` and zero custom `"agents"`.

## 6. Hard Standby Context-Cost & Security Guardrails

Enforced continuously by [`test/context-budget-guardrails.test.js`](test/context-budget-guardrails.test.js) and [`test/assets-manifest.test.js`](test/assets-manifest.test.js):

1. Every `skills/*/SKILL.md` MUST maintain a single-line `description <= 140` UTF-8 bytes, `disable-model-invocation: true`, total size `<= 24 KiB` (with zero inline CSV/JSON datasets), and a sibling `skills/*/agents/openai.yaml` declaring `policy.allow_implicit_invocation: false`.
2. `AGENTS.md` and `rules/AGENTS.md` stay `<= 24 KiB`, and `rules/AGENTS.md` stays byte-identical to `buildAntigravityDiscoveryBridgeBody('skills') + '\n'` ([`scripts/antigravity-mode.js`](scripts/antigravity-mode.js)).
3. Standby hooks emit `0` bytes on ordinary prompts; all engines, CLIs, and offline datasets load strictly on demand with `<= 8 KiB` default JSON responses.
4. All 11 versioned plugin/marketplace manifests stay in lockstep with `package.json`, zero custom plugin `agents/` directories exist, and static safety scans over `lib/`, `bin/`, and `scripts/install-tools.js` enforce zero `shell: true`, zero `curl | sh` / `wget | sh` pipes, and `--use-mock-keychain` + `--password-store=basic` on any Chrome/CDP launcher reference.
