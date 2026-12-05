'use strict';

/**
 * Voucher business rules — the single source of truth for what a media member
 * is allowed to claim. Keeping this in one place makes the policy easy to audit
 * and to change.
 *
 * Allocation policy (enforced per Email, per Location, per calendar day):
 *
 *   • Main Media Centre (MMC)
 *       → 1 Lunch AND 1 Dinner voucher.
 *         (You may hold both, but not two of the same meal type at the same
 *          location on the same day.)
 *
 *   • Stadiums
 *       → 1 Meal total (grants access to the venue Media Café).
 *         (No second meal of any kind at that stadium on the same day.)
 *
 *   • Training Sites
 *       → NO meal vouchers. Training venues still exist for transport/info,
 *         but are out of scope for catering — no Lunch/Dinner/Meal is offered.
 *
 * The "calendar day" is computed in the EVENT_TIMEZONE (see src/time.js), so the
 * daily reset happens at the venue's local midnight regardless of where the
 * cloud server physically runs.
 *
 * NOTE ON SCOPE: limits are applied per individual location. A journalist who
 * legitimately travels between, say, the MMC and a training ground may hold a
 * lunch at each. To make the limit global across a category instead, query
 * same-day vouchers by location TYPE rather than location id where
 * checkEligibility is called (src/routes.js) — the logic here needs no change.
 */

// The meal types each location type offers.
const MEALS_BY_TYPE = {
  MMC: ['Lunch', 'Dinner'],
  Training: [], // Training Sites are out of scope for meals (transport/info only)
  Stadium: ['Meal'],
};

// Voucher lifecycle states.
const STATUS = {
  PENDING: 'Pending', // generated but not yet eaten
  REDEEMED: 'Redeemed', // scanned / used at the counter
  EXPIRED: 'Expired', // unused past its calendar day
};

// The valid location types an admin may assign to a venue.
const LOCATION_TYPES = ['MMC', 'Stadium', 'Training'];

/** @returns {string[]} valid meal types for a location type. */
function allowedMeals(type) {
  return MEALS_BY_TYPE[type] || [];
}

/**
 * Decide whether a voucher may be issued, given the vouchers this email already
 * holds at this location today.
 *
 * @param {object}   args
 * @param {object[]} args.existing  same email + same location + same day vouchers
 * @param {object}   args.location  the chosen location record ({ type, name })
 * @param {string}   args.mealType  requested meal type
 * @returns {{ok: true} | {ok: false, code: string, message: string}}
 */
function checkEligibility({ existing, location, mealType }) {
  if (!allowedMeals(location.type).includes(mealType)) {
    return {
      ok: false,
      code: 'INVALID_MEAL',
      message: `${mealType || 'That meal'} is not available at ${location.name}.`,
    };
  }

  // Expired vouchers belong to a previous calendar day and never appear in
  // "today" results, so every voucher in `existing` counts against the limit.
  if (location.type === 'Stadium') {
    if (existing.length > 0) {
      return {
        ok: false,
        code: 'LIMIT_REACHED',
        message: `You have already claimed your Media Café meal at ${location.name} today.`,
      };
    }
  } else if (existing.some((v) => v.mealType === mealType)) {
    return {
      ok: false,
      code: 'LIMIT_REACHED',
      message: `You have already claimed your ${mealType} voucher at ${location.name} today.`,
    };
  }

  return { ok: true };
}


// =============================================================================
//  Client Hub policy — profile visibility, corrections, Tribune/PPP, VAPPs
//
//  Everything below is a PURE function: no I/O, no clock reads except through an
//  injected `nowMs`, no storage calls. The caller fetches the rows, these
//  functions decide, and src/routes-client-hub.js turns the verdict into a
//  response. That keeps the policy unit-testable (test/rules.test.js) and makes
//  it the single place to audit who may book what.
//
//  FIELD-NAME NOTE: the storage adapters return camelCase (priorityTier), while
//  raw SQL rows and the original specification use snake_case (priority_tier).
//  Each reader below accepts BOTH, so these functions are correct whether they
//  are handed adapter output or a raw row — a silent `undefined` here would
//  quietly downgrade a client to the default tier and hand out the wrong seat.
// =============================================================================

/** Read a field that may be camelCase or snake_case; first defined wins. */
function pick(obj, camel, snake) {
  if (!obj) return undefined;
  return obj[camel] !== undefined ? obj[camel] : obj[snake];
}

