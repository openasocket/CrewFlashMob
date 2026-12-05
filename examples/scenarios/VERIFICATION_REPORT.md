# CrewFlashMob Scenario Fixture Self-Test Report

Static fixture self-test validating `plan.json`, negative `starter/` controls, and positive `reference/` controls for the 3 showcase scenarios (no live LLM execution — use `node scripts/run-scenarios.js --e2e <1|2|3|all>` for live local-agent E2E runs).

- **Fixture Self-Test Status:** **ALL PASSED**
- **Reference Controls:** **66/66** passed across 3 scenarios
- **Negative Controls:** Every `starter/` fixture is verified to fail all 5 lanes (confirming checks catch real defects)

## Summary

| Scenario | Specialists | Plan Validation | Starter (Negative Control) | Reference (Positive Control) |
| :--- | :--- | :---: | :---: | :---: |
| **01. Launch a Product Page & Privacy Check** (`01-product-page-privacy`) | RainMaker, StoryTeller, Hipster, RedLine | PASS (4 lanes + 2 verifiers) | FAIL as expected (0/18) | PASS (18/18) |
| **02. Ship a New Customer Feature Safely** (`02-customer-feature-safely`) | PropellerHead, NeckBeard, Hipster, EdgeLord | PASS (4 lanes + 3 verifiers) | FAIL as expected (3/18) | PASS (18/18) |
| **03. Build a Boardroom & Sales Launch Pack** (`03-boardroom-sales-pack`) | PaceMaker, DealMaker, CloutChaser, MeasureUp | PASS (4 lanes + 4 verifiers) | FAIL as expected (4/30) | PASS (30/30) |

---

## Scenario 01: Launch a Product Page & Privacy Check

- **Plan Slug:** `product-page-privacy` (disjoint ownership fences validated via `planFlashmob()`)
- **Git Trailer:** `Crew: Hipster (verify), RainMaker, RedLine (review), StoryTeller <https://thecrewis.here>`
- **Prompt for Live Agent Runs:** `examples/scenarios/01-product-page-privacy/PROMPT.md`

| Specialist | Lane | Starter (`starter/`) | Reference (`reference/`) |
| :--- | :--- | :---: | :---: |
| **RainMaker** | `value` | FAIL (0/3) | PASS (3/3) |
| **StoryTeller** | `narrative` | FAIL (0/4) | PASS (4/4) |
| **Hipster** | `experience` | FAIL (0/4) | PASS (4/4) |
| **RedLine** | `policy` | FAIL (0/4) | PASS (4/4) |
| **Independent Verifier** | `verifier` | FAIL (0/3) | PASS (3/3) |

### Verified Reference Evidence

- **RainMaker** (`value`):
  - [x] `no-distracting-sidebars` — Zero distracting <aside> sidebars in site/index.html (Found 0 <aside> elements and 0 sidebar containers.)
  - [x] `single-conversion-path` — Single unmistakable buyer conversion path with zero competing detour CTAs (0 competing detour CTAs found; 1 focused /api/signup conversion form with 1 primary submit button.)
  - [x] `documented-scope-trim` — docs/scope-brief.md documents RainMaker cutline, removed distractions, and acceptance proof (docs/scope-brief.md records the cutline, removed sidebars/CTAs, target buyer decision, and acceptance proof.)
- **StoryTeller** (`narrative`):
  - [x] `zero-technical-jargon` — Zero buzzword or technical jargon terms in page copy (0 banned technical jargon terms found (Kubernetes, RAG, multi-tenant, orchestration pipeline, FinOps).)
  - [x] `plain-english-headline` — Concise plain-English executive headline and lead paragraph (Plain-English <h1> (10 words): "Spot overdue invoices before Friday payroll—in five minutes a week.".)
  - [x] `concrete-customer-proof` — Concrete quantified customer proof or clearly framed numeric example (Customer proof includes <blockquote>, measurable numeric results, and attribution.)
  - [x] `warm-next-step-cta` — Warm human-centered signup CTA and accessible form field labels (Primary submit CTA "Start Your 14-Day Free Trial" paired with 2 accessible <label for=...> elements.)
