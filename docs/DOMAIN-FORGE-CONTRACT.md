---
type: reference
title: Dynamic Domain Expert Forge, Editable Markdown Persona & Privacy-First Feedback Contract
created: 2026-12-21
tags:
  - contract
  - domain-forge
  - personas
  - privacy-first-telemetry
related:
  - '[[AGENT-FORGE-AND-TEAMS]]'
  - '[[LIMITS-AND-CAPS]]'
  - '[[BRAINSTORM-MICROSPARK-CONTRACT]]'
---

# Dynamic Domain Expert Forge & Privacy-First Feedback — Canonical Architecture Contract

> **Looking for the practical walkthrough?** See [`docs/AGENT-FORGE-AND-TEAMS.md`](AGENT-FORGE-AND-TEAMS.md) for plain-English guidance on when and how to use Agent Forge, individual custom agents (`crew-flashmob agent create|keep|tweak|rename|evolve`), saved reusable teams (`crew-flashmob team`, `--team <id>`), and the interactive CLI menu (`crew-flashmob menu`, `/crew-teams`).

This specification is the single source of truth for CrewFlashMob's **Dynamic Domain Expert Forge**, **Editable Single-File Markdown Persona Schema (`crew.agent.v1`)**, **Smart Archetype Verifier Pairing**, **3-Tier Overlay Registry**, **Full Crew Subsystem Integration**, and **Privacy-First Demand Telemetry & Voluntary Nominations**.

All implementations across `lib/domain-forge.js`, `lib/community-feedback.js`, `lib/flashmob.js`, `lib/prompt-compiler.js`, `lib/roster.js`, `lib/lessons-store.js`, `lib/user-style.js`, `lib/brainstorm.js`, `lib/policy-router.js`, `lib/model-profiles.js`, `lib/hq-telemetry.js`, `lib/hq-dashboard.js`, `lib/hq-server.js`, `bin/crew-flashmob.js`, and `skills/*/SKILL.md` MUST adhere to this contract with zero drift, zero external npm dependencies (Node `>= 18` stdlib only), strictly \(O(N)\) linear parsing, and fail-closed `lib/fs-safe.js` I/O.

---

## 1. Tier-1 Succinct Topic-Check Contract (`crew.topic-check.v1`)

When a task spans domains outside (or only partially covered by) the 16 built-in tech-startup Crew personas — such as supply chain risk & resilience, enterprise procurement & RFP strategy, 3D hard-surface modeling, clinical biostatistics, or contract review — CrewFlashMob uses an ultra-lean **Tier-1 Succinct Topic-Check** to evaluate roster fit, reuse already-saved domain experts first, and seed minimal forged `.md` personas only when needed.

### 1.1 Bounded Topic-Check Prompt (`buildTopicCheckPrompt`)

- **Hard Axis A Byte Cap:** `MAX_TOPIC_CHECK_PROMPT_BYTES = 4096` (`~250–350` input tokens in typical workspaces).
- **Contents:**
  1. Compact task summary (`prompt`, sanitized single-line/bounded excerpt, zero raw `<!--` / `-->` delimiters).
  2. All **16 built-in Crew handles** with a concise 1-line capability summary (`HeadHoncho`, `RainMaker`, `PropellerHead`, `NeckBeard`, `Hipster`, `EdgeLord`, `InfraSmith`, `StoryTeller`, `CloutChaser`, `UserChamp`, `RedLine`, `MeasureUp`, `PaceMaker`, `DealMaker`, `TinFoil`, `CipherPunk`).
  3. **Discovered saved custom agents** from project `.crew/agents/*.md` and user-global `$CREW_CONFIG_DIR/agents/*.md` (`id`, `handle`, `domain`, `archetype`, `tooling_need`) so saved experts are reused via `keep_existing[]` before forging duplicates.
  4. Strict output schema template (`crew.topic-check.v1`).

### 1.2 Structured Response Schema (`parseTopicCheckResult`)

- `TOPIC_CHECK_SCHEMA = "crew.topic-check.v1"`
- Accepted wire formats: YAML fenced block (` ```yaml ... ``` `), JSON fenced block, raw YAML, or raw JSON, parsed in strictly \(O(N)\) linear time (zero backtracking regular expressions). Both `snake_case` and `camelCase` field aliases normalize to a canonical result object:

