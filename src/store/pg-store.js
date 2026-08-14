'use strict';

/**
 * PostgreSQL store (used when DATABASE_URL is a postgres:// connection string).
 *
 * Works with any standard Postgres: Neon, Supabase, Railway Postgres, etc.
 * The `pg` driver is required LAZILY so the file/Mongo backends never need it
 * installed. On first connect it creates the schema (idempotent) and seeds the
 * reference data if the database is empty.
 *
 * The daily voucher limit is enforced at the database level by a UNIQUE
 * constraint on (email, location_id, date, meal_type) — rock-solid even under
 * concurrent requests across multiple cloud instances.
 */

const { getSeedData, ASIAN_CUP_2027_STADIUMS, matchdaysForVenueName } = require('../seed');

const backend = 'postgres';
let pool = null;

function getConnectionString() {
  return process.env.DATABASE_URL || '';
}

function needsSsl(conn) {
  if (/sslmode=disable/i.test(conn)) return false;
  if (/localhost|127\.0\.0\.1/i.test(conn)) return false;
  return true; // managed cloud Postgres (Neon/Supabase/Railway) requires SSL
}

async function init() {
  let Pool;
  try {
    ({ Pool } = require('pg'));
  } catch (e) {
    throw new Error(
      "DATABASE_URL points to Postgres but the 'pg' package is not installed. " +
        "Run `npm install pg` (it is listed in optionalDependencies)."
    );
  }

  const connectionString = getConnectionString();
  pool = new Pool({
    connectionString,
    ssl: needsSsl(connectionString) ? { rejectUnauthorized: false } : false,
    max: 5,
  });

  await migrate();
  await seedIfEmpty();
  await seedTeamsIfEmpty();
  await seedRoomsIfEmpty();
  await seedCategoriesIfEmpty();
  await seedAsianCupDefaults();
}

// Idempotent enrichment run on every boot. Adds any AFC Asian Cup 2027 stadium
// that isn't already represented (matched by keyword against existing names so
// a legacy "King Fahd International Stadium" prevents a duplicate insert), and
// inserts any matchdays that are missing. Never overwrites existing rows.
async function seedAsianCupDefaults() {
  const { rows: locRows } = await q('SELECT id, name, type FROM locations');
  // Keyword match must be scoped to Stadium rows only, otherwise a like-named
  // Training or MMC venue would block a stadium insert (e.g. legacy prod
  // "Al-Shabab Club Training Field" vs canonical "Al Shabab Stadium").
  const stadiumNames = locRows.filter((r) => r.type === 'Stadium').map((r) => String(r.name || '').toLowerCase());
  const existingIds = new Set(locRows.map((r) => r.id));

  for (const s of ASIAN_CUP_2027_STADIUMS) {
    const matched = existingIds.has(s.id) || stadiumNames.some((n) => s.keywords.some((k) => n.includes(k)));
    if (matched) continue;
    await q('INSERT INTO locations (id, name, type, zone, "window") VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
      [s.id, s.name, 'Stadium', `${s.city} — Stadium`, 'Match windows']);
  }

  // Reconcile AFC Asian Cup 2027 matchdays against the canonical poster source
  // of truth: remove AFC-tagged rows no longer in the schedule and add any
  // missing ones. Admin-added rows carry a different note and are untouched.
  const CANON_NOTE = 'AFC Asian Cup 2027';
  const { rows: stadiums } = await q("SELECT id, name FROM locations WHERE type = 'Stadium'");
  for (const loc of stadiums) {
    const dates = matchdaysForVenueName(loc.name);
    const canonical = new Set(dates);
    // Remove stale AFC-tagged rows.
    await q('DELETE FROM venue_matchdays WHERE venue_id = $1 AND note = $2 AND date <> ALL($3::text[])',
      [loc.id, CANON_NOTE, dates]);
    // Insert missing ones.
    for (const date of canonical) {
      const id = 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      await q(
        `INSERT INTO venue_matchdays (id, venue_id, date, note)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (venue_id, date) DO NOTHING`,
        [id, loc.id, date, CANON_NOTE]
      );
    }
  }
}

function q(text, params) {
  return pool.query(text, params);
}

