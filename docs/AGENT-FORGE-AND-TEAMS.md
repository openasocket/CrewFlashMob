---
type: guide
title: Agent Forge, Saved Teams & Interactive CLI Menu Guide
created: 2026-12-24
tags:
  - guide
  - domain-forge
  - teams
  - cli-menu
related:
  - '[[DOMAIN-FORGE-CONTRACT]]'
  - '[[LIMITS-AND-CAPS]]'
  - '[[TOON-FORMAT-CONTRACT]]'
---

# Agent Forge, Saved Teams & Interactive CLI Menu

CrewFlashMob ships with **16 built-in tech-startup personas** (`HeadHoncho`, `RainMaker`, `PropellerHead`, `NeckBeard`, `Hipster`, `EdgeLord`, `InfraSmith`, `StoryTeller`, `CloutChaser`, `UserChamp`, `RedLine`, `MeasureUp`, `PaceMaker`, `DealMaker`, `TinFoil`, `CipherPunk`).

When your work goes beyond those 16 specialists — or when you want to bottle a recurring roster of built-in personas + custom specialists and reuse them across runs — use **Dynamic Domain Expert Forge (Agent Forge)** and **Saved Crew Teams**.

---

## When to Use What

| Situation | Best Tool | Why |
| --- | --- | --- |
| Standard software feature, refactor, or security audit | Built-in Crew personas (`/crew plan`, `/crew-flashmob`, `/crew report`) | Zero setup; canonical 16-persona roster already covers architecture, engineering, UX, DevOps, security, legal, and GTM. |
| Task outside tech-startup roles (supply chain risk & resilience, enterprise procurement & RFP strategy, clinical biostatistics, 3D modeling, commercial contract review, M&A diligence) | **Agent Forge** (`topic-check`, `--forge confirm\|auto`, `agent keep`) | Automatically evaluates roster fit, reuses saved experts first, and scaffolds editable `.md` specialists paired with an independent read-only verifier. |
| You want a custom domain specialist you control directly | **Individual Custom Agents** (`crew-flashmob agent create\|tweak\|rename\|evolve`) | Create or customize plain `.md` specialists in `.crew/agents/` (project) or `$CREW_CONFIG_DIR/agents/` (global). |
| You repeatedly run the same combination of built-in + custom agents (e.g., *Vendor Risk & Procurement Squad*, *Enterprise Deal Desk*, *Supply Chain Continuity Team*) | **Saved Crew Teams** (`crew-flashmob team create` + `--team <id>`) | Persists a named multi-agent roster + default `prompt-weight`/`spark`/`forge` flags; invoke in one flag across `route`, `plan`, `brainstorm`, `audit-plan`, and `funnel`. |
| You want to browse, create, edit, rename, promote, or delete teams & agents without memorizing flags | **Interactive CLI Menu** (`crew-flashmob menu` or `/crew-teams`) | Guided menu in your terminal (`crew-flashmob menu`) or directly inside Claude Code, Codex, Antigravity, Cursor, Gemini, or Grok (`/crew-teams`). |

---

## Part 1: Dynamic Domain Expert Forge (Agent Forge)

### How Agent Forge Works

Agent Forge keeps idle context cost at **`0` bytes** and prevents agent bloat through a deterministic 4-step pipeline (full architecture contract: [`docs/DOMAIN-FORGE-CONTRACT.md`](DOMAIN-FORGE-CONTRACT.md)):