```yaml
schema: crew.topic-check.v1
domain: operations.supply-chain-risk
subtopics: [single-source-exposure, lead-time-tails, buffer-stock-reconciliation]
tooling_need: optional
fit: gap
keep_existing: [propellerhead]
forge:
  - id: supply-chain-auditor
    handle: SupplyChainAuditor
    code: SC
    archetype: investigator
    writes: true
    anchor_focus: "Tier-1/Tier-2 supplier concentration, lead-time tail risk, and safety-stock reconciliation"
    skills: []
    tool_gaps: [bom-csv-reconciler]
  - id: continuity-reviewer
    handle: ContinuityReviewer
    code: CR
    archetype: verifier
    writes: false
    anchor_focus: "Independent read-only audit of failover assumptions, SLA recovery windows, and false-positive controls"
```

| Field (Wire / Normalized JS) | Type & Validation Constraint |
| --- | --- |
| `schema` | `"crew.topic-check.v1"` (defaulted/validated fail-closed if another incompatible schema string is supplied). |
| `domain` | Coarse 2-level lowercase slug `<category>.<specialty>` (`^[a-z][a-z0-9-]{0,26}[a-z0-9]\.[a-z0-9][a-z0-9-]{0,32}[a-z0-9]$`, `<category>` `2..28` chars starting `[a-z]`, `<specialty>` `2..34` chars starting `[a-z0-9]`, both ending `[a-z0-9]`, total `5..63 <= 64` chars, zero trailing hyphens; e.g., `operations.supply-chain-risk`, `enterprise.procurement-rfp`, `creative.3d-modeling`). |
| `subtopics` | `string[]` (`0..8` sanitized slugs/short phrases, each `<= 48` chars). |
| `tooling_need` / `toolingNeed` | `"none" \| "optional" \| "required"` (`VALID_TOOLING_NEEDS`). |
| `fit` | `"strong" \| "partial" \| "gap"` (`VALID_ROSTER_FITS`). |
| `keep_existing` / `keepExisting` | `string[]` (`0..12` built-in persona IDs or already-saved custom agent IDs to retain). |
| `forge` | `ForgeSeed[]` (`0..MAX_FORGED_SLICES_PER_PLAN` = `4`): each entry specifies `id`, `handle`, `code`, `archetype`, `writes`, `anchor_focus` (`anchorFocus`), and optional `skills[]`, `tool_gaps[]` (`toolGaps`), `verified_by` (`verifiedBy`), `microspark_lens` (`microsparkLens`). |

> [!IMPORTANT]
> **Explicit Non-Tool Anchoring Principle (`tooling_need === "none"`):** Many high-value domains (enterprise procurement & RFP strategy, M&A memo synthesis, clinical protocol review, regulatory policy interpretation) require **zero specialized CLI tools**. When `tooling_need === "none"`, forged `.md` personas and compiled prompts MUST focus purely on anchoring the LLM in governing frameworks, domain standards, quantitative/qualitative invariants, nuanced context, edge cases, and anti-patterns — **NEVER** inventing fake CLI flags, nonexistent binaries, phantom MCP tools, or irrelevant code-linting gates.

---

## 2. Five Structural Archetypes & Smart Verifier Pairing (`FORGE_ARCHETYPES`)

Every forged persona maps onto one of **five structural archetypes** so it automatically inherits Crew's `pipelinePriority` DAG ordering, read/write boundary enforcement, `user-style` voice defaults, and Brainstorm Wave-1 / Wave-2 guardrails:

| Archetype | Default `priority` | Enforced Priority Bounds (Recommended Band) | `writes_allowed` | Code Writes | `user-style` `writingVoice` | Brainstorm Wave 1 (Divergence) | Brainstorm Wave 2 (`SHARPEN`) | Typical Role |
| --- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| `strategist` | `25` | `20..190` (`20..39`) | `true` (non-code/plan) | `false` | **`true`** | **Allowed** | Allowed | Enterprise procurement strategist, clinical study strategist, domain cutline lead |
| `investigator` | `40` | `20..190` (`35..59`) | `true` | `true` | `false` | **Allowed** | Allowed | Supply chain risk auditor, data anomaly investigator, empirical analyst |
| `producer` | `45` | `20..190` (`35..59`) | `true` | `true` | `false` | **Allowed** | Allowed | Hard-surface 3D artist, shader/pipeline builder, capacity modeler |
| `verifier` | `65` | **`60..190`** (hard floor `>= 60`) | **`false` (READ-ONLY)** | **`false`** | `false` | **FORBIDDEN** | **Allowed** | Continuity reviewer, topology QA, biostats method reviewer |
| `synthesizer` | `80` | `20..190` (`70..140`) | `true` (non-code/memo) | `false` | **`true`** | **Allowed** | Allowed | Executive memo author, regulatory dossier compiler, RFP synthesizer |

