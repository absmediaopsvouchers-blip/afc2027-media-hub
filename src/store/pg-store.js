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
    -- Live operational state of a shuttle route, and the discrete departures a
    -- client can ask to be reminded about. first_departure / last_departure /
    -- frequency above stay as the human-readable summary; departures is the
    -- machine-readable list the sweeper and the subscriptions key on.
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ON_TIME';
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS status_note TEXT NOT NULL DEFAULT '';
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS departures TEXT NOT NULL DEFAULT '[]';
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
  await migrateHubFeatures();
}

/**
 * Media Hub feature expansion: Client Hub profiles & corrections, matches,
 * Media Tribune / Pitch Photo Position inventory and bookings, match VAPPs,
 * the training-sites schedule, and shuttle departure push subscriptions.
 *
 * Mirrors the DDL documented in schema.sql. Kept in its own statement batch so
 * the original migrate() block stays readable and diffable.
 *
 * References to locations(id) / transport(id) are intentionally plain TEXT with
 * an index rather than foreign keys — matching venue_matchdays above — so that
 * deleting an admin-managed venue can never fail on a constraint, and so the
 * file and Mongo backends stay at exact parity. FKs are used only *within* this
 * feature set, where cascade cleanup of a deleted match is what we want.
 */
async function migrateHubFeatures() {
  await q(`
    CREATE TABLE IF NOT EXISTS client_profiles (
      accreditation_number TEXT PRIMARY KEY,
      email                TEXT NOT NULL UNIQUE,
      full_name            TEXT NOT NULL DEFAULT '',
      organization         TEXT NOT NULL DEFAULT '',
      category             TEXT NOT NULL DEFAULT '',
      priority_tier        INTEGER NOT NULL DEFAULT 99,
      is_photographer      BOOLEAN NOT NULL DEFAULT false,
      locker_code          TEXT,
      locker_venue_id      TEXT,
      gift_collected       BOOLEAN NOT NULL DEFAULT false,
      gift_collected_at    TIMESTAMPTZ,
      photo_bib_number     TEXT,
      meo_synced_at        TIMESTAMPTZ,
      raw_meo_payload      TEXT NOT NULL DEFAULT '{}',
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_client_profiles_email ON client_profiles (email);

    -- email is stored TRIM(LOWER(...))-normalized, so the UNIQUE above really
    -- does mean "one address, one accreditation". Rows written before that rule
    -- are normalized here. Two accreditations whose addresses differ only in
    -- case or padding would collide on the way, so those are left exactly as
    -- they are for an admin to resolve: a boot must never fail on old data.
    UPDATE client_profiles p
       SET email = trim(lower(p.email))
     WHERE p.email <> trim(lower(p.email))
       AND NOT EXISTS (
         SELECT 1 FROM client_profiles o
          WHERE o.accreditation_number <> p.accreditation_number
            AND o.email = trim(lower(p.email))
       );

    -- Opaque bearer sessions for the client PWA, mirroring staff_sessions.
    -- accreditation_number is plain TEXT rather than a foreign key, matching
    -- staff_sessions.staff_id: a session that outlives its profile simply
    -- fails the profile lookup in requireClient, which is what we want, and no
    -- profile delete can ever fail on a constraint.
    -- News document attachments (PDF / Word). The bytes are a BYTEA column
    -- rather than a file on disk because Railway's container filesystem is
    -- ephemeral: a file written beside the app is gone after the next deploy,
    -- and every download would 404 from then on. news.attachments keeps the
    -- metadata list the feed serves; this table keeps the content.
    CREATE TABLE IF NOT EXISTS news_attachments (
      id         TEXT PRIMARY KEY,
      news_id    TEXT NOT NULL REFERENCES news(id) ON DELETE CASCADE,
      name       TEXT NOT NULL DEFAULT '',
      mime_type  TEXT NOT NULL,
      byte_size  INTEGER NOT NULL DEFAULT 0,
      sha256     TEXT NOT NULL DEFAULT '',
      content    BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_news_attachments_news ON news_attachments (news_id);

    CREATE TABLE IF NOT EXISTS client_sessions (
      token                TEXT PRIMARY KEY,
      accreditation_number TEXT NOT NULL,
      email                TEXT NOT NULL DEFAULT '',
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at           TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_client_sessions_acr ON client_sessions (accreditation_number);

    CREATE TABLE IF NOT EXISTS client_credentials (
      accreditation_number TEXT PRIMARY KEY,
      password_hash        TEXT NOT NULL,
      password_salt        TEXT NOT NULL,
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS profile_correction_requests (
      id                   TEXT PRIMARY KEY,
      accreditation_number TEXT NOT NULL,
      email                TEXT NOT NULL DEFAULT '',
      field_name           TEXT NOT NULL,
      current_value        TEXT,
      requested_value      TEXT NOT NULL,
      reason               TEXT NOT NULL DEFAULT '',
      submitted_by_role    TEXT NOT NULL DEFAULT 'client',
      submitted_by_actor   TEXT NOT NULL DEFAULT '',
      status               TEXT NOT NULL DEFAULT 'PENDING',
      reviewed_by          TEXT,
      reviewed_at          TIMESTAMPTZ,
      review_note          TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_correction_per_field
      ON profile_correction_requests (accreditation_number, field_name)
      WHERE status = 'PENDING';
    CREATE INDEX IF NOT EXISTS idx_corrections_acr ON profile_correction_requests (accreditation_number);
    CREATE INDEX IF NOT EXISTS idx_corrections_status ON profile_correction_requests (status);

    CREATE TABLE IF NOT EXISTS matches (
      id             TEXT PRIMARY KEY,
      match_code     TEXT NOT NULL UNIQUE,
      home_team      TEXT NOT NULL DEFAULT '',
      away_team      TEXT NOT NULL DEFAULT '',
      venue_id       TEXT NOT NULL,
      match_date     TEXT NOT NULL,
      kickoff_at     TIMESTAMPTZ,
      booking_status TEXT NOT NULL DEFAULT 'OPEN',
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_matches_date  ON matches (match_date);
    CREATE INDEX IF NOT EXISTS idx_matches_venue ON matches (venue_id);

    CREATE TABLE IF NOT EXISTS seating_ppp_inventory (
      id                      TEXT PRIMARY KEY,
      match_id                TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      venue_id                TEXT NOT NULL,
      inventory_type          TEXT NOT NULL,
      section_or_zone         TEXT NOT NULL DEFAULT '',
      position_code           TEXT NOT NULL,
      allowed_categories_json TEXT NOT NULL DEFAULT '[]',
      min_priority_tier       INTEGER NOT NULL DEFAULT 99,
      capacity                INTEGER NOT NULL DEFAULT 1,
      status                  TEXT NOT NULL DEFAULT 'OPEN',
      CONSTRAINT uq_inventory_spot UNIQUE (match_id, inventory_type, position_code)
    );
    CREATE INDEX IF NOT EXISTS idx_inventory_match ON seating_ppp_inventory (match_id);

    CREATE TABLE IF NOT EXISTS seating_ppp_bookings (
      id                   TEXT PRIMARY KEY,
      match_id             TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      inventory_id         TEXT NOT NULL REFERENCES seating_ppp_inventory(id) ON DELETE CASCADE,
      inventory_type       TEXT NOT NULL,
      accreditation_number TEXT NOT NULL,
      email                TEXT NOT NULL DEFAULT '',
      category_snapshot    TEXT NOT NULL DEFAULT '',
      priority_snapshot    INTEGER NOT NULL DEFAULT 99,
      slot_index           INTEGER NOT NULL DEFAULT 0,
      status               TEXT NOT NULL DEFAULT 'CONFIRMED',
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- One confirmed booking per SLOT of a spot, not per spot. A flat unique
    -- index on inventory_id alone caps every spot at a single booking however
    -- large its capacity, so a capacity-4 tribune block would hand out one seat
    -- and answer SPOT_FULL to the next three. Pairing the spot with a slot
    -- number lets the index express "at most capacity", which is what the
    -- rules layer and the other two backends assume.
    --
    -- The ALTER and the DROP are here for a database that already ran the
    -- earlier version of this migration: CREATE TABLE IF NOT EXISTS would skip
    -- the new column, and CREATE UNIQUE INDEX IF NOT EXISTS would keep the old
    -- one-row-per-spot definition under a name that still exists.
    ALTER TABLE seating_ppp_bookings ADD COLUMN IF NOT EXISTS slot_index INTEGER NOT NULL DEFAULT 0;
    DROP INDEX IF EXISTS uq_confirmed_inventory_spot;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_confirmed_inventory_slot
      ON seating_ppp_bookings (inventory_id, slot_index)
      WHERE status = 'CONFIRMED';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_confirmed_acr_match_type
      ON seating_ppp_bookings (match_id, accreditation_number, inventory_type)
      WHERE status = 'CONFIRMED';
    CREATE INDEX IF NOT EXISTS idx_bookings_acr   ON seating_ppp_bookings (accreditation_number);
    CREATE INDEX IF NOT EXISTS idx_bookings_match ON seating_ppp_bookings (match_id);

    CREATE TABLE IF NOT EXISTS vapp_match_quotas (
      id                TEXT PRIMARY KEY,
      match_id          TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      venue_id          TEXT NOT NULL,
      parking_zone_code TEXT NOT NULL,
      category          TEXT NOT NULL DEFAULT '',
      allocated_limit   INTEGER NOT NULL DEFAULT 0,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_vapp_quota UNIQUE (match_id, venue_id, parking_zone_code, category)
    );

    CREATE TABLE IF NOT EXISTS vapp_requests (
      id                   TEXT PRIMARY KEY,
      match_id             TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      venue_id             TEXT NOT NULL,
      accreditation_number TEXT NOT NULL,
      email                TEXT NOT NULL DEFAULT '',
      category_snapshot    TEXT NOT NULL DEFAULT '',
      priority_snapshot    INTEGER NOT NULL DEFAULT 99,
      parking_zone_code    TEXT NOT NULL,
      vehicle_plate        TEXT,
      notes                TEXT NOT NULL DEFAULT '',
      status               TEXT NOT NULL DEFAULT 'PENDING',
      reviewed_by          TEXT,
      reviewed_at          TIMESTAMPTZ,
      decision_note        TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_active_vapp_per_match
      ON vapp_requests (match_id, accreditation_number)
      WHERE status IN ('PENDING', 'APPROVED');
    CREATE INDEX IF NOT EXISTS idx_vapps_acr    ON vapp_requests (accreditation_number);
    CREATE INDEX IF NOT EXISTS idx_vapps_match  ON vapp_requests (match_id);
    CREATE INDEX IF NOT EXISTS idx_vapps_status ON vapp_requests (status);

    CREATE TABLE IF NOT EXISTS training_sessions (
      id           TEXT PRIMARY KEY,
      date         TEXT NOT NULL,
      start_time   TEXT NOT NULL DEFAULT '',
      end_time     TEXT NOT NULL DEFAULT '',
      team_name    TEXT NOT NULL DEFAULT '',
      location_id  TEXT NOT NULL,
      access_type  TEXT NOT NULL DEFAULT 'FIRST_15_MIN',
      notes        TEXT NOT NULL DEFAULT '',
      translations TEXT NOT NULL DEFAULT '{}',
      status       TEXT NOT NULL DEFAULT 'SCHEDULED',
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_training_date ON training_sessions (date);
    CREATE INDEX IF NOT EXISTS idx_training_loc  ON training_sessions (location_id);

    CREATE TABLE IF NOT EXISTS shuttle_departure_subscriptions (
      id                   TEXT PRIMARY KEY,
      push_endpoint        TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
      accreditation_number TEXT,
      date                 TEXT NOT NULL,
      route_id             TEXT NOT NULL,
      departure_id         TEXT NOT NULL,
      departure_time       TEXT NOT NULL,
      lead_minutes         INTEGER NOT NULL DEFAULT 15,
      notified_lead_at     TIMESTAMPTZ,
      last_notified_status TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_departure_sub UNIQUE (push_endpoint, date, route_id, departure_id)
    );
    CREATE INDEX IF NOT EXISTS idx_dep_subs_date  ON shuttle_departure_subscriptions (date);
    CREATE INDEX IF NOT EXISTS idx_dep_subs_route ON shuttle_departure_subscriptions (route_id, date);

    ALTER TABLE transport ADD COLUMN IF NOT EXISTS route_code              TEXT;
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS origin_label            TEXT;
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS destination_label       TEXT;
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS origin_location_id      TEXT;
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS destination_location_id TEXT;
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS status      TEXT NOT NULL DEFAULT 'ON_TIME';
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS status_note TEXT NOT NULL DEFAULT '';
    ALTER TABLE transport ADD COLUMN IF NOT EXISTS departures_json TEXT NOT NULL DEFAULT '[]';

    ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS accreditation_number TEXT;
    ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS follows JSONB NOT NULL DEFAULT '[]'::jsonb;
    CREATE INDEX IF NOT EXISTS idx_push_subs_acr ON push_subscriptions (accreditation_number);

    CREATE TABLE IF NOT EXISTS ticket_alert_log (
      key                  TEXT PRIMARY KEY,
      kind                 TEXT NOT NULL DEFAULT '',
      match_id             TEXT NOT NULL DEFAULT '',
      accreditation_number TEXT NOT NULL DEFAULT '',
      tier                 INTEGER,
      sent_at              TIMESTAMPTZ NOT NULL DEFAULT now()
    );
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
  let departures = [];
  try { departures = r.departures ? JSON.parse(r.departures) : []; } catch (e) { departures = []; }
  return {
    id: r.id, route: r.route, type: r.type, from: r.from, to: r.to,
    frequency: r.frequency, firstDeparture: r.first_departure, lastDeparture: r.last_departure,
    duration: r.duration, notes: r.notes, translations: parseTr(r.translations),
    status: r.status || 'ON_TIME',
    statusNote: r.status_note || '',
    statusUpdatedAt: iso(r.status_updated_at),
    departures: Array.isArray(departures) ? departures : [],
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
    'INSERT INTO transport (id, route, type, "from", "to", frequency, first_departure, last_departure, duration, notes, translations, departures) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [item.id, item.route, item.type, item.from, item.to, item.frequency, item.firstDeparture, item.lastDeparture, item.duration, item.notes, JSON.stringify(item.translations || {}), JSON.stringify(Array.isArray(item.departures) ? item.departures : [])]
  );
  return item;
}

async function updateTransport(id, fields) {
  // translations and departures are stored as JSON text — serialize if present.
  if (fields.translations !== undefined) fields = { ...fields, translations: JSON.stringify(fields.translations) };
  if (fields.departures !== undefined) {
    fields = { ...fields, departures: JSON.stringify(Array.isArray(fields.departures) ? fields.departures : []) };
  }
  // Maps JS field -> SQL column (quoting reserved words, snake_casing the rest).
  const colMap = {
    route: 'route', type: 'type', from: '"from"', to: '"to"', frequency: 'frequency',
    firstDeparture: 'first_departure', lastDeparture: 'last_departure', duration: 'duration', notes: 'notes',
    translations: 'translations', departures: 'departures',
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
  return {
    endpoint: r.endpoint,
    keys: { p256dh: r.p256dh, auth: r.auth },
    accreditationNumber: r.accreditation_number || null,
    follows: Array.isArray(r.follows) ? r.follows : [],
    createdAt: iso(r.created_at),
  };
}

async function getPushSubscription(endpoint) {
  const { rows } = await q('SELECT * FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  return rows[0] ? toPushSub(rows[0]) : null;
}

/** Tie a browser's subscription to a My Hub client, or untie it (null). */
/**
 * Replace what this browser follows (routes, teams, sites, matches) for the
 * "starting soon" alerts. The list is validated by the route before it lands.
 * @returns {Promise<boolean>} false when the browser has no subscription here
 */
async function setPushFollows(endpoint, follows) {
  const { rowCount } = await q(
    'UPDATE push_subscriptions SET follows = $2::jsonb WHERE endpoint = $1',
    [endpoint, JSON.stringify(Array.isArray(follows) ? follows : [])]
  );
  return rowCount > 0;
}

async function linkPushSubscription(endpoint, accreditationNumber) {
  const { rowCount } = await q(
    'UPDATE push_subscriptions SET accreditation_number = $2 WHERE endpoint = $1',
    [endpoint, accreditationNumber || null]
  );
  return rowCount > 0;
}

/** Insert-if-absent: true only for the call that recorded this alert. */
async function claimTicketAlert(key, entry) {
  const e = entry || {};
  const { rowCount } = await q(
    `INSERT INTO ticket_alert_log (key, kind, match_id, accreditation_number, tier)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING`,
    [key, e.kind || '', e.matchId || '', e.acr || '', e.tier == null ? null : Number(e.tier)]
  );
  return rowCount > 0;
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

// =============================================================================
//  Media Hub feature expansion — Client Hub, bookings, VAPPs, training, shuttles
// =============================================================================

/** Short random id with a domain prefix, matching the VQ-/MD- style above. */
function rid(prefix) {
  return prefix + '-' + Math.random().toString(36).slice(2, 10).toUpperCase();
}

/** Parse a JSON array TEXT column; [] on missing/bad. */
function parseArr(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch (e) { return []; }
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
 * Profile fields a correction request may target, mapped to their column.
 * Server-side whitelist: an approved request can only ever write one of these,
 * so a crafted field_name can never reach priority_tier or is_photographer.
 */
const CORRECTABLE_COLUMNS = {
  full_name: 'full_name',
  organization: 'organization',
  category: 'category',
  locker_code: 'locker_code',
  gift_collected: 'gift_collected',
  photo_bib_number: 'photo_bib_number',
};

function toClientProfile(r) {
  if (!r) return null;
  return {
    accreditationNumber: r.accreditation_number,
    email: r.email,
    fullName: r.full_name || '',
    organization: r.organization || '',
    category: r.category || '',
    priorityTier: r.priority_tier == null ? 99 : Number(r.priority_tier),
    isPhotographer: r.is_photographer === true,
    lockerCode: r.locker_code || null,
    lockerVenueId: r.locker_venue_id || null,
    giftCollected: r.gift_collected === true,
    giftCollectedAt: iso(r.gift_collected_at),
    photoBibNumber: r.photo_bib_number || null,
    meoSyncedAt: iso(r.meo_synced_at),
    rawMeoPayload: parseTr(r.raw_meo_payload),
    updatedAt: iso(r.updated_at),
  };
}

function toCorrection(r) {
  if (!r) return null;
  return {
    id: r.id,
    accreditationNumber: r.accreditation_number,
    email: r.email || '',
    fieldName: r.field_name,
    currentValue: r.current_value,
    requestedValue: r.requested_value,
    reason: r.reason || '',
    submittedByRole: r.submitted_by_role || 'client',
    submittedByActor: r.submitted_by_actor || '',
    status: r.status,
    reviewedBy: r.reviewed_by || null,
    reviewedAt: iso(r.reviewed_at),
    reviewNote: r.review_note || null,
    createdAt: iso(r.created_at),
  };
}

function toMatch(r) {
  if (!r) return null;
  return {
    id: r.id,
    matchCode: r.match_code,
    homeTeam: r.home_team || '',
    awayTeam: r.away_team || '',
    venueId: r.venue_id,
    matchDate: r.match_date,
    kickoffAt: iso(r.kickoff_at),
    bookingStatus: r.booking_status || 'OPEN',
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toInventory(r) {
  if (!r) return null;
  return {
    id: r.id,
    matchId: r.match_id,
    venueId: r.venue_id,
    inventoryType: r.inventory_type,
    sectionOrZone: r.section_or_zone || '',
    positionCode: r.position_code,
    allowedCategories: parseArr(r.allowed_categories_json),
    minPriorityTier: r.min_priority_tier == null ? 99 : Number(r.min_priority_tier),
    capacity: r.capacity == null ? 1 : Number(r.capacity),
    status: r.status || 'OPEN',
  };
}

function toBooking(r) {
  if (!r) return null;
  return {
    id: r.id,
    matchId: r.match_id,
    inventoryId: r.inventory_id,
    inventoryType: r.inventory_type,
    accreditationNumber: r.accreditation_number,
    email: r.email || '',
    categorySnapshot: r.category_snapshot || '',
    prioritySnapshot: r.priority_snapshot == null ? 99 : Number(r.priority_snapshot),
    slotIndex: r.slot_index == null ? 0 : Number(r.slot_index),
    status: r.status,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toVappQuota(r) {
  if (!r) return null;
  return {
    id: r.id,
    matchId: r.match_id,
    venueId: r.venue_id,
    parkingZoneCode: r.parking_zone_code,
    category: r.category || '',
    allocatedLimit: Number(r.allocated_limit || 0),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toVapp(r) {
  if (!r) return null;
  return {
    id: r.id,
    matchId: r.match_id,
    venueId: r.venue_id,
    accreditationNumber: r.accreditation_number,
    email: r.email || '',
    categorySnapshot: r.category_snapshot || '',
    prioritySnapshot: r.priority_snapshot == null ? 99 : Number(r.priority_snapshot),
    parkingZoneCode: r.parking_zone_code,
    vehiclePlate: r.vehicle_plate || null,
    notes: r.notes || '',
    status: r.status,
    reviewedBy: r.reviewed_by || null,
    reviewedAt: iso(r.reviewed_at),
    decisionNote: r.decision_note || null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toTrainingSession(r) {
  if (!r) return null;
  return {
    id: r.id,
    date: r.date,
    startTime: r.start_time || '',
    endTime: r.end_time || '',
    teamName: r.team_name || '',
    locationId: r.location_id,
    accessType: r.access_type || 'FIRST_15_MIN',
    notes: r.notes || '',
    translations: parseTr(r.translations),
    status: r.status || 'SCHEDULED',
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toDepartureSub(r) {
  if (!r) return null;
  return {
    id: r.id,
    pushEndpoint: r.push_endpoint,
    accreditationNumber: r.accreditation_number || null,
    date: r.date,
    routeId: r.route_id,
    departureId: r.departure_id,
    departureTime: r.departure_time,
    leadMinutes: r.lead_minutes == null ? 15 : Number(r.lead_minutes),
    notifiedLeadAt: iso(r.notified_lead_at),
    lastNotifiedStatus: r.last_notified_status || null,
    createdAt: iso(r.created_at),
  };
}

/** Re-throw a unique violation as a domain error with a machine-readable code. */
function mapUnique(err, byConstraint, fallbackCode) {
  if (err && err.code === '23505') {
    const code = byConstraint[err.constraint] || fallbackCode;
    if (code) {
      const e = new Error(code);
      e.code = code;
      throw e;
    }
  }
  throw err;
}

/**
 * The same idea for a foreign-key violation (SQLSTATE 23503): a row that names
 * a parent which doesn't exist is the caller's mistake, so it should surface as
 * a domain code the API can turn into a 400, not as a raw 500.
 */
function mapFk(err, byConstraint, fallbackCode) {
  if (err && err.code === '23503') {
    const code = byConstraint[err.constraint] || fallbackCode;
    if (code) {
      const e = new Error(code);
      e.code = code;
      throw e;
    }
  }
  throw err;
}

/**
 * Build the EMAIL_CONFLICT error, carrying both sides of the clash so a sync
 * log or an admin screen can name them without a second round trip.
 *
 * One address belongs to one accreditation, which is what makes email half of
 * a login credential. A MEO sync that tries to move an address to a second
 * accreditation is a data question only an admin can settle, so it must be
 * reported as a conflict rather than take the whole sync down.
 */
async function emailConflictError(email, attemptedAcr) {
  let heldBy = null;
  try {
    const { rows } = await q('SELECT accreditation_number FROM client_profiles WHERE email = $1', [email]);
    heldBy = rows.length ? rows[0].accreditation_number : null;
  } catch (e) {
    /* the conflict itself is the point; naming the other holder is a nicety */
  }
  const e = new Error('EMAIL_CONFLICT');
  e.code = 'EMAIL_CONFLICT';
  e.conflict = {
    field: 'email',
    email,
    attemptedAccreditationNumber: attemptedAcr,
    heldByAccreditationNumber: heldBy,
  };
  return e;
}

// ---- client profiles --------------------------------------------------------

async function upsertClientProfile(profile) {
  const p = profile || {};
  const acr = String(p.accreditationNumber || '').trim();
  const email = String(p.email || '').trim().toLowerCase();
  try {
    return await upsertClientProfileRow(p, acr, email);
  } catch (err) {
    if (err && err.code === '23505' && /email/.test(String(err.constraint || ''))) {
      throw await emailConflictError(email, acr);
    }
    throw err;
  }
}

async function upsertClientProfileRow(p, acr, email) {
  const { rows } = await q(
    `INSERT INTO client_profiles (
       accreditation_number, email, full_name, organization, category,
       priority_tier, is_photographer, locker_code, locker_venue_id,
       gift_collected, gift_collected_at, photo_bib_number, meo_synced_at,
       raw_meo_payload, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now())
     ON CONFLICT (accreditation_number) DO UPDATE SET
       email             = EXCLUDED.email,
       full_name         = EXCLUDED.full_name,
       organization      = EXCLUDED.organization,
       category          = EXCLUDED.category,
       priority_tier     = EXCLUDED.priority_tier,
       is_photographer   = EXCLUDED.is_photographer,
       locker_code       = EXCLUDED.locker_code,
       locker_venue_id   = EXCLUDED.locker_venue_id,
       gift_collected    = EXCLUDED.gift_collected,
       gift_collected_at = EXCLUDED.gift_collected_at,
       photo_bib_number  = EXCLUDED.photo_bib_number,
       meo_synced_at     = EXCLUDED.meo_synced_at,
       raw_meo_payload   = EXCLUDED.raw_meo_payload,
       updated_at        = now()
     RETURNING *`,
    [
      acr,
      email,
      p.fullName || '',
      p.organization || '',
      p.category || '',
      p.priorityTier == null ? 99 : Number(p.priorityTier),
      p.isPhotographer === true,
      p.lockerCode || null,
      p.lockerVenueId || null,
      p.giftCollected === true,
      p.giftCollectedAt || null,
      p.photoBibNumber || null,
      p.meoSyncedAt || new Date().toISOString(),
      JSON.stringify(p.rawMeoPayload || {}),
    ]
  );
  return toClientProfile(rows[0]);
}

async function getClientProfileByEmail(email) {
  const { rows } = await q('SELECT * FROM client_profiles WHERE email = $1', [
    String(email || '').trim().toLowerCase(),
  ]);
  return toClientProfile(rows[0]);
}

async function getClientProfileByAcr(accreditationNumber) {
  const { rows } = await q('SELECT * FROM client_profiles WHERE accreditation_number = $1', [
    String(accreditationNumber || '').trim(),
  ]);
  return toClientProfile(rows[0]);
}

// ---- news document attachments ---------------------------------------------

/** Metadata only — never the bytes, which are read one at a time on download. */
function toAttachmentMeta(r) {
  if (!r) return null;
  return {
    id: r.id,
    newsId: r.news_id,
    name: r.name || '',
    mimeType: r.mime_type,
    byteSize: Number(r.byte_size || 0),
    sha256: r.sha256 || '',
    createdAt: iso(r.created_at),
  };
}

async function putNewsAttachment(a) {
  const att = a || {};
  try {
    const { rows } = await q(
      `INSERT INTO news_attachments (id, news_id, name, mime_type, byte_size, sha256, content)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id, news_id, name, mime_type, byte_size, sha256, created_at`,
      [
        att.id || rid('ATT'),
        att.newsId,
        att.name || '',
        att.mimeType,
        Number(att.byteSize || (att.content ? att.content.length : 0)),
        att.sha256 || '',
        att.content,
      ]
    );
    return toAttachmentMeta(rows[0]);
  } catch (err) {
    // The FK to news(id): attaching to an article that was just deleted.
    return mapFk(err, { news_attachments_news_id_fkey: 'NEWS_NOT_FOUND' }, 'NEWS_NOT_FOUND');
  }
}

/** The one read that returns bytes. `content` comes back as a Buffer. */
async function getNewsAttachment(id) {
  const { rows } = await q('SELECT * FROM news_attachments WHERE id = $1', [id]);
  if (!rows.length) return null;
  const meta = toAttachmentMeta(rows[0]);
  // A bytea comes back as a Buffer from node-pg and as a Uint8Array from some
  // other drivers. Callers are promised a Buffer, so normalise here rather than
  // leaving every route to guess which one it has.
  const raw = rows[0].content;
  const content = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  return { ...meta, content };
}

async function listNewsAttachments(newsId) {
  const { rows } = await q(
    `SELECT id, news_id, name, mime_type, byte_size, sha256, created_at
       FROM news_attachments WHERE news_id = $1 ORDER BY created_at, name`,
    [newsId]
  );
  return rows.map(toAttachmentMeta);
}

async function deleteNewsAttachment(id) {
  const { rowCount } = await q('DELETE FROM news_attachments WHERE id = $1', [id]);
  return rowCount > 0;
}

/** Used when an article is removed. Postgres also cascades; this keeps the
 *  three backends behaving identically when called directly. */
async function deleteNewsAttachmentsForNews(newsId) {
  const { rowCount } = await q('DELETE FROM news_attachments WHERE news_id = $1', [newsId]);
  return rowCount;
}

// ---- shuttle route status ---------------------------------------------------

/**
 * Set a route's live status. Returns null when the route doesn't exist, so the
 * caller can answer 404 rather than reporting a change that never happened.
 */
async function setTransportStatus(id, patch) {
  const p = patch || {};
  const { rows } = await q(
    `UPDATE transport
        SET status = $2, status_note = $3, status_updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, p.status, p.statusNote || '']
  );
  return rows.length ? toTransport(rows[0]) : null;
}