1. **Zero-Cost Fit Check (`crew-flashmob route`):** Before burning any planning tokens, `route` scans your saved `.crew/agents/*.md` and `$CREW_CONFIG_DIR/agents/*.md` at `$0.00` to see whether built-in personas or existing saved experts already cover the task.
2. **Tier-1 Succinct Topic-Check (`crew-flashmob topic-check`):** When a real domain gap exists (`topicCheckRecommended: true`), `topic-check --prompt "<goal>"` emits a compact `<= 4 KiB` prompt (listing all 16 built-ins plus any saved custom experts in compact TOON format so saved experts are reused first).
3. **Editable Markdown Scaffolding (`crew.agent.v1`):** Piping the structured `crew.topic-check.v1` response into `topic-check --parse - --scaffold --slug <slug>` writes plain, human-editable `.md` files under `.crew/flashmob/<slug>/forged/<id>.md`.
   - **Pure Domain Anchoring (`tooling_need: none`):** For advisory/analytical domains (enterprise procurement & RFP strategy, executive architecture review, contract redlining, clinical protocol design), forged personas anchor purely in domain frameworks, quantitative/qualitative invariants, and anti-patterns — never inventing fake CLI tools.
   - **Five Structural Archetypes & Smart Verifier Pairing:** Every forged specialist maps to `strategist` (`P25`), `investigator` (`P40`), `producer` (`P45`), `verifier` (`P65`, strictly read-only), or `synthesizer` (`P80`). Lightweight advisory experts pair with built-in `EdgeLord` or `RedLine`; high-stakes/quantitative/technical specialists automatically get an independent read-only domain `verifier` (`author !== verifier`).
   - **Confirmation Gate (`--forge confirm` default):** Before launching workers, the coordinator shows a compact roster confirmation card so you can approve, edit the `.md` files, or swap agents. Use `--forge auto` to skip confirmation or `--forge off` to disable forging.
4. **Persist, Refine & Evolve:** Keep any useful draft across runs (`agent keep`), tweak its invariants (`agent tweak`), or pull verified lessons from `.crew/lessons.jsonl` into the agent (`agent evolve --apply`).

### 3-Tier Agent Overlay Registry (`session` > `project` > `global`)

| Precedence | Scope | Directory | Purpose |
| ---: | --- | --- | --- |
| **1 (Highest)** | `session` | `<repo>/.crew/flashmob/<slug>/forged/<id>.md` | Ephemeral draft scaffolded for a single run. |
| **2** | `project` | `<repo>/.crew/agents/<id>.md` | Repo-scoped specialist (committable & shareable with your team). |
| **3 (Lowest)** | `global` | `$CREW_CONFIG_DIR/agents/<id>.md` | Personal cross-repo specialist library available in every workspace. |

- **Edit Protection:** Once you tweak or hand-edit a `.md` agent file (`origin: edited` or modified `content_hash`), future forge runs refuse to overwrite it (`EDITED_AGENT_PROTECTED`) unless `--force` is passed.
- **Standby Lazy-Loading Guarantee:** Every forged `.md` file enforces `disable-model-invocation: true`, is never copied into global `<skills>` or `--plugin-dir`, and is loaded JIT via direct `Read` only by the slice assigned to it (on Antigravity `1×` billing: `self` for writable slices, `research` for read-only verifiers — never `define_subagent`).

### Individual Agent CLI Commands

```bash
# List all discovered custom/forged agents (JSON or token-saving TOON)
crew-flashmob agent list
crew-flashmob agent list --format toon

# Inspect an agent's full Markdown persona
crew-flashmob agent show supply-chain-auditor

# Create a custom domain agent directly (without waiting for topic-check)
crew-flashmob agent create rfp-strategist \
  --handle RFPStrategist \
  --domain enterprise.procurement-rfp \
  --archetype strategist \
  --tooling none \
  --focus "Enterprise vendor TCO, SLA/exit-clause trade-offs, security questionnaire alignment, and renewal leverage" \
  --add-invariant "Quantify 3-year switching cost and lock-in risk before recommending a single-vendor award." \
  --scope project

# Promote an ephemeral session draft into your repo (.crew/agents/) or globally ($CREW_CONFIG_DIR/agents/)
crew-flashmob agent keep supply-chain-auditor --scope project
crew-flashmob agent keep supply-chain-auditor --scope global

# Tweak invariants, anti-patterns, frameworks, skills, lens, or tooling
crew-flashmob agent tweak supply-chain-auditor \
  --add-invariant "Verify Tier-2 sub-supplier concentration before signing off on single-region failover." \
  --add-antipattern "Never treat nominal vendor lead-time averages as resilient without checking P95 port/customs tails."

# Rename an agent's display handle and/or ID slug
crew-flashmob agent rename rfp-strategist --to-id procurement-lead --handle ProcurementLead --scope project

# Pull verified lessons from .crew/lessons.jsonl into the agent's invariants
crew-flashmob agent evolve supply-chain-auditor
crew-flashmob agent evolve supply-chain-auditor --apply

# Export / import across machines or repositories
crew-flashmob agent export supply-chain-auditor --out ./supply-chain-auditor.md
crew-flashmob agent import ./supply-chain-auditor.md --scope global

# Delete from an explicit scope
crew-flashmob agent delete supply-chain-auditor --scope project
```

