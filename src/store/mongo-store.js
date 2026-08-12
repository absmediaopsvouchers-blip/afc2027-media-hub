'use strict';

/**
 * MongoDB store (used when DATABASE_URL is a mongodb:// / mongodb+srv:// string).
 *
 * Works with MongoDB Atlas (free tier) and any standard MongoDB. The `mongoose`
 * driver is required LAZILY so the file/Postgres backends never need it.
 * On first connect it seeds the reference data if the database is empty.
 *
 * The daily voucher limit is enforced by a compound UNIQUE index on
 * (email, locationId, date, mealType).
 *
 * All timestamps are stored as ISO strings and the application `id` is a plain
 * indexed field, so documents map 1:1 to the shape used by the other backends.
 */

const { getSeedData, ASIAN_CUP_2027_STADIUMS, matchdaysForVenueName, codeForVenueName } = require('../seed');

const backend = 'mongodb';
let mongoose = null;
let models = null;

function strip(doc) {
  if (!doc) return null;
  const { _id, __v, ...rest } = doc;
  return rest;
}

async function init() {
  try {
    mongoose = require('mongoose');
  } catch (e) {
    throw new Error(
      "DATABASE_URL points to MongoDB but the 'mongoose' package is not installed. " +
        "Run `npm install mongoose` (it is listed in optionalDependencies)."
    );
  }

  mongoose.set('strictQuery', true);
  await mongoose.connect(process.env.DATABASE_URL);

  const { Schema } = mongoose;
  const opts = { versionKey: false };

  const Meta = model('Meta', new Schema({ key: { type: String, unique: true }, event: String, city: String, subtitle: String }, opts));
  const Location = model('Location', new Schema({ id: { type: String, unique: true }, name: String, type: String, zone: String, window: String, code: String }, opts));
  const User = model('User', new Schema({ email: { type: String, unique: true }, accreditationNumber: String, createdAt: String }, opts));

  const voucherSchema = new Schema({
    id: { type: String, unique: true },
    email: String,
    accreditationNumber: String,
    locationId: String,
    locationName: String,
    locationType: String,
    mealType: String,
    date: String,
    status: String,
    issuedAt: String,
    redeemedAt: { type: String, default: null },
  }, opts);
  voucherSchema.index({ email: 1, locationId: 1, date: 1, mealType: 1 }, { unique: true });
  const Voucher = model('Voucher', voucherSchema);

  const News = model('News', new Schema({ id: { type: String, unique: true }, title: String, body: String, category: String, pinned: Boolean, timestamp: String, attachments: { type: Array, default: [] }, translations: { type: Object, default: {} } }, opts));
  const Press = model('Press', new Schema({ id: { type: String, unique: true }, date: String, time: String, team: String, room: String, status: String, note: String, languages: { type: Array, default: [] }, translations: { type: Object, default: {} } }, opts));
  const Transport = model('Transport', new Schema({ id: { type: String, unique: true }, route: String, type: String, from: String, to: String, frequency: String, firstDeparture: String, lastDeparture: String, duration: String, notes: String, translations: { type: Object, default: {} } }, opts));
  const Category = model('Category', new Schema({ id: { type: String, unique: true }, name: String, color: String }, opts));
  const Team = model('Team', new Schema({ id: { type: String, unique: true }, name: String }, opts));
  const Room = model('Room', new Schema({ id: { type: String, unique: true }, name: String }, opts));
  const Settings = model('Settings', new Schema({ key: { type: String, unique: true }, data: { type: Object, default: {} } }, opts));
  const Tab = model('Tab', new Schema({ id: { type: String, unique: true }, title: String, route: String, content_type: String, content: String, order: Number, permissions: String, iconName: { type: String, default: '' } }, opts));
  const Audit = model('Audit', new Schema({ id: { type: String, unique: true }, action: String, detail: String, actor: String, at: String }, opts));
  const PushSubscription = model('PushSubscription', new Schema({
    endpoint: { type: String, unique: true },
    keys: { p256dh: String, auth: String },
    createdAt: String,
  }, opts));
  const voucherLogSchema = new Schema({
    id: { type: String, unique: true },
    accreditationNumber: String,
    voucherId: String,
    action: String,
    shiftWindow: String,
    location: String,
    scannedBy: String,
    timestamp: String,
  }, opts);
  voucherLogSchema.index({ accreditationNumber: 1, timestamp: -1 });
  const VoucherLog = model('VoucherLog', voucherLogSchema);

  const StaffAccount = model('StaffAccount', new Schema({
    id: { type: String, unique: true },
    username: { type: String, unique: true },
    passwordHash: String,
    passwordSalt: String,
    role: String,
    venueId: String,
    venueName: String,
    active: { type: Boolean, default: true },
    createdAt: String,
    updatedAt: String,
  }, opts));
  const StaffSession = model('StaffSession', new Schema({
    token: { type: String, unique: true },
    staffId: { type: String, index: true },
    createdAt: String,
    expiresAt: String,
  }, opts));

  const venueQuotaSchema = new Schema({
    id: { type: String, unique: true },
    venueId: String, date: String, mealType: String,
    allocatedLimit: { type: Number, default: 0 },
    createdAt: String, updatedAt: String,
  }, opts);
  venueQuotaSchema.index({ venueId: 1, date: 1, mealType: 1 }, { unique: true });
  const VenueQuota = model('VenueQuota', venueQuotaSchema);

  const matchdaySchema = new Schema({
    id: { type: String, unique: true },
    venueId: String, date: String, note: String, createdAt: String,
  }, opts);
  matchdaySchema.index({ venueId: 1, date: 1 }, { unique: true });
  const Matchday = model('Matchday', matchdaySchema);

  models = { Meta, Location, User, Voucher, News, Press, Transport, Category, Team, Room, Settings, Tab, Audit, PushSubscription, VoucherLog, StaffAccount, StaffSession, VenueQuota, Matchday };

  // Ensure indexes (incl. the unique voucher constraint) are built.
  await Promise.all(Object.values(models).map((m) => m.init()));
  await seedIfEmpty();
  await seedCategoriesIfEmpty();
  await seedTeamsIfEmpty();
  await seedRoomsIfEmpty();
  await seedAsianCupDefaults();
}

