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

const { getSeedData, ASIAN_CUP_2027_STADIUMS, matchdaysForVenueName } = require('../seed');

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
  const Location = model('Location', new Schema({ id: { type: String, unique: true }, name: String, type: String, zone: String, window: String, code: String, caterers: { type: Array, default: [] }, languages: { type: Array, default: [] }, active: { type: Boolean, default: true } }, opts));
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
  const Transport = model('Transport', new Schema({ id: { type: String, unique: true }, route: String, type: String, from: String, to: String, frequency: String, firstDeparture: String, lastDeparture: String, duration: String, notes: String, translations: { type: Object, default: {} }, status: { type: String, default: 'ON_TIME' }, statusNote: { type: String, default: '' }, statusUpdatedAt: { type: String, default: null }, departures: { type: Array, default: [] } }, opts));
  const Category = model('Category', new Schema({ id: { type: String, unique: true }, name: String, color: String }, opts));
  const Team = model('Team', new Schema({ id: { type: String, unique: true }, name: String, code: { type: String, default: '' } }, opts));
  const Room = model('Room', new Schema({ id: { type: String, unique: true }, name: String }, opts));
  const Settings = model('Settings', new Schema({ key: { type: String, unique: true }, data: { type: Object, default: {} } }, opts));
  const Tab = model('Tab', new Schema({ id: { type: String, unique: true }, title: String, route: String, content_type: String, content: String, order: Number, permissions: String, iconName: { type: String, default: '' } }, opts));
  const Audit = model('Audit', new Schema({ id: { type: String, unique: true }, action: String, detail: String, actor: String, at: String }, opts));
  const PushSubscription = model('PushSubscription', new Schema({
    endpoint: { type: String, unique: true },
    keys: { p256dh: String, auth: String },
    accreditationNumber: { type: String, default: null, index: true },
    follows: { type: Array, default: [] },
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

  // ---- Media Hub feature expansion models ----------------------------------
  // Partial unique indexes mirror the Postgres partial indexes. Mongo's
  // partialFilterExpression supports equality but NOT $in, so the
  // "one active VAPP per client per match" rule (PENDING *or* APPROVED) cannot
  // be expressed as an index here and is enforced in createVappRequest /
  // decideVappRequest instead — see those functions.

  const clientProfileSchema = new Schema({
    accreditationNumber: { type: String, unique: true },
    // UNIQUE, matching Postgres: one address belongs to one accreditation.
    // Mongoose adds indexes but never drops or alters them, so a database
    // created before this change keeps the old non-unique index until
    // syncIndexes() runs; the application check in upsertClientProfile below
    // holds the rule either way.
    email: { type: String, unique: true },
    fullName: { type: String, default: '' },
    organization: { type: String, default: '' },
    category: { type: String, default: '' },
    priorityTier: { type: Number, default: 99 },
    isPhotographer: { type: Boolean, default: false },
    lockerCode: { type: String, default: null },
    lockerVenueId: { type: String, default: null },
    giftCollected: { type: Boolean, default: false },
    giftCollectedAt: { type: String, default: null },
    photoBibNumber: { type: String, default: null },
    meoSyncedAt: { type: String, default: null },
    rawMeoPayload: { type: Object, default: {} },
    updatedAt: String,
  }, opts);
  const ClientProfile = model('ClientProfile', clientProfileSchema);

  // News document attachments. The bytes go in the document as a Buffer, which
  // Mongo stores as BSON binary -- the equivalent of the BYTEA column on
  // Postgres, and for the same reason: Railway's filesystem does not survive a
  // redeploy. Well inside the 16 MB BSON document limit at 8 MB per file.
  const NewsAttachment = model('NewsAttachment', new Schema({
    id: { type: String, unique: true },
    newsId: { type: String, index: true },
    name: { type: String, default: '' },
    mimeType: String,
    byteSize: { type: Number, default: 0 },
    sha256: { type: String, default: '' },
    content: Buffer,
    createdAt: String,
  }, opts));

  // Opaque bearer sessions for the client PWA, mirroring StaffSession.
  const ClientSession = model('ClientSession', new Schema({
    token: { type: String, unique: true },
    accreditationNumber: { type: String, index: true },
    email: { type: String, default: '' },
    createdAt: String,
    expiresAt: String,
  }, opts));

  // Client Hub password hashes, apart from ClientProfile (rewritten on sync).
  const ClientCredential = model('ClientCredential', new Schema({
    accreditationNumber: { type: String, unique: true },
    passwordHash: String,
    passwordSalt: String,
    updatedAt: String,
  }, opts));

  const correctionSchema = new Schema({
    id: { type: String, unique: true },
    accreditationNumber: { type: String, index: true },
    email: { type: String, default: '' },
    fieldName: String,
    currentValue: { type: String, default: null },
    requestedValue: String,
    reason: { type: String, default: '' },
    submittedByRole: { type: String, default: 'client' },
    submittedByActor: { type: String, default: '' },
    status: { type: String, default: 'PENDING', index: true },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: String, default: null },
    reviewNote: { type: String, default: null },
    createdAt: String,
  }, opts);
  // Mirrors uq_pending_correction_per_field.
  correctionSchema.index(
    { accreditationNumber: 1, fieldName: 1 },
    { unique: true, partialFilterExpression: { status: 'PENDING' } }
  );
  const ProfileCorrection = model('ProfileCorrection', correctionSchema);

  const matchSchema = new Schema({
    id: { type: String, unique: true },
    matchCode: { type: String, unique: true },
    homeTeam: { type: String, default: '' },
    awayTeam: { type: String, default: '' },
    venueId: { type: String, index: true },
    matchDate: { type: String, index: true },
    kickoffAt: { type: String, default: null },
    bookingStatus: { type: String, default: 'OPEN' },
    createdAt: String,
    updatedAt: String,
  }, opts);
  const Match = model('Match', matchSchema);

  const inventorySchema = new Schema({
    id: { type: String, unique: true },
    matchId: { type: String, index: true },
    venueId: String,
    inventoryType: String,
    sectionOrZone: { type: String, default: '' },
    positionCode: String,
    allowedCategories: { type: Array, default: [] },
    minPriorityTier: { type: Number, default: 99 },
    capacity: { type: Number, default: 1 },
    status: { type: String, default: 'OPEN' },
  }, opts);
  inventorySchema.index({ matchId: 1, inventoryType: 1, positionCode: 1 }, { unique: true });
  const SeatingInventory = model('SeatingInventory', inventorySchema);

  const bookingSchema = new Schema({
    id: { type: String, unique: true },
    matchId: { type: String, index: true },
    inventoryId: { type: String, index: true },
    inventoryType: String,
    accreditationNumber: { type: String, index: true },
    email: { type: String, default: '' },
    categorySnapshot: { type: String, default: '' },
    prioritySnapshot: { type: Number, default: 99 },
    slotIndex: { type: Number, default: 0 },
    status: { type: String, default: 'CONFIRMED' },
    createdAt: String,
    updatedAt: String,
  }, opts);
  // Mirrors uq_confirmed_inventory_slot: one confirmed booking per SLOT, so a
  // capacity-N spot really holds N. Indexing inventoryId alone would cap every
  // spot at one booking whatever its capacity said.
  //
  // NOTE: a database that already built the single-field index keeps it until
  // syncIndexes() runs — mongoose adds indexes but never drops ones it no
  // longer declares.
  bookingSchema.index(
    { inventoryId: 1, slotIndex: 1 },
    { unique: true, partialFilterExpression: { status: 'CONFIRMED' } }
  );
  // Mirrors uq_confirmed_acr_match_type.
  bookingSchema.index(
    { matchId: 1, accreditationNumber: 1, inventoryType: 1 },
    { unique: true, partialFilterExpression: { status: 'CONFIRMED' } }
  );
  const SeatingBooking = model('SeatingBooking', bookingSchema);

  const vappQuotaSchema = new Schema({
    id: { type: String, unique: true },
    matchId: String,
    venueId: String,
    parkingZoneCode: String,
    category: { type: String, default: '' },
    allocatedLimit: { type: Number, default: 0 },
    createdAt: String,
    updatedAt: String,
  }, opts);
  vappQuotaSchema.index(
    { matchId: 1, venueId: 1, parkingZoneCode: 1, category: 1 },
    { unique: true }
  );
  const VappQuota = model('VappQuota', vappQuotaSchema);

  const vappRequestSchema = new Schema({
    id: { type: String, unique: true },
    matchId: { type: String, index: true },
    venueId: String,
    accreditationNumber: { type: String, index: true },
    email: { type: String, default: '' },
    categorySnapshot: { type: String, default: '' },
    prioritySnapshot: { type: Number, default: 99 },
    parkingZoneCode: String,
    vehiclePlate: { type: String, default: null },
    notes: { type: String, default: '' },
    status: { type: String, default: 'PENDING', index: true },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: String, default: null },
    decisionNote: { type: String, default: null },
    createdAt: String,
    updatedAt: String,
  }, opts);
  const VappRequest = model('VappRequest', vappRequestSchema);

  const trainingSchema = new Schema({
    id: { type: String, unique: true },
    date: { type: String, index: true },
    startTime: { type: String, default: '' },
    endTime: { type: String, default: '' },
    teamName: { type: String, default: '' },
    locationId: { type: String, index: true },
    accessType: { type: String, default: 'FIRST_15_MIN' },
    notes: { type: String, default: '' },
    translations: { type: Object, default: {} },
    status: { type: String, default: 'SCHEDULED' },
    createdAt: String,
    updatedAt: String,
  }, opts);
  const TrainingSession = model('TrainingSession', trainingSchema);

  const departureSubSchema = new Schema({
    id: { type: String, unique: true },
    pushEndpoint: { type: String, index: true },
    accreditationNumber: { type: String, default: null },
    date: { type: String, index: true },
    routeId: String,
    departureId: String,
    departureTime: String,
    leadMinutes: { type: Number, default: 15 },
    notifiedLeadAt: { type: String, default: null },
    lastNotifiedStatus: { type: String, default: null },
    createdAt: String,
  }, opts);
  departureSubSchema.index(
    { pushEndpoint: 1, date: 1, routeId: 1, departureId: 1 },
    { unique: true }
  );
  departureSubSchema.index({ routeId: 1, date: 1 });
  const DepartureSubscription = model('DepartureSubscription', departureSubSchema);
  // One row per match-ticket alert sent; the unique key makes the claim atomic.
  const TicketAlert = model('TicketAlert', new Schema({
    key: { type: String, unique: true },
    kind: String,
    matchId: String,
    acr: String,
    tier: Number,
    sentAt: String,
  }, opts));

  models = { Meta, Location, User, Voucher, News, Press, Transport, Category, Team, Room, Settings, Tab, Audit, PushSubscription, VoucherLog, StaffAccount, StaffSession, VenueQuota, Matchday, NewsAttachment, ClientProfile, ClientSession, ClientCredential, ProfileCorrection, Match, SeatingInventory, SeatingBooking, VappQuota, VappRequest, TrainingSession, DepartureSubscription, TicketAlert };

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
    await models.Location.create({ id: s.id, name: s.name, type: 'Stadium', zone: `${s.city} — Stadium`, window: 'Match windows' });
  }

  // Reconcile AFC Asian Cup 2027 matchdays against the canonical poster source
  // of truth: drop AFC-tagged rows no longer in the schedule and add missing
  // ones. Admin-added rows carry a different note and are left untouched.
  const CANON_NOTE = 'AFC Asian Cup 2027';
  const stadiums = await models.Location.find({ type: 'Stadium' }).lean();
  for (const loc of stadiums) {
    const dates = matchdaysForVenueName(loc.name);
    await models.Matchday.deleteMany({ venueId: loc.id, note: CANON_NOTE, date: { $nin: dates } });
    for (const date of dates) {
      const id = 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      try {
        await models.Matchday.updateOne(
          { venueId: loc.id, date },
          { $setOnInsert: { id, venueId: loc.id, date, note: CANON_NOTE, createdAt: new Date().toISOString() } },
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
  const allowed = pick(fields, ['name', 'type', 'zone', 'window', 'code', 'caterers', 'languages', 'active']);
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
  if (!r.deletedCount) return false;
  // Matches the ON DELETE CASCADE that Postgres gets from the foreign key.
  await models.NewsAttachment.deleteMany({ newsId: id });
  return true;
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
  const allowed = pick(fields, ['route', 'type', 'from', 'to', 'frequency', 'firstDeparture', 'lastDeparture', 'duration', 'notes', 'translations', 'departures']);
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
  return strip(await models.Team.findOneAndUpdate({ id }, { $set: pick(fields, ['name', 'code']) }, { new: true }).lean());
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

async function getPushSubscription(endpoint) {
  return strip(await models.PushSubscription.findOne({ endpoint }).lean());
}

/** Tie a browser's subscription to a My Hub client, or untie it (null). */
/**
 * Replace what this browser follows (routes, teams, sites, matches) for the
 * "starting soon" alerts. The list is validated by the route before it lands.
 * @returns {Promise<boolean>} false when the browser has no subscription here
 */
async function setPushFollows(endpoint, follows) {
  const r = await models.PushSubscription.updateOne(
    { endpoint },
    { $set: { follows: Array.isArray(follows) ? follows : [] } }
  );
  return r.matchedCount > 0;
}

async function linkPushSubscription(endpoint, accreditationNumber) {
  const r = await models.PushSubscription.updateOne(
    { endpoint },
    { $set: { accreditationNumber: accreditationNumber || null } }
  );
  return r.matchedCount > 0;
}

/** Insert-if-absent: true only for the call that recorded this alert. */
async function claimTicketAlert(key, entry) {
  const e = entry || {};
  try {
    await models.TicketAlert.create({
      key, kind: e.kind || '', matchId: e.matchId || '', acr: e.acr || '',
      tier: e.tier == null ? null : Number(e.tier), sentAt: new Date().toISOString(),
    });
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

async function deletePushSubscription(endpoint) {
  const r = await models.PushSubscription.deleteOne({ endpoint });
  if (!r.deletedCount) return false;
  // Mirrors ON DELETE CASCADE: a browser that unsubscribes from push leaves no
  // departure alerts behind that could never be delivered.
  await models.DepartureSubscription.deleteMany({ pushEndpoint: endpoint });
  return true;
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

// =============================================================================
//  Media Hub feature expansion — Client Hub, bookings, VAPPs, training, shuttles
//
//  Uniqueness parity with Postgres: most partial unique indexes are declared on
//  the schemas in init(). The one rule Mongo cannot index (an *active* VAPP is
//  PENDING **or** APPROVED, and partialFilterExpression rejects $in) is enforced
//  in application code below, throwing the same VAPP_ALREADY_ACTIVE code.
// =============================================================================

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

/** Map a Mongo duplicate-key error to a domain code, else re-throw. */
function mapDup(err, code) {
  if (err && err.code === 11000) fail(code);
  throw err;
}

// ---- client profiles --------------------------------------------------------

async function upsertClientProfile(profile) {
  const p = profile || {};
  const now = new Date().toISOString();
  const acr = String(p.accreditationNumber || '').trim();
  const email = String(p.email || '').trim().toLowerCase();

  // Checked in application code as well as by the index, because an existing
  // database may still carry the old non-unique index (see the schema above).
  const clash = await models.ClientProfile.findOne({
    email,
    accreditationNumber: { $ne: acr },
  }).lean();
  if (clash) throw emailConflictError(email, acr, clash.accreditationNumber);

  try {
    return await upsertClientProfileDoc(p, acr, email, now);
  } catch (err) {
    if (err && err.code === 11000 && JSON.stringify(err.keyPattern || {}).includes('email')) {
      throw emailConflictError(email, acr, null);
    }
    throw err;
  }
}

/**
 * The EMAIL_CONFLICT error, carrying both sides of the clash so a sync log or
 * an admin screen can name them without a second round trip.
 */
function emailConflictError(email, attemptedAcr, heldByAcr) {
  const e = new Error('EMAIL_CONFLICT');
  e.code = 'EMAIL_CONFLICT';
  e.conflict = {
    field: 'email',
    email,
    attemptedAccreditationNumber: attemptedAcr,
    heldByAccreditationNumber: heldByAcr || null,
  };
  return e;
}

async function upsertClientProfileDoc(p, acr, email, now) {
  const doc = await models.ClientProfile.findOneAndUpdate(
    { accreditationNumber: acr },
    {
      $set: {
        email,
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
      },
    },
    { upsert: true, new: true }
  ).lean();
  return strip(doc);
}

async function getClientProfileByEmail(email) {
  const doc = await models.ClientProfile.findOne({
    email: String(email || '').trim().toLowerCase(),
  }).lean();
  return strip(doc);
}

async function getClientProfileByAcr(accreditationNumber) {
  const doc = await models.ClientProfile.findOne({
    accreditationNumber: String(accreditationNumber || '').trim(),
  }).lean();
  return strip(doc);
}

// ---- profile correction requests -------------------------------------------

// ---- news document attachments ---------------------------------------------

/** Metadata only — never the bytes, which are read one at a time on download. */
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
  // Mongo has no foreign keys, so the reference to news is checked here.
  const article = await models.News.findOne({ id: att.newsId }).lean();
  if (!article) fail('NEWS_NOT_FOUND');
  const content = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content || '');
  const row = {
    id: att.id || rid('ATT'),
    newsId: att.newsId,
    name: att.name || '',
    mimeType: att.mimeType,
    byteSize: Number(att.byteSize || content.length),
    sha256: att.sha256 || '',
    content,
    createdAt: new Date().toISOString(),
  };
  await models.NewsAttachment.create(row);
  return attachmentMeta(row);
}

async function getNewsAttachment(id) {
  const doc = await models.NewsAttachment.findOne({ id }).lean();
  if (!doc) return null;
  return { ...attachmentMeta(doc), content: Buffer.isBuffer(doc.content) ? doc.content : Buffer.from(doc.content || '') };
}

async function listNewsAttachments(newsId) {
  // Projection matters here: without it every list would drag the file bytes
  // of every attachment across the wire.
  const docs = await models.NewsAttachment.find({ newsId })
    .select('-content')
    .sort({ createdAt: 1, name: 1 })
    .lean();
  return docs.map(attachmentMeta);
}

async function deleteNewsAttachment(id) {
  const r = await models.NewsAttachment.deleteOne({ id });
  return r.deletedCount > 0;
}

async function deleteNewsAttachmentsForNews(newsId) {
  const r = await models.NewsAttachment.deleteMany({ newsId });
  return r.deletedCount || 0;
}

// ---- shuttle route status ---------------------------------------------------

async function setTransportStatus(id, patch) {
  const p = patch || {};
  const doc = await models.Transport.findOneAndUpdate(
    { id },
    { $set: { status: p.status, statusNote: p.statusNote || '', statusUpdatedAt: new Date().toISOString() } },
    { new: true }
  ).lean();
  return doc ? strip(doc) : null;
}

// ---- client sessions --------------------------------------------------------

async function createClientSession(session) {
  await models.ClientSession.create({
    ...session,
    email: String(session.email || '').trim().toLowerCase(),
  });
  return session;
}

async function getClientSession(token) {
  return strip(await models.ClientSession.findOne({ token }).lean());
}

async function deleteClientSession(token) {
  const r = await models.ClientSession.deleteOne({ token });
  return r.deletedCount > 0;
}

async function pruneClientSessions(nowIso) {
  await models.ClientSession.deleteMany({
    expiresAt: { $lte: nowIso || new Date().toISOString() },
  });
}

// ---- client credentials (Client Hub passwords) -----------------------------

async function getClientCredential(accreditationNumber) {
  return strip(await models.ClientCredential.findOne({ accreditationNumber: String(accreditationNumber || '').trim() }).lean());
}

async function setClientCredential(c) {
  const row = {
    accreditationNumber: String(c.accreditationNumber || '').trim(),
    passwordHash: c.passwordHash,
    passwordSalt: c.passwordSalt,
    updatedAt: c.updatedAt || new Date().toISOString(),
  };
  await models.ClientCredential.updateOne(
    { accreditationNumber: row.accreditationNumber }, { $set: row }, { upsert: true }
  );
  return row;
}

async function deleteClientCredential(accreditationNumber) {
  const r = await models.ClientCredential.deleteOne({ accreditationNumber: String(accreditationNumber || '').trim() });
  return r.deletedCount > 0;
}

async function deleteClientSessionsByAcr(accreditationNumber) {
  const r = await models.ClientSession.deleteMany({ accreditationNumber: String(accreditationNumber || '').trim() });
  return r.deletedCount || 0;
}

async function createProfileCorrectionRequest(request) {
  const r = request || {};
  try {
    const doc = await models.ProfileCorrection.create({
      id: r.id || rid('CPR'),
      accreditationNumber: String(r.accreditationNumber || '').trim(),
      email: String(r.email || '').trim().toLowerCase(),
      fieldName: String(r.fieldName || ''),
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
    });
    return strip(doc.toObject());
  } catch (err) {
    return mapDup(err, 'CORRECTION_ALREADY_PENDING');
  }
}

async function listProfileCorrectionRequests(filter) {
  filter = filter || {};
  const where = {};
  if (filter.status) where.status = filter.status;
  if (filter.accreditationNumber) where.accreditationNumber = filter.accreditationNumber;
  const docs = await models.ProfileCorrection.find(where).sort({ createdAt: -1 }).lean();
  return docs.map(strip);
}

/**
 * Approve or reject a correction request. The status flip is a conditional
 * update on status: 'PENDING', so two admins deciding at once cannot both apply
 * the change — the loser gets null. On APPROVED the whitelisted profile field is
 * then written. Returns null when the id doesn't exist or is no longer PENDING.
 */
async function decideProfileCorrectionRequest(id, { status, reviewedBy, reviewNote }) {
  const next = String(status || '').toUpperCase();
  if (next !== 'APPROVED' && next !== 'REJECTED') fail('INVALID_STATUS');

  const pending = await models.ProfileCorrection.findOne({ id, status: 'PENDING' }).lean();
  if (!pending) return null;

  if (next === 'APPROVED' && !CORRECTABLE_FIELDS[pending.fieldName]) fail('INVALID_FIELD');

  const now = new Date().toISOString();
  const doc = await models.ProfileCorrection.findOneAndUpdate(
    { id, status: 'PENDING' },
    { $set: { status: next, reviewedBy: reviewedBy || null, reviewedAt: now, reviewNote: reviewNote || null } },
    { new: true }
  ).lean();
  if (!doc) return null; // lost the race to another admin

  if (next === 'APPROVED') {
    const prop = CORRECTABLE_FIELDS[pending.fieldName];
    const set = { updatedAt: now };
    if (prop === 'giftCollected') {
      const truthy = /^(true|1|yes|y)$/i.test(String(pending.requestedValue || '').trim());
      set.giftCollected = truthy;
      set.giftCollectedAt = truthy ? now : null;
    } else {
      set[prop] = pending.requestedValue;
    }
    await models.ClientProfile.updateOne(
      { accreditationNumber: pending.accreditationNumber },
      { $set: set }
    );
  }

  return strip(doc);
}

// ---- matches ----------------------------------------------------------------

async function listMatches(filter) {
  filter = filter || {};
  const where = {};
  if (filter.date) where.matchDate = filter.date;
  if (filter.venueId) where.venueId = filter.venueId;
  const docs = await models.Match.find(where)
    .sort({ matchDate: 1, kickoffAt: 1, matchCode: 1 })
    .lean();
  return docs.map(strip);
}

async function getMatchById(id) {
  const doc = await models.Match.findOne({ id }).lean();
  return strip(doc);
}

async function upsertMatch(match) {
  const m = match || {};
  try {
    return await upsertMatchDoc(m);
  } catch (err) {
    // matchCode is UNIQUE, matching Postgres.
    if (err && err.code === 11000) fail('MATCH_CODE_TAKEN');
    throw err;
  }
}

async function upsertMatchDoc(m) {
  const now = new Date().toISOString();
  const set = { updatedAt: now };
  for (const [key, value] of Object.entries({
    matchCode: m.matchCode,
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    venueId: m.venueId,
    matchDate: m.matchDate,
    bookingStatus: m.bookingStatus,
  })) {
    if (value !== undefined && value !== null) set[key] = value;
  }
  if (m.kickoffAt !== undefined) set.kickoffAt = m.kickoffAt || null;

  const doc = await models.Match.findOneAndUpdate(
    { id: m.id || rid('MT') },
    { $set: set, $setOnInsert: { createdAt: now } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return strip(doc);
}

// ---- tribune / PPP inventory ------------------------------------------------

async function listInventoryByMatch(matchId, inventoryType) {
  const where = { matchId };
  if (inventoryType) where.inventoryType = inventoryType;
  const docs = await models.SeatingInventory.find(where)
    .sort({ inventoryType: 1, sectionOrZone: 1, positionCode: 1 })
    .lean();
  return docs.map(strip);
}

async function getInventorySpotById(id) {
  const doc = await models.SeatingInventory.findOne({ id }).lean();
  return strip(doc);
}

async function upsertInventorySpot(spot) {
  const s = spot || {};
  try {
    return await upsertInventorySpotDoc(s);
  } catch (err) {
    // The unique index on (matchId, inventoryType, positionCode), which is
    // uq_inventory_spot on Postgres.
    if (err && err.code === 11000) fail('SPOT_EXISTS');
    throw err;
  }
}

async function upsertInventorySpotDoc(s) {
  const doc = await models.SeatingInventory.findOneAndUpdate(
    { id: s.id || rid('INV') },
    {
      $set: {
        matchId: s.matchId,
        venueId: s.venueId,
        inventoryType: s.inventoryType,
        sectionOrZone: s.sectionOrZone || '',
        positionCode: s.positionCode,
        allowedCategories: Array.isArray(s.allowedCategories) ? s.allowedCategories : [],
        minPriorityTier: s.minPriorityTier == null ? 99 : Number(s.minPriorityTier),
        capacity: s.capacity == null ? 1 : Number(s.capacity),
        status: s.status || 'OPEN',
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return strip(doc);
}

// ---- tribune / PPP bookings -------------------------------------------------

/**
 * Create a CONFIRMED booking. The two partial unique indexes arbitrate under
 * concurrency; the capacity > 1 ceiling (which no index can express) is checked
 * here first.
 */
async function createSeatingPppBooking(booking) {
  const b = booking || {};

  const id = b.id || rid('BKG');
  const spot = await models.SeatingInventory.findOne({ id: b.inventoryId }).lean();
  const capacity = Math.max(1, Number((spot && spot.capacity) || 1));
  const now = new Date().toISOString();

  // Claim the lowest free slot; the partial unique index on
  // (inventoryId, slotIndex) arbitrates the race for the last one. Counting
  // first and inserting second would not be enough: between the count and the
  // insert another client can take the slot.
  for (let slot = 0; slot < capacity; slot += 1) {
    try {
      const doc = await models.SeatingBooking.create({
        id,
        matchId: b.matchId,
        inventoryId: b.inventoryId,
        inventoryType: b.inventoryType,
        accreditationNumber: b.accreditationNumber,
        email: String(b.email || '').trim().toLowerCase(),
        categorySnapshot: b.categorySnapshot || '',
        prioritySnapshot: b.prioritySnapshot == null ? 99 : Number(b.prioritySnapshot),
        slotIndex: slot,
        status: 'CONFIRMED',
        createdAt: now,
        updatedAt: now,
      });
      return strip(doc.toObject());
    } catch (err) {
      // Which index fired tells us which rule was broken.
      if (err && err.code === 11000) {
        const key = JSON.stringify(err.keyPattern || {});
        if (key.includes('accreditationNumber')) fail('ALREADY_BOOKED');
        if (key.includes('slotIndex')) continue; // that slot just went; try the next
        fail('ALREADY_BOOKED');
      }
      throw err;
    }
  }
  fail('SPOT_FULL');
}

/** Cancel own booking. Scoped by accreditation so a client can't cancel another's. */
async function cancelSeatingPppBooking(id, accreditationNumber) {
  const now = new Date().toISOString();
  const doc = await models.SeatingBooking.findOneAndUpdate(
    { id, accreditationNumber, status: 'CONFIRMED' },
    { $set: { status: 'CANCELLED', updatedAt: now } },
    { new: true }
  ).lean();
  return strip(doc);
}

async function listBookingsForClient(accreditationNumber) {
  const docs = await models.SeatingBooking.find({ accreditationNumber })
    .sort({ createdAt: -1 })
    .lean();
  return docs.map(strip);
}

async function listAllBookings(filter) {
  filter = filter || {};
  const where = {};
  if (filter.matchId) where.matchId = filter.matchId;
  if (filter.inventoryType) where.inventoryType = filter.inventoryType;
  const docs = await models.SeatingBooking.find(where).sort({ createdAt: -1 }).lean();
  return docs.map(strip);
}

/** Confirmed bookings held against one inventory spot — the capacity check. */
async function countConfirmedBookingsForSpot(inventoryId) {
  return models.SeatingBooking.countDocuments({ inventoryId, status: 'CONFIRMED' });
}

// ---- match VAPPs ------------------------------------------------------------

async function createVappRequest(request) {
  const r = request || {};

  // Mirrors uq_active_vapp_per_match, which Mongo cannot express as an index.
  const active = await models.VappRequest.countDocuments({
    matchId: r.matchId,
    accreditationNumber: r.accreditationNumber,
    status: { $in: VAPP_ACTIVE },
  });
  if (active > 0) fail('VAPP_ALREADY_ACTIVE');

  const now = new Date().toISOString();
  const doc = await models.VappRequest.create({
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
  });
  return strip(doc.toObject());
}

async function cancelVappRequest(id, accreditationNumber) {
  const now = new Date().toISOString();
  const doc = await models.VappRequest.findOneAndUpdate(
    { id, accreditationNumber, status: 'PENDING' },
    { $set: { status: 'CANCELLED', updatedAt: now } },
    { new: true }
  ).lean();
  return strip(doc);
}

async function listVappsForClient(accreditationNumber) {
  const docs = await models.VappRequest.find({ accreditationNumber })
    .sort({ createdAt: -1 })
    .lean();
  return docs.map(strip);
}

async function listAllVapps(filter) {
  filter = filter || {};
  const where = {};
  if (filter.matchId) where.matchId = filter.matchId;
  if (filter.status) where.status = filter.status;
  const docs = await models.VappRequest.find(where).sort({ createdAt: -1 }).lean();
  return docs.map(strip);
}

async function decideVappRequest(id, { status, reviewedBy, decisionNote }) {
  const next = String(status || '').toUpperCase();
  if (next !== 'APPROVED' && next !== 'REJECTED') fail('INVALID_STATUS');

  const pending = await models.VappRequest.findOne({ id, status: 'PENDING' }).lean();
  if (!pending) return null;

  // Approving must not create a second active VAPP for the same client+match.
  if (next === 'APPROVED') {
    const clash = await models.VappRequest.countDocuments({
      id: { $ne: id },
      matchId: pending.matchId,
      accreditationNumber: pending.accreditationNumber,
      status: { $in: VAPP_ACTIVE },
    });
    if (clash > 0) fail('VAPP_ALREADY_ACTIVE');
  }

  const now = new Date().toISOString();
  const doc = await models.VappRequest.findOneAndUpdate(
    { id, status: 'PENDING' },
    {
      $set: {
        status: next,
        reviewedBy: reviewedBy || null,
        reviewedAt: now,
        decisionNote: decisionNote || null,
        updatedAt: now,
      },
    },
    { new: true }
  ).lean();
  return strip(doc);
}

async function upsertVappQuota(quota) {
  const v = quota || {};
  const now = new Date().toISOString();
  const doc = await models.VappQuota.findOneAndUpdate(
    {
      matchId: v.matchId,
      venueId: v.venueId,
      parkingZoneCode: v.parkingZoneCode,
      category: v.category || '',
    },
    {
      $set: { allocatedLimit: Math.max(0, Number(v.allocatedLimit || 0)), updatedAt: now },
      $setOnInsert: { id: v.id || rid('VQT'), createdAt: now },
    },
    { upsert: true, new: true }
  ).lean();
  return strip(doc);
}

/**
 * Resolve the applicable quota and its live usage for a match/venue/zone.
 * A category-specific row wins over the zone-wide row (category ''). Usage is
 * counted from vapp requests (PENDING + APPROVED) so it can never drift.
 *
 * @returns {{limit: number|null, used: number, remaining: number|null, scope: string}}
 */
async function getVappQuotaAndUsage(matchId, venueId, parkingZoneCode, category) {
  const cat = category || '';
  const base = { matchId, venueId, parkingZoneCode };
  let quota = null;
  if (cat) {
    quota = await models.VappQuota.findOne({ ...base, category: cat }).lean();
  }
  if (!quota) {
    quota = await models.VappQuota.findOne({ ...base, category: '' }).lean();
  }

  const scoped = !!(quota && (quota.category || '') !== '');
  const where = { ...base, status: { $in: VAPP_ACTIVE } };
  if (scoped) where.categorySnapshot = quota.category;
  const used = await models.VappRequest.countDocuments(where);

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
  const where = {};
  if (filter.date) where.date = filter.date;
  if (filter.locationId) where.locationId = filter.locationId;
  if (filter.team) where.teamName = filter.team;
  const docs = await models.TrainingSession.find(where)
    .sort({ date: 1, startTime: 1, teamName: 1 })
    .lean();
  return docs.map(strip);
}

async function createTrainingSession(session) {
  const s = session || {};
  const now = new Date().toISOString();
  const doc = await models.TrainingSession.create({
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
  });
  return strip(doc.toObject());
}

async function updateTrainingSession(id, patch) {
  const p = patch || {};
  const set = {};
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
    if (p[key] !== undefined) set[key] = p[key];
  }
  set.updatedAt = new Date().toISOString();
  const doc = await models.TrainingSession.findOneAndUpdate({ id }, { $set: set }, { new: true }).lean();
  return strip(doc);
}

async function deleteTrainingSession(id) {
  const res = await models.TrainingSession.deleteOne({ id });
  return res.deletedCount > 0;
}

// ---- shuttle departure push subscriptions ----------------------------------

async function upsertDepartureSubscription(sub) {
  const s = sub || {};
  // Mirrors the FK to push_subscriptions(endpoint) on Postgres. Mongo has no
  // foreign keys, so the check lives here.
  const known = await models.PushSubscription.findOne({ endpoint: s.pushEndpoint }).lean();
  if (!known) fail('UNKNOWN_PUSH_ENDPOINT');
  const doc = await models.DepartureSubscription.findOneAndUpdate(
    {
      pushEndpoint: s.pushEndpoint,
      date: s.date,
      routeId: s.routeId,
      departureId: s.departureId,
    },
    {
      $set: {
        departureTime: s.departureTime,
        leadMinutes: s.leadMinutes == null ? 15 : Number(s.leadMinutes),
        accreditationNumber: s.accreditationNumber || null,
        // Re-tracking clears the sent marker so the alert can fire again.
        notifiedLeadAt: null,
      },
      $setOnInsert: { id: s.id || rid('DSUB'), createdAt: new Date().toISOString() },
    },
    { upsert: true, new: true }
  ).lean();
  return strip(doc);
}

/** Untrack. Scoped by endpoint so one browser can't delete another's tracking. */
async function deleteDepartureSubscription(id, pushEndpoint) {
  const res = await models.DepartureSubscription.deleteOne({ id, pushEndpoint });
  return res.deletedCount > 0;
}

async function listDepartureSubscriptionsByEndpoint(pushEndpoint, date) {
  const where = { pushEndpoint };
  if (date) where.date = date;
  const docs = await models.DepartureSubscription.find(where)
    .sort({ date: 1, departureTime: 1 })
    .lean();
  return docs.map(strip);
}

async function listSubscriptionsForRoute(routeId, date, departureId) {
  const where = { routeId, date };
  if (departureId) where.departureId = departureId;
  const docs = await models.DepartureSubscription.find(where).sort({ departureTime: 1 }).lean();
  return docs.map(strip);
}

/**
 * Subscriptions whose departure is within leadMinutes of `currentHhmm` and
 * whose pre-departure alert has not been sent yet. Departures already in the
 * past are excluded, so a restart never fires a burst of stale alerts.
 *
 * The lead-window comparison is per-row (leadMinutes varies), so it is applied
 * in JS after narrowing on the indexed date + not-yet-notified fields.
 */
async function listDueDepartureSubscriptions(date, currentHhmm) {
  const nowMin = hhmmToMinutes(currentHhmm);
  if (nowMin == null) return [];
  const docs = await models.DepartureSubscription.find({
    date,
    notifiedLeadAt: null,
  })
    .sort({ departureTime: 1 })
    .lean();
  return docs
    .filter((r) => {
      const dep = hhmmToMinutes(r.departureTime);
      if (dep == null) return false;
      const delta = dep - nowMin;
      return delta >= 0 && delta <= (r.leadMinutes == null ? 15 : Number(r.leadMinutes));
    })
    .map(strip);
}

async function markDepartureSubscriptionNotified(id, patch) {
  const p = patch || {};
  const set = {};
  if (p.notifiedLeadAt !== undefined) {
    set.notifiedLeadAt = p.notifiedLeadAt || new Date().toISOString();
  }
  if (p.lastNotifiedStatus !== undefined) {
    set.lastNotifiedStatus = p.lastNotifiedStatus || null;
  }
  if (!Object.keys(set).length) return null;
  const doc = await models.DepartureSubscription.findOneAndUpdate({ id }, { $set: set }, { new: true }).lean();
  return strip(doc);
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