/** Coerce to a finite number, else `fallback`. */
function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** The lowest-priority tier; used when a profile or spot doesn't declare one. */
const DEFAULT_PRIORITY_TIER = 99;

/** Inventory kinds a match can offer. */
const INVENTORY_TYPES = ['MEDIA_TRIBUNE', 'PITCH_PHOTO_POSITION'];

/** Match booking-window states. Only OPEN accepts new bookings/VAPPs. */
const MATCH_BOOKING_STATUSES = ['OPEN', 'LOCKED', 'CLOSED'];

/** Media access rules for a training session. */
const TRAINING_ACCESS_TYPES = ['OPEN_MEDIA', 'FIRST_15_MIN', 'MIXED_ZONE', 'CLOSED'];

/** Shuttle route operational states. */
const ROUTE_STATUSES = ['ON_TIME', 'DELAYED', 'SUSPENDED'];

/**
 * Profile fields a client or desk volunteer may request a correction to.
 * Deliberately excludes priority_tier and is_photographer: those decide what a
 * client is allowed to book, so they are changed only by a MEO Desk Portal sync,
 * never through a correction request.
 */
const CORRECTABLE_PROFILE_FIELDS = [
  'full_name',
  'organization',
  'category',
  'locker_code',
  'gift_collected',
  'photo_bib_number',
];

/**
 * Is this client a photographer? Photo bib numbers and pitch photo positions
 * are meaningless (and must not be visible) to anyone else.
 *
 * Prefers the explicit MEO flag; falls back to sniffing the category so the
 * feature still behaves sensibly before the portal exposes `isPhotographer`.
 */
function canClientViewPhotoBib(profile) {
  if (!profile) return false;
  const flag = pick(profile, 'isPhotographer', 'is_photographer');
  if (typeof flag === 'boolean') return flag;
  const cat = String(pick(profile, 'category', 'category') || '').toUpperCase();
  return cat.includes('PHOTO') || cat.includes('PPP');
}

/**
 * Project a stored profile into the shape the client app may see.
 *
 * Two things this is responsible for, both security-relevant:
 *   1. `photoBibNumber` is redacted to null for non-photographers.
 *   2. `rawMeoPayload` is dropped entirely — it is the unfiltered MEO Desk
 *      Portal document and may carry fields the client should never receive.
 * Anything added to the profile table is invisible to the client until it is
 * named here, which is the safe default.
 */
function sanitizeClientProfileForResponse(profile) {
  if (!profile) return null;
  const isPhoto = canClientViewPhotoBib(profile);
  const lockerCode = pick(profile, 'lockerCode', 'locker_code');
  // The MEO profile as last synced: position, phone and every locker (one per
  // venue) live only there.
  const meo = pick(profile, 'rawMeoPayload', 'raw_meo_payload') || {};
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const lockers = [];
  if (meo.lockers && typeof meo.lockers === 'object') {
    for (const [venue, code] of Object.entries(meo.lockers)) if (text(code)) lockers.push({ venue, code: text(code) });
  }
  if (text(meo.lockerNumber) && !lockers.some((l) => l.venue === 'MMC')) lockers.unshift({ venue: 'MMC', code: text(meo.lockerNumber) });
  if (!lockers.length && lockerCode) lockers.push({ venue: pick(profile, 'lockerVenueId', 'locker_venue_id') || '', code: lockerCode });
  // No priority tier: it is not part of a client's profile any more.
  return {
    accreditationNumber: pick(profile, 'accreditationNumber', 'accreditation_number'),
    email: profile.email,
    fullName: pick(profile, 'fullName', 'full_name') || '',
    organization: profile.organization || '',
    category: profile.category || '',
    position: text(meo.position),
    phone: text(meo.phone),
    isPhotographer: isPhoto,
    locker: lockerCode
      ? { code: lockerCode, venueId: pick(profile, 'lockerVenueId', 'locker_venue_id') || null }
      : null,
    lockers,
    giftCollected: Boolean(pick(profile, 'giftCollected', 'gift_collected')),
    giftCollectedAt: pick(profile, 'giftCollectedAt', 'gift_collected_at') || null,
    photoBibNumber: isPhoto ? pick(profile, 'photoBibNumber', 'photo_bib_number') || null : null,
    photoBibVenue: isPhoto ? text(meo.photoBibVenue) || null : null,
    meoSyncedAt: pick(profile, 'meoSyncedAt', 'meo_synced_at') || null,
  };
}