// ---- client sessions --------------------------------------------------------

async function createClientSession(s) {
  await q(
    `INSERT INTO client_sessions (token, accreditation_number, email, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [s.token, s.accreditationNumber, String(s.email || '').trim().toLowerCase(), s.createdAt, s.expiresAt]
  );
  return s;
}

async function getClientSession(token) {
  const { rows } = await q('SELECT * FROM client_sessions WHERE token = $1', [token]);
  const r = rows[0];
  return r
    ? {
        token: r.token,
        accreditationNumber: r.accreditation_number,
        email: r.email || '',
        createdAt: iso(r.created_at),
        expiresAt: iso(r.expires_at),
      }
    : null;
}

async function deleteClientSession(token) {
  const { rowCount } = await q('DELETE FROM client_sessions WHERE token = $1', [token]);
  return rowCount > 0;
}

async function pruneClientSessions(nowIso) {
  await q('DELETE FROM client_sessions WHERE expires_at <= $1', [nowIso || new Date().toISOString()]);
}

// ---- client credentials (Client Hub passwords) -----------------------------

async function getClientCredential(accreditationNumber) {
  const { rows } = await q('SELECT * FROM client_credentials WHERE accreditation_number = $1', [String(accreditationNumber || '').trim()]);
  const r = rows[0];
  return r
    ? { accreditationNumber: r.accreditation_number, passwordHash: r.password_hash, passwordSalt: r.password_salt, updatedAt: iso(r.updated_at) }
    : null;
}

async function setClientCredential(c) {
  const row = {
    accreditationNumber: String(c.accreditationNumber || '').trim(),
    passwordHash: c.passwordHash,
    passwordSalt: c.passwordSalt,
    updatedAt: c.updatedAt || new Date().toISOString(),
  };
  await q(
    `INSERT INTO client_credentials (accreditation_number, password_hash, password_salt, updated_at)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (accreditation_number) DO UPDATE
       SET password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt, updated_at = EXCLUDED.updated_at`,
    [row.accreditationNumber, row.passwordHash, row.passwordSalt, row.updatedAt]
  );
  return row;
}

async function deleteClientCredential(accreditationNumber) {
  const { rowCount } = await q('DELETE FROM client_credentials WHERE accreditation_number = $1', [String(accreditationNumber || '').trim()]);
  return rowCount > 0;
}

async function deleteClientSessionsByAcr(accreditationNumber) {
  const { rowCount } = await q('DELETE FROM client_sessions WHERE accreditation_number = $1', [String(accreditationNumber || '').trim()]);
  return rowCount || 0;
}

// ---- profile correction requests -------------------------------------------

async function createProfileCorrectionRequest(request) {
  const r = request || {};
  try {
    const { rows } = await q(
      `INSERT INTO profile_correction_requests (
         id, accreditation_number, email, field_name, current_value,
         requested_value, reason, submitted_by_role, submitted_by_actor, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING')
       RETURNING *`,
      [
        r.id || rid('CPR'),
        r.accreditationNumber,
        String(r.email || '').trim().toLowerCase(),
        r.fieldName,
        r.currentValue == null ? null : String(r.currentValue),
        String(r.requestedValue == null ? '' : r.requestedValue),
        r.reason || '',
        r.submittedByRole || 'client',
        r.submittedByActor || '',
      ]
    );
    return toCorrection(rows[0]);
  } catch (err) {
    return mapUnique(err, { uq_pending_correction_per_field: 'CORRECTION_ALREADY_PENDING' }, null);
  }
}

async function listProfileCorrectionRequests(filter) {
  filter = filter || {};
  const where = [];
  const params = [];
  if (filter.status) {
    params.push(filter.status);
    where.push(`status = $${params.length}`);
  }
  if (filter.accreditationNumber) {
    params.push(filter.accreditationNumber);
    where.push(`accreditation_number = $${params.length}`);
  }
  const sql =
    'SELECT * FROM profile_correction_requests' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at DESC';
  const { rows } = await q(sql, params);
  return rows.map(toCorrection);
}

/**
 * Approve or reject a correction request. On APPROVED the whitelisted profile
 * column is written in the SAME transaction as the status flip, so a failure
 * can never leave an approved request whose change was not applied (or the
 * reverse). Returns null when the id doesn't exist or is no longer PENDING.
 */
async function decideProfileCorrectionRequest(id, { status, reviewedBy, reviewNote }) {
  const next = String(status || '').toUpperCase();
  if (next !== 'APPROVED' && next !== 'REJECTED') {
    const e = new Error('INVALID_STATUS');
    e.code = 'INVALID_STATUS';
    throw e;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the row so two admins deciding at once can't both apply the change.
    const { rows: found } = await client.query(
      "SELECT * FROM profile_correction_requests WHERE id = $1 AND status = 'PENDING' FOR UPDATE",
      [id]
    );
    if (!found.length) {
      await client.query('ROLLBACK');
      return null;
    }
    const reqRow = found[0];

    const { rows: updated } = await client.query(
      `UPDATE profile_correction_requests
          SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
        WHERE id = $1
        RETURNING *`,
      [id, next, reviewedBy || null, reviewNote || null]
    );

    if (next === 'APPROVED') {
      const column = CORRECTABLE_COLUMNS[reqRow.field_name];
      if (!column) {
        await client.query('ROLLBACK');
        const e = new Error('INVALID_FIELD');
        e.code = 'INVALID_FIELD';
        throw e;
      }
      if (column === 'gift_collected') {
        const truthy = /^(true|1|yes|y)$/i.test(String(reqRow.requested_value || '').trim());
        await client.query(
          `UPDATE client_profiles
              SET gift_collected = $2,
                  gift_collected_at = CASE WHEN $2 THEN now() ELSE NULL END,
                  updated_at = now()
            WHERE accreditation_number = $1`,
          [reqRow.accreditation_number, truthy]
        );
      } else {
        // The column name comes from the CORRECTABLE_COLUMNS whitelist above,
        // never from the request body, so this interpolation is not injectable.
        await client.query(
          `UPDATE client_profiles SET ${column} = $2, updated_at = now() WHERE accreditation_number = $1`,
          [reqRow.accreditation_number, reqRow.requested_value]
        );
      }
    }

    await client.query('COMMIT');
    return toCorrection(updated[0]);
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (e) {
      /* already rolled back */
    }
    throw err;
  } finally {
    client.release();
  }
}

// ---- matches ----------------------------------------------------------------

async function listMatches(filter) {
  filter = filter || {};
  const where = [];
  const params = [];
  if (filter.date) {
    params.push(filter.date);
    where.push(`match_date = $${params.length}`);
  }
  if (filter.venueId) {
    params.push(filter.venueId);
    where.push(`venue_id = $${params.length}`);
  }
  const sql =
    'SELECT * FROM matches' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY match_date, kickoff_at NULLS LAST, match_code';
  const { rows } = await q(sql, params);
  return rows.map(toMatch);
}

async function getMatchById(id) {
  const { rows } = await q('SELECT * FROM matches WHERE id = $1', [id]);
  return toMatch(rows[0]);
}

async function upsertMatch(match) {
  const m = match || {};
  try {
    return await upsertMatchRow(m);
  } catch (err) {
    // match_code is UNIQUE, so a second match claiming a used code is a clash
    // the admin screen should see as such, not a 500.
    return mapUnique(err, { matches_match_code_key: 'MATCH_CODE_TAKEN' }, 'MATCH_CODE_TAKEN');
  }
}

async function upsertMatchRow(m) {
  const { rows } = await q(
    `INSERT INTO matches (id, match_code, home_team, away_team, venue_id, match_date, kickoff_at, booking_status, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
     ON CONFLICT (id) DO UPDATE SET
       match_code     = EXCLUDED.match_code,
       home_team      = EXCLUDED.home_team,
       away_team      = EXCLUDED.away_team,
       venue_id       = EXCLUDED.venue_id,
       match_date     = EXCLUDED.match_date,
       kickoff_at     = EXCLUDED.kickoff_at,
       booking_status = EXCLUDED.booking_status,
       updated_at     = now()
     RETURNING *`,
    [
      m.id || rid('MT'),
      m.matchCode,
      m.homeTeam || '',
      m.awayTeam || '',
      m.venueId,
      m.matchDate,
      m.kickoffAt || null,
      m.bookingStatus || 'OPEN',
    ]
  );
  return toMatch(rows[0]);
}

// ---- tribune / PPP inventory ------------------------------------------------

async function listInventoryByMatch(matchId, inventoryType) {
  const params = [matchId];
  let sql = 'SELECT * FROM seating_ppp_inventory WHERE match_id = $1';
  if (inventoryType) {
    params.push(inventoryType);
    sql += ` AND inventory_type = $${params.length}`;
  }
  sql += ' ORDER BY inventory_type, section_or_zone, position_code';
  const { rows } = await q(sql, params);
  return rows.map(toInventory);
}

async function getInventorySpotById(id) {
  const { rows } = await q('SELECT * FROM seating_ppp_inventory WHERE id = $1', [id]);
  return toInventory(rows[0]);
}

async function upsertInventorySpot(spot) {
  const s = spot || {};
  try {
    return await upsertInventorySpotRow(s);
  } catch (err) {
    // uq_inventory_spot: one spot per (match, inventory type, position code).
    return mapUnique(err, { uq_inventory_spot: 'SPOT_EXISTS' }, 'SPOT_EXISTS');
  }
}

async function upsertInventorySpotRow(s) {
  const { rows } = await q(
    `INSERT INTO seating_ppp_inventory (
       id, match_id, venue_id, inventory_type, section_or_zone, position_code,
       allowed_categories_json, min_priority_tier, capacity, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (id) DO UPDATE SET
       match_id                = EXCLUDED.match_id,
       venue_id                = EXCLUDED.venue_id,
       inventory_type          = EXCLUDED.inventory_type,
       section_or_zone         = EXCLUDED.section_or_zone,
       position_code           = EXCLUDED.position_code,
       allowed_categories_json = EXCLUDED.allowed_categories_json,
       min_priority_tier       = EXCLUDED.min_priority_tier,
       capacity                = EXCLUDED.capacity,
       status                  = EXCLUDED.status
     RETURNING *`,
    [
      s.id || rid('INV'),
      s.matchId,
      s.venueId,
      s.inventoryType,
      s.sectionOrZone || '',
      s.positionCode,
      JSON.stringify(Array.isArray(s.allowedCategories) ? s.allowedCategories : []),
      s.minPriorityTier == null ? 99 : Number(s.minPriorityTier),
      s.capacity == null ? 1 : Number(s.capacity),
      s.status || 'OPEN',
    ]
  );
  return toInventory(rows[0]);
}

// ---- tribune / PPP bookings -------------------------------------------------

/**
 * Create a CONFIRMED booking. The two partial unique indexes do the final
 * arbitration under concurrency, so a race between two clients for the last
 * capacity-1 spot surfaces as SPOT_FULL instead of a double booking.
 */
async function createSeatingPppBooking(booking) {
  const b = booking || {};
  const id = b.id || rid('BKG');
  const { rows: spotRows } = await q('SELECT capacity FROM seating_ppp_inventory WHERE id = $1', [
    b.inventoryId,
  ]);
  const capacity = Math.max(1, Number((spotRows[0] && spotRows[0].capacity) || 1));

  // Claim the lowest free slot. The partial unique index on
  // (inventory_id, slot_index) is still the arbiter, so two clients racing for
  // the last seat of a capacity-N spot cannot both win: the loser's insert
  // trips the index, moves on to the next slot, and SPOT_FULL is reported only
  // once every slot is genuinely taken.
  for (let slot = 0; slot < capacity; slot += 1) {
    try {
      const { rows } = await q(
        `INSERT INTO seating_ppp_bookings (
           id, match_id, inventory_id, inventory_type, accreditation_number,
           email, category_snapshot, priority_snapshot, slot_index, status, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CONFIRMED', now())
         RETURNING *`,
        [
          id,
          b.matchId,
          b.inventoryId,
          b.inventoryType,
          b.accreditationNumber,
          String(b.email || '').trim().toLowerCase(),
          b.categorySnapshot || '',
          b.prioritySnapshot == null ? 99 : Number(b.prioritySnapshot),
          slot,
        ]
      );
      return toBooking(rows[0]);
    } catch (err) {
      // Only a slot collision is retryable; anything else is the client's own
      // duplicate booking, or a real fault that must not be swallowed.
      if (err && err.code === '23505' && err.constraint === 'uq_confirmed_inventory_slot') continue;
      return mapUnique(err, { uq_confirmed_acr_match_type: 'ALREADY_BOOKED' }, 'ALREADY_BOOKED');
    }
  }
  const e = new Error('SPOT_FULL');
  e.code = 'SPOT_FULL';
  throw e;
}

/** Cancel own booking. Scoped by accreditation so a client can't cancel another's. */
async function cancelSeatingPppBooking(id, accreditationNumber) {
  const { rows } = await q(
    `UPDATE seating_ppp_bookings
        SET status = 'CANCELLED', updated_at = now()
      WHERE id = $1 AND accreditation_number = $2 AND status = 'CONFIRMED'
      RETURNING *`,
    [id, accreditationNumber]
  );
  return toBooking(rows[0]);
}

async function listBookingsForClient(accreditationNumber) {
  const { rows } = await q(
    'SELECT * FROM seating_ppp_bookings WHERE accreditation_number = $1 ORDER BY created_at DESC',
    [accreditationNumber]
  );
  return rows.map(toBooking);
}

async function listAllBookings(filter) {
  filter = filter || {};
  const where = [];
  const params = [];
  if (filter.matchId) {
    params.push(filter.matchId);
    where.push(`match_id = $${params.length}`);
  }
  if (filter.inventoryType) {
    params.push(filter.inventoryType);
    where.push(`inventory_type = $${params.length}`);
  }
  const sql =
    'SELECT * FROM seating_ppp_bookings' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at DESC';
  const { rows } = await q(sql, params);
  return rows.map(toBooking);
}

/** Confirmed bookings held against one inventory spot — the capacity check. */
async function countConfirmedBookingsForSpot(inventoryId) {
  const { rows } = await q(
    "SELECT COUNT(*)::int AS n FROM seating_ppp_bookings WHERE inventory_id = $1 AND status = 'CONFIRMED'",
    [inventoryId]
  );
  return rows[0].n;
}

// ---- match VAPPs ------------------------------------------------------------

async function createVappRequest(request) {
  const r = request || {};
  try {
    const { rows } = await q(
      `INSERT INTO vapp_requests (
         id, match_id, venue_id, accreditation_number, email, category_snapshot,
         priority_snapshot, parking_zone_code, vehicle_plate, notes, status, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PENDING', now())
       RETURNING *`,
      [
        r.id || rid('VAPP'),
        r.matchId,
        r.venueId,
        r.accreditationNumber,
        String(r.email || '').trim().toLowerCase(),
        r.categorySnapshot || '',
        r.prioritySnapshot == null ? 99 : Number(r.prioritySnapshot),
        r.parkingZoneCode,
        r.vehiclePlate || null,
        r.notes || '',
      ]
    );
    return toVapp(rows[0]);
  } catch (err) {
    return mapUnique(err, { uq_active_vapp_per_match: 'VAPP_ALREADY_ACTIVE' }, 'VAPP_ALREADY_ACTIVE');
  }
}

async function cancelVappRequest(id, accreditationNumber) {
  const { rows } = await q(
    `UPDATE vapp_requests
        SET status = 'CANCELLED', updated_at = now()
      WHERE id = $1 AND accreditation_number = $2 AND status = 'PENDING'
      RETURNING *`,
    [id, accreditationNumber]
  );
  return toVapp(rows[0]);
}

async function listVappsForClient(accreditationNumber) {
  const { rows } = await q(
    'SELECT * FROM vapp_requests WHERE accreditation_number = $1 ORDER BY created_at DESC',
    [accreditationNumber]
  );
  return rows.map(toVapp);
}

async function listAllVapps(filter) {
  filter = filter || {};
  const where = [];
  const params = [];
  if (filter.matchId) {
    params.push(filter.matchId);
    where.push(`match_id = $${params.length}`);
  }
  if (filter.status) {
    params.push(filter.status);
    where.push(`status = $${params.length}`);
  }
  const sql =
    'SELECT * FROM vapp_requests' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY created_at DESC';
  const { rows } = await q(sql, params);
  return rows.map(toVapp);
}

async function decideVappRequest(id, { status, reviewedBy, decisionNote }) {
  const next = String(status || '').toUpperCase();
  if (next !== 'APPROVED' && next !== 'REJECTED') {
    const e = new Error('INVALID_STATUS');
    e.code = 'INVALID_STATUS';
    throw e;
  }
  try {
    const { rows } = await q(
      `UPDATE vapp_requests
          SET status = $2, reviewed_by = $3, reviewed_at = now(), decision_note = $4, updated_at = now()
        WHERE id = $1 AND status = 'PENDING'
        RETURNING *`,
      [id, next, reviewedBy || null, decisionNote || null]
    );
    return toVapp(rows[0]);
  } catch (err) {
    // Approving a second request for the same client+match trips the partial
    // unique index; surface it as the domain code rather than a 500.
    return mapUnique(err, { uq_active_vapp_per_match: 'VAPP_ALREADY_ACTIVE' }, 'VAPP_ALREADY_ACTIVE');
  }
}

async function upsertVappQuota(quota) {
  const v = quota || {};
  const { rows } = await q(
    `INSERT INTO vapp_match_quotas (id, match_id, venue_id, parking_zone_code, category, allocated_limit, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6, now())
     ON CONFLICT (match_id, venue_id, parking_zone_code, category)
       DO UPDATE SET allocated_limit = EXCLUDED.allocated_limit, updated_at = now()
     RETURNING *`,
    [
      v.id || rid('VQT'),
      v.matchId,
      v.venueId,
      v.parkingZoneCode,
      v.category || '',
      Math.max(0, Number(v.allocatedLimit || 0)),
    ]
  );
  return toVappQuota(rows[0]);
}

/**
 * Resolve the applicable quota and its live usage for a match/venue/zone.
 *
 * A category-specific row wins over the zone-wide row (category = ''). Usage is
 * counted dynamically from vapp_requests (PENDING + APPROVED) so it can never
 * drift from the source of truth — the same approach as countVouchersFor above.
 *
 * @returns {{limit: number|null, used: number, remaining: number|null, scope: string}}
 *          limit/remaining are null when no quota row applies (= unlimited).
 */
async function getVappQuotaAndUsage(matchId, venueId, parkingZoneCode, category) {
  const cat = category || '';
  const { rows: quotaRows } = await q(
    `SELECT * FROM vapp_match_quotas
      WHERE match_id = $1 AND venue_id = $2 AND parking_zone_code = $3 AND category IN ($4, '')
      ORDER BY CASE WHEN category = '' THEN 1 ELSE 0 END
      LIMIT 1`,
    [matchId, venueId, parkingZoneCode, cat]
  );
  const quota = toVappQuota(quotaRows[0]);

  // A zone-wide quota counts every category's live requests; a category-specific
  // quota counts only that category's.
  const scoped = !!(quota && quota.category !== '');
  const params = [matchId, venueId, parkingZoneCode];
  let sql = `SELECT COUNT(*)::int AS n FROM vapp_requests
              WHERE match_id = $1 AND venue_id = $2 AND parking_zone_code = $3
                AND status IN ('PENDING','APPROVED')`;
  if (scoped) {
    params.push(quota.category);
    sql += ` AND category_snapshot = $${params.length}`;
  }
  const { rows: usageRows } = await q(sql, params);
  const used = usageRows[0].n;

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
  const where = [];
  const params = [];
  if (filter.date) {
    params.push(filter.date);
    where.push(`date = $${params.length}`);
  }
  if (filter.locationId) {
    params.push(filter.locationId);
    where.push(`location_id = $${params.length}`);
  }
  if (filter.team) {
    params.push(filter.team);
    where.push(`team_name = $${params.length}`);
  }
  const sql =
    'SELECT * FROM training_sessions' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY date, start_time, team_name';
  const { rows } = await q(sql, params);
  return rows.map(toTrainingSession);
}

async function createTrainingSession(session) {
  const s = session || {};
  const { rows } = await q(
    `INSERT INTO training_sessions (
       id, date, start_time, end_time, team_name, location_id,
       access_type, notes, translations, status, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
     RETURNING *`,
    [
      s.id || rid('TRS'),
      s.date,
      s.startTime || '',
      s.endTime || '',
      s.teamName || '',
      s.locationId,
      s.accessType || 'FIRST_15_MIN',
      s.notes || '',
      JSON.stringify(s.translations || {}),
      s.status || 'SCHEDULED',
    ]
  );
  return toTrainingSession(rows[0]);
}

async function updateTrainingSession(id, patch) {
  const p = patch || {};
  const map = {
    date: 'date',
    startTime: 'start_time',
    endTime: 'end_time',
    teamName: 'team_name',
    locationId: 'location_id',
    accessType: 'access_type',
    notes: 'notes',
    status: 'status',
  };
  const sets = [];
  const params = [id];
  for (const key of Object.keys(map)) {
    if (p[key] === undefined) continue;
    params.push(p[key]);
    sets.push(`${map[key]} = $${params.length}`);
  }
  if (p.translations !== undefined) {
    params.push(JSON.stringify(p.translations || {}));
    sets.push(`translations = $${params.length}`);
  }
  if (!sets.length) {
    const { rows } = await q('SELECT * FROM training_sessions WHERE id = $1', [id]);
    return toTrainingSession(rows[0]);
  }
  sets.push('updated_at = now()');
  const { rows } = await q(
    `UPDATE training_sessions SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    params
  );
  return toTrainingSession(rows[0]);
}

async function deleteTrainingSession(id) {
  const { rowCount } = await q('DELETE FROM training_sessions WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---- shuttle departure push subscriptions ----------------------------------

async function upsertDepartureSubscription(sub) {
  const s = sub || {};
  try {
    return await upsertDepartureSubscriptionRow(s);
  } catch (err) {
    // The FK to push_subscriptions(endpoint): tracking a departure for a
    // browser that never registered for push is the caller's mistake.
    return mapFk(
      err,
      { shuttle_departure_subscriptions_push_endpoint_fkey: 'UNKNOWN_PUSH_ENDPOINT' },
      'UNKNOWN_PUSH_ENDPOINT'
    );
  }
}

async function upsertDepartureSubscriptionRow(s) {
  const { rows } = await q(
    `INSERT INTO shuttle_departure_subscriptions (
       id, push_endpoint, accreditation_number, date, route_id,
       departure_id, departure_time, lead_minutes
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (push_endpoint, date, route_id, departure_id)
       DO UPDATE SET
         departure_time       = EXCLUDED.departure_time,
         lead_minutes         = EXCLUDED.lead_minutes,
         accreditation_number = EXCLUDED.accreditation_number,
         notified_lead_at     = NULL
     RETURNING *`,
    [
      s.id || rid('DSUB'),
      s.pushEndpoint,
      s.accreditationNumber || null,
      s.date,
      s.routeId,
      s.departureId,
      s.departureTime,
      s.leadMinutes == null ? 15 : Number(s.leadMinutes),
    ]
  );
  return toDepartureSub(rows[0]);
}

/** Untrack. Scoped by endpoint so one browser can't delete another's tracking. */
async function deleteDepartureSubscription(id, pushEndpoint) {
  const { rowCount } = await q(
    'DELETE FROM shuttle_departure_subscriptions WHERE id = $1 AND push_endpoint = $2',
    [id, pushEndpoint]
  );
  return rowCount > 0;
}

async function listDepartureSubscriptionsByEndpoint(pushEndpoint, date) {
  const params = [pushEndpoint];
  let sql = 'SELECT * FROM shuttle_departure_subscriptions WHERE push_endpoint = $1';
  if (date) {
    params.push(date);
    sql += ` AND date = $${params.length}`;
  }
  sql += ' ORDER BY date, departure_time';
  const { rows } = await q(sql, params);
  return rows.map(toDepartureSub);
}

async function listSubscriptionsForRoute(routeId, date, departureId) {
  const params = [routeId, date];
  let sql = 'SELECT * FROM shuttle_departure_subscriptions WHERE route_id = $1 AND date = $2';
  if (departureId) {
    params.push(departureId);
    sql += ` AND departure_id = $${params.length}`;
  }
  sql += ' ORDER BY departure_time';
  const { rows } = await q(sql, params);
  return rows.map(toDepartureSub);
}

/**
 * Subscriptions whose departure is within lead_minutes of `currentHhmm` and
 * whose pre-departure alert has not been sent yet. Departures already in the
 * past are excluded, so a restart never fires a burst of stale alerts.
 */
async function listDueDepartureSubscriptions(date, currentHhmm) {
  const nowMin = hhmmToMinutes(currentHhmm);
  if (nowMin == null) return [];
  const { rows } = await q(
    `SELECT * FROM shuttle_departure_subscriptions
      WHERE date = $1
        AND notified_lead_at IS NULL
        AND departure_time ~ '^[0-9]{1,2}:[0-9]{2}$'
        AND (split_part(departure_time, ':', 1)::int * 60
             + split_part(departure_time, ':', 2)::int) - $2 BETWEEN 0 AND lead_minutes
      ORDER BY departure_time`,
    [date, nowMin]
  );
  return rows.map(toDepartureSub);
}

async function markDepartureSubscriptionNotified(id, patch) {
  const p = patch || {};
  const sets = [];
  const params = [id];
  if (p.notifiedLeadAt !== undefined) {
    params.push(p.notifiedLeadAt || new Date().toISOString());
    sets.push(`notified_lead_at = $${params.length}`);
  }
  if (p.lastNotifiedStatus !== undefined) {
    params.push(p.lastNotifiedStatus || null);
    sets.push(`last_notified_status = $${params.length}`);
  }
  if (!sets.length) return null;
  const { rows } = await q(
    `UPDATE shuttle_departure_subscriptions SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    params
  );
  return toDepartureSub(rows[0]);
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