---

## Part 2: Reusable Saved Crew Teams (`crew.team.v1`)

### How Saved Teams Work

Saved Teams let you persist named, reusable multi-agent rosters mixing **any combination of the 16 built-in Crew personas and your saved custom/forged `.md` agents** (`1..16` members per team).

Teams use the same human-editable single-file Markdown pattern (`crew.team.v1`) across a **2-tier overlay registry** (`project` > `global`):

| Precedence | Scope | Directory | Purpose |
| ---: | --- | --- | --- |
| **1 (Highest)** | `project` | `<repo>/.crew/teams/<id>.md` | Repository-level team presets (committable in git for collaborators). |
| **2 (Lowest)** | `global` | `$CREW_CONFIG_DIR/teams/<id>.md` | Personal reusable teams available across all repositories. |

Key guarantees:
- **Canonical `pipelinePriority` Ordering:** No matter what order you list members in, resolving a team always sorts members by canonical Crew Universe `pipelinePriority` (`HeadHoncho` → `RainMaker` → `PropellerHead` → builders/specialists → read-only verifiers `EdgeLord` / `RedLine` / `TinFoil` / forged `verifier` archetypes). Read-only verifiers never lead decomposition or Brainstorm Wave 1.
- **Optional Run Defaults:** A team can store default `default_prompt_weight` (`ultra-lean|lean|guided|strict`), `default_spark` (`auto|on|off`), and `default_forge` (`confirm|auto|off`) values. Explicit CLI flags always override team defaults.
- **Missing-Member Visibility:** If a team references a custom `.md` agent that isn't installed in the current repo/global store, `team show` and `--team` report `missingCustomMembers[]` clearly so nothing fails silently.

### Team CLI Commands

```bash
# Create a team mixing built-in Crew personas + saved forged agents
crew-flashmob team create vendor-resilience \
  --name "Supply Chain & Procurement Squad" \
  --members rainmaker,propellerhead,supply-chain-auditor,continuity-reviewer \
  --domain operations.supply-chain-risk \
  --description "Supplier concentration auditing, lead-time bottleneck triage, and independent continuity review" \
  --prompt-weight lean \
  --spark on \
  --scope project

# List saved teams (human, JSON, or TOON)
crew-flashmob team list
crew-flashmob team list --format toon

# Inspect a team (shows canonical priority order + any missing custom members)
crew-flashmob team show vendor-resilience

# Edit members, name, description, domain, notes, or defaults
crew-flashmob team edit vendor-resilience \
  --add-member redline \
  --remove-member propellerhead \
  --description "Quarterly vendor resilience, SLA compliance, and continuity verification"

# Rename display name and/or ID slug
crew-flashmob team rename vendor-resilience --to-id vendor-risk-review --name "Vendor Risk Review Squad" --scope project

# Promote / copy between project and global tiers
crew-flashmob team keep vendor-risk-review --scope global

# Export / import team Markdown across repos or teammates
crew-flashmob team export vendor-risk-review --out ./vendor-risk-review.md
crew-flashmob team import ./vendor-risk-review.md --scope project

# Delete from an explicit scope
crew-flashmob team delete vendor-risk-review --scope project
```

### Using a Saved Team in Any Crew Workflow (`--team <id>`)

Once saved, pass `--team <id>` to any planning, routing, brainstorming, or auditing command:

