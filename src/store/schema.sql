-- =============================================================================
--  AFC Asian Cup 2027 — Media Hub — PostgreSQL schema (reference)
--
--  This file documents the schema for the Postgres backend. You do NOT need to
--  run it manually: src/store/pg-store.js creates these tables automatically
--  (idempotently) on first connect and seeds the reference data if empty.
--  It is provided here for DBAs / manual provisioning.
-- =============================================================================

CREATE TABLE IF NOT EXISTS meta (
  id       INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  event    TEXT,
  city     TEXT,
  subtitle TEXT
);

CREATE TABLE IF NOT EXISTS locations (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  type     TEXT NOT NULL,          -- 'MMC' | 'Stadium' | 'Training'
  zone     TEXT,
  "window" TEXT                    -- quoted: WINDOW is a reserved keyword
);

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
  date                 TEXT NOT NULL,         -- calendar day 'YYYY-MM-DD' (event tz)
  status               TEXT NOT NULL DEFAULT 'Pending',  -- Pending | Redeemed | Expired
  issued_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  redeemed_at          TIMESTAMPTZ,
  -- Enforces the daily allocation limit at the database level:
  CONSTRAINT uq_voucher_per_day UNIQUE (email, location_id, date, meal_type)
);
CREATE INDEX IF NOT EXISTS idx_vouchers_date  ON vouchers (date);
CREATE INDEX IF NOT EXISTS idx_vouchers_email ON vouchers (email);

CREATE TABLE IF NOT EXISTS news (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  body         TEXT,
  category     TEXT,
  pinned       BOOLEAN NOT NULL DEFAULT false,
  timestamp    TIMESTAMPTZ NOT NULL DEFAULT now(),
  attachments  TEXT NOT NULL DEFAULT '[]',   -- JSON array of {name,type,dataUrl}
  translations TEXT NOT NULL DEFAULT '{}'    -- JSON { lang: { title, body } }
);

CREATE TABLE IF NOT EXISTS press_conferences (
  id           TEXT PRIMARY KEY,
  date         TEXT,
  time         TEXT,
  team         TEXT,
  room         TEXT,
  status       TEXT,
  note         TEXT,
  languages    TEXT NOT NULL DEFAULT '[]',  -- JSON array of ISO language codes, e.g. ["ar","en"]
  translations TEXT NOT NULL DEFAULT '{}'   -- JSON { lang: { team, room, note } }
);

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
  notes           TEXT,
  translations    TEXT NOT NULL DEFAULT '{}'   -- JSON { lang: { route, from, to, frequency, notes } }
);

