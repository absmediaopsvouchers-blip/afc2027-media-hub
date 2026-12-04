'use strict';

/**
 * Closed-loop authentication against the MEO Desk Portal's client roster.
 *
 * The MEO Desk Portal (Firebase project `meo-desk-operations-portal`) is the
 * single source of truth for who is accredited. This module lets the Media Hub
 * backend validate a login email against that roster in real time, so only
 * people the MEO desk has registered can generate meal vouchers.
 *
 * Configuration is OPTIONAL. Set the service-account JSON in the environment to
 * turn the strict gate on:
 *
 *   MEO_SERVICE_ACCOUNT_JSON   the full service-account JSON (as a string), or
 *                              the same JSON base64-encoded (handy for hosts
 *                              that dislike newlines in env values).
 *   MEO_PROJECT_ID             optional override; defaults to the project id in
 *                              the service account.
 *
 * Generate the key in Firebase Console → meo-desk-operations-portal →
 * Project Settings → Service Accounts → "Generate new private key". Treat it
 * like ADMIN_KEY — never commit it.
 *
 * When unconfigured, `configured` is false and the login routes fall back to the
 * app's previous open behaviour, so the live system keeps working until the key
 * is set.
 */

const RAW = (process.env.MEO_SERVICE_ACCOUNT_JSON || '').trim();

let configured = false;
let db = null;
let initError = null;

/** Parse the service account from either raw JSON or base64-encoded JSON. */
function parseServiceAccount(raw) {
  if (!raw) return null;
  let text = raw;
  // If it doesn't look like JSON, assume base64.
  if (!raw.startsWith('{')) {
    try { text = Buffer.from(raw, 'base64').toString('utf8'); } catch (e) { return null; }
  }
  try { return JSON.parse(text); } catch (e) { return null; }
}

(function init() {
  if (!RAW) return; // Not configured — strict gate stays off.
  let admin;
  try {
    admin = require('firebase-admin');
  } catch (e) {
    initError = "MEO_SERVICE_ACCOUNT_JSON is set but 'firebase-admin' is not installed.";
    console.error('[meo-auth]', initError);
    return;
  }
  const serviceAccount = parseServiceAccount(RAW);
  if (!serviceAccount || !serviceAccount.project_id) {
    initError = 'MEO_SERVICE_ACCOUNT_JSON could not be parsed as a service-account JSON.';
    console.error('[meo-auth]', initError);
    return;
  }
  try {
    // Named app so this never collides with any other firebase-admin usage.
    const app = admin.apps.find((a) => a && a.name === 'meo')
      || admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId: process.env.MEO_PROJECT_ID || serviceAccount.project_id,
      }, 'meo');
    db = admin.firestore(app);
    configured = true;
    console.log('[meo-auth] MEO closed-loop auth enabled (project:', serviceAccount.project_id + ').');
  } catch (e) {
    initError = e.message;
    console.error('[meo-auth] init failed:', e.message);
  }
})();

/**
 * Look up an accredited client by email in the MEO roster.
 * @returns {Promise<{found: true, accreditationNumber, name, role, agencyName}|{found: false}>}
 */
async function lookupClientByEmail(email) {
  if (!configured || !db) return { found: false };
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return { found: false };

  // MEO stores email as a field on each clients/{accreditationNumber} doc.
  // Try the normalized (lowercase) form first, then the raw as a fallback for
  // any legacy records stored with mixed case.
  const candidates = [normalized];
  const raw = String(email || '').trim();
  if (raw && raw !== normalized) candidates.push(raw);

  for (const value of candidates) {
    let snap;
    try {
      snap = await db.collection('clients').where('email', '==', value).limit(1).get();
    } catch (e) {
      console.error('[meo-auth] lookup failed:', e.message);
      throw e; // let the caller decide how to surface a backend failure
    }
    if (!snap.empty) {
      const doc = snap.docs[0];
      const data = doc.data() || {};
      return {
        found: true,
        accreditationNumber: doc.id, // MEO uses the accreditation number as the doc id
        email: String(data.email || value || '').trim().toLowerCase(),
        name: data.name || '',
        role: data.role || '',
        agencyName: data.agencyName || '',
        // The unfiltered roster document, stored verbatim in
        // client_profiles.raw_meo_payload. rules.js strips it from every client
        // response, so it never leaves the server.
        raw: data,
      };
    }
  }
  return { found: false };
}