// Idempotent enrichment run on every boot. Mirrors the Postgres/file seeders:
// adds any AFC Asian Cup 2027 stadium not already present (keyword-matched
// against existing names) and inserts any missing matchdays.
async function seedAsianCupDefaults() {
  const locs = await models.Location.find().lean();
  // Keyword match scoped to Stadium rows only — see pg-store note.
  const stadiumNames = locs.filter((r) => r.type === 'Stadium').map((r) => String(r.name || '').toLowerCase());
  const existingIds = new Set(locs.map((r) => r.id));

  for (const s of ASIAN_CUP_2027_STADIUMS) {
    if (existingIds.has(s.id)) continue;
    if (stadiumNames.some((n) => s.keywords.some((k) => n.includes(k)))) continue;
    await models.Location.create({ id: s.id, name: s.name, type: 'Stadium', zone: `${s.city} — Stadium`, window: 'Match windows', code: s.code });
  }

  // Backfill missing 3-letter code on any location we can resolve by name.
  // First match wins — subsequent keyword collisions are ignored so we never
  // silently assign the same code to two venues.
  const already = await models.Location.find({ code: { $regex: /^[A-Z]{3}$/ } }).lean();
  const usedCodes = new Set(already.map((r) => String(r.code || '').toUpperCase()));
  const needCodes = await models.Location.find({ $or: [{ code: { $exists: false } }, { code: '' }, { code: null }] }).lean();
  for (const loc of needCodes) {
    const code = codeForVenueName(loc.name);
    if (!code || usedCodes.has(code)) continue;
    await models.Location.updateOne({ id: loc.id }, { $set: { code } });
    usedCodes.add(code);
  }

  const stadiums = await models.Location.find({ type: 'Stadium' }).lean();
  for (const loc of stadiums) {
    const dates = matchdaysForVenueName(loc.name);
    for (const date of dates) {
      const id = 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      try {
        await models.Matchday.updateOne(
          { venueId: loc.id, date },
          { $setOnInsert: { id, venueId: loc.id, date, note: 'AFC Asian Cup 2027', createdAt: new Date().toISOString() } },
          { upsert: true }
        );
      } catch (e) { /* duplicate under race — safe to skip */ }
    }
  }
}

