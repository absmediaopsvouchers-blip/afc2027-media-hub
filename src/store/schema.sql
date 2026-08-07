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
