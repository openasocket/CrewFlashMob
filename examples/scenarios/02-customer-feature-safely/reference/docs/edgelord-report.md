# EdgeLord Adversarial Stress-Test Report

```text
[EDGELORD-REPORT id=customer-feature-safely vectors=6 faults=0 round=1 status=BULLETPROOF]
Target Boundaries: src/booking-service.js, src/booking-ui.html, docs/booking-contract.md
Exit code: 0
```

## Adversarial Campaigns Executed (No Happy-Path Mocks)

| # | Attack Vector | Target Invariant | Observed Result | Verdict |
| --- | --- | --- | --- | --- |
| 1 | **Rapid Double-Tap (`Promise.all` duplicate `idempotencyKey`)** | `INV-03` | Fired two concurrent `rescheduleBooking` calls with identical `idempotencyKey` on a slot with `remaining: 2`. Both resolved `ok: true` with the exact same `confirmationId`; second call returned `replayed: true`; slot `remaining` decremented strictly once (`2 -> 1`). | `BULLETPROOF` |
| 2 | **Dropped Mobile Connection Retry (sequential replay on `remaining === 0`)** | `INV-03` | Committed a move into a last-remaining slot (`1 -> 0`), then retried sequentially with the identical `idempotencyKey`. Service returned `ok: true`, `replayed: true`, and the exact original `confirmationId` instead of failing with `SLOT_FULL`; `remaining` stayed `0`. | `BULLETPROOF` |
| 3 | **Simultaneous Last-Slot Race (`Promise.all` TOCTOU)** | `INV-01` | Two distinct customers (`cust-alice` and `cust-bob`) raced simultaneously for `slot-1400` (`remaining: 1`). Strictly 1 succeeded (`ok: true`) and 1 failed closed with `SLOT_FULL`. Final `slot-1400.remaining === 0` (never negative) and total slot capacity across all slots was conserved. | `BULLETPROOF` |
| 4 | **Cross-Customer IDOR & Record Leak Probe** | `INV-02` | Authenticated as `cust-bob` attempting to reschedule `cust-alice`'s booking (`bk-101`) and probe `getCustomerBookings('cust-bob')`. Mutation failed closed with `UNAUTHORIZED`, `bk-101` remained unmodified on `slot-0900`, error payload contained zero mention of `alice@example.test` / `Alice Mercer`, and `getCustomerBookings('cust-bob')` returned only Bob's booking. | `BULLETPROOF` |
| 5 | **Malformed Input & Prototype-Pollution Keys** | `INV-02`, `INV-03` | Sent `null`, empty strings, `__proto__` / `constructor` slot IDs, and conflicting payload reuse of an existing `idempotencyKey`. Map-backed ledgers failed closed with `INVALID_REQUEST`, `INVALID_SLOT`, and `IDEMPOTENCY_CONFLICT` with zero state corruption. | `BULLETPROOF` |
| 6 | **Static DOM `.innerHTML` Sink & DLP Scan** | Safe Gate | Audited `src/booking-ui.html` and `src/booking-service.js`: zero `.innerHTML =` / `.outerHTML =` sinks (uses `textContent` only), zero real secrets/PANs/SSNs. | `BULLETPROOF` |

## Summary

- **Vectors fired:** 6 categories (concurrent double-tap, dropped-connection retry, last-slot TOCTOU race, cross-customer IDOR/leak, malformed/proto input fuzzing, static DOM/DLP audit).
- **Faults / failure points:** `0 Faults` (no surviving faults or vulnerabilities).
- **Reproducer command:** `node verify.js reference`
