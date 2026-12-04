'use strict';

/**
 * Local development only: start the Media Hub with an in-memory stand-in for
 * the MEO Desk Portal's ticket documents (test/helpers/meo-seed.js), so the
 * My Hub match-ticket screens can be used without the MEO service account.
 *
 *   node scripts/dev-fake-meo.js        (same env as `npm start`)
 *
 * Requests filed here live in memory and vanish when the server stops. Never
 * run this in production: it does not touch the real MEO project at all.
 */

if (process.env.NODE_ENV === 'production') {
  console.error('dev-fake-meo is for local development only.');
  process.exit(1);
}

const { FakeFirestore } = require('../test/helpers/fake-firestore');
const { meoSeed } = require('../test/helpers/meo-seed');
require('../src/meo-tickets').__setDbForTests(new FakeFirestore(meoSeed()));
console.log('[dev-fake-meo] Media Tickets read an in-memory MEO stand-in (matches M01–M03).');

require('../server');
