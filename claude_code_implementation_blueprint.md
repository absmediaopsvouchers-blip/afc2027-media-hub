# AFC Asian Cup 2027 — Media Hub PWA: Feature Upgrade & Implementation Blueprint

> **Target Assistant:** Claude Code (autonomous coding agent)  
> **Project:** AFC Asian Cup 2027 Media Hub PWA (`server.js`, `src/*`, `public/*`)  
> **Baseline Commit:** `181a63d` (`main`)  
> **Scope:** Complete technical specification, schemas, rules, APIs, UI/UX flows, push worker logic, security constraints, and phased implementation order.

---

## 1. Architectural Guardrails & Existing Conventions

Before modifying or creating files, adhere strictly to the codebase's established design constraints:

1. **Zero-Build Vanilla Front End:**
   - Do **not** introduce React, Vue, Vite, Webpack, TypeScript compilation, or CDN JS libraries.
   - All client code in `public/js/*.js` is hand-written ES5/ES6 executed directly in `<script>` tags.
   - Use existing helpers from `public/js/common.js`: `esc()` for HTML escaping, `bi()` for stacked bilingual rendering (supporting 16 languages and RTL for Arabic/Persian), `applyTheme()` for CSS custom properties (`--brand`, `--accent`, `--bg`, `--font`, `--login-bg`), and `UrlGuard`.
2. **Pluggable Storage Parity:**
   - `src/store/index.js` selects between `file-store.js`, `pg-store.js`, and `mongo-store.js` via `DATABASE_URL`.
   - Every new storage method added to `pg-store.js` **must** also be implemented with identical method names, input shapes, and return shapes in `file-store.js` and `mongo-store.js`.
3. **Server-Authoritative Rules & Fail-Closed Security:**
   - Never trust client-supplied `accreditationNumber`, `category`, `priorityTier`, or `isPhotographer`. Always resolve them server-side from the MEO Desk Portal / verified client profile (`src/meo-auth.js`).
   - Error responses must follow the uniform JSON format `{ error, code }` using machine-readable codes (`NOT_ACCREDITED`, `PHOTO_BIB_NOT_ELIGIBLE`, `PRIORITY_NOT_ELIGIBLE`, `CATEGORY_NOT_ELIGIBLE`, `MATCH_LOCKED`, `ALREADY_BOOKED`, `SPOT_FULL`, `VAPP_ALREADY_ACTIVE`, `VAPP_QUOTA_EXHAUSTED`, `CORRECTION_ALREADY_PENDING`, etc.).
4. **Module Decomposition:**
   - `src/routes.js` (~1,948 lines) and `public/js/admin.js` (~2,879 lines) are already large. Place new domain logic into modular files (e.g., `src/routes-client-hub.js`, `src/routes-schedule-transport.js`, `public/js/client-hub.js`, `public/js/admin-hub.js`) and mount/load them cleanly from `src/routes.js` and `public/admin.html` / `public/index.html`.
5. **Service Worker (`public/sw.js`):**
   - Bump cache version (e.g., `media-hub-v44`) whenever shell assets change.
   - Never cache `/api/*` routes. Update `notificationclick` handlers to deep-link to `#news` or `#transport` based on notification payload tags/data.

---

## 2. Summary of New & Reimagined Features

1. **Reimagined News & Media Updates Feed (`#news`):**
   - Enhanced feed UI with search, category/venue filters, pinned/urgent notices, and Web Push toggle.
   - Direct upload, storage, validation, and download/preview of `.pdf`, `.doc`, and `.docx` attachments on news posts.
2. **Reimagined Press Conferences + Training Sites Schedule (`#press`):**
   - Unified schedule view with segmented switcher (`All` | `Press Conferences` | `Training Sites`), date/venue/team filters, media access badges (`OPEN_MEDIA`, `FIRST_15_MIN`, `MIXED_ZONE`, `CLOSED`), and local session bookmarking.
   - Full Admin/Editor CRUD for Training Sites schedule linked to `locations` (`type = 'Training'`).
3. **Reimagined Transport & Shuttles + Departure Tracking Push Alerts (`#transport`):**
   - Simplified visual route cards (`Origin → Destination`, live status badge, frequency, next departure countdown).
   - Per-departure **"Track Departure"** toggle backed by Web Push (`src/push.js`), alerting subscribers `leadMinutes` (default `15`) prior to departure and immediately on delay/cancellation status changes.
