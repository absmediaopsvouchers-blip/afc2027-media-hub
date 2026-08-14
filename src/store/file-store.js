'use strict';

/**
 * File-based store (the default, zero-dependency backend).
 *
 * All application state lives in a single JSON file (data.json) at the project
 * root. The whole object is held in memory and written back to disk on every
 * mutation (write-through). Writes are atomic (temp file + rename) so the data
 * file is never left half-written if the process dies.
 *
 * Because the state lives on the server (not the browser), clients cannot bypass
 * the daily voucher limits with incognito mode or by clearing their cache. This
 * backend is ideal for local development and a single-laptop venue deployment.
 * For multi-instance cloud hosting, set DATABASE_URL to use Postgres/Mongo.
 */

const fs = require('fs');
const path = require('path');
const { getSeedData, ASIAN_CUP_2027_STADIUMS, matchdaysForVenueName } = require('../seed');

// Override the data file with the DATA_FILE env var (handy for running a second
// isolated instance, e.g. tests, without touching the live data.json).
const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(__dirname, '..', '..', 'data.json');

const backend = 'file';
let data = null;

function persist() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

async function init() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      // Back-fill any collections added since the file was first written.
      const seed = getSeedData();
      let changed = false;
      for (const key of Object.keys(seed)) {
        if (!(key in data)) {
          data[key] = seed[key];
          changed = true;
        }
      }
      if (changed) persist();
    } else {
      data = getSeedData();
      persist();
    }
    // Idempotent enrichment: fill in any AFC Asian Cup 2027 stadiums that
    // aren't already in the locations list, and any matchdays that aren't
    // already in venueMatchdays. Never overwrites existing rows.
    if (backfillAsianCupDefaults()) persist();
  } catch (err) {
    console.error('[store:file] data.json was missing or unreadable — re-seeding.', err.message);
    data = getSeedData();
    persist();
  }
}

function backfillAsianCupDefaults() {
  let changed = false;
  if (!Array.isArray(data.locations)) data.locations = [];
  if (!Array.isArray(data.venueMatchdays)) data.venueMatchdays = [];

  // 1) Add any missing canonical stadium (matched by keyword against existing
  //    names, so a legacy "King Fahd International Stadium" prevents a
  //    duplicate insert of the canonical "King Fahd Sports City Stadium").
  for (const s of ASIAN_CUP_2027_STADIUMS) {
    const already = data.locations.some((l) => {
      if (l.id === s.id) return true;
      // Only Stadium-type rows count as a canonical match — otherwise a
      // like-named Training or MMC venue would block the stadium insert
      // (e.g. "Al-Shabab Club Training Field" vs "Al-Shabab Stadium").
      if (l.type !== 'Stadium') return false;
      const n = String(l.name || '').toLowerCase();
      return s.keywords.some((k) => n.includes(k));
    });
    if (!already) {
      data.locations.push({
        id: s.id, name: s.name, type: 'Stadium',
        zone: `${s.city} — Stadium`, window: 'Match windows',
      });
      changed = true;
    }
  }

  // 2) Reconcile AFC Asian Cup 2027 matchdays. For every Stadium in the current
  //    locations, look up the canonical date set (poster source of truth) via
  //    keyword match and add any missing rows. AFC-tagged rows whose dates are
  //    no longer in the canonical set are removed so a schedule correction
  //    propagates on the next boot. Admin-added rows with custom notes are
  //    preserved untouched.
  const CANON_NOTE = 'AFC Asian Cup 2027';
  const seen = new Set((data.venueMatchdays || []).map((m) => `${m.venueId}::${m.date}`));
  const canonicalByVenue = new Map();
  for (const loc of data.locations) {
    if (loc.type !== 'Stadium') continue;
    canonicalByVenue.set(loc.id, new Set(matchdaysForVenueName(loc.name)));
  }
  // Remove stale AFC-tagged rows no longer in the canonical set.
  const kept = [];
  for (const m of data.venueMatchdays) {
    const canon = canonicalByVenue.get(m.venueId);
    const isAfcTagged = String(m.note || '') === CANON_NOTE;
    if (canon && isAfcTagged && !canon.has(m.date)) { changed = true; continue; }
    kept.push(m);
  }
  data.venueMatchdays = kept;
  // Insert any canonical matchday that isn't already there.
  const seenAfter = new Set(kept.map((m) => `${m.venueId}::${m.date}`));
  for (const [venueId, dates] of canonicalByVenue) {
    for (const date of dates) {
      const key = `${venueId}::${date}`;
      if (seenAfter.has(key)) continue;
      data.venueMatchdays.push({
        id: 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
        venueId, date, note: CANON_NOTE,
        createdAt: new Date().toISOString(),
      });
      seenAfter.add(key);
      changed = true;
    }
  }
  return changed;
}

