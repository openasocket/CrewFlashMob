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
  <a href="LICENSE"><img src="https://img.shields.io/badge/version-v0.1.3%20%C2%B7%20AGPL--3.0-1F7A53?style=flat-square&labelColor=F4EFE6&color=1F7A53" alt="v0.1.3 AGPL-3.0-only"></a>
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
| <picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/logo.png"><img src="assets/logo.png" width="180" alt="CrewFlashMob Ensemble Emblem"></picture>&nbsp;&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="assets/icons/icon-dark-512.png"><source media="(prefers-color-scheme: light)" srcset="assets/icons/icon-512.png"><img src="assets/icons/icon-512.png" width="140" alt="CrewFlashMob App Icon"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="assets/seal-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/seal.png"><img src="assets/seal.png" width="360" alt="CrewFlashMob Parallel Board Verification Seal"></picture><br><br><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badge-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/badge.png"><img src="assets/badge.png" width="420" alt="CrewFlashMob Verified Badge"></picture> |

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

```bash
node scripts/install-all.js
```

Dry-run first without writing anything:

```bash
node scripts/install-all.js --dry-run
```

### Antigravity 1× Quota Protection (Default & Reversible)

Antigravity CLI `>= 1.5.17` bills custom plugin agents and `define_subagent` at **4×** quota per token (`google-antigravity/antigravity-cli#1890`), while the default agent, built-in `research`/`self` subagents, rules, and skills remain **1×**.

* **Default (`--antigravity-mode=skills`):** Installs skills only into `~/.gemini/config/plugins/crew-flashmob/`, relocates any `agents/` to `agents.disabled/`, and keeps `~/.gemini/GEMINI.md` updated with the `crew-antigravity-1x` delegation block.
* **Reversible rollback (`--antigravity-mode=agents`):** Flip back anytime if Google removes the `4×` multiplier:
  ```bash
  node scripts/install-all.js --antigravity-mode=agents
  ```
* Claude Code, OpenAI Codex, Grok CLI, Cursor, Gemini CLI, GitHub Copilot CLI, Pi, and OpenCode are unaffected by the Antigravity flag.

## Standalone CLI (`crew-flashmob` / `crew-mob`)

Zero runtime dependencies (Node.js `>= 18`). `scripts/install-all.js` also links `~/.local/bin/crew-flashmob` and `~/.local/bin/crew-mob` when `~/.local/bin` exists (or run directly via `node bin/crew-flashmob.js`):

```bash
# 1. Validate a slice plan from stdin (exact parity with crew-core::flashmob):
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

# 2. Check installed Crew personas and active .crew/flashmob boards:
crew-flashmob status

# 3. Validate or append an idempotent board post:
crew-flashmob board validate --file .crew/flashmob/date-utils/board.md
crew-flashmob board post --file .crew/flashmob/date-utils/board.md \
  --flashmob date-utils --number 4 --from date-tests --to coordinator \
  --body "Added date helper tests; npm test exited 0."
```

## Official Persona Lanes

Each lane maps a plain-English business or engineering function to an installed Crew specialist. Writing lanes are automatically paired with an independent read-only verifier (1 checker per 4 slices); read-only lanes act directly as auditors.

| Persona | Focus (What They Do) | Lane | Mode | Verified By |
| :--- | :--- | :---: | :---: | :--- |
| **RainMaker** | **Product Strategy & ROI** — Validates customer value, scope, and priorities before building | `value` | Read-only | *(is the value check)* |
| **PropellerHead** | **Architecture & Design** — Breaks complex work into clean specs, interfaces, and invariants | `decompose` | Writer | `propellerhead-postmortem` |
| **NeckBeard** | **Core Engineering** — Ships boundary-safe, scalable backend, CLI, and library code | `implement` | Writer | `neckbeard-review` |
| **Hipster** | **UX, Design & Decks** — Crafts UI/UX, CLIs, and executive decks/docs, verified live on screen | `experience` | Writer | `hipster-verify` |
| **EdgeLord** | **Security & Red-Team QA** — Probes edge cases, attack surfaces, and failure modes | `audit` | Read-only | *(is the security check)* |
| **InfraSmith** | **DevOps, Cloud & SRE** — Builds deployments, CI/CD pipelines, and zero-downtime reliability | `infra` | Writer | `infrasmith` |
| **RedLine** | **Legal, Privacy & Policy** — Reviews compliance, privacy boundaries, and licensing risk | `policy` | Read-only | *(is the policy check)* |
| **UserChamp** | **Customer Support & Success** — Solves user triage, onboarding friction, and help docs | `support` | Writer | `userchamp-triage` |
| **StoryTeller** | **Marketing & Positioning** — Writes launch narrative, messaging, and product positioning | `narrative` | Writer | `storyteller` |
| **CloutChaser** | **Social Media & Growth** — Creates founder-voice social content and distribution campaigns | `growth` | Writer | `cloutchaser` |
| **MeasureUp** | **Data, Analytics & Metrics** — Tracks KPIs, instrumentation, funnels, and unit economics | `metrics` | Writer | `measureup` |
| **DealMaker** | **Sales & Revenue** — Produces sales collateral, pricing positioning, and deal enablement | `sales` | Writer | `dealmaker` |
| **PaceMaker** | **Progress & Velocity Receipts** — Turns real git/project history into privacy-safe executive briefings | `progress` | Writer | `pacemaker-audit` |
| **TinFoil** | **Formal AppSec Verification** — Separates real exploitable risks from noisy scanner alerts (read-only) | `appsec` | Read-only | *(is the AppSec check)* |

## Verified Real-World Scenarios (Run & Review)