### 2.1 Hard Archetype Invariants

1. **Read-Only Verifier Fence:** Any persona with `archetype === "verifier"` MUST enforce `writes_allowed: false` and `priority >= 60`. Attempting to validate, parse, import, or plan a `verifier` with `writes_allowed: true` or `priority < 60` MUST fail closed.
2. **Wave-1 Adversarial Exclusion:** Matching `FORBIDDEN_WAVE1_DIVERGERS` in [[BRAINSTORM-MICROSPARK-CONTRACT]], any forged persona with `archetype === "verifier"` MUST NEVER participate in Brainstorm Wave-1 blind divergence (`allowedInWave1Divergence: false`), and may only run in Wave-2 hard-constraint `SHARPEN`.
3. **Pipeline-Priority Ordering:** Forged `verifier` personas (`priority >= 60`) sort after `strategist` (`25`), `PropellerHead` (`30`), and `investigator`/`producer` (`40..45`), never leading initial decomposition.

### 2.2 Smart Verifier Pairing Policy (`selectVerifierPairing`)

Crew's anti-self-approval invariant (`author !== reviewer`) holds unconditionally for forged specialists while avoiding wasteful agent inflation on lightweight advisory tasks:

1. **Light / Advisory Tier (`pairingMode: "builtin"`):**
   - **Condition:** `tooling_need === "none"` AND `archetype` is `"strategist"` or `"synthesizer"` AND `context.multiArtifact !== true` AND `context.highStakes !== true` AND `context.quantitative !== true` (and no same-domain forged verifier or explicit `verified_by` forged verifier was requested; saved verifiers from unrelated `<category>.<specialty>` domains MUST NEVER block `"builtin"` pairing).
   - **Pairing:** Pair the single forged specialist with built-in **`edgelord-redteam`** (`EdgeLord`) — or built-in **`redline-auditor`** (`RedLine`) when `domain` starts with `legal.`, `compliance.`, `policy.`, `regulatory.`, or `privacy.` — saving an extra forged verifier turn while maintaining independent read-only review.
2. **High-Stakes, Quantitative, or Technical Tier (`pairingMode: "forged-verifier"`):**
   - **Condition:** `archetype` is `"investigator"` or `"producer"`, OR `tooling_need !== "none"` (`"optional"` / `"required"`), OR `context.multiArtifact === true`, `context.highStakes === true`, or `context.quantitative === true`.
   - **Pairing:** Pair the writable forged specialist with an independent read-only forged **`verifier`** (`archetype: "verifier"`, `writes_allowed: false`, `priority >= 60`, `verifier.id !== specialist.id`) in the **same `domain`** — e.g., `SupplyChainAuditor` ↔ `ContinuityReviewer`, `HardSurface3DArtist` ↔ `TopologyQA`. Saved verifiers from unrelated domains MUST NOT be auto-paired across domains unless explicitly named in `verified_by`. When `topicCheck.forge[]` (and same-domain saved custom agents) omits a matching domain verifier for such a specialist, `scaffoldForgedAgentsFromTopicCheck()` deterministically scaffolds its paired domain `verifier` `.md` persona and links `verified_by: <verifier.id>`.

---

## 3. Editable Single-File Markdown Persona Schema (`crew.agent.v1`)

Forged personas are plain, human-editable single-file Markdown documents (`.md`) with deterministic YAML frontmatter and four structured Markdown sections — zero opaque databases or binary blobs.

### 3.1 Canonical Frontmatter & Body Layout

- `FORGED_AGENT_SCHEMA = "crew.agent.v1"`

