<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.png">
    <img src="assets/logo.png" width="220" alt="CrewFlashMob — Parallel multi-persona coordinator ensemble emblem">
  </picture>
</p>

<h1 align="center">CrewFlashMob — Parallel Multi-Persona Coordinator</h1>

<p align="center">
  <em>Not one persona—the whole Crew converging on a shared board in parallel. Splits a complex job into 1–8 disjoint persona slices, enforces fail-closed path ownership fences, assigns 1 independent read-only verifier per 4 slices, coordinates over one idempotent <code>.crew/flashmob/&lt;name&gt;/board.md</code>, and runs across 9 harnesses (with 1× Antigravity billing) without requiring the Crew desktop app.</em>
</p>

<p align="center">
  <a href="https://github.com/openasocket/CrewFlashMob">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/badge-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="assets/badge.png">
      <img src="assets/badge.png" width="456" height="28" alt="CrewFlashMob Verified: Disjoint Slices · Verified 1:4 · 1x Quota">
    </picture>
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/slices-1%E2%80%938%20Disjoint%20Ownership%20Fences-1F7A53?style=flat-square&labelColor=F4EFE6&color=1F7A53" alt="1-8 Disjoint Ownership Fences">
  <img src="https://img.shields.io/badge/verifiers-1%20Read--Only%20Checker%20per%204%20Slices-1D4ED8?style=flat-square&labelColor=F4EFE6&color=1D4ED8" alt="1 Read-Only Checker per 4 Slices">
  <img src="https://img.shields.io/badge/board-Idempotent%20Monotonic%20board.md-9A3412?style=flat-square&labelColor=F4EFE6&color=9A3412" alt="Idempotent Monotonic board.md">
  <img src="https://img.shields.io/badge/antigravity-1%C3%97%20Skills--Only%20Quota%20Guard-C84B31?style=flat-square&labelColor=F4EFE6&color=C84B31" alt="1x Skills-Only Quota Guard">
  <img src="https://img.shields.io/badge/harnesses-9%20Harnesses%20%C2%B7%20Zero%20Deps-B45309?style=flat-square&labelColor=F4EFE6&color=B45309" alt="9 Harnesses, Zero Dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/version-v0.10.0%20%C2%B7%20AGPL--3.0-1F7A53?style=flat-square&labelColor=F4EFE6&color=1F7A53" alt="v0.10.0 AGPL-3.0-only"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/hero.png">
    <img src="assets/hero.png" width="880" alt="CrewFlashMob Ensemble Hero: canonical Crew personas (RainMaker, StoryTeller, PropellerHead, InfraSmith, NeckBeard, RedLine, Hipster, MeasureUp, and EdgeLord) converging in parallel">
  </picture>
</p>

<p align="center">
  <strong>Disjoint parallel execution, deterministic path-conflict guards, independent read-only verification, and zero-dependency cross-harness orchestration.</strong><br>
  <sub>Standalone coordinator plugin, slash skills (<code>/crew</code> · <code>/crew-plan</code> · <code>/crew-flashmob</code> · <code>/crew-mob</code> · <code>/crew-brainstorm</code> · <code>/crew-teams</code>), and deterministic planner CLI for the <strong>Crew Universe</strong>.</sub>
</p>

| **Ensemble Emblem & App Icon** | **Verification Seal & Adaptive Badge** |
| :---: | :---: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/logo.png"><img src="assets/logo.png" width="180" alt="CrewFlashMob Ensemble Emblem"></picture>&nbsp;&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="assets/icons/icon-dark-512.png"><source media="(prefers-color-scheme: light)" srcset="assets/icons/icon-512.png"><img src="assets/icons/icon-512.png" width="140" alt="CrewFlashMob App Icon"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="assets/seal-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/seal.png"><img src="assets/seal.png" width="210" alt="CrewFlashMob 3-Gate Verification Seal"></picture><br><br><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badge-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/badge.png"><img src="assets/badge.png" width="420" alt="CrewFlashMob Verified Badge"></picture> |

---

## Why a Standalone Repo?

You can install, version, and ship **CrewFlashMob** independently from the full Crew Desktop/Tauri control plane. It works with whatever Crew persona skills you already have installed across **Antigravity CLI (1× billing)**, **Claude Code**, **OpenAI Codex**, **Grok CLI**, **Cursor**, **Gemini CLI**, **GitHub Copilot CLI**, **Pi**, and **OpenCode**.

If the full `crew` Rust CLI is also installed on `PATH`, the skills interoperate seamlessly (`crew flashmob plan --json` and `crew-flashmob plan --json` produce parity-matched plans and `.crew/flashmob/<name>/board.md` boards).

## Included Skills

| Skill | Use When | Launches Workers? |
| :--- | :--- | :---: |
| [`/crew`](skills/crew/SKILL.md) | Top-level router (`plan`, `mob`/`flashmob`, `status`, `report`, `teams`, `agents`) | Depends on subcommand |
| [`/crew-plan`](skills/crew-plan/SKILL.md) | Break a task into 1–8 disjoint slices + verifiers and preview ownership before running | **No** (plan only) |
| [`/crew-flashmob`](skills/crew-flashmob/SKILL.md) | Run parallel independent slices across installed Crew personas on a shared board | **Yes** |
| [`/crew-mob`](skills/crew-mob/SKILL.md) | Shorthand alias for `/crew-flashmob` | **Yes** |
| [`/crew-brainstorm`](skills/crew-brainstorm/SKILL.md) | Read-only multi-lens brainstorming (`balanced`, `refine`, `first-principles`) + Micro-Spark toggle | **Read-only** |
| [`/crew-teams`](skills/crew-teams/SKILL.md) | Interactive manager for saved reusable Crew teams and individual custom/forged domain agents | **No** (manager) |

## Quick Install (All Detected Local Harnesses)

