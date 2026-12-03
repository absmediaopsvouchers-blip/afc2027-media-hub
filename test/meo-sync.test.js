'use strict';

/**
 * The MEO roster is the source of truth for who a client IS. The Media Hub is
 * the source of truth for what a client HAS been given: priority tier, locker,
 * welcome gift, photo bib number. MEO knows nothing about those.
 *
 * profileFieldsFromMeoClient is where that split is enforced, and it has to be,
 * because upsertClientProfile writes every column it is handed — a field left
 * out of this payload is not "unchanged", it is reset to its default. So a
 * routine re-sync at login would quietly wipe an admin's tier assignment and a
 * client's locker code unless this function carries them through.
 *
 * Pure: no Firestore, no service account, so it runs in the normal suite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { profileFieldsFromMeoClient } = require('../src/meo-auth');

/** A roster record as lookupClientByAccreditation returns one. */
const ROSTER = {
  found: true,
  accreditationNumber: 'ACR-001',
  email: 'Reporter@Example.TEST',
  name: 'A Reporter',
  role: 'MMC',
  agencyName: 'Example Wire',
  raw: { email: 'Reporter@Example.TEST', name: 'A Reporter', role: 'MMC', extra: 'ignored' },
};

test('a first sync seeds the Hub-owned fields at their defaults', () => {
  const p = profileFieldsFromMeoClient(ROSTER, null);

  assert.equal(p.accreditationNumber, 'ACR-001');
  assert.equal(p.email, 'reporter@example.test', 'the address is normalized');
  assert.equal(p.fullName, 'A Reporter');
  assert.equal(p.category, 'MMC', 'the MEO role is the Hub category');
  assert.equal(p.organization, 'Example Wire', 'the MEO agency is the Hub organization');

  // Lowest priority until an admin says otherwise; nothing issued yet.
  assert.equal(p.priorityTier, 99);
  assert.equal(p.lockerCode, null);
  assert.equal(p.lockerVenueId, null);
  assert.equal(p.giftCollected, false);
  assert.equal(p.giftCollectedAt, null);
  assert.equal(p.photoBibNumber, null);
  assert.equal(p.isPhotographer, false);

  assert.ok(p.meoSyncedAt, 'the sync is timestamped');
  assert.deepEqual(p.rawMeoPayload, ROSTER.raw, 'the roster document is stored verbatim');
});

test('a re-sync refreshes identity and leaves the Hub-owned fields alone', () => {
  // What an admin and a correction request have built up over the tournament.
  const stored = {
    accreditationNumber: 'ACR-001',
    email: 'reporter@example.test',
    fullName: 'A Reporter',
    organization: 'Example Wire',
    category: 'MMC',
    priorityTier: 1,
    isPhotographer: false,
    lockerCode: 'L-42',
    lockerVenueId: 'loc-1',
    giftCollected: true,
    giftCollectedAt: '2027-01-10T08:00:00.000Z',
    photoBibNumber: '11',
  };

  // The desk has corrected the agency name and the role since.
  const p = profileFieldsFromMeoClient(
    { ...ROSTER, agencyName: 'Example Wire Service', role: 'PHOTO' },
    stored
  );

  // MEO wins on identity.
  assert.equal(p.organization, 'Example Wire Service');
  assert.equal(p.category, 'PHOTO');

  // The Hub wins on everything it owns. This is the assertion that matters: if
  // any of these came back as a default, a login would undo an admin's work.
  assert.equal(p.priorityTier, 1, 'the tier an admin assigned survives');
  assert.equal(p.lockerCode, 'L-42');
  assert.equal(p.lockerVenueId, 'loc-1');
  assert.equal(p.giftCollected, true);
  assert.equal(p.giftCollectedAt, '2027-01-10T08:00:00.000Z');
  assert.equal(p.photoBibNumber, '11');
});

test('tier 0 survives a re-sync, where a falsy check would have reset it', () => {
  // Guards the difference between `e.priorityTier == null` and `|| 99`.
  const p = profileFieldsFromMeoClient(ROSTER, { priorityTier: 0 });
  assert.equal(p.priorityTier, 0);
});

test('the photographer flag is taken from MEO only when MEO states it', () => {
  // No flag in the roster: keep what is stored, and let rules.js fall back to
  // sniffing the category.
  assert.equal(profileFieldsFromMeoClient(ROSTER, { isPhotographer: true }).isPhotographer, true);
  assert.equal(profileFieldsFromMeoClient(ROSTER, { isPhotographer: false }).isPhotographer, false);

  // An explicit flag wins either way, false included.
  assert.equal(
    profileFieldsFromMeoClient({ ...ROSTER, isPhotographer: true }, { isPhotographer: false }).isPhotographer,
    true
  );
  assert.equal(
    profileFieldsFromMeoClient({ ...ROSTER, isPhotographer: false }, { isPhotographer: true }).isPhotographer,
    false
  );
});

test('a roster record with nothing but an accreditation number is still usable', () => {
  const p = profileFieldsFromMeoClient({ accreditationNumber: ' ACR-9 ' }, null);
  assert.equal(p.accreditationNumber, 'ACR-9');
  assert.equal(p.email, '');
  assert.equal(p.fullName, '');
  assert.equal(p.category, '');
  assert.equal(p.organization, '');
  assert.equal(p.priorityTier, 99);
});

test('the stored email is kept when the roster record carries none', () => {
  // Email is half of a client's login credential, so losing it would lock them
  // out; the roster omitting it is not a reason to clear it.
  const p = profileFieldsFromMeoClient(
    { accreditationNumber: 'ACR-001', name: 'A Reporter' },
    { email: 'reporter@example.test' }
  );
  assert.equal(p.email, 'reporter@example.test');
});
