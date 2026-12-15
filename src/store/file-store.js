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
  // Postgres does this with ON DELETE CASCADE on news_attachments.news_id.
  // Here and on Mongo it has to be explicit, or the stored bytes would outlive
  // the article that was the only reason to keep them.
  data.newsAttachments = (data.newsAttachments || []).filter((r) => r.newsId !== id);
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

/** Defaults for the service-status and timetable columns, so a row written
 *  before those existed still reads like one written after. */
function transportRow(t) {
  return { status: 'ON_TIME', statusNote: '', statusUpdatedAt: null, departures: [], ...t };
}

async function listTransport() {
  return data.transport.map(transportRow);
}

async function createTransport(item) {
  const row = transportRow(item);
  data.transport.push(row);
  persist();
  return row;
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

async function getPushSubscription(endpoint) {
  const row = (data.pushSubscriptions || []).find((s) => s.endpoint === endpoint);
  return row ? { ...row } : null;
}

/**
 * Tie a browser's subscription to a signed-in My Hub client (or untie it with
 * null), for the match-ticket alerts addressed to that client. One browser has
 * one client: the latest to switch alerts on.
 * @returns {Promise<boolean>} false when the browser has no subscription here
 */
/**
 * Replace what this browser follows (routes, teams, sites, matches) for the
 * "starting soon" alerts. The list is validated by the route before it lands.
 * @returns {Promise<boolean>} false when the browser has no subscription here
 */
async function setPushFollows(endpoint, follows) {
  const row = (data.pushSubscriptions || []).find((s) => s.endpoint === endpoint);
  if (!row) return false;
  row.follows = Array.isArray(follows) ? follows : [];
  persist();
  return true;
}

async function linkPushSubscription(endpoint, accreditationNumber) {
  const row = (data.pushSubscriptions || []).find((s) => s.endpoint === endpoint);
  if (!row) return false;
  row.accreditationNumber = accreditationNumber || null;
  persist();
  return true;
}

/**
 * Record that one match-ticket alert has gone out. Insert-if-absent, so each
 * alert (key) is sent at most once, however often the sweep runs.
 * @returns {Promise<boolean>} true when this call recorded it (send it now)
 */
async function claimTicketAlert(key, entry) {
  const log = coll('ticketAlertLog');
  if (log.some((r) => r.key === key)) return false;
  log.push({ ...(entry || {}), key, sentAt: new Date().toISOString() });
  persist();
  return true;
}

async function deletePushSubscription(endpoint) {
  const before = (data.pushSubscriptions || []).length;
  data.pushSubscriptions = (data.pushSubscriptions || []).filter((s) => s.endpoint !== endpoint);
  if (data.pushSubscriptions.length === before) return false;
  // Mirrors ON DELETE CASCADE: a browser that unsubscribes from push leaves no
  // departure alerts behind that could never be delivered.
  data.shuttleDepartureSubscriptions = (data.shuttleDepartureSubscriptions || []).filter(
    (s) => s.pushEndpoint !== endpoint
  );
  persist();
  return true;
}

// =============================================================================
//  Media Hub feature expansion — Client Hub, bookings, VAPPs, training, shuttles
//
//  A JSON file has no constraints, so every uniqueness rule the Postgres schema
//  enforces with a partial unique index is enforced here in application code,
//  throwing the SAME machine-readable codes. Keep the two in step: a rule added
//  to one backend without the other is a silent parity bug.
// =============================================================================

/** Lazily create and return a top-level collection array. */
function coll(name) {
  if (!Array.isArray(data[name])) data[name] = [];
  return data[name];
}

/** Short random id with a domain prefix, matching the VQ-/MD- style above. */
function rid(prefix) {
  return prefix + '-' + Math.random().toString(36).slice(2, 10).toUpperCase();
}

/** Throw a domain error carrying a machine-readable code. */
function fail(code) {
  const e = new Error(code);
  e.code = code;
  throw e;
}

/** 'HH:mm' -> minutes since midnight; null when unparseable. */
function hhmmToMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Profile fields a correction request may target, mapped to the stored property.
 * Server-side whitelist: an approved request can only ever write one of these,
 * so a crafted fieldName can never reach priorityTier or isPhotographer.
 */
const CORRECTABLE_FIELDS = {
  full_name: 'fullName',
  organization: 'organization',
  category: 'category',
  locker_code: 'lockerCode',
  gift_collected: 'giftCollected',
  photo_bib_number: 'photoBibNumber',
};

const VAPP_ACTIVE = ['PENDING', 'APPROVED'];

// ---- client profiles --------------------------------------------------------

async function upsertClientProfile(profile) {
  const p = profile || {};
  const rows = coll('clientProfiles');
  const acr = String(p.accreditationNumber || '').trim();
  const now = new Date().toISOString();
  const next = {
    accreditationNumber: acr,
    email: String(p.email || '').trim().toLowerCase(),
    fullName: p.fullName || '',
    organization: p.organization || '',
    category: p.category || '',
    priorityTier: p.priorityTier == null ? 99 : Number(p.priorityTier),
    isPhotographer: p.isPhotographer === true,
    lockerCode: p.lockerCode || null,
    lockerVenueId: p.lockerVenueId || null,
    giftCollected: p.giftCollected === true,
    giftCollectedAt: p.giftCollectedAt || null,
    photoBibNumber: p.photoBibNumber || null,
    meoSyncedAt: p.meoSyncedAt || now,
    rawMeoPayload: p.rawMeoPayload || {},
    updatedAt: now,
  };
  // Mirrors client_profiles.email UNIQUE on Postgres: one address belongs to
  // one accreditation, which is what lets email serve as half of a client's
  // login credential. A sync trying to move an address to a second
  // accreditation gets a structured conflict naming both sides.
  const clash = rows.find((r) => r.email === next.email && r.accreditationNumber !== acr);
  if (clash) {
    const e = new Error('EMAIL_CONFLICT');
    e.code = 'EMAIL_CONFLICT';
    e.conflict = {
      field: 'email',
      email: next.email,
      attemptedAccreditationNumber: acr,
      heldByAccreditationNumber: clash.accreditationNumber,
    };
    throw e;
  }

  const idx = rows.findIndex((r) => r.accreditationNumber === acr);
  if (idx >= 0) {
    rows[idx] = { ...rows[idx], ...next };
    persist();
    return rows[idx];
  }
  rows.push(next);
  persist();
  return next;
}

async function getClientProfileByEmail(email) {
  const needle = String(email || '').trim().toLowerCase();
  return coll('clientProfiles').find((r) => r.email === needle) || null;
}

async function getClientProfileByAcr(accreditationNumber) {
  const needle = String(accreditationNumber || '').trim();
  return coll('clientProfiles').find((r) => r.accreditationNumber === needle) || null;
}

// ---- profile correction requests -------------------------------------------

// ---- news document attachments ---------------------------------------------

// The data file is JSON, so bytes are held base64-encoded and decoded on read.
// Callers see a Buffer either way, which is what keeps the three backends
// interchangeable to the routes above.

function attachmentMeta(r) {
  if (!r) return null;
  return {
    id: r.id,
    newsId: r.newsId,
    name: r.name || '',
    mimeType: r.mimeType,
    byteSize: Number(r.byteSize || 0),
    sha256: r.sha256 || '',
    createdAt: r.createdAt,
  };
}

async function putNewsAttachment(a) {
  const att = a || {};
  // Mirrors the FK to news(id) on Postgres.
  if (!coll('news').some((n) => n.id === att.newsId)) fail('NEWS_NOT_FOUND');
  if (!data.newsAttachments) data.newsAttachments = [];
  const content = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content || '');
  const row = {
    id: att.id || rid('ATT'),
    newsId: att.newsId,
    name: att.name || '',
    mimeType: att.mimeType,
    byteSize: Number(att.byteSize || content.length),
    sha256: att.sha256 || '',
    contentBase64: content.toString('base64'),
    createdAt: new Date().toISOString(),
  };
  data.newsAttachments.push(row);
  persist();
  return attachmentMeta(row);
}

