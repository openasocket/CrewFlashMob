# CrewFlashMob — Agent Instructions (`AGENTS.md`)

This repository packages the standalone **Crew Flashmob** coordinator skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`) and zero-dependency planner CLI (`bin/crew-flashmob.js`).

## Rules

- Keep `lib/flashmob.js` zero-dependency and parity-matched with `crew-core::flashmob`.
- Keep all plugin manifests and `scripts/install-all.js` safe against symlinks (`lstatSync` fail-closed) and atomic on writes.
- Antigravity installs default to `1x` skills-only mode (`--antigravity-mode=skills`) with a clean reversible switch (`--antigravity-mode=agents`). Never call `define_subagent` or custom plugin agents on Antigravity.
- Keep CrewFlashMob 100% independent of the larger Crew desktop/Tauri repository so it can be versioned and released on its own schedule.
