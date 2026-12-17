---
type: reference
title: First-Principles Brainstorm & Micro-Spark Cross-Repo Compatibility Contract
created: 2026-12-17
tags:
  - contract
  - brainstorm
  - microspark
  - cross-repo-parity
related:
  - '[[LIMITS-AND-CAPS]]'
---

# First-Principles Brainstorm & Micro-Spark — Zero-Drift Cross-Repo Contract

This specification is the single source of truth for **First-Principles Brainstorm** (`/crew-brainstorm`, `crew-flashmob brainstorm`) and **Embedded Micro-Spark** (`crew-flashmob microspark`, `--spark`) across:

- **`CrewFlashMob` (Node `>= 18` stdlib, zero external dependencies):** `lib/brainstorm.js`, `lib/policy-router.js`, `lib/funnel-audit.js`, `lib/wave-driver.js`, `lib/flashmob.js`, `lib/model-profiles.js`, `lib/hq-telemetry.js`, `lib/roster.js`, `bin/crew-flashmob.js`, and `skills/crew-brainstorm/SKILL.md`.
- **`Crew` Desktop (`crates/crew-core` Rust + Tauri v2 + React/TypeScript UI):** `crates/crew-core/src/microspark.rs`, `crates/crew-core/src/brainstorm.rs`, `crates/crew-core/src/bindings.rs`, `crates/crew-tauri/src/brainstorm_commands.rs`, `src/stores/brainstormStore.ts`, and `src/components/brainstorm/`.

Both repositories MUST implement every schema string, enum variant, precedence rule, structured board prefix, byte cap (see [[LIMITS-AND-CAPS]]), and 16-persona lens table below with **zero drift**.

---

## 1. Portable Config File (`$CREW_CONFIG_DIR/microspark.json`)

Both `CrewFlashMob` and `Crew` Desktop share one portable user configuration file so toggling Micro-Spark globally or per persona in the CLI immediately reflects in Crew Desktop (and vice versa).

### 1.1 Path Resolution & Filesystem Safety

- **Directory resolution (`resolveCrewConfigDir` in `lib/fs-safe.js`, identical across macOS, Linux, and Windows):**
  1. `$CREW_CONFIG_DIR` when non-empty (trimmed).
  2. `path.join($XDG_CONFIG_HOME, "crew")` when `$XDG_CONFIG_HOME` is non-empty (trimmed).
  3. `path.join(homeDir, ".config", "crew")` where `homeDir` resolves `HOME` → `USERPROFILE` → OS home directory (`~/.config/crew` on POSIX/macOS and `%USERPROFILE%\.config\crew` on Windows — NEVER `%APPDATA%\crew` or `~/Library/Application Support/crew` via `dirs::config_dir()`).
- **File & lock paths:** `<cfgDir>/microspark.json` serialized via exclusive lockfile `<cfgDir>/microspark.json.lock` (`withExclusiveLock`).
- **Permissions & symlink fail-closed invariants:**
  - Parent directory `<cfgDir>` created with mode `0o700`.
  - Target file written atomically (`writeAtomicNoFollow` / `atomic_write_bytes`) with mode `0o600` and `O_NOFOLLOW`.
  - Reads and writes MUST reject symlinks on `microspark.json` (`assertNotSymlinkIfExists`) and on every ancestor directory (`assertNoAncestorSymlinks`), and bound disk reads to `MAX_MICROSPARK_CONFIG_BYTES = 16384` (`16 KiB`).

### 1.2 Wire Schema (`crew.microspark.v1`)

- `MICROSPARK_CONFIG_SCHEMA = "crew.microspark.v1"`
- `MICROSPARK_CONFIG_VERSION = 1`

```json
{
  "schema": "crew.microspark.v1",
  "schemaVersion": 1,
  "enabled": true,
  "defaultMode": "auto",
  "standaloneEnabled": true,
  "defaultLensMode": "balanced",
  "personas": {
    "edgelord": false,
    "rainmaker": true
  },
  "updatedAtUtc": "2026-12-17T00:00:00.000Z"
}
```