async function getNewsAttachment(id) {
  const row = (data.newsAttachments || []).find((r) => r.id === id);
  if (!row) return null;
  return { ...attachmentMeta(row), content: Buffer.from(row.contentBase64 || '', 'base64') };
}

async function listNewsAttachments(newsId) {
  return (data.newsAttachments || [])
    .filter((r) => r.newsId === newsId)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.name).localeCompare(String(b.name)))
    .map(attachmentMeta);
}

async function deleteNewsAttachment(id) {
  const before = (data.newsAttachments || []).length;
  data.newsAttachments = (data.newsAttachments || []).filter((r) => r.id !== id);
  if (data.newsAttachments.length === before) return false;
  persist();
  return true;
}

async function deleteNewsAttachmentsForNews(newsId) {
  const before = (data.newsAttachments || []).length;
  data.newsAttachments = (data.newsAttachments || []).filter((r) => r.newsId !== newsId);
  const removed = before - data.newsAttachments.length;
  if (removed) persist();
  return removed;
}

// ---- shuttle route status ---------------------------------------------------

async function setTransportStatus(id, patch) {
  const p = patch || {};
  const row = coll('transport').find((r) => r.id === id);
  if (!row) return null;
  row.status = p.status;
  row.statusNote = p.statusNote || '';
  row.statusUpdatedAt = new Date().toISOString();
  persist();
  return row;
}

