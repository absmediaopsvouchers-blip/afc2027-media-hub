'use strict';

/**
 * Seat capacity is enforced by the storage layer, not by the rules layer, so it
 * needs a test that goes through a real adapter.
 *
 * This runs against file-store because it is the only backend that needs no
 * server. The behaviour it pins is a CONTRACT all three adapters share:
 *
 *   - a spot with capacity N holds exactly N confirmed bookings
 *   - the N+1th gets SPOT_FULL
 *   - cancelling frees the slot for the next client
 *   - one client cannot hold two spots of the same type in one match
 *
 * Postgres and Mongo express the same rule as a partial unique index on
 * (inventory_id, slot_index). An earlier version indexed inventory_id alone,
 * which silently capped EVERY spot at one booking however large its capacity:
 * file-store allowed the second seat of a capacity-2 block and both real
 * backends rejected it. If that index is ever flattened again, the two backends
 * will diverge from what this test asserts.
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

// Must be set before file-store is required: it resolves DATA_FILE at load time.
const DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-capacity-')),
  'data.json'
);
process.env.DATA_FILE = DATA_FILE;

const store = require('../src/store/file-store');

const MATCH = 'MT-CAP';
let seq = 0;
const nextAcr = () => `ACR-${(seq += 1)}`;

/** Book a seat, returning either the row or the thrown error code. */
async function book(spotId, acr, type) {
  try {
    return { ok: true, row: await store.createSeatingPppBooking({
      matchId: MATCH,
      inventoryId: spotId,
      inventoryType: type || 'TRIBUNE',
      accreditationNumber: acr,
      email: `${acr}@example.test`.toLowerCase(),
      categorySnapshot: 'MMC',
      prioritySnapshot: 1,
    }) };
  } catch (err) {
    return { ok: false, code: err.code || err.message };
  }
}

test.before(async () => {
  await store.init();
});

test.after(() => {
  fs.rmSync(path.dirname(DATA_FILE), { recursive: true, force: true });
});

test('a capacity-3 spot holds three bookings, then reports SPOT_FULL', async () => {
  await store.upsertInventorySpot({
    id: 'INV-CAP3',
    matchId: MATCH,
    venueId: 'loc-1',
    inventoryType: 'TRIBUNE',
    sectionOrZone: 'North',
    positionCode: 'BLOCK-A',
    allowedCategories: ['MMC'],
    minPriorityTier: 99,
    capacity: 3,
    status: 'OPEN',
  });

  const slots = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await book('INV-CAP3', nextAcr());
    assert.equal(r.ok, true, `booking ${i + 1} of 3 should succeed, got ${r.code}`);
    assert.equal(r.row.status, 'CONFIRMED');
    slots.push(r.row.slotIndex);
  }

  // Distinct slots are what the unique index keys on; a repeat means two
  // clients would collide on the same index entry.
  assert.deepEqual(slots.slice().sort(), [0, 1, 2], 'each booking takes its own slot');

  const overflow = await book('INV-CAP3', nextAcr());
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'SPOT_FULL');
});

test('cancelling frees the slot for the next client', async () => {
  const all = await store.listAllBookings({ matchId: MATCH, inventoryType: 'TRIBUNE' });
  const target = all.find((b) => b.inventoryId === 'INV-CAP3' && b.slotIndex === 1);
  assert.ok(target, 'the capacity-3 spot should have a booking in slot 1');

  const cancelled = await store.cancelSeatingPppBooking(target.id, target.accreditationNumber);
  assert.equal(cancelled.status, 'CANCELLED');

  const refill = await book('INV-CAP3', nextAcr());
  assert.equal(refill.ok, true, `rebooking should succeed, got ${refill.code}`);
  assert.equal(refill.row.slotIndex, 1, 'the freed slot is reused, not appended past capacity');

  const confirmed = (await store.listAllBookings({ matchId: MATCH }))
    .filter((b) => b.inventoryId === 'INV-CAP3' && b.status === 'CONFIRMED');
  assert.equal(confirmed.length, 3, 'still exactly capacity confirmed bookings');
});

test('a capacity-1 spot still allows only one', async () => {
  await store.upsertInventorySpot({
    id: 'INV-CAP1',
    matchId: MATCH,
    venueId: 'loc-1',
    inventoryType: 'PITCH_PHOTO_POSITION',
    sectionOrZone: '',
    positionCode: 'P-01',
    allowedCategories: [],
    minPriorityTier: 99,
    capacity: 1,
    status: 'OPEN',
  });

  const first = await book('INV-CAP1', nextAcr(), 'PITCH_PHOTO_POSITION');
  assert.equal(first.ok, true);
  assert.equal(first.row.slotIndex, 0);

  const second = await book('INV-CAP1', nextAcr(), 'PITCH_PHOTO_POSITION');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'SPOT_FULL');
});

test('a spot with no capacity recorded is treated as capacity 1', async () => {
  await store.upsertInventorySpot({
    id: 'INV-NOCAP',
    matchId: MATCH,
    venueId: 'loc-1',
    inventoryType: 'MIXED_ZONE',
    positionCode: 'MZ-01',
    capacity: null,
    status: 'OPEN',
  });

  const first = await book('INV-NOCAP', nextAcr(), 'MIXED_ZONE');
  assert.equal(first.ok, true);
  const second = await book('INV-NOCAP', nextAcr(), 'MIXED_ZONE');
  assert.equal(second.code, 'SPOT_FULL');
});

test('one client cannot hold two spots of the same type in one match', async () => {
  await store.upsertInventorySpot({
    id: 'INV-DUP-A',
    matchId: MATCH,
    venueId: 'loc-1',
    inventoryType: 'MEDIA_TRIBUNE_2',
    positionCode: 'A',
    capacity: 5,
    status: 'OPEN',
  });
  await store.upsertInventorySpot({
    id: 'INV-DUP-B',
    matchId: MATCH,
    venueId: 'loc-1',
    inventoryType: 'MEDIA_TRIBUNE_2',
    positionCode: 'B',
    capacity: 5,
    status: 'OPEN',
  });

  const acr = nextAcr();
  const first = await book('INV-DUP-A', acr, 'MEDIA_TRIBUNE_2');
  assert.equal(first.ok, true);

  // A different spot, but the same client, match and inventory type: this is
  // the rule uq_confirmed_acr_match_type enforces, and it must win over the
  // capacity check (spot B has four seats free).
  const second = await book('INV-DUP-B', acr, 'MEDIA_TRIBUNE_2');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'ALREADY_BOOKED');
});