| Field | Type | Default (`DEFAULT_MICROSPARK_CONFIG`) | Normalization Rule |
| --- | --- | --- | --- |
| `schema` | `"crew.microspark.v1"` | `"crew.microspark.v1"` | Always emitted verbatim. |
| `schemaVersion` | `1` | `1` | Integer version `1`. |
| `enabled` | `boolean` | `true` | Master toggle for Micro-Spark across Crew waves and standalone personas. |
| `defaultMode` | `"auto" \| "on" \| "off"` | `"auto"` | Lowercased; falls back to `"auto"` if invalid/missing. |
| `standaloneEnabled` | `boolean` | `true` | Controls standalone single-persona Micro-Spark directives (`/<role>`). |
| `defaultLensMode` | `"balanced" \| "refine" \| "first-principles"` | `"balanced"` | Lowercased; falls back to `"balanced"` if invalid/missing. |
| `personas` | `Record<PersonaId, boolean>` | `{}` | Keys normalized via `normalizePersonaId()`; unknown keys or non-booleans dropped. |
| `updatedAtUtc` | `string` (ISO-8601 UTC, optional) | _omitted until saved_ | Set on `saveMicroSparkConfig` / `resetMicroSparkConfig`; omitted when absent. |

> [!IMPORTANT]
> **Canonical `defaultLensMode` Lock:** `DEFAULT_MICROSPARK_CONFIG.defaultLensMode` is canonically locked to `"balanced"` across both `CrewFlashMob` (`lib/brainstorm.js`) and `Crew` Desktop (`crates/crew-core/src/microspark.rs`). Both repos MUST return `"balanced"` when `microspark.json` is absent or omits `defaultLensMode`.

---

## 2. Precedence Ladder & Effective Activation Semantics

Configuration resolves strictly from **highest priority (1) to lowest priority (5)** without mutating `microspark.json` on disk during runtime reads:

1. **Native Bare Harness Hard Floor (Highest Priority):**
   - Native bare runs (`isNativeBare === true` / `is_native_bare == true` / Crew Desktop `FlashmobTopology::SingleFreehand` native bare execution) MUST ALWAYS force `off` (`active: false`, `mode: "off"`, `directiveBytes: 0`, `estimatedTokens: 0`, directive `""` = `0 B`), even if `CREW_MICROSPARK=on`.
   - Inside `evaluateMicroSparkDecision()` under `"auto"` mode, `topology !== "single-freehand"` guards **Priority 5** (`pre_pr_review` / `pre_test_design` on `hasTrustBoundary || hasConcurrencySignal || hasComplianceSignal`); Priorities **2** (`isRepairWave || retryAttempt >= 2`), **3** (`(topology === "funnel" || taskType === "audit") && ...`), **4** (`topology === "crew-rainmaker-gated" || hasScopeTrapSignal`), and **6** (`EXPLICIT_SPARK_PROMPT_RE`) evaluate in the exact ladder order of Section 5.1.
2. **Explicit CLI / Per-Effort / UI Override (`--spark <auto|on|off>` / `sparkFlag` / `sparkMode`):**
   - `"off"` unconditionally disables Micro-Spark (`active: false`, `mode: "off"`, `0 B`).
   - `"on"` forces Micro-Spark evaluation on for the invocation even if global `enabled === false` (while still honoring explicit per-persona `personas[id] === false`; see below).
   - `"auto"` evaluates deterministic high-leverage trigger seams even if global `enabled === false` or `CREW_MICROSPARK=off` (while still honoring explicit per-persona `personas[id] === false` and standalone `standaloneEnabled === false`).
   - Invalid `--spark` values on CLI entrypoints MUST fail closed (non-zero exit code).
3. **Runtime Environment Variables (`CREW_MICROSPARK`, `CREW_MICROSPARK_STANDALONE`):**
   - `CREW_MICROSPARK` (trimmed, lowercased):
     - `"0" | "off" | "false"` → `enabled = false`, `defaultMode = "off"`, `envOverride = "off"`
     - `"1" | "on" | "true"` → `enabled = true`, `defaultMode = "on"`, `envOverride = "on"`
     - `"auto"` → `enabled = true`, `defaultMode = "auto"`, `envOverride = "auto"`
     - Any other/empty value → `envOverride = null` (no override).
   - `CREW_MICROSPARK_STANDALONE` (`parseBoolEnv`):
     - `"0" | "false" | "off" | "no"` → `standaloneEnabled = false`
     - `"1" | "true" | "on" | "yes"` → `standaloneEnabled = true`
4. **Persisted Disk Config (`$CREW_CONFIG_DIR/microspark.json`):**
   - Supplies `enabled`, `defaultMode`, `standaloneEnabled`, `defaultLensMode`, and per-persona `personas[personaId]` overrides.
