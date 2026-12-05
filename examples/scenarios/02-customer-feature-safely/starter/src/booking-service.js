'use strict';

/**
 * Prototype self-serve booking reschedule service (DELIBERATELY BUGGY STARTER).
 *
 * Known launch blockers intentionally present in starter/:
 * 1. Missing ownership check — any customer can reschedule another customer's booking.
 * 2. Ignores idempotencyKey — rapid double-taps and dropped-connection retries re-execute.
 * 3. Async TOCTOU race — yields before decrementing capacity, allowing last-slot overbooking.
 * 4. Record leak — getCustomerBookings() returns every customer's records and errors expose emails.
 */

const DEFAULT_STATE = {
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
};

function createBookingService(initialState = DEFAULT_STATE) {
  const slots = (initialState.slots || []).map((s) => ({ ...s }));
  const bookings = (initialState.bookings || []).map((b) => ({ ...b }));
  let seq = 1;

  function findSlot(slotId) {
    return slots.find((s) => s.id === slotId);
  }

  async function rescheduleBooking({ bookingId, customerId, newSlotId, idempotencyKey } = {}) {
    // BUG 2: idempotencyKey is ignored completely.
    void idempotencyKey;

    const booking = bookings.find((b) => b.id === bookingId);
    if (!booking) {
      return {
        ok: false,
        error: {
          code: 'ERROR',
          // BUG 4: leaks all existing booking records in error diagnostics.
          message: `Booking ${bookingId} not found. Active bookings: ${bookings.map((b) => `${b.id}:${b.customerEmail}`).join(', ')}`,
        },
      };
    }

    // BUG 1: No ownership check! customerId is accepted and ignored, allowing cross-customer IDOR.
    void customerId;

    const targetSlot = findSlot(newSlotId);
    if (!targetSlot) {
      return {
        ok: false,
        error: {
          code: 'ERROR',
          message: `Unknown slot ${newSlotId} for ${booking.customerEmail}`,
        },
      };
    }

    if (targetSlot.remaining <= 0) {
      return {
        ok: false,
        error: {
          code: 'FULL',
          message: `Slot ${newSlotId} is full (requested for ${booking.customerEmail})`,
        },
      };
    }

    const previousSlot = findSlot(booking.slotId);

    // BUG 3: Async check-then-write TOCTOU race!
    // Yielding after reading previousSlot and checking remaining > 0 lets simultaneous
    // last-slot requests or rapid double-taps BOTH pass and corrupt capacity.
    await Promise.resolve();

    if (previousSlot) {
      previousSlot.remaining += 1;
    }

    targetSlot.remaining -= 1;
    booking.slotId = targetSlot.id;
    booking.confirmationId = `conf-${Date.now()}-${seq++}`;

    return {
      ok: true,
      confirmationId: booking.confirmationId,
      replayed: false,
      booking: { ...booking },
      slot: { ...targetSlot },
    };
  }

  function getCustomerBookings(customerId) {
    // BUG 4: Ignores customerId filter and leaks every customer's records & emails.
    void customerId;
    return bookings.map((b) => ({ ...b }));
  }

  function getSlots() {
    return slots.map((s) => ({ ...s }));
  }

  return {
    rescheduleBooking,
    getCustomerBookings,
    getSlots,
  };
}

module.exports = {
  createBookingService,
};
