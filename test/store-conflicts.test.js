'use strict';

/**
 * Four uniqueness/reference rules that Postgres enforces in the schema, pinned
 * here at the storage layer so all three adapters keep agreeing about them.
 *
 *   client_profiles.email  UNIQUE  -> EMAIL_CONFLICT (with structured detail)
 *   matches.match_code     UNIQUE  -> MATCH_CODE_TAKEN
 *   uq_inventory_spot      UNIQUE  -> SPOT_EXISTS
 *   push_endpoint          FK      -> UNKNOWN_PUSH_ENDPOINT, and ON DELETE
 *                                     CASCADE when the subscription goes
 *
 * Each of these used to be enforced on some backends and not others, and the
 * violation surfaced as a raw driver error rather than a domain code -- which
 * reaches the client as a 500 instead of a 409. They run against file-store
 * because it needs no server; scripts/verify-pg.js checks the same four codes
 * against a real Postgres engine, where the constraints themselves do the work.
 *
 * The email rule matters most: an address belongs to one accreditation, which
 * is what lets email serve as half of a client's login credential alongside the
 * accreditation number. A MEO sync that would move an address to a second
 * accreditation has to report a conflict an admin can act on, not fall over.
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

// Must be set before file-store is required: it resolves DATA_FILE at load time.
const DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-conflicts-')),
  'data.json'
);
process.env.DATA_FILE = DATA_FILE;

const store = require('../src/store/file-store');

/** Run fn and return the error it threw, or null if it didn't throw. */
async function thrown(fn) {
  try { await fn(); return null; } catch (err) { return err; }
}

test.before(async () => {
  await store.init();
});

test.after(() => {
  fs.rmSync(path.dirname(DATA_FILE), { recursive: true, force: true });
});

test('one email belongs to one accreditation, and the clash names both sides', async () => {
  await store.upsertClientProfile({
    accreditationNumber: 'ACR-1',
    email: '  Reporter@Example.TEST ',
    fullName: 'A Reporter',
  });

  // Normalization is part of the rule: the stored address is trimmed and
  // lower-cased, so a differently-cased address is the SAME address.
  const err = await thrown(() => store.upsertClientProfile({
    accreditationNumber: 'ACR-2',
    email: 'REPORTER@example.test',
    fullName: 'Someone Else',
  }));

  assert.ok(err, 'a second accreditation on one address must be refused');
  assert.equal(err.code, 'EMAIL_CONFLICT');
  assert.deepEqual(err.conflict, {
    field: 'email',
    email: 'reporter@example.test',
    attemptedAccreditationNumber: 'ACR-2',
    heldByAccreditationNumber: 'ACR-1',
  });

  // The refused sync must leave nothing behind for an admin to clean up.
  assert.equal(await store.getClientProfileByAcr('ACR-2'), null);

  // Re-syncing the SAME accreditation with its own address is not a conflict.
  const resynced = await store.upsertClientProfile({
    accreditationNumber: 'ACR-1',
    email: 'reporter@example.test',
    fullName: 'A. Reporter',
  });
  assert.equal(resynced.fullName, 'A. Reporter');
});

test('match_code is unique across matches', async () => {
  const first = await store.upsertMatch({
    matchCode: 'AFC-M01', homeTeam: 'KSA', awayTeam: 'JPN',
    venueId: 'loc-1', matchDate: '2027-01-12',
  });

  const err = await thrown(() => store.upsertMatch({
    matchCode: 'AFC-M01', venueId: 'loc-1', matchDate: '2027-01-14',
  }));
  assert.equal(err && err.code, 'MATCH_CODE_TAKEN');

  // Updating the match that already holds the code is not a clash with itself.
  const updated = await store.upsertMatch({
    id: first.id, matchCode: 'AFC-M01', venueId: 'loc-1',
    matchDate: '2027-01-12', bookingStatus: 'CLOSED',
  });
  assert.equal(updated.bookingStatus, 'CLOSED');
});

test('a position code is unique within one match and inventory type', async () => {
  const match = await store.upsertMatch({
    matchCode: 'AFC-M02', venueId: 'loc-1', matchDate: '2027-01-13',
  });

  const spot = await store.upsertInventorySpot({
    matchId: match.id, venueId: 'loc-1', inventoryType: 'TRIBUNE',
    positionCode: 'BLOCK-A', capacity: 2,
  });

  const err = await thrown(() => store.upsertInventorySpot({
    matchId: match.id, venueId: 'loc-1', inventoryType: 'TRIBUNE',
    positionCode: 'BLOCK-A', capacity: 5,
  }));
  assert.equal(err && err.code, 'SPOT_EXISTS');

  // The same position code under a different inventory type is a different
  // spot, and so is the same code at another match.
  const otherType = await store.upsertInventorySpot({
    matchId: match.id, venueId: 'loc-1', inventoryType: 'PITCH_PHOTO_POSITION',
    positionCode: 'BLOCK-A', capacity: 1,
  });
  assert.ok(otherType.id);

  // Editing the spot that holds the code is not a clash with itself.
  const edited = await store.upsertInventorySpot({
    id: spot.id, matchId: match.id, venueId: 'loc-1', inventoryType: 'TRIBUNE',
    positionCode: 'BLOCK-A', capacity: 4,
  });
  assert.equal(edited.capacity, 4);
});

test('a departure can only be tracked for a registered push endpoint', async () => {
  const EP = 'https://push.example.test/endpoint/aaa';

  const err = await thrown(() => store.upsertDepartureSubscription({
    pushEndpoint: EP, date: '2027-01-12', routeId: 'R1',
    departureId: 'D1', departureTime: '08:30',
  }));
  assert.equal(err && err.code, 'UNKNOWN_PUSH_ENDPOINT');

  await store.savePushSubscription({ endpoint: EP, keys: { p256dh: 'k1', auth: 'a1' } });
  const sub = await store.upsertDepartureSubscription({
    pushEndpoint: EP, date: '2027-01-12', routeId: 'R1',
    departureId: 'D1', departureTime: '08:30', leadMinutes: 20,
  });
  assert.equal(sub.leadMinutes, 20);
});

test('unsubscribing from push takes its departure alerts with it', async () => {
  const EP = 'https://push.example.test/endpoint/bbb';
  await store.savePushSubscription({ endpoint: EP, keys: { p256dh: 'k2', auth: 'a2' } });
  await store.upsertDepartureSubscription({
    pushEndpoint: EP, date: '2027-01-12', routeId: 'R1', departureId: 'D1', departureTime: '08:30',
  });
  await store.upsertDepartureSubscription({
    pushEndpoint: EP, date: '2027-01-12', routeId: 'R1', departureId: 'D2', departureTime: '09:30',
  });
  assert.equal((await store.listDepartureSubscriptionsByEndpoint(EP)).length, 2);

  assert.equal(await store.deletePushSubscription(EP), true);

  // An alert for an endpoint that no longer exists could never be delivered,
  // so the cascade keeps the sweeper from retrying it forever.
  assert.equal((await store.listDepartureSubscriptionsByEndpoint(EP)).length, 0);
});
