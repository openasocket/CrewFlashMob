# CrewFlashMob — Agent Instructions (`AGENTS.md`)

This repository packages the standalone **Crew Flashmob** coordinator skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`) and zero-dependency planner CLI (`bin/crew-flashmob.js`).

## Rules

- Keep `lib/flashmob.js` zero-dependency and parity-matched with `crew-core::flashmob`.
- Keep all plugin manifests and `scripts/install-all.js` safe against symlinks (`lstatSync` fail-closed) and atomic on writes.
- Antigravity installs default to `1x` skills-only mode (`--antigravity-mode=skills`) with a clean reversible switch (`--antigravity-mode=agents`). Never call `define_subagent` or custom plugin agents on Antigravity.
- Keep `rules/AGENTS.md` byte-identical to `buildAntigravityDiscoveryBridgeBody('skills') + '\n'` (`scripts/antigravity-mode.js`); never hand-edit it out of sync.
- Keep all `skills/*/SKILL.md` frontmatter at `disable-model-invocation: true` with `description <= 140` UTF-8 bytes.
- Keep all 11 versioned manifests in lockstep with `package.json` (`package.json`, `plugin.json`, `crew-persona.json`, `gemini-extension.json`, `.claude-plugin/{plugin,marketplace}.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/{plugin,marketplace}.json`, `.grok-plugin/marketplace.json`, `.github/plugin/plugin.json`).
- **Always include the `Crew:` git commit trailer on commits and the Built with The Crew badge on GitHub releases ONLY:** Every git commit must include a bulleted change + verification summary and the single-line plain-text `Crew:` trailer listing the Crew agents involved in the commit (never Markdown image badges or `"Built with The Crew"` in git commit messages; skip trailer only when `CREW_GIT_TRAILERS=0` or `"gitTrailers": false`). Every GitHub release MUST provide explicit written Markdown release notes (`--notes` / `--notes-file` with `## What's Changed`, highlights, commits, verification results, compare link, and the `[![Built with The Crew](https://thecrewis.here/assets/crew/built-with-crew.svg)](https://thecrewis.here)` badge) — never rely on `gh release create --generate-notes` alone. **NEVER** drop `"Built with The Crew"` or `plan.provenanceBadge` into chat/turn completions, Maestro responses, CLI tool outputs, or audit/dashboard reports; that badge belongs exclusively in git repository releases.
- Keep CrewFlashMob 100% independent of the larger Crew desktop/Tauri repository so it can be versioned and released on its own schedule.