4. **Client Login, MEO Desk Portal Profile, Meal Vouchers, Tribune/PPP Bookings & Match VAPPs (`#me`):**
   - Authenticated client login gated against MEO Desk Portal (`meo-desk-operations-portal` → `clients` via `src/meo-auth.js`).
   - Unified Client Hub displaying:
     - **Profile (sourced from MEO Desk Portal):** Identity, accreditation (`ACR`), category, priority tier, **assigned locker(s)**, **collected gift status**, and **photo bib number** (strictly visible/accessible **only** to photographer roles).
     - **Profile Correction Workflow:** Clients or Media Desk Volunteers (`staff` / `volunteer`) can submit correction requests for profile fields; **all changes require Admin approval** before mutating the profile.
     - **Digital Meal Vouchers:** Existing MMC / Stadium / Training catering voucher generation & QR display (`src/rules.js`).
     - **Media Tribune & Pitch Photo Position (PPP) Bookings:** Match-based seat/position booking gated server-side by `priority_tier`, `category`, match booking window, and capacity.
     - **Match-Related VAPP Requests:** Parking permit requests per match/venue/zone with quota enforcement and Admin approval queue.

---

## 3. Database Schema & SQL DDL (`src/store/schema.sql` & `pg-store.js`)

Add the following tables and indexes (and mirror their document/JSON shapes in `mongo-store.js` and `file-store.js`):