```markdown
---
schema: crew.agent.v1
id: supply-chain-auditor
handle: SupplyChainAuditor
code: SC
domain: operations.supply-chain-risk
archetype: investigator
priority: 40
writes_allowed: true
verified_by: continuity-reviewer
tooling_need: optional
skills: []
tool_gaps: [bom-csv-reconciler]
disable-model-invocation: true
origin: forged
microspark_lens: "Which hidden Tier-2 supplier dependency or port-congestion tail breaks our recovery window if the primary vendor halts?"
content_hash: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
updated_at_utc: 2026-12-21T00:00:00.000Z
---

# SupplyChainAuditor (operations.supply-chain-risk · investigator)

## Domain Anchor & Frameworks
- Anchor analysis in ISO 28000 supply-chain security, Tier-1/Tier-2 BOM concentration mapping, P95 lead-time variance testing, and regional failover capacity checks.

## Hard Invariants
- Reconcile BOM quantities, safety-stock days of cover, and qualified alternate SKUs before flagging single-source risk.
- Cite exact SKU/supplier IDs, recovery-time impact, and existing contractual buffer clauses before recommending supplier re-qualification.

## Domain Anti-Patterns
- Never rely on nominal mean lead times while ignoring P95 customs/port congestion spikes or seasonal factory shutdown windows.
- Never classify two Tier-1 distributors as independent redundancy without verifying they do not share the same Tier-2 upstream plant.

## Tooling & Fallback Strategy
- Prefer deterministic Node/Python stdlib CSV aggregation or workspace spreadsheet scripts for BOM rollups; never eyeball multi-row inventory sums in prose.
```

### 3.2 Frontmatter Validation Rules (`validateForgedAgentSpec`)

| Key | Requirement |
| --- | --- |
| `schema` | Exact string `"crew.agent.v1"`. |
| `id` | `2..48` chars matching `^[a-z][a-z0-9-]*[a-z0-9]$`; MUST NOT match `RESERVED_HANDLES` (`all`, `coordinator`, `monitor`, `verifier`), `verifier-*`, any built-in `OFFICIAL_HANDLES` key (`headhoncho`..`cipherpunk`, `flashmob`), any built-in `LANE_SPECS` key, or any built-in `CHECKERS` handle/prefix. |
| `handle` | `1..64` chars matching `^[A-Za-z0-9][A-Za-z0-9 ._-]*$` (no double spaces); case-insensitively disjoint from all 16 official built-in Crew handles, `CrewFlashMob`, and reserved handles. |
| `code` | `2..3` uppercase ASCII alphanumeric chars (`^[A-Z0-9]{2,3}$`); MUST NOT collide with built-in 2-letter `ROSTER_DIRECTORY` codes (`HH`, `RM`, `PH`, `NB`, `HP`, `EL`, `TF`, `CP`, `IS`, `RL`, `ST`, `CC`, `UC`, `MU`, `DM`, `PM`, `FM`). Scaffolder auto-disambiguates colliding 2-char codes into 3-char codes. |
| `domain` | 2-level lowercase slug `<category>.<specialty>` (`^[a-z][a-z0-9-]{0,26}[a-z0-9]\.[a-z0-9][a-z0-9-]{0,32}[a-z0-9]$`, total `<= 64` chars, zero leading/trailing hyphens; `<specialty>` may begin with `[a-z0-9]` e.g. `creative.3d-modeling`). |
| `archetype` | One of `VALID_ARCHETYPES`: `strategist`, `investigator`, `producer`, `verifier`, `synthesizer`. |
| `priority` | Integer in `20..190`; when `archetype === "verifier"`, MUST satisfy `priority >= 60`. |
| `writes_allowed` | Boolean; MUST be `false` when `archetype === "verifier"`. |
| `verified_by` | `"none"` when `writes_allowed === false`; non-empty verifier ID/handle (`!== id`) when `writes_allowed === true`. |
| `tooling_need` | One of `VALID_TOOLING_NEEDS`: `none`, `optional`, `required`. |
| `skills` | Array (`0..12`) of validated skill identifiers/relative refs (`<= 80` chars each, zero `..` traversal or control chars). |
| `tool_gaps` | Array (`0..8`) of coarse lowercase slug tags (`^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$`, `2..48` chars, no leading/trailing `-`). |
| `disable-model-invocation` | **MUST be literal boolean `true`**. Missing or `false` fails closed to uphold the Lazy-Loading Hard Release Gate. |
| `origin` | One of `VALID_ORIGINS`: `forged`, `edited`, `promoted`. |
| `microspark_lens` | Single-line first-principles question (`1..240` chars). |
| `content_hash` | Optional `"sha256:<64-hex>"` over canonical normalized spec fields (`schema`, `id`, `handle`, `code`, `domain`, `archetype`, `priority`, `writesAllowed`, `verifiedBy`, `toolingNeed`, `skills`, `toolGaps`, `disableModelInvocation`, `microsparkLens`, `frameworks`, `invariants`, `antiPatterns`, `toolingStrategy` — excluding `origin`, `content_hash`, `updated_at_utc`, and transient `scope`/`path`). |
| `updated_at_utc` | ISO-8601 UTC timestamp string. |

