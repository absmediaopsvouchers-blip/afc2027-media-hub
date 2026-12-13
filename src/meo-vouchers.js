'use strict';

/**
 * Meal vouchers shared with the MEO Desk Portal.
 *
 * Media Hub issues QR meal vouchers; MEO desks hand out paper ones and record
 * them on the client's MEO profile (`clients/{acr}.voucherLog`). Since
 * 2026-12-06 the two are one system to the desks and the Central Dashboard:
 *
 *   • Every QR voucher is mirrored onto the same MEO client doc, in its own
 *     field `hubVoucherLog` ({ voucherId, date, meal, venue, at, status,
 *     redeemedAt, source: 'hub' }), Pending when issued and Redeemed when
 *     scanned. It is a separate field because a desk save rewrites the whole
 *     `voucherLog` array; only this server (admin SDK) writes `hubVoucherLog`,
 *     so neither side can wipe the other's entries.
 *   • One meal limit across both: a paper voucher already recorded for today's
 *     meal (same date + meal slot, any venue) blocks a QR one, and the portal
 *     blocks paper for a meal the client already holds a QR voucher for.
 *   • An MEO admin switches each channel in Admin › Service Modules, under
 *     Meal Vouchers: `voucherQr` (QR in Media Hub) and `voucherPaper` (paper at
 *     the desks). Both default on; both are off whenever Meal Vouchers is off.
 *
 * Without the MEO link (local setups) QR vouchers work exactly as before.
 * Mirroring is best-effort: a Firestore failure never costs the client the
 * voucher they were just issued or the caterer their scan.
 */

const meoDb = require('./meo-db');

const db = () => meoDb.db();
const connected = () => meoDb.connected();

// appSettings/theme is read on every voucher request; a short cache keeps that
// to one read per half minute while an admin's switch still bites quickly.
const SETTINGS_TTL_MS = 30 * 1000;
let cache = { at: 0, data: null };

async function readTheme() {
  if (cache.data && Date.now() - cache.at < SETTINGS_TTL_MS) return cache.data;
  const snap = await db().doc('appSettings/theme').get();
  cache = { at: Date.now(), data: snap.exists ? (snap.data() || {}) : {} };
  return cache.data;
}

/** Drop the cached settings (tests, and right after an admin change). */
function clearCache() { cache = { at: 0, data: null }; matchCache.clear(); }

// Mirrors isModuleEnabled() in the portal's src/lib/roles.js for the three
// flags involved: a missing flag is on, and a sub-switch is off while Meal
// Vouchers is off.
function flagOn(flags, id) {
  return flags[id] == null ? true : !!flags[id];
}

/**
 * Which voucher channels are switched on.
 * @returns {{qr: boolean, paper: boolean}}
 */
async function channels() {
  if (!connected()) return { qr: true, paper: true };
  let theme;
  try {
    theme = await readTheme();
  } catch (err) {
    // Unreachable MEO must not take meals away: fall back to the Hub default.
    console.error('[meo-vouchers] settings read failed:', err.message);
    return { qr: true, paper: true };
  }
  const flags = theme.moduleFlags || {};
  const module = flagOn(flags, 'vouchers');
  return {
    qr: module && flagOn(flags, 'voucherQr'),
    paper: module && flagOn(flags, 'voucherPaper'),
  };
}

/**
 * The MEO venue name a Hub location corresponds to. MEO names carry a
 * bracketed code ("[PAF] Prince Abdullah …"), which decides when the Hub
 * location has the same code; otherwise the names are compared, and the Hub's
 * own name is used when nothing matches.
 */
function meoVenueFor(location, theme) {
  const list = Array.isArray(theme && theme.activeStadiums) ? theme.activeStadiums : [];
  const code = String((location && location.code) || '').trim().toUpperCase();
  const name = String((location && location.name) || '').trim();
  const codeOf = (v) => {
    const m = String(v || '').match(/^\[\s*([A-Za-z0-9]+)\s*\]/);
    return m ? m[1].toUpperCase() : '';
  };
  if (code) {
    const byCode = list.find((v) => codeOf(v) === code);
    if (byCode) return byCode;
  }
  const bare = (v) => String(v || '').replace(/^\[[^\]]*\]\s*/, '').trim().toLowerCase();
  const byName = list.find((v) => bare(v) === name.toLowerCase());
  return byName || name;
}

/**
 * A paper voucher the desks already recorded for this client, date and meal,
 * or null. Any venue: one Lunch is one Lunch.
 */