5. **Built-In Defaults (`DEFAULT_MICROSPARK_CONFIG`):**
   - `{ schema: "crew.microspark.v1", schemaVersion: 1, enabled: true, defaultMode: "auto", standaloneEnabled: true, defaultLensMode: "balanced", personas: {} }`.

### 2.1 Per-Persona Resolution (`isMicroSparkEnabledForPersona`)

Given normalized `id = normalizePersonaId(personaId)`, optional `sparkFlag` (`"auto" | "on" | "off" | null`), `standalone` (`boolean`), `isNativeBare` (`boolean`), and effective config `cfg`:

1. If `isNativeBare === true`, return `false`.
2. If `sparkFlag === "off"`, return `false`.
3. If `id` is not an own key of `PERSONA_MICROSPARK_LENSES`, return `false`.
4. Let `hasPersonaOverride = Object.prototype.hasOwnProperty.call(cfg.personas, id) && typeof cfg.personas[id] === "boolean"`.
5. If `hasPersonaOverride && cfg.personas[id] === false`, return `false` (an explicit per-persona `false` in `microspark.json` stays muted across default, `"auto"`, and `"on"` until re-enabled for that persona).
6. If `sparkFlag === "on"`, return `true`.
7. If `!cfg.enabled && sparkFlag !== "auto"`, return `false`.
8. If `standalone && !cfg.standaloneEnabled`, return `false`.
9. If `hasPersonaOverride`, return `cfg.personas[id]`.
10. Return `true`.

---

## 3. Canonical Schemas, Enums, Guardrails & 16 Persona Lenses

### 3.1 Canonical Schema Identifiers & Enums

| Constant | Exact Wire Values |
| --- | --- |
| `MICROSPARK_CONFIG_SCHEMA` | `"crew.microspark.v1"` |
| `MICROSPARK_CONFIG_VERSION` | `1` |
| `BRAINSTORM_SESSION_SCHEMA` | `"crew.brainstorm.v1"` |
| `VALID_SPARK_MODES` | `["auto", "on", "off"]` |
| `VALID_LENS_MODES` | `["balanced", "refine", "first-principles"]` |
| `VALID_BRAINSTORM_DEPTHS` | `["fast", "standard", "deep"]` |
| `VALID_IDEA_KINDS` | `["addition", "modification", "first_principles", "adjacent", "inversion"]` |
| `VALID_SPARK_CONTEXTS` | `["general", "audit", "testing", "architecture", "repair", "pr-review", "standalone"]` |
| `FORBIDDEN_WAVE1_DIVERGERS` | `["edgelord", "tinfoil", "redline", "cipherpunk"]` |

### 3.2 Structural Guardrails (Hard Invariants)

1. **Wave 1 Adversarial Exclusion (`FORBIDDEN_WAVE1_DIVERGERS`):** `edgelord`, `tinfoil`, `redline`, and `cipherpunk` MUST NEVER lead or appear in Brainstorm Wave 1 (`blind_divergence`), even when explicitly passed in `--personas`. They may only participate in Wave 2 (`cross_pollination_and_sharpen`) as `kind: "sharpener"` checking ideas strictly against Hard Constraints (`HC1..HC5`) when `withCritique === true`.
2. **Canonical `pipelinePriority` Ordering:** Both Wave 1 and Wave 2 persona lists, Micro-Spark `recommendedLenses`, and promoted `FlashmobRequest` slices (`value` RainMaker `20` → `decompose` PropellerHead `30` → builders `40+`) MUST sort ascending by `FLASHMOB_PIPELINE_PRIORITY`.
3. **Read-Only Brainstorm Enforcement (`writes: false`):** `planBrainstorm`, `planMicroSpark`, `deepenBrainstorm`, and every emitted wave member MUST enforce `writes: false`. `promoteBrainstormToPlanRequest` MUST also emit `writes: false` on all promoted slices until concrete repository `owns[]` paths are assigned by the coordinator/user.
4. **Zero Numeric Readiness Scores (`scoringDisabled: true`):** `planBrainstorm` sessions MUST emit `scoringDisabled: true` (omitting `readinessScore`), and `synthesizeBrainstorm` payloads MUST emit both `scoringDisabled: true` and `readinessScore: null` (`None` serialized as `null` in Rust synthesis DTOs). Brainstorm outputs MUST NEVER emit numeric readiness scores (`100/100`), percentage grades, or pass/fail verdicts.
5. **Roster Alias Parity (`lib/roster.js`):** Both `crew-brainstorm` and `brainstorm` resolve to coordinator persona `flashmob` (`code: "FM"`, `handle: "CrewFlashMob"`).

