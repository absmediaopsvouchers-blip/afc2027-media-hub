'use strict';

/**
 * Client Hub passwords.
 *
 * A client's first sign-in is email + accreditation number (both from the MEO
 * roster). Straight after it they must set a password, and from then on email +
 * password is their login. A forgotten password is reset by an admin, which
 * deletes the stored hash so the next sign-in falls back to the accreditation
 * number and asks for a new password.
 *
 * Hashes are scrypt with a per-password random salt and stored apart from the
 * client profile (client_credentials), because the profile row is rewritten
 * whole on every MEO sync. Plain-text passwords never leave this module's
 * callers: they are not stored, logged or echoed.
 *
 * Pure: no store, no network, so it runs in the normal test suite.
 */

const crypto = require('crypto');

const KEYLEN = 64;
const MIN_LENGTH = 8;
const MAX_LENGTH = 128;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, KEYLEN);
  return { passwordSalt: salt.toString('hex'), passwordHash: hash.toString('hex') };
}

/** Constant-time check of a password against a stored salt + hash. */
function verifyPassword(password, saltHex, hashHex) {
  try {
    const salt = Buffer.from(String(saltHex || ''), 'hex');
    const expected = Buffer.from(String(hashHex || ''), 'hex');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

// A fixed hash to verify against when there is no account, so an unknown email
// costs the same scrypt work as a wrong password and timing reveals nothing.
const DUMMY = hashPassword(crypto.randomBytes(16).toString('hex'));
function burnVerify(password) {
  verifyPassword(password, DUMMY.passwordSalt, DUMMY.passwordHash);
  return false;
}

/**
 * Check a new password and its confirmation.
 * @returns {{ok: true}|{ok: false, code: string, error: string}}
 */
function validateNewPassword(password, confirm) {
  if (typeof password !== 'string' || !password) {
    return { ok: false, code: 'PASSWORD_REQUIRED', error: 'Please choose a password.' };
  }
  if (password.length < MIN_LENGTH) {
    return { ok: false, code: 'PASSWORD_TOO_SHORT', error: `Your password must be at least ${MIN_LENGTH} characters.` };
  }
  if (password.length > MAX_LENGTH) {
    return { ok: false, code: 'PASSWORD_TOO_LONG', error: `Your password must be at most ${MAX_LENGTH} characters.` };
  }
  if (!password.trim()) {
    return { ok: false, code: 'PASSWORD_BLANK', error: 'Your password cannot be only spaces.' };
  }
  if (password !== confirm) {
    return { ok: false, code: 'PASSWORD_MISMATCH', error: 'The two passwords do not match.' };
  }
  return { ok: true };
}

module.exports = { hashPassword, verifyPassword, burnVerify, validateNewPassword, MIN_LENGTH, MAX_LENGTH };