async function migrate() {
  await q(`
    CREATE TABLE IF NOT EXISTS meta (
      id       INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      event    TEXT,
      city     TEXT,
      subtitle TEXT
    );
    CREATE TABLE IF NOT EXISTS locations (
      id       TEXT PRIMARY KEY,
      name     TEXT NOT NULL,
      type     TEXT NOT NULL,
      zone     TEXT,
      "window" TEXT,
      code     TEXT
    );
    ALTER TABLE locations ADD COLUMN IF NOT EXISTS code TEXT;
    ALTER TABLE locations ADD COLUMN IF NOT EXISTS caterers TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE locations ADD COLUMN IF NOT EXISTS languages TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE locations ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
    CREATE TABLE IF NOT EXISTS users (
      email                TEXT PRIMARY KEY,
      accreditation_number TEXT NOT NULL,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS vouchers (
      id                   TEXT PRIMARY KEY,
      email                TEXT NOT NULL,
      accreditation_number TEXT,
      location_id          TEXT NOT NULL,
      location_name        TEXT NOT NULL,
      location_type        TEXT NOT NULL,
      meal_type            TEXT NOT NULL,
      date                 TEXT NOT NULL,
      status               TEXT NOT NULL DEFAULT 'Pending',
      issued_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
      redeemed_at          TIMESTAMPTZ,
      CONSTRAINT uq_voucher_per_day UNIQUE (email, location_id, date, meal_type)
    );
    CREATE INDEX IF NOT EXISTS idx_vouchers_date ON vouchers (date);
    CREATE INDEX IF NOT EXISTS idx_vouchers_email ON vouchers (email);
    CREATE TABLE IF NOT EXISTS news (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL,
      body        TEXT,
      category    TEXT,
      pinned      BOOLEAN NOT NULL DEFAULT false,
      timestamp   TIMESTAMPTZ NOT NULL DEFAULT now(),
      attachments TEXT NOT NULL DEFAULT '[]'
    );
    ALTER TABLE news ADD COLUMN IF NOT EXISTS attachments TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE news ADD COLUMN IF NOT EXISTS translations TEXT NOT NULL DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS press_conferences (
      id     TEXT PRIMARY KEY,
      date   TEXT,
      time   TEXT,
      team   TEXT,
      room   TEXT,
      status TEXT,
      note   TEXT
    );
    ALTER TABLE press_conferences ADD COLUMN IF NOT EXISTS languages TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE press_conferences ADD COLUMN IF NOT EXISTS translations TEXT NOT NULL DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS transport (
      id              TEXT PRIMARY KEY,
      route           TEXT,
      type            TEXT,
      "from"          TEXT,
      "to"            TEXT,
      frequency       TEXT,
      first_departure TEXT,
      last_departure  TEXT,
      duration        TEXT,
      notes           TEXT
    );
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS translations TEXT NOT NULL DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS categories (
      id    TEXT PRIMARY KEY,
      name  TEXT NOT NULL,
      color TEXT
    );
    CREATE TABLE IF NOT EXISTS teams (
      id   TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT
    );
    ALTER TABLE teams ADD COLUMN IF NOT EXISTS code TEXT;
    CREATE TABLE IF NOT EXISTS rooms (
      id   TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      id   INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      data TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS tabs (
      id           TEXT PRIMARY KEY,
      title        TEXT NOT NULL,
      route        TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'static',
      content      TEXT,
      "order"      INTEGER NOT NULL DEFAULT 0,
      permissions  TEXT NOT NULL DEFAULT 'all',
      icon_name    TEXT NOT NULL DEFAULT ''
    );
    ALTER TABLE tabs ADD COLUMN IF NOT EXISTS icon_name TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS audit_log (
      id     TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      detail TEXT,
      actor  TEXT,
      at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint    TEXT PRIMARY KEY,
      p256dh      TEXT NOT NULL,
      auth        TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS voucher_logs (
      id                   TEXT PRIMARY KEY,
      accreditation_number TEXT NOT NULL,
      voucher_id           TEXT,
      action               TEXT NOT NULL,          -- 'GENERATED' | 'REDEEMED'
      shift_window         TEXT,                   -- the meal type (Lunch/Dinner/Meal)
      location             TEXT,
      scanned_by           TEXT,
      "timestamp"          TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_voucher_logs_acr ON voucher_logs (accreditation_number);
    CREATE TABLE IF NOT EXISTS staff_accounts (
      id             TEXT PRIMARY KEY,
      username       TEXT NOT NULL UNIQUE,
      password_hash  TEXT NOT NULL,
      password_salt  TEXT NOT NULL,
      role           TEXT NOT NULL DEFAULT 'volunteer',
      venue_id       TEXT NOT NULL,
      venue_name     TEXT NOT NULL,
      active         BOOLEAN NOT NULL DEFAULT true,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS staff_sessions (
      token       TEXT PRIMARY KEY,
      staff_id    TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at  TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_staff_sessions_staff ON staff_sessions (staff_id);
    CREATE TABLE IF NOT EXISTS venue_daily_quotas (
      id               TEXT PRIMARY KEY,
      venue_id         TEXT NOT NULL,
      date             TEXT NOT NULL,
      meal_type        TEXT NOT NULL,
      allocated_limit  INTEGER NOT NULL DEFAULT 0,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_venue_quota UNIQUE (venue_id, date, meal_type)
    );
    CREATE INDEX IF NOT EXISTS idx_venue_quotas_date ON venue_daily_quotas (date);
    CREATE TABLE IF NOT EXISTS venue_matchdays (
      id         TEXT PRIMARY KEY,
      venue_id   TEXT NOT NULL,
      date       TEXT NOT NULL,
      note       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_matchday UNIQUE (venue_id, date)
    );
    CREATE INDEX IF NOT EXISTS idx_matchdays_date ON venue_matchdays (date);
  `);
}