```sql
-- ============================================================================
-- 1. MEO Desk Portal Client Profile & Admin-Gated Correction Requests
-- ============================================================================
CREATE TABLE IF NOT EXISTS client_profiles (
  accreditation_number TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL DEFAULT '',
  organization TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  priority_tier INTEGER NOT NULL DEFAULT 99,
  is_photographer BOOLEAN NOT NULL DEFAULT FALSE,
  locker_code TEXT,
  locker_venue_id TEXT,
  gift_collected BOOLEAN NOT NULL DEFAULT FALSE,
  gift_collected_at TIMESTAMPTZ,
  photo_bib_number TEXT,
  meo_synced_at TIMESTAMPTZ,
  raw_meo_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS profile_correction_requests (
  id TEXT PRIMARY KEY,
  accreditation_number TEXT NOT NULL REFERENCES client_profiles(accreditation_number) ON DELETE CASCADE,
  email TEXT NOT NULL,
  field_name TEXT NOT NULL, -- full_name | organization | category | locker_code | gift_collected | photo_bib_number
  current_value TEXT,
  requested_value TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  submitted_by_role TEXT NOT NULL DEFAULT 'client', -- client | volunteer | staff | admin
  submitted_by_actor TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_correction_per_field
  ON profile_correction_requests (accreditation_number, field_name)
  WHERE status = 'PENDING';

-- ============================================================================
-- 2. Matches, Media Tribune / Pitch Photo Positions (PPP), and Match VAPPs
-- ============================================================================
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  match_code TEXT NOT NULL UNIQUE,
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  venue_id TEXT NOT NULL REFERENCES locations(id),
  match_date TEXT NOT NULL, -- YYYY-MM-DD in EVENT_TIMEZONE
  kickoff_at TIMESTAMPTZ NOT NULL,
  booking_status TEXT NOT NULL DEFAULT 'OPEN' -- OPEN | LOCKED | CLOSED
);

CREATE TABLE IF NOT EXISTS seating_ppp_inventory (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  venue_id TEXT NOT NULL REFERENCES locations(id),
  inventory_type TEXT NOT NULL, -- MEDIA_TRIBUNE | PITCH_PHOTO_POSITION
  section_or_zone TEXT NOT NULL,
  position_code TEXT NOT NULL,
  allowed_categories_json TEXT NOT NULL DEFAULT '[]',
  min_priority_tier INTEGER NOT NULL DEFAULT 1,
  capacity INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | CLOSED
  UNIQUE (match_id, inventory_type, position_code)
);

CREATE TABLE IF NOT EXISTS seating_ppp_bookings (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  inventory_id TEXT NOT NULL REFERENCES seating_ppp_inventory(id) ON DELETE CASCADE,
  inventory_type TEXT NOT NULL, -- denormalized for fast unique constraint per match + type
  accreditation_number TEXT NOT NULL,
  email TEXT NOT NULL,
  category_snapshot TEXT NOT NULL DEFAULT '',
  priority_snapshot INTEGER NOT NULL DEFAULT 99,
  status TEXT NOT NULL DEFAULT 'CONFIRMED', -- CONFIRMED | CANCELLED
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevents double-booking the exact spot (when capacity=1) or holding two spots of the same type in one match
CREATE UNIQUE INDEX IF NOT EXISTS uq_confirmed_inventory_spot
  ON seating_ppp_bookings (inventory_id)
  WHERE status = 'CONFIRMED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_confirmed_acr_match_type
  ON seating_ppp_bookings (match_id, accreditation_number, inventory_type)
  WHERE status = 'CONFIRMED';

CREATE TABLE IF NOT EXISTS vapp_match_quotas (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  venue_id TEXT NOT NULL REFERENCES locations(id),
  parking_zone_code TEXT NOT NULL,
  category TEXT, -- NULL means zone-wide across all categories
  allocated_limit INTEGER NOT NULL,
  UNIQUE (match_id, venue_id, parking_zone_code, category)
);

CREATE TABLE IF NOT EXISTS vapp_requests (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  venue_id TEXT NOT NULL REFERENCES locations(id),
  accreditation_number TEXT NOT NULL,
  email TEXT NOT NULL,
  category_snapshot TEXT NOT NULL DEFAULT '',
  priority_snapshot INTEGER NOT NULL DEFAULT 99,
  parking_zone_code TEXT NOT NULL,
  vehicle_plate TEXT,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED | CANCELLED
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_vapp_per_match
  ON vapp_requests (match_id, accreditation_number)
  WHERE status IN ('PENDING', 'APPROVED');

-- ============================================================================
-- 3. Training Sites Schedule & Shuttle Departure Push Subscriptions
-- ============================================================================
CREATE TABLE IF NOT EXISTS training_sessions (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL, -- YYYY-MM-DD in EVENT_TIMEZONE
  start_time TEXT NOT NULL, -- HH:mm
  end_time TEXT NOT NULL, -- HH:mm
  team_name TEXT NOT NULL,
  location_id TEXT NOT NULL REFERENCES locations(id),
  access_type TEXT NOT NULL DEFAULT 'FIRST_15_MIN', -- OPEN_MEDIA | FIRST_15_MIN | MIXED_ZONE | CLOSED
  notes TEXT NOT NULL DEFAULT '',
  translations_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'SCHEDULED' -- SCHEDULED | UPDATED | CANCELLED
);

CREATE TABLE IF NOT EXISTS shuttle_departure_subscriptions (
  id TEXT PRIMARY KEY,
  push_endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
  accreditation_number TEXT,
  date TEXT NOT NULL, -- YYYY-MM-DD in EVENT_TIMEZONE
  route_id TEXT NOT NULL REFERENCES transport(id) ON DELETE CASCADE,
  departure_id TEXT NOT NULL,
  departure_time TEXT NOT NULL, -- HH:mm
  lead_minutes INTEGER NOT NULL DEFAULT 15,
  notified_lead_at TIMESTAMPTZ,
  last_notified_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (push_endpoint, date, route_id, departure_id)
);
```

### Existing Table Extensions
- **`news`:** Continue using `attachments` (JSON array text). Store objects shaped as:
  ```json
  {
    "id": "att_...",
    "fileName": "matchday-media-guide.pdf",
    "displayTitle": "Matchday Media Guide",
    "mimeType": "application/pdf",
    "extension": "pdf",
    "sizeBytes": 1048576,
    "storageKey": "news/att_....pdf",
    "uploadedAt": "2027-01-10T09:00:00.000Z"
  }
  ```
- **`transport`:** Extend route rows (while preserving `translations` JSON) with:
  - `route_code`, `origin_label`, `destination_label`, `origin_location_id`, `destination_location_id`
  - `status` (`ON_TIME` | `DELAYED` | `SUSPENDED`), `status_note`
  - `departures_json`: array of `{ departureId, time /* "HH:mm" */, platformOrBay?, statusOverride?, delayMinutes? }`.

---

## 4. Storage Adapter Method Contract (`file-store.js`, `pg-store.js`, `mongo-store.js`)

Implement these methods across all three adapters:

- **Client Profile & Corrections**
  - `upsertClientProfile(profile)`
  - `getClientProfileByEmail(email)`
  - `getClientProfileByAcr(accreditationNumber)`
  - `createProfileCorrectionRequest(request)`
  - `listProfileCorrectionRequests({ status?, accreditationNumber? })`
  - `decideProfileCorrectionRequest(id, { status, reviewedBy, reviewNote })` *(atomically updates request status; if `status === 'APPROVED'`, updates the corresponding column in `client_profiles`)*
- **Matches, Tribune/PPP & VAPPs**
  - `listMatches({ date?, venueId? })`
  - `getMatchById(id)`
  - `upsertMatch(match)`
  - `listInventoryByMatch(matchId, inventoryType?)`
  - `getInventorySpotById(id)`
  - `upsertInventorySpot(spot)`
  - `createSeatingPppBooking(booking)` *(maps unique violation to `{ code: 'ALREADY_BOOKED' }` or `{ code: 'SPOT_FULL' }`)*
  - `cancelSeatingPppBooking(id, accreditationNumber)`
  - `listBookingsForClient(accreditationNumber)`
  - `listAllBookings({ matchId?, inventoryType? })`
  - `createVappRequest(request)`
  - `cancelVappRequest(id, accreditationNumber)`
  - `listVappsForClient(accreditationNumber)`
  - `listAllVapps({ matchId?, status? })`
  - `decideVappRequest(id, { status, reviewedBy, decisionNote })`
  - `upsertVappQuota(quota)`
  - `getVappQuotaAndUsage(matchId, venueId, parkingZoneCode, category)` *(counts `PENDING` + `APPROVED` rows dynamically)*
- **Training Schedule & Shuttle Departure Subscriptions**
  - `listTrainingSessions({ date?, locationId?, team? })`
  - `createTrainingSession(session)`
  - `updateTrainingSession(id, patch)`
  - `deleteTrainingSession(id)`
  - `upsertDepartureSubscription(sub)`
  - `deleteDepartureSubscription(id, pushEndpoint)`
  - `listDepartureSubscriptionsByEndpoint(pushEndpoint, date)`
  - `listSubscriptionsForRoute(routeId, date, departureId?)`
  - `listDueDepartureSubscriptions(date, currentHhmm)`
  - `markDepartureSubscriptionNotified(id, { notifiedLeadAt?, lastNotifiedStatus? })`

---

## 5. Server-Side Business Rules (`src/rules.js`)

Keep all policy checks pure and unit-testable in `src/rules.js`:

```js
export function canClientViewPhotoBib(profile) {
  if (!profile) return false;
  if (typeof profile.is_photographer === "boolean") return profile.is_photographer;
  const cat = String(profile.category || "").toUpperCase();
  return cat.includes("PHOTO") || cat.includes("PPP");
}

export function sanitizeClientProfileForResponse(profile) {
  if (!profile) return null;
  const isPhoto = canClientViewPhotoBib(profile);
  return {
    accreditationNumber: profile.accreditation_number,
    email: profile.email,
    fullName: profile.full_name,
    organization: profile.organization,
    category: profile.category,
    priorityTier: profile.priority_tier,
    isPhotographer: isPhoto,
    locker: profile.locker_code
      ? { code: profile.locker_code, venueId: profile.locker_venue_id || null }
      : null,
    giftCollected: Boolean(profile.gift_collected),
    giftCollectedAt: profile.gift_collected_at || null,
    photoBibNumber: isPhoto ? profile.photo_bib_number || null : null,
    meoSyncedAt: profile.meo_synced_at || null,
  };
}

export function isProfileFieldCorrectionAllowed(fieldName, profile) {
  const allowed = new Set([
    "full_name",
    "organization",
    "category",
    "locker_code",
    "gift_collected",
    "photo_bib_number",
  ]);
  if (!allowed.has(fieldName)) {
    return { ok: false, status: 400, code: "INVALID_FIELD", error: "Unsupported profile field" };
  }
  if (fieldName === "photo_bib_number" && !canClientViewPhotoBib(profile)) {
    return {
      ok: false,
      status: 403,
      code: "PHOTO_BIB_NOT_ELIGIBLE",
      error: "Photo bib numbers apply only to photographer roles",
    };
  }
  return { ok: true };
}

export function evaluateTribuneOrPppBooking({
  match,
  spot,
  profile,
  existingMatchBookings = [],
  confirmedSpotCount = 0,
  nowMs = Date.now(),
}) {
  if (!match || match.booking_status !== "OPEN") {
    return { ok: false, status: 409, code: "MATCH_LOCKED", error: "Match bookings are closed" };
  }
  if (match.kickoff_at && Date.parse(match.kickoff_at) <= nowMs) {
    return { ok: false, status: 409, code: "MATCH_STARTED", error: "Match has already started" };
  }
  if (!spot || spot.status !== "OPEN") {
    return { ok: false, status: 409, code: "SPOT_UNAVAILABLE", error: "Selected position is not open" };
  }

  // Lower numeric priority_tier = higher priority (e.g., Tier 1 > Tier 2 > Tier 3)
  const clientPriority = Number.isFinite(Number(profile.priority_tier))
    ? Number(profile.priority_tier)
    : 99;
  const minPriority = Number.isFinite(Number(spot.min_priority_tier))
    ? Number(spot.min_priority_tier)
    : 99;
  if (clientPriority > minPriority) {
    return {
      ok: false,
      status: 403,
      code: "PRIORITY_NOT_ELIGIBLE",
      error: "Your accreditation priority tier cannot book this position",
    };
  }

  // Category eligibility check (e.g., PPP restricted to photo/broadcaster photo categories)
  const allowedCategories = Array.isArray(spot.allowed_categories)
    ? spot.allowed_categories.map((c) => String(c).toUpperCase())
    : [];
  const clientCategory = String(profile.category || "").toUpperCase();
  if (allowedCategories.length > 0 && !allowedCategories.includes(clientCategory)) {
    return {
      ok: false,
      status: 403,
      code: "CATEGORY_NOT_ELIGIBLE",
      error: "Your media category is not eligible for this position",
    };
  }

  // Prevent holding two confirmed bookings of the same inventory_type in one match
  const hasSameTypeInMatch = existingMatchBookings.some(
    (b) => b.status === "CONFIRMED" && b.inventory_type === spot.inventory_type
  );
  if (hasSameTypeInMatch) {
    return {
      ok: false,
      status: 409,
      code: "ALREADY_BOOKED",
      error: `You already hold a confirmed ${spot.inventory_type} booking for this match`,
    };
  }

  const capacity = Math.max(1, Number(spot.capacity || 1));
  if (confirmedSpotCount >= capacity) {
    return { ok: false, status: 409, code: "SPOT_FULL", error: "No remaining capacity for this position" };
  }

  return { ok: true };
}

export function evaluateVappRequest({
  match,
  parkingZoneCode,
  existingMatchVapps = [],
  quotaLimit = null,
  activeQuotaCount = 0,
  nowMs = Date.now(),
}) {
  if (!match || match.booking_status !== "OPEN") {
    return { ok: false, status: 409, code: "MATCH_LOCKED", error: "VAPP requests are closed for this match" };
  }
  if (match.kickoff_at && Date.parse(match.kickoff_at) <= nowMs) {
    return { ok: false, status: 409, code: "MATCH_STARTED", error: "Match has already started" };
  }
  if (!parkingZoneCode || !String(parkingZoneCode).trim()) {
    return { ok: false, status: 400, code: "ZONE_REQUIRED", error: "Parking zone is required" };
  }

  const hasActiveForMatch = existingMatchVapps.some((v) =>
    ["PENDING", "APPROVED"].includes(v.status)
  );
  if (hasActiveForMatch) {
    return {
      ok: false,
      status: 409,
      code: "VAPP_ALREADY_ACTIVE",
      error: "You already have an active VAPP request for this match",
    };
  }

  if (quotaLimit !== null && quotaLimit !== undefined && activeQuotaCount >= Number(quotaLimit)) {
    return {
      ok: false,
      status: 409,
      code: "VAPP_QUOTA_EXHAUSTED",
      error: "Parking quota for this match and zone has been reached",
    };
  }

  return { ok: true };
}
```

---

## 6. MEO Desk Portal Sync (`src/meo-auth.js`)

