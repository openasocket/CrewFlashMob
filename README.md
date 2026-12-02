# CrewFlashMob

Standalone multi-harness coordinator plugin, slash skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`), and zero-dependency Node.js planner CLI for running parallel, conflict-checked **Crew** persona work — **without requiring the larger Crew Desktop/Rust application**.

## Why a Standalone Repo?

You can install, version, and ship **CrewFlashMob** independently from the full Crew Desktop/Tauri control plane. It works with whatever Crew persona skills you already have installed across **Antigravity CLI (1× billing)**, **Claude Code**, **OpenAI Codex**, **Grok CLI**, **Cursor**, **Gemini CLI**, **GitHub Copilot CLI**, **Pi**, and **OpenCode**.

If the full `crew` Rust CLI is also installed on `PATH`, the skills interoperate seamlessly (`crew flashmob plan --json` and `crew-flashmob plan --json` produce parity-matched plans and `.crew/flashmob/<name>/board.md` boards).

## Included Skills

| Skill | Use When | Launches Workers? |
| :--- | :--- | :---: |
| `/crew` | Top-level router (`plan`, `mob`/`flashmob`, `status`) | Depends on subcommand |
| `/crew-plan` | Break a task into 1–8 disjoint slices + verifiers and preview ownership before running | **No** (plan only) |
| `/crew-flashmob` | Run parallel independent slices across installed Crew personas on a shared board | **Yes** |
| `/crew-mob` | Shorthand alias for `/crew-flashmob` | **Yes** |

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
* Claude Code, OpenAI Codex, Grok CLI, Cursor, and Gemini CLI are unaffected by the Antigravity flag.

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

| Lane | Persona | Worker Skill | Role | May Write | Verifier Skill |
| :--- | :--- | :--- | :--- | :---: | :--- |
| `value` | RainMaker | `rainmaker` | `value` | no | *(is the check)* |
| `decompose` | PropellerHead | `propellerhead` | `decompose` | yes | `propellerhead-postmortem` |
| `implement` | NeckBeard | `neckbeard` | `implement` | yes | `neckbeard-reviewer` |
| `experience` | Hipster | `hipster` | `experience` | yes | `hipster-verifier` |
| `audit` | EdgeLord | `edgelord-redteam` | `audit` | no | *(is the check)* |
| `infra` | InfraSmith | `infrasmith` | `implement` | yes | `infrasmith-auditor` |
| `policy` | RedLine | `redline-auditor` | `audit` | no | *(is the check)* |
| `support` | UserChamp | `userchamp` | `support` | yes | `userchamp-triage` |
| `narrative` | StoryTeller | `storyteller` | `narrative` | yes | `storyteller-auditor` |
| `growth` | CloutChaser | `cloutchaser` | `growth` | yes | `cloutchaser-reviewer` |
| `metrics` | MeasureUp | `measureup` | `metrics` | yes | `measureup-auditor` |
| `sales` | DealMaker | `dealmaker` | `sales` | yes | `dealmaker-reviewer` |

## Testing

```bash
npm test
```

## License

AGPL-3.0-only — see [LICENSE](./LICENSE).