// ---- meta -------------------------------------------------------------------

async function getMeta() {
  return data.meta;
}

// ---- locations --------------------------------------------------------------

async function listLocations() {
  return data.locations.slice();
}

async function getLocation(id) {
  return data.locations.find((l) => l.id === id) || null;
}

async function createLocation(loc) {
  data.locations.push(loc);
  persist();
  return loc;
}

async function updateLocation(id, fields) {
  const loc = data.locations.find((l) => l.id === id);
  if (!loc) return null;
  Object.assign(loc, fields);
  persist();
  return loc;
}

async function deleteLocation(id) {
  const before = data.locations.length;
  data.locations = data.locations.filter((l) => l.id !== id);
  if (data.locations.length === before) return false;
  persist();
  return true;
}

// ---- users ------------------------------------------------------------------

async function getUserByEmail(email) {
  return data.users.find((u) => u.email === email) || null;
}

async function createUser(user) {
  data.users.push(user);
  persist();
  return user;
}

async function listUsers() {
  return data.users.slice();
}

async function countUsers() {
  return data.users.length;
}

// ---- vouchers ---------------------------------------------------------------

async function createVoucher(v) {
  // Enforce the per-email/location/day/meal uniqueness as a backstop, mirroring
  // the DB UNIQUE constraint used by the SQL/Mongo backends.
  const clash = data.vouchers.find(
    (x) =>
      x.email === v.email &&
      x.locationId === v.locationId &&
      x.date === v.date &&
      x.mealType === v.mealType
  );
  if (clash) {
    const err = new Error('Duplicate voucher');
    err.code = 'DUP_VOUCHER';
    throw err;
  }
  data.vouchers.push(v);
  persist();
  return v;
}

async function getVoucher(id) {
  return data.vouchers.find((v) => v.id === id) || null;
}

async function findDayVouchers({ email, locationId, date }) {
  return data.vouchers.filter(
    (v) => v.email === email && v.locationId === locationId && v.date === date
  );
}

/** All vouchers a given email holds on a given calendar day. */
async function findUserDayVouchers({ email, date }) {
  return data.vouchers.filter((v) => v.email === email && v.date === date);
}

/** Atomically mark a Pending voucher Redeemed. Returns the voucher, or null. */
async function redeemVoucher(id, atIso) {
  const v = data.vouchers.find((x) => x.id === id);
  if (!v || v.status !== 'Pending') return null;
  v.status = 'Redeemed';
  v.redeemedAt = atIso;
  persist();
  return v;
}

async function listVouchers() {
  return data.vouchers.slice();
}

/** Mark any still-Pending voucher from a previous day as Expired. */
async function expireStale(today) {
  let changed = false;
  for (const v of data.vouchers) {
    if (v.status === 'Pending' && v.date < today) {
      v.status = 'Expired';
      changed = true;
    }
  }
  if (changed) persist();
}

/** Wipe every voucher (Pending, Redeemed and Expired). Returns the count removed. */
async function resetVouchers() {
  const removed = data.vouchers.length;
  data.vouchers = [];
  persist();
  return removed;
}

// ---- news -------------------------------------------------------------------

async function listNews() {
  return data.news.slice();
}