Every example showcased on [`https://thecrewis.here/flashmob/`](https://thecrewis.here/flashmob/#flashmob-scenarios) ships with a self-contained, zero-dependency verification testbed in [`examples/scenarios/`](examples/scenarios/) so anyone can verify that the agents actually deliver what each scenario promises — and inspect a lane-by-lane Markdown report of the output.

| # | Scenario | Parallel Specialist Lanes (4 + Verifier) | What Gets Verified |
| :---: | :--- | :--- | :--- |
| **1** | [**Launch a Product Page & Privacy Check**](examples/scenarios/01-product-page-privacy/PROMPT.md) | **RainMaker** (`value`) · **StoryTeller** (`narrative`) · **Hipster** (`experience`) · **RedLine** (`policy`) + Independent Verifier | Cuts sidebar clutter to one conversion CTA, removes jargon, fixes mobile clipping/contrast/dark mode, aligns privacy wording with `api/signup.js`, checks dead links & board sign-off (**18 checks**) |
| **2** | [**Ship a New Customer Feature Safely**](examples/scenarios/02-customer-feature-safely/PROMPT.md) | **PropellerHead** (`decompose`) · **NeckBeard** (`implement`) · **Hipster** (`experience`) · **EdgeLord** (`audit`) + Independent Verifier | Enforces explicit interface contract & invariants, runs real executable Node tests for cross-customer IDOR isolation, rapid double-tap & dropped-connection idempotency, simultaneous `Promise.all` last-slot booking races, 4-state accessible UI, & board sign-off (**18 checks**) |
| **3** | [**Build a Boardroom & Sales Launch Pack**](examples/scenarios/03-boardroom-sales-pack/PROMPT.md) | **PaceMaker** (`progress`) · **DealMaker** (`sales`) · **CloutChaser** (`growth`) · **MeasureUp** (`metrics`) + Independent Verifier | Cross-checks Q1→Q2 delivery metrics against `receipts/project-history.json`, blocks private client name leaks across all 4 deliverables, validates buyer proposal & founder carousel milestones, mathematically recalculates ARR / CAC payback / LTV:CAC from `receipts/unit-economics.json`, & verifies board proof confirmation (**30 checks**) |

### 1. Run the Built-In Scenario Validation Suite (Zero Setup)

Validate all 3 `plan.json` ownership fences, confirm every flawed `starter/` fixture fails all 5 lanes (negative control), confirm every `reference/` output passes all **66 checks**, and generate a reviewable Markdown scorecard:

```bash
# Run all 3 scenario suites and print lane-by-lane results to the terminal
npm run scenarios:test

# Generate a full human-reviewable Markdown scorecard at examples/scenarios/VERIFICATION_REPORT.md
npm run scenarios:report
```

### 2. Test Real AI Agents Live & Review Their Output

Spin up a clean sandbox seeded with a scenario's flawed `starter/` files, run `/crew-flashmob` in your AI tool (Antigravity, Claude Code, Codex, Cursor, Gemini, Grok, Copilot, Pi, or OpenCode), and grade the agents' real output:

```bash
# Step 1: Initialize a fresh sandbox for Scenario 1, 2, or 3
node scripts/run-scenarios.js --init 1 --out /tmp/flashmob-scenario-1
# (use --init 2 or --init 3 for Scenarios 2 and 3)

# Step 2: Open /tmp/flashmob-scenario-1/PROMPT.md in your AI tool and run /crew-flashmob

# Step 3: Verify the agents' output and generate /tmp/flashmob-scenario-1/VERIFICATION_REPORT.md
node scripts/run-scenarios.js --verify /tmp/flashmob-scenario-1 --scenario 1
```

Each `--verify` run prints a full lane-by-lane scorecard to the terminal and writes a human-reviewable `VERIFICATION_REPORT.md` inside the sandbox directory listing every `PASS`/`FAIL` check and its concrete evidence (pass `--json` for CI or `--report <path>` for a custom output file).

## Crew Interface & Brand Assets

`crew-persona.json` and `assets/` follow the Crew Universe descriptor and multi-theme asset contract (modeled on `Hipster`'s Gallery Daylight & Studio Espresso system) so Crew Desktop and downstream dashboards can render CrewFlashMob natively across light and dark surfaces:

| Surface | Light Polarity | Dark Polarity | Notes |
| :--- | :--- | :--- | :--- |
| **Manifest** | [`crew-persona.json`](crew-persona.json) | — | Schema v1 descriptor (`id: "flashmob"`, `squad: "governance"`, `wireEnvelope: "[FLASHMOB-BOARD]"`) |
| **Ensemble Logo / Avatar** | [`assets/logo.png`](assets/logo.png) | [`assets/logo-dark.png`](assets/logo-dark.png) | 1024×1024 comic-ink emblem + warm alabaster die-cut sticker ([`assets/sticker.png`](assets/sticker.png)) |
| **Widescreen Hero** | [`assets/hero.png`](assets/hero.png) | [`assets/hero-dark.png`](assets/hero-dark.png) | 9-persona canonical Crew FlashMob V-formation |
| **Compact UI Mark** | [`assets/mark.svg`](assets/mark.svg) | [`assets/mark-dark.svg`](assets/mark-dark.svg) | 64×64 vector mark for Crew sidebar/tab slots |
| **Status Badges** | [`assets/badge.png`](assets/badge.png) / [`.svg`](assets/badge.svg) | [`assets/badge-dark.png`](assets/badge-dark.png) / [`.svg`](assets/badge-dark.svg) | 2× Retina (`912×56` → `456×28`) |
| **Verification Seals** | [`assets/seal.png`](assets/seal.png) / [`.svg`](assets/seal.svg) | [`assets/seal-dark.png`](assets/seal-dark.png) / [`.svg`](assets/seal-dark.svg) | 2× Retina (`660×316` → `380×182`) |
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

AGPL-3.0-only — see [LICENSE](./LICENSE).
