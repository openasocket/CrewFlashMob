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
  <a href="LICENSE"><img src="https://img.shields.io/badge/version-v0.3.1%20%C2%B7%20AGPL--3.0-1F7A53?style=flat-square&labelColor=F4EFE6&color=1F7A53" alt="v0.3.1 AGPL-3.0-only"></a>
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
  <sub>Standalone coordinator plugin, slash skills (<code>/crew</code> · <code>/crew-plan</code> · <code>/crew-flashmob</code> · <code>/crew-mob</code>), and deterministic planner CLI for the <strong>Crew Universe</strong>.</sub>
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
| [`/crew`](skills/crew/SKILL.md) | Top-level router (`plan`, `mob`/`flashmob`, `status`) | Depends on subcommand |
| [`/crew-plan`](skills/crew-plan/SKILL.md) | Break a task into 1–8 disjoint slices + verifiers and preview ownership before running | **No** (plan only) |
| [`/crew-flashmob`](skills/crew-flashmob/SKILL.md) | Run parallel independent slices across installed Crew personas on a shared board | **Yes** |
| [`/crew-mob`](skills/crew-mob/SKILL.md) | Shorthand alias for `/crew-flashmob` | **Yes** |

## Quick Install (All Detected Local Harnesses)

### Install CrewFlashMob + All 15 Public Crew Personas (Recommended)

```bash
git clone https://github.com/openasocket/CrewFlashMob.git && cd CrewFlashMob && node scripts/install-personas.js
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
```

## Upgraded Local Engines, Auditors & Shared Crew Bridges

CrewFlashMob remains **zero-dependency** and **standby-light** — every capability below loads strictly on demand, stays within a **`<= 8 KiB` default JSON response cap**, emits **0 standby hook bytes**, and works 100% standalone without requiring the Crew desktop app:

| Capability | Module / CLI | What It Does |
| :--- | :--- | :--- |
| **Semantic Slice-Conflict Detector** | [`lib/semantic-overlap.js`](lib/semantic-overlap.js) · `plan --semantic-check`, `semantic-check` | Consumes `rustygraphify-out/graph.json` (when present) or a built-in zero-dependency JS/TS/Rust/Python import/export parser to warn on cross-slice coupling before spawning writers (`<= 8 KiB`). Core `plan --json` stays parity-locked when omitted. |
| **Post-Wave Diff Ownership Auditor** | [`lib/slice-audit.js`](lib/slice-audit.js) · `verify-diff` | Verifies Gate 1 (every writer edited only declared `owns[]` and never `mustNotTouch[]`) and Gate 2 (read-only verifiers/lanes modified zero files) against git diffs (`<= 8 KiB`). |
| **Deterministic 3-Gate Board Auditor** | [`lib/board-audit.js`](lib/board-audit.js) · `board audit` | Audits Gate 1 (disjoint ownership), Gate 2 (1:4 read-only verifiers posted after checked workers, `<= 3` review rounds), and Gate 3 (closed-marker monotonic `1..200` board, zero spoofed handles); exits `0` when ready to land. |
| **Local SQLite Wave Telemetry** | [`lib/wave-telemetry.js`](lib/wave-telemetry.js) · `telemetry record\|summary\|recommend\|export` | Stores opt-in wave metrics in `.local/wave-telemetry.sqlite` (`0o600`, `node:sqlite` or `sqlite3` fallback) to track latency, retries, rejection rates, token burn, optimal slice sizing, and cross-family reviewer pairings. |
| **Opt-In Local CLI Tool Installer** | [`scripts/install-tools.js`](scripts/install-tools.js) · `npm run tools:check` / `install:tools` | Cross-platform installer for optional local CLIs (`rustygraphify`, `sloptimize`/`st`, `jq`, `sqlite3`) with `--check`, `--dry-run`, `--json`, `shell: false`, scrubbed child env, and zero `curl \| sh` pipes. |
| **Readiness & 1× Drift Doctor** | [`lib/crew-infra.js`](lib/crew-infra.js) · `crew-flashmob doctor --json` | Local zero-network check for Antigravity `1×` skills-only cleanliness, optional local CLIs, `rustygraphify-out/graph.json` freshness, `.local/wave-telemetry.sqlite`, and offline dataset status (`<= 8 KiB`). |
| **Offline Datasets, Foundry & MCP Fencing** | [`lib/crew-infra.js`](lib/crew-infra.js) · [`crew-persona.json`](crew-persona.json) | Reads `$CREW_CONFIG_DIR/datasets/` (e.g., `litellm-model-pricing`) offline with SHA-256 verification and local fallback, probes optional `crew` Foundry builtins on demand, enforces `INV-16` env-var-only read-only MCP fencing (`<untrusted_external_human_data>`), and advertises repo-contained `"tooling"` metadata in `crew-persona.json`. |

### Standby Context-Cost Guardrails (Hard Invariants)

Automated tests in [`test/context-budget-guardrails.test.js`](test/context-budget-guardrails.test.js) and [`test/assets-manifest.test.js`](test/assets-manifest.test.js) enforce:

- Every [`skills/*/SKILL.md`](skills/crew-flashmob/SKILL.md) keeps single-line `description <= 140` UTF-8 bytes, `disable-model-invocation: true`, size `<= 24 KiB` with zero inline datasets, and sibling `agents/openai.yaml` (`policy.allow_implicit_invocation: false`).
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
npm test
```

## License

AGPL-3.0-only — see [LICENSE](./LICENSE). Commercial dual-licensing for proprietary or closed-source use is available via [thecrewis.here](https://thecrewis.here).