/**
 * May a correction be requested for this field on this profile?
 * @returns {{ok: true} | {ok: false, status: number, code: string, error: string}}
 */
function isProfileFieldCorrectionAllowed(fieldName, profile) {
  if (!CORRECTABLE_PROFILE_FIELDS.includes(fieldName)) {
    return { ok: false, status: 400, code: 'INVALID_FIELD', error: 'Unsupported profile field.' };
  }
  // A non-photographer has no bib to correct, and letting them file a request
  // would leak that the field exists for others.
  if (fieldName === 'photo_bib_number' && !canClientViewPhotoBib(profile)) {
    return {
      ok: false,
      status: 403,
      code: 'PHOTO_BIB_NOT_ELIGIBLE',
      error: 'Photo bib numbers apply only to photographer roles.',
    };
  }
  return { ok: true };
}

/**
 * Decide whether a client may take a Media Tribune seat or Pitch Photo Position.
 *
 * Priority tiers are RANKS: a LOWER number is a HIGHER priority. A spot's
 * `minPriorityTier` is the weakest tier allowed, so the client qualifies when
 * `clientTier <= spotMinTier` (Tier 1 can take a Tier-3 seat, not the reverse).
 *
 * @param {object}   args
 * @param {object}   args.match                 the match row
 * @param {object}   args.spot                  the inventory row being claimed
 * @param {object}   args.profile               the client's stored profile
 * @param {object[]} [args.existingMatchBookings] this client's bookings for THIS match
 * @param {number}   [args.confirmedSpotCount]  confirmed bookings already on this spot
 * @param {number}   [args.nowMs]               clock, injected for testability
 * @returns {{ok: true} | {ok: false, status: number, code: string, error: string}}
 */
function evaluateTribuneOrPppBooking({
  match,
  spot,
  profile,
  existingMatchBookings = [],
  confirmedSpotCount = 0,
  nowMs = Date.now(),
}) {
  if (!match) {
    return { ok: false, status: 404, code: 'MATCH_NOT_FOUND', error: 'Match not found.' };
  }
  if (pick(match, 'bookingStatus', 'booking_status') !== 'OPEN') {
    return { ok: false, status: 409, code: 'MATCH_LOCKED', error: 'Match bookings are closed.' };
  }
  const kickoff = pick(match, 'kickoffAt', 'kickoff_at');
  if (kickoff && Date.parse(kickoff) <= nowMs) {
    return { ok: false, status: 409, code: 'MATCH_STARTED', error: 'Match has already started.' };
  }
  if (!spot) {
    return { ok: false, status: 404, code: 'SPOT_NOT_FOUND', error: 'Position not found.' };
  }

  // The match id and the inventory id arrive as two independent values from the
  // client. Without this check, someone could pair an OPEN match with a spot
  // belonging to a LOCKED one and slip past the window check above.
  const spotMatchId = pick(spot, 'matchId', 'match_id');
  if (spotMatchId && match.id && spotMatchId !== match.id) {
    return {
      ok: false,
      status: 400,
      code: 'SPOT_MATCH_MISMATCH',
      error: 'That position does not belong to the selected match.',
    };
  }

  if (spot.status !== 'OPEN') {
    return { ok: false, status: 409, code: 'SPOT_UNAVAILABLE', error: 'Selected position is not open.' };
  }

  const inventoryType = pick(spot, 'inventoryType', 'inventory_type');

  // Priority gate.
  const clientTier = num(pick(profile, 'priorityTier', 'priority_tier'), DEFAULT_PRIORITY_TIER);
  const spotMinTier = num(pick(spot, 'minPriorityTier', 'min_priority_tier'), DEFAULT_PRIORITY_TIER);
  if (clientTier > spotMinTier) {
    return {
      ok: false,
      status: 403,
      code: 'PRIORITY_NOT_ELIGIBLE',
      error: 'Your accreditation priority tier cannot book this position.',
    };
  }

  // Category gate — an empty allow-list means "any category".
  const rawAllowed = pick(spot, 'allowedCategories', 'allowed_categories');
  const allowed = Array.isArray(rawAllowed) ? rawAllowed.map((c) => String(c).toUpperCase()) : [];
  const clientCategory = String((profile && profile.category) || '').toUpperCase();
  if (allowed.length > 0 && !allowed.includes(clientCategory)) {
    return {
      ok: false,
      status: 403,
      code: 'CATEGORY_NOT_ELIGIBLE',
      error: 'Your media category is not eligible for this position.',
    };
  }

  // A pitch photo position is only for photographers, whatever the allow-list says.
  if (inventoryType === 'PITCH_PHOTO_POSITION' && !canClientViewPhotoBib(profile)) {
    return {
      ok: false,
      status: 403,
      code: 'PHOTO_BIB_NOT_ELIGIBLE',
      error: 'Pitch photo positions are reserved for accredited photographers.',
    };
  }

  // One confirmed seat AND one confirmed photo position per match, not two of either.
  const holdsSameType = existingMatchBookings.some(
    (b) => b.status === 'CONFIRMED' && pick(b, 'inventoryType', 'inventory_type') === inventoryType
  );
  if (holdsSameType) {
    return {
      ok: false,
      status: 409,
      code: 'ALREADY_BOOKED',
      error: 'You already hold a confirmed booking of this type for this match.',
    };
  }

  const capacity = Math.max(1, num(spot.capacity, 1));
  if (num(confirmedSpotCount, 0) >= capacity) {
    return { ok: false, status: 409, code: 'SPOT_FULL', error: 'No remaining capacity for this position.' };
  }

  return { ok: true };
}