async function createNews(item) {
  data.news.push(item);
  persist();
  return item;
}

async function updateNews(id, fields) {
  const item = data.news.find((n) => n.id === id);
  if (!item) return null;
  Object.assign(item, fields);
  persist();
  return item;
}

async function deleteNews(id) {
  const before = data.news.length;
  data.news = data.news.filter((n) => n.id !== id);
  if (data.news.length === before) return false;
  persist();
  return true;
}

// ---- press conferences ------------------------------------------------------

async function listPress() {
  return data.pressConferences.slice();
}

async function createPress(item) {
  data.pressConferences.push(item);
  persist();
  return item;
}

async function updatePress(id, fields) {
  const item = data.pressConferences.find((p) => p.id === id);
  if (!item) return null;
  Object.assign(item, fields);
  persist();
  return item;
}

async function deletePress(id) {
  const before = data.pressConferences.length;
  data.pressConferences = data.pressConferences.filter((p) => p.id !== id);
  if (data.pressConferences.length === before) return false;
  persist();
  return true;
}

// ---- transport --------------------------------------------------------------

async function listTransport() {
  return data.transport.slice();
}

async function createTransport(item) {
  data.transport.push(item);
  persist();
  return item;
}

async function updateTransport(id, fields) {
  const item = data.transport.find((t) => t.id === id);
  if (!item) return null;
  Object.assign(item, fields);
  persist();
  return item;
}

async function deleteTransport(id) {
  const before = data.transport.length;
  data.transport = data.transport.filter((t) => t.id !== id);
  if (data.transport.length === before) return false;
  persist();
  return true;
}

// ---- categories -------------------------------------------------------------

async function listCategories() {
  return (data.categories || []).slice();
}

async function createCategory(item) {
  if (!data.categories) data.categories = [];
  data.categories.push(item);
  persist();
  return item;
}

async function updateCategory(id, fields) {
  const item = (data.categories || []).find((c) => c.id === id);
  if (!item) return null;
  Object.assign(item, fields);
  persist();
  return item;
}

async function deleteCategory(id) {
  const before = (data.categories || []).length;
  data.categories = (data.categories || []).filter((c) => c.id !== id);
  if (data.categories.length === before) return false;
  persist();
  return true;
}

// ---- teams (master list) ----------------------------------------------------

async function listTeams() {
  return (data.teams || []).slice();
}

async function createTeam(item) {
  if (!data.teams) data.teams = [];
  data.teams.push(item);
  persist();
  return item;
}

async function updateTeam(id, fields) {
  const item = (data.teams || []).find((t) => t.id === id);
  if (!item) return null;
  Object.assign(item, fields);
  persist();
  return item;
}

async function deleteTeam(id) {
  const before = (data.teams || []).length;
  data.teams = (data.teams || []).filter((t) => t.id !== id);
  if (data.teams.length === before) return false;
  persist();
  return true;
}

// ---- rooms (PC rooms master list) -------------------------------------------

async function listRooms() {
  return (data.rooms || []).slice();
}

async function createRoom(item) {
  if (!data.rooms) data.rooms = [];
  data.rooms.push(item);
  persist();
  return item;
}

async function updateRoom(id, fields) {
  const item = (data.rooms || []).find((r) => r.id === id);
  if (!item) return null;
  Object.assign(item, fields);
  persist();
  return item;
}

async function deleteRoom(id) {
  const before = (data.rooms || []).length;
  data.rooms = (data.rooms || []).filter((r) => r.id !== id);
  if (data.rooms.length === before) return false;
  persist();
  return true;
}

// ---- custom client-app tabs ---------------------------------------------------

async function listTabs() {
  return (data.tabs || []).slice();
}

async function createTab(tab) {
  if (!data.tabs) data.tabs = [];
  data.tabs.push(tab);
  persist();
  return tab;
}

async function updateTab(id, fields) {
  const tab = (data.tabs || []).find((t) => t.id === id);
  if (!tab) return null;
  Object.assign(tab, fields);
  persist();
  return tab;
}

