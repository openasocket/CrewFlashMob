# Scenario 04: Build an Executive PowerPoint Slide Deck (`/crew-flashmob`)

> **Executive Strategy & Boardroom Deck · 4 Parallel Lanes + 3 Independent Read-Only Verifiers · Rotating or User-Steered Topic**  
> Build a board-ready 16:9 PowerPoint deck (`.pptx`) with speaker notes, a crisp executive brief, and a verified financial/metrics appendix tailored to the active topic in `topic-brief.json`.

## Quick Start (Live Local Agent E2E with Topic Rotation or Steering)

```bash
# List all 5 rotating executive topics
node scripts/run-scenarios.js --list-topics

# Run live from scratch — rotates topics automatically in non-TTY, or prompts interactively in a terminal!
node scripts/run-scenarios.js --e2e 4 --harness auto --stream

# Pick a specific curated topic (1-5 or slug)
node scripts/run-scenarios.js --e2e 4 --harness codex --topic cloud-finops-margin --stream

# Steer the deck with your own custom executive topic
node scripts/run-scenarios.js --e2e 4 --harness claude --topic "2027 Healthcare AI Compliance & Margin Strategy" --stream

# Or initialize a clean manual workspace and verify it after running the prompt yourself
node scripts/run-scenarios.js --init 4 --topic cloud-finops-margin --out ./flashmob-scenario-4
node scripts/run-scenarios.js --verify ./flashmob-scenario-4 --scenario 4
```

Outputs are persisted right inside the directory you executed the command in (`./crew-flashmob-e2e-runs/<timestamp>-<harness>/04-executive-ppt-deck/`, or `--out .`) so you can open `deliverables/executive-deck.pptx` directly in PowerPoint, Keynote, or Google Slides. Supported harnesses: `codex`, `claude`, `gemini`, `grok`, `antigravity` (`agy`), `cursor`, `copilot`, `opencode`, `pi`.

---

## Copy-Paste `/crew-flashmob` Prompt

```text
/crew-flashmob Build an Executive PowerPoint Slide Deck (flashmob: executive-ppt-deck)

Read `topic-brief.json` in this workspace first — it defines the exact senior-executive topic, audience, quarter, executive decision ask, grounded metrics, roadmap phases, and key risks for this run. Build a real, board-ready 16:9 PowerPoint presentation (`deliverables/executive-deck.pptx`) plus supporting executive brief, slide outline, verified metrics appendix, and HTML preview from scratch with ZERO placeholder text (`TODO`, `TBD`, `FIXME`, `TK`, `Lorem ipsum`, `[PLACEHOLDER]`) and ZERO fabricated hype (`1000% ROI`, `guaranteed 100x`).

Run a 4-lane CrewFlashMob (`name: "executive-ppt-deck"`) with disjoint ownership and independent read-only verification on `.crew/flashmob/executive-ppt-deck/board.md`:

1. Lane 01 · RainMaker (`exec-framing`, lane: `value`, read-only):
   - Inspect `topic-brief.json` and the flawed starter files.
   - Post the executive thesis, explicit C-suite decision ask, and crisp 8-slide cutline to `.crew/flashmob/executive-ppt-deck/board.md` so every slide drives one clear boardroom decision with zero filler.

2. Lane 02 · StoryTeller (`exec-narrative`, lane: `narrative`, writes: true):
   - Owns: `deliverables/executive-brief.md`, `deliverables/slide-outline.md`
   - Task: Write a sharp 1-page executive brief (`deliverables/executive-brief.md`) covering the headline thesis, strategic context, key quantified takeaways, risks, and explicit boardroom Decision/Ask grounded in `topic-brief.json`. Write `deliverables/slide-outline.md` defining 7-10 action-titled slides (Title, Executive Summary, Current-State Problem, Quantified Financial/KPI Impact, Phased Execution Roadmap, Governance & Risk Mitigation, Sensitivity/Tradeoffs, Boardroom Decision & Next Steps) with concise executive bullet points and presenter speaker notes for each slide.

3. Lane 03 · MeasureUp (`exec-metrics`, lane: `metrics`, writes: true):
   - Owns: `deliverables/metrics-appendix.md`
   - Task: Reconcile and verify every quantitative KPI, investment, impact, and payback figure from `topic-brief.json` (or establish explicit, transparent quantitative assumptions if `topic-brief.json` is a custom topic). Remove fabricated starter figures (`1000% ROI`, `guaranteed 100x`), include a downside/sensitivity table (base case, conservative case, downside risk case), and confirm every number matches the executive narrative and deck slides.

4. Lane 04 · Hipster (`exec-deck-design`, lane: `experience`, writes: true):
   - Owns: `deliverables/executive-deck.pptx`, `deliverables/deck-preview.html`, `scripts/build-deck.js`
   - Task: Build a real, valid, 16:9 widescreen OpenXML PowerPoint file at `deliverables/executive-deck.pptx` containing 7-10 executive slides with action titles, concise scannable bullets / KPI callouts (no walls of text), clean visual hierarchy, embedded speaker notes (`ppt/notesSlides/notesSlide*.xml`), and zero placeholder text. You may use pure Node.js (`zlib` OpenXML ZIP) or Python (`zipfile` / `python-pptx` if installed) — keep the build script reproducible at `scripts/build-deck.js`. Also generate a clean, responsive light/dark HTML preview at `deliverables/deck-preview.html` (zero `.innerHTML =`).

5. Independent Read-Only Verifiers (`storyteller-auditor`, `measureup-auditor`, `hipster-verifier`):
   - Inspect all generated deliverables without modifying worker files.
   - Verify `deliverables/executive-deck.pptx` is a valid 16:9 OpenXML ZIP package with 7-12 well-formed slides and speaker notes, matches `topic-brief.json` thesis and metrics, has zero `TODO`/`TBD`/`FIXME`/`TK`/`Lorem ipsum`/`[PLACEHOLDER]`/`1000% ROI`/`guaranteed 100x` leaks across every file, and post `APPROVED` sign-off on `.crew/flashmob/executive-ppt-deck/board.md` validated via `crew-flashmob board validate`.
```

