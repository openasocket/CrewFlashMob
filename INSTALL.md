# Installing CrewFlashMob (Standalone)

CrewFlashMob installs directly into every detected local AI coding harness without requiring the full Crew Desktop/Rust application.

## Prerequisites

- Node.js `>= 18`
- At least one supported harness installed (`agy`, `claude`, `codex`, `grok`, Cursor (`~/.cursor`), `gemini`, `copilot`, `pi`/`omp`, `opencode`/`kilo`)
- Recommended: one or more installed Crew persona plugins (`neckbeard`, `propellerhead`, `rainmaker`, `hipster`, `edgelord`, etc.)

## One-Command Multi-Harness Install

```bash
node scripts/install-all.js
```

### Options

```text
--dry-run                             Inspect detected harnesses without writing files
--harness <id[,id...]>                Limit install to specific harness(es) (repeatable/CSV; alias: --harnesses): claude, codex, copilot, grok, antigravity, gemini, pi, opencode, cursor
--antigravity-mode=<skills|agents>    Antigravity billing mode (default: skills for 1x quota; env: CREW_ANTIGRAVITY_MODE=skills|agents)
--antigravity-skills                  Shorthand for --antigravity-mode=skills (1x default)
--antigravity-agents                  Shorthand for --antigravity-mode=agents (reversible rollback)
--mirror-skills                       Also copy skills into ~/.<harness>/skills/ for Claude Code, Codex, Grok, and Cursor (off by default to prevent duplicates)
--no-bin-link                         Skip creating ~/.local/bin/crew-flashmob and crew-mob executable shims (.cmd on Windows)
--no-pull                             Skip git pull --ff-only before syncing
--json                                Emit machine-readable JSON summary
-h, --help                            Show usage
```

> **Plugin-only default (no duplicate skills):** **Claude Code**, **OpenAI Codex**, **Grok CLI**, and **Cursor** default to plugin-only installs and automatically prune stale standalone `crew*` duplicates from `~/.<harness>/skills/` unless you explicitly pass `--mirror-skills`.

## Where Files Are Installed

| Harness | Destination |
| :--- | :--- |
| **Antigravity CLI** | `~/.gemini/config/plugins/crew-flashmob/` (skills-only in `1x` mode) + `rules/AGENTS.md` standby discovery bridge + fenced rule in `~/.gemini/GEMINI.md` |
| **Claude Code** | Plugin-only by default (under `~/.claude`, or `$CLAUDE_CONFIG_DIR` when set): `plugins/marketplaces/crew-flashmob/`, `plugins/cache/crew-flashmob/crew-flashmob/<ver>/`, `known_marketplaces.json`, `installed_plugins.json`, and `enabledPlugins` + `extraKnownMarketplaces` in `settings.json` (prunes stale `skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **OpenAI Codex** | Plugin-only by default (under `~/.codex`, or `$CODEX_HOME` when set): `plugins/cache/crew-flashmob/crew-flashmob/<ver>/` (with `openai.yaml`) + `[marketplaces.crew-flashmob]` & `[plugins."crew-flashmob@crew-flashmob"]` in `config.toml` (prunes stale `skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **Grok CLI** | Plugin-only by default: `~/.grok/installed-plugins/crew-flashmob-local/` + `registry.json` + `enabled` entry in `~/.grok/config.toml` (prunes stale `~/.grok/skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **Gemini CLI** | `~/.gemini/extensions/crew-flashmob/` |
| **Cursor** | Plugin-only by default: `~/.cursor/plugins/crew-flashmob/` (prunes stale `~/.cursor/skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **GitHub Copilot CLI** | `~/.copilot/plugins/crew-flashmob/` (or `$COPILOT_HOME/plugins/crew-flashmob/`) |
| **Pi / Oh My Pi** | `~/.pi/agent/skills/crew*` |
| **OpenCode** | `~/.config/opencode/skills/crew*` |
| **Crew Registry** | `$CREW_CONFIG_DIR/registry/personas/flashmob.json` + `$CREW_CONFIG_DIR/registry/presence.jsonl` (defaults to `${XDG_CONFIG_HOME:-~/.config}/crew/registry/`) |
| **CLI on PATH** | `~/.local/bin/crew-flashmob` and `~/.local/bin/crew-mob` executable shims (`.cmd` on Windows; written when `~/.local/bin` exists) |