/** Reuse an already-compiled model if init() runs more than once. */
function model(name, schema) {
  return mongoose.models[name] || mongoose.model(name, schema);
}

async function seedIfEmpty() {
  const count = await models.Location.countDocuments();
  if (count > 0) return;

  const seed = getSeedData();
  console.log('[store:mongodb] Empty database — seeding reference data.');

  await models.Meta.updateOne({ key: 'meta' }, { $set: { key: 'meta', ...seed.meta } }, { upsert: true });
  if (seed.locations.length) await models.Location.insertMany(seed.locations);
  if (seed.users.length) await models.User.insertMany(seed.users);
  if (seed.news.length) await models.News.insertMany(seed.news);
  if (seed.pressConferences.length) await models.Press.insertMany(seed.pressConferences);
  if (seed.transport.length) await models.Transport.insertMany(seed.transport);
}

// Seed default categories independently (databases created before this feature
// still get the defaults on the next boot).
async function seedCategoriesIfEmpty() {
  if (await models.Category.countDocuments()) return;
  await models.Category.insertMany(getSeedData().categories);
}

async function seedTeamsIfEmpty() {
  if (await models.Team.countDocuments()) return;
  await models.Team.insertMany(getSeedData().teams || []);
}

async function seedRoomsIfEmpty() {
  if (await models.Room.countDocuments()) return;
  await models.Room.insertMany(getSeedData().rooms || []);
}

// ---- meta -------------------------------------------------------------------

async function getMeta() {
  const doc = await models.Meta.findOne({ key: 'meta' }).lean();
  if (!doc) return getSeedData().meta;
  const { key, ...meta } = strip(doc);
  return meta;
}

// ---- locations --------------------------------------------------------------

async function listLocations() {
  const rows = await models.Location.find().sort({ type: 1, name: 1 }).lean();
  return rows.map(strip);
}

async function getLocation(id) {
  return strip(await models.Location.findOne({ id }).lean());
}

async function createLocation(loc) {
  await models.Location.create(loc);
  return loc;
}

