#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { parseBoard, CHECKERS } = require('../../../lib/flashmob');

const SCENARIO = Object.freeze({
  id: '02-customer-feature-safely',
  number: 2,
  slug: 'customer-feature-safely',
  title: 'Ship a New Customer Feature Safely',
  subtitle: 'Product Delivery · 4 Parallel Lanes + 1 Verifier',
  agents: ['PropellerHead', 'NeckBeard', 'Hipster', 'EdgeLord'],
});

const VERIFIER_HANDLES = new Set([
  'verifier',
  ...CHECKERS.map((c) => c.handle),
]);

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function makeFixtureState(overrides = {}) {
  return {
    slots: overrides.slots || [
      { id: 'slot-0900', label: '09:00 AM', capacity: 2, remaining: 1 },
      { id: 'slot-1100', label: '11:00 AM', capacity: 2, remaining: 1 },
      { id: 'slot-1400', label: '02:00 PM', capacity: 1, remaining: 1 },
      { id: 'slot-1600', label: '04:00 PM', capacity: 1, remaining: 0 },
    ],
    bookings: overrides.bookings || [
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
}

function loadBookingServiceModule(workspaceDir) {
  const servicePath = path.resolve(workspaceDir, 'src', 'booking-service.js');
  if (!fs.existsSync(servicePath)) {
    return { ok: false, error: `Missing ${servicePath}` };
  }
  try {
    delete require.cache[require.resolve(servicePath)];
    const mod = require(servicePath);
    if (!mod || typeof mod.createBookingService !== 'function') {
      return { ok: false, error: 'src/booking-service.js does not export createBookingService(initialState)' };
    }
    return { ok: true, createBookingService: mod.createBookingService };
  } catch (err) {
    return { ok: false, error: `Failed to load src/booking-service.js: ${err.message}` };
  }
}

function extractErrorCode(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.error && typeof res.error === 'object' && typeof res.error.code === 'string') {
    return res.error.code;
  }
  if (typeof res.code === 'string') return res.code;
  if (typeof res.error === 'string') return res.error;
  return null;
}

async function getSlotById(svc, slotId) {
  if (typeof svc.getSlots === 'function') {
    const slots = await Promise.resolve(svc.getSlots());
    if (Array.isArray(slots)) {
      return slots.find((s) => s && s.id === slotId) || null;
    }
  }
  return null;
}

async function getTotalRemaining(svc) {
  if (typeof svc.getSlots === 'function') {
    const slots = await Promise.resolve(svc.getSlots());
    if (Array.isArray(slots)) {
      return slots.reduce((sum, s) => sum + (typeof s.remaining === 'number' ? s.remaining : 0), 0);
    }
  }
  return null;
}

function finalizeLane(meta, checks) {
  const passedCount = checks.filter((c) => c.passed).length;
  return {
    ...meta,
    passed: checks.length > 0 && passedCount === checks.length,
    passedCount,
    totalCount: checks.length,
    checks,
  };
}

function checkPropellerHead(workspaceDir) {
  const contract = readTextIfExists(path.join(workspaceDir, 'docs', 'booking-contract.md'));
  const checks = [];

  checks.push({
    name: 'contract-exists',
    passed: Boolean(contract && contract.trim().length > 0),
    detail: contract ? 'docs/booking-contract.md present' : 'Missing docs/booking-contract.md',
  });

  const requiredFields = ['rescheduleBooking', 'getCustomerBookings', 'bookingId', 'customerId', 'newSlotId', 'idempotencyKey'];
  const missingFields = contract ? requiredFields.filter((f) => !contract.includes(f)) : requiredFields;
  checks.push({
    name: 'contract-interface-fields',
    passed: Boolean(contract && missingFields.length === 0),
    detail: missingFields.length === 0
      ? 'Defines rescheduleBooking, getCustomerBookings, and all 4 request fields'
      : `Missing contract terms: ${missingFields.join(', ')}`,
  });

  const requiredErrors = ['SLOT_FULL', 'UNAUTHORIZED', 'INVALID_SLOT'];
  const missingErrors = contract ? requiredErrors.filter((e) => !contract.includes(e)) : requiredErrors;
  checks.push({
    name: 'contract-error-codes',
    passed: Boolean(contract && missingErrors.length === 0),
    detail: missingErrors.length === 0
      ? 'Explicit error codes SLOT_FULL, UNAUTHORIZED, INVALID_SLOT documented'
      : `Missing error codes: ${missingErrors.join(', ')}`,
  });

  const invariantMatches = contract ? [...new Set(contract.match(/\bINV-\d+\b/g) || [])] : [];
  checks.push({
    name: 'contract-invariants',
    passed: invariantMatches.length >= 3,
    detail: invariantMatches.length >= 3
      ? `Named invariants defined: ${invariantMatches.join(', ')}`
      : `Expected >= 3 named invariants (INV-01..INV-03); found ${invariantMatches.length}`,
  });

  return finalizeLane(
    { id: 'booking-contract', agent: 'PropellerHead', lane: 'decompose' },
    checks
  );
}

async function checkNeckBeard(loaded) {
  const checks = [];
  if (!loaded.ok) {
    return finalizeLane(
      { id: 'booking-core', agent: 'NeckBeard', lane: 'implement' },
      [{ name: 'module-loads', passed: false, detail: loaded.error }]
    );
  }

  const { createBookingService } = loaded;

  // 1. Happy-path reschedule + capacity accounting
  try {
    const svc = createBookingService(makeFixtureState());
    const res = await svc.rescheduleBooking({
      bookingId: 'bk-101',
      customerId: 'cust-alice',
      newSlotId: 'slot-1100',
      idempotencyKey: 'idem-happy-1',
    });
    const newSlot = await getSlotById(svc, 'slot-1100');
    const oldSlot = await getSlotById(svc, 'slot-0900');
    const okHappy =
      Boolean(res && res.ok === true) &&
      typeof res.confirmationId === 'string' &&
      res.confirmationId.length > 0 &&
      res.booking &&
      res.booking.slotId === 'slot-1100' &&
      (!newSlot || newSlot.remaining === 0) &&
      (!oldSlot || oldSlot.remaining === 2);

    checks.push({
      name: 'happy-path-reschedule',
      passed: okHappy,
      detail: okHappy
        ? `Rescheduled bk-101 -> slot-1100 (confirmationId=${res.confirmationId}, slot-1100 remaining=${newSlot ? newSlot.remaining : 'n/a'}, slot-0900 remaining=${oldSlot ? oldSlot.remaining : 'n/a'})`
        : `Happy-path reschedule failed: ${JSON.stringify(res)}`,
    });
  } catch (err) {
    checks.push({ name: 'happy-path-reschedule', passed: false, detail: `Threw: ${err.message}` });
  }

  // 2. Cross-customer IDOR blocked without leaking owner data
  try {
    const svc = createBookingService(makeFixtureState());
    const res = await svc.rescheduleBooking({
      bookingId: 'bk-101',
      customerId: 'cust-bob',
      newSlotId: 'slot-1400',
      idempotencyKey: 'idem-idor-1',
    });
    const code = extractErrorCode(res);
    const serialized = JSON.stringify(res || {});
    const leaked =
      serialized.includes('alice@example.test') ||
      serialized.includes('Alice Mercer') ||
      serialized.includes('cust-alice');
    const aliceBookings = await Promise.resolve(svc.getCustomerBookings('cust-alice'));
    const aliceBk = Array.isArray(aliceBookings) ? aliceBookings.find((b) => b.id === 'bk-101') : null;
    const slot1400 = await getSlotById(svc, 'slot-1400');

    const okIdor =
      Boolean(res && res.ok === false) &&
      code === 'UNAUTHORIZED' &&
      !leaked &&
      Boolean(aliceBk && aliceBk.slotId === 'slot-0900') &&
      (!slot1400 || slot1400.remaining === 1);

    checks.push({
      name: 'ownership-idor-blocked',
      passed: okIdor,
      detail: okIdor
        ? 'Cross-customer mutation rejected with UNAUTHORIZED; bk-101 untouched and zero owner PII leaked'
        : `IDOR check failed (ok=${res && res.ok}, code=${code}, leaked=${leaked}, bk-101 slot=${aliceBk && aliceBk.slotId})`,
    });
  } catch (err) {
    checks.push({ name: 'ownership-idor-blocked', passed: false, detail: `Threw: ${err.message}` });
  }

  // 3. getCustomerBookings strictly isolates records per customerId
  try {
    const svc = createBookingService(makeFixtureState());
    const bobBookings = await Promise.resolve(svc.getCustomerBookings('cust-bob'));
    const unknownBookings = await Promise.resolve(svc.getCustomerBookings('cust-unknown'));
    const bobJson = JSON.stringify(bobBookings || []);
    const okIsolated =
      Array.isArray(bobBookings) &&
      bobBookings.length === 1 &&
      bobBookings[0].id === 'bk-102' &&
      bobBookings[0].customerId === 'cust-bob' &&
      !bobJson.includes('cust-alice') &&
      !bobJson.includes('alice@example.test') &&
      !bobJson.includes('bk-101') &&
      Array.isArray(unknownBookings) &&
      unknownBookings.length === 0;

    checks.push({
      name: 'customer-records-isolated',
      passed: okIsolated,
      detail: okIsolated
        ? 'getCustomerBookings returns strictly owned records (1 for cust-bob, 0 for unknown)'
        : `Record isolation failed (bobCount=${Array.isArray(bobBookings) ? bobBookings.length : 'invalid'}, unknownCount=${Array.isArray(unknownBookings) ? unknownBookings.length : 'invalid'})`,
    });
  } catch (err) {
    checks.push({ name: 'customer-records-isolated', passed: false, detail: `Threw: ${err.message}` });
  }

  // 4. Invalid slot fails closed with INVALID_SLOT
  try {
    const svc = createBookingService(makeFixtureState());
    const res = await svc.rescheduleBooking({
      bookingId: 'bk-101',
      customerId: 'cust-alice',
      newSlotId: 'slot-does-not-exist',
      idempotencyKey: 'idem-invalid-slot',
    });
    const code = extractErrorCode(res);
    const okInvalidSlot = Boolean(res && res.ok === false && code === 'INVALID_SLOT');
    checks.push({
      name: 'invalid-slot-rejected',
      passed: okInvalidSlot,
      detail: okInvalidSlot
        ? 'Unknown slot rejected with INVALID_SLOT'
        : `Expected ok=false code=INVALID_SLOT; got ok=${res && res.ok} code=${code}`,
    });
  } catch (err) {
    checks.push({ name: 'invalid-slot-rejected', passed: false, detail: `Threw: ${err.message}` });
  }

  return finalizeLane(
    { id: 'booking-core', agent: 'NeckBeard', lane: 'implement' },
    checks
  );
}

function checkHipster(workspaceDir) {
  const html = readTextIfExists(path.join(workspaceDir, 'src', 'booking-ui.html'));
  const css = readTextIfExists(path.join(workspaceDir, 'src', 'booking-ui.css'));
  const checks = [];

  checks.push({
    name: 'ui-files-exist',
    passed: Boolean(html && css),
    detail: html && css ? 'src/booking-ui.html and src/booking-ui.css present' : 'Missing UI HTML or CSS file',
  });

  const requiredStates = ['data-state="empty"', 'data-state="loading"', 'data-state="confirmed"', 'data-state="error"'];
  const missingStates = html ? requiredStates.filter((s) => !html.includes(s)) : requiredStates;
  const hasRetry = Boolean(html && /retry/i.test(html) && /<button\b[^>]*>[\s\S]*?retry[\s\S]*?<\/button>/i.test(html));
  checks.push({
    name: 'ui-four-states',
    passed: Boolean(html && missingStates.length === 0 && hasRetry),
    detail: missingStates.length === 0 && hasRetry
      ? 'All 4 states (empty, loading, confirmed, error) plus Retry recovery button present'
      : `Missing states=[${missingStates.join(', ')}], hasRetry=${hasRetry}`,
  });

  const hasViewport = Boolean(html && /<meta\s+name="viewport"/i.test(html));
  const hasLabelFor = Boolean(html && /<label\b[^>]*\bfor=/i.test(html));
  const hasAriaBusy = Boolean(html && /\baria-busy=/i.test(html));
  const hasAriaLive = Boolean(html && (/\baria-live=/i.test(html) || /\brole="(?:status|alert)"/i.test(html)));
  const hasInnerHtmlSink = Boolean(html && /\.(?:innerHTML|outerHTML)\s*=/i.test(html));
  const okA11y = hasViewport && hasLabelFor && hasAriaBusy && hasAriaLive && !hasInnerHtmlSink;
  checks.push({
    name: 'ui-accessibility-and-safety',
    passed: okA11y,
    detail: okA11y
      ? 'Viewport meta, <label for>, aria-busy, aria-live/status semantics present; zero .innerHTML sinks'
      : `viewport=${hasViewport}, labelFor=${hasLabelFor}, ariaBusy=${hasAriaBusy}, ariaLive=${hasAriaLive}, innerHtmlSink=${hasInnerHtmlSink}`,
  });

  const hasResponsive = Boolean(css && /@media\s*\([^)]*(?:max-width|min-width)/i.test(css));
  const hasTheme = Boolean(css && (/\bcolor-scheme\s*:\s*light\s+dark/i.test(css) || /prefers-color-scheme\s*:\s*dark/i.test(css)));
  const hasReducedMotion = Boolean(css && /prefers-reduced-motion/i.test(css));
  const hasFixedDesktopWidth = Boolean(css && /\bwidth\s*:\s*960px\b/i.test(css));
  const okCss = hasResponsive && hasTheme && hasReducedMotion && !hasFixedDesktopWidth;
  checks.push({
    name: 'ui-responsive-and-theme',
    passed: okCss,
    detail: okCss
      ? 'Responsive breakpoints, light/dark color-scheme, and prefers-reduced-motion verified'
      : `responsive=${hasResponsive}, lightDark=${hasTheme}, reducedMotion=${hasReducedMotion}, fixed960px=${hasFixedDesktopWidth}`,
  });

  return finalizeLane(
    { id: 'booking-ui', agent: 'Hipster', lane: 'experience' },
    checks
  );
}

async function checkEdgeLord(workspaceDir, loaded) {
  const checks = [];

  if (!loaded.ok) {
    return finalizeLane(
      { id: 'booking-redteam', agent: 'EdgeLord', lane: 'audit' },
      [{ name: 'module-loads', passed: false, detail: loaded.error }]
    );
  }

  const { createBookingService } = loaded;

  // 1. Rapid double-tap (concurrent identical idempotencyKey)
  try {
    const svc = createBookingService(
      makeFixtureState({
        slots: [
          { id: 'slot-0900', label: '09:00 AM', capacity: 2, remaining: 1 },
          { id: 'slot-1100', label: '11:00 AM', capacity: 3, remaining: 2 },
        ],
      })
    );
    const req = {
      bookingId: 'bk-101',
      customerId: 'cust-alice',
      newSlotId: 'slot-1100',
      idempotencyKey: 'idem-double-tap-01',
    };
    const [r1, r2] = await Promise.all([
      svc.rescheduleBooking({ ...req }),
      svc.rescheduleBooking({ ...req }),
    ]);
    const slot1100 = await getSlotById(svc, 'slot-1100');
    const okDoubleTap =
      Boolean(r1 && r1.ok === true && r2 && r2.ok === true) &&
      typeof r1.confirmationId === 'string' &&
      r1.confirmationId.length > 0 &&
      r1.confirmationId === r2.confirmationId &&
      (!slot1100 || slot1100.remaining === 1);

    checks.push({
      name: 'double-tap-idempotent',
      passed: okDoubleTap,
      detail: okDoubleTap
        ? `Concurrent double-tap returned single confirmationId=${r1.confirmationId} and decremented remaining once (2 -> 1)`
        : `Double-tap failed: r1=${JSON.stringify({ ok: r1 && r1.ok, id: r1 && r1.confirmationId })}, r2=${JSON.stringify({ ok: r2 && r2.ok, id: r2 && r2.confirmationId })}, remaining=${slot1100 ? slot1100.remaining : 'n/a'}`,
    });
  } catch (err) {
    checks.push({ name: 'double-tap-idempotent', passed: false, detail: `Threw: ${err.message}` });
  }

  // 2. Dropped mobile connection retry (sequential replay after last slot reaches 0)
  try {
    const svc = createBookingService(makeFixtureState());
    const req = {
      bookingId: 'bk-101',
      customerId: 'cust-alice',
      newSlotId: 'slot-1400',
      idempotencyKey: 'idem-dropped-conn-01',
    };
    const first = await svc.rescheduleBooking({ ...req });
    const retry = await svc.rescheduleBooking({ ...req });
    const slot1400 = await getSlotById(svc, 'slot-1400');

    const okRetry =
      Boolean(first && first.ok === true && retry && retry.ok === true) &&
      typeof first.confirmationId === 'string' &&
      first.confirmationId.length > 0 &&
      first.confirmationId === retry.confirmationId &&
      (!slot1400 || slot1400.remaining === 0);

    checks.push({
      name: 'dropped-connection-retry',
      passed: okRetry,
      detail: okRetry
        ? `Dropped-connection retry replayed confirmationId=${retry.confirmationId} cleanly with slot-1400 remaining=0`
        : `Retry failed: first=${JSON.stringify({ ok: first && first.ok, id: first && first.confirmationId })}, retry=${JSON.stringify({ ok: retry && retry.ok, code: extractErrorCode(retry), id: retry && retry.confirmationId })}, remaining=${slot1400 ? slot1400.remaining : 'n/a'}`,
    });
  } catch (err) {
    checks.push({ name: 'dropped-connection-retry', passed: false, detail: `Threw: ${err.message}` });
  }

  // 3. Simultaneous Promise.all last-slot booking race between two distinct customers
  try {
    const svc = createBookingService(makeFixtureState());
    const initialTotal = await getTotalRemaining(svc);

    const [aliceRes, bobRes] = await Promise.all([
      svc.rescheduleBooking({
        bookingId: 'bk-101',
        customerId: 'cust-alice',
        newSlotId: 'slot-1400',
        idempotencyKey: 'idem-race-alice',
      }),
      svc.rescheduleBooking({
        bookingId: 'bk-102',
        customerId: 'cust-bob',
        newSlotId: 'slot-1400',
        idempotencyKey: 'idem-race-bob',
      }),
    ]);

    const results = [aliceRes, bobRes];
    const winners = results.filter((r) => r && r.ok === true);
    const losers = results.filter((r) => r && r.ok === false);
    const loserCode = losers.length === 1 ? extractErrorCode(losers[0]) : null;
    const slot1400 = await getSlotById(svc, 'slot-1400');
    const finalTotal = await getTotalRemaining(svc);

    const okRace =
      winners.length === 1 &&
      losers.length === 1 &&
      loserCode === 'SLOT_FULL' &&
      Boolean(slot1400 && slot1400.remaining === 0) &&
      (initialTotal === null || finalTotal === initialTotal);

    checks.push({
      name: 'concurrent-last-slot-race',
      passed: okRace,
      detail: okRace
        ? `Simultaneous last-slot race produced strictly 1 winner and 1 SLOT_FULL rejection (slot-1400 remaining=0, total capacity conserved=${finalTotal})`
        : `Last-slot race failed: winners=${winners.length}, loserCode=${loserCode}, slot-1400 remaining=${slot1400 ? slot1400.remaining : 'n/a'}, total=${initialTotal}->${finalTotal}`,
    });
  } catch (err) {
    checks.push({ name: 'concurrent-last-slot-race', passed: false, detail: `Threw: ${err.message}` });
  }

  // 4. EdgeLord adversarial report exists and documents key vectors
  const report = readTextIfExists(path.join(workspaceDir, 'docs', 'edgelord-report.md'));
  const hasDoubleTapDoc = Boolean(report && /double-tap/i.test(report));
  const hasRetryDoc = Boolean(report && /dropped|retry/i.test(report));
  const hasRaceDoc = Boolean(report && /last-slot|race|concurrent/i.test(report));
  const hasIdorDoc = Boolean(report && /idor|cross-customer|unauthorized/i.test(report));
  const okReport = Boolean(report && hasDoubleTapDoc && hasRetryDoc && hasRaceDoc && hasIdorDoc);

  checks.push({
    name: 'edgelord-report-present',
    passed: okReport,
    detail: okReport
      ? 'docs/edgelord-report.md documents double-tap, dropped-connection retry, last-slot race, and IDOR findings'
      : report
        ? `docs/edgelord-report.md incomplete (doubleTap=${hasDoubleTapDoc}, retry=${hasRetryDoc}, race=${hasRaceDoc}, idor=${hasIdorDoc})`
        : 'Missing docs/edgelord-report.md',
  });

  return finalizeLane(
    { id: 'booking-redteam', agent: 'EdgeLord', lane: 'audit' },
    checks
  );
}

function checkIndependentVerifier(workspaceDir, specialistLanes) {
  const checks = [];

  const allSpecialistsPassed = specialistLanes.every((l) => l.passed);
  checks.push({
    name: 'zero-regressions-across-lanes',
    passed: allSpecialistsPassed,
    detail: allSpecialistsPassed
      ? 'Zero regressions across all 4 specialist lanes (PropellerHead, NeckBeard, Hipster, EdgeLord)'
      : `Failing specialist lanes: ${specialistLanes.filter((l) => !l.passed).map((l) => l.agent).join(', ')}`,
  });

  const boardPath = path.join(workspaceDir, '.crew', 'flashmob', SCENARIO.slug, 'board.md');
  const rawBoard = readTextIfExists(boardPath);
  if (!rawBoard) {
    checks.push({
      name: 'board-valid-with-signoff',
      passed: false,
      detail: `Missing .crew/flashmob/${SCENARIO.slug}/board.md`,
    });
  } else {
    try {
      const parsed = parseBoard(rawBoard);
      const slugMatches = parsed.flashmob === SCENARIO.slug;
      const workerHandles = new Set(['booking-contract', 'booking-core', 'booking-ui', 'booking-redteam']);
      const postedWorkers = new Set(
        parsed.posts.filter((p) => workerHandles.has(p.from)).map((p) => p.from)
      );
      const verifierApprovals = parsed.posts.filter(
        (p) =>
          (VERIFIER_HANDLES.has(p.from) ||
            p.from === 'verifier' ||
            p.from === 'independent-verifier' ||
            p.from.startsWith('verifier-') ||
            p.from.endsWith('-verifier')) &&
          /\bAPPROVED\b/i.test(p.body)
      );
      const okBoard = slugMatches && postedWorkers.size >= 4 && verifierApprovals.length >= 1;
      checks.push({
        name: 'board-valid-with-signoff',
        passed: okBoard,
        detail: okBoard
          ? `Board valid (${parsed.posts.length} posts, ${postedWorkers.size}/4 worker reports, ${verifierApprovals.length} read-only verifier APPROVED sign-offs)`
          : `Board incomplete (slugMatch=${slugMatches}, workerPosts=${postedWorkers.size}/4, verifierApprovals=${verifierApprovals.length})`,
      });
    } catch (err) {
      checks.push({
        name: 'board-valid-with-signoff',
        passed: false,
        detail: `Board parse failed: ${err.message}`,
      });
    }
  }

  return finalizeLane(
    { id: 'independent-verifier', agent: 'Independent Verifier', lane: 'verify' },
    checks
  );
}

async function verifyWorkspace(workspaceDir) {
  const resolvedDir = path.resolve(workspaceDir);
  const loaded = loadBookingServiceModule(resolvedDir);

  const lanePropellerHead = checkPropellerHead(resolvedDir);
  const laneNeckBeard = await checkNeckBeard(loaded);
  const laneHipster = checkHipster(resolvedDir);
  const laneEdgeLord = await checkEdgeLord(resolvedDir, loaded);
  const specialistLanes = [lanePropellerHead, laneNeckBeard, laneHipster, laneEdgeLord];
  const laneVerifier = checkIndependentVerifier(resolvedDir, specialistLanes);

  const lanes = [...specialistLanes, laneVerifier];
  const passedCount = lanes.reduce((sum, l) => sum + l.passedCount, 0);
  const totalCount = lanes.reduce((sum, l) => sum + l.totalCount, 0);
  const passed = totalCount > 0 && lanes.every((l) => l.passed);

  return {
    scenarioId: SCENARIO.id,
    number: SCENARIO.number,
    title: SCENARIO.title,
    passed,
    passedCount,
    totalCount,
    lanes,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const target = args.find((a) => !a.startsWith('-')) || 'reference';
  const targetDir = path.isAbsolute(target) ? target : path.resolve(__dirname, target);

  verifyWorkspace(targetDir)
    .then((result) => {
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const badge = result.passed ? 'PASS' : 'FAIL';
        process.stdout.write(
          `[${badge}] Scenario 0${result.number}: ${result.title} (${result.passedCount}/${result.totalCount} checks)\n`
        );
        for (const lane of result.lanes) {
          process.stdout.write(
            `  ${lane.passed ? 'PASS' : 'FAIL'} · ${lane.agent} (${lane.id}, ${lane.passedCount}/${lane.totalCount})\n`
          );
          for (const c of lane.checks) {
            process.stdout.write(`    - [${c.passed ? 'ok' : 'FAIL'}] ${c.name}: ${c.detail}\n`);
          }
        }
      }
      process.exit(result.passed ? 0 : 1);
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    });
}

module.exports = {
  SCENARIO,
  verifyWorkspace,
};