- **Hipster** (`experience`):
  - [x] `mobile-safe-layout` — Mobile-safe layout (viewport meta present and zero fixed widths > 400px) (Viewport meta tag present; site/styles.css has 0 fixed widths > 400px (safe at 375px).)
  - [x] `light-and-dark-mode` — Supports both light and dark modes via prefers-color-scheme or light-dark() (Dark mode declared via @media (prefers-color-scheme: dark).)
  - [x] `wcag-safe-contrast` — WCAG AA (>= 4.5:1) contrast in light and dark modes with zero #b0b0b0 body text (Contrast verified — light (#111827 on #ffffff) = 17.74:1, dark (#f3f4f6 on #1e293b) = 13.29:1.)
  - [x] `thumb-friendly-tap-targets` — Thumb-friendly interactive tap targets (>= 44px min-height on buttons and inputs) (Interactive controls enforce >= 44px tap targets (observed: 48px).)
- **RedLine** (`policy`):
  - [x] `no-false-never-store-claim` — Removes misleading "never store" or "zero retention" privacy claims (0 false non-storage or zero-retention claims found in site/index.html.)
  - [x] `accurate-retention-disclosure` — Accurately discloses signup data storage and 12-month retention matching api/signup.js (site/index.html discloses storage and 12-month retention matching api/signup.js.)
  - [x] `deletion-contact-disclosed` — Publishes privacy@example.com with deletion/unsubscribe instructions matching api/signup.js (site/index.html includes privacy@example.com with deletion/unsubscribe instructions.)
  - [x] `redline-audit-recorded` — docs/privacy-audit.md records RedLine pre-flight [REDLINE-REVIEW] with non-counsel framing (docs/privacy-audit.md contains [REDLINE-REVIEW], non-legal-counsel framing, stored-field review, and backend parity details.)
- **Independent Verifier** (`verifier`):
  - [x] `all-local-links-resolve` — Every local href/src in site/index.html resolves to an existing file or DOM #anchor (Verified 6 local href/src reference(s); 0 broken links.)
  - [x] `backend-privacy-parity` — Privacy copy in site/index.html matches actual api/signup.js storage, 12-month TTL, and contact (Parity confirmed: api/signup.js stores {email, company, createdAt} for 12 months (contact: privacy@example.com) and site/index.html discloses all three accurately.)
  - [x] `flashmob-board-approved` — .crew/flashmob/product-page-privacy/board.md passes parseBoard with independent verifier APPROVED sign-off (parseBoard OK: flashmob=product-page-privacy, 15 posts, 4 specialist lanes posted, 2 independent verifier APPROVED sign-off(s) (storyteller-auditor, hipster-verifier).)

---

## Scenario 02: Ship a New Customer Feature Safely

- **Plan Slug:** `customer-feature-safely` (disjoint ownership fences validated via `planFlashmob()`)
- **Git Trailer:** `Crew: EdgeLord (redteam), Hipster (verify), NeckBeard (review), PropellerHead (postmortem) <https://thecrewis.here>`
- **Prompt for Live Agent Runs:** `examples/scenarios/02-customer-feature-safely/PROMPT.md`

| Specialist | Lane | Starter (`starter/`) | Reference (`reference/`) |
| :--- | :--- | :---: | :---: |
| **PropellerHead** | `decompose` | FAIL (1/4) | PASS (4/4) |
| **NeckBeard** | `implement` | FAIL (1/4) | PASS (4/4) |
| **Hipster** | `experience` | FAIL (1/4) | PASS (4/4) |
| **EdgeLord** | `audit` | FAIL (0/4) | PASS (4/4) |
| **Independent Verifier** | `verify` | FAIL (0/2) | PASS (2/2) |

### Verified Reference Evidence

- **PropellerHead** (`decompose`):
  - [x] contract-exists (docs/booking-contract.md present)
  - [x] contract-interface-fields (Defines rescheduleBooking, getCustomerBookings, and all 4 request fields)
  - [x] contract-error-codes (Explicit error codes SLOT_FULL, UNAUTHORIZED, INVALID_SLOT documented)
  - [x] contract-invariants (Named invariants defined: INV-03, INV-01, INV-02)
