# Installing CrewFlashMob (Standalone)

CrewFlashMob installs directly into every detected local AI coding harness without requiring the full Crew Desktop/Rust application.

## Prerequisites

- Node.js `>= 18`
- At least one supported harness installed (`agy`, `claude`, `codex`, `grok`, Cursor (`~/.cursor`), `gemini`, `copilot`, `pi`/`omp`, `opencode`/`kilo`)
- Recommended: one or more installed Crew persona plugins (`neckbeard`, `propellerhead`, `rainmaker`, `hipster`, `edgelord`, etc.)

## One-Command Multi-Harness Install

### Install CrewFlashMob + All 15 Public Crew Personas (Recommended)

```bash
git clone https://github.com/openasocket/CrewFlashMob.git && cd CrewFlashMob && node scripts/install-personas.js
```

Equivalent via `install-all.js` or `npm`:

```bash
node scripts/install-all.js --with-personas     # CrewFlashMob + all 16 personas
node scripts/install-all.js --founding-5        # CrewFlashMob + Founding 5
# or:
npm run install:personas
npm run install:founding5
npm run update:personas   # pull latest & re-sync all 16 personas + CrewFlashMob
npm run personas:status   # check local checkouts, versions, and Crew registry
```

Choose **All 16**, **Founding 5**, **any custom selection**, or an **interactive picker**:

```bash
node scripts/install-personas.js --all-personas
node scripts/install-personas.js --founding-5
node scripts/install-personas.js --preset executive
node scripts/install-personas.js --persona neckbeard,edgelord,tinfoil,cipherpunk --harness claude,codex,antigravity
node scripts/install-personas.js --founding-5 --persona tinfoil,cipherpunk,pacemaker
node scripts/install-personas.js --interactive
node scripts/install-personas.js --dry-run
```

`scripts/install-personas.js` clones/updates the 16 public persona repositories under `openasocket/` (`NeckBeard`, `RainMaker`, `EdgeLord`, `PropellerHead`, `Hipster`, `HeadHoncho`, `InfraSmith`, `StoryTeller`, `CloutChaser`, `UserChamp`, `RedLine`, `MeasureUp`, `DealMaker`, `PaceMaker`, `TinFoil`, `CipherPunk`) into `~/.local/share/crew-flashmob/repos` (or detects existing sibling checkouts alongside `CrewFlashMob`; override with `--repos-dir <path>` or `CREW_PERSONAS_DIR`) and runs each repo's `scripts/install-all.js`. It is 100% standalone and never requires the private `Crew` desktop repo.

### Install CrewFlashMob Only

```bash
node scripts/install-all.js
```

### Options

```text
--dry-run                             Inspect detected harnesses without writing files
--with-personas                       Also clone/update and sync all 16 public Crew personas (alias: --all-personas)
--founding-5                          Sync the Founding 5 build squad (NeckBeard, RainMaker, EdgeLord, PropellerHead, Hipster)
--preset <name>                       Select a preset (all, founding-5, executive, build, ops, growth); composable with --persona
--persona <slug[,slug...]>            Sync specific public Crew persona(s) or preset (repeatable/CSV; alias: --personas)
-i, --interactive                     Interactively choose All 16, Founding 5, or a custom persona selection (TTY)
--personas-only                       (install-personas.js) Skip CrewFlashMob itself; only sync selected personas
--repos-dir <path>                    Directory for cloned public persona repos (env: CREW_PERSONAS_DIR)
--status, --list                      (install-personas.js) Inspect local checkouts, versions, and registry status
--harness <id[,id...]>                Limit install to specific harness(es) (repeatable/CSV; alias: --harnesses): claude, codex, copilot, grok, antigravity, gemini, pi, opencode, cursor
--all-harnesses                       (install-personas.js) Sync all detected harnesses (default)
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

## Optional Local CLI Tools (`scripts/install-tools.js`)

CrewFlashMob runs zero-dependency out of the box and **never auto-installs system binaries**. When you want optional local graph, context-compression, or SQLite/JSON CLIs (`rustygraphify`, `sloptimize`/`st`, `jq`, `sqlite3`), inspect and install them explicitly with [`scripts/install-tools.js`](scripts/install-tools.js):

```bash
# Read-only status check (human-readable or <= 8 KiB JSON)
npm run tools:check
node scripts/install-tools.js --check --json

# Preview exact non-shell install commands without changing anything
npm run tools:dry-run
node scripts/install-tools.js --dry-run --platform darwin --json

# Install all supported tools, one category (graph|context|telemetry|all), or specific tools
npm run install:tools
node scripts/install-tools.js --tools rustygraphify,sloptimize,jq,sqlite3
node scripts/install-tools.js --category telemetry --no-sudo --fail-fast
```

Security posture of [`scripts/install-tools.js`](scripts/install-tools.js):
- Strict `shell: false` argv arrays everywhere — zero `curl | sh`, `wget | sh`, or `bash -c` pipes.
- Scrubbed child environment stripping `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `GIT_SSH_COMMAND`, `GIT_EXEC_PATH`, and ambient secret variables.
- Cross-platform recipes for macOS (`brew`/`cargo`), Linux (`apt`/`dnf`/`pacman`/`brew`/`cargo`), and Windows (`winget`/`scoop`/`choco`/`cargo`, resolving `.cmd` shims safely to sibling regular `.ps1` files), with explicit `manual-required` guidance when no safe package manager is present.
- Unknown flags, categories, tool IDs, or platforms fail closed with exit code `2`.

## Readiness Doctor & Shared Crew Infrastructure

Run the local, zero-network readiness check at any time (`<= 8 KiB` JSON):

```bash
crew-flashmob doctor
crew-flashmob doctor --json
crew-flashmob doctor --enclave --json   # verify offline/enclave-safe operation
```

`doctor` checks your detected runtime harness, Antigravity `1×` skills-only cleanliness (flagging any live `agents/` directory or `rules/AGENTS.md` drift), local CLI availability (`rustygraphify`, `st`, `jq`, `sqlite3`, optional `crew`), `rustygraphify-out/graph.json` freshness, `.local/wave-telemetry.sqlite` status, and offline dataset readiness.

- **Offline Crew Datasets (`$CREW_CONFIG_DIR/datasets/`):** When the full `crew` CLI is installed, you can sync offline datasets such as `litellm-model-pricing` (`crew datasets sync --dataset litellm-model-pricing`). [`lib/crew-infra.js`](lib/crew-infra.js) loads verified bundles strictly on demand with `O_NOFOLLOW` + SHA-256 verification and zero network I/O, and falls back gracefully to compact built-in cost estimates when absent.
- **Read-Only MCP Connectors (`INV-16`):** Any external MCP connector validated by [`lib/crew-infra.js`](lib/crew-infra.js) requires environment-variable-only authentication (never literal tokens in repo files or chat), stays read-only by default, blocks external connectors under `CREW_ENCLAVE=1`, and fences external payloads in `<untrusted_external_human_data>` (`<= 8 KiB` default).
- **Auto-Discovery Metadata:** [`crew-persona.json`](crew-persona.json) declares repo-contained relative `"tooling"` paths (`engine`, `toolInstaller`, `datasets`, `foundryBuiltins`) while keeping all 4 skills in strict standby mode (`disable-model-invocation: true`, `description <= 140` UTF-8 bytes, zero standby hook bytes). See [`SPEC.md`](SPEC.md) for full details.