async function deleteTab(id) {
  const before = (data.tabs || []).length;
  data.tabs = (data.tabs || []).filter((t) => t.id !== id);
  if (data.tabs.length === before) return false;
  persist();
  return true;
}

// ---- audit log (admin actions) ------------------------------------------------

async function addAudit(entry) {
  if (!data.auditLog) data.auditLog = [];
  data.auditLog.push(entry);
  // Keep the log bounded so data.json never grows unbounded.
  if (data.auditLog.length > 200) data.auditLog = data.auditLog.slice(-200);
  persist();
  return entry;
}

async function listAudit(limit = 30) {
  return (data.auditLog || []).slice(-limit).reverse();
}

// ---- settings (theme) -------------------------------------------------------

async function getSettings() {
  return data.settings || {};
}

async function saveSettings(obj) {
  data.settings = obj || {};
  persist();
  return data.settings;
}

// ---- voucher logs (transactional audit trail, keyed on accreditation) --------

async function addVoucherLog(entry) {
  if (!data.voucherLogs) data.voucherLogs = [];
  data.voucherLogs.push(entry);
  // Keep the file bounded — the audit trail is also queryable per-client, and
  // very old global entries add little value on the single-file backend.
  if (data.voucherLogs.length > 5000) data.voucherLogs = data.voucherLogs.slice(-5000);
  persist();
  return entry;
}

async function listVoucherLogsByAccreditation(accreditationNumber) {
  const acr = String(accreditationNumber || '');
  return (data.voucherLogs || [])
    .filter((l) => l.accreditationNumber === acr)
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
}

async function findActiveVouchersByAccreditation({ accreditationNumber, date }) {
  const acr = String(accreditationNumber || '');
  return (data.vouchers || []).filter(
    (v) => v.accreditationNumber === acr && v.date === date && v.status === 'Pending'
  );
}

// Anti-cheat lookup: any voucher (Pending/Redeemed) this accreditation already
// holds for a given meal (=shift) at a given LOCATION on a given day. Non-empty
// => block a new one. Scoped per-location so a client can legitimately hold
// Lunch+Dinner at the MMC and a Media Café Meal at each stadium they attend,
// while still being blocked from double-claiming the same meal at the same
// venue from a second device.
async function findAcrMealVouchers({ accreditationNumber, locationId, mealType, date }) {
  const acr = String(accreditationNumber || '');
  return (data.vouchers || []).filter(
    (v) => v.accreditationNumber === acr && v.locationId === locationId && v.mealType === mealType && v.date === date
  );
}

// ---- staff accounts (venue-scoped volunteers / caterers) --------------------
// Each row: { id, username, passwordHash, passwordSalt, role, venueId,
//             venueName, active, createdAt, updatedAt }
// Sessions:  { token, staffId, createdAt, expiresAt }

async function listStaffAccounts() {
  return (data.staffAccounts || []).slice();
}

async function getStaffAccount(id) {
  return (data.staffAccounts || []).find((s) => s.id === id) || null;
}

async function getStaffAccountByUsername(username) {
  const u = String(username || '').trim().toLowerCase();
  return (data.staffAccounts || []).find((s) => (s.username || '').toLowerCase() === u) || null;
}

async function createStaffAccount(account) {
  if (!data.staffAccounts) data.staffAccounts = [];
  data.staffAccounts.push(account);
  persist();
  return account;
}

async function updateStaffAccount(id, fields) {
  const acc = (data.staffAccounts || []).find((s) => s.id === id);
  if (!acc) return null;
  Object.assign(acc, fields);
  persist();
  return acc;
}

async function deleteStaffAccount(id) {
  const before = (data.staffAccounts || []).length;
  data.staffAccounts = (data.staffAccounts || []).filter((s) => s.id !== id);
  if (data.staffAccounts.length === before) return false;
  // Invalidate any live sessions for this account.
  data.staffSessions = (data.staffSessions || []).filter((r) => r.staffId !== id);
  persist();
  return true;
}

