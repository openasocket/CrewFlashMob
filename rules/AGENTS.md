<!-- crew-antigravity-bridge:start -->
# Crew Standby Personas (Antigravity Discovery)

Installed Crew plugins stay in standby (`disable-model-invocation: true`) under `~/.gemini/config/plugins/<role>/skills/` to keep `<skills>` compact.
- When `/crew`, `/<role>`, or a project's `AGENTS.md` activates a Crew persona (or for UX, architecture, review, or security passes), read `~/.gemini/config/plugins/<role>/skills/<skill>/SKILL.md` directly.
- Keep Antigravity on **1x** billing: never call `define_subagent` or custom plugin agents (4x); run inline or delegate via built-in `research` (read-only) / `self` (read/write) loading `skills/<skill>/SKILL.md` or `agents.disabled/<role>.md`.
<!-- crew-antigravity-bridge:end -->
