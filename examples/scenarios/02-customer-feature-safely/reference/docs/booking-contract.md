# Self-Serve Booking Change Contract

**Owner:** Lane 01 · PropellerHead (`booking-contract`, `decompose`)  
**Flashmob:** `customer-feature-safely`  
**Status:** Locked before implementation & verification

---

## 1. Causal Seams & Trust Boundaries

```text
[ext] Customer Browser (src/booking-ui.html + src/booking-ui.css)
   │  Untrusted ingress: bookingId, customerId (session-authenticated), newSlotId, idempotencyKey
   ▼
[int] BookingService (src/booking-service.js)
   │  1. Input validation + fail-closed normalization
   │  2. Server-side ownership check (customerId === booking.customerId)
   │  3. Customer-scoped idempotency ledger lookup
   │  4. Atomic slot reservation + capacity accounting (zero async yield)
   ▼
[int] In-Memory Slot & Booking Ledger (Map-backed, prototype-safe)
```

### Symptom Traps Rejected

1. **Rejected Trap — Client-Only Double-Tap Guard:** Disabling the submit button in `booking-ui.html` reduces accidental clicks, but cannot prevent dropped mobile responses, duplicate retries, or two customers racing for the final slot. Idempotency (`INV-03`) and atomic reservation (`INV-01`) MUST hold at the service boundary.
2. **Rejected Trap — Filtering Bookings Only in the UI:** Returning all bookings from `getCustomerBookings` and filtering in browser JS leaks other customers' records over the wire. Tenant isolation (`INV-02`) MUST execute server-side in `booking-service.js`.
3. **Rejected Trap — Diagnostic Error Echoes:** Including another customer's email, name, or booking list in error messages turns `NOT_FOUND`/`UNAUTHORIZED` paths into an enumeration oracle. Errors MUST return fixed, customer-safe messages.

---

## 2. Service Interface Specification

Module: `src/booking-service.js` (CommonJS, zero external dependencies).  
Exports: `{ createBookingService, ERROR_CODES }`.

### 2.1 `createBookingService(initialState?)`

Initializes an isolated booking service instance with deep-cloned `slots` and `bookings`.

```ts
interface SlotRecord {
  id: string;        // Non-empty slug, e.g. "slot-1400"
  label: string;     // Human-readable time label, e.g. "02:00 PM"
  capacity: number;  // Integer >= 0
  remaining: number; // Integer in [0, capacity]
}

interface BookingRecord {
  id: string;             // e.g. "bk-101"
  customerId: string;     // Authenticated owner ID, e.g. "cust-alice"
  customerName: string;   // Display name
  customerEmail?: string; // Never exposed to any other customer
  slotId: string;         // Current reserved slot ID
  status: 'confirmed';
  confirmationId: string; // Stable receipt ID for the latest confirmed reservation
}
```

### 2.2 `async rescheduleBooking(request)`

Moves an existing booking to a new open time slot atomically and idempotently.

**Request Parameters:**

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `bookingId` | `string` | Yes | Non-empty trimmed string identifying the booking to change. |
| `customerId` | `string` | Yes | Authenticated customer identifier; MUST match `booking.customerId`. |
| `newSlotId` | `string` | Yes | Non-empty slot identifier existing in the slot ledger. |
| `idempotencyKey` | `string` | Recommended | Client-generated request key (e.g. UUID) preserved across double-taps and network retries. Scoped strictly per `customerId`. |

**Success Response (`ok: true`):**

```json
{
  "ok": true,
  "confirmationId": "conf-1-bk-101",
  "replayed": false,
  "booking": {
    "id": "bk-101",
    "customerId": "cust-alice",
    "customerName": "Alice Mercer",
    "slotId": "slot-1400",
    "status": "confirmed",
    "confirmationId": "conf-1-bk-101"
  },
  "slot": {
    "id": "slot-1400",
    "label": "02:00 PM",
    "capacity": 1,
    "remaining": 0
  }
}
```

**Error Response (`ok: false`):**