async function createStaffSession(session) {
  if (!data.staffSessions) data.staffSessions = [];
  data.staffSessions.push(session);
  persist();
  return session;
}

async function getStaffSession(token) {
  return (data.staffSessions || []).find((r) => r.token === token) || null;
}

async function deleteStaffSession(token) {
  const before = (data.staffSessions || []).length;
  data.staffSessions = (data.staffSessions || []).filter((r) => r.token !== token);
  if (data.staffSessions.length === before) return false;
  persist();
  return true;
}

async function pruneStaffSessions(nowIso) {
  const now = String(nowIso || new Date().toISOString());
  const before = (data.staffSessions || []).length;
  data.staffSessions = (data.staffSessions || []).filter((r) => (r.expiresAt || '') > now);
  if (data.staffSessions.length !== before) persist();
}

// ---- venue daily quotas + matchdays -----------------------------------------
// A quota row caps generation of one meal type at one venue on one date.
// Absent row = unlimited. `generated_count` is derived from the vouchers table
// so it always reflects the ground truth.

async function listVenueQuotas(filter) {
  const rows = (data.venueDailyQuotas || []).slice();
  if (filter && filter.date) return rows.filter((r) => r.date === filter.date);
  if (filter && filter.venueId) return rows.filter((r) => r.venueId === filter.venueId);
  return rows;
}

async function getVenueQuota({ venueId, date, mealType }) {
  return (data.venueDailyQuotas || []).find(
    (r) => r.venueId === venueId && r.date === date && r.mealType === mealType
  ) || null;
}

async function upsertVenueQuota({ venueId, date, mealType, allocatedLimit }) {
  if (!data.venueDailyQuotas) data.venueDailyQuotas = [];
  const existing = data.venueDailyQuotas.find(
    (r) => r.venueId === venueId && r.date === date && r.mealType === mealType
  );
  const now = new Date().toISOString();
  if (existing) {
    existing.allocatedLimit = allocatedLimit;
    existing.updatedAt = now;
    persist();
    return existing;
  }
  const row = {
    id: 'VQ-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
    venueId, date, mealType,
    allocatedLimit,
    createdAt: now,
    updatedAt: now,
  };
  data.venueDailyQuotas.push(row);
  persist();
  return row;
}

async function topupVenueQuota({ venueId, date, mealType, amount }) {
  if (!data.venueDailyQuotas) data.venueDailyQuotas = [];
  const existing = data.venueDailyQuotas.find(
    (r) => r.venueId === venueId && r.date === date && r.mealType === mealType
  );
  const now = new Date().toISOString();
  if (existing) {
    existing.allocatedLimit = Math.max(0, (existing.allocatedLimit || 0) + amount);
    existing.updatedAt = now;
    persist();
    return existing;
  }
  const row = {
    id: 'VQ-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
    venueId, date, mealType,
    allocatedLimit: Math.max(0, amount),
    createdAt: now,
    updatedAt: now,
  };
  data.venueDailyQuotas.push(row);
  persist();
  return row;
}

async function deleteVenueQuota(id) {
  const before = (data.venueDailyQuotas || []).length;
  data.venueDailyQuotas = (data.venueDailyQuotas || []).filter((r) => r.id !== id);
  if (data.venueDailyQuotas.length === before) return false;
  persist();
  return true;
}

async function countVouchersFor({ venueId, date, mealType }) {
  const list = data.vouchers || [];
  let n = 0;
  for (const v of list) {
    if (v.locationId === venueId && v.date === date && v.mealType === mealType) n++;
  }
  return n;
}

async function listMatchdays(filter) {
  let rows = (data.venueMatchdays || []).slice();
  if (filter && filter.venueId) rows = rows.filter((r) => r.venueId === filter.venueId);
  if (filter && filter.date) rows = rows.filter((r) => r.date === filter.date);
  return rows;
}

async function hasMatchday({ venueId, date }) {
  return (data.venueMatchdays || []).some((r) => r.venueId === venueId && r.date === date);
}

