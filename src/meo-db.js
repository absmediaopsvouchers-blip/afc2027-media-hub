'use strict';

/**
 * The one MEO Desk Portal Firestore handle every MEO-backed module shares
 * (match tickets, parking requests, live client profiles).
 *
 * In production it is the Admin SDK connection meo-auth.js opens with the MEO
 * service account. Tests and the local fake-MEO launcher hand in an in-memory
 * stand-in instead, so all three modules read the same documents.
 */

const meoAuth = require('./meo-auth');

let injectedDb = null;

/** Tests and scripts/dev-fake-meo.js hand in a stand-in database (null resets). */
function __setDbForTests(db) { injectedDb = db; }

function db() { return injectedDb || meoAuth.firestore || null; }
function connected() { return !!db(); }

module.exports = { db, connected, __setDbForTests };