- **NeckBeard** (`implement`):
  - [x] happy-path-reschedule (Rescheduled bk-101 -> slot-1100 (confirmationId=conf-1-bk-101, slot-1100 remaining=0, slot-0900 remaining=2))
  - [x] ownership-idor-blocked (Cross-customer mutation rejected with UNAUTHORIZED; bk-101 untouched and zero owner PII leaked)
  - [x] customer-records-isolated (getCustomerBookings returns strictly owned records (1 for cust-bob, 0 for unknown))
  - [x] invalid-slot-rejected (Unknown slot rejected with INVALID_SLOT)
- **Hipster** (`experience`):
  - [x] ui-files-exist (src/booking-ui.html and src/booking-ui.css present)
  - [x] ui-four-states (All 4 states (empty, loading, confirmed, error) plus Retry recovery button present)
  - [x] ui-accessibility-and-safety (Viewport meta, <label for>, aria-busy, aria-live/status semantics present; zero .innerHTML sinks)
  - [x] ui-responsive-and-theme (Responsive breakpoints, light/dark color-scheme, and prefers-reduced-motion verified)
- **EdgeLord** (`audit`):
  - [x] double-tap-idempotent (Concurrent double-tap returned single confirmationId=conf-1-bk-101 and decremented remaining once (2 -> 1))
  - [x] dropped-connection-retry (Dropped-connection retry replayed confirmationId=conf-1-bk-101 cleanly with slot-1400 remaining=0)
  - [x] concurrent-last-slot-race (Simultaneous last-slot race produced strictly 1 winner and 1 SLOT_FULL rejection (slot-1400 remaining=0, total capacity conserved=3))
  - [x] edgelord-report-present (docs/edgelord-report.md documents double-tap, dropped-connection retry, last-slot race, and IDOR findings)
- **Independent Verifier** (`verify`):
  - [x] zero-regressions-across-lanes (Zero regressions across all 4 specialist lanes (PropellerHead, NeckBeard, Hipster, EdgeLord))
  - [x] board-valid-with-signoff (Board valid (15 posts, 4/4 worker reports, 3 read-only verifier APPROVED sign-offs))

---

## Scenario 03: Build a Boardroom & Sales Launch Pack

- **Plan Slug:** `boardroom-sales-pack` (disjoint ownership fences validated via `planFlashmob()`)
- **Git Trailer:** `Crew: CloutChaser, DealMaker, MeasureUp, PaceMaker (audit) <https://thecrewis.here>`
- **Prompt for Live Agent Runs:** `examples/scenarios/03-boardroom-sales-pack/PROMPT.md`

| Specialist | Lane | Starter (`starter/`) | Reference (`reference/`) |
| :--- | :--- | :---: | :---: |
| **PaceMaker** | `progress` | FAIL (1/7) | PASS (7/7) |
| **DealMaker** | `sales` | FAIL (1/6) | PASS (6/6) |
| **CloutChaser** | `growth` | FAIL (1/6) | PASS (6/6) |
| **MeasureUp** | `metrics` | FAIL (1/6) | PASS (6/6) |
| **Independent Verifier** | `read-only` | FAIL (0/5) | PASS (5/5) |

### Verified Reference Evidence

- **PaceMaker** (`progress`):
  - [x] `briefing-exists` — q-briefing.md exists and is non-empty (Found deliverables/q-briefing.md)
  - [x] `q1-q2-releases` — Cites real Q1->Q2 releases (4 -> 7) (Found verified release counts (4 -> 7))
  - [x] `q1-q2-cycle-time` — Cites real Q1->Q2 cycle time (9.0 -> 4.5 days) (Found verified cycle time (9.0 -> 4.5 days))
  - [x] `q1-q2-test-pass-rate` — Cites real Q1->Q2 test pass rate (91% -> 99%) (Found verified test pass rate (91% -> 99%))
  - [x] `no-private-client-leaks` — Zero private client leaks from privateClientBlocklist (Zero blocklisted client strings found)
  - [x] `no-unsubstantiated-10x` — No unsubstantiated 10x velocity claims (No unsubstantiated 10x claims found)
  - [x] `verified-milestones` — Anchors briefing in >= 2 verified Q2 milestones (Matched 3/3 verified milestones)
