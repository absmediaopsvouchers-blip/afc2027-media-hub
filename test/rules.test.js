'use strict';

/**
 * Unit tests for the pure policy layer in src/rules.js.
 *
 *   npm test                       (runs everything in test/)
 *   node --test test/rules.test.js (this file only)
 *
 * No database, no server, no network: every function under test is pure, and
 * the clock is injected via `nowMs`, so these run identically everywhere.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  canClientViewPhotoBib,
  sanitizeClientProfileForResponse,
  isProfileFieldCorrectionAllowed,
  evaluateTribuneOrPppBooking,
  evaluateVappRequest,
  CORRECTABLE_PROFILE_FIELDS,
} = require('../src/rules');

// ---- fixtures ---------------------------------------------------------------

const KICKOFF = Date.parse('2027-01-15T18:00:00.000Z');
const BEFORE = KICKOFF - 60 * 60 * 1000; // an hour before kickoff
const AFTER = KICKOFF + 60 * 60 * 1000; // an hour after

/** An open match, camelCase (as the storage adapters return it). */
function openMatch(over = {}) {
  return {
    id: 'MT-1',
    matchCode: 'AFC27-M01',
    venueId: 'LOC-1',
    matchDate: '2027-01-15',
    kickoffAt: new Date(KICKOFF).toISOString(),
    bookingStatus: 'OPEN',
    ...over,
  };
}

/** A tribune seat open to anyone at tier 3 or better. */
function tribuneSpot(over = {}) {
  return {
    id: 'INV-1',
    matchId: 'MT-1',
    venueId: 'LOC-1',
    inventoryType: 'MEDIA_TRIBUNE',
    sectionOrZone: 'Upper West',
    positionCode: 'UW-014',
    allowedCategories: [],
    minPriorityTier: 3,
    capacity: 1,
    status: 'OPEN',
    ...over,
  };
}

function profile(over = {}) {
  return {
    accreditationNumber: 'ACR-1000',
    email: 'reporter@example.com',
    fullName: 'Test Reporter',
    organization: 'Example Wire',
    category: 'WRITTEN_PRESS',
    priorityTier: 2,
    isPhotographer: false,
    ...over,
  };
}

// =============================================================================
//  canClientViewPhotoBib
// =============================================================================

test('canClientViewPhotoBib: explicit MEO flag wins over category', () => {
  assert.equal(canClientViewPhotoBib({ isPhotographer: true, category: 'WRITTEN_PRESS' }), true);
  assert.equal(canClientViewPhotoBib({ isPhotographer: false, category: 'PHOTOGRAPHER' }), false);
});

test('canClientViewPhotoBib: falls back to sniffing the category', () => {
  assert.equal(canClientViewPhotoBib({ category: 'PHOTOGRAPHER' }), true);
  assert.equal(canClientViewPhotoBib({ category: 'photo-agency' }), true);
  assert.equal(canClientViewPhotoBib({ category: 'PPP' }), true);
  assert.equal(canClientViewPhotoBib({ category: 'WRITTEN_PRESS' }), false);
  assert.equal(canClientViewPhotoBib({ category: '' }), false);
});

test('canClientViewPhotoBib: accepts snake_case rows and handles no profile', () => {
  assert.equal(canClientViewPhotoBib({ is_photographer: true }), true);
  assert.equal(canClientViewPhotoBib({ is_photographer: false, category: 'PHOTO' }), false);
  assert.equal(canClientViewPhotoBib(null), false);
  assert.equal(canClientViewPhotoBib(undefined), false);
});

// =============================================================================
//  sanitizeClientProfileForResponse
// =============================================================================

test('sanitize: redacts the photo bib for non-photographers', () => {
  const out = sanitizeClientProfileForResponse(
    profile({ isPhotographer: false, photoBibNumber: 'BIB-77' })
  );
  assert.equal(out.photoBibNumber, null);
  assert.equal(out.isPhotographer, false);
});

test('sanitize: exposes the photo bib to photographers', () => {
  const out = sanitizeClientProfileForResponse(
    profile({ isPhotographer: true, category: 'PHOTOGRAPHER', photoBibNumber: 'BIB-77' })
  );
  assert.equal(out.photoBibNumber, 'BIB-77');
  assert.equal(out.isPhotographer, true);
});

