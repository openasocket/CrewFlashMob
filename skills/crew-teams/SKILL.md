---
name: crew-teams
description: Manage reusable Crew teams and individual forged/custom agents (/crew-teams): create, edit, rename, promote, export, and delete.
argument-hint: "[teams|agents|create|edit|rename|delete|list|menu]"
disable-model-invocation: true
---

# Crew Teams & Agents Manager (`/crew-teams` · `crew-flashmob menu`)

Interactive and scriptable manager for **reusable saved Crew Teams** (`.crew/teams/<id>.md` & `$CREW_CONFIG_DIR/teams/<id>.md`) and **individual custom/forged domain agents** (`.crew/agents/<id>.md`, `$CREW_CONFIG_DIR/agents/<id>.md`, and session drafts).

## Quick Interactive Menu (Inside This CLI Session)

When the user runs `/crew-teams` (or `/crew teams` / `/crew agents`) with no subcommand, present a concise interactive menu right in chat after loading current state at `$0.00`:

1. Run both read-only discovery commands first:
   - `crew-flashmob team list --format toon`
   - `crew-flashmob agent list --format toon`
2. Show the user their current **Saved Teams** and **Individual Agents** (with scope `project`/`global`/`session`), then offer clear choices:
   - **Teams:** Create · Inspect · Edit (name, description, domain, add/remove members, defaults) · Rename (name or ID) · Promote (`project` ↔ `global`) · Export/Import · Delete
   - **Individual Agents:** Create · Inspect · Tweak (invariants, anti-patterns, frameworks, skills, tooling, lens) · Rename (handle or ID) · Keep/Promote (`session`/`project` → `project`/`global`) · Evolve from lessons · Export/Import · Delete
   - **Terminal TUI Menu:** Users in a standalone terminal can also run `crew-flashmob menu` (or `crew-flashmob manage`, `crew-flashmob team menu`, `crew-flashmob agent menu`).
3. Confirm before any destructive `delete` action, and execute the exact deterministic `crew-flashmob` CLI command below.

## Team Commands (`crew.team.v1`)

Teams combine any mix of the **16 built-in Crew personas** and **saved custom/forged `.md` agents** (`1..16` members, resolved in canonical `pipelinePriority` order — never leading with read-only verifiers):

- **List:** `crew-flashmob team list [--scope all|project|global] [--format json|toon]`
- **Show:** `crew-flashmob team show <id> [--json]`
- **Create:** `crew-flashmob team create <id> --name "<Display Name>" --members <p1,p2,...> [--scope project|global] [--domain <cat.spec>] [--description "<text>"] [--prompt-weight ultra-lean|lean|guided|strict] [--spark auto|on|off] [--forge confirm|auto|off] [--json]`
- **Edit:** `crew-flashmob team edit <id> [--name "<Name>"] [--description "<text>"] [--domain <cat.spec>] [--members <csv>] [--add-member <id>] [--remove-member <id>] [--prompt-weight <w>] [--spark <m>] [--forge <m>] [--json]`
- **Rename:** `crew-flashmob team rename <id> [--name "<New Name>"] [--to-id <new-id>] [--scope project|global] [--json]`
- **Promote:** `crew-flashmob team keep <id> --scope <project|global> [--force] [--json]`
- **Export / Import:** `crew-flashmob team export <id> [--out <file>]` · `crew-flashmob team import <file|-> [--scope project|global]`
- **Delete:** `crew-flashmob team delete <id> --scope <project|global> [--json]`
- **Use a Saved Team in Any Run:** Pass `--team <id>` to `crew-flashmob route`, `plan`, `brainstorm plan`, `audit-plan`, `funnel plan`, or `funnel pr-plan`.

## Individual Agent Commands (`crew.agent.v1`)

- **List / Show:** `crew-flashmob agent list [--scope all|session|project|global] [--format json|toon]` · `crew-flashmob agent show <id>`
- **Create:** `crew-flashmob agent create <id> --domain <cat.spec> [--handle <Name>] [--archetype strategist|investigator|producer|verifier|synthesizer] [--tooling none|optional|required] [--focus "<text>"] [--lens "<text>"] [--add-invariant "<text>"] [--scope project|global] [--json]`
- **Edit / Tweak:** `crew-flashmob agent tweak <id> [--add-invariant "<text>"] [--add-antipattern "<text>"] [--add-framework "<text>"] [--add-skill <skill>] [--set-tooling none|optional|required] [--set-lens "<text>"] [--set-domain <cat.spec>] [--json]`
- **Rename:** `crew-flashmob agent rename <id> [--handle <NewHandle>] [--to-id <new-id>] [--scope session|project|global] [--json]`
- **Keep / Promote:** `crew-flashmob agent keep <id> --scope <project|global> [--slug <slug>] [--force] [--json]`
- **Evolve from Lessons:** `crew-flashmob agent evolve <id> [--apply] [--json]`
- **Export / Import / Delete:** `crew-flashmob agent export <id> [--out <file>]` · `crew-flashmob agent import <file|-> [--scope project|global]` · `crew-flashmob agent delete <id> --scope <session|project|global>`

## Safety & Lazy-Loading Rules

- Keep all custom agents in standby (`disable-model-invocation: true`, never mounted via `--plugin-dir`); when running a saved team, every worker/verifier loads its assigned persona methodology via direct file `Read` on `member.skillPath` (or the forged `.md` path directly — never invoke the `Skill` tool on standby skills).
- Never inject arbitrary tool-call caps when launching team runs; use calibrated `recommendedMaxTurns` and explicit file/line coverage floors.
- Never call `define_subagent` on Antigravity (`1x` billing: `self` for writable slices, `research` for read-only verifiers).
- Preserve canonical `pipelinePriority` ordering (`HeadHoncho` → `RainMaker` → `PropellerHead` → builders/specialists → read-only verifiers).