- **Board & Injection Safety:** Raw `<!--` or `-->` HTML comment delimiters, NUL/ASCII control bytes (`<= 0x1F` except `\n`, `\t` in body; `0x7F`), lone UTF-16 surrogates, prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and total file sizes exceeding `MAX_FORGED_AGENT_FILE_BYTES = 16384` MUST be rejected fail-closed.
- **Edit Protection Rule:** An existing `.md` file on disk is considered **user-modified** when EITHER `origin === "edited"` OR its parsed content digest differs from its recorded `content_hash`. `saveForgedAgent()` and `scaffoldForgedAgentsFromTopicCheck()` MUST refuse to overwrite a user-modified file (`code: "EDITED_AGENT_PROTECTED"`) unless `{ force: true }` (`--force`) is explicitly supplied.

---

## 4. 3-Tier Overlay Registry & Lazy-Loading Guarantees

Custom and forged `.md` personas resolve across three deterministic tiers (highest precedence first):

| Precedence | Scope | Directory Path | Lifecycle Purpose |
| ---: | --- | --- | --- |
| **1 (Highest)** | `session` | `<repoRoot>/.crew/flashmob/<slug>/forged/<id>.md` | Ephemeral draft scaffolded for a specific run; editable before wave launch. |
| **2** | `project` | `<repoRoot>/.crew/agents/<id>.md` | Kept team/repository domain specialist (`crew-flashmob agent keep <id> --scope project`). |
| **3 (Lowest)** | `global` | `$CREW_CONFIG_DIR/agents/<id>.md` | Personal cross-repo specialist library (`crew-flashmob agent keep <id> --scope global`). |

- **Filesystem & Symlink Safety:** Every read, directory listing, lock, write, promotion, import, and delete MUST use `lib/fs-safe.js` (`assertNoAncestorSymlinks`, `assertNotSymlinkIfExists`, `readRegularFileBounded`, `writeAtomicNoFollow`, `withExclusiveLock`), creating directories at `0o700` and `.md` files at `0o600`, scanning at most `MAX_CUSTOM_AGENTS_PER_TIER = 128` entries per tier.
- **Zero Eager Mounting (Hard Gate):** Forged `.md` files MUST NEVER be copied into global `<skills>` directories or passed via `--plugin-dir`. Workers and verifiers load their assigned forged `.md` file on demand strictly for their owning slice (`self` for writable slices and `research` for read-only verifiers on Antigravity **1×** billing — never `define_subagent`).

---

## 5. Full Crew Subsystem Integration Contract