-- Web Push (VAPID) subscriptions registered by client-app browsers.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint    TEXT PRIMARY KEY,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional audit trail of voucher generation/redemption, keyed on the
-- client's accreditation number (the closed-loop primary key).
CREATE TABLE IF NOT EXISTS voucher_logs (
  id                   TEXT PRIMARY KEY,
  accreditation_number TEXT NOT NULL,
  voucher_id           TEXT,
  action               TEXT NOT NULL,          -- 'GENERATED' | 'REDEEMED'
  shift_window         TEXT,                   -- meal type (Lunch/Dinner/Meal)
  location             TEXT,
  scanned_by           TEXT,
  "timestamp"          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_voucher_logs_acr ON voucher_logs (accreditation_number);

-- Venue-scoped staff accounts (volunteers / caterers). Each account is bound
-- to a single venue; the redemption endpoint blocks any voucher whose venue
-- doesn't match the signed-in staff account's venue.
CREATE TABLE IF NOT EXISTS staff_accounts (
  id             TEXT PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  password_salt  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'volunteer', -- 'volunteer' | 'caterer'
  venue_id       TEXT NOT NULL,
  venue_name     TEXT NOT NULL,                     -- snapshot of the venue name at assignment
  active         BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Active bearer sessions for staff accounts. Presented as the x-staff-token
-- header on /api/admin/redeem; pruned on new login and on delete.
CREATE TABLE IF NOT EXISTS staff_sessions (
  token       TEXT PRIMARY KEY,
  staff_id    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_staff_sessions_staff ON staff_sessions (staff_id);

-- Per-venue daily catering quotas. Absent row = unlimited; a present row hard-
-- caps the number of vouchers that can be generated for that venue/date/meal.
-- `generated_count` is derived on read from the vouchers table so it can never
-- drift out of sync with the source of truth.
CREATE TABLE IF NOT EXISTS venue_daily_quotas (
  id               TEXT PRIMARY KEY,
  venue_id         TEXT NOT NULL,
  date             TEXT NOT NULL,          -- 'YYYY-MM-DD' in the event timezone
  meal_type        TEXT NOT NULL,          -- 'Lunch' | 'Dinner' | 'Meal'
  allocated_limit  INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_venue_quota UNIQUE (venue_id, date, meal_type)
);
CREATE INDEX IF NOT EXISTS idx_venue_quotas_date ON venue_daily_quotas (date);

-- Stadium operational calendar. Stadium-type venues are catering-restricted to
-- dates present in this table; MMC and Training-site venues ignore it.
CREATE TABLE IF NOT EXISTS venue_matchdays (
  id         TEXT PRIMARY KEY,
  venue_id   TEXT NOT NULL,
  date       TEXT NOT NULL,
  note       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_matchday UNIQUE (venue_id, date)
);
CREATE INDEX IF NOT EXISTS idx_matchdays_date ON venue_matchdays (date);

-- =============================================================================
--  Media Hub feature expansion — Client Hub, Bookings, VAPPs, Training, Shuttles
--
--  NOTE ON FOREIGN KEYS: references to locations(id) and transport(id) are kept
--  as plain indexed TEXT columns, matching venue_matchdays / venue_daily_quotas
--  above. The app deliberately avoids FKs onto admin-managed reference tables so
--  deleting a venue can never fail with a constraint violation, and so the file
--  and Mongo backends stay at exact parity. FKs ARE used *within* this feature
--  set (match -> inventory -> booking), where cascade cleanup is wanted.
-- =============================================================================

-- ---- 1. MEO Desk Portal client profile & admin-gated corrections ------------
CREATE TABLE IF NOT EXISTS client_profiles (
  accreditation_number TEXT PRIMARY KEY,
  email                TEXT NOT NULL UNIQUE,
  full_name            TEXT NOT NULL DEFAULT '',
  organization         TEXT NOT NULL DEFAULT '',
  category             TEXT NOT NULL DEFAULT '',
  priority_tier        INTEGER NOT NULL DEFAULT 99,   -- lower = higher priority
  is_photographer      BOOLEAN NOT NULL DEFAULT false,
  locker_code          TEXT,
  locker_venue_id      TEXT,                          -- locations(id), unconstrained
  gift_collected       BOOLEAN NOT NULL DEFAULT false,
  gift_collected_at    TIMESTAMPTZ,
  photo_bib_number     TEXT,
  meo_synced_at        TIMESTAMPTZ,
  raw_meo_payload      TEXT NOT NULL DEFAULT '{}',    -- TEXT not JSONB: parity with file/Mongo
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_client_profiles_email ON client_profiles (email);

-- email is stored TRIM(LOWER(...))-normalized, so the UNIQUE above really does
-- mean "one address, one accreditation" -- which is what lets email serve as
-- half of a client's login credential alongside the accreditation number. Rows
-- written before that rule are normalized here. Two accreditations whose
-- addresses differ only in case or padding would collide on the way, so those
-- are left exactly as they are for an admin to resolve: a boot must never fail
-- on old data. A sync that hits the UNIQUE reports EMAIL_CONFLICT.
UPDATE client_profiles p
   SET email = trim(lower(p.email))
 WHERE p.email <> trim(lower(p.email))
   AND NOT EXISTS (
     SELECT 1 FROM client_profiles o
      WHERE o.accreditation_number <> p.accreditation_number
        AND o.email = trim(lower(p.email))
   );

-- Opaque bearer sessions for the client PWA, mirroring staff_sessions. The
-- accreditation number is plain TEXT rather than a foreign key, matching
-- staff_sessions.staff_id: a session that outlives its profile simply fails the
-- profile lookup in requireClient, and no profile delete can fail on it.
-- News document attachments (PDF / Word). The bytes are a BYTEA column rather
-- than a file on disk because Railway's container filesystem is ephemeral: a
-- file written beside the app is gone after the next deploy, and every download
-- would 404 from then on. news.attachments keeps the metadata list the feed
-- serves; this table keeps the content.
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

-- Live operational state of a shuttle route, and the discrete departures a
-- client can ask to be reminded about.
ALTER TABLE transport ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ON_TIME';
ALTER TABLE transport ADD COLUMN IF NOT EXISTS status_note TEXT NOT NULL DEFAULT '';
ALTER TABLE transport ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;
ALTER TABLE transport ADD COLUMN IF NOT EXISTS departures TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS client_sessions (
  token                TEXT PRIMARY KEY,
  accreditation_number TEXT NOT NULL,
  email                TEXT NOT NULL DEFAULT '',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at           TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_client_sessions_acr ON client_sessions (accreditation_number);

-- Client Hub password hashes (scrypt), apart from client_profiles, which a MEO
-- sync rewrites whole. No row = the next sign-in uses the accreditation number.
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
  field_name           TEXT NOT NULL,   -- full_name | organization | category | locker_code | gift_collected | photo_bib_number
  current_value        TEXT,
  requested_value      TEXT NOT NULL,
  reason               TEXT NOT NULL DEFAULT '',
  submitted_by_role    TEXT NOT NULL DEFAULT 'client',  -- client | volunteer | staff | admin
  submitted_by_actor   TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
  reviewed_by          TEXT,
  reviewed_at          TIMESTAMPTZ,
  review_note          TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- At most one OPEN request per field, per client. Enforced in the DB so two
-- devices (or a client and a desk volunteer) can't queue conflicting edits.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_correction_per_field
  ON profile_correction_requests (accreditation_number, field_name)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_corrections_acr ON profile_correction_requests (accreditation_number);
CREATE INDEX IF NOT EXISTS idx_corrections_status ON profile_correction_requests (status);

-- ---- 2. Matches, Media Tribune / Pitch Photo Positions, match VAPPs ---------
CREATE TABLE IF NOT EXISTS matches (
  id             TEXT PRIMARY KEY,
  match_code     TEXT NOT NULL UNIQUE,
  home_team      TEXT NOT NULL DEFAULT '',
  away_team      TEXT NOT NULL DEFAULT '',
  venue_id       TEXT NOT NULL,                  -- locations(id), unconstrained
  match_date     TEXT NOT NULL,                  -- 'YYYY-MM-DD' in EVENT_TIMEZONE
  kickoff_at     TIMESTAMPTZ,
  booking_status TEXT NOT NULL DEFAULT 'OPEN',   -- OPEN | LOCKED | CLOSED
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_matches_date  ON matches (match_date);
CREATE INDEX IF NOT EXISTS idx_matches_venue ON matches (venue_id);

CREATE TABLE IF NOT EXISTS seating_ppp_inventory (
  id                      TEXT PRIMARY KEY,
  match_id                TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  venue_id                TEXT NOT NULL,
  inventory_type          TEXT NOT NULL,                -- MEDIA_TRIBUNE | PITCH_PHOTO_POSITION
  section_or_zone         TEXT NOT NULL DEFAULT '',
  position_code           TEXT NOT NULL,
  allowed_categories_json TEXT NOT NULL DEFAULT '[]',   -- JSON array of category strings; [] = any
  min_priority_tier       INTEGER NOT NULL DEFAULT 99,  -- client tier must be <= this
  capacity                INTEGER NOT NULL DEFAULT 1,
  status                  TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | CLOSED
  CONSTRAINT uq_inventory_spot UNIQUE (match_id, inventory_type, position_code)
);
CREATE INDEX IF NOT EXISTS idx_inventory_match ON seating_ppp_inventory (match_id);

CREATE TABLE IF NOT EXISTS seating_ppp_bookings (
  id                   TEXT PRIMARY KEY,
  match_id             TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  inventory_id         TEXT NOT NULL REFERENCES seating_ppp_inventory(id) ON DELETE CASCADE,
  inventory_type       TEXT NOT NULL,   -- denormalized so the partial unique index below works
  accreditation_number TEXT NOT NULL,
  email                TEXT NOT NULL DEFAULT '',
  category_snapshot    TEXT NOT NULL DEFAULT '',
  priority_snapshot    INTEGER NOT NULL DEFAULT 99,
  slot_index           INTEGER NOT NULL DEFAULT 0,        -- which seat of a capacity-N spot
  status               TEXT NOT NULL DEFAULT 'CONFIRMED', -- CONFIRMED | CANCELLED
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One confirmed booking per SLOT of a spot. Pairing the spot with a slot number
-- is what lets a partial unique index express "at most capacity": indexing
-- inventory_id alone would cap every spot at one booking, whatever capacity
-- said, and hand SPOT_FULL to the second client of a capacity-4 tribune block.
-- Booking claims the lowest free slot and retries on collision, so the index
-- stays the arbiter under concurrency.
ALTER TABLE seating_ppp_bookings ADD COLUMN IF NOT EXISTS slot_index INTEGER NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS uq_confirmed_inventory_spot;
CREATE UNIQUE INDEX IF NOT EXISTS uq_confirmed_inventory_slot
  ON seating_ppp_bookings (inventory_id, slot_index)
  WHERE status = 'CONFIRMED';
-- One confirmed seat AND one confirmed photo position per client, per match.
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
  category          TEXT NOT NULL DEFAULT '',  -- '' = zone-wide across all categories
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
  status               TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED | CANCELLED
  reviewed_by          TEXT,
  reviewed_at          TIMESTAMPTZ,
  decision_note        TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One live (PENDING or APPROVED) VAPP per client per match.
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_vapp_per_match
  ON vapp_requests (match_id, accreditation_number)
  WHERE status IN ('PENDING', 'APPROVED');
CREATE INDEX IF NOT EXISTS idx_vapps_acr    ON vapp_requests (accreditation_number);
CREATE INDEX IF NOT EXISTS idx_vapps_match  ON vapp_requests (match_id);
CREATE INDEX IF NOT EXISTS idx_vapps_status ON vapp_requests (status);

-- ---- 3. Training sites schedule & shuttle departure push subscriptions ------
CREATE TABLE IF NOT EXISTS training_sessions (
  id                TEXT PRIMARY KEY,
  date              TEXT NOT NULL,                       -- 'YYYY-MM-DD' in EVENT_TIMEZONE
  start_time        TEXT NOT NULL DEFAULT '',            -- 'HH:mm'
  end_time          TEXT NOT NULL DEFAULT '',            -- 'HH:mm'
  team_name         TEXT NOT NULL DEFAULT '',
  location_id       TEXT NOT NULL,                       -- locations(id), unconstrained
  access_type       TEXT NOT NULL DEFAULT 'FIRST_15_MIN',-- OPEN_MEDIA | FIRST_15_MIN | MIXED_ZONE | CLOSED
  notes             TEXT NOT NULL DEFAULT '',
  translations      TEXT NOT NULL DEFAULT '{}',          -- JSON { lang: { teamName, notes } }
  status            TEXT NOT NULL DEFAULT 'SCHEDULED',   -- SCHEDULED | UPDATED | CANCELLED
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_training_date ON training_sessions (date);
CREATE INDEX IF NOT EXISTS idx_training_loc  ON training_sessions (location_id);

CREATE TABLE IF NOT EXISTS shuttle_departure_subscriptions (
  id                   TEXT PRIMARY KEY,
  push_endpoint        TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
  accreditation_number TEXT,
  date                 TEXT NOT NULL,              -- 'YYYY-MM-DD' in EVENT_TIMEZONE
  route_id             TEXT NOT NULL,              -- transport(id), unconstrained
  departure_id         TEXT NOT NULL,
  departure_time       TEXT NOT NULL,              -- 'HH:mm'
  lead_minutes         INTEGER NOT NULL DEFAULT 15,
  notified_lead_at     TIMESTAMPTZ,                -- set once the pre-departure push is sent
  last_notified_status TEXT,                       -- last route status pushed, for change detection
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_departure_sub UNIQUE (push_endpoint, date, route_id, departure_id)
);
CREATE INDEX IF NOT EXISTS idx_dep_subs_date  ON shuttle_departure_subscriptions (date);
CREATE INDEX IF NOT EXISTS idx_dep_subs_route ON shuttle_departure_subscriptions (route_id, date);

-- ---- 4. Existing `transport` route extensions -------------------------------
-- Additive only: the legacy route/from/to/frequency columns and the
-- translations JSON stay exactly as they are, so old rows keep rendering.
ALTER TABLE transport ADD COLUMN IF NOT EXISTS route_code             TEXT;
ALTER TABLE transport ADD COLUMN IF NOT EXISTS origin_label           TEXT;
ALTER TABLE transport ADD COLUMN IF NOT EXISTS destination_label      TEXT;
ALTER TABLE transport ADD COLUMN IF NOT EXISTS origin_location_id     TEXT;
ALTER TABLE transport ADD COLUMN IF NOT EXISTS destination_location_id TEXT;
ALTER TABLE transport ADD COLUMN IF NOT EXISTS status                 TEXT NOT NULL DEFAULT 'ON_TIME'; -- ON_TIME | DELAYED | SUSPENDED
ALTER TABLE transport ADD COLUMN IF NOT EXISTS status_note            TEXT NOT NULL DEFAULT '';
-- JSON array of { departureId, time:'HH:mm', platformOrBay?, statusOverride?, delayMinutes? }
ALTER TABLE transport ADD COLUMN IF NOT EXISTS departures_json        TEXT NOT NULL DEFAULT '[]';

-- ---- Match-ticket alerts (P1→P4 push) ---------------------------------------
-- A browser subscription may belong to a signed-in My Hub client, so alerts
-- about that client's match tickets reach only their own devices.
ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS accreditation_number TEXT;
ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS follows JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS idx_push_subs_acr ON push_subscriptions (accreditation_number);

-- One row per alert sent ('open:M15:PRE-0412', 'decision:M15:PRE-0412:Approved'),
-- so the sweep sends each at most once.
CREATE TABLE IF NOT EXISTS ticket_alert_log (
  key                  TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL DEFAULT '',
  match_id             TEXT NOT NULL DEFAULT '',
  accreditation_number TEXT NOT NULL DEFAULT '',
  tier                 INTEGER,
  sent_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