/**
 * Look up an accredited client by their accreditation number (the MEO
 * `clients/{id}` document id). Cheap point read used by the Media Hub to
 * check the client's role at voucher redemption — used to scope the
 * broadcasting-volunteer key to HB/RTV vouchers only.
 * @returns {Promise<{found: true, accreditationNumber, name, role, agencyName}|{found: false}>}
 */
async function lookupClientByAccreditation(id) {
  if (!configured || !db) return { found: false };
  const acr = String(id || '').trim();
  if (!acr) return { found: false };
  let snap;
  try {
    snap = await db.collection('clients').doc(acr).get();
  } catch (e) {
    console.error('[meo-auth] accreditation lookup failed:', e.message);
    throw e;
  }
  if (!snap.exists) return { found: false };
  const data = snap.data() || {};
  return {
    found: true,
    accreditationNumber: acr,
    email: String(data.email || '').trim().toLowerCase(),
    name: data.name || '',
    role: data.role || '',
    agencyName: data.agencyName || '',
    raw: data,
  };
}

/** The lowest-priority tier, matching DEFAULT_PRIORITY_TIER in src/rules.js. */
const DEFAULT_PRIORITY_TIER = 99;

/**
 * Map a MEO roster record onto the `client_profiles` columns for an upsert.
 *
 * The split of ownership matters, and it is the whole point of this function:
 *
 *   MEO Desk Portal owns the identity fields. `name`, `role` and `agencyName`
 *   come from the roster on every sync and overwrite whatever is stored, so a
 *   correction made at the MEO desk flows through on the client's next login.
 *
 *   The Media Hub owns the operational fields: priority tier, locker, gift
 *   collection and photo bib number. MEO does not know about them. They are
 *   seeded on first sync (tier 99 = lowest priority, the rest empty) and then
 *   left alone, because an admin or an approved correction request is what
 *   changes them. Carrying them through unchanged is what stops a routine
 *   re-sync from wiping an admin's work: upsertClientProfile writes every
 *   column it is given, so anything omitted here would be reset to its default.
 *
 * `isPhotographer` is set only when the roster states it explicitly; otherwise
 * the stored value is kept, and rules.js falls back to sniffing the category.
 *
 * Pure: no Firestore call, so it can be unit-tested without a service account.
 *
 * @param {object} meoClient a lookupClientBy* result (found === true)
 * @param {object|null} existing the stored profile, or null on first sync
 * @returns {object} the payload for store.upsertClientProfile
 */
function profileFieldsFromMeoClient(meoClient, existing) {
  const m = meoClient || {};
  const e = existing || {};
  const explicitPhoto = typeof m.isPhotographer === 'boolean' ? m.isPhotographer : null;

  return {
    accreditationNumber: String(m.accreditationNumber || '').trim(),
    email: String(m.email || e.email || '').trim().toLowerCase(),

    // --- owned by MEO: refreshed on every sync
    fullName: m.name || '',
    category: m.role || '',
    organization: m.agencyName || '',

    // --- owned by the Media Hub: seeded once, then carried through untouched
    priorityTier: e.priorityTier == null ? DEFAULT_PRIORITY_TIER : Number(e.priorityTier),
    isPhotographer: explicitPhoto === null ? e.isPhotographer === true : explicitPhoto,
    lockerCode: e.lockerCode || null,
    lockerVenueId: e.lockerVenueId || null,
    giftCollected: e.giftCollected === true,
    giftCollectedAt: e.giftCollectedAt || null,
    photoBibNumber: e.photoBibNumber || null,

    meoSyncedAt: new Date().toISOString(),
    rawMeoPayload: m.raw || m,
  };
}

module.exports = {
  get configured() { return configured; },
  get initError() { return initError; },
  /** The MEO Firestore handle (null when unconfigured) — meo-tickets.js shares it. */
  get firestore() { return configured ? db : null; },
  lookupClientByEmail,
  lookupClientByAccreditation,
  profileFieldsFromMeoClient,
};
