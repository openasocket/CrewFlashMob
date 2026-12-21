---
name: crew-brainstorm
description: First-principles multi-lens Crew brainstorm (/crew-brainstorm) and toggleable Micro-Spark sub-method for ideas, remixes, and blind spots.
argument-hint: "<idea, situation, or --mode balanced|refine|first-principles --depth fast|standard|deep>"
disable-model-invocation: true
---

# Crew Brainstorm (`/crew-brainstorm` · `crew-flashmob brainstorm`)

Lightweight, read-only, first-principles multi-lens brainstorming for generating valuable additions, modifications, adjacent reframes, and blind-spot questions — without heavy build/audit machinery (no file locks, worktrees, diff gates, 1:4 build verifiers, or numeric readiness scores).

## Wave Lifecycle (Divergent -> Remix -> Curate)

1. **Stage 0 — First-Principles Strip-Down (`$0.00`):** Run `crew-flashmob brainstorm plan --prompt "<situation>" [--mode balanced|refine|first-principles] [--depth fast|standard|deep] [--with-critique] [--write-artifacts] --json` to extract the irreducible `GOAL`, non-negotiable `HARD_CONSTRAINTS` (`HC1..HC5`), and challengeable `SOFT_ASSUMPTIONS` (`A1..A5`). Works purely prompt-only (no repo required) or with optional `--target <dir>` grounding.
2. **Wave 1 — Blind Divergence (Parallel, Isolated, `writes: false`):** Spawn the 3–5 planned lenses (`RainMaker`, `PropellerHead`, `Hipster`, `UserChamp`, plus kept/forged non-verifier domain experts via their `microspark_lens` — strictly respecting canonical `pipelinePriority`; adversarial/audit personas `EdgeLord`, `TinFoil`, `RedLine`, `CipherPunk`, and forged `verifier` archetypes NEVER lead Wave 1). Each persona loads its methodology via direct file `Read` on `member.skillPath` (or the forged `.md` path directly — never invoke the `Skill` tool on standby skills and never mount forged `.md` files into `--plugin-dir`) and emits concise `IDEA` (`addition`, `modification`, `first_principles`, `adjacent`, `inversion` tagged with `breaks=A#|none`) and `QUESTION` lines without seeing peers.
3. **Wave 2 — Cross-Pollination & Constructive Sharpening (Omitted under `--depth fast`):** Spawn 2–3 Wave 2 personas (`RainMaker`, `PropellerHead`, kept/forged domain experts via `microspark_lens`, plus optional `EdgeLord`/`RedLine` or forged `verifier` archetypes ONLY in Wave-2 hard-constraint `SHARPEN` when `--with-critique` / domain verification is active) to read Wave 1 posts and emit `BUILD_ON` hybrids and hard-constraint `SHARPEN` tweaks (never reject an idea for breaking a soft convention).
4. **Synthesize, Deepen & Promote:**
   - Synthesize: `crew-flashmob brainstorm synthesize --name <slug> [--out .crew/brainstorm/<slug>/ideas.md] --json` clusters ideas into Direct Modifications, High-Leverage Additions, First-Principles Reframes, Adjacent Opportunities, and Open Questions (ranked by cross-persona resonance; zero readiness score).
   - Interactive Deepen: `crew-flashmob brainstorm deepen --name <slug> --picks IDEA-01,IDEA-02 --steer "<direction>" --json`.
   - Graduate to Build: `crew-flashmob brainstorm promote --name <slug> --picks IDEA-01 --json` emits a `FlashmobRequest` ready for `/crew-plan` or `crew-flashmob plan`.

## Embedded Micro-Spark Sub-Method & Persona Toggle

Micro-Sparks are 1-shot, zero-tool, read-only first-principles checks (`<= 512 B` directive, `0 B` when disabled) supported across all 16 Crew personas both **standalone** and inside `/crew` / CrewFlashMob waves (`route`, Funnel Stage 1→2, `dispatch_repair`, and `plan --spark on`).

- **Check / Toggle globally or per persona (`$CREW_CONFIG_DIR/microspark.json`):**
  - `crew-flashmob microspark status --json`
  - `crew-flashmob microspark enable|disable|toggle [--persona <id|csv>] [--mode auto|on|off] [--standalone|--no-standalone] --json`
  - `crew-flashmob microspark persona-contract [--persona <id|all>] --json`
  - `crew-flashmob microspark plan --context audit|testing|architecture|repair|pr-review|standalone --prompt "<text>" --json`

## Dynamic Domain Expert Lenses (Forged & Saved Experts)

- Kept/forged domain experts (`.crew/agents/`, `$CREW_CONFIG_DIR/agents/`, or `.crew/flashmob/<slug>/forged/`) join Wave 1, Wave 2, and `--spark` through their `microspark_lens` frontmatter, while forged `verifier` archetypes stay strictly restricted to Wave-2 `SHARPEN` (never Wave-1 divergence).
- When `crew-flashmob route --json` reports `topicCheckRecommended: true` (or the prompt sits clearly outside the 16 built-in tech-startup personas and no explicit `/persona` was invoked, unless `--forge off`), run `crew-flashmob topic-check --prompt "<goal>" --json`, answer the Tier-1 check, and pipe it into `crew-flashmob topic-check --parse - --scaffold --slug <slug> --json`. Under default `--forge confirm`, show the compact roster confirmation card (kept built-ins + forged `.md` paths, archetypes, invariants, paired verifiers) before spawning; under `--forge auto`, proceed directly. After completion, remind the user in 1 concise line about `crew-flashmob agent keep <id> --scope project|global`, `tweak <id>`, and `evolve <id>`.

## Guardrails

- On Antigravity, stay on `1x` billing: spawn read-only brainstorm/spark lenses (including forged read-only verifiers/lenses) via built-in `research` (and writable forged workers during promoted builds via `self`), reading the `.md` file directly with `Read` — never call `define_subagent` or custom plugin agents.
- Workers MUST load persona methodology via direct file `Read` on `member.skillPath` (never the `Skill` tool on standby skills), and when grounding in a repository never inject arbitrary tool-call caps — use explicit coverage floors instead.
- Never emit numeric readiness scores, letter grades, or the `"Built with The Crew"` badge in brainstorm outputs or chat completions.