### 3.3 All 16 Official Persona Lenses (`PERSONA_MICROSPARK_LENSES`)

`ALL_PERSONA_IDS` contains all 16 official Crew personas below (sorted by `pipelinePriority` during wave/lens selection):

| `id` | `handle` | `skill` | Priority | Wave 1 | Wave 2 | `lens` & `firstPrinciplesQuestion` |
| --- | --- | --- | ---: | :---: | :---: | --- |
| `headhoncho` | `HeadHoncho` | `headhoncho` | `10` | `false` | `true` | Cross-cutting synthesis, decision framing, and goal alignment — _"What is the single irreducible outcome we actually need, stripped of inherited process?"_ (`["ambiguous multi-goal request", "conflicting trade-offs", "stalled plan"]`) |
| `rainmaker` | `RainMaker` | `rainmaker` | `20` | `true` | `true` | Value, incentives, business model, and highest-leverage scope cuts — _"What is the true unit of user/economic value, and what middleman or feature disappears if we deliver it directly?"_ (`["feature ideation", "pricing/packaging", "MVP scope cutline", "prioritization"]`) |
| `propellerhead` | `PropellerHead` | `propellerhead` | `30` | `true` | `true` | System mechanisms, invariants, state boundaries, and structural simplifications — _"What is the minimal physical/computational loop, and which entire layer disappears if we invert assumption A#?"_ (`["architecture design", "cross-subsystem audit", "state-machine edge cases", "refactor"]`) |
| `neckbeard` | `NeckBeard` | `neckbeard` | `40` | `true` | `true` | Implementation mechanics, failure paths, determinism, and test invariants — _"Which hidden code assumption fails under partial failure, replay, concurrency, or empty input?"_ (`["negative-control tests", "stalled bugfix retry", "concurrency/parsing edge cases"]`) |
| `hipster` | `Hipster` | `hipster` | `50` | `true` | `true` | Human attention, workflow friction, mental models, and zero-UI alternatives — _"What friction are we treating as inevitable, and what if the user never had to open a screen or configure this?"_ (`["UX/workflow ideation", "onboarding friction", "UI interaction design"]`) |
| `edgelord` | `EdgeLord` | `edgelord-redteam` | `60` | `false` | `true` | Hard-constraint stress-testing, boundary abuse, and failure inversion — _"Against HARD constraints only (never soft conventions), what fails first under hostile or degenerate input and how do we tweak it?"_ (`["adversarial test design", "Wave 2 hard-constraint sharpen", "repair-wave root-cause inversion"]`) |
| `infrasmith` | `InfraSmith` | `infrasmith` | `70` | `true` | `true` | Operational topology, cost/latency envelopes, and zero-ops simplifications — _"What operational moving part (queue, cron, daemon, cache) can be eliminated or made stateless from first principles?"_ (`["infra/deploy design", "scaling/latency bottlenecks", "CI reliability"]`) |
| `storyteller` | `StoryTeller` | `storyteller` | `80` | `true` | `true` | Narrative clarity, positioning, onboarding copy, and mental-model framing — _"How would a user explain this value to a peer in one honest sentence without jargon?"_ (`["product positioning", "docs/API ergonomics", "launch messaging"]`) |
| `cloutchaser` | `CloutChaser` | `cloutchaser` | `90` | `true` | `false` | Distribution loops, shareable artifacts, and organic adoption hooks — _"What natural byproduct of using this feature makes the next user discover or adopt it with zero marketing spend?"_ (`["growth/distribution ideation", "viral/artifact loops", "adoption bottlenecks"]`) |
| `userchamp` | `UserChamp` | `userchamp` | `100` | `true` | `true` | Real-world user workflow pain, support traps, and trust recovery — _"Where in a messy real workday does this actually happen, and what makes a user abandon or distrust it?"_ (`["support/workflow analysis", "user-facing error recovery", "feature ideation"]`) |
| `redline` | `RedLine` | `redline-review` | `110` | `false` | `true` | Hard legal, privacy, licensing, and policy boundary sharpening — _"Which hard legal/privacy/data-minimization constraint turns into a competitive trust advantage if designed in from day one?"_ (`["privacy/compliance design", "Wave 2 hard-constraint sharpen", "data handling review"]`) |
| `measureup` | `MeasureUp` | `measureup` | `120` | `true` | `true` | Leading indicators, falsifiable experiments, and instrumented feedback loops — _"What is the cheapest 1-day falsifiable experiment or leading metric that proves whether this idea actually works?"_ (`["experiment design", "telemetry/KPI framing", "A/B hypothesis testing"]`) |
| `pacemaker` | `PaceMaker` | `pacemaker` | `125` | `true` | `true` | Sequencing, smallest shippable slice, and dependency removal — _"What is the 20% slice that unlocks 80% of learning this week while keeping all reversible doors open?"_ (`["roadmap sequencing", "de-risking large launches", "slice ordering"]`) |
| `dealmaker` | `DealMaker` | `dealmaker` | `130` | `true` | `false` | Buyer objections, enterprise adoption blockers, and packaging clarity — _"What stops a real buyer or champion from saying yes in 5 minutes, and what small modification removes that objection?"_ (`["B2B/enterprise packaging", "buyer objection discovery", "commercial positioning"]`) |
| `tinfoil` | `TinFoil` | `tinfoil-audit` | `200` | `false` | `true` | Trust boundaries, attacker incentives, and zero-trust structural simplification — _"What trust assumption can we eliminate structurally so an entire class of attacks becomes impossible?"_ (`["threat-model hypotheses", "audit Stage 1->2 spark", "trust-boundary design"]`) |
| `cipherpunk` | `CipherPunk` | `cipherpunk-audit` | `210` | `false` | `true` | Cryptographic agility, verifiable provenance, and post-quantum resilience — _"Where are we relying on implicit trust instead of verifiable, algorithm-agile cryptographic envelopes?"_ (`["crypto boundary review", "attestation/signing design", "PQC migration options"]`) |

