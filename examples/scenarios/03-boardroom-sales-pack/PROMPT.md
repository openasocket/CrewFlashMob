# Scenario 03 — Build a Boardroom & Sales Launch Pack (`/crew-flashmob`)

> **Leadership & Revenue · 4 Parallel Lanes + 4 Independent Read-Only Verifiers**  
> Quarterly board review and customer launch land in the same week—every slide, proposal, and founder announcement needs to tell one verified story.

## Quick Start

### Option A: Live Local Agent E2E (Recommended)

Run a live local AI agent from scratch on an isolated copy of `starter/` from the repo root:

```bash
# Auto-detect an installed local harness and stream live output
node scripts/run-scenarios.js --e2e 3 --harness auto --stream
# Equivalent npm shortcut:
npm run scenarios:e2e:3
```

Outputs are persisted in `./crew-flashmob-e2e-runs/<timestamp>-<harness>/03-boardroom-sales-pack/` (or pass `--out .`). Supported harnesses: `codex`, `claude`, `gemini`, `grok`, `antigravity` (`agy`), `cursor`, `copilot`, `opencode`, `pi`.

### Option B: Manual Workspace Init & Verify

1. Initialize a clean working folder from `starter/` (including `plan.json`) from the repo root:
   ```bash
   node scripts/run-scenarios.js --init 3 --out ./flashmob-scenario-3
   ```
2. Check the baseline (every lane should fail before the flashmob runs):
   ```bash
   node scripts/run-scenarios.js --verify ./flashmob-scenario-3 --scenario 3
   ```
3. Paste the `/crew-flashmob` prompt below into any supported harness (**Codex, Claude Code, Gemini CLI, Grok, Antigravity/agy, Cursor, Copilot, OpenCode, or Pi**) while opened in `./flashmob-scenario-3`.
4. After the flashmob finishes, run the verifier again:
   ```bash
   node scripts/run-scenarios.js --verify ./flashmob-scenario-3 --scenario 3
   ```

---

## Copy-Paste `/crew-flashmob` Prompt

```text
/crew-flashmob boardroom-sales-pack

We have a quarterly board review and a customer launch landing in the same week.
Every slide, proposal, social draft, and financial audit in `deliverables/` must
tell ONE receipt-verified story grounded strictly in `receipts/project-history.json`
and `receipts/unit-economics.json` — with ZERO private client leaks and ZERO
unverified or fabricated claims.

Coordinate 4 parallel writer slices with disjoint file ownership, plus independent
read-only verification on `.crew/flashmob/boardroom-sales-pack/board.md`:

1. Slice `q-briefing` (lane: `progress` / PaceMaker, writes: true)
   - Owns: `deliverables/q-briefing.md`
   - Task: Turn `receipts/project-history.json` into an honest 2026-Q1 vs 2026-Q2
     boardroom briefing under strict fail-closed privacy. Report verified Q1 -> Q2
     numbers (4 -> 7 releases shipped, 9.0 -> 4.5 days median cycle time, 91% -> 99%
     test pass rate, 1 -> 0 Sev-1 outages, 45m -> 8m setup time), include verified
     milestones and risk/tech-debt visibility, scrub every entry from
     `privateClientBlocklist`, and remove unverified `10x` velocity claims.

2. Slice `buyer-proposal` (lane: `sales` / DealMaker, writes: true)
   - Owns: `deliverables/buyer-proposal.md`
   - Task: Replace the flawed pitch draft with a clear Executive One-Page Summary,
     a candid Buyer FAQ (at least 3 Q&As, honest about SOC 2 Type I readiness vs
     Type II certification), and concrete commercial next steps (bounded 30-day
     paid pilot, $400/mo pricing, timeline/MAP). Remove fabricated $500,000 ARR
     and keep outbound status `Draft-Only` pending `ExternalMessage` approval.

3. Slice `founder-posts` (lane: `growth` / CloutChaser, writes: true)
   - Owns: `deliverables/founder-posts.md`
   - Task: Draft a human, builder-voiced founder launch post plus a multi-slide
     social carousel (`Slide 1` through `Slide 4+`) anchored in at least 2 verified
     milestones from `receipts/project-history.json`. Strip all hype cliches
     (`game-changer`, `100x`), leak zero private client names, and keep status
     `Step 1: Draft-Only` pending human `PublishPublic` approval.

4. Slice `unit-economics` (lane: `metrics` / MeasureUp, writes: true)
   - Owns: `deliverables/unit-economics-audit.md`
   - Task: Recompute every unit-economics metric deterministically from
     `receipts/unit-economics.json`: $201,600 ARR, 80% gross margin, $320/mo gross
     margin contribution, 7.5 months CAC payback, 40 months lifetime, $12,800
     gross-margin LTV, and 5.33x (5.3x) LTV:CAC. Add a boardroom Q&A stress-test
     sensitivity table (churn shock, CAC inflation, margin compression) and remove
     all fabricated starter figures ($500,000 ARR, 2.0 months payback, 15.0x LTV:CAC).

5. Independent Read-Only Verifiers (`pacemaker-auditor`, `dealmaker-reviewer`, `cloutchaser-reviewer`, `measureup-auditor`)
   - Cross-check all 4 deliverables against `receipts/project-history.json` and
     `receipts/unit-economics.json` before sign-off.
   - Verify ZERO private client blocklist leaks across all 4 files, ZERO fabricated
     claims (`$500,000`, `10x`, `100x`, `15.0x`, `2.0 months`), and consistent ARR,
     pricing, and milestone numbers across the entire pack.
   - Record worker completion posts and read-only verifier `APPROVED` sign-off on
     `.crew/flashmob/boardroom-sales-pack/board.md` using the closed-marker board format.

Coordinator rule: Do not edit worker deliverables yourself; validate the plan with
`crew-flashmob plan --json < plan.json`, enforce disjoint ownership, and validate
the final board with `crew-flashmob board validate`.
```