> **Windows or Claude Desktop only (no Node.js / no terminal)?** See [`INSTALL.md` — Scenario 1 (Claude Desktop without Node.js)](INSTALL.md#scenario-1-windows--macos--claude-desktop-only-no-nodejs) for zero-Node **Skill ZIP upload** and in-app `/plugin marketplace add openasocket/CrewFlashMob` setup, plus **Windows PowerShell**, **locked-down/no-admin corporate PC**, and **WSL2** guides.

### Install CrewFlashMob + All 16 Public Crew Personas (Recommended)

**macOS / Linux / WSL2:**
```bash
git clone https://github.com/openasocket/CrewFlashMob.git && cd CrewFlashMob && node scripts/install-personas.js
```

**Windows (PowerShell):** *(install Node & Git first if missing: `winget install -e --id OpenJS.NodeJS.LTS` and `winget install -e --id Git.Git` — see [`INSTALL.md`](INSTALL.md#scenario-2-windows--powershell-full-cli--all-16-personas) for adding `%USERPROFILE%\.local\bin` to `PATH`)*
```powershell
git clone https://github.com/openasocket/CrewFlashMob.git
Set-Location CrewFlashMob
node scripts/install-personas.js
```

Choose **All 16**, the **Founding 5**, **any custom selection**, or an **interactive picker**:

```bash
# All 16 public personas + CrewFlashMob (default)
node scripts/install-personas.js --all-personas

# Founding 5 build squad only (NeckBeard, RainMaker, EdgeLord, PropellerHead, Hipster)
node scripts/install-personas.js --founding-5

# Any custom selection (or combine a preset + extra personas)
node scripts/install-personas.js --persona neckbeard,edgelord,tinfoil,cipherpunk
node scripts/install-personas.js --founding-5 --persona tinfoil,cipherpunk,pacemaker --harness claude,codex,antigravity

# Interactive TTY picker (All 16 / Founding 5 / Custom)
node scripts/install-personas.js --interactive

# Update all installed personas, check status, or preview first
node scripts/install-personas.js --update --all-harnesses
node scripts/install-personas.js --status
node scripts/install-personas.js --dry-run
```

### Install CrewFlashMob Only

```bash
node scripts/install-all.js
# Or include personas directly from install-all.js:
node scripts/install-all.js --with-personas
node scripts/install-all.js --founding-5
```

Dry-run first without writing anything:

```bash
node scripts/install-all.js --dry-run
```

### Antigravity 1× Quota Protection (Default & Reversible)

Antigravity CLI `>= 1.5.17` bills custom plugin agents and `define_subagent` at **4×** quota per token (`google-antigravity/antigravity-cli#1890`), while the default agent, built-in `research`/`self` subagents, rules, and skills remain **1×**.

* **Default (`--antigravity-mode=skills`, also `CREW_ANTIGRAVITY_MODE=skills` or `--antigravity-skills`):** Installs the tailored skills-only plugin bundle (no custom `agents/`) into `~/.gemini/config/plugins/crew-flashmob/`, relocates any `agents/` to `agents.disabled/`, syncs the standby discovery bridge in `rules/AGENTS.md`, and maintains the `crew-antigravity-1x` block in `~/.gemini/GEMINI.md`.
* **Reversible rollback (`--antigravity-mode=agents`):** Flip back anytime if Google removes the `4×` multiplier:
  ```bash
  node scripts/install-all.js --antigravity-mode=agents
  ```
* Claude Code, OpenAI Codex, Grok CLI, Cursor, Gemini CLI, GitHub Copilot CLI, Pi, and OpenCode are unaffected by the Antigravity flag.

## Standalone CLI (`crew-flashmob` / `crew-mob`)

Zero runtime dependencies (Node.js `>= 18`). `scripts/install-all.js` also writes executable shims for `~/.local/bin/crew-flashmob` and `~/.local/bin/crew-mob` (`.cmd` on Windows; skippable with `--no-bin-link`) when `~/.local/bin` exists (or run directly via `node bin/crew-flashmob.js`):

```bash
# 1. Detect the active runtime harness and provider policy:
crew-flashmob harness [--json]

# 2. Validate a slice plan from stdin (exact parity with crew-core::flashmob;
#    auto-detects host when omitted, or pass --host <id>; alias: `crew-flashmob mob plan`):
crew-flashmob plan --json <<'EOF'
{
  "name": "date-utils",
  "host": "antigravity",
  "slices": [
    {
      "id": "date-tests",
      "lane": "implement",
      "summary": "Add unit tests for date helpers",
      "owns": ["src/utils/date.test.ts"],
      "writes": true,
      "doneWhen": "npm test exits 0"
    }
  ]
}
EOF

# 3. Check installed Crew personas, detected harness, and active .crew/flashmob boards
#    (supports --json and --cwd <dir>):
crew-flashmob status

# 4. Validate, append, or run the 3-gate landing audit on a board:
crew-flashmob board validate --file .crew/flashmob/date-utils/board.md
crew-flashmob board post --file .crew/flashmob/date-utils/board.md \
  --flashmob date-utils --number 4 --from date-tests --to coordinator \
  --body "Added date helper tests; npm test exited 0."
crew-flashmob board audit --file .crew/flashmob/date-utils/board.md --json

# 5. Pre-wave semantic coupling check & post-wave git diff ownership audit (<= 8 KiB JSON):
crew-flashmob plan --semantic-check --json < plan-request.json
crew-flashmob semantic-check --json < plan.json
crew-flashmob verify-diff --handle date-tests --plan plan.json --json

# 6. Local SQLite wave telemetry, sizing/pairing recommendations, and doctor readiness check:
crew-flashmob telemetry summary --json
crew-flashmob telemetry recommend --json
crew-flashmob telemetry export --out ./wave-telemetry-export.json --json
crew-flashmob doctor --json

# 7. Full-Crew read-only audit plan (sharded + .neckbeard.json trust-boundary priority),
#    evidence-aware report aggregation, and --baseline 4-way regression delta (<= 8 KiB --json):
crew-flashmob audit-plan --target src,lib --cwd . --max-shard-kb 96 --json > audit-plan.json
crew-flashmob board audit --file .crew/flashmob/full-crew-audit-w1/board.md --plan audit-plan.json --json
crew-flashmob report --boards .crew/flashmob/full-crew-audit-w1/board.md,.crew/flashmob/full-crew-audit-w2/board.md \
  --target src,lib --cwd . --out audit-report.md --html audit-report.html --assets-dir audit-charts --json

# Follow-up Run-2 re-audit with blind discovery + isolated @baseline-verifier 4-way delta:
crew-flashmob audit-plan --target src,lib --cwd . --baseline prior-report.json --json > audit-run2-plan.json
crew-flashmob report --boards .crew/flashmob/full-crew-audit-w1/board.md,.crew/flashmob/full-crew-audit-w2/board.md \
  --target src,lib --cwd . --baseline prior-report.json --out audit-run2.md --html audit-run2.html --json

# 8. Zero-Token Control Plane ($0.00 deterministic routing, wave driver, context pack, pre-review gate,
#    personalized board feed, 3-stage funnel & incremental PR treeHash review cache; <= 8 KiB --json or --format toon):
crew-flashmob route --task-type feature --files src/checkout.js --model claude-sonnet-4-6 --json
crew-flashmob pack --plan .crew/flashmob/date-utils/plan.json --slice date-tests \
  --out .crew/flashmob/date-utils/context-pack.json --format toon
crew-flashmob gate --plan .crew/flashmob/date-utils/plan.json --handle date-tests \
  --max-added-lines 180 --max-files 4 --test-cmd "node --test" --json
crew-flashmob wave ingest-output --file .crew/flashmob/date-utils/board.md \
  --plan .crew/flashmob/date-utils/plan.json --from date-tests --body "Implemented tests; gate passed." --json
crew-flashmob wave next --file .crew/flashmob/date-utils/board.md \
  --plan .crew/flashmob/date-utils/plan.json --json
crew-flashmob board feed --file .crew/flashmob/date-utils/board.md --for neckbeard-reviewer --advance-cursor --format toon
crew-flashmob funnel index --name repo-audit --json
crew-flashmob funnel plan --stage 1 --format toon
crew-flashmob funnel pr-plan --base origin/main --name repo-audit --write-artifacts --json
# Opt-in slice-bounded local formatter & 11-manifest lockstep check:
crew-flashmob autofix --dry-run --check-manifests --cwd . --json

# 9. Dynamic Domain Expert Forge (Agent Forge), Saved Reusable Teams & Interactive CLI Menu:
crew-flashmob topic-check --prompt "Audit Tier-1/Tier-2 supplier concentration and regional failover bottlenecks" --json
crew-flashmob agent create rfp-strategist --handle RFPStrategist --domain enterprise.procurement-rfp --archetype strategist --tooling none --scope project
crew-flashmob agent keep supply-chain-auditor --scope project
crew-flashmob team create vendor-resilience --name "Supply Chain & Procurement Squad" --members rainmaker,rfp-strategist,supply-chain-auditor,edgelord --scope project
crew-flashmob brainstorm plan --team vendor-resilience --prompt "Rethink regional dual-sourcing strategy before peak season" --json
crew-flashmob menu                                   # Interactive terminal manager for both Teams & Individual Agents
```

## Upgraded Local Engines, Auditors & Shared Crew Bridges

CrewFlashMob remains **zero-dependency** and **standby-light** — every capability below loads strictly on demand, stays within a **`<= 8 KiB` default JSON response cap**, emits **0 standby hook bytes**, and works 100% standalone without requiring the Crew desktop app:

| Capability | Module / CLI | What It Does |
| :--- | :--- | :--- |
| **Direct-`Read` `skillPath` Standby Loader** | [`lib/crew-infra.js`](lib/crew-infra.js), [`lib/flashmob.js`](lib/flashmob.js) · `plan`, `audit-plan` | Resolves installed `SKILL.md` paths on disk (`lstatSync` symlink-safe across Claude Code, Antigravity, Codex, Cursor, Grok, Gemini, Copilot, Pi, and OpenCode) and emits `member.skillPath` direct file-`Read` briefs (never the `Skill` tool on `disable-model-invocation: true` standby skills) for 0-byte idle prompt overhead. |
| **Semantic Slice-Conflict Detector** | [`lib/semantic-overlap.js`](lib/semantic-overlap.js) · `plan --semantic-check`, `semantic-check` | Consumes `rustygraphify-out/graph.json` (when present) or a built-in zero-dependency JS/TS/Rust/Python import/export parser to warn on cross-slice coupling before spawning writers (`<= 8 KiB`). Core `plan --json` stays parity-locked when omitted. |
| **Post-Wave Diff Ownership Auditor** | [`lib/slice-audit.js`](lib/slice-audit.js) · `verify-diff` | Verifies Gate 1 (every writer edited only declared `owns[]` and never `mustNotTouch[]`) and Gate 2 (read-only verifiers/lanes modified zero files) against git diffs (`<= 8 KiB`). |
| **Deterministic 3-Gate Board Auditor** | [`lib/board-audit.js`](lib/board-audit.js) · `board audit` | Audits Gate 1 (disjoint writer ownership, honoring explicit `writes: false` and `"You inspect (read-only):"` audit plans across single/multi-wave `audit-plan` boards while failing closed on overlapping writers), Gate 2 (1:4 read-only verifiers posted after checked workers, `<= 3` review rounds), and Gate 3 (closed-marker monotonic `1..200` board, zero spoofed handles); exits `0` when ready to land. |
| **Target Sharder & `COVERAGE` Gate** | [`lib/audit-coverage.js`](lib/audit-coverage.js) · `audit-plan`, `report` | Scans audit targets (`<= 5,000` files, symlink-safe), prioritizes `.neckbeard.json` trust-boundary files (`requiredFullRead: true`), shards large files (`> 64 KiB`) into contiguous 1-based line ranges (`--max-shard-kb 96`), aggregates `COVERAGE` line-interval unions, blocks complete-audit sign-off when files, receipts, verifiers, or checkpoints are missing, and withholds numeric scores/grades (`UNSCORED`) on empty, incomplete, or `PROVISIONAL (LOW COVERAGE)` runs. |
| **Evidence-Aware Dedupe & `--baseline` Delta** | [`lib/report-aggregate.js`](lib/report-aggregate.js), [`lib/report-visuals.js`](lib/report-visuals.js) · `audit-plan --baseline`, `report --baseline` | Merges cross-agent corroboration via monorepo-safe path normalization, `<= 15`-line interval proximity, and `title + evidence` Jaccard similarity, and runs blind Run-2 re-audits with an isolated read-only `baseline-verifier` slice (`BASELINE_CHECK`) emitting a 4-way **Persisting / Fixed / New / Not Rechecked** (`fileWasCoveredInRun2`) delta across JSON (`<= 8 KiB`), Markdown, HTML, and SVG reports. |
| **Local SQLite Wave Telemetry** | [`lib/wave-telemetry.js`](lib/wave-telemetry.js) · `telemetry record\|summary\|recommend\|export` | Stores opt-in wave metrics in `.local/wave-telemetry.sqlite` (`0o600`, `node:sqlite` or `sqlite3` fallback) to track latency, retries, rejection rates, token burn, optimal slice sizing, and cross-family reviewer pairings. |
| **Deterministic Wave State Machine** | [`lib/wave-driver.js`](lib/wave-driver.js) · `wave ingest-output`, `wave next` | Subagent self-ingestion under `withExclusiveLock` (`0o600`, SHA-256 retry dedupe, linear-time home-path & verifier dummy-token scrubbing) plus `$0` `<= 2 KiB` wave transition verdicts (`dispatch_workers` -> `dispatch_verifiers` -> `resolve_pushbacks` -> `ready_to_land`). |
| **Graph-Scored Personalized Board Feed** | [`lib/board-feed.js`](lib/board-feed.js) · `board feed` | Ranks board catch-ups and Stage 2 specialist digests (`<= 4 KiB`) by `.crew/graph.json` 1-hop overlap, `@handle` mentions, `[PUSHBACK]` blockers, `EDGE_ASSUMPTION` seams, and persona specialty affinity (`--urgent-only` emits `0` bytes when quiet). |
| **Pre-Baked Graph Context Packs** | [`lib/context-pack.js`](lib/context-pack.js) · `pack` | Pre-bakes target line/byte metadata, trust-boundary flags, exported signatures, 1-hop incoming/outgoing graph edges, and matching test files (`<= 8 KiB`) so workers skip cold-start exploratory turns. |
| **Mechanical Pre-Review Gate** | [`lib/pre-review-gate.js`](lib/pre-review-gate.js) · `gate` | `$0`, `< 1 s` pre-verifier filter checking `member.owns`, LOC/file scope budgets, `O(N)` added-line security sinks, and condensed (`<= 1 KiB`) shell-free `--test-cmd` failures so mechanical errors bounce straight back to the writer before waking any reviewer LLM. |
| **3-Stage Funnel & Incremental PR `treeHash` Cache** | [`lib/funnel-audit.js`](lib/funnel-audit.js) · `funnel index\|plan\|pr-plan\|ingest\|report` | Scales full-repo audits across cohesive `<= 192 KiB` subsystems with SHA-256 `treeHash` dossier caching, `<= 4 KiB` Stage 2 `For-You` specialist briefs, Stage 3 FP quarantine, and `funnel pr-plan --base <ref>` skipping unchanged subsystems (`0` Stage 1 reader turns) while scoping Stage 2 to mutated subsystems + 1-hop neighbors + affected multi-hop taint chains. |
| **Deterministic `$0` Policy Router** | [`lib/policy-router.js`](lib/policy-router.js) · `route` | Combines `.crew/graph.json` blast radius, `.neckbeard.json` trust-boundary / sink / concurrency / compliance / scope-trap cues, and SQLite `model_runs` telemetry in `< 10 ms` to select `single-freehand` vs `flashmob-lean` vs `crew-rainmaker-gated` vs `funnel` and scope active `--plugin-dir` mounts. |
| **Opt-In Slice-Bounded Autofix** | [`lib/autofix-hook.js`](lib/autofix-hook.js) · `autofix` *(opt-in)* | Explicitly invoked slice-bounded formatter (`eslint --fix`, `prettier --write`, `rustfmt`, `ruff` via `shell: false`, fail-closed on symlinks and out-of-scope files) plus `--check-manifests` / `--sync-manifests` across all 11 Crew plugin manifests. |
| **Opt-In Local CLI Tool Installer** | [`scripts/install-tools.js`](scripts/install-tools.js) · `npm run tools:check` / `install:tools` | Cross-platform installer for optional local CLIs (`rustygraphify`, `sloptimize`/`st`, `jq`, `sqlite3`) with `--check`, `--dry-run`, `--json`, `shell: false`, scrubbed child env, and zero `curl \| sh` pipes. |
| **Readiness & 1× Drift Doctor** | [`lib/crew-infra.js`](lib/crew-infra.js) · `crew-flashmob doctor --json` | Local zero-network check for Antigravity `1×` skills-only cleanliness, optional local CLIs, `rustygraphify-out/graph.json` freshness, `.local/wave-telemetry.sqlite`, and offline dataset status (`<= 8 KiB`). |
| **First-Principles Brainstorm & Toggleable Micro-Sparks** | [`lib/brainstorm.js`](lib/brainstorm.js), [`skills/crew-brainstorm/SKILL.md`](skills/crew-brainstorm/SKILL.md) · `brainstorm`, `microspark` | Lightweight read-only ideation (`brainstorm plan\|synthesize\|deepen\|promote` — Stage 0 First-Principles strip-down, Wave 1 blind divergence, Wave 2 remix/sharpen, zero file locks or readiness scores) plus a toggleable 1-shot **Micro-Spark** sub-method (`$CREW_CONFIG_DIR/microspark.json`) supporting global and per-persona toggles across all 16 standalone Crew personas, `route`, Funnel Stage 1→2, `plan --spark`, and `dispatch_repair` (`<= 8 KiB` JSON, `0 B` when disabled). |
| **Dynamic Domain Expert Forge (Agent Forge)** | [`lib/domain-forge.js`](lib/domain-forge.js), [`docs/AGENT-FORGE-AND-TEAMS.md`](docs/AGENT-FORGE-AND-TEAMS.md), [`docs/DOMAIN-FORGE-CONTRACT.md`](docs/DOMAIN-FORGE-CONTRACT.md) · `topic-check`, `agent` | On-demand domain specialist forging for tasks outside the 16 built-in tech-startup personas (supply chain risk & resilience, enterprise procurement & RFP strategy, biostatistics, 3D modeling, contract review): compact Tier-1 `topic-check` (`<= 4 KiB`), editable single-file `crew.agent.v1` `.md` personas across a 3-tier overlay registry (`session` > `project` `.crew/agents/` > `global` `$CREW_CONFIG_DIR/agents/`), 5 structural archetypes with automatic independent read-only verifier pairing, edit protection, lesson-driven `agent evolve`, and full CLI CRUD (`create\|list\|show\|keep\|tweak\|rename\|export\|import\|delete`). |
| **Saved Reusable Teams & Interactive CLI Menu** | [`lib/team-store.js`](lib/team-store.js), [`lib/cli-menu.js`](lib/cli-menu.js), [`skills/crew-teams/SKILL.md`](skills/crew-teams/SKILL.md) · `team`, `menu`, `/crew-teams`, `--team` | Persist named, reusable `crew.team.v1` Markdown teams across `project` (`.crew/teams/`) and `global` (`$CREW_CONFIG_DIR/teams/`) tiers mixing any combination of the 16 built-in Crew personas and saved custom/forged agents (`1..16` members, sorted in canonical `pipelinePriority` order, with optional `prompt-weight`/`spark`/`forge` defaults). Manage both Teams and Individual Agents interactively via `crew-flashmob menu` (terminal TUI) or `/crew-teams` (in every AI CLI harness), and invoke saved teams with `--team <id>` across `route`, `plan`, `brainstorm plan`, `audit-plan`, and `funnel plan\|pr-plan`. |
| **TOON Token-Efficient Serialization** | [`lib/toon-format.js`](lib/toon-format.js), [`docs/TOON-FORMAT-CONTRACT.md`](docs/TOON-FORMAT-CONTRACT.md) · `--format toon` | Zero-dependency encode-only TOON v2.0 serializer (`<= 8 KiB` Axis A cap, fail-closed depth/cycle/marker/bidi sanitization, `O(N log N)` 3-stage structural capping) cutting tabular LLM read payloads (`pack`, `funnel plan`, `board feed`, `plan`, `audit-plan`, `telemetry summary`, `agent list`, `team list`, `topic-check`) by `>= 30%` on uniform tables while leaving `--json` and on-disk JSON/JSONL 100% unchanged. |
| **Offline Datasets, Foundry & MCP Fencing** | [`lib/crew-infra.js`](lib/crew-infra.js) · [`crew-persona.json`](crew-persona.json) | Reads `$CREW_CONFIG_DIR/datasets/` (e.g., `litellm-model-pricing`) offline with SHA-256 verification and local fallback, probes optional `crew` Foundry builtins on demand, enforces `INV-16` env-var-only read-only MCP fencing (`<untrusted_external_human_data>`), and advertises repo-contained `"tooling"` metadata in `crew-persona.json`. |

### Full-Crew Read-Only Audit, Coverage Gating & Baseline Regression Workflow

1. **Zero-Bloat Standby Persona Loading (`skillPath` Direct-`Read`):** Standby Crew persona skills keep `disable-model-invocation: true` so idle sessions pay `0` prompt bytes across Claude Code, Antigravity, Codex, Cursor, and Grok. `crew-flashmob plan` and `audit-plan` resolve installed `SKILL.md` paths via `resolvePersonaSkillPaths` and instruct every worker and verifier to load its persona methodology directly with the file `Read` tool on `member.skillPath` (never invoking the `Skill` tool on standby skills, and never injecting soft tool-call caps in place of explicit file/line coverage floors).
2. **Read-Only `writes: false` Audit Semantics in `board audit`:** Every planned worker explicitly carries boolean `writes` and `"You inspect (read-only):"` scope headers when `writes: false`. `crew-flashmob board audit` honors `writes: false` across single-wave and multi-wave `audit-plan --json` boards so 10–15 specialists (including writer-capable personas such as `neckbeard`, `hipster`, `infrasmith`, `propellerhead`, `measureup`, `userchamp`, and `cipherpunk`) can audit shared targets with `disjointOwnership: PASS`, while overlapping `writes: true` slices still fail closed.
3. **Normalized Path, Line-Interval & Evidence-Aware Deduplication:** `crew-flashmob report` normalizes cross-agent finding locations in O(N) (`--cwd` and workspace prefix stripping, unambiguous monorepo-safe `repoFileIndex` suffix resolution, and fail-closed `../` handling) and merges corroborated findings across 4 tiers combining line proximity (`<= 15` lines) with `title` and `title + evidence` token Jaccard similarity.
4. **Target Size Sharding, `.neckbeard.json` Priority & Complete-Audit Sign-Off Gate:** `audit-plan --cwd <dir> [--max-shard-kb 96] [--no-shard]` scans target trees, prioritizes `.neckbeard.json` trust-boundary files (`requiredFullRead: true`), splits files `> 64 KiB` into balanced 1-based line-range shards, attaches immutable per-wave `assignmentId` values + Codex `executionPolicy` / `dispatchSchedule`, and requires structured `COVERAGE | file=<repo-rel-path> | lines=<start-end|all> | mode=full|grep|skipped | reason=<optional>` records. `report [--plan <plan.json>] [--checkpoint <checkpoint.json>] [--route <route.json>] [--require-verification]` computes per-file line-interval unions (plus legacy `NOT CHECKED` sections), blocks full sign-off whenever any planned worker, independent verifier verdict, file read, or checkpoint is incomplete, marks shallow runs (`byteCoveragePct < 50` or unread trust boundaries) `PROVISIONAL (LOW COVERAGE)`, and withholds numeric readiness scores and letter grades (`readinessScore: null`, `UNSCORED`) across JSON, Markdown, HTML, SVG, and HQ dashboard archives until required execution, coverage, and verification evidence is complete.
5. **Blind `--baseline` Re-Verification & 4-Way Delta:** Passing `--baseline <prior-report.json|prior-board.md,...>` to `audit-plan` keeps all discovery personas 100% blind to prior findings (zero anchoring bias) while adding one isolated read-only `baseline-verifier` slice emitting `BASELINE_CHECK | id=<BASE-###> | status=persisting|fixed|unable_to_verify | location=<path:lines> | evidence=<proof>` lines. `report --baseline` classifies every item into **Persisting**, **Fixed** (substantive `evidence` required and not re-reported), **New**, or **Not Rechecked** (annotated with `fileWasCoveredInRun2: true|false` so skipped files are flagged as coverage gaps rather than silent fixes).

### Standby Context-Cost Guardrails (Hard Invariants)

Automated tests in [`test/context-budget-guardrails.test.js`](test/context-budget-guardrails.test.js), [`test/cross-repo-contracts.test.js`](test/cross-repo-contracts.test.js), [`test/assets-manifest.test.js`](test/assets-manifest.test.js), and [`test/audit-coverage-redteam.test.js`](test/audit-coverage-redteam.test.js) enforce:

- Every [`skills/*/SKILL.md`](skills/crew-flashmob/SKILL.md) keeps single-line `description <= 140` UTF-8 bytes, `disable-model-invocation: true`, size `<= 24 KiB` with zero inline datasets, sibling `agents/openai.yaml` (`policy.allow_implicit_invocation: false`), direct file-`Read` `skillPath` worker instructions, and an explicit ban on arbitrary tool-call caps in favor of coverage floors.
- [`AGENTS.md`](AGENTS.md) and [`rules/AGENTS.md`](rules/AGENTS.md) remain `<= 24 KiB`, with `rules/AGENTS.md` byte-identical to [`scripts/antigravity-mode.js`](scripts/antigravity-mode.js).
- Zero standby hook bytes on ordinary prompts, `<= 8 KiB` default JSON caps across all engines and `doctor`, 11-manifest version lockstep, and zero `shell: true` / `curl | sh` patterns across `lib/`, `bin/`, and `scripts/install-tools.js`. See [`SPEC.md`](SPEC.md) for the full contract.

## Official Persona Lanes

Each lane maps a plain-English business or engineering function to an installed Crew specialist. Producing lanes (`Writer`) are automatically paired with an independent read-only verifier (1 checker per 4 slices of the same checker handle); read-only lanes act directly as auditors.

| Persona | Focus (What They Do) | Lane | Mode | Checker Handle (Skill) |
| :--- | :--- | :---: | :---: | :--- |
| **RainMaker** | **Product Strategy & ROI** — Validates customer value, scope, and priorities before building | `value` | Read-only | *(is the value check)* |
| **PropellerHead** | **Architecture & Design** — Breaks complex work into clean specs, interfaces, and invariants | `decompose` | Writer | `propellerhead-postmortem` (`propellerhead-postmortem`) |
| **NeckBeard** | **Core Engineering** — Ships boundary-safe, scalable backend, CLI, and library code | `implement` | Writer | `neckbeard-reviewer` (`neckbeard-review`) |
| **Hipster** | **UX, Design & Decks** — Crafts UI/UX, CLIs, and executive decks/docs, verified live on screen | `experience` | Writer | `hipster-verifier` (`hipster-verify`) |
| **EdgeLord** | **Security & Red-Team QA** — Probes edge cases, attack surfaces, and failure modes | `audit` | Read-only | *(is the security check)* |
| **InfraSmith** | **DevOps, Cloud & SRE** — Builds deployments, CI/CD pipelines, and zero-downtime reliability | `infra` | Writer | `infrasmith-auditor` (`infrasmith`) |
| **RedLine** | **Legal, Privacy & Policy** — Reviews compliance, privacy boundaries, and licensing risk | `policy` | Read-only | *(is the policy check)* |
| **UserChamp** | **Customer Support & Success** — Solves user triage, onboarding friction, and help docs | `support` | Writer | `userchamp-triage` (`userchamp-triage`) |
| **StoryTeller** | **Marketing & Positioning** — Writes launch narrative, messaging, and product positioning | `narrative` | Writer | `storyteller-auditor` (`storyteller`) |
| **CloutChaser** | **Social Media & Growth** — Creates founder-voice social content and distribution campaigns | `growth` | Writer | `cloutchaser-reviewer` (`cloutchaser`) |
| **MeasureUp** | **Data, Analytics & Metrics** — Tracks KPIs, instrumentation, funnels, and unit economics | `metrics` | Writer | `measureup-auditor` (`measureup`) |
| **DealMaker** | **Sales & Revenue** — Produces sales collateral, pricing positioning, and deal enablement | `sales` | Writer | `dealmaker-reviewer` (`dealmaker`) |
| **PaceMaker** | **Progress & Velocity Receipts** — Turns real git/project history into privacy-safe executive briefings | `progress` | Writer | `pacemaker-auditor` (`pacemaker-audit`) |
| **TinFoil** | **Formal AppSec Verification** — Separates real exploitable risks from noisy scanner alerts (read-only) | `appsec` | Read-only | *(is the AppSec check)* |
| **CipherPunk** | **Cryptography & Post-Quantum Readiness** — Audits classical/PQC crypto, budgets wire sizes, and implements agile hybrid KEM/DSA modules | `crypto` | Writer | `cipherpunk-verifier` (`cipherpunk-verify`) |

## Functional E2E Scenario Test Harness (Real Local Agents)

Every example showcased on [`https://thecrewis.here/flashmob/`](https://thecrewis.here/flashmob/#flashmob-scenarios) ships with a **functional end-to-end (E2E) test harness** under [`examples/scenarios/`](examples/scenarios/) and [`lib/agent-runner.js`](lib/agent-runner.js) that invokes your **installed local AI agent harness** (`codex`, `claude`, `gemini`, `grok`, `antigravity`/`agy`, `cursor-agent`, `copilot`, `opencode`, or `pi`) inside a clean, git-initialized sandbox seeded **only** with the flawed `starter/` baseline (never `reference/`). The local agents develop all deliverables from scratch, record worker and independent read-only verifier sign-offs to `.crew/flashmob/<slug>/board.md`, and the harness grades the real agent output and writes human-reviewable reports, transcripts, and git diffs.

| # | Scenario | Parallel Specialist Lanes (4 + Read-Only Verifiers) | What Gets Verified on Agent Output |
| :---: | :--- | :--- | :--- |
| **1** | [**Launch a Product Page & Privacy Check**](examples/scenarios/01-product-page-privacy/PROMPT.md) | **RainMaker** (`value`) · **StoryTeller** (`narrative`) · **Hipster** (`experience`) · **RedLine** (`policy`) + 2 Verifiers | Cuts sidebar clutter to one conversion CTA, removes jargon, fixes mobile clipping/contrast/dark mode, aligns privacy wording with `api/signup.js`, checks dead links & board sign-off (**18 checks**) |
| **2** | [**Ship a New Customer Feature Safely**](examples/scenarios/02-customer-feature-safely/PROMPT.md) | **PropellerHead** (`decompose`) · **NeckBeard** (`implement`) · **Hipster** (`experience`) · **EdgeLord** (`audit`) + 3 Verifiers | Enforces explicit interface contract & invariants, runs real executable Node tests against the agent-built `src/booking-service.js` for cross-customer IDOR isolation, rapid double-tap & dropped-connection idempotency, simultaneous `Promise.all` last-slot booking races, 4-state accessible UI, & board sign-off (**18 checks**) |
| **3** | [**Build a Boardroom & Sales Launch Pack**](examples/scenarios/03-boardroom-sales-pack/PROMPT.md) | **PaceMaker** (`progress`) · **DealMaker** (`sales`) · **CloutChaser** (`growth`) · **MeasureUp** (`metrics`) + 4 Verifiers | Cross-checks Q1→Q2 delivery metrics against `receipts/project-history.json`, blocks private client name leaks across all 4 deliverables, validates buyer proposal & founder carousel milestones, mathematically recalculates ARR / CAC payback / LTV:CAC from `receipts/unit-economics.json`, & verifies board proof confirmation (**30 checks**) |
| **4** | [**Build an Executive PowerPoint Slide Deck**](examples/scenarios/04-executive-ppt-deck/PROMPT.md) | **RainMaker** (`value`) · **StoryTeller** (`narrative`) · **MeasureUp** (`metrics`) · **Hipster** (`experience`) + 3 Verifiers | Rotates through 5 curated senior-executive topics (or prompts interactively / accepts `--topic <1..5\|slug\|custom>`) and verifies a real 16:9 OpenXML PowerPoint deck (`deliverables/executive-deck.pptx`) with 7–12 action-titled slides, embedded speaker notes, reconciled metrics + sensitivity table, responsive HTML preview, zero placeholders, & board sign-off (**20 checks**) |
| **5** | [**Configure a Maestro + Cue Social Media Marketing Agent**](examples/scenarios/05-maestro-cue-social-marketing/PROMPT.md) | **CloutChaser** (`growth`) · **InfraSmith** (`infra`) · **MeasureUp** (`metrics`) · **RedLine** (`policy`) + 3 Verifiers | Validates a schema-compliant long-running `.maestro/cue.yaml` marketing pipeline (discover, draft, human-gated `drafts/approved/*.md` publish, daily measure) + `.maestro/prompts/*.md`, executes `scripts/publish-post.js` proving approval gating, 280-char limits, banned-claim rejection, and idempotent `posted_log.jsonl`, checks zero hardcoded secrets, responsive dashboard, & board sign-off (**20 checks**) |
| **6** | [**Configure a Maestro + Cue Customer Service Email Bot**](examples/scenarios/06-maestro-cue-email-support/PROMPT.md) | **UserChamp** (`support`) · **InfraSmith** (`infra`) · **NeckBeard** (`implement`) · **EdgeLord** (`audit`) + 3 Verifiers | Validates a schema-compliant long-running `.maestro/cue.yaml` support pipeline (`time.heartbeat` inbox poll, `file.changed` triage, `action: notify` human escalation alert, scheduled SLA digest), executes `src/email-responder.js` across 4 real & hostile emails (KB-grounded routine reply, P1 outage escalation, `$4,500 > $100` refund-cap escalation, prompt-injection block + credit-card PII redaction, idempotent replay), & verifies board sign-off (**20 checks**) |

### 1. Launch & Watch Real End-to-End Tests Live From the Command Line

```bash
# Check which local AI agent harnesses are installed on your machine
npm run scenarios:harnesses

# Launch any scenario (1-6) and watch CrewFlashMob work toward the goal live in your terminal
# (shows live per-lane progress bar, shared board.md post stream, workspace artifacts, and agent activity):
npm run scenarios:watch:5       # Maestro + Cue long-running Social Media Marketing Agent
npm run scenarios:watch:6       # Maestro + Cue long-running Customer Service Email Bot
npm run scenarios:watch:1       # Website Scenario 1: Product Page & Privacy Check
node scripts/run-scenarios.js --e2e 5 --harness codex --watch

# Attach the live CLI monitor to any running or existing scenario workspace from a second terminal:
node scripts/run-scenarios.js --watch ./crew-flashmob-e2e-runs/<timestamp>-<harness>/05-maestro-cue-social-marketing --scenario 5

# List the 5 rotating senior-executive topics for Scenario 4 (Executive PowerPoint Deck)
npm run scenarios:topics

# Run ALL 6 scenarios end-to-end using your auto-detected local harness
npm run scenarios:e2e

# Or pick a specific local harness & scenario (1..6 or all)
# Outputs are saved in the directory where you run the command under ./crew-flashmob-e2e-runs/<timestamp>-<harness>/ (never auto-deleted)
node scripts/run-scenarios.js --e2e all --harness codex
node scripts/run-scenarios.js --e2e 1   --harness claude --stream
node scripts/run-scenarios.js --e2e 2   --harness gemini --out .
node scripts/run-scenarios.js --e2e 3   --harness grok   --out ./e2e-review --timeout 600

# Scenario 4: Interactive topic picker in a terminal (auto-rotates in CI / --non-interactive),
# or steer explicitly with a curated topic (1-5 / slug / rotate) or your own custom executive topic:
npm run scenarios:e2e:4
node scripts/run-scenarios.js --e2e 4 --harness codex --topic rotate --non-interactive
node scripts/run-scenarios.js --e2e 4 --harness codex --topic cloud-finops-margin --stream
node scripts/run-scenarios.js --e2e 4 --harness claude --topic "2027 Supply Chain & Margin Resilience" --stream

# Preview sandbox setup and exact prompt without invoking an LLM
node scripts/run-scenarios.js --e2e all --harness auto --dry-run
```

### 2. Review the Agent-Generated Artifacts & Scorecards

Every `--e2e` run persists a complete, inspectable evidence bundle in the **directory where you executed the command** (default `./crew-flashmob-e2e-runs/<timestamp>-<harness>/`, or directly into `--out .` / `--out <dir>`; passing `--cleanup` removes per-scenario sandboxes under the default `./crew-flashmob-e2e-runs/...` root while keeping `E2E_SUMMARY_REPORT.md`, and explicit `--out <dir>` directories are never auto-deleted):

* `E2E_SUMMARY_REPORT.md` — Rollup table across all scenarios (starter baseline score, live agent score, elapsed time, files touched).
* `<scenario>/VERIFICATION_REPORT.md` — Lane-by-lane `PASS`/`FAIL` scorecard with concrete evidence for all 4 specialist lanes + Independent Verifier, plus execution metadata (and active topic for Scenario 4).
* `<scenario>/.e2e-artifacts/prompt.txt` — Exact prompt sent to the local agent harness.
* `<scenario>/.e2e-artifacts/agent-transcript.log` — Full stdout/stderr transcript from the local agent run.
* `<scenario>/.e2e-artifacts/workspace.diff` & `changed-files.json` — Exact `git diff` and manifest of files created or modified by the agents from the `starter/` baseline.
* `<scenario>/.crew/flashmob/<slug>/board.md` — Validated CrewFlashMob shared board with worker reports and read-only verifier `APPROVED` sign-offs.
* Scenario 4 deck outputs: `04-executive-ppt-deck/deliverables/executive-deck.pptx` (openable in PowerPoint, Keynote, or Google Slides) and `04-executive-ppt-deck/deliverables/deck-preview.html`.

### 3. Manual Interactive Sandbox & Offline Verifier Self-Tests

If you prefer pasting the prompt into an interactive chat UI instead of headless CLI execution, or want to run fast offline verifier self-tests in CI without LLM spend:

```bash
# Manual interactive sandbox (copies starter/ + PROMPT.md + plan.json only; supports --topic for Scenario 4)
node scripts/run-scenarios.js --init 1 --out ./flashmob-scenario-1
node scripts/run-scenarios.js --init 4 --topic "2027 AI Margin Strategy" --out ./flashmob-scenario-4
# ...run /crew-flashmob in your AI tool, then grade & generate VERIFICATION_REPORT.md:
node scripts/run-scenarios.js --verify ./flashmob-scenario-1 --scenario 1
node scripts/run-scenarios.js --verify ./flashmob-scenario-4 --scenario 4

# Fast offline verifier self-test (checks starter negative controls + reference positive controls, no LLM calls)
npm run scenarios:fixtures
```

## Crew Interface & Brand Assets

`crew-persona.json` and `assets/` follow the Crew Universe descriptor and multi-theme asset contract (modeled on `Hipster`'s Gallery Daylight & Studio Espresso system) so Crew Desktop and downstream dashboards can render CrewFlashMob natively across light and dark surfaces:

| Surface | Light Polarity | Dark Polarity | Notes |
| :--- | :--- | :--- | :--- |
| **Manifest** | [`crew-persona.json`](crew-persona.json) | — | Schema v1 descriptor (`id: "flashmob"`, `squad: "governance"`, `wireEnvelope: "[FLASHMOB-BOARD]"`) |
| **Ensemble Logo / Avatar** | [`assets/logo.png`](assets/logo.png) | [`assets/logo-dark.png`](assets/logo-dark.png) | 1024×1024 comic-ink emblem + warm alabaster die-cut sticker ([`assets/sticker.png`](assets/sticker.png)) |
| **Widescreen Hero** | [`assets/hero.png`](assets/hero.png) | [`assets/hero-dark.png`](assets/hero-dark.png) | 9-persona canonical Crew FlashMob V-formation |
| **Compact UI Mark** | [`assets/mark.svg`](assets/mark.svg) | [`assets/mark-dark.svg`](assets/mark-dark.svg) | 64×64 vector mark for Crew sidebar/tab slots |
| **Status Badges** | [`assets/badge.png`](assets/badge.png) / [`.svg`](assets/badge.svg) | [`assets/badge-dark.png`](assets/badge-dark.png) / [`.svg`](assets/badge-dark.svg) | 2× Retina (`912×56` → `456×28`) |
| **Verification Seals** | [`assets/seal.png`](assets/seal.png) / [`.svg`](assets/seal.svg) (`seal-light.*`) | [`assets/seal-dark.png`](assets/seal-dark.png) / [`.svg`](assets/seal-dark.svg) | Canonical `512×512` serrated tax-stamp medallion |
| **App Icons & Favicons** | [`assets/icons/icon-512.png`](assets/icons/icon-512.png) · [`favicon.ico`](favicon.ico) | [`assets/icons/icon-dark-512.png`](assets/icons/icon-dark-512.png) | Includes `16`–`1024` PNGs, `apple-touch-icon.png`, and `crew-flashmob.icns` |

Rebuild all derived assets deterministically from the canonical Crew portraits in `assets/cast/` with:

```bash
npm run assets:build
```

## Testing

```bash
# Full release suite (all 5 Hard Release Gates + unit, CLI, Codex accounting, and 9-host boundary tests)
npm run test:release

# Fast offline 9-host CLI/harness boundary suite (codex, claude, agy, grok, gemini, cursor, copilot, opencode, pi)
node --test --test-timeout=45000 test/harness-interaction-boundary.test.js < /dev/null

# Opt-in bounded live E2E checks across installed, already-authenticated host CLIs (read-only, no permission bypass)
npm run test:live-harnesses -- --hosts codex,claude,antigravity,grok --timeout 90 --json
# Or via node:test:
CREW_LIVE_HARNESS_E2E=1 node --test --test-timeout=300000 test/harness-interaction-boundary.test.js < /dev/null
```

## License

AGPL-3.0-only — see [LICENSE](./LICENSE). Commercial dual-licensing for proprietary or closed-source use is available via [thecrewis.here](https://thecrewis.here).
