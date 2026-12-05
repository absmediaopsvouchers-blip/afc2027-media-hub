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
 * The client's lockers from a MEO profile: one per venue in `lockers`
 * ({ MMC: 'P004', KAS: 'M012' }), with the older single `lockerNumber` read
 * as the MMC locker — the same back-compat the portal's lib/lockers.js uses.
 */
function lockersFromMeo(raw) {
  const r = raw || {};
  const out = [];
  const map = r.lockers && typeof r.lockers === 'object' ? r.lockers : {};
  for (const [venue, code] of Object.entries(map)) {
    if (code && String(code).trim()) out.push({ venue, code: String(code).trim() });
  }
  const legacy = String(r.lockerNumber || '').trim();
  if (legacy && !out.some((l) => l.venue === 'MMC')) out.unshift({ venue: 'MMC', code: legacy });
  return out;
}

// The MEO profile fields the Hub keeps a copy of. Photos, badges and the desk
// logs (vouchers, metro, VAPPs) stay in MEO: the copy is rewritten on every
// refresh, so it is kept to what My Hub shows.
const MEO_KEPT_FIELDS = ['name', 'agencyName', 'position', 'role', 'phone', 'email', 'country',
  'lockers', 'lockerNumber', 'giftReceived', 'photoBib', 'photoBibVenue', 'isPhotographer', 'originVenue'];

function keptMeoFields(raw) {
  const out = {};
  for (const k of MEO_KEPT_FIELDS) if (raw && raw[k] !== undefined) out[k] = raw[k];
  return out;
}

/**
 * Map a MEO roster record onto the `client_profiles` columns for an upsert.
 *
 * The MEO Desk Portal profile is the client's record, all of it. Since
 * 2026-12-05 the Hub keeps no fields of its own and takes no correction
 * requests: name, category, agency, locker, welcome gift and photo bib are
 * copied from MEO on every sync, and only a Media Operations Desk or the VMM
 * changes them, in the portal. The sync runs at sign-in and again whenever a
 * signed-in client uses the Hub (see refreshClientFromMeo in routes.js), so a
 * desk's change shows up within a minute.
 *
 * `priorityTier` is no longer shown to anyone; the stored column keeps its
 * value only because the store writes whole rows.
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
  const raw = m.raw || m;
  const explicitPhoto = typeof raw.isPhotographer === 'boolean' ? raw.isPhotographer
    : (typeof m.isPhotographer === 'boolean' ? m.isPhotographer : null);
  const lockers = lockersFromMeo(raw);
  const main = lockers.find((l) => l.venue === 'MMC') || lockers[0] || null;
  const gift = raw.giftReceived === true;

  return {
    accreditationNumber: String(m.accreditationNumber || '').trim(),
    email: String(m.email || e.email || '').trim().toLowerCase(),

    // --- all owned by MEO: refreshed on every sync
    fullName: m.name || '',
    category: m.role || '',
    organization: m.agencyName || '',
    // No explicit flag in MEO: the category decides (PHO / PHOTO), never a stale local value.
    isPhotographer: explicitPhoto === null ? /^PHO/i.test(String(m.role || raw.role || '').trim()) : explicitPhoto,
    lockerCode: main ? main.code : null,
    lockerVenueId: main ? main.venue : null,
    giftCollected: gift,
    giftCollectedAt: gift ? (e.giftCollectedAt || new Date().toISOString()) : null,
    photoBibNumber: String(raw.photoBib || '').trim() || null,

    // --- not shown any more; kept so the whole-row upsert leaves it as it was
    priorityTier: e.priorityTier == null ? DEFAULT_PRIORITY_TIER : Number(e.priorityTier),

    meoSyncedAt: new Date().toISOString(),
    rawMeoPayload: keptMeoFields(raw),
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
  lockersFromMeo,
};