async function addMatchday({ venueId, date, note }) {
  if (!data.venueMatchdays) data.venueMatchdays = [];
  const existing = data.venueMatchdays.find((r) => r.venueId === venueId && r.date === date);
  if (existing) return existing;
  const row = {
    id: 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
    venueId, date,
    note: String(note || ''),
    createdAt: new Date().toISOString(),
  };
  data.venueMatchdays.push(row);
  persist();
  return row;
}

async function updateMatchday(id, updates) {
  const rows = data.venueMatchdays || [];
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  const next = { ...row };
  if (updates && typeof updates.date === 'string') next.date = updates.date;
  if (updates && typeof updates.note === 'string') next.note = updates.note.slice(0, 140);
  if (next.date !== row.date) {
    const clash = rows.find((r) => r.id !== id && r.venueId === next.venueId && r.date === next.date);
    if (clash) { const err = new Error('A matchday already exists for that stadium on that date.'); err.code = 'DUPLICATE'; throw err; }
  }
  Object.assign(row, next);
  persist();
  return row;
}

async function deleteMatchday(id) {
  const before = (data.venueMatchdays || []).length;
  data.venueMatchdays = (data.venueMatchdays || []).filter((r) => r.id !== id);
  if (data.venueMatchdays.length === before) return false;
  persist();
  return true;
}

// ---- push subscriptions (Web Push) -------------------------------------------

async function listPushSubscriptions() {
  return (data.pushSubscriptions || []).slice();
}

/** Upsert by endpoint — a browser resubscribing (e.g. key rotation) replaces the old row. */
async function savePushSubscription(sub) {
  if (!data.pushSubscriptions) data.pushSubscriptions = [];
  const existing = data.pushSubscriptions.find((s) => s.endpoint === sub.endpoint);
  if (existing) Object.assign(existing, sub);
  else data.pushSubscriptions.push(sub);
  persist();
  return sub;
}

async function deletePushSubscription(endpoint) {
  const before = (data.pushSubscriptions || []).length;
  data.pushSubscriptions = (data.pushSubscriptions || []).filter((s) => s.endpoint !== endpoint);
  if (data.pushSubscriptions.length === before) return false;
  persist();
  return true;
}

module.exports = {
  backend,
  init,
  getMeta,
  listLocations,
  getLocation,
  createLocation,
  updateLocation,
  deleteLocation,
  getUserByEmail,
  createUser,
  listUsers,
  countUsers,
  createVoucher,
  getVoucher,
  findDayVouchers,
  findUserDayVouchers,
  redeemVoucher,
  listVouchers,
  expireStale,
  resetVouchers,
  listNews,
  createNews,
  updateNews,
  deleteNews,
  listPress,
  createPress,
  updatePress,
  deletePress,
  listTransport,
  createTransport,
  updateTransport,
  deleteTransport,
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  listTeams,
  createTeam,
  updateTeam,
  deleteTeam,
  listRooms,
  createRoom,
  updateRoom,
  deleteRoom,
  getSettings,
  saveSettings,
  listTabs,
  createTab,
  updateTab,
  deleteTab,
  addAudit,
  listAudit,
  listPushSubscriptions,
  savePushSubscription,
  deletePushSubscription,
  addVoucherLog,
  listVoucherLogsByAccreditation,
  findActiveVouchersByAccreditation,
  findAcrMealVouchers,
  listStaffAccounts,
  getStaffAccount,
  getStaffAccountByUsername,
  createStaffAccount,
  updateStaffAccount,
  deleteStaffAccount,
  createStaffSession,
  getStaffSession,
  deleteStaffSession,
  pruneStaffSessions,
  listVenueQuotas,
  getVenueQuota,
  upsertVenueQuota,
  topupVenueQuota,
  deleteVenueQuota,
  countVouchersFor,
  listMatchdays,
  hasMatchday,
  addMatchday,
  updateMatchday,
  deleteMatchday,
};
