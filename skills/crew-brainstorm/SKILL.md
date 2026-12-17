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
2. **Wave 1 — Blind Divergence (Parallel, Isolated, `writes: false`):** Spawn the 3–5 planned lenses (`RainMaker`, `PropellerHead`, `Hipster`, `UserChamp`, etc. — strictly respecting canonical `pipelinePriority`; adversarial/audit personas `EdgeLord`, `TinFoil`, `RedLine`, and `CipherPunk` NEVER lead Wave 1). Each persona loads its methodology via direct file `Read` on `member.skillPath` (never invoke the `Skill` tool on standby skills) and emits concise `IDEA` (`addition`, `modification`, `first_principles`, `adjacent`, `inversion` tagged with `breaks=A#|none`) and `QUESTION` lines without seeing peers.
3. **Wave 2 — Cross-Pollination & Constructive Sharpening (Omitted under `--depth fast`):** Spawn 2–3 Wave 2 personas (`RainMaker`, `PropellerHead`, plus optional `EdgeLord`/`RedLine` ONLY when `--with-critique` is enabled) to read Wave 1 posts and emit `BUILD_ON` hybrids and hard-constraint `SHARPEN` tweaks (never reject an idea for breaking a soft convention).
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

## Guardrails

- On Antigravity, stay on `1x` billing: spawn read-only brainstorm/spark lenses via built-in `research` — never call `define_subagent` or custom plugin agents.
- Workers MUST load persona methodology via direct file `Read` on `member.skillPath` (never the `Skill` tool on standby skills), and when grounding in a repository never inject arbitrary tool-call caps — use explicit coverage floors instead.
- Never emit numeric readiness scores, letter grades, or the `"Built with The Crew"` badge in brainstorm outputs or chat completions.