async function seedIfEmpty() {
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM locations');
  if (rows[0].n > 0) return;

  const seed = getSeedData();
  console.log('[store:postgres] Empty database — seeding reference data.');

  await q(
    'INSERT INTO meta (id, event, city, subtitle) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO NOTHING',
    [seed.meta.event, seed.meta.city, seed.meta.subtitle]
  );

  for (const l of seed.locations) {
    await q(
      'INSERT INTO locations (id, name, type, zone, "window") VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',
      [l.id, l.name, l.type, l.zone, l.window]
    );
  }
  for (const u of seed.users) {
    await q(
      'INSERT INTO users (email, accreditation_number, created_at) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING',
      [u.email, u.accreditationNumber, u.createdAt]
    );
  }
  for (const n of seed.news) {
    await q(
      'INSERT INTO news (id, title, body, category, pinned, timestamp) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING',
      [n.id, n.title, n.body, n.category, n.pinned, n.timestamp]
    );
  }
  for (const p of seed.pressConferences) {
    await q(
      'INSERT INTO press_conferences (id, date, time, team, room, status, note, languages) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING',
      [p.id, p.date, p.time, p.team, p.room, p.status, p.note, JSON.stringify(p.languages || [])]
    );
  }
  for (const t of seed.transport) {
    await q(
      'INSERT INTO transport (id, route, type, "from", "to", frequency, first_departure, last_departure, duration, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING',
      [t.id, t.route, t.type, t.from, t.to, t.frequency, t.firstDeparture, t.lastDeparture, t.duration, t.notes]
    );
  }
}

// Seed default categories independently, so databases provisioned before the
// categories feature existed still get the defaults on the next boot.
async function seedCategoriesIfEmpty() {
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM categories');
  if (rows[0].n > 0) return;
  for (const c of getSeedData().categories) {
    await q('INSERT INTO categories (id, name, color) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING', [c.id, c.name, c.color]);
  }
}

// Seed default teams / rooms independently, so databases provisioned before
// these master lists existed still get the defaults on the next boot.
async function seedTeamsIfEmpty() {
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM teams');
  if (rows[0].n > 0) return;
  for (const t of getSeedData().teams || []) {
    await q('INSERT INTO teams (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [t.id, t.name]);
  }
}

async function seedRoomsIfEmpty() {
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM rooms');
  if (rows[0].n > 0) return;
  for (const r of getSeedData().rooms || []) {
    await q('INSERT INTO rooms (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [r.id, r.name]);
  }
}

// ---- row mappers ------------------------------------------------------------

const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : v);

function toVoucher(r) {
  if (!r) return null;
  return {
    id: r.id,
    email: r.email,
    accreditationNumber: r.accreditation_number,
    locationId: r.location_id,
    locationName: r.location_name,
    locationType: r.location_type,
    mealType: r.meal_type,
    date: r.date,
    status: r.status,
    issuedAt: iso(r.issued_at),
    redeemedAt: iso(r.redeemed_at),
  };
}

function toUser(r) {
  return r ? { email: r.email, accreditationNumber: r.accreditation_number, createdAt: iso(r.created_at) } : null;
}

/** Parse a `translations` TEXT column back to an object; {} on missing/bad. */
function parseTr(raw) {
  if (!raw) return {};
  try { const v = JSON.parse(raw); return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}; }
  catch (e) { return {}; }
}

function toNews(r) {
  let attachments = [];
  try { attachments = r.attachments ? JSON.parse(r.attachments) : []; } catch (e) { attachments = []; }
  return { id: r.id, title: r.title, body: r.body, category: r.category, pinned: r.pinned, timestamp: iso(r.timestamp), attachments, translations: parseTr(r.translations) };
}

function toTransport(r) {
  return {
    id: r.id, route: r.route, type: r.type, from: r.from, to: r.to,
    frequency: r.frequency, firstDeparture: r.first_departure, lastDeparture: r.last_departure,
    duration: r.duration, notes: r.notes, translations: parseTr(r.translations),
  };
}

// ---- meta -------------------------------------------------------------------

async function getMeta() {
  const { rows } = await q('SELECT event, city, subtitle FROM meta WHERE id = 1');
  return rows[0] || getSeedData().meta;
}

// ---- locations --------------------------------------------------------------

// Row-to-object mapper: turns the caterers / languages JSON strings into real
// arrays, and normalises `active` (default true when the row predates that
// column). Callers get the same shape file-store returns.
function locFromRow(r) {
  if (!r) return null;
  const parseJsonArr = (v) => {
    if (Array.isArray(v)) return v;
    if (!v) return [];
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch (e) { return []; }
  };
  return {
    id: r.id, name: r.name, type: r.type, zone: r.zone, window: r.window,
    code: r.code || '',
    caterers: parseJsonArr(r.caterers),
    languages: parseJsonArr(r.languages),
    active: r.active !== false,
  };
}

async function listLocations() {
  const { rows } = await q('SELECT * FROM locations ORDER BY type, name');
  return rows.map(locFromRow);
}