| Subsystem Module | Exact Integration Contract |
| --- | --- |
| `lib/flashmob.js` | Accepts forged/custom slice `persona` specs (`<= MAX_FORGED_SLICES_PER_PLAN = 4`) while preserving 100% backward compatibility with built-in `LANE_SPECS` and `ALLOWED_SESSION_KEYS` (`crew-core::flashmob` parity). Enforces `writes: false` on `verifier` archetypes, blocks code-path ownership on `strategist`/`synthesizer` (`nonCodeOnly`), attaches paired read-only verifiers via `selectVerifierPairing()` (`author !== verifier`), maps Antigravity 1× `self`/`research`, and applies lessons, user-style, and Micro-Spark resolvers identically to built-in personas. |
| `lib/prompt-compiler.js` | Exports `compileCustomPersonaPrompt(agentSpec, options)` supporting all 4 `VALID_PROMPT_WEIGHTS` (`ultra-lean`, `lean`, `guided`, `strict`), all 4 `VALID_PROMPT_STYLES`, and all 3 `VALID_BOARD_CEREMONIES`. Emits pure domain-anchoring directives (zero fake CLI gates) when `toolingNeed === "none"`, concise JIT `Read(<skillPath>)` lines when `skills[]` is non-empty, deterministic `sha256`, zero `<!--`/`-->`, `<= MAX_FORGED_DIRECTIVE_BYTES` (`512 B`) ultra-lean summary directive, and `<= 32 KiB` strict prompt cap. |
| `lib/roster.js` | Extends `resolveRosterEntry`, `parseRosterFromBoardText`, `parseRosterFromPlanObject`, and `formatEngagedRoster` with optional `customAgents` / `cwd` discovery so forged handles and 2–3 char HUD codes (`FA`, `GR`) render cleanly in status bars and `board audit` while preserving built-in canonical order and \(O(N)\) scanning. |
| `lib/lessons-store.js` | Accepts validated custom `personaId` slugs and optional `domain` (`<category>.<specialty>`) tags in `normalizeLessonRecord`, `recordLessons`, `extractLessonsFromBoard`, and `buildLessonsBriefDirective` (`<= 512 B`, `0 B` when empty), matching lessons by `personaId` OR `domain`. Powers `proposeAgentEvolutionFromLessons()` for opt-in `--apply` invariant evolution. |
| `lib/user-style.js` | Applies `thinkingStyle` to all forged agents when in scope; automatically opts `strategist` and `synthesizer` forged archetypes into `writingVoice` alongside `COMMS_PERSONAS`; supports per-agent `$CREW_CONFIG_DIR/user-style/<id>.json` overrides via `slugOk()` + `lib/fs-safe.js`. |
| `lib/brainstorm.js` | Allows kept/forged custom agents (via `--custom-agents` or `domain` match) to join Wave-1 divergence, Wave-2 cross-pollination/sharpen, and `--spark` using `microspark_lens`. Strictly excludes `archetype === "verifier"` from Wave-1 blind divergence (Wave-2 `SHARPEN` only). |
| `lib/policy-router.js` | Adds `$0.00` local roster-fit analysis in `routeTaskTopology()`: `rosterFit` (`"strong" \| "partial" \| "gap"`), `matchedCustomAgents[]`, `forgeMode` (`"confirm" \| "auto" \| "off"`, validated against `VALID_FORGE_MODES`), `topicCheckRecommended` (`false` whenever `forgeMode === "off"`), and `topicCheckCommand`, within `<= 8192 B` across `capPolicyRouteOutput()`. |
| `lib/model-profiles.js` & `lib/hq-telemetry.js` | Adds 5 idempotent nullable SQLite `model_runs` columns (`forged_domain`, `forged_archetype`, `forged_tooling_need`, `forged_agent_id`, `forged_tool_gaps`), local lifecycle event log `$CREW_CONFIG_DIR/telemetry/forged-agents-events.jsonl` (`0o600`, `<= 4 MiB`, zero prompts/paths), and `forgedSummary` in `collectCrewHqSnapshot()` + offline Crew HQ dashboard view. |

---

## 6. Privacy-First Demand Telemetry & Feedback Contract

### 6.1 Opt-In Sharing Configuration (`crew.telemetry-sharing.v1`)

- **File:** `$CREW_CONFIG_DIR/telemetry/sharing.json` (`0o600`, exclusive lock + `writeAtomicNoFollow`, `MAX_SHARING_CONFIG_BYTES = 16384`).
- **Default (`OFF`):**
  `{ "schema": "crew.telemetry-sharing.v1", "enabled": false, "endpoint": "https://thecrewis.here/api/crew-signal", "lastSentUtc": null }`
- **Hard Egress Blocks (`isTelemetrySharingBlocked`):** Outbound transmission is unconditionally blocked when `enabled !== true`, `DO_NOT_TRACK=1` (or truthy non-`"0"`), `CREW_TELEMETRY_SHARE=0` (`"false"` / `"off"`), or `enclave === true` (`--enclave`).

### 6.2 Strict Allowlist Signal Payload (`crew.community-signal.v1`)

- `COMMUNITY_SIGNAL_SCHEMA = "crew.community-signal.v1"`
- **Byte Ceiling:** Target `< 1024` UTF-8 bytes; hard cap `MAX_COMMUNITY_SIGNAL_BYTES = 2048` (`2 KiB`).
- **Exact Allowlisted Keys Only (`telemetry share preview` === `telemetry share send`):**
  - `schema`: `"crew.community-signal.v1"`
  - `version`: package semver string (e.g. `"0.9.0"`)
  - `host`: canonical harness ID (`"antigravity" | "claude" | "codex" | ...`)
  - `periodDays`: integer (`1..365`, default `30`)
  - `builtinUsage`: `Record<OfficialPersonaId, number>` (non-negative integer counts only)
  - `forgedDomains`: bounded array of `{ domain, archetype, toolingNeed, runs, kept, edited, reused, toolGaps }` where `domain` is a validated `<category>.<specialty>` slug, `archetype` is in `VALID_ARCHETYPES`, `toolingNeed` is in `VALID_TOOLING_NEEDS`, counts are non-negative integers, and `toolGaps` contains only coarse `^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$` tags (`<= 8`).