---

## 4. Structured Board Markers & O(N) Linear Parser Contract

All Brainstorm and Micro-Spark board records use deterministic single-line pipe-delimited markers (`PREFIX | key=value | ...`) parsed with **strictly \(O(N)\) linear string scanning** (zero backtracking regular expressions).

### 4.1 Canonical Wire Templates

- **`IDEA_FORMAT_TEMPLATE`:**
  `IDEA | id=IDEA-## | kind=addition|modification|first_principles|adjacent|inversion | breaks=A#|none | title=<short> | pitch=<concise> | upside=<value> | effort=low|med|high`
- **`QUESTION_FORMAT_TEMPLATE`:**
  `QUESTION | id=Q-## | assumption=A#|none | title=<blind spot> | why_it_matters=<impact>`
- **`BUILD_ON_FORMAT_TEMPLATE`:**
  `BUILD_ON | target=IDEA-##[,IDEA-##] | kind=remix|extend|simplify|twist | pitch=<combined upgrade>`
- **`SHARPEN_FORMAT_TEMPLATE`:**
  `SHARPEN | target=IDEA-## | hard_constraint=<HC#> | blindspot=<risk> | tweak=<concrete fix>`
- **`SPARK_HYPOTHESIS_FORMAT_TEMPLATE`:**
  `SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target=<module/contract> | hypothesis=<assumption-breaking check or idea> | check=<how to verify>`

### 4.2 \(O(N)\) Parsing, Sanitization & Synthesis Clustering Rules

1. **Line scan (`parseStructuredPipeLine`):** Trim line; compare leading `prefix.length` characters case-insensitively to `IDEA`, `QUESTION`, `BUILD_ON`, `SHARPEN`, or `SPARK_HYPOTHESIS`; advance across spaces/tabs (`' '` or `'\t'`); require `'|'`; split remaining text on `'|'`; split each segment at its first `'='` (`eq > 0`); lowercase key and replace `'-'` with `'_'`; trim value; ignore empty keys or values.
2. **Control-character sanitization (`sanitizeInline`):** Replace ASCII control bytes (`<= 0x1F` and `0x7F`) with spaces, collapse runs of whitespace to a single `' '`, and bound field lengths cleanly (`...` suffix when clipped).
3. **Idea cap & ID collision resolution:** Stop collecting `IDEA` items once `ideas.length >= MAX_BRAINSTORM_IDEAS` (`1000`). During `synthesizeBrainstorm` (which skips post `#1` and `from === "coordinator"`), reassign any duplicate/missing `IDEA-##` IDs sequentially (`IDEA-01`, `IDEA-02`, ...).
4. **Resonance & deterministic ranking:** Attach matching `BUILD_ON` (`targets` CSV) and `SHARPEN` (`target`) entries to each `IDEA`, incrementing `resonanceCount` by `1` per match. Sort `rankedIdeas` by:
   `b.resonanceCount - a.resonanceCount`, then `b.breaksAssumptions.length - a.breaksAssumptions.length`, then `a.id.localeCompare(b.id)`.