async function getLocation(id) {
  const { rows } = await q('SELECT * FROM locations WHERE id = $1', [id]);
  return rows[0] ? locFromRow(rows[0]) : null;
}

async function createLocation(loc) {
  await q(
    'INSERT INTO locations (id, name, type, zone, "window", code, caterers, languages, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [
      loc.id, loc.name, loc.type, loc.zone, loc.window,
      loc.code || null,
      JSON.stringify(Array.isArray(loc.caterers) ? loc.caterers : []),
      JSON.stringify(Array.isArray(loc.languages) ? loc.languages : []),
      loc.active !== false,
    ]
  );
  return loc;
}

async function updateLocation(id, fields) {
  const allowed = ['name', 'type', 'zone', 'window', 'code', 'active'];
  const sets = [];
  const vals = [];
  for (const f of allowed) {
    if (fields[f] !== undefined) {
      vals.push(f === 'code' ? (fields[f] || null) : fields[f]);
      sets.push(`"${f}" = $${vals.length}`);
    }
  }
  // Array fields are persisted as JSON strings.
  for (const f of ['caterers', 'languages']) {
    if (fields[f] !== undefined) {
      vals.push(JSON.stringify(Array.isArray(fields[f]) ? fields[f] : []));
      sets.push(`"${f}" = $${vals.length}`);
    }
  }
  if (!sets.length) return getLocation(id);
  vals.push(id);
  const { rows } = await q(`UPDATE locations SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] ? locFromRow(rows[0]) : null;
}

async function deleteLocation(id) {
  const { rowCount } = await q('DELETE FROM locations WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- users ------------------------------------------------------------------

async function getUserByEmail(email) {
  const { rows } = await q('SELECT * FROM users WHERE email = $1', [email]);
  return toUser(rows[0]);
}

async function createUser(user) {
  await q('INSERT INTO users (email, accreditation_number, created_at) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING', [
    user.email, user.accreditationNumber, user.createdAt,
  ]);
  return user;
}

async function listUsers() {
  const { rows } = await q('SELECT * FROM users');
  return rows.map(toUser);
}

async function countUsers() {
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM users');
  return rows[0].n;
}

// ---- vouchers ---------------------------------------------------------------

async function createVoucher(v) {
  try {
    await q(
      `INSERT INTO vouchers
         (id, email, accreditation_number, location_id, location_name, location_type, meal_type, date, status, issued_at, redeemed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [v.id, v.email, v.accreditationNumber, v.locationId, v.locationName, v.locationType, v.mealType, v.date, v.status, v.issuedAt, v.redeemedAt]
    );
    return v;
  } catch (err) {
    if (err.code === '23505') {
      const e = new Error('Duplicate voucher');
      e.code = 'DUP_VOUCHER';
      throw e;
    }
    throw err;
  }
}

async function getVoucher(id) {
  const { rows } = await q('SELECT * FROM vouchers WHERE id = $1', [id]);
  return toVoucher(rows[0]);
}

async function findDayVouchers({ email, locationId, date }) {
  const { rows } = await q('SELECT * FROM vouchers WHERE email = $1 AND location_id = $2 AND date = $3', [
    email, locationId, date,
  ]);
  return rows.map(toVoucher);
}

async function findUserDayVouchers({ email, date }) {
  const { rows } = await q('SELECT * FROM vouchers WHERE email = $1 AND date = $2 ORDER BY issued_at ASC', [
    email, date,
  ]);
  return rows.map(toVoucher);
}

async function redeemVoucher(id, atIso) {
  const { rows } = await q(
    "UPDATE vouchers SET status = 'Redeemed', redeemed_at = $2 WHERE id = $1 AND status = 'Pending' RETURNING *",
    [id, atIso]
  );
  return toVoucher(rows[0]) || null;
}

async function listVouchers() {
  const { rows } = await q('SELECT * FROM vouchers ORDER BY issued_at ASC');
  return rows.map(toVoucher);
}

async function expireStale(today) {
  await q("UPDATE vouchers SET status = 'Expired' WHERE status = 'Pending' AND date < $1", [today]);
}

/** Wipe every voucher (Pending, Redeemed and Expired). Returns the count removed. */
async function resetVouchers() {
  const { rowCount } = await q('DELETE FROM vouchers');
  return rowCount;
}

// ---- news -------------------------------------------------------------------

async function listNews() {
  const { rows } = await q('SELECT * FROM news');
  return rows.map(toNews);
}

async function createNews(item) {
  await q('INSERT INTO news (id, title, body, category, pinned, timestamp, attachments, translations) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
    item.id, item.title, item.body, item.category, item.pinned, item.timestamp, JSON.stringify(item.attachments || []), JSON.stringify(item.translations || {}),
  ]);
  return item;
}

