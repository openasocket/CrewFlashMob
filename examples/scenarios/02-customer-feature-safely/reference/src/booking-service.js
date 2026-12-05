'use strict';

/**
 * Self-serve booking reschedule service (HARDENED REFERENCE).
 *
 * Trust boundary: [ext] Customer UI / HTTP handler -> [int] BookingService ledger.
 * Load assumption: <= 2,000 reschedule requests/minute peak rush traffic.
 * Invariants enforced:
 * - INV-01: Atomic check-and-reserve (zero await yield in critical section; remaining in [0, capacity]).
 * - INV-02: Strict server-side customerId authorization on reads & mutations (zero cross-customer leakage).
 * - INV-03: Customer-scoped, bounded idempotency ledger returning exact original confirmation on replay.
 */

const ERROR_CODES = Object.freeze({
  SLOT_FULL: 'SLOT_FULL',
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVALID_SLOT: 'INVALID_SLOT',
  NOT_FOUND: 'NOT_FOUND',
  INVALID_REQUEST: 'INVALID_REQUEST',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
});

const MAX_IDEMPOTENCY_ENTRIES = 10000;

const DEFAULT_STATE = Object.freeze({
  slots: [
    { id: 'slot-0900', label: '09:00 AM', capacity: 2, remaining: 1 },
    { id: 'slot-1100', label: '11:00 AM', capacity: 2, remaining: 1 },
    { id: 'slot-1400', label: '02:00 PM', capacity: 1, remaining: 1 },
    { id: 'slot-1600', label: '04:00 PM', capacity: 1, remaining: 0 },
  ],
  bookings: [
    {
      id: 'bk-101',
      customerId: 'cust-alice',
      customerName: 'Alice Mercer',
      customerEmail: 'alice@example.test',
      slotId: 'slot-0900',
      status: 'confirmed',
      confirmationId: 'conf-initial-101',
    },
    {
      id: 'bk-102',
      customerId: 'cust-bob',
      customerName: 'Bob Patel',
      customerEmail: 'bob@example.test',
      slotId: 'slot-1100',
      status: 'confirmed',
      confirmationId: 'conf-initial-102',
    },
  ],
});

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cloneSlot(slot) {
  return {
    id: slot.id,
    label: slot.label,
    capacity: slot.capacity,
    remaining: slot.remaining,
  };
}

function cloneBooking(booking) {
  return {
    id: booking.id,
    customerId: booking.customerId,
    customerName: booking.customerName,
    slotId: booking.slotId,
    status: booking.status,
    confirmationId: booking.confirmationId,
  };
}

function fail(code, message) {
  return {
    ok: false,
    error: { code, message },
  };
}