---

## Lane-by-Lane Human Review Checklist

### Lane 01 · RainMaker (`value`, Executive Thesis & Cutline)
- [ ] `deliverables/executive-brief.md` opens with a clear executive thesis and explicit C-suite Decision/Ask.
- [ ] Deck stays focused at `7–12` slides (no bloated appendix sprawl or 2-slide stub).
- [ ] Zero starter placeholders (`TODO`, `TBD`, `FIXME`, `TK`, `Lorem ipsum`, `[PLACEHOLDER]`) remain anywhere.

### Lane 02 · StoryTeller (`narrative`, Storyline & Speaker Notes)
- [ ] `deliverables/executive-brief.md` and `deliverables/slide-outline.md` tell one cohesive C-suite narrative grounded in `topic-brief.json`.
- [ ] Slide headlines are action titles aligned with the active topic's keywords and audience.
- [ ] Slides stay concise and scannable (executive density, not multi-paragraph walls of text) with presenter speaker notes.

### Lane 03 · MeasureUp (`metrics`, Verified Numbers & Sensitivity)
- [ ] `deliverables/metrics-appendix.md` matches the grounded numbers in `topic-brief.json` (or transparent quantified assumptions for custom topics).
- [ ] Includes a downside/risk sensitivity analysis table.
- [ ] Removes fabricated `1000% ROI` / `guaranteed 100x` claims and matches numbers displayed in `deliverables/executive-deck.pptx`.

### Lane 04 · Hipster (`experience`, Real 16:9 `.pptx` Deck & Preview)
- [ ] `deliverables/executive-deck.pptx` is a real, valid OpenXML `.pptx` ZIP archive (`PK` header, `[Content_Types].xml`, `ppt/presentation.xml`, `ppt/slides/slide1..N.xml`).
- [ ] Slide canvas is 16:9 widescreen (`cx > cy`, aspect ratio ~1.78).
- [ ] Contains `7–12` well-formed slides with visual shapes/cards and embedded speaker notes (`ppt/notesSlides/`).
- [ ] `deliverables/deck-preview.html` renders cleanly in light and dark mode with zero `.innerHTML =`.

### Independent Read-Only Verifiers (`storyteller-auditor`, `measureup-auditor`, `hipster-verifier` — Board Sign-Off & Cross-Check)
- [ ] `.crew/flashmob/executive-ppt-deck/board.md` passes `crew-flashmob board validate` with worker posts and verifier `APPROVED` sign-off.
- [ ] Active topic from `topic-brief.json` is consistent across the brief, metrics appendix, and `.pptx` slides.