```json
{
  "ok": false,
  "error": {
    "code": "SLOT_FULL",
    "message": "That time slot is no longer available. Please choose another open time."
  }
}
```

### 2.3 `getCustomerBookings(customerId)`

Returns a defensive array of `BookingRecord` objects owned strictly by `customerId`.
- Missing, non-string, or unknown `customerId` returns `[]`.
- Records belonging to any other customer MUST never appear in the result.

### 2.4 `getSlots()`

Returns a defensive array of `SlotRecord` snapshots (`{ id, label, capacity, remaining }`) suitable for populating the slot picker and verifying capacity conservation.

---

## 3. Explicit Error Taxonomy

| Code | HTTP Analog | Trigger Condition | State Mutation | Safe UI Recovery |
| --- | --- | --- | --- | --- |
| `SLOT_FULL` | `409 Conflict` | `targetSlot.remaining <= 0` at atomic reservation time. | None | Refresh slots; prompt user to pick another open slot. |
| `UNAUTHORIZED` | `403 Forbidden` | Missing `customerId` or `booking.customerId !== customerId`. | None | Show neutral access error; zero details about the booking owner. |
| `INVALID_SLOT` | `400 Bad Request` | `newSlotId` does not exist in the slot ledger. | None | Prompt user to select a valid listed slot. |
| `NOT_FOUND` | `404 Not Found` | `bookingId` does not exist in the booking ledger. | None | Show empty/not-found state without listing other bookings. |
| `INVALID_REQUEST` | `400 Bad Request` | Missing or malformed required fields (`bookingId`, `newSlotId`, non-string `idempotencyKey`). | None | Highlight invalid field inline; allow correction. |
| `IDEMPOTENCY_CONFLICT` | `409 Conflict` | Same `(customerId, idempotencyKey)` reused with a different `bookingId` or `newSlotId`. | None | Generate a fresh idempotency key for a distinct change request. |

---

## 4. Non-Negotiable Invariants

- **`INV-01` (Single-Slot Atomicity & Capacity Conservation):** For every slot `s`, `0 <= s.remaining <= s.capacity` holds before and after every concurrent or sequential `rescheduleBooking` call. Check-and-reserve executes in one atomic critical section with zero `await` yields between inspecting `remaining` and committing both the target decrement and previous-slot release. Under a simultaneous last-slot race (`remaining === 1`), strictly one caller succeeds and all others fail closed with `SLOT_FULL`.
- **`INV-02` (Customer Record Isolation / Anti-IDOR):** Every read (`getCustomerBookings`) and mutation (`rescheduleBooking`) enforces `booking.customerId === customerId` server-side before mutating state or returning receipt data. Cross-customer requests fail closed with `UNAUTHORIZED` and never expose another customer's `customerId`, `customerName`, `customerEmail`, or booking history.
- **`INV-03` (Idempotent Replay Safety):** Any rapid double-tap or dropped-connection retry presenting the same `(customerId, idempotencyKey)` and matching `(bookingId, newSlotId)` returns `ok: true`, `replayed: true`, and the exact original `confirmationId` without decrementing capacity again—even if the target slot's `remaining` count has since reached `0`. Reusing an `idempotencyKey` across different parameters fails closed with `IDEMPOTENCY_CONFLICT`.

---

## 5. Slice Handoff DAG

1. `booking-contract` (`PropellerHead`) -> locks `docs/booking-contract.md` (interfaces, error codes, `INV-01..INV-03`).
2. `booking-core` (`NeckBeard`) -> implements `src/booking-service.js` satisfying `INV-01..INV-03`.
3. `booking-ui` (`Hipster`) -> implements `src/booking-ui.html` and `src/booking-ui.css` covering `empty`, `loading`, `confirmed`, and `error` recovery states mapped to the error taxonomy above.
4. `booking-redteam` (`EdgeLord`, read-only) -> stress-tests `src/booking-service.js`, `src/booking-ui.html`, and `docs/booking-contract.md` against all invariants without happy-path mocks.