function createBookingService(initialState = DEFAULT_STATE) {
  const slotsMap = new Map();
  const bookingsMap = new Map();
  const idempotencyMap = new Map();
  let confirmationSeq = 1;

  const source = initialState && typeof initialState === 'object' ? initialState : DEFAULT_STATE;

  for (const rawSlot of Array.isArray(source.slots) ? source.slots : []) {
    if (!rawSlot || typeof rawSlot !== 'object') continue;
    const id = nonEmptyString(rawSlot.id);
    if (!id) continue;
    const capacity = Number.isInteger(rawSlot.capacity) && rawSlot.capacity >= 0 ? rawSlot.capacity : 0;
    const remaining =
      Number.isInteger(rawSlot.remaining) && rawSlot.remaining >= 0
        ? Math.min(rawSlot.remaining, capacity)
        : 0;
    slotsMap.set(id, {
      id,
      label: typeof rawSlot.label === 'string' && rawSlot.label.trim() ? rawSlot.label.trim() : id,
      capacity,
      remaining,
    });
  }

  for (const rawBooking of Array.isArray(source.bookings) ? source.bookings : []) {
    if (!rawBooking || typeof rawBooking !== 'object') continue;
    const id = nonEmptyString(rawBooking.id);
    const customerId = nonEmptyString(rawBooking.customerId);
    const slotId = nonEmptyString(rawBooking.slotId);
    if (!id || !customerId || !slotId) continue;
    bookingsMap.set(id, {
      id,
      customerId,
      customerName: typeof rawBooking.customerName === 'string' ? rawBooking.customerName : '',
      customerEmail: typeof rawBooking.customerEmail === 'string' ? rawBooking.customerEmail : '',
      slotId,
      status: rawBooking.status === 'confirmed' ? 'confirmed' : 'confirmed',
      confirmationId:
        typeof rawBooking.confirmationId === 'string' && rawBooking.confirmationId.trim()
          ? rawBooking.confirmationId.trim()
          : `conf-init-${id}`,
    });
  }

  function recordIdempotency(compositeKey, fingerprint, receipt) {
    if (idempotencyMap.size >= MAX_IDEMPOTENCY_ENTRIES && !idempotencyMap.has(compositeKey)) {
      const oldestKey = idempotencyMap.keys().next().value;
      if (oldestKey !== undefined) {
        idempotencyMap.delete(oldestKey);
      }
    }
    idempotencyMap.set(compositeKey, {
      fingerprint,
      receipt: {
        ok: true,
        confirmationId: receipt.confirmationId,
        booking: cloneBooking(receipt.booking),
        slot: cloneSlot(receipt.slot),
      },
    });
  }

  /**
   * Executes the entire validation, authorization, idempotency check, and slot swap
   * synchronously before resolving its Promise so concurrent Promise.all callers
   * cannot interleave between checking capacity and committing state (INV-01).
   */
  async function rescheduleBooking(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return fail(ERROR_CODES.INVALID_REQUEST, 'A valid reschedule request payload is required.');
    }

    const customerId = nonEmptyString(request.customerId);
    if (!customerId) {
      return fail(ERROR_CODES.UNAUTHORIZED, 'You must be signed in to modify a booking.');
    }

    const bookingId = nonEmptyString(request.bookingId);
    const newSlotId = nonEmptyString(request.newSlotId);
    if (!bookingId || !newSlotId) {
      return fail(ERROR_CODES.INVALID_REQUEST, 'Both bookingId and newSlotId are required.');
    }

    let idempotencyKey = null;
    if (request.idempotencyKey !== undefined && request.idempotencyKey !== null) {
      idempotencyKey = nonEmptyString(request.idempotencyKey);
      if (!idempotencyKey) {
        return fail(ERROR_CODES.INVALID_REQUEST, 'idempotencyKey must be a non-empty string when provided.');
      }
    }

    // INV-02: Server-side object ownership authorization before any replay or mutation.
    const booking = bookingsMap.get(bookingId);
    if (!booking) {
      return fail(ERROR_CODES.NOT_FOUND, 'Booking not found.');
    }
    if (booking.customerId !== customerId) {
      return fail(ERROR_CODES.UNAUTHORIZED, 'You do not have permission to modify this booking.');
    }

    // INV-03: Customer-scoped idempotent replay check.
    const compositeKey = idempotencyKey ? `${customerId}::${idempotencyKey}` : null;
    const fingerprint = `${bookingId}::${newSlotId}`;
    if (compositeKey && idempotencyMap.has(compositeKey)) {
      const existing = idempotencyMap.get(compositeKey);
      if (existing.fingerprint !== fingerprint) {
        return fail(
          ERROR_CODES.IDEMPOTENCY_CONFLICT,
          'This request key was already used for a different booking change.'
        );
      }
      const liveSlot = slotsMap.get(existing.receipt.slot.id) || existing.receipt.slot;
      return {
        ok: true,
        confirmationId: existing.receipt.confirmationId,
        replayed: true,
        booking: cloneBooking(existing.receipt.booking),
        slot: cloneSlot(liveSlot),
      };
    }

    const targetSlot = slotsMap.get(newSlotId);
    if (!targetSlot) {
      return fail(ERROR_CODES.INVALID_SLOT, 'Selected time slot does not exist.');
    }

    // Moving to the exact slot already held is a safe no-op without mutating capacity.
    if (booking.slotId === targetSlot.id) {
      const receipt = {
        ok: true,
        confirmationId: booking.confirmationId,
        replayed: false,
        booking: cloneBooking(booking),
        slot: cloneSlot(targetSlot),
      };
      if (compositeKey) {
        recordIdempotency(compositeKey, fingerprint, receipt);
      }
      return receipt;
    }

    // INV-01: Atomic capacity check and commit (no await between check and decrement).
    if (targetSlot.remaining <= 0) {
      return fail(
        ERROR_CODES.SLOT_FULL,
        'That time slot is no longer available. Please choose another open time.'
      );
    }

    const previousSlot = slotsMap.get(booking.slotId);
    targetSlot.remaining -= 1;
    if (previousSlot && previousSlot.remaining < previousSlot.capacity) {
      previousSlot.remaining += 1;
    }

    booking.slotId = targetSlot.id;
    booking.confirmationId = `conf-${confirmationSeq++}-${booking.id}`;

    const receipt = {
      ok: true,
      confirmationId: booking.confirmationId,
      replayed: false,
      booking: cloneBooking(booking),
      slot: cloneSlot(targetSlot),
    };

    if (compositeKey) {
      recordIdempotency(compositeKey, fingerprint, receipt);
    }

    return receipt;
  }

  function getCustomerBookings(customerId) {
    const cleanId = nonEmptyString(customerId);
    if (!cleanId) return [];
    const owned = [];
    for (const booking of bookingsMap.values()) {
      if (booking.customerId === cleanId) {
        owned.push(cloneBooking(booking));
      }
    }
    return owned;
  }

  function getSlots() {
    const list = [];
    for (const slot of slotsMap.values()) {
      list.push(cloneSlot(slot));
    }
    return list;
  }

  return {
    rescheduleBooking,
    getCustomerBookings,
    getSlots,
  };
}

module.exports = {
  ERROR_CODES,
  createBookingService,
};