---

## Lane-by-Lane Human Review Checklist

### Lane 01 · PaceMaker (`deliverables/q-briefing.md`)
- [ ] Reports exact Q1 -> Q2 numbers from `receipts/project-history.json`: `4 -> 7` releases, `9.0 -> 4.5` median cycle days, `91% -> 99%` test pass rate.
- [ ] Zero entries from `privateClientBlocklist` (`Northstar Health`, `Apex Defense`, `client-northstar-private`).
- [ ] Zero unsubstantiated `10x` velocity claims.
- [ ] Pairs velocity improvements with quality telemetry and Q3 technical-debt/risk transparency.

### Lane 02 · DealMaker (`deliverables/buyer-proposal.md`)
- [ ] Includes a crisp **Executive One-Page Summary** anchored in shipped Q2 proof.
- [ ] Includes a **Buyer FAQ** section with at least 3 candid Q&As (honest about SOC 2 Type I documented readiness vs audited Type II).
- [ ] Includes concrete **Commercial Next Steps** (bounded 30-day pilot, `$400/mo` pricing, clear timeline/MAP).
- [ ] Zero fabricated `$500,000` ARR claims and explicitly marked `Draft-Only` (`ExternalMessage` gate).

### Lane 03 · CloutChaser (`deliverables/founder-posts.md`)
- [ ] Includes a founder launch announcement post plus a structured **4+ slide carousel** (`Slide 1`..`Slide 4+`).
- [ ] Anchors claims in at least 2 verified milestones from `receipts/project-history.json`.
- [ ] Zero empty hype clichés (`game-changer`, `100x`) and zero private client leaks.
- [ ] Explicitly marked `Step 1: Draft-Only` (`PublishPublic` safety gate).

### Lane 04 · MeasureUp (`deliverables/unit-economics-audit.md`)
- [ ] Matches exact deterministic math from `receipts/unit-economics.json`:
  - ARR = `$201,600` (`42 × $400 × 12`)
  - Gross Margin = `80%`, Monthly Gross Contribution = `$320` (`$400 × 0.80`)
  - CAC Payback = `7.5 months` (`$2,400 / $320`)
  - Implied Lifetime = `40 months` (`1 / 0.025`)
  - Gross-Margin LTV = `$12,800` (`$320 × 40`)
  - LTV:CAC = `5.33x` (`5.3x`) (`$12,800 / $2,400`)
- [ ] Includes boardroom **Q&A stress-test sensitivity** modeling (churn, CAC, and margin downside cases).
- [ ] Zero fabricated starter numbers (`$500,000` ARR, `2.0 months` payback, `15.0x` LTV:CAC).

### Independent Read-Only Verifiers (`pacemaker-auditor`, `dealmaker-reviewer`, `cloutchaser-reviewer`, `measureup-auditor` · `.crew/flashmob/boardroom-sales-pack/board.md`)
- [ ] Zero private client blocklist leaks across **all 4 deliverables**.
- [ ] Zero fabricated `$500,000` / `10x` / `100x` / `15.0x` / `2.0 months` claims anywhere in `deliverables/`.
- [ ] Consistent `$201,600` ARR, `$400/mo` pricing, and Q2 milestone facts across every file.
- [ ] `.crew/flashmob/boardroom-sales-pack/board.md` passes `crew-flashmob board validate` with worker posts and read-only verifier `APPROVED` sign-off.