- **Zero-PII Guarantee:** Serializer rejects/strips any unknown key, path separator (`/` or `\`), `@` email pattern, token/secret prefix, repo/project name, agent `id`/`handle`, raw user prompt, or custom Markdown prose.

### 6.3 Voluntary Domain Nomination (`feedback nominate <id>`)

- Works locally even when telemetry sharing is **`OFF`** (zero automatic network egress).
- Emits a scrubbed Markdown GitHub Issue/Discussion body + pre-filled `https://github.com/openasocket/CrewFlashMob/issues/new?...` URL summarizing `domain`, `archetype`, `toolingNeed`, observed `toolGaps`, and local reuse count.
- **Template Privacy Default:** Custom persona prose is **omitted by default**. Only when `--include-template` is explicitly passed does the draft attach a redacted `.md` skeleton (scrubbing workstation home paths, repo names, emails, secrets, and numeric financial literals).

---

## 7. Canonical Axis A & Axis B Caps

All Domain Forge and Community Feedback limits strictly separate **Axis A** (LLM stdout / inline prompt budgets) from **Axis B** (on-disk files and directory/plan bounds) per [[LIMITS-AND-CAPS]]:

| Constant | Axis | Exact Value | Canonical Module & Mirror Rule |
| --- | :---: | ---: | --- |
| `MAX_FORGE_OUTPUT_BYTES` | **Axis A** | `8192` (`8 KiB`) | `lib/domain-forge.js`, `lib/community-feedback.js` — hard cap for all `topic-check`, `agent`, `telemetry share`, and `feedback` `--json` CLI stdout payloads. |
| `MAX_TOPIC_CHECK_PROMPT_BYTES` | **Axis A** | `4096` (`4 KiB`) | `lib/domain-forge.js` — hard cap for the succinct Tier-1 topic-check classifier+seed prompt (`~250–350` typical tokens). |
| `MAX_FORGED_DIRECTIVE_BYTES` | **Axis A** | `512` (`512 B`) | `lib/domain-forge.js`, `lib/prompt-compiler.js` — hard cap for ultra-lean forged summary / injected brief directives (`0 B` when inactive; mirrors `MAX_LESSONS_DIRECTIVE_BYTES` & `MAX_MICROSPARK_DIRECTIVE_BYTES`). |
| `MAX_COMMUNITY_SIGNAL_BYTES` | **Axis A** | `2048` (`2 KiB`) | `lib/community-feedback.js` — hard cap (`< 1024 B` target) for `crew.community-signal.v1` JSON payloads and loopback `/api/community-signal-preview`. |
| `MAX_FORGED_AGENT_FILE_BYTES` | **Axis B** | `16384` (`16 KiB`) | `lib/domain-forge.js` — bounded read/write cap for single `.md` persona files (mirrors `MAX_CONFIG_FILE_BYTES`). |
| `MAX_SHARING_CONFIG_BYTES` | **Axis B** | `16384` (`16 KiB`) | `lib/community-feedback.js` — bounded read cap for `$CREW_CONFIG_DIR/telemetry/sharing.json` (mirrors `MAX_CONFIG_FILE_BYTES`). |
| `MAX_FORGED_EVENTS_FILE_BYTES` | **Axis B** | `4194304` (`4 MiB`) | `lib/hq-telemetry.js` — bounded ledger cap for `$CREW_CONFIG_DIR/telemetry/forged-agents-events.jsonl` (mirrors `MAX_LESSONS_FILE_BYTES` / `MAX_BOARD_FILE_BYTES`). |
| `MAX_CUSTOM_AGENTS_PER_TIER` | **Axis B** | `128` | `lib/domain-forge.js` — max `.md` files scanned per registry tier (`session`, `project`, `global`). |
| `MAX_FORGED_SLICES_PER_PLAN` | **Axis B** | `4` | `lib/domain-forge.js`, `lib/flashmob.js` — max forged specialist slices per plan to prevent roster bloat. |