5. **Four canonical synthesis buckets (`synthesis.buckets`):**
   - `firstPrinciplesReframes`: `kind === "first_principles" || kind === "inversion" || breaksAssumptions.length > 0`
   - `directModifications`: remaining ideas with `kind === "modification"`
   - `adjacentOpportunities`: remaining ideas with `kind === "adjacent"`
   - `highLeverageAdditions`: all remaining ideas (default `kind === "addition"`).

---

## 5. CLI Subcommands, Seam Triggers & JSON / SQLite Contracts

### 5.1 Deterministic Trigger Seams (`evaluateMicroSparkDecision`)

When effective mode is `"auto"`, Micro-Spark triggers ONLY on high-leverage seams and returns `active: false` (`0 B` / `0` tokens) everywhere else. Note on `estimatedTokens` representations:

- **Standalone 1-shot sub-pass estimator (`evaluateMicroSparkDecision()` & `planMicroSpark()`):** returns `estimatedTokens: active ? enabledLenses.length * 3500 : 0` (modeling full 1-shot sub-agent passes across active lenses).
- **Inline router directive overhead (`routeTaskTopology()` / `crew-flashmob route --json`):** computes `directiveBytes` (`<= 512`, `0` when inactive) for the active inline Micro-Spark brief directive and sets `microSpark.estimatedTokens = directiveBytes > 0 ? Math.ceil(directiveBytes / 4) : 0`.

| Priority | Seam Condition | `triggerStage` | Candidate Lenses (filtered by `microspark.json` & sorted by `pipelinePriority`) |
| ---: | --- | --- | --- |
| 1 | `effectiveMode === "on"` | `dispatch_repair` / `stage1_to_stage2` / `post_rainmaker_cutline` / `pre_execution` | `["propellerhead", "edgelord"]` (repair), `["rainmaker", "propellerhead"]` (`crew-rainmaker-gated`), else `["propellerhead", "neckbeard"]` |
| 2 | `isRepairWave \|\| retryAttempt >= 2` | `"dispatch_repair"` | `["propellerhead", "edgelord"]` |
| 3 | `(topology === "funnel" \|\| taskType === "audit") && (crossSubsystemEdges > 0 \|\| assumptionPairs > 0 \|\| hasTrustBoundary)` | `"stage1_to_stage2"` | `["propellerhead", "rainmaker", "tinfoil"]` |
| 4 | `topology === "crew-rainmaker-gated" \|\| hasScopeTrapSignal` | `"post_rainmaker_cutline"` | `["rainmaker", "propellerhead"]` |
| 5 | `topology !== "single-freehand" && (hasTrustBoundary \|\| hasConcurrencySignal \|\| hasComplianceSignal)` | `"pre_pr_review"` (`pr-review`) or `"pre_test_design"` | `["propellerhead", "neckbeard", "edgelord"]` |
| 6 | `EXPLICIT_SPARK_PROMPT_RE.test(prompt)` | `"pre_execution"` | `["rainmaker", "propellerhead"]` |
| — | Otherwise (trivial single-pass task or all candidate lenses disabled) | `null` (`active: false`) | `[]` (`0 B`, `0` tokens) |

### 5.2 CLI Subcommands & `--spark` Flag Surfaces

- **Standalone Brainstorm (`crew-flashmob brainstorm <subcommand>`):**
  - `brainstorm plan --prompt <text> [--name <slug>] [--host <id>] [--mode balanced|refine|first-principles] [--depth fast|standard|deep] [--fast] [--with-critique] [--personas <csv>] [--constraints <csv>] [--assumptions <csv>] [--target <dir>] [--write-artifacts] [--cwd <d>] [--json]`
    - Persists `.crew/brainstorm/<slug>/session.json` and `.crew/brainstorm/<slug>/board.md` (`0o600`, `O_NOFOLLOW`, workspace-contained) when `--write-artifacts` is set.
  - `brainstorm synthesize [--name <slug>] [--board <path>] [--session <path>] [--out <path>] [--cwd <d>] [--json]`
  - `brainstorm deepen --name <slug> [--picks IDEA-01,IDEA-02] [--steer <text>] [--host <id>] [--cwd <d>] [--json]`
  - `brainstorm promote --name <slug> [--picks IDEA-01] [--host <id>] [--owns <csv>] [--cwd <d>] [--json]`
