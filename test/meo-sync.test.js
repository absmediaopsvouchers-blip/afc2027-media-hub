'use strict';

/**
 * The MEO Desk Portal profile is the client's whole record. Since 2026-12-05
 * the Hub owns no profile fields: name, category, agency, locker, welcome gift
 * and photo bib are all copied from MEO on every sync, and only a Media
 * Operations Desk or the VMM changes them (in the portal).
 *
 * The one column the Hub still carries through is the retired priority tier:
 * upsertClientProfile writes whole rows, so it is passed along unchanged.
 *
 * Pure: no Firestore, no service account, so it runs in the normal suite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { profileFieldsFromMeoClient, lockersFromMeo } = require('../src/meo-auth');

/** A roster record as lookupClientByAccreditation returns one. */
const ROSTER = {
  found: true,
  accreditationNumber: 'ACR-001',
  email: 'Reporter@Example.TEST',
  name: 'A Reporter',
  role: 'MMC',
  agencyName: 'Example Wire',
  raw: { email: 'Reporter@Example.TEST', name: 'A Reporter', role: 'MMC', phone: '+966 5', extra: 'ignored', logs: [{ a: 1 }] },
};

test('a first sync copies identity and finds nothing issued yet', () => {
  const p = profileFieldsFromMeoClient(ROSTER, null);

  assert.equal(p.accreditationNumber, 'ACR-001');
  assert.equal(p.email, 'reporter@example.test', 'the address is normalized');
  assert.equal(p.fullName, 'A Reporter');
  assert.equal(p.category, 'MMC', 'the MEO role is the Hub category');
  assert.equal(p.organization, 'Example Wire', 'the MEO agency is the Hub organization');

  assert.equal(p.priorityTier, 99);
  assert.equal(p.lockerCode, null);
  assert.equal(p.lockerVenueId, null);
  assert.equal(p.giftCollected, false);
  assert.equal(p.giftCollectedAt, null);
  assert.equal(p.photoBibNumber, null);
  assert.equal(p.isPhotographer, false);

  assert.ok(p.meoSyncedAt, 'the sync is timestamped');
  assert.deepEqual(p.rawMeoPayload, { email: 'Reporter@Example.TEST', name: 'A Reporter', role: 'MMC', phone: '+966 5' },
    'only the fields My Hub shows are kept; desk logs and unknown fields stay in MEO');
});

test('a re-sync takes everything from MEO, locker, gift and bib included', () => {
  const stored = {
    accreditationNumber: 'ACR-001', email: 'reporter@example.test', fullName: 'A Reporter',
    organization: 'Example Wire', category: 'MMC', priorityTier: 1, isPhotographer: false,
    lockerCode: 'L-42', lockerVenueId: 'loc-1',
    giftCollected: true, giftCollectedAt: '2027-01-10T08:00:00.000Z', photoBibNumber: '11',
  };
  const raw = { ...ROSTER.raw, role: 'PHO', lockers: { KAS: 'K-7', MMC: 'M-3' }, giftReceived: true, photoBib: ' 27 ' };
  const p = profileFieldsFromMeoClient({ ...ROSTER, agencyName: 'Example Wire Service', role: 'PHO', raw }, stored);

  assert.equal(p.organization, 'Example Wire Service');
  assert.equal(p.category, 'PHO');
  assert.equal(p.lockerCode, 'M-3', 'the MMC locker is the main one');
  assert.equal(p.lockerVenueId, 'MMC');
  assert.equal(p.giftCollected, true);
  assert.equal(p.giftCollectedAt, '2027-01-10T08:00:00.000Z', 'the first time it was seen stays');
  assert.equal(p.photoBibNumber, '27');
  assert.equal(p.priorityTier, 1, 'the retired column is carried through, not reset');
});

test('a desk clearing the locker, gift or bib in MEO clears it in the Hub', () => {
  const stored = { lockerCode: 'L-42', lockerVenueId: 'MMC', giftCollected: true, giftCollectedAt: 'x', photoBibNumber: '11' };
  const p = profileFieldsFromMeoClient(ROSTER, stored);
  assert.equal(p.lockerCode, null);
  assert.equal(p.giftCollected, false);
  assert.equal(p.giftCollectedAt, null);
  assert.equal(p.photoBibNumber, null);
});

test('lockers: the per-venue map plus the legacy MMC number', () => {
  assert.deepEqual(lockersFromMeo({ lockerNumber: '12', lockers: { KAS: 'K-1', PAF: ' ' } }),
    [{ venue: 'MMC', code: '12' }, { venue: 'KAS', code: 'K-1' }]);
  assert.deepEqual(lockersFromMeo({ lockerNumber: '12', lockers: { MMC: 'M-9' } }), [{ venue: 'MMC', code: 'M-9' }],
    'the map wins over the legacy field');
  assert.deepEqual(lockersFromMeo(null), []);
});

test('tier 0 survives a re-sync, where a falsy check would have reset it', () => {
  // Guards the difference between `e.priorityTier == null` and `|| 99`.
  const p = profileFieldsFromMeoClient(ROSTER, { priorityTier: 0 });
  assert.equal(p.priorityTier, 0);
});

test('the photographer flag: MEO’s explicit flag, else the MEO category', () => {
  // No flag in the roster: the category decides, whatever was stored before.
  assert.equal(profileFieldsFromMeoClient(ROSTER, { isPhotographer: true }).isPhotographer, false);
  assert.equal(profileFieldsFromMeoClient({ ...ROSTER, role: 'PHO' }, null).isPhotographer, true);
  assert.equal(profileFieldsFromMeoClient({ ...ROSTER, role: 'PHOTO' }, { isPhotographer: false }).isPhotographer, true);

  // An explicit flag wins either way, false included.
  assert.equal(profileFieldsFromMeoClient({ ...ROSTER, isPhotographer: true }, null).isPhotographer, true);
  assert.equal(profileFieldsFromMeoClient({ ...ROSTER, role: 'PHO', isPhotographer: false }, null).isPhotographer, false);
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
