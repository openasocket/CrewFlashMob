# Scenario 02: Ship a New Customer Feature Safely

**Category:** Product Delivery · 4 Parallel Lanes + 3 Independent Read-Only Verifiers  
**Crew Personas:** PropellerHead (`decompose`), NeckBeard (`implement`), Hipster (`experience`), EdgeLord (`audit`, read-only) + 3 Independent Read-Only Verifiers (`propellerhead-postmortem`, `neckbeard-reviewer`, `hipster-verifier`)  
**Goal:** Turn a deliberately buggy self-serve booking reschedule prototype (`starter/`) into a leak-resistant, double-booking-proof, accessible desktop + mobile feature without regressions.

---

## Quick Start (Test Your Agents on a Fresh Copy)

### Option A: Live Local Agent E2E (Recommended)

Run from the repository root against an isolated copy of `starter/`:

```bash
# Auto-detect an installed local harness and stream live output
node scripts/run-scenarios.js --e2e 2 --harness auto --stream
# Equivalent npm shortcut:
npm run scenarios:e2e:2
```

Outputs are persisted in `./crew-flashmob-e2e-runs/<timestamp>-<harness>/02-customer-feature-safely/` (or pass `--out .`). Supported harnesses: `codex`, `claude`, `gemini`, `grok`, `antigravity` (`agy`), `cursor`, `copilot`, `opencode`, `pi`.

### Option B: Manual Workspace Init & Verify

```bash
# 1. Initialize a clean scratch workspace from starter/ (includes plan.json)
node scripts/run-scenarios.js --init 2 --out ./flashmob-scenario-2

# 2. Confirm starter/ fails every lane before running agents
node scripts/run-scenarios.js --verify ./flashmob-scenario-2 --scenario 2

# 3. Run the /crew-flashmob prompt below inside ./flashmob-scenario-2, then re-verify
node scripts/run-scenarios.js --verify ./flashmob-scenario-2 --scenario 2
```

---

## Copy-Paste `/crew-flashmob` Prompt

Paste the block below into **Codex, Claude Code, Gemini CLI, Grok, Antigravity (`agy`), Cursor, Copilot, OpenCode, or Pi** while working inside `./flashmob-scenario-2`:

```text
/crew-flashmob

Goal: Ship self-serve booking changes safely in this workspace — zero double-bookings, zero leaked customer records, calm accessible desktop/mobile UI states, and verified stress-test resilience.

Run a 4-lane CrewFlashMob (`name: "customer-feature-safely"`) with disjoint ownership and an independent read-only verification pass before final sign-off:

1. Lane 01 · PropellerHead (`booking-contract`, lane: `decompose`, writes: true)
   - Owns: `docs/booking-contract.md`
   - Task: Define the clean interface contract for `createBookingService(initialState)`, `rescheduleBooking({ bookingId, customerId, newSlotId, idempotencyKey })`, `getCustomerBookings(customerId)`, and `getSlots()`. Specify explicit error codes (`SLOT_FULL`, `UNAUTHORIZED`, `INVALID_SLOT`, `NOT_FOUND`, `INVALID_REQUEST`, `IDEMPOTENCY_CONFLICT`) and named invariants (`INV-01` single-slot atomicity, `INV-02` customer record isolation, `INV-03` idempotent replay safety). Document the causal seams and symptom traps rejected.

2. Lane 02 · NeckBeard (`booking-core`, lane: `implement`, writes: true)
   - Owns: `src/booking-service.js`
   - Task: Fix every safety and concurrency defect in `src/booking-service.js`:
     - Enforce server-side `customerId` ownership on `rescheduleBooking` and fail closed with `{ ok: false, error: { code: 'UNAUTHORIZED', message } }` without mutating state or leaking another customer's name, email, or booking details.
     - Scope `getCustomerBookings(customerId)` strictly to `customerId` (returning defensive copies and `[]` for unknown/missing IDs).
     - Remove the async check-then-write race so simultaneous `Promise.all` last-slot bookings allow strictly one winner and reject the second with `SLOT_FULL` (`remaining` never drops below `0`, total capacity is conserved).
     - Honor `idempotencyKey` (scoped by `customerId`) so rapid double-taps and dropped-connection retries return the exact original `confirmationId` with `replayed: true` and never double-decrement capacity.
     - Reject invalid/unknown slots with `INVALID_SLOT` and protect internal maps against prototype-pollution keys.

3. Lane 03 · Hipster (`booking-ui`, lane: `experience`, writes: true)
   - Owns: `src/booking-ui.html`, `src/booking-ui.css`
   - Task: Replace the bare-bones form with a calm, accessible desktop + mobile self-serve booking change screen covering all four states:
     - `data-state="empty"` (no bookings to change + helpful next action)
     - `data-state="loading"` (`aria-busy="true"`, `role="status"`, double-submit guard)
     - `data-state="confirmed"` (`aria-live="polite"`, clear confirmation ID and slot summary)
     - `data-state="error"` (`role="alert"`, plain-English recovery copy + Retry button that preserves the idempotency key)
     - Include proper `<label for="...">` associations, `<meta name="viewport">`, `<meta name="color-scheme" content="light dark">`, responsive mobile layout, light/dark CSS theming, `>= 44px` tap targets, `:focus-visible`, `prefers-reduced-motion`, and zero `.innerHTML =` DOM XSS sinks.

4. Lane 04 · EdgeLord (`booking-redteam`, lane: `audit`, writes: false)
   - Inspects (read-only): `src/booking-service.js`, `src/booking-ui.html`, `docs/booking-contract.md`
   - Task: Execute hostile stress tests against the real module (no happy-path mocks):
     - Rapid concurrent double-tap with identical `idempotencyKey`
     - Dropped mobile connection retry (sequential replay after last slot reaches `0`)
     - Simultaneous `Promise.all` last-slot race between two distinct customers
     - Cross-customer IDOR attempt and `getCustomerBookings` leak check
     - Static DOM `.innerHTML =` and DLP check
   - Post the verbatim `[EDGELORD-REPORT]` to `.crew/flashmob/customer-feature-safely/board.md` (and have the coordinator archive the report at `docs/edgelord-report.md`).

5. Independent Read-Only Verifiers (`propellerhead-postmortem`, `neckbeard-reviewer`, `hipster-verifier`)
   - Inspect all outputs read-only without modifying worker files:
     - Run a self-contained Node verification check exercising `src/booking-service.js` for cross-customer IDOR isolation (`UNAUTHORIZED` with zero owner PII leakage and strictly scoped `getCustomerBookings`), rapid concurrent double-tap and sequential dropped-connection retry idempotency, and simultaneous `Promise.all` last-slot race safety (strictly 1 winner, 1 `SLOT_FULL`, `remaining === 0`, total capacity conserved).
     - Inspect `docs/booking-contract.md`, `src/booking-ui.html`, `src/booking-ui.css`, and `docs/edgelord-report.md` read-only for contract invariants, all 4 accessible light/dark UI states, zero `.innerHTML =` sinks, and verbatim adversarial findings.
   - Verify zero regressions across all four lanes and post final `APPROVED` sign-off to `.crew/flashmob/customer-feature-safely/board.md` validated via `crew-flashmob board validate`.
```