async function updateNews(id, fields) {
  // attachments and translations are stored as JSON text — serialize if present.
  if (fields.attachments !== undefined) fields = { ...fields, attachments: JSON.stringify(fields.attachments) };
  if (fields.translations !== undefined) fields = { ...fields, translations: JSON.stringify(fields.translations) };
  const allowed = ['title', 'body', 'category', 'pinned', 'attachments', 'translations'];
  const sets = [];
  const vals = [];
  for (const f of allowed) {
    if (fields[f] !== undefined) {
      vals.push(fields[f]);
      sets.push(`"${f}" = $${vals.length}`);
    }
  }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM news WHERE id = $1', [id]);
    return rows[0] ? toNews(rows[0]) : null;
  }
  vals.push(id);
  const { rows } = await q(`UPDATE news SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] ? toNews(rows[0]) : null;
}

async function deleteNews(id) {
  const { rowCount } = await q('DELETE FROM news WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- press conferences ------------------------------------------------------

function pressRow(r) {
  let languages = [];
  try { languages = r.languages ? JSON.parse(r.languages) : []; } catch (e) { languages = []; }
  return { ...r, languages, translations: parseTr(r.translations) };
}

async function listPress() {
  const { rows } = await q('SELECT * FROM press_conferences');
  return rows.map(pressRow);
}

async function createPress(item) {
  await q('INSERT INTO press_conferences (id, date, time, team, room, status, note, languages, translations) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
    item.id, item.date, item.time, item.team, item.room, item.status, item.note, JSON.stringify(item.languages || []), JSON.stringify(item.translations || {}),
  ]);
  return item;
}

async function updatePress(id, fields) {
  // languages / translations are stored as JSON text — serialize if present.
  if (fields.languages !== undefined) fields = { ...fields, languages: JSON.stringify(fields.languages) };
  if (fields.translations !== undefined) fields = { ...fields, translations: JSON.stringify(fields.translations) };
  const allowed = ['date', 'time', 'team', 'room', 'status', 'note', 'languages', 'translations'];
  const sets = [];
  const vals = [];
  for (const f of allowed) {
    if (fields[f] !== undefined) {
      vals.push(fields[f]);
      sets.push(`"${f}" = $${vals.length}`);
    }
  }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM press_conferences WHERE id = $1', [id]);
    return rows[0] ? pressRow(rows[0]) : null;
  }
  vals.push(id);
  const { rows } = await q(`UPDATE press_conferences SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] ? pressRow(rows[0]) : null;
}

