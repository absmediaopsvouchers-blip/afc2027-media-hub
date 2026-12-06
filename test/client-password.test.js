'use strict';

/**
 * Client Hub passwords: a client's first sign-in is email + accreditation
 * number, then they create a password, and email + password is the login from
 * then on. An admin reset deletes the stored hash.
 *
 * Two layers here: the pure hashing/validation module, and the credential
 * store (file-store, which needs no server). The HTTP flow itself is walked
 * end to end by scripts/verify-client-hub.js (npm run test:hub), and
 * scripts/check-store-parity.js keeps the pg and Mongo adapters in step.
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-pw-')), 'data.json');
process.env.DATA_FILE = DATA_FILE;

const pw = require('../src/client-password');
const store = require('../src/store/file-store');

test.before(async () => { await store.init(); });
test.after(() => { fs.rmSync(path.dirname(DATA_FILE), { recursive: true, force: true }); });

// ---- hashing ----------------------------------------------------------------

test('a hash verifies its own password and nothing else', () => {
  const h = pw.hashPassword('correct horse battery');
  assert.ok(pw.verifyPassword('correct horse battery', h.passwordSalt, h.passwordHash));
  assert.equal(pw.verifyPassword('correct horse batterY', h.passwordSalt, h.passwordHash), false);
  assert.equal(pw.verifyPassword('', h.passwordSalt, h.passwordHash), false);
});

test('the stored values never contain the password', () => {
  const h = pw.hashPassword('S3cret-passphrase');
  assert.deepEqual(Object.keys(h).sort(), ['passwordHash', 'passwordSalt']);
  assert.ok(!JSON.stringify(h).includes('S3cret-passphrase'));
  assert.match(h.passwordHash, /^[0-9a-f]{128}$/, 'a 64-byte scrypt key, hex');
  assert.match(h.passwordSalt, /^[0-9a-f]{32}$/, 'a 16-byte random salt, hex');
});

test('the same password hashes differently each time (random salt)', () => {
  const a = pw.hashPassword('same password');
  const b = pw.hashPassword('same password');
  assert.notEqual(a.passwordSalt, b.passwordSalt);
  assert.notEqual(a.passwordHash, b.passwordHash);
});

test('a missing or malformed stored hash fails closed', () => {
  assert.equal(pw.verifyPassword('x', '', ''), false);
  assert.equal(pw.verifyPassword('x', null, undefined), false);
  assert.equal(pw.verifyPassword('x', 'zz', 'not-hex'), false);
  assert.equal(pw.burnVerify('anything'), false, 'the unknown-account path always fails');
});

// ---- new password rules ------------------------------------------------------

test('a new password needs at least 8 characters and a matching confirmation', () => {
  assert.deepEqual(pw.validateNewPassword('longenough', 'longenough'), { ok: true });
  assert.equal(pw.validateNewPassword('', '').code, 'PASSWORD_REQUIRED');
  assert.equal(pw.validateNewPassword(undefined, undefined).code, 'PASSWORD_REQUIRED');
  assert.equal(pw.validateNewPassword('short7!', 'short7!').code, 'PASSWORD_TOO_SHORT');
  assert.equal(pw.validateNewPassword('x'.repeat(129), 'x'.repeat(129)).code, 'PASSWORD_TOO_LONG');
  assert.equal(pw.validateNewPassword('        ', '        ').code, 'PASSWORD_BLANK');
  assert.equal(pw.validateNewPassword('longenough', 'longenougH').code, 'PASSWORD_MISMATCH');
  assert.equal(pw.MIN_LENGTH, 8);
});

// ---- credential store --------------------------------------------------------

test('no credential until one is set; set, replace and delete by accreditation', async () => {
  assert.equal(await store.getClientCredential('ACR-PW-1'), null);

  const h1 = pw.hashPassword('first password');
  await store.setClientCredential({ accreditationNumber: ' ACR-PW-1 ', ...h1 });
  const c1 = await store.getClientCredential('ACR-PW-1');
  assert.equal(c1.accreditationNumber, 'ACR-PW-1', 'the key is trimmed');
  assert.ok(pw.verifyPassword('first password', c1.passwordSalt, c1.passwordHash));
  assert.ok(c1.updatedAt);

  const h2 = pw.hashPassword('second password');
  await store.setClientCredential({ accreditationNumber: 'ACR-PW-1', ...h2 });
  const c2 = await store.getClientCredential('ACR-PW-1');
  assert.ok(pw.verifyPassword('second password', c2.passwordSalt, c2.passwordHash), 'a set replaces, never duplicates');
  assert.equal(pw.verifyPassword('first password', c2.passwordSalt, c2.passwordHash), false);

  assert.equal(await store.deleteClientCredential('ACR-PW-1'), true);
  assert.equal(await store.getClientCredential('ACR-PW-1'), null);
  assert.equal(await store.deleteClientCredential('ACR-PW-1'), false, 'a second reset is a no-op');
});

test('a password survives a MEO profile re-sync (it is not on the profile row)', async () => {
  const profile = {
    accreditationNumber: 'ACR-PW-2', email: 'pw2@example.test', fullName: 'P Two',
    organization: 'Wire', category: 'PRE', priorityTier: 99, isPhotographer: false,
    lockerCode: null, lockerVenueId: null, giftCollected: false, giftCollectedAt: null,
    photoBibNumber: null, meoSyncedAt: new Date().toISOString(), rawMeoPayload: {},
  };
  await store.upsertClientProfile(profile);
  await store.setClientCredential({ accreditationNumber: 'ACR-PW-2', ...pw.hashPassword('kept password') });
  await store.upsertClientProfile({ ...profile, fullName: 'P Two (renamed in MEO)' });
  const c = await store.getClientCredential('ACR-PW-2');
  assert.ok(c && pw.verifyPassword('kept password', c.passwordSalt, c.passwordHash));
  const stored = await store.getClientProfileByAcr('ACR-PW-2');
  assert.ok(!('passwordHash' in stored) && !('passwordSalt' in stored), 'the profile row carries no hash');
});

test('a reset revokes every session of that accreditation only', async () => {
  const later = new Date(Date.now() + 3600e3).toISOString();
  const now = new Date().toISOString();
  for (const [token, acr] of [['cl_a1', 'ACR-PW-3'], ['cl_a2', 'ACR-PW-3'], ['cl_b1', 'ACR-PW-4']]) {
    await store.createClientSession({ token, accreditationNumber: acr, email: `${acr}@x.test`, createdAt: now, expiresAt: later });
  }
  assert.equal(await store.deleteClientSessionsByAcr('ACR-PW-3'), 2);
  assert.equal(await store.getClientSession('cl_a1'), null);
  assert.equal(await store.getClientSession('cl_a2'), null);
  assert.ok(await store.getClientSession('cl_b1'), 'another client stays signed in');
  assert.equal(await store.deleteClientSessionsByAcr('ACR-PW-3'), 0);
});