test('sanitize: never leaks the raw MEO payload', () => {
  const out = sanitizeClientProfileForResponse(
    profile({ rawMeoPayload: { internalNote: 'do not show', salary: 1 } })
  );
  assert.equal(out.rawMeoPayload, undefined);
  assert.ok(!Object.keys(out).some((k) => /raw|payload/i.test(k)));
});

test('sanitize: locker is null without a code, nested when present', () => {
  assert.equal(sanitizeClientProfileForResponse(profile()).locker, null);
  assert.deepEqual(
    sanitizeClientProfileForResponse(profile({ lockerCode: 'L-12', lockerVenueId: 'LOC-1' })).locker,
    { code: 'L-12', venueId: 'LOC-1' }
  );
  assert.deepEqual(
    sanitizeClientProfileForResponse(profile({ lockerCode: 'L-12' })).locker,
    { code: 'L-12', venueId: null }
  );
});

test('sanitize: reads snake_case rows and defaults a missing tier to 99', () => {
  const out = sanitizeClientProfileForResponse({
    accreditation_number: 'ACR-9',
    email: 'x@example.com',
    full_name: 'Snake Case',
    is_photographer: true,
    photo_bib_number: 'BIB-9',
    gift_collected: true,
    locker_code: 'L-1',
    locker_venue_id: 'LOC-2',
  });
  assert.equal(out.accreditationNumber, 'ACR-9');
  assert.equal(out.fullName, 'Snake Case');
  assert.equal(out.photoBibNumber, 'BIB-9');
  assert.equal(out.giftCollected, true);
  assert.deepEqual(out.locker, { code: 'L-1', venueId: 'LOC-2' });
  assert.equal(out.priorityTier, 99);
});

test('sanitize: null profile yields null', () => {
  assert.equal(sanitizeClientProfileForResponse(null), null);
});

// =============================================================================
//  isProfileFieldCorrectionAllowed
// =============================================================================

test('corrections: every advertised field is accepted', () => {
  const photographer = profile({ isPhotographer: true });
  for (const field of CORRECTABLE_PROFILE_FIELDS) {
    assert.equal(isProfileFieldCorrectionAllowed(field, photographer).ok, true, field);
  }
});

test('corrections: unknown and privilege-bearing fields are rejected', () => {
  for (const field of ['priority_tier', 'is_photographer', 'email', 'accreditation_number', 'nope', '']) {
    const res = isProfileFieldCorrectionAllowed(field, profile());
    assert.equal(res.ok, false, field);
    assert.equal(res.code, 'INVALID_FIELD');
    assert.equal(res.status, 400);
  }
});

test('corrections: photo bib is only correctable by photographers', () => {
  const blocked = isProfileFieldCorrectionAllowed('photo_bib_number', profile({ isPhotographer: false }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'PHOTO_BIB_NOT_ELIGIBLE');
  assert.equal(blocked.status, 403);

  assert.equal(
    isProfileFieldCorrectionAllowed('photo_bib_number', profile({ isPhotographer: true })).ok,
    true
  );
});

// =============================================================================
//  evaluateTribuneOrPppBooking — match window
// =============================================================================

test('booking: a tier-2 client takes a tier-3 seat', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    nowMs: BEFORE,
  });
  assert.deepEqual(res, { ok: true });
});

test('booking: missing match is rejected', () => {
  const res = evaluateTribuneOrPppBooking({ match: null, spot: tribuneSpot(), profile: profile() });
  assert.equal(res.code, 'MATCH_NOT_FOUND');
  assert.equal(res.status, 404);
});

test('booking: LOCKED and CLOSED matches are rejected', () => {
  for (const bookingStatus of ['LOCKED', 'CLOSED']) {
    const res = evaluateTribuneOrPppBooking({
      match: openMatch({ bookingStatus }),
      spot: tribuneSpot(),
      profile: profile(),
      nowMs: BEFORE,
    });
    assert.equal(res.code, 'MATCH_LOCKED', bookingStatus);
    assert.equal(res.status, 409);
  }
});

test('booking: rejected once kickoff has passed', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    nowMs: AFTER,
  });
  assert.equal(res.code, 'MATCH_STARTED');
});