- **Micro-Spark Control Plane (`crew-flashmob microspark <subcommand>`):**
  - `microspark status [--json]` → `summarizeMicroSparkStatus()`
  - `microspark enable [--persona <id|csv>] [--mode auto|on|off] [--lens-mode balanced|refine|first-principles] [--standalone|--no-standalone] [--json]`
  - `microspark disable [--persona <id|csv>] [--no-standalone] [--json]`
  - `microspark toggle [--persona <id|csv>] [--json]`
  - `microspark reset [--json]` → `resetMicroSparkConfig()`
  - `microspark plan --prompt <text> [--context general|audit|testing|architecture|repair|pr-review|standalone] [--personas <csv>] [--host <id>] [--lens-mode balanced|refine|first-principles] [--spark auto|on|off] [--context-summary <text>] [--cwd <d>] [--json]`
  - `microspark persona-contract [--persona <id|all>] [--json]` → `buildStandalonePersonaContract()` (includes `directivePreview` via `buildMicroSparkDirective()`, `<= 512 B`, `0 B` when disabled; note conceptual operations for `mode`, `persona`, `standalone`, `directive`, and `contract` are exposed via `--mode`, `--persona`, `--standalone`/`--no-standalone`, and `persona-contract`).
- **Workflow `--spark <auto|on|off>` Flags (validated against `VALID_SPARK_MODES`, fail-closed on invalid values):**
  - `crew-flashmob route --spark <auto|on|off> [--json]`: returns `microSpark: { enabled, active, mode, triggerStage, reason, recommendedLenses, directiveBytes, estimatedTokens }` where `directiveBytes` is the exact UTF-8 byte length of the active Micro-Spark directive (`0` when inactive, `<= 512`) and `estimatedTokens === (directiveBytes > 0 ? Math.ceil(directiveBytes / 4) : 0)` (preserved across `capPolicyRouteOutput()` under `<= 8192 B`).
  - `crew-flashmob plan --spark <auto|on|off> [--json]`: wires `createMicroSparkResolver()` into `planFlashmob()` (`0 B` brief delta when `"off"` or disabled).
  - `crew-flashmob wave next --spark <auto|on|off> [--json]`: attaches `recommendedAction.microSpark` root-cause inversion hint on `state === "dispatch_repair"` within `<= 2048 B`.
  - `crew-flashmob funnel plan --spark <auto|on|off> [--json]` & `crew-flashmob funnel pr-plan --spark <auto|on|off> [--json]`: overrides `CREW_MICROSPARK` cleanly and preserves compact `microSpark: { enabled, active, mode, triggerStage, recommendedLenses }` across all detail levels of `capFunnelPlanOutput()` and `capPrPlanOutput()` (`<= 8192 B`).

### 5.3 `model_runs` SQLite & `models record` Telemetry Contract

To support A/B lift stratification across `off | auto | on` runs without breaking existing SQLite ledgers, `model_runs` adds four nullable columns via idempotent `ALTER TABLE model_runs ADD COLUMN ...` migration:

| SQLite Column (`model_runs`) | SQLite Type & Domain | JS / JSON Field (`recordModelRun`) | `models record` CLI Flag |
| --- | --- | --- | --- |
| `micro_spark_mode` | `TEXT` (`'off' \| 'auto' \| 'on' \| NULL`) | `microSparkMode` | `--spark-mode <off\|auto\|on>` |
| `micro_spark_active` | `INTEGER` (`0 \| 1 \| NULL`) | `microSparkActive` (`boolean \| null`) | `--spark-active <true\|false>` |
| `micro_spark_trigger_stage` | `TEXT` (stage slug or `NULL`) | `microSparkTriggerStage` | `--spark-stage <stage>` |
| `spark_hypotheses_count` | `INTEGER` (`>= 0` or `NULL`) | `sparkHypothesesCount` | `--spark-hypotheses <n>` |

- Validation is **fail-closed** on invalid enum/boolean/negative-integer inputs; normalized fields are echoed in `models record --json` (`<= 8192 B`).
- `lib/hq-telemetry.js` automatically forwards `microSpark` metadata and parsed `SPARK_HYPOTHESIS |` counts from ingested boards and waves at `$0.00` LLM token cost.

---

## 6. Axis A & Axis B Byte / Count Caps

Per [[LIMITS-AND-CAPS]] (`docs/LIMITS-AND-CAPS.md`), Axis A (LLM-facing stdout and inline prompt directives) and Axis B (disk persistence and ledgers) MUST NEVER be conflated:

