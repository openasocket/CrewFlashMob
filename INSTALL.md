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
--harness <id[,id...]>                Limit install to specific harness(es): claude, codex, antigravity, grok, gemini, cursor, copilot, pi, opencode
--antigravity-mode=<skills|agents>    Antigravity billing mode (default: skills for 1x quota)
--antigravity-skills                  Shorthand for --antigravity-mode=skills (1x default)
--antigravity-agents                  Shorthand for --antigravity-mode=agents (reversible rollback)
--no-bin-link                         Skip creating ~/.local/bin/crew-flashmob and crew-mob links
--no-pull                             Skip git pull --ff-only before syncing
--json                                Emit machine-readable JSON summary
-h, --help                            Show usage
```

## Where Files Are Installed

| Harness | Destination |
| :--- | :--- |
| **Antigravity CLI** | `~/.gemini/config/plugins/crew-flashmob/` (skills-only in `1x` mode) + fenced rule in `~/.gemini/GEMINI.md` |
| **Claude Code** | `~/.claude/plugins/marketplaces/crew-flashmob/`, `~/.claude/plugins/cache/crew-flashmob/crew-flashmob/<ver>/`, plus `enabledPlugins` in `~/.claude/settings.json` |
| **OpenAI Codex** | `~/.codex/plugins/cache/crew-flashmob/crew-flashmob/<ver>/` + `[marketplaces.crew-flashmob]` & `[plugins."crew-flashmob@crew-flashmob"]` in `~/.codex/config.toml` + `~/.codex/skills/crew*` |
| **Grok CLI** | `~/.grok/installed-plugins/crew-flashmob-local/` + `enabled` entry in `~/.grok/config.toml` + `~/.grok/skills/crew*` |
| **Gemini CLI** | `~/.gemini/extensions/crew-flashmob/` |
| **Cursor** | `~/.cursor/plugins/crew-flashmob/` |
| **CLI on PATH** | `~/.local/bin/crew-flashmob` and `~/.local/bin/crew-mob` (when `~/.local/bin` exists) |