test('booking: kickoff exactly now counts as started', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    nowMs: KICKOFF,
  });
  assert.equal(res.code, 'MATCH_STARTED');
});

test('booking: a match with no kickoff time still books while OPEN', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch({ kickoffAt: null }),
    spot: tribuneSpot(),
    profile: profile(),
    nowMs: AFTER,
  });
  assert.equal(res.ok, true);
});

// ---- spot integrity ---------------------------------------------------------

test('booking: missing spot is rejected', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: null,
    profile: profile(),
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'SPOT_NOT_FOUND');
});

test('booking: a spot from another match cannot be paired with this one', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch({ id: 'MT-1' }),
    spot: tribuneSpot({ matchId: 'MT-OTHER' }),
    profile: profile(),
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'SPOT_MATCH_MISMATCH');
  assert.equal(res.status, 400);
});

test('booking: a CLOSED spot is rejected', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot({ status: 'CLOSED' }),
    profile: profile(),
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'SPOT_UNAVAILABLE');
});

// ---- priority gating --------------------------------------------------------

test('booking: priority tier is a rank — lower number is stronger', () => {
  const run = (clientTier, spotMinTier) =>
    evaluateTribuneOrPppBooking({
      match: openMatch(),
      spot: tribuneSpot({ minPriorityTier: spotMinTier }),
      profile: profile({ priorityTier: clientTier }),
      nowMs: BEFORE,
    });

  assert.equal(run(1, 3).ok, true, 'tier 1 may take a tier-3 seat');
  assert.equal(run(3, 3).ok, true, 'equal tier qualifies');
  assert.equal(run(4, 3).code, 'PRIORITY_NOT_ELIGIBLE', 'tier 4 may not take a tier-3 seat');
  assert.equal(run(4, 3).status, 403);
});

test('booking: a profile with no tier falls back to 99 and is gated out', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot({ minPriorityTier: 3 }),
    profile: { category: 'WRITTEN_PRESS' },
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'PRIORITY_NOT_ELIGIBLE');
});

// ---- category gating --------------------------------------------------------

test('booking: an empty allow-list admits any category', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot({ allowedCategories: [] }),
    profile: profile({ category: 'ANYTHING' }),
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

test('booking: allow-list matching is case-insensitive', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot({ allowedCategories: ['written_press'] }),
    profile: profile({ category: 'WRITTEN_PRESS' }),
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

test('booking: a category outside the allow-list is rejected', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot({ allowedCategories: ['PHOTOGRAPHER'] }),
    profile: profile({ category: 'WRITTEN_PRESS' }),
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'CATEGORY_NOT_ELIGIBLE');
  assert.equal(res.status, 403);
});

test('booking: pitch photo positions are photographers-only', () => {
  const spot = tribuneSpot({ inventoryType: 'PITCH_PHOTO_POSITION', minPriorityTier: 99 });

  const blocked = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot,
    profile: profile({ isPhotographer: false, priorityTier: 2 }),
    nowMs: BEFORE,
  });
  assert.equal(blocked.code, 'PHOTO_BIB_NOT_ELIGIBLE');

  const allowed = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot,
    profile: profile({ isPhotographer: true, category: 'PHOTOGRAPHER', priorityTier: 2 }),
    nowMs: BEFORE,
  });
  assert.equal(allowed.ok, true);
});

// ---- duplicate bookings -----------------------------------------------------

test('booking: a second seat of the same type in one match is rejected', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    existingMatchBookings: [{ status: 'CONFIRMED', inventoryType: 'MEDIA_TRIBUNE' }],
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'ALREADY_BOOKED');
  assert.equal(res.status, 409);
});

test('booking: holding a photo position does not block a tribune seat', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    existingMatchBookings: [{ status: 'CONFIRMED', inventoryType: 'PITCH_PHOTO_POSITION' }],
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

test('booking: a cancelled booking frees the client to rebook', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    existingMatchBookings: [{ status: 'CANCELLED', inventoryType: 'MEDIA_TRIBUNE' }],
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

test('booking: duplicate check reads snake_case booking rows too', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot(),
    profile: profile(),
    existingMatchBookings: [{ status: 'CONFIRMED', inventory_type: 'MEDIA_TRIBUNE' }],
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'ALREADY_BOOKED');
});