/**
 * Decide whether a client may request a match parking permit (VAPP).
 *
 * @param {object}   args
 * @param {object}   args.match                the match row
 * @param {string}   args.parkingZoneCode      requested zone
 * @param {object[]} [args.existingMatchVapps] this client's VAPPs for THIS match
 * @param {number|null} [args.quotaLimit]      allocated limit, or null = unlimited
 * @param {number}   [args.activeQuotaCount]   PENDING + APPROVED already in that quota
 * @param {number}   [args.nowMs]              clock, injected for testability
 * @returns {{ok: true} | {ok: false, status: number, code: string, error: string}}
 */
function evaluateVappRequest({
  match,
  parkingZoneCode,
  existingMatchVapps = [],
  quotaLimit = null,
  activeQuotaCount = 0,
  nowMs = Date.now(),
}) {
  if (!match) {
    return { ok: false, status: 404, code: 'MATCH_NOT_FOUND', error: 'Match not found.' };
  }
  if (pick(match, 'bookingStatus', 'booking_status') !== 'OPEN') {
    return {
      ok: false,
      status: 409,
      code: 'MATCH_LOCKED',
      error: 'VAPP requests are closed for this match.',
    };
  }
  const kickoff = pick(match, 'kickoffAt', 'kickoff_at');
  if (kickoff && Date.parse(kickoff) <= nowMs) {
    return { ok: false, status: 409, code: 'MATCH_STARTED', error: 'Match has already started.' };
  }
  if (!parkingZoneCode || !String(parkingZoneCode).trim()) {
    return { ok: false, status: 400, code: 'ZONE_REQUIRED', error: 'Parking zone is required.' };
  }

  const hasActive = existingMatchVapps.some((v) => v.status === 'PENDING' || v.status === 'APPROVED');
  if (hasActive) {
    return {
      ok: false,
      status: 409,
      code: 'VAPP_ALREADY_ACTIVE',
      error: 'You already have an active VAPP request for this match.',
    };
  }

  if (quotaLimit !== null && quotaLimit !== undefined) {
    const limit = num(quotaLimit, 0);
    if (num(activeQuotaCount, 0) >= limit) {
      return {
        ok: false,
        status: 409,
        code: 'VAPP_QUOTA_EXHAUSTED',
        error: 'Parking quota for this match and zone has been reached.',
      };
    }
  }

  return { ok: true };
}

module.exports = {
  // voucher policy (existing)
  MEALS_BY_TYPE,
  STATUS,
  LOCATION_TYPES,
  allowedMeals,
  checkEligibility,
  // client hub constants
  DEFAULT_PRIORITY_TIER,
  INVENTORY_TYPES,
  MATCH_BOOKING_STATUSES,
  TRAINING_ACCESS_TYPES,
  ROUTE_STATUSES,
  CORRECTABLE_PROFILE_FIELDS,
  // client hub policy
  canClientViewPhotoBib,
  sanitizeClientProfileForResponse,
  isProfileFieldCorrectionAllowed,
  evaluateTribuneOrPppBooking,
  evaluateVappRequest,
};