async function paperVoucherFor(acr, date, meal) {
  if (!connected()) return null;
  const snap = await db().collection('clients').doc(acr).get();
  if (!snap.exists) return null;
  const log = Array.isArray((snap.data() || {}).voucherLog) ? snap.data().voucherLog : [];
  return log.find((e) => e && e.date === date && e.meal === meal) || null;
}

// ---- Meal windows ------------------------------------------------------------
//
// Since 2026-12-13 a meal can only be generated (QR here), handed over (paper
// at the MEO desks) or redeemed (the caterer's scan) inside its window: MMC
// Lunch 12:00–15:00 and Dinner 18:00–21:00, a stadium café from 3 h before
// kick-off to 2 h after it (about full time). The rules live in the MEO Desk
// Portal's src/lib/mealWindows.js, mirrored to meo-seatmaps/mealWindows.mjs;
// the times are edited in MEO Admin › Service Modules › Meal Vouchers.
// Without the MEO link (local setups) there are no windows, as before.

let W = null;
async function windowsLib() {
  if (!W) W = await import('./meo-seatmaps/mealWindows.mjs');
  return W;
}

// One read of a day's matches per half minute, shared by every voucher call.
const matchCache = new Map();
async function matchesOn(date) {
  const hit = matchCache.get(date);
  if (hit && Date.now() - hit.at < SETTINGS_TTL_MS) return hit.data;
  const snap = await db().collection('ticketMatches').where('date', '==', date).get();
  const data = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  matchCache.set(date, { at: Date.now(), data });
  return data;
}

/**
 * Whether a meal at a Hub location is inside its window now.
 * @param {object} location  Hub location ({ type: 'MMC'|'Stadium', code, name })
 * @param {string} meal      'Lunch' | 'Dinner' | 'Meal'
 * @param {object} [opts]    { now (ms), date (the voucher's day) }
 * @returns {Promise<{open: boolean, state: string, label: string, message: string}>}
 *   Throws when MEO cannot be read, so a caller can refuse rather than guess.
 */
async function mealWindow(location, meal, opts = {}) {
  const now = opts.now == null ? Date.now() : opts.now;
  if (!connected()) return { open: true, state: 'off', label: '', message: '' };
  const lib = await windowsLib();
  const cfg = lib.mealWindowConfig(await readTheme());
  const kind = location && location.type === 'Stadium' ? 'stadium' : 'mmc';
  const date = opts.date || lib.riyadhDate(now);
  const matches = kind === 'stadium' && cfg.enabled ? await matchesOn(date) : [];
  const st = lib.mealWindowState({ cfg, kind, meal, venueCode: location && location.code, matches, now, date });
  return { open: st.open, state: st.state, label: st.label, message: lib.mealWindowMessage(meal, st) };
}

/** Add an issued QR voucher to the client's MEO profile. Best-effort. */
async function recordIssued(voucher, location) {
  if (!connected()) return false;
  try {
    let theme = {};
    try { theme = await readTheme(); } catch (e) { /* venue falls back to the Hub name */ }
    const ref = db().collection('clients').doc(voucher.accreditationNumber);
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const log = Array.isArray((snap.data() || {}).hubVoucherLog) ? snap.data().hubVoucherLog : [];
      if (log.some((e) => e && e.voucherId === voucher.id)) return;
      tx.update(ref, {
        hubVoucherLog: [...log, {
          voucherId: voucher.id,
          date: voucher.date,
          meal: voucher.mealType,
          venue: meoVenueFor(location, theme),
          at: voucher.issuedAt,
          status: 'Pending',
          redeemedAt: null,
          source: 'hub',
        }],
      });
    });
    return true;
  } catch (err) {
    console.error('[meo-vouchers] could not mirror voucher', voucher.id, err.message);
    return false;
  }
}

/** Mark a mirrored QR voucher Redeemed on the client's MEO profile. Best-effort. */
async function recordRedeemed(voucher) {
  if (!connected()) return false;
  try {
    const ref = db().collection('clients').doc(voucher.accreditationNumber);
    let changed = false;
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const log = Array.isArray((snap.data() || {}).hubVoucherLog) ? snap.data().hubVoucherLog : [];
      const next = log.map((e) => {
        if (!e || e.voucherId !== voucher.id) return e;
        changed = true;
        return { ...e, status: 'Redeemed', redeemedAt: voucher.redeemedAt || new Date().toISOString() };
      });
      if (changed) tx.update(ref, { hubVoucherLog: next });
    });
    return changed;
  } catch (err) {
    console.error('[meo-vouchers] could not mark voucher redeemed', voucher.id, err.message);
    return false;
  }
}

module.exports = { channels, mealWindow, paperVoucherFor, recordIssued, recordRedeemed, meoVenueFor, clearCache };