Extend `src/meo-auth.js` so that when `MEO_SERVICE_ACCOUNT_JSON` is configured, querying the Firestore `clients` collection (`meo-desk-operations-portal`) extracts and normalizes:
- `accreditationNumber` (or `acr`)
- `email`
- `fullName`
- `organization`
- `category` / `clientRole`
- `priorityTier` (numeric rank; default `99` if unset)
- `isPhotographer` (boolean or derived from photographer role/category)
- `lockerCode` & `lockerVenueId`
- `giftCollected` & `giftCollectedAt`
- `photoBibNumber`

On `POST /api/auth/login`:
1. Validate accreditation against MEO Desk Portal (failing closed with `503` if Firestore errors, or `403 NOT_ACCREDITED` if unknown).
2. Upsert the latest MEO Desk Portal fields into `client_profiles` (preserving any Admin-approved overrides if an approved correction is newer than `meo_synced_at`, or syncing back to MEO Desk Portal if write-back is enabled).
3. Issue a signed/opaque client session token (`x-client-token` or `Authorization: Bearer`) bound to `{ accreditationNumber, email }` so subsequent `/api/me/*`, `/api/bookings`, and `/api/vapps` calls never rely on unverified client headers/bodies.

---

## 7. REST API Specification

### 7.1 Client Auth, Profile & Corrections
| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/login` | Public (rate-limited) | Verify email + ACR via MEO Desk Portal, sync `client_profiles`, return client token + sanitized profile |
| `GET` | `/api/me/profile` | `requireClient` | Return sanitized profile (`sanitizeClientProfileForResponse`) + open correction requests |
| `POST` | `/api/me/profile/corrections` | `requireClient` | Submit `{ fieldName, requestedValue, reason }` → `PENDING` |
| `GET` | `/api/me/profile/corrections` | `requireClient` | List client's own correction history |
| `POST` | `/api/desk/profile/corrections` | `requireRedeemer` | Media Desk Volunteer submits correction on behalf of `{ accreditationNumber, fieldName, requestedValue, reason }` (`submitted_by_role = 'volunteer'`) → `PENDING` |
| `GET` | `/api/admin/profile/corrections` | `requireAdmin` | List all pending/historical profile correction requests |
| `POST` | `/api/admin/profile/corrections/:id/decide` | `requireAdmin` | Approve or reject (`{ status: 'APPROVED' \| 'REJECTED', reviewNote }`); mutates `client_profiles` only on `APPROVED` |

### 7.2 Matches, Tribune/PPP Bookings & Match VAPPs
| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/matches` | Public / Client | List matches with venue metadata and `booking_status` |
| `GET` | `/api/matches/:matchId/inventory` | `requireClient` | List Tribune & PPP slots for a match, annotated with `isEligible`, `ineligibleReason`, and `remainingCapacity` |
| `GET` | `/api/me/bookings` | `requireClient` | Return client's Tribune/PPP bookings and VAPP requests |
| `POST` | `/api/bookings` | `requireClient` | Book a Media Tribune seat or PPP position (`{ matchId, inventoryId }`) |
| `POST` | `/api/bookings/:id/cancel` | `requireClient` | Cancel a confirmed booking before match lock/kickoff |
| `POST` | `/api/vapps` | `requireClient` | Submit a match VAPP request (`{ matchId, parkingZoneCode, vehiclePlate?, notes? }`) |
| `POST` | `/api/vapps/:id/cancel` | `requireClient` | Cancel a `PENDING` VAPP request |
| `GET` | `/api/admin/bookings` | `requireAdmin` | Inspect all Tribune/PPP bookings |
| `POST` | `/api/admin/matches` & `/api/admin/inventory` | `requireAdmin` | Create/update matches, lock booking windows, and configure Tribune/PPP inventory |
| `GET` | `/api/admin/vapps` | `requireAdmin` | List VAPP requests with zone/category quota usage |
| `POST` | `/api/admin/vapps/:id/decide` | `requireAdmin` | Approve or reject a VAPP request (`{ status: 'APPROVED' \| 'REJECTED', decisionNote }`) |