// ---- client sessions --------------------------------------------------------

async function createClientSession(session) {
  if (!data.clientSessions) data.clientSessions = [];
  data.clientSessions.push({
    ...session,
    email: String(session.email || '').trim().toLowerCase(),
  });
  persist();
  return session;
}

async function getClientSession(token) {
  return (data.clientSessions || []).find((r) => r.token === token) || null;
}

async function deleteClientSession(token) {
  const before = (data.clientSessions || []).length;
  data.clientSessions = (data.clientSessions || []).filter((r) => r.token !== token);
  if (data.clientSessions.length === before) return false;
  persist();
  return true;
}

async function pruneClientSessions(nowIso) {
  const now = String(nowIso || new Date().toISOString());
  const before = (data.clientSessions || []).length;
  data.clientSessions = (data.clientSessions || []).filter((r) => (r.expiresAt || '') > now);
  if (data.clientSessions.length !== before) persist();
}

// ---- client credentials (Client Hub passwords) -----------------------------
// Kept apart from clientProfiles, which a MEO sync rewrites whole.

async function getClientCredential(accreditationNumber) {
  const acr = String(accreditationNumber || '').trim();
  return (data.clientCredentials || []).find((r) => r.accreditationNumber === acr) || null;
}

async function setClientCredential(c) {
  if (!data.clientCredentials) data.clientCredentials = [];
  const row = {
    accreditationNumber: String(c.accreditationNumber || '').trim(),
    passwordHash: c.passwordHash,
    passwordSalt: c.passwordSalt,
    updatedAt: c.updatedAt || new Date().toISOString(),
  };
  data.clientCredentials = data.clientCredentials.filter((r) => r.accreditationNumber !== row.accreditationNumber);
  data.clientCredentials.push(row);
  persist();
  return row;
}

async function deleteClientCredential(accreditationNumber) {
  const acr = String(accreditationNumber || '').trim();
  const before = (data.clientCredentials || []).length;
  data.clientCredentials = (data.clientCredentials || []).filter((r) => r.accreditationNumber !== acr);
  if (data.clientCredentials.length === before) return false;
  persist();
  return true;
}

async function deleteClientSessionsByAcr(accreditationNumber) {
  const acr = String(accreditationNumber || '').trim();
  const before = (data.clientSessions || []).length;
  data.clientSessions = (data.clientSessions || []).filter((r) => r.accreditationNumber !== acr);
  const removed = before - data.clientSessions.length;
  if (removed) persist();
  return removed;
}

async function createProfileCorrectionRequest(request) {
  const r = request || {};
  const rows = coll('profileCorrectionRequests');
  const acr = String(r.accreditationNumber || '').trim();
  const field = String(r.fieldName || '');

  // Mirrors uq_pending_correction_per_field.
  const open = rows.some(
    (x) => x.accreditationNumber === acr && x.fieldName === field && x.status === 'PENDING'
  );
  if (open) fail('CORRECTION_ALREADY_PENDING');

  const row = {
    id: r.id || rid('CPR'),
    accreditationNumber: acr,
    email: String(r.email || '').trim().toLowerCase(),
    fieldName: field,
    currentValue: r.currentValue == null ? null : String(r.currentValue),
    requestedValue: String(r.requestedValue == null ? '' : r.requestedValue),
    reason: r.reason || '',
    submittedByRole: r.submittedByRole || 'client',
    submittedByActor: r.submittedByActor || '',
    status: 'PENDING',
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: new Date().toISOString(),
  };
  rows.push(row);
  persist();
  return row;
}