| Constant | Axis | Exact Value | Mirror / Purpose |
| --- | :---: | ---: | --- |
| `MAX_BRAINSTORM_OUTPUT_BYTES` | **Axis A** | `8192` (`8 KiB`) | Hard UTF-8 byte cap for all `brainstorm`, `microspark`, `route`, `funnel`, and `models` `--json` stdout payloads. |
| `MAX_MICROSPARK_DIRECTIVE_BYTES` | **Axis A** | `512` (`512 B`) | Hard UTF-8 byte cap for per-persona injected Micro-Spark directives (`0 B` when disabled/inactive; multi-byte safe truncation with `...`). |
| `MAX_MICROSPARK_CONFIG_BYTES` | **Axis B** | `16384` (`16 KiB`) | Bounded read cap for `$CREW_CONFIG_DIR/microspark.json` (mirrors `MAX_CONFIG_FILE_BYTES`). |
| `MAX_BRAINSTORM_BOARD_BYTES` | **Axis B** | `4194304` (`4 MiB`) | Bounded read cap for `.crew/brainstorm/<slug>/board.md` (mirrors `MAX_BOARD_FILE_BYTES`). |
| `MAX_BRAINSTORM_SESSION_BYTES` | **Axis B** | `1048576` (`1 MiB`) | Bounded read cap for `.crew/brainstorm/<slug>/session.json` (mirrors `MAX_CHECKPOINT_FILE_BYTES`). |
| `MAX_BRAINSTORM_IDEAS` | **Axis B** | `1000` | Maximum parsed `IDEA` records per brainstorm synthesis (mirrors `MAX_TOTAL_FINDINGS`). |

---

## 7. Crew Desktop Non-Collision & UI DTO Censorship Contract

> [!WARNING]
> **Hard Non-Collision Rule with Crew Spark Automation Engine:** `Crew` Desktop already uses `spark` for its event/schedule Automation Engine (Maestro Cue parity). Brainstorm & Micro-Spark implementations MUST NEVER edit, rename, import from, or collide with `spark.rs`, `sparkStore.ts`, or `.crew/sparks.yaml`.

| Subsystem | Crew Spark Automation Engine (**DO NOT COLLIDE**) | First-Principles Brainstorm & Micro-Spark (**THIS CONTRACT**) |
| --- | --- | --- |
| **Purpose** | Event, timer, file-watch, and webhook automations | Read-only multi-lens ideation & 1-shot assumption-breaking checks |
| **Config / Artifacts** | `.crew/sparks.yaml` | `$CREW_CONFIG_DIR/microspark.json` (`crew.microspark.v1`), `.crew/brainstorm/<slug>/{session.json,board.md}` (`crew.brainstorm.v1`) |
| **`CrewFlashMob` JS** | _N/A_ | `lib/brainstorm.js`, `skills/crew-brainstorm/SKILL.md` |
| **`Crew` Rust Core** | `crates/crew-core/src/spark.rs` | `crates/crew-core/src/microspark.rs`, `crates/crew-core/src/brainstorm.rs` |
| **`Crew` Tauri v2 IPC** | Existing automation commands | `crates/crew-tauri/src/brainstorm_commands.rs` (`microspark_*` & `brainstorm_*` commands only) |
| **`Crew` Frontend** | `src/stores/sparkStore.ts`, `src/components/automations/` | `src/stores/brainstormStore.ts`, `src/components/brainstorm/` |

### 7.1 Required Tauri IPC & `ts-rs` DTO Censorship Invariants (`Crew` Desktop)

- **Dedicated IPC Namespace:** All Tauri commands MUST use `microspark_*` (`microspark_get_status`, `microspark_update_config`, `microspark_toggle_persona`, `microspark_reset_config`, `microspark_get_persona_contract`, `microspark_evaluate_decision`, `microspark_plan`) and `brainstorm_*` (`brainstorm_plan`, `brainstorm_list_sessions`, `brainstorm_synthesize`, `brainstorm_deepen`, `brainstorm_promote`).
- **DTO Serialization & Censorship (`crates/crew-core/src/bindings.rs`):** Every `#[derive(TS)]` DTO MUST use `#[serde(rename_all = "camelCase")]`, annotate `u64`/`i64` fields with `#[ts(type = "number")]`, and expose **zero raw absolute host paths** (never serialize `cfgDir`, `cfgPath`, `skillPath`, `pluginDirs`, or `workspaceRootCanonical` across UI DTOs; use relative session slugs and boolean flags such as `persisted`, `hasBoard`, `hasSession`).
