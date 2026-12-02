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
  <a href="LICENSE"><img src="https://img.shields.io/badge/version-v0.1.1%20%C2%B7%20AGPL--3.0-1F7A53?style=flat-square&labelColor=F4EFE6&color=1F7A53" alt="v0.1.1 AGPL-3.0-only"></a>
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

| Lane | Persona | Worker Skill | Role | May Write | Verifier Handle | Verifier Skill |
| :--- | :--- | :--- | :--- | :---: | :--- | :--- |
| `value` | RainMaker | `rainmaker` | `value` | no | *(is the check)* | — |
| `decompose` | PropellerHead | `propellerhead` | `decompose` | yes | `propellerhead-postmortem` | `propellerhead-postmortem` |
| `implement` | NeckBeard | `neckbeard` | `implement` | yes | `neckbeard-reviewer` | `neckbeard-review` |
| `experience` | Hipster | `hipster` | `experience` | yes | `hipster-verifier` | `hipster-verify` |
| `audit` | EdgeLord | `edgelord-redteam` | `audit` | no | *(is the check)* | — |
| `infra` | InfraSmith | `infrasmith` | `implement` | yes | `infrasmith-auditor` | `infrasmith` |
| `policy` | RedLine | `redline-review` | `audit` | no | *(is the check)* | — |
| `support` | UserChamp | `userchamp` | `support` | yes | `userchamp-triage` | `userchamp-triage` |
| `narrative` | StoryTeller | `storyteller` | `narrative` | yes | `storyteller-auditor` | `storyteller` |
| `growth` | CloutChaser | `cloutchaser` | `growth` | yes | `cloutchaser-reviewer` | `cloutchaser-reviewer` |
| `metrics` | MeasureUp | `measureup` | `metrics` | yes | `measureup-auditor` | `measureup` |
| `sales` | DealMaker | `dealmaker` | `sales` | yes | `dealmaker-reviewer` | `dealmaker` |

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