```bash
# Route a task using the team's members and default prompt-weight/spark/forge settings
crew-flashmob route --team vendor-resilience --task-type audit --prompt "Audit Tier-1 and Tier-2 supplier failover coverage" --json

# Brainstorm with your saved team's lenses (verifiers stay strictly out of Wave 1 divergence)
crew-flashmob brainstorm plan --team vendor-resilience --prompt "Rethink regional dual-sourcing strategy before peak season" --json

# Run a read-only audit or 3-stage funnel scoped to a saved team
crew-flashmob audit-plan --team vendor-resilience --target data,reports --json
crew-flashmob funnel plan --stage 2 --team vendor-resilience --format toon
crew-flashmob funnel pr-plan --base origin/main --team vendor-resilience --json

# Attach a saved team (and its defaults) to a Flashmob plan
crew-flashmob plan --team vendor-resilience --json < request.json
```

---

## Part 3: Interactive CLI Menu & `/crew-teams` Slash Command

You can manage **both Teams and Individual Agents** interactively in two ways:

### Option A: Inside Any AI Coding CLI (`/crew-teams`)

Installed across **Claude Code, OpenAI Codex, Antigravity CLI, Cursor, Gemini CLI, Grok CLI, GitHub Copilot CLI, Pi, and OpenCode** via `node scripts/install-all.js`:

- Invoke **`/crew-teams`** (or **`/crew teams`** / **`/crew agents`**).
- The coordinator loads your current saved teams and custom agents at `$0.00` (`--format toon`), presents an interactive menu right in chat, and executes the exact deterministic `crew-flashmob team` / `crew-flashmob agent` commands (always confirming before any `delete`).

### Option B: Standalone Terminal Menu (`crew-flashmob menu`)

Run directly in any TTY terminal:

```bash
crew-flashmob menu                    # Opens main Teams & Agents Manager
crew-flashmob manage                  # Alias for `menu`
crew-flashmob team menu               # Jumps straight to Manage Teams
crew-flashmob agent menu              # Jumps straight to Manage Individual Agents
```

From the menu you can:
- **Teams:** List, Create, Inspect (with canonical priority order), Edit (name, description, domain, add/remove members), Rename (display name or ID), Promote (`project` ↔ `global`), Export, and Delete (with confirmation).
- **Individual Agents:** List, Create, Inspect, Edit/Tweak, Rename (handle or ID), Keep/Promote (`session`/`project` → `project`/`global`), Evolve from lessons, Export, and Delete (with confirmation).
- **Built-in Personas:** Browse all 16 official Crew personas with their IDs, handles, priorities, and roles as a quick reference when composing teams.

---

## Security, Privacy & Caps

- **Zero-Dependency & Fail-Closed:** All parsing is strictly linear $O(N)$ with zero external npm dependencies; all disk I/O uses `lib/fs-safe.js` (`assertNoAncestorSymlinks`, `O_NOFOLLOW`, atomic `0o600` writes, exclusive `.lock` serialization, `0o700` directories).
- **Strict Two-Axis Caps (`docs/LIMITS-AND-CAPS.md`):**
  - **Axis A (LLM stdout):** `MAX_FORGE_OUTPUT_BYTES = 8192 B`, `MAX_TEAM_OUTPUT_BYTES = 8192 B`, `MAX_TOPIC_CHECK_PROMPT_BYTES = 4096 B`, `MAX_FORGED_DIRECTIVE_BYTES = 512 B`.
  - **Axis B (Disk / Registry):** `MAX_FORGED_AGENT_FILE_BYTES = 16384 B`, `MAX_TEAM_FILE_BYTES = 16384 B`, `MAX_CUSTOM_AGENTS_PER_TIER = 128`, `MAX_TEAMS_PER_TIER = 128`, `MAX_TEAM_MEMBERS = 16`, `MAX_FORGED_SLICES_PER_PLAN = 4`.
- **Privacy-First Demand Telemetry (`OFF` by default):** Local agent reuse counts stay on your machine unless you explicitly opt in (`crew-flashmob telemetry share on`), and `crew-flashmob feedback nominate <id>` lets you draft a scrubbed domain nomination without enabling telemetry sharing.