### 7.3 News Attachments, Training Schedule & Shuttle Departure Push
| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/admin/news/attachments` | `requireContentEditor` | Upload `.pdf`, `.doc`, or `.docx` (validated via extension, MIME, magic bytes, and size cap); returns attachment metadata |
| `GET` | `/api/news/:newsId/attachments/:attachmentId` | Public | Stream attachment with `Content-Type`, `X-Content-Type-Options: nosniff`, and safe `Content-Disposition` |
| `GET` | `/api/training-schedule` | Public | Query training sessions (`?date=&locationId=&team=`) |
| `POST` / `PUT` / `DELETE` | `/api/admin/training-schedule/:id?` | `requireContentEditor` | Manage training site sessions |
| `GET` | `/api/transport/subscriptions` | Public (by `endpoint` query/header) | List active departure subscriptions for the current push endpoint & date |
| `POST` | `/api/transport/subscriptions` | Public (rate-limited) | Track a specific departure (`{ endpoint, routeId, departureId, departureTime, date, leadMinutes? }`) |
| `DELETE` | `/api/transport/subscriptions/:id` | Public (rate-limited) | Untrack a specific departure |
| `POST` | `/api/admin/transport/:id/status` | `requireContentEditor` | Update route/departure status (`ON_TIME` \| `DELAYED` \| `SUSPENDED`) and trigger immediate push alerts to tracked subscribers |

---

## 8. File Upload & Push Worker Details

### 8.1 PDF / Word Attachment Security
- Store uploaded attachments in a dedicated data directory outside `public/` (e.g., `uploads/news/`, ignored in `.gitignore`).
- Enforce max file size (e.g., `15 MB`) and validate magic bytes before saving:
  - `.pdf` (`application/pdf`): starts with `25 50 44 46 2D` (`%PDF-`)
  - `.doc` (`application/msword`): starts with `D0 CF 11 E0 A1 B1 1A E1`
  - `.docx` (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`): starts with `50 4B 03 04`
- Serve via `GET /api/news/:newsId/attachments/:attachmentId` with `X-Content-Type-Options: nosniff` and `Content-Disposition: attachment; filename="..."`.

### 8.2 Shuttle Departure Push Sweep (`server.js` + `src/push.js` + `public/sw.js`)
- Extend the background timer in `server.js` with a 60-second check (`sweepShuttleDepartures()`):
  1. Compute `today` (`YYYY-MM-DD`) and current `HH:mm` in `EVENT_TIMEZONE` (`src/time.js`).
  2. Query `listDueDepartureSubscriptions(today, currentHhmm)` where `departure_time - currentHhmm <= lead_minutes` and `notified_lead_at IS NULL`.
  3. Send Web Push via `src/push.js`:
     ```json
     {
       "title": "Shuttle Departing Soon",
       "body": "Route M1 (MMC → Lusail Stadium) departs at 14:30 (Bay 2)",
       "url": "/#transport",
       "tag": "shuttle-dep_1430",
       "data": { "type": "SHUTTLE_DEPARTURE", "routeId": "rt_m1", "departureId": "dep_1430" }
     }
     ```
  4. Mark `notified_lead_at = NOW()` so each departure alerts once.
- Update `public/sw.js` `notificationclick` to route `data.url` (`/#transport` or `/#news`) and post a message to active client windows so the UI highlights the relevant route/departure.

---

## 9. Frontend UI/UX Blueprint (`public/js/*` & `public/css/*`)

### 9.1 Client App (`public/index.html`, `public/js/app.js`, `public/js/client-hub.js`)
1. **News & Media Updates (`#news`):**
   - Search input + filter pills (`All`, `Press Releases`, `Operations`, `Matches`, `With Files`) + Web Push bell toggle.
   - Render attachment chips on each card showing file type badge (`PDF` / `DOC` / `DOCX`), title, and human-readable file size.
2. **Press Conferences & Training Sites (`#press`):**
   - Top segmented control: `All` | `Press Conferences` | `Training Sites`.
   - Date, venue, and team filter bar; clear badges for training access rules (`First 15 Mins Open`, `Open Media`, `Mixed Zone`, `Closed`).
3. **Transport & Shuttles (`#transport`):**
   - Origin/Destination filter + route cards showing status pill (`On Time`, `Delayed`, `Suspended`), frequency, and horizontal/grid departure pills with countdowns.
   - Per-departure **Track** toggle button (`Bell` icon) wired to `/api/transport/subscriptions`.