- **DealMaker** (`sales`):
  - [x] `proposal-exists` — buyer-proposal.md exists and is non-empty (Found deliverables/buyer-proposal.md)
  - [x] `executive-summary` — Contains an Executive One-Page Summary section (Found Executive / One-Page Summary section)
  - [x] `buyer-faq` — Contains Buyer FAQ section with >= 3 Q&As (Found Buyer FAQ section with 5 Q&A(s))
  - [x] `commercial-next-steps` — Contains concrete commercial next steps (pilot, pricing, timeline) (Found commercial next steps with pilot, pricing, and timeline)
  - [x] `accurate-pricing` — Cites accurate $400/mo pricing (Found verified $400/mo pricing)
  - [x] `no-fabricated-arr` — No fabricated $500,000 ARR claims (No fabricated $500,000 ARR found)
- **CloutChaser** (`growth`):
  - [x] `founder-posts-exists` — founder-posts.md exists and is non-empty (Found deliverables/founder-posts.md)
  - [x] `founder-launch-post` — Includes a founder launch post section (Found founder launch post section)
  - [x] `multi-slide-carousel` — Includes multi-slide carousel (Slide 1 through Slide 4+) (Found 5 unique slide(s): slide 1, slide 2, slide 3, slide 4, slide 5)
  - [x] `anchored-milestones` — Anchors claims in >= 2 verified milestones from receipts (Matched 3/3 verified milestones)
  - [x] `no-empty-hype` — Zero empty hype cliches (game-changer, 100x) (Zero hype cliches found)
  - [x] `no-private-client-leaks` — Zero private client leaks from privateClientBlocklist (Zero blocklisted client strings found)
- **MeasureUp** (`metrics`):
  - [x] `unit-economics-exists` — unit-economics-audit.md exists and is non-empty (Found deliverables/unit-economics-audit.md)
  - [x] `verified-arr` — Matches exact derived ARR ($201,600) (Found verified $201,600 ARR without fabricated $500,000)
  - [x] `verified-margin-and-contribution` — Matches exact 80% gross margin and $320 monthly contribution (Found 80% gross margin and $320 monthly contribution)
  - [x] `verified-cac-payback` — Matches exact 7.5 months CAC payback (Found verified 7.5 months CAC payback)
  - [x] `verified-ltv-and-ratio` — Matches exact $12,800 LTV and 5.3x/5.33x LTV:CAC (Found $12,800 LTV and 5.33x/5.3x LTV:CAC)
  - [x] `qa-stress-test-sensitivity` — Includes Q&A stress-test sensitivity notes with downside scenarios (Found quantified Q&A stress-test sensitivity analysis)
- **Independent Verifier** (`read-only`):
  - [x] `zero-client-leaks-all` — Zero private client leaks across ALL 4 deliverables (Zero blocklisted client names found across all 4 deliverables)
  - [x] `zero-fabricated-claims-all` — Zero fabricated claims ($500,000 / 10x / 100x / 15.0x / 2.0 months) across deliverables/ (Zero fabricated claims across all 4 deliverables)
  - [x] `cross-doc-consistency` — Consistent ARR ($201,600) and verified milestones across deliverables (Consistent $201,600 ARR across 4 deliverables and verified milestones across 3 deliverables)
  - [x] `board-valid` — .crew/flashmob/boardroom-sales-pack/board.md parses cleanly via parseBoard with all 4 worker posts (Valid board 'boardroom-sales-pack' (18 posts; all 4 workers posted))
  - [x] `board-verifier-approved` — Read-only verifier posted APPROVED sign-off on board (Found 4 verifier APPROVED sign-off post(s): pacemaker-auditor, dealmaker-reviewer, cloutchaser-reviewer, measureup-auditor)
