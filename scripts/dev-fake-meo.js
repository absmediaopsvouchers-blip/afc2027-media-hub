'use strict';

/**
 * Local development only: start the Media Hub with an in-memory stand-in for
 * the MEO Desk Portal (test/helpers/meo-seed.js), so the My Hub match tickets,
 * stadium parking and MEO-synced profile can be used without the MEO service
 * account.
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
require('../src/meo-db').__setDbForTests(new FakeFirestore(meoSeed()));
console.log('[dev-fake-meo] tickets, parking and profiles read an in-memory MEO stand-in.');

require('../server');