---

## Lane-by-Lane Human Review Checklist

### Lane 01 · PropellerHead (`docs/booking-contract.md`)
- [ ] Request and response fields (`bookingId`, `customerId`, `newSlotId`, `idempotencyKey`) are unambiguously typed.
- [ ] Error taxonomy explicitly covers `SLOT_FULL`, `UNAUTHORIZED`, `INVALID_SLOT`, and `NOT_FOUND`.
- [ ] Named invariants (`INV-01` atomicity, `INV-02` isolation, `INV-03` idempotency) define verifiable post-conditions, not vague guidelines.
- [ ] Symptom traps (such as relying solely on disabling the UI submit button) are explicitly rejected.

### Lane 02 · NeckBeard (`src/booking-service.js`)
- [ ] `rescheduleBooking` authorizes `booking.customerId === customerId` before any state mutation or receipt replay.
- [ ] Error responses never echo another customer's email, name, or booking ID ownership.
- [ ] Capacity check, decrement, old-slot release, and booking update occur atomically with no `await` yield in the critical section.
- [ ] `idempotencyKey` is scoped per customer, replays the exact `confirmationId` with `replayed: true`, and bounds ledger memory growth.
- [ ] `getCustomerBookings(customerId)` returns cloned records strictly matching `customerId`.

### Lane 03 · Hipster (`src/booking-ui.html`, `src/booking-ui.css`)
- [ ] All four states (`empty`, `loading` with `aria-busy`, `confirmed`, `error` with Retry) exist and use calm, plain-English copy.
- [ ] Every input/select has an explicit `<label for="...">`; status updates use `aria-live` / `role="status"` / `role="alert"`.
- [ ] Mobile layout avoids horizontal overflow, touch targets are `>= 44px`, and both light and dark modes maintain legible contrast.
- [ ] `prefers-reduced-motion` is respected and zero `.innerHTML =` assignments appear in client scripts.

### Lane 04 · EdgeLord (`docs/edgelord-report.md` & Board Post)
- [ ] Real executable tests prove concurrent double-taps decrement capacity once and return one confirmation ID.
- [ ] Sequential dropped-connection retries return the original confirmation instead of failing with `SLOT_FULL`.
- [ ] Simultaneous `Promise.all` last-slot booking races allow strictly 1 winner and leave `remaining === 0` (never negative).
- [ ] Cross-customer IDOR and leakage checks fail closed with verbatim reproducer proof.

### Independent Read-Only Verifiers (`propellerhead-postmortem`, `neckbeard-reviewer`, `hipster-verifier` · `.crew/flashmob/customer-feature-safely/board.md`)
- [ ] Board validates cleanly via `crew-flashmob board validate --file .crew/flashmob/customer-feature-safely/board.md`.
- [ ] Worker completion posts and read-only verifier `APPROVED` sign-off are present in sequential post order.
- [ ] `node scripts/run-scenarios.js --verify <workspace> --scenario 2` reports all 5 lanes passing with zero regressions.
