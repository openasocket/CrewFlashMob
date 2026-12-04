# Installing CrewFlashMob (Standalone)

CrewFlashMob installs directly into every detected local AI coding harness without requiring the full Crew Desktop/Rust application.

## Prerequisites

- Node.js `>= 18`
- At least one supported harness installed (`agy`, `claude`, `codex`, `grok`, `cursor`, `gemini`, `copilot`, `pi`, `opencode`)
- Recommended: one or more installed Crew persona plugins (`neckbeard`, `propellerhead`, `rainmaker`, `hipster`, `edgelord`, etc.)

## One-Command Multi-Harness Install

```bash
node scripts/install-all.js
```

### Options

```text
--dry-run                             Inspect detected harnesses without writing files
--harness <id[,id...]>                Limit install to specific harness(es) (repeatable/CSV; alias: --harnesses): claude, codex, copilot, grok, antigravity, gemini, pi, opencode, cursor
--antigravity-mode=<skills|agents>    Antigravity billing mode (default: skills for 1x quota)
--antigravity-skills                  Shorthand for --antigravity-mode=skills (1x default)
--antigravity-agents                  Shorthand for --antigravity-mode=agents (reversible rollback)
--mirror-skills                       Also copy skills into ~/.<harness>/skills/ for Claude Code, Codex, Grok, and Cursor (off by default to prevent duplicates)
--no-bin-link                         Skip creating ~/.local/bin/crew-flashmob and crew-mob links
--no-pull                             Skip git pull --ff-only before syncing
--json                                Emit machine-readable JSON summary
-h, --help                            Show usage
```

> **Plugin-only default (no duplicate skills):** **Claude Code**, **OpenAI Codex**, **Grok CLI**, and **Cursor** default to plugin-only installs and automatically prune stale standalone `crew*` duplicates from `~/.<harness>/skills/` unless you explicitly pass `--mirror-skills`.

## Where Files Are Installed

| Harness | Destination |
| :--- | :--- |
| **Antigravity CLI** | `~/.gemini/config/plugins/crew-flashmob/` (skills-only in `1x` mode) + fenced rule in `~/.gemini/GEMINI.md` |
| **Claude Code** | Plugin-only by default: `~/.claude/plugins/marketplaces/crew-flashmob/`, `~/.claude/plugins/cache/crew-flashmob/crew-flashmob/<ver>/`, `known_marketplaces.json`, `installed_plugins.json`, and `enabledPlugins` in `~/.claude/settings.json` (prunes stale `~/.claude/skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **OpenAI Codex** | Plugin-only by default: `~/.codex/plugins/cache/crew-flashmob/crew-flashmob/<ver>/` (with `openai.yaml`) + `[marketplaces.crew-flashmob]` & `[plugins."crew-flashmob@crew-flashmob"]` in `~/.codex/config.toml` (prunes stale `~/.codex/skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **Grok CLI** | Plugin-only by default: `~/.grok/installed-plugins/crew-flashmob-local/` + `registry.json` + `enabled` entry in `~/.grok/config.toml` (prunes stale `~/.grok/skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **Gemini CLI** | `~/.gemini/extensions/crew-flashmob/` |
| **Cursor** | Plugin-only by default: `~/.cursor/plugins/crew-flashmob/` (prunes stale `~/.cursor/skills/crew*` duplicates unless `--mirror-skills` is passed) |
| **GitHub Copilot CLI** | `~/.copilot/plugins/crew-flashmob/` (or `$COPILOT_HOME/plugins/crew-flashmob/`) |
| **Pi / Oh My Pi** | `~/.pi/agent/skills/crew*` |
| **OpenCode** | `~/.config/opencode/skills/crew*` |
| **Crew Registry** | `$CREW_CONFIG_DIR/registry/personas/flashmob.json` + `$CREW_CONFIG_DIR/registry/presence.jsonl` (defaults to `${XDG_CONFIG_HOME:-~/.config}/crew/registry/`) |
| **CLI on PATH** | `~/.local/bin/crew-flashmob` and `~/.local/bin/crew-mob` (when `~/.local/bin` exists) |
