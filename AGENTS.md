# CrewFlashMob — Agent Instructions (`AGENTS.md`)

This repository packages the standalone **Crew Flashmob** coordinator skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`) and zero-dependency planner CLI (`bin/crew-flashmob.js`).

## Rules

- Keep `lib/flashmob.js` zero-dependency and parity-matched with `crew-core::flashmob`.
- Keep all plugin manifests and `scripts/install-all.js` safe against symlinks (`lstatSync` fail-closed) and atomic on writes.
- Antigravity installs default to `1x` skills-only mode (`--antigravity-mode=skills`) with a clean reversible switch (`--antigravity-mode=agents`). Never call `define_subagent` or custom plugin agents on Antigravity.
- Keep `rules/AGENTS.md` byte-identical to `buildAntigravityDiscoveryBridgeBody('skills') + '\n'` (`scripts/antigravity-mode.js`); never hand-edit it out of sync.
- Keep all `skills/*/SKILL.md` frontmatter at `disable-model-invocation: true` with `description <= 140` UTF-8 bytes.
- Keep all 11 versioned manifests in lockstep with `package.json` (`package.json`, `plugin.json`, `crew-persona.json`, `gemini-extension.json`, `.claude-plugin/{plugin,marketplace}.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/{plugin,marketplace}.json`, `.grok-plugin/marketplace.json`, `.github/plugin/plugin.json`).
- Keep CrewFlashMob 100% independent of the larger Crew desktop/Tauri repository so it can be versioned and released on its own schedule.