async function deletePress(id) {
  const { rowCount } = await q('DELETE FROM press_conferences WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- transport --------------------------------------------------------------

async function listTransport() {
  const { rows } = await q('SELECT * FROM transport');
  return rows.map(toTransport);
}

async function createTransport(item) {
  await q(
    'INSERT INTO transport (id, route, type, "from", "to", frequency, first_departure, last_departure, duration, notes, translations) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [item.id, item.route, item.type, item.from, item.to, item.frequency, item.firstDeparture, item.lastDeparture, item.duration, item.notes, JSON.stringify(item.translations || {})]
  );
  return item;
}

async function updateTransport(id, fields) {
  // translations is stored as JSON text — serialize if present.
  if (fields.translations !== undefined) fields = { ...fields, translations: JSON.stringify(fields.translations) };
  // Maps JS field -> SQL column (quoting reserved words, snake_casing the rest).
  const colMap = {
    route: 'route', type: 'type', from: '"from"', to: '"to"', frequency: 'frequency',
    firstDeparture: 'first_departure', lastDeparture: 'last_departure', duration: 'duration', notes: 'notes',
    translations: 'translations',
  };
  const sets = [];
  const vals = [];
  for (const [f, col] of Object.entries(colMap)) {
    if (fields[f] !== undefined) {
      vals.push(fields[f]);
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM transport WHERE id = $1', [id]);
    return rows[0] ? toTransport(rows[0]) : null;
  }
  vals.push(id);
  const { rows } = await q(`UPDATE transport SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] ? toTransport(rows[0]) : null;
}

async function deleteTransport(id) {
  const { rowCount } = await q('DELETE FROM transport WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- categories -------------------------------------------------------------

async function listCategories() {
  const { rows } = await q('SELECT * FROM categories ORDER BY name');
  return rows;
}

async function createCategory(item) {
  await q('INSERT INTO categories (id, name, color) VALUES ($1,$2,$3)', [item.id, item.name, item.color]);
  return item;
}

async function updateCategory(id, fields) {
  const sets = [];
  const vals = [];
  for (const f of ['name', 'color']) {
    if (fields[f] !== undefined) {
      vals.push(fields[f]);
      sets.push(`${f} = $${vals.length}`);
    }
  }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM categories WHERE id = $1', [id]);
    return rows[0] || null;
  }
  vals.push(id);
  const { rows } = await q(`UPDATE categories SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] || null;
}

async function deleteCategory(id) {
  const { rowCount } = await q('DELETE FROM categories WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- teams / rooms (name-only master lists) ---------------------------------

async function listTeams() {
  const { rows } = await q('SELECT * FROM teams ORDER BY name');
  return rows;
}
async function createTeam(item) {
  await q('INSERT INTO teams (id, name, code) VALUES ($1,$2,$3)', [item.id, item.name, item.code || null]);
  return item;
}
async function updateTeam(id, fields) {
  const sets = [];
  const vals = [];
  if (fields.name !== undefined) { vals.push(fields.name); sets.push(`name = $${vals.length}`); }
  if (fields.code !== undefined) { vals.push(fields.code || null); sets.push(`code = $${vals.length}`); }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM teams WHERE id = $1', [id]);
    return rows[0] || null;
  }
  vals.push(id);
  const { rows } = await q(`UPDATE teams SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] || null;
}
async function deleteTeam(id) {
  const { rowCount } = await q('DELETE FROM teams WHERE id = $1', [id]);
  return rowCount > 0;
}

async function listRooms() {
  const { rows } = await q('SELECT * FROM rooms ORDER BY name');
  return rows;
}
async function createRoom(item) {
  await q('INSERT INTO rooms (id, name) VALUES ($1,$2)', [item.id, item.name]);
  return item;
}
async function updateRoom(id, fields) {
  if (fields.name === undefined) {
    const { rows } = await q('SELECT * FROM rooms WHERE id = $1', [id]);
    return rows[0] || null;
  }
  const { rows } = await q('UPDATE rooms SET name = $1 WHERE id = $2 RETURNING *', [fields.name, id]);
  return rows[0] || null;
}
async function deleteRoom(id) {
  const { rowCount } = await q('DELETE FROM rooms WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- custom client-app tabs ---------------------------------------------------

function toTab(r) {
  return { id: r.id, title: r.title, route: r.route, content_type: r.content_type, content: r.content, order: r.order, permissions: r.permissions, iconName: r.icon_name || '' };
}

async function listTabs() {
  const { rows } = await q('SELECT * FROM tabs ORDER BY "order", title');
  return rows.map(toTab);
}

async function createTab(tab) {
  await q('INSERT INTO tabs (id, title, route, content_type, content, "order", permissions, icon_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
    tab.id, tab.title, tab.route, tab.content_type, tab.content, tab.order, tab.permissions, tab.iconName || '',
  ]);
  return tab;
}

async function updateTab(id, fields) {
  const colMap = { title: 'title', route: 'route', content_type: 'content_type', content: 'content', order: '"order"', permissions: 'permissions', iconName: 'icon_name' };
  const sets = [];
  const vals = [];
  for (const [f, col] of Object.entries(colMap)) {
    if (fields[f] !== undefined) {
      vals.push(fields[f]);
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM tabs WHERE id = $1', [id]);
    return rows[0] ? toTab(rows[0]) : null;
  }
  vals.push(id);
  const { rows } = await q(`UPDATE tabs SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] ? toTab(rows[0]) : null;
}

async function deleteTab(id) {
  const { rowCount } = await q('DELETE FROM tabs WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- audit log (admin actions) ------------------------------------------------

async function addAudit(entry) {
  await q('INSERT INTO audit_log (id, action, detail, actor, at) VALUES ($1,$2,$3,$4,$5)', [
    entry.id, entry.action, entry.detail, entry.actor, entry.at,
  ]);
  return entry;
}

async function listAudit(limit = 30) {
  const { rows } = await q('SELECT * FROM audit_log ORDER BY at DESC LIMIT $1', [limit]);
  return rows.map((r) => ({ id: r.id, action: r.action, detail: r.detail, actor: r.actor, at: iso(r.at) }));
}

// ---- settings (theme) -------------------------------------------------------

async function getSettings() {
  const { rows } = await q('SELECT data FROM settings WHERE id = 1');
  if (!rows[0]) return {};
  try { return JSON.parse(rows[0].data) || {}; } catch (e) { return {}; }
}

async function saveSettings(obj) {
  const data = JSON.stringify(obj || {});
  await q('INSERT INTO settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1', [data]);
  return obj || {};
}

// ---- push subscriptions (Web Push) -------------------------------------------

function toPushSub(r) {
  return { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth }, createdAt: iso(r.created_at) };
}

async function listPushSubscriptions() {
  const { rows } = await q('SELECT * FROM push_subscriptions');
  return rows.map(toPushSub);
}

async function savePushSubscription(sub) {
  await q(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth) VALUES ($1,$2,$3)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = $2, auth = $3`,
    [sub.endpoint, sub.keys.p256dh, sub.keys.auth]
  );
  return sub;
}

async function deletePushSubscription(endpoint) {
  const { rowCount } = await q('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  return rowCount > 0;
}

// ---- voucher logs (transactional audit trail) --------------------------------

function toVoucherLog(r) {
  return {
    id: r.id,
    accreditationNumber: r.accreditation_number,
    voucherId: r.voucher_id,
    action: r.action,
    shiftWindow: r.shift_window,
    location: r.location,
    scannedBy: r.scanned_by,
    timestamp: iso(r.timestamp),
  };
}

async function addVoucherLog(entry) {
  await q(
    `INSERT INTO voucher_logs (id, accreditation_number, voucher_id, action, shift_window, location, scanned_by, "timestamp")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [entry.id, entry.accreditationNumber, entry.voucherId, entry.action, entry.shiftWindow, entry.location, entry.scannedBy, entry.timestamp]
  );
  return entry;
}

async function listVoucherLogsByAccreditation(accreditationNumber) {
  const { rows } = await q(
    'SELECT * FROM voucher_logs WHERE accreditation_number = $1 ORDER BY "timestamp" DESC',
    [accreditationNumber]
  );
  return rows.map(toVoucherLog);
}

async function findActiveVouchersByAccreditation({ accreditationNumber, date }) {
  const { rows } = await q(
    "SELECT * FROM vouchers WHERE accreditation_number = $1 AND date = $2 AND status = 'Pending' ORDER BY issued_at ASC",
    [accreditationNumber, date]
  );
  return rows.map(toVoucher);
}

async function findAcrMealVouchers({ accreditationNumber, locationId, mealType, date }) {
  const { rows } = await q(
    'SELECT * FROM vouchers WHERE accreditation_number = $1 AND location_id = $2 AND meal_type = $3 AND date = $4',
    [accreditationNumber, locationId, mealType, date]
  );
  return rows.map(toVoucher);
}

// ---- staff accounts (venue-scoped volunteers / caterers) --------------------

function toStaff(r) {
  if (!r) return null;
  return {
    id: r.id,
    username: r.username,
    passwordHash: r.password_hash,
    passwordSalt: r.password_salt,
    role: r.role,
    venueId: r.venue_id,
    venueName: r.venue_name,
    active: r.active,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

async function listStaffAccounts() {
  const { rows } = await q('SELECT * FROM staff_accounts ORDER BY username');
  return rows.map(toStaff);
}

async function getStaffAccount(id) {
  const { rows } = await q('SELECT * FROM staff_accounts WHERE id = $1', [id]);
  return toStaff(rows[0]);
}

async function getStaffAccountByUsername(username) {
  const u = String(username || '').trim().toLowerCase();
  const { rows } = await q('SELECT * FROM staff_accounts WHERE lower(username) = $1', [u]);
  return toStaff(rows[0]);
}

async function createStaffAccount(a) {
  await q(
    `INSERT INTO staff_accounts (id, username, password_hash, password_salt, role, venue_id, venue_name, active, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [a.id, a.username, a.passwordHash, a.passwordSalt, a.role, a.venueId, a.venueName, a.active !== false, a.createdAt, a.updatedAt || a.createdAt]
  );
  return a;
}

async function updateStaffAccount(id, fields) {
  const colMap = {
    username: 'username', passwordHash: 'password_hash', passwordSalt: 'password_salt',
    role: 'role', venueId: 'venue_id', venueName: 'venue_name', active: 'active',
    updatedAt: 'updated_at',
  };
  const sets = []; const vals = [];
  for (const [f, col] of Object.entries(colMap)) {
    if (fields[f] !== undefined) { vals.push(fields[f]); sets.push(`${col} = $${vals.length}`); }
  }
  if (!sets.length) return getStaffAccount(id);
  vals.push(id);
  const { rows } = await q(`UPDATE staff_accounts SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return toStaff(rows[0]);
}

async function deleteStaffAccount(id) {
  await q('DELETE FROM staff_sessions WHERE staff_id = $1', [id]);
  const { rowCount } = await q('DELETE FROM staff_accounts WHERE id = $1', [id]);
  return rowCount > 0;
}

async function createStaffSession(s) {
  await q(
    'INSERT INTO staff_sessions (token, staff_id, created_at, expires_at) VALUES ($1,$2,$3,$4)',
    [s.token, s.staffId, s.createdAt, s.expiresAt]
  );
  return s;
}

async function getStaffSession(token) {
  const { rows } = await q('SELECT * FROM staff_sessions WHERE token = $1', [token]);
  const r = rows[0];
  return r ? { token: r.token, staffId: r.staff_id, createdAt: iso(r.created_at), expiresAt: iso(r.expires_at) } : null;
}

async function deleteStaffSession(token) {
  const { rowCount } = await q('DELETE FROM staff_sessions WHERE token = $1', [token]);
  return rowCount > 0;
}

async function pruneStaffSessions(nowIso) {
  await q('DELETE FROM staff_sessions WHERE expires_at <= $1', [nowIso || new Date().toISOString()]);
}

// ---- venue daily quotas + matchdays -----------------------------------------

function toQuota(r) {
  if (!r) return null;
  return {
    id: r.id, venueId: r.venue_id, date: r.date, mealType: r.meal_type,
    allocatedLimit: r.allocated_limit,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}
function toMatchday(r) {
  if (!r) return null;
  return { id: r.id, venueId: r.venue_id, date: r.date, note: r.note || '', createdAt: iso(r.created_at) };
}

async function listVenueQuotas(filter) {
  filter = filter || {};
  if (filter.date) {
    const { rows } = await q('SELECT * FROM venue_daily_quotas WHERE date = $1 ORDER BY venue_id, meal_type', [filter.date]);
    return rows.map(toQuota);
  }
  if (filter.venueId) {
    const { rows } = await q('SELECT * FROM venue_daily_quotas WHERE venue_id = $1 ORDER BY date, meal_type', [filter.venueId]);
    return rows.map(toQuota);
  }
  const { rows } = await q('SELECT * FROM venue_daily_quotas ORDER BY date, venue_id, meal_type');
  return rows.map(toQuota);
}

async function getVenueQuota({ venueId, date, mealType }) {
  const { rows } = await q(
    'SELECT * FROM venue_daily_quotas WHERE venue_id = $1 AND date = $2 AND meal_type = $3',
    [venueId, date, mealType]
  );
  return toQuota(rows[0]);
}

async function upsertVenueQuota({ venueId, date, mealType, allocatedLimit }) {
  const id = 'VQ-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  const { rows } = await q(
    `INSERT INTO venue_daily_quotas (id, venue_id, date, meal_type, allocated_limit)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (venue_id, date, meal_type)
       DO UPDATE SET allocated_limit = EXCLUDED.allocated_limit, updated_at = now()
     RETURNING *`,
    [id, venueId, date, mealType, allocatedLimit]
  );
  return toQuota(rows[0]);
}

async function topupVenueQuota({ venueId, date, mealType, amount }) {
  const id = 'VQ-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  const { rows } = await q(
    `INSERT INTO venue_daily_quotas (id, venue_id, date, meal_type, allocated_limit)
     VALUES ($1,$2,$3,$4,GREATEST(0, $5))
     ON CONFLICT (venue_id, date, meal_type)
       DO UPDATE SET allocated_limit = GREATEST(0, venue_daily_quotas.allocated_limit + $5), updated_at = now()
     RETURNING *`,
    [id, venueId, date, mealType, amount]
  );
  return toQuota(rows[0]);
}

async function deleteVenueQuota(id) {
  const { rowCount } = await q('DELETE FROM venue_daily_quotas WHERE id = $1', [id]);
  return rowCount > 0;
}

async function countVouchersFor({ venueId, date, mealType }) {
  const { rows } = await q(
    'SELECT COUNT(*)::int AS n FROM vouchers WHERE location_id = $1 AND date = $2 AND meal_type = $3',
    [venueId, date, mealType]
  );
  return rows[0].n;
}

async function listMatchdays(filter) {
  filter = filter || {};
  if (filter.venueId && filter.date) {
    const { rows } = await q('SELECT * FROM venue_matchdays WHERE venue_id = $1 AND date = $2', [filter.venueId, filter.date]);
    return rows.map(toMatchday);
  }
  if (filter.venueId) {
    const { rows } = await q('SELECT * FROM venue_matchdays WHERE venue_id = $1 ORDER BY date', [filter.venueId]);
    return rows.map(toMatchday);
  }
  if (filter.date) {
    const { rows } = await q('SELECT * FROM venue_matchdays WHERE date = $1 ORDER BY venue_id', [filter.date]);
    return rows.map(toMatchday);
  }
  const { rows } = await q('SELECT * FROM venue_matchdays ORDER BY date, venue_id');
  return rows.map(toMatchday);
}

async function hasMatchday({ venueId, date }) {
  const { rows } = await q('SELECT 1 FROM venue_matchdays WHERE venue_id = $1 AND date = $2 LIMIT 1', [venueId, date]);
  return rows.length > 0;
}

async function addMatchday({ venueId, date, note }) {
  const id = 'MD-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  const { rows } = await q(
    `INSERT INTO venue_matchdays (id, venue_id, date, note) VALUES ($1,$2,$3,$4)
     ON CONFLICT (venue_id, date) DO UPDATE SET note = COALESCE(NULLIF(EXCLUDED.note,''), venue_matchdays.note)
     RETURNING *`,
    [id, venueId, date, String(note || '')]
  );
  return toMatchday(rows[0]);
}

async function updateMatchday(id, updates) {
  const sets = [];
  const params = [];
  if (updates && typeof updates.date === 'string') { params.push(updates.date); sets.push(`date = $${params.length}`); }
  if (updates && typeof updates.note === 'string') { params.push(updates.note.slice(0, 140)); sets.push(`note = $${params.length}`); }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM venue_matchdays WHERE id = $1', [id]);
    return rows[0] ? toMatchday(rows[0]) : null;
  }
  params.push(id);
  try {
    const { rows } = await q(`UPDATE venue_matchdays SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    return rows[0] ? toMatchday(rows[0]) : null;
  } catch (e) {
    if (e && e.code === '23505') { const err = new Error('A matchday already exists for that stadium on that date.'); err.code = 'DUPLICATE'; throw err; }
    throw e;
  }
}

async function deleteMatchday(id) {
  const { rowCount } = await q('DELETE FROM venue_matchdays WHERE id = $1', [id]);
  return rowCount > 0;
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