async function listProfileCorrectionRequests(filter) {
  filter = filter || {};
  return coll('profileCorrectionRequests')
    .filter((r) => (filter.status ? r.status === filter.status : true))
    .filter((r) =>
      filter.accreditationNumber ? r.accreditationNumber === filter.accreditationNumber : true
    )
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/**
 * Approve or reject a correction request. On APPROVED the whitelisted profile
 * field is written in the same persist() as the status flip, so the two can
 * never diverge. Returns null when the id doesn't exist or is no longer PENDING.
 */
async function decideProfileCorrectionRequest(id, { status, reviewedBy, reviewNote }) {
  const next = String(status || '').toUpperCase();
  if (next !== 'APPROVED' && next !== 'REJECTED') fail('INVALID_STATUS');

  const row = coll('profileCorrectionRequests').find((r) => r.id === id && r.status === 'PENDING');
  if (!row) return null;

  if (next === 'APPROVED') {
    const prop = CORRECTABLE_FIELDS[row.fieldName];
    if (!prop) fail('INVALID_FIELD');
    const profile = coll('clientProfiles').find(
      (p) => p.accreditationNumber === row.accreditationNumber
    );
    if (profile) {
      if (prop === 'giftCollected') {
        const truthy = /^(true|1|yes|y)$/i.test(String(row.requestedValue || '').trim());
        profile.giftCollected = truthy;
        profile.giftCollectedAt = truthy ? new Date().toISOString() : null;
      } else {
        profile[prop] = row.requestedValue;
      }
      profile.updatedAt = new Date().toISOString();
    }
  }

  row.status = next;
  row.reviewedBy = reviewedBy || null;
  row.reviewedAt = new Date().toISOString();
  row.reviewNote = reviewNote || null;
  persist();
  return row;
}

// ---- matches ----------------------------------------------------------------

async function listMatches(filter) {
  filter = filter || {};
  return coll('matches')
    .filter((m) => (filter.date ? m.matchDate === filter.date : true))
    .filter((m) => (filter.venueId ? m.venueId === filter.venueId : true))
    .slice()
    .sort(
      (a, b) =>
        String(a.matchDate).localeCompare(String(b.matchDate)) ||
        String(a.kickoffAt || '').localeCompare(String(b.kickoffAt || '')) ||
        String(a.matchCode).localeCompare(String(b.matchCode))
    );
}

async function getMatchById(id) {
  return coll('matches').find((m) => m.id === id) || null;
}

async function upsertMatch(match) {
  const m = match || {};
  const rows = coll('matches');
  const now = new Date().toISOString();
  const existing = m.id ? rows.find((r) => r.id === m.id) : null;
  // Mirrors matches.match_code UNIQUE on the other two backends.
  if (m.matchCode != null && rows.some((r) => r.matchCode === m.matchCode && r !== existing)) {
    fail('MATCH_CODE_TAKEN');
  }
  if (existing) {
    Object.assign(existing, {
      matchCode: m.matchCode == null ? existing.matchCode : m.matchCode,
      homeTeam: m.homeTeam == null ? existing.homeTeam : m.homeTeam,
      awayTeam: m.awayTeam == null ? existing.awayTeam : m.awayTeam,
      venueId: m.venueId == null ? existing.venueId : m.venueId,
      matchDate: m.matchDate == null ? existing.matchDate : m.matchDate,
      kickoffAt: m.kickoffAt === undefined ? existing.kickoffAt : m.kickoffAt || null,
      bookingStatus: m.bookingStatus == null ? existing.bookingStatus : m.bookingStatus,
      updatedAt: now,
    });
    persist();
    return existing;
  }
  const row = {
    id: m.id || rid('MT'),
    matchCode: m.matchCode,
    homeTeam: m.homeTeam || '',
    awayTeam: m.awayTeam || '',
    venueId: m.venueId,
    matchDate: m.matchDate,
    kickoffAt: m.kickoffAt || null,
    bookingStatus: m.bookingStatus || 'OPEN',
    createdAt: now,
    updatedAt: now,
  };
  rows.push(row);
  persist();
  return row;
}

// ---- tribune / PPP inventory ------------------------------------------------

async function listInventoryByMatch(matchId, inventoryType) {
  return coll('seatingPppInventory')
    .filter((s) => s.matchId === matchId)
    .filter((s) => (inventoryType ? s.inventoryType === inventoryType : true))
    .slice()
    .sort(
      (a, b) =>
        String(a.inventoryType).localeCompare(String(b.inventoryType)) ||
        String(a.sectionOrZone).localeCompare(String(b.sectionOrZone)) ||
        String(a.positionCode).localeCompare(String(b.positionCode))
    );
}

async function getInventorySpotById(id) {
  return coll('seatingPppInventory').find((s) => s.id === id) || null;
}

async function upsertInventorySpot(spot) {
  const s = spot || {};
  const rows = coll('seatingPppInventory');
  const existing = s.id ? rows.find((r) => r.id === s.id) : null;
  const shape = {
    matchId: s.matchId,
    venueId: s.venueId,
    inventoryType: s.inventoryType,
    sectionOrZone: s.sectionOrZone || '',
    positionCode: s.positionCode,
    allowedCategories: Array.isArray(s.allowedCategories) ? s.allowedCategories : [],
    minPriorityTier: s.minPriorityTier == null ? 99 : Number(s.minPriorityTier),
    capacity: s.capacity == null ? 1 : Number(s.capacity),
    status: s.status || 'OPEN',
  };
  // Mirrors uq_inventory_spot: one spot per (match, inventory type, position).
  const clash = rows.find(
    (r) =>
      r !== existing &&
      r.matchId === shape.matchId &&
      r.inventoryType === shape.inventoryType &&
      r.positionCode === shape.positionCode
  );
  if (clash) fail('SPOT_EXISTS');
  if (existing) {
    Object.assign(existing, shape);
    persist();
    return existing;
  }
  const row = { id: s.id || rid('INV'), ...shape };
  rows.push(row);
  persist();
  return row;
}

// ---- tribune / PPP bookings -------------------------------------------------

/**
 * Create a CONFIRMED booking, enforcing both partial unique indexes from the
 * Postgres schema plus the capacity ceiling that an index can't express.
 */
async function createSeatingPppBooking(booking) {
  const b = booking || {};
  const rows = coll('seatingPppBookings');

  // Mirrors uq_confirmed_acr_match_type.
  const sameType = rows.some(
    (r) =>
      r.status === 'CONFIRMED' &&
      r.matchId === b.matchId &&
      r.accreditationNumber === b.accreditationNumber &&
      r.inventoryType === b.inventoryType
  );
  if (sameType) fail('ALREADY_BOOKED');

  // Mirrors uq_confirmed_inventory_slot: the lowest free slot of the spot.
  const spot = coll('seatingPppInventory').find((s) => s.id === b.inventoryId);
  const capacity = Math.max(1, Number((spot && spot.capacity) || 1));
  const taken = new Set(
    rows
      .filter((r) => r.status === 'CONFIRMED' && r.inventoryId === b.inventoryId)
      .map((r) => Number(r.slotIndex || 0))
  );
  let slotIndex = -1;
  for (let i = 0; i < capacity; i += 1) {
    if (!taken.has(i)) {
      slotIndex = i;
      break;
    }
  }
  if (slotIndex < 0) fail('SPOT_FULL');

  const now = new Date().toISOString();
  const row = {
    id: b.id || rid('BKG'),
    matchId: b.matchId,
    inventoryId: b.inventoryId,
    inventoryType: b.inventoryType,
    accreditationNumber: b.accreditationNumber,
    email: String(b.email || '').trim().toLowerCase(),
    categorySnapshot: b.categorySnapshot || '',
    prioritySnapshot: b.prioritySnapshot == null ? 99 : Number(b.prioritySnapshot),
    slotIndex,
    status: 'CONFIRMED',
    createdAt: now,
    updatedAt: now,
  };
  rows.push(row);
  persist();
  return row;
}

/** Cancel own booking. Scoped by accreditation so a client can't cancel another's. */
async function cancelSeatingPppBooking(id, accreditationNumber) {
  const row = coll('seatingPppBookings').find(
    (r) => r.id === id && r.accreditationNumber === accreditationNumber && r.status === 'CONFIRMED'
  );
  if (!row) return null;
  row.status = 'CANCELLED';
  row.updatedAt = new Date().toISOString();
  persist();
  return row;
}

async function listBookingsForClient(accreditationNumber) {
  return coll('seatingPppBookings')
    .filter((r) => r.accreditationNumber === accreditationNumber)
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function listAllBookings(filter) {
  filter = filter || {};
  return coll('seatingPppBookings')
    .filter((r) => (filter.matchId ? r.matchId === filter.matchId : true))
    .filter((r) => (filter.inventoryType ? r.inventoryType === filter.inventoryType : true))
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Confirmed bookings held against one inventory spot — the capacity check. */
async function countConfirmedBookingsForSpot(inventoryId) {
  return coll('seatingPppBookings').filter(
    (r) => r.inventoryId === inventoryId && r.status === 'CONFIRMED'
  ).length;
}

// ---- match VAPPs ------------------------------------------------------------

async function createVappRequest(request) {
  const r = request || {};
  const rows = coll('vappRequests');

  // Mirrors uq_active_vapp_per_match.
  const active = rows.some(
    (x) =>
      x.matchId === r.matchId &&
      x.accreditationNumber === r.accreditationNumber &&
      VAPP_ACTIVE.includes(x.status)
  );
  if (active) fail('VAPP_ALREADY_ACTIVE');

  const now = new Date().toISOString();
  const row = {
    id: r.id || rid('VAPP'),
    matchId: r.matchId,
    venueId: r.venueId,
    accreditationNumber: r.accreditationNumber,
    email: String(r.email || '').trim().toLowerCase(),
    categorySnapshot: r.categorySnapshot || '',
    prioritySnapshot: r.prioritySnapshot == null ? 99 : Number(r.prioritySnapshot),
    parkingZoneCode: r.parkingZoneCode,
    vehiclePlate: r.vehiclePlate || null,
    notes: r.notes || '',
    status: 'PENDING',
    reviewedBy: null,
    reviewedAt: null,
    decisionNote: null,
    createdAt: now,
    updatedAt: now,
  };
  rows.push(row);
  persist();
  return row;
}

async function cancelVappRequest(id, accreditationNumber) {
  const row = coll('vappRequests').find(
    (r) => r.id === id && r.accreditationNumber === accreditationNumber && r.status === 'PENDING'
  );
  if (!row) return null;
  row.status = 'CANCELLED';
  row.updatedAt = new Date().toISOString();
  persist();
  return row;
}

async function listVappsForClient(accreditationNumber) {
  return coll('vappRequests')
    .filter((r) => r.accreditationNumber === accreditationNumber)
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function listAllVapps(filter) {
  filter = filter || {};
  return coll('vappRequests')
    .filter((r) => (filter.matchId ? r.matchId === filter.matchId : true))
    .filter((r) => (filter.status ? r.status === filter.status : true))
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function decideVappRequest(id, { status, reviewedBy, decisionNote }) {
  const next = String(status || '').toUpperCase();
  if (next !== 'APPROVED' && next !== 'REJECTED') fail('INVALID_STATUS');

  const rows = coll('vappRequests');
  const row = rows.find((r) => r.id === id && r.status === 'PENDING');
  if (!row) return null;

  // Approving must not create a second active VAPP for the same client+match.
  if (next === 'APPROVED') {
    const clash = rows.some(
      (x) =>
        x.id !== row.id &&
        x.matchId === row.matchId &&
        x.accreditationNumber === row.accreditationNumber &&
        VAPP_ACTIVE.includes(x.status)
    );
    if (clash) fail('VAPP_ALREADY_ACTIVE');
  }

  row.status = next;
  row.reviewedBy = reviewedBy || null;
  row.reviewedAt = new Date().toISOString();
  row.decisionNote = decisionNote || null;
  row.updatedAt = new Date().toISOString();
  persist();
  return row;
}

async function upsertVappQuota(quota) {
  const v = quota || {};
  const rows = coll('vappMatchQuotas');
  const cat = v.category || '';
  const now = new Date().toISOString();
  const existing = rows.find(
    (r) =>
      r.matchId === v.matchId &&
      r.venueId === v.venueId &&
      r.parkingZoneCode === v.parkingZoneCode &&
      (r.category || '') === cat
  );
  if (existing) {
    existing.allocatedLimit = Math.max(0, Number(v.allocatedLimit || 0));
    existing.updatedAt = now;
    persist();
    return existing;
  }
  const row = {
    id: v.id || rid('VQT'),
    matchId: v.matchId,
    venueId: v.venueId,
    parkingZoneCode: v.parkingZoneCode,
    category: cat,
    allocatedLimit: Math.max(0, Number(v.allocatedLimit || 0)),
    createdAt: now,
    updatedAt: now,
  };
  rows.push(row);
  persist();
  return row;
}

/**
 * Resolve the applicable quota and its live usage for a match/venue/zone.
 * A category-specific row wins over the zone-wide row (category ''). Usage is
 * counted from vappRequests (PENDING + APPROVED) so it can never drift.
 *
 * @returns {{limit: number|null, used: number, remaining: number|null, scope: string}}
 */
async function getVappQuotaAndUsage(matchId, venueId, parkingZoneCode, category) {
  const cat = category || '';
  const candidates = coll('vappMatchQuotas').filter(
    (r) =>
      r.matchId === matchId &&
      r.venueId === venueId &&
      r.parkingZoneCode === parkingZoneCode &&
      ((r.category || '') === cat || (r.category || '') === '')
  );
  const quota =
    candidates.find((r) => (r.category || '') === cat && cat !== '') ||
    candidates.find((r) => (r.category || '') === '') ||
    null;

  const scoped = !!(quota && (quota.category || '') !== '');
  const used = coll('vappRequests').filter(
    (r) =>
      r.matchId === matchId &&
      r.venueId === venueId &&
      r.parkingZoneCode === parkingZoneCode &&
      VAPP_ACTIVE.includes(r.status) &&
      (scoped ? r.categorySnapshot === quota.category : true)
  ).length;

  const limit = quota ? quota.allocatedLimit : null;
  return {
    limit,
    used,
    remaining: limit == null ? null : Math.max(0, limit - used),
    scope: quota ? (scoped ? 'CATEGORY' : 'ZONE') : 'UNLIMITED',
  };
}

// ---- training sites schedule -----------------------------------------------

async function listTrainingSessions(filter) {
  filter = filter || {};
  return coll('trainingSessions')
    .filter((s) => (filter.date ? s.date === filter.date : true))
    .filter((s) => (filter.locationId ? s.locationId === filter.locationId : true))
    .filter((s) => (filter.team ? s.teamName === filter.team : true))
    .slice()
    .sort(
      (a, b) =>
        String(a.date).localeCompare(String(b.date)) ||
        String(a.startTime).localeCompare(String(b.startTime)) ||
        String(a.teamName).localeCompare(String(b.teamName))
    );
}

async function createTrainingSession(session) {
  const s = session || {};
  const now = new Date().toISOString();
  const row = {
    id: s.id || rid('TRS'),
    date: s.date,
    startTime: s.startTime || '',
    endTime: s.endTime || '',
    teamName: s.teamName || '',
    locationId: s.locationId,
    accessType: s.accessType || 'FIRST_15_MIN',
    notes: s.notes || '',
    translations: s.translations || {},
    status: s.status || 'SCHEDULED',
    createdAt: now,
    updatedAt: now,
  };
  coll('trainingSessions').push(row);
  persist();
  return row;
}

async function updateTrainingSession(id, patch) {
  const p = patch || {};
  const row = coll('trainingSessions').find((s) => s.id === id);
  if (!row) return null;
  for (const key of [
    'date',
    'startTime',
    'endTime',
    'teamName',
    'locationId',
    'accessType',
    'notes',
    'status',
    'translations',
  ]) {
    if (p[key] !== undefined) row[key] = p[key];
  }
  row.updatedAt = new Date().toISOString();
  persist();
  return row;
}

async function deleteTrainingSession(id) {
  const rows = coll('trainingSessions');
  const idx = rows.findIndex((s) => s.id === id);
  if (idx === -1) return false;
  rows.splice(idx, 1);
  persist();
  return true;
}

// ---- shuttle departure push subscriptions ----------------------------------

async function upsertDepartureSubscription(sub) {
  const s = sub || {};
  const rows = coll('shuttleDepartureSubscriptions');
  // Mirrors the FK to push_subscriptions(endpoint) on Postgres: a departure can
  // only be tracked for a browser that has registered for push.
  if (!(data.pushSubscriptions || []).some((x) => x.endpoint === s.pushEndpoint)) {
    fail('UNKNOWN_PUSH_ENDPOINT');
  }
  const existing = rows.find(
    (r) =>
      r.pushEndpoint === s.pushEndpoint &&
      r.date === s.date &&
      r.routeId === s.routeId &&
      r.departureId === s.departureId
  );
  if (existing) {
    existing.departureTime = s.departureTime;
    existing.leadMinutes = s.leadMinutes == null ? 15 : Number(s.leadMinutes);
    existing.accreditationNumber = s.accreditationNumber || null;
    // Re-tracking clears the sent marker so the alert can fire again.
    existing.notifiedLeadAt = null;
    persist();
    return existing;
  }
  const row = {
    id: s.id || rid('DSUB'),
    pushEndpoint: s.pushEndpoint,
    accreditationNumber: s.accreditationNumber || null,
    date: s.date,
    routeId: s.routeId,
    departureId: s.departureId,
    departureTime: s.departureTime,
    leadMinutes: s.leadMinutes == null ? 15 : Number(s.leadMinutes),
    notifiedLeadAt: null,
    lastNotifiedStatus: null,
    createdAt: new Date().toISOString(),
  };
  rows.push(row);
  persist();
  return row;
}

/** Untrack. Scoped by endpoint so one browser can't delete another's tracking. */
async function deleteDepartureSubscription(id, pushEndpoint) {
  const rows = coll('shuttleDepartureSubscriptions');
  const idx = rows.findIndex((r) => r.id === id && r.pushEndpoint === pushEndpoint);
  if (idx === -1) return false;
  rows.splice(idx, 1);
  persist();
  return true;
}

async function listDepartureSubscriptionsByEndpoint(pushEndpoint, date) {
  return coll('shuttleDepartureSubscriptions')
    .filter((r) => r.pushEndpoint === pushEndpoint)
    .filter((r) => (date ? r.date === date : true))
    .slice()
    .sort(
      (a, b) =>
        String(a.date).localeCompare(String(b.date)) ||
        String(a.departureTime).localeCompare(String(b.departureTime))
    );
}

async function listSubscriptionsForRoute(routeId, date, departureId) {
  return coll('shuttleDepartureSubscriptions')
    .filter((r) => r.routeId === routeId && r.date === date)
    .filter((r) => (departureId ? r.departureId === departureId : true))
    .slice()
    .sort((a, b) => String(a.departureTime).localeCompare(String(b.departureTime)));
}

/**
 * Subscriptions whose departure is within leadMinutes of `currentHhmm` and
 * whose pre-departure alert has not been sent yet. Departures already in the
 * past are excluded, so a restart never fires a burst of stale alerts.
 */
async function listDueDepartureSubscriptions(date, currentHhmm) {
  const nowMin = hhmmToMinutes(currentHhmm);
  if (nowMin == null) return [];
  return coll('shuttleDepartureSubscriptions')
    .filter((r) => r.date === date && !r.notifiedLeadAt)
    .filter((r) => {
      const dep = hhmmToMinutes(r.departureTime);
      if (dep == null) return false;
      const delta = dep - nowMin;
      return delta >= 0 && delta <= (r.leadMinutes == null ? 15 : Number(r.leadMinutes));
    })
    .slice()
    .sort((a, b) => String(a.departureTime).localeCompare(String(b.departureTime)));
}

async function markDepartureSubscriptionNotified(id, patch) {
  const p = patch || {};
  const row = coll('shuttleDepartureSubscriptions').find((r) => r.id === id);
  if (!row) return null;
  if (p.notifiedLeadAt !== undefined) {
    row.notifiedLeadAt = p.notifiedLeadAt || new Date().toISOString();
  }
  if (p.lastNotifiedStatus !== undefined) {
    row.lastNotifiedStatus = p.lastNotifiedStatus || null;
  }
  persist();
  return row;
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
  putNewsAttachment,
  getNewsAttachment,
  listNewsAttachments,
  deleteNewsAttachment,
  deleteNewsAttachmentsForNews,
  setTransportStatus,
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
  getPushSubscription,
  linkPushSubscription,
  setPushFollows,
  claimTicketAlert,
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
  upsertClientProfile,
  getClientProfileByEmail,
  getClientProfileByAcr,
  createClientSession,
  getClientSession,
  deleteClientSession,
  pruneClientSessions,
  getClientCredential,
  setClientCredential,
  deleteClientCredential,
  deleteClientSessionsByAcr,
  createProfileCorrectionRequest,
  listProfileCorrectionRequests,
  decideProfileCorrectionRequest,
  listMatches,
  getMatchById,
  upsertMatch,
  listInventoryByMatch,
  getInventorySpotById,
  upsertInventorySpot,
  createSeatingPppBooking,
  cancelSeatingPppBooking,
  listBookingsForClient,
  listAllBookings,
  countConfirmedBookingsForSpot,
  createVappRequest,
  cancelVappRequest,
  listVappsForClient,
  listAllVapps,
  decideVappRequest,
  upsertVappQuota,
  getVappQuotaAndUsage,
  listTrainingSessions,
  createTrainingSession,
  updateTrainingSession,
  deleteTrainingSession,
  upsertDepartureSubscription,
  deleteDepartureSubscription,
  listDepartureSubscriptionsByEndpoint,
  listSubscriptionsForRoute,
  listDueDepartureSubscriptions,
  markDepartureSubscriptionNotified,
};