async function updateLocation(id, fields) {
  const allowed = pick(fields, ['name', 'type', 'zone', 'window', 'code']);
  return strip(await models.Location.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deleteLocation(id) {
  const r = await models.Location.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- users ------------------------------------------------------------------

async function getUserByEmail(email) {
  return strip(await models.User.findOne({ email }).lean());
}

async function createUser(user) {
  await models.User.updateOne({ email: user.email }, { $setOnInsert: user }, { upsert: true });
  return user;
}

async function listUsers() {
  return (await models.User.find().lean()).map(strip);
}

async function countUsers() {
  return models.User.countDocuments();
}

// ---- vouchers ---------------------------------------------------------------

async function createVoucher(v) {
  try {
    await models.Voucher.create(v);
    return v;
  } catch (err) {
    if (err && err.code === 11000) {
      const e = new Error('Duplicate voucher');
      e.code = 'DUP_VOUCHER';
      throw e;
    }
    throw err;
  }
}

async function getVoucher(id) {
  return strip(await models.Voucher.findOne({ id }).lean());
}

async function findDayVouchers({ email, locationId, date }) {
  return (await models.Voucher.find({ email, locationId, date }).lean()).map(strip);
}

async function findUserDayVouchers({ email, date }) {
  return (await models.Voucher.find({ email, date }).sort({ issuedAt: 1 }).lean()).map(strip);
}

async function redeemVoucher(id, atIso) {
  const doc = await models.Voucher.findOneAndUpdate(
    { id, status: 'Pending' },
    { $set: { status: 'Redeemed', redeemedAt: atIso } },
    { new: true }
  ).lean();
  return strip(doc);
}

async function listVouchers() {
  return (await models.Voucher.find().sort({ issuedAt: 1 }).lean()).map(strip);
}

async function expireStale(today) {
  await models.Voucher.updateMany({ status: 'Pending', date: { $lt: today } }, { $set: { status: 'Expired' } });
}

/** Wipe every voucher (Pending, Redeemed and Expired). Returns the count removed. */
async function resetVouchers() {
  const r = await models.Voucher.deleteMany({});
  return r.deletedCount || 0;
}

// ---- news -------------------------------------------------------------------

async function listNews() {
  return (await models.News.find().lean()).map(strip);
}

async function createNews(item) {
  await models.News.create(item);
  return item;
}

async function updateNews(id, fields) {
  const allowed = pick(fields, ['title', 'body', 'category', 'pinned', 'attachments', 'translations']);
  return strip(await models.News.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deleteNews(id) {
  const r = await models.News.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- press conferences ------------------------------------------------------

async function listPress() {
  return (await models.Press.find().lean()).map(strip);
}

async function createPress(item) {
  await models.Press.create(item);
  return item;
}

async function updatePress(id, fields) {
  const allowed = pick(fields, ['date', 'time', 'team', 'room', 'status', 'note', 'languages', 'translations']);
  return strip(await models.Press.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deletePress(id) {
  const r = await models.Press.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- transport --------------------------------------------------------------

async function listTransport() {
  return (await models.Transport.find().lean()).map(strip);
}

async function createTransport(item) {
  await models.Transport.create(item);
  return item;
}

async function updateTransport(id, fields) {
  const allowed = pick(fields, ['route', 'type', 'from', 'to', 'frequency', 'firstDeparture', 'lastDeparture', 'duration', 'notes', 'translations']);
  return strip(await models.Transport.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deleteTransport(id) {
  const r = await models.Transport.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- categories -------------------------------------------------------------

async function listCategories() {
  return (await models.Category.find().sort({ name: 1 }).lean()).map(strip);
}

async function createCategory(item) {
  await models.Category.create(item);
  return item;
}

async function updateCategory(id, fields) {
  const allowed = pick(fields, ['name', 'color']);
  return strip(await models.Category.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deleteCategory(id) {
  const r = await models.Category.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- teams / rooms (name-only master lists) ---------------------------------

async function listTeams() {
  return (await models.Team.find().sort({ name: 1 }).lean()).map(strip);
}
async function createTeam(item) {
  await models.Team.create(item);
  return item;
}
async function updateTeam(id, fields) {
  return strip(await models.Team.findOneAndUpdate({ id }, { $set: pick(fields, ['name']) }, { new: true }).lean());
}
async function deleteTeam(id) {
  const r = await models.Team.deleteOne({ id });
  return r.deletedCount > 0;
}

async function listRooms() {
  return (await models.Room.find().sort({ name: 1 }).lean()).map(strip);
}
async function createRoom(item) {
  await models.Room.create(item);
  return item;
}
async function updateRoom(id, fields) {
  return strip(await models.Room.findOneAndUpdate({ id }, { $set: pick(fields, ['name']) }, { new: true }).lean());
}
async function deleteRoom(id) {
  const r = await models.Room.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- custom client-app tabs ---------------------------------------------------

async function listTabs() {
  return (await models.Tab.find().sort({ order: 1, title: 1 }).lean()).map(strip);
}

async function createTab(tab) {
  await models.Tab.create(tab);
  return tab;
}

async function updateTab(id, fields) {
  const allowed = pick(fields, ['title', 'route', 'content_type', 'content', 'order', 'permissions', 'iconName']);
  return strip(await models.Tab.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deleteTab(id) {
  const r = await models.Tab.deleteOne({ id });
  return r.deletedCount > 0;
}

// ---- audit log (admin actions) ------------------------------------------------

async function addAudit(entry) {
  await models.Audit.create(entry);
  return entry;
}

async function listAudit(limit = 30) {
  return (await models.Audit.find().sort({ at: -1 }).limit(limit).lean()).map(strip);
}

// ---- settings (theme) -------------------------------------------------------

async function getSettings() {
  const doc = await models.Settings.findOne({ key: 'theme' }).lean();
  return (doc && doc.data) || {};
}

async function saveSettings(obj) {
  await models.Settings.updateOne({ key: 'theme' }, { $set: { key: 'theme', data: obj || {} } }, { upsert: true });
  return obj || {};
}

// ---- push subscriptions (Web Push) -------------------------------------------

async function listPushSubscriptions() {
  return (await models.PushSubscription.find().lean()).map(strip);
}

async function savePushSubscription(sub) {
  await models.PushSubscription.updateOne({ endpoint: sub.endpoint }, { $set: sub }, { upsert: true });
  return sub;
}

async function deletePushSubscription(endpoint) {
  const r = await models.PushSubscription.deleteOne({ endpoint });
  return r.deletedCount > 0;
}

// ---- voucher logs (transactional audit trail) --------------------------------

async function addVoucherLog(entry) {
  await models.VoucherLog.create(entry);
  return entry;
}

async function listVoucherLogsByAccreditation(accreditationNumber) {
  return (await models.VoucherLog.find({ accreditationNumber }).sort({ timestamp: -1 }).lean()).map(strip);
}

async function findActiveVouchersByAccreditation({ accreditationNumber, date }) {
  return (await models.Voucher.find({ accreditationNumber, date, status: 'Pending' }).sort({ issuedAt: 1 }).lean()).map(strip);
}

async function findAcrMealVouchers({ accreditationNumber, locationId, mealType, date }) {
  return (await models.Voucher.find({ accreditationNumber, locationId, mealType, date }).lean()).map(strip);
}

// ---- helpers ----------------------------------------------------------------

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

// ---- staff accounts (venue-scoped volunteers / caterers) --------------------

async function listStaffAccounts() {
  return (await models.StaffAccount.find().sort({ username: 1 }).lean()).map(strip);
}

async function getStaffAccount(id) {
  return strip(await models.StaffAccount.findOne({ id }).lean());
}

async function getStaffAccountByUsername(username) {
  const u = String(username || '').trim().toLowerCase();
  return strip(await models.StaffAccount.findOne({ username: u }).lean());
}

async function createStaffAccount(account) {
  await models.StaffAccount.create(account);
  return account;
}

async function updateStaffAccount(id, fields) {
  const allowed = pick(fields, ['username', 'passwordHash', 'passwordSalt', 'role', 'venueId', 'venueName', 'active', 'updatedAt']);
  return strip(await models.StaffAccount.findOneAndUpdate({ id }, { $set: allowed }, { new: true }).lean());
}

async function deleteStaffAccount(id) {
  await models.StaffSession.deleteMany({ staffId: id });
  const r = await models.StaffAccount.deleteOne({ id });
  return r.deletedCount > 0;
}

async function createStaffSession(session) {
  await models.StaffSession.create(session);
  return session;
}

async function getStaffSession(token) {
  return strip(await models.StaffSession.findOne({ token }).lean());
}

async function deleteStaffSession(token) {
  const r = await models.StaffSession.deleteOne({ token });
  return r.deletedCount > 0;
}

async function pruneStaffSessions(nowIso) {
  await models.StaffSession.deleteMany({ expiresAt: { $lte: nowIso || new Date().toISOString() } });
}

// ---- venue daily quotas + matchdays -----------------------------------------

async function listVenueQuotas(filter) {
  const q = {};
  if (filter && filter.date) q.date = filter.date;
  if (filter && filter.venueId) q.venueId = filter.venueId;
  return (await models.VenueQuota.find(q).sort({ date: 1, venueId: 1, mealType: 1 }).lean()).map(strip);
}
async function getVenueQuota({ venueId, date, mealType }) {
  return strip(await models.VenueQuota.findOne({ venueId, date, mealType }).lean());
}
async function upsertVenueQuota({ venueId, date, mealType, allocatedLimit }) {
  const now = new Date().toISOString();
  const doc = await models.VenueQuota.findOneAndUpdate(
    { venueId, date, mealType },
    {
      $set: { allocatedLimit: Math.max(0, allocatedLimit), updatedAt: now },
      $setOnInsert: { id: 'VQ-' + Math.random().toString(36).slice(2, 8).toUpperCase(), createdAt: now },
    },
    { upsert: true, new: true }
  ).lean();
  return strip(doc);
}
async function topupVenueQuota({ venueId, date, mealType, amount }) {
  const now = new Date().toISOString();
  const doc = await models.VenueQuota.findOneAndUpdate(
    { venueId, date, mealType },
    {
      $inc: { allocatedLimit: amount },
      $set: { updatedAt: now },
      $setOnInsert: { id: 'VQ-' + Math.random().toString(36).slice(2, 8).toUpperCase(), createdAt: now },
    },
    { upsert: true, new: true }
  ).lean();
  if (doc && doc.allocatedLimit < 0) {
    await models.VenueQuota.updateOne({ _id: doc._id }, { $set: { allocatedLimit: 0 } });
    doc.allocatedLimit = 0;
  }
  return strip(doc);
}
async function deleteVenueQuota(id) {
  const r = await models.VenueQuota.deleteOne({ id });
  return r.deletedCount > 0;
}
async function countVouchersFor({ venueId, date, mealType }) {
  return models.Voucher.countDocuments({ locationId: venueId, date, mealType });
}
async function listMatchdays(filter) {
  const q = {};
  if (filter && filter.venueId) q.venueId = filter.venueId;
  if (filter && filter.date) q.date = filter.date;
  return (await models.Matchday.find(q).sort({ date: 1, venueId: 1 }).lean()).map(strip);
}
async function hasMatchday({ venueId, date }) {
  const n = await models.Matchday.countDocuments({ venueId, date });
  return n > 0;
}
async function addMatchday({ venueId, date, note }) {
  const doc = await models.Matchday.findOneAndUpdate(
    { venueId, date },
    { $setOnInsert: { id: 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase(), venueId, date, note: String(note || ''), createdAt: new Date().toISOString() } },
    { upsert: true, new: true }
  ).lean();
  return strip(doc);
}
async function updateMatchday(id, updates) {
  const set = {};
  if (updates && typeof updates.date === 'string') set.date = updates.date;
  if (updates && typeof updates.note === 'string') set.note = updates.note.slice(0, 140);
  if (!Object.keys(set).length) {
    const cur = await models.Matchday.findOne({ id }).lean();
    return cur ? strip(cur) : null;
  }
  try {
    const doc = await models.Matchday.findOneAndUpdate({ id }, { $set: set }, { new: true }).lean();
    return doc ? strip(doc) : null;
  } catch (e) {
    if (e && e.code === 11000) { const err = new Error('A matchday already exists for that stadium on that date.'); err.code = 'DUPLICATE'; throw err; }
    throw e;
  }
}

async function deleteMatchday(id) {
  const r = await models.Matchday.deleteOne({ id });
  return r.deletedCount > 0;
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