// ---- capacity ---------------------------------------------------------------

test('booking: a full capacity-1 spot is rejected', () => {
  const res = evaluateTribuneOrPppBooking({
    match: openMatch(),
    spot: tribuneSpot({ capacity: 1 }),
    profile: profile(),
    confirmedSpotCount: 1,
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'SPOT_FULL');
  assert.equal(res.status, 409);
});

test('booking: a multi-capacity spot fills up to its limit', () => {
  const spot = tribuneSpot({ capacity: 3 });
  for (const taken of [0, 1, 2]) {
    assert.equal(
      evaluateTribuneOrPppBooking({
        match: openMatch(),
        spot,
        profile: profile(),
        confirmedSpotCount: taken,
        nowMs: BEFORE,
      }).ok,
      true,
      `${taken} of 3 taken`
    );
  }
  assert.equal(
    evaluateTribuneOrPppBooking({
      match: openMatch(),
      spot,
      profile: profile(),
      confirmedSpotCount: 3,
      nowMs: BEFORE,
    }).code,
    'SPOT_FULL'
  );
});

test('booking: a spot with capacity 0 or missing is treated as capacity 1', () => {
  for (const capacity of [0, undefined, null]) {
    assert.equal(
      evaluateTribuneOrPppBooking({
        match: openMatch(),
        spot: tribuneSpot({ capacity }),
        profile: profile(),
        confirmedSpotCount: 1,
        nowMs: BEFORE,
      }).code,
      'SPOT_FULL',
      String(capacity)
    );
  }
});

test('booking: a fully snake_case match and spot still evaluate correctly', () => {
  const res = evaluateTribuneOrPppBooking({
    match: {
      id: 'MT-1',
      booking_status: 'OPEN',
      kickoff_at: new Date(KICKOFF).toISOString(),
    },
    spot: {
      id: 'INV-1',
      match_id: 'MT-1',
      inventory_type: 'MEDIA_TRIBUNE',
      allowed_categories: ['WRITTEN_PRESS'],
      min_priority_tier: 2,
      capacity: 1,
      status: 'OPEN',
    },
    profile: { category: 'WRITTEN_PRESS', priority_tier: 2 },
    nowMs: BEFORE,
  });
  assert.deepEqual(res, { ok: true });
});

// ---- gate ordering ----------------------------------------------------------

test('booking: the match window is checked before client eligibility', () => {
  // An ineligible client on a locked match must hear MATCH_LOCKED — leaking
  // "your tier is too low" for a closed match tells them nothing useful.
  const res = evaluateTribuneOrPppBooking({
    match: openMatch({ bookingStatus: 'LOCKED' }),
    spot: tribuneSpot({ minPriorityTier: 1 }),
    profile: profile({ priorityTier: 99 }),
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'MATCH_LOCKED');
});

// =============================================================================
//  evaluateVappRequest
// =============================================================================

test('vapp: a clean request on an open match is accepted', () => {
  const res = evaluateVappRequest({
    match: openMatch(),
    parkingZoneCode: 'P3',
    nowMs: BEFORE,
  });
  assert.deepEqual(res, { ok: true });
});

test('vapp: missing match is rejected', () => {
  assert.equal(evaluateVappRequest({ match: null, parkingZoneCode: 'P3' }).code, 'MATCH_NOT_FOUND');
});

test('vapp: locked match and passed kickoff are rejected', () => {
  assert.equal(
    evaluateVappRequest({
      match: openMatch({ bookingStatus: 'LOCKED' }),
      parkingZoneCode: 'P3',
      nowMs: BEFORE,
    }).code,
    'MATCH_LOCKED'
  );
  assert.equal(
    evaluateVappRequest({ match: openMatch(), parkingZoneCode: 'P3', nowMs: AFTER }).code,
    'MATCH_STARTED'
  );
});

test('vapp: a blank or whitespace zone is rejected', () => {
  for (const zone of ['', '   ', null, undefined]) {
    const res = evaluateVappRequest({ match: openMatch(), parkingZoneCode: zone, nowMs: BEFORE });
    assert.equal(res.code, 'ZONE_REQUIRED', JSON.stringify(zone));
    assert.equal(res.status, 400);
  }
});

test('vapp: an existing PENDING or APPROVED request blocks a second one', () => {
  for (const status of ['PENDING', 'APPROVED']) {
    const res = evaluateVappRequest({
      match: openMatch(),
      parkingZoneCode: 'P3',
      existingMatchVapps: [{ status }],
      nowMs: BEFORE,
    });
    assert.equal(res.code, 'VAPP_ALREADY_ACTIVE', status);
    assert.equal(res.status, 409);
  }
});

test('vapp: rejected and cancelled requests do not block a new one', () => {
  const res = evaluateVappRequest({
    match: openMatch(),
    parkingZoneCode: 'P3',
    existingMatchVapps: [{ status: 'REJECTED' }, { status: 'CANCELLED' }],
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

test('vapp: a null quota limit means unlimited', () => {
  const res = evaluateVappRequest({
    match: openMatch(),
    parkingZoneCode: 'P3',
    quotaLimit: null,
    activeQuotaCount: 9999,
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

test('vapp: quota is exhausted at the limit, not past it', () => {
  const run = (activeQuotaCount) =>
    evaluateVappRequest({
      match: openMatch(),
      parkingZoneCode: 'P3',
      quotaLimit: 2,
      activeQuotaCount,
      nowMs: BEFORE,
    });

  assert.equal(run(0).ok, true);
  assert.equal(run(1).ok, true);
  assert.equal(run(2).code, 'VAPP_QUOTA_EXHAUSTED');
  assert.equal(run(2).status, 409);
  assert.equal(run(5).code, 'VAPP_QUOTA_EXHAUSTED');
});

test('vapp: a zero quota rejects every request', () => {
  const res = evaluateVappRequest({
    match: openMatch(),
    parkingZoneCode: 'P3',
    quotaLimit: 0,
    activeQuotaCount: 0,
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'VAPP_QUOTA_EXHAUSTED');
});

test('vapp: the duplicate check runs before the quota check', () => {
  // Someone who already holds a permit should be told that, not that the zone
  // is full — otherwise they chase a quota problem that isn't theirs.
  const res = evaluateVappRequest({
    match: openMatch(),
    parkingZoneCode: 'P3',
    existingMatchVapps: [{ status: 'APPROVED' }],
    quotaLimit: 0,
    activeQuotaCount: 10,
    nowMs: BEFORE,
  });
  assert.equal(res.code, 'VAPP_ALREADY_ACTIVE');
});

test('vapp: a snake_case match row evaluates correctly', () => {
  const res = evaluateVappRequest({
    match: { id: 'MT-1', booking_status: 'OPEN', kickoff_at: new Date(KICKOFF).toISOString() },
    parkingZoneCode: 'P3',
    nowMs: BEFORE,
  });
  assert.equal(res.ok, true);
});

// =============================================================================
//  shared response contract
// =============================================================================

test('every rejection carries a status, a code and a message', () => {
  const rejections = [
    evaluateTribuneOrPppBooking({ match: null, spot: null, profile: profile() }),
    evaluateTribuneOrPppBooking({
      match: openMatch({ bookingStatus: 'LOCKED' }),
      spot: tribuneSpot(),
      profile: profile(),
      nowMs: BEFORE,
    }),
    evaluateTribuneOrPppBooking({
      match: openMatch(),
      spot: tribuneSpot({ minPriorityTier: 1 }),
      profile: profile({ priorityTier: 9 }),
      nowMs: BEFORE,
    }),
    evaluateVappRequest({ match: openMatch(), parkingZoneCode: '', nowMs: BEFORE }),
    evaluateVappRequest({
      match: openMatch(),
      parkingZoneCode: 'P3',
      quotaLimit: 0,
      nowMs: BEFORE,
    }),
    isProfileFieldCorrectionAllowed('nope', profile()),
  ];

  for (const res of rejections) {
    assert.equal(res.ok, false);
    assert.equal(typeof res.code, 'string');
    assert.ok(res.code.length > 0);
    assert.equal(typeof res.status, 'number');
    assert.ok(res.status >= 400 && res.status < 500);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0, 'a rejection must carry a human-readable message');
  }
});