4. **Client Hub (`#me` — Login, Profile, Vouchers, Tribune/PPP & VAPPs):**
   - **Login Screen:** Email + Accreditation Number (`ACR`) form with clear error messages for `NOT_ACCREDITED` or `503`.
   - **Sub-tabs inside `#me`:**
     - **My Profile:** Displays MEO Desk Portal data (Name, Org, Category, ACR, Priority Tier, Locker code/venue, Gift Collected status, and Photo Bib Number *only* when `profile.isPhotographer === true`). Each field includes a **Request Correction** button (disabled with `Pending Admin Approval` badge if an open request exists).
     - **Meal Vouchers:** Existing voucher generator (`POST /api/vouchers`), active voucher QR cards, and live `Pending → Redeemed` status.
     - **Tribune & PPP:** Match selector → toggle between `Media Tribune` and `Pitch Photo Positions (PPP)` → shows eligible/ineligible status per seat/spot and `Book` / `Cancel` buttons.
     - **Match VAPPs:** Match selector → parking zone selector + optional vehicle plate → `Request VAPP` + live status list (`Pending`, `Approved`, `Rejected`).

### 9.2 Admin & Volunteer Dashboard (`public/admin.html`, `public/js/admin.js`, `public/js/admin-hub.js`)
- **Admin (`requireAdmin`):**
  - *Profile Corrections Queue:* Review client and volunteer-submitted correction requests; approve (applying change to `client_profiles`) or reject with notes.
  - *Matches, Tribune/PPP & VAPPs:* Create/lock matches, manage Tribune/PPP inventory and priority/category rules, and approve/reject VAPP requests against zone quotas.
- **Content Editor (`requireContentEditor`):**
  - *News Attachments:* Upload `.pdf`/`.doc`/`.docx` files when creating/editing news posts.
  - *Training Schedule:* Create/edit/cancel training site sessions.
  - *Transport Dispatch:* Update route/departure status (`On Time` / `Delayed` / `Suspended`) and send immediate push alerts.
- **Media Desk Volunteers (`requireRedeemer` / `staff` / `volunteer`):**
  - *Desk Profile Assist:* Look up an accredited client by ACR/email and submit a profile correction request (`POST /api/desk/profile/corrections`) into the Admin approval queue.

---

## 10. Step-by-Step Implementation Order for Claude Code

Execute in this sequence, verifying tests and linting/syntax at each milestone:

1. **Milestone 1 — Database & Store Adapters:**
   - Update `src/store/schema.sql`, `src/store/pg-store.js`, `src/store/file-store.js`, and `src/store/mongo-store.js` with the new tables/collections and all adapter methods from §3–§4.
2. **Milestone 2 — Pure Rules & Unit Tests:**
   - Implement `canClientViewPhotoBib`, `sanitizeClientProfileForResponse`, `isProfileFieldCorrectionAllowed`, `evaluateTribuneOrPppBooking`, and `evaluateVappRequest` in `src/rules.js`.
   - Add automated unit tests (`node --test test/rules.test.js`) covering priority gating, category restrictions, duplicate bookings, quota exhaustion, match locks, and photo-bib redaction.
3. **Milestone 3 — MEO Sync & Client Hub API (`src/meo-auth.js`, `src/routes-client-hub.js`):**
   - Extend `src/meo-auth.js` to normalize locker, gift, photo bib, category, and priority fields from Firestore.
   - Implement client login session tokens, `/api/me/profile`, `/api/me/profile/corrections`, `/api/desk/profile/corrections`, `/api/admin/profile/corrections`, `/api/bookings`, and `/api/vapps`.
4. **Milestone 4 — News Attachments, Training Schedule & Shuttle Push (`src/routes-schedule-transport.js`, `server.js`, `src/push.js`):**
   - Implement validated `.pdf`/`.doc`/`.docx` upload & download endpoints.
   - Implement `/api/training-schedule` and `/api/admin/training-schedule`.
   - Implement `/api/transport/subscriptions`, `/api/admin/transport/:id/status`, and the 60-second `sweepShuttleDepartures()` worker in `server.js`.
5. **Milestone 5 — Client PWA & Admin Dashboard UI (`public/*`):**
   - Build `public/js/client-hub.js` and update `public/js/app.js`, `public/index.html`, and `public/css/styles.css` for `#news`, `#press`, `#transport`, and `#me`.
   - Build `public/js/admin-hub.js` and update `public/js/admin.js`, `public/admin.html`, and `public/css/admin.css` for Admin, Editor, and Volunteer workflows.
   - Bump `public/sw.js` cache version and verify notification deep-linking and responsive layout via `scripts/test-devices.js`.