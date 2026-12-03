# AFC Asian Cup 2027 — Media Hub: Technical Brief

> **Purpose of this document.** A self-contained technical description of the Media Hub
> codebase, written to be handed to another AI assistant (Gemini) as context, so it can
> reason about the system without access to the repository.
>
> **Contains no secrets.** No API keys, operator keys, VAPID keys, service-account JSON,
> database URLs or personal data appear anywhere below. Environment variables are named
> but never valued.
>
> Generated 3 December 2026 against commit `181a63d` (branch `main`).

---

## 1. What the system is

A full-stack web app for **event media operations** at the AFC Asian Cup 2027
(Saudi Arabia). It does two jobs:

1. **Digital meal vouchers.** Accredited journalists request a catering voucher on their
   phone and receive a QR code. Catering staff scan it at the buffet counter to redeem it.
   Daily allocation limits are enforced **server-side**, so they survive incognito mode,
   cache clearing, reinstalls and device switching.
2. **Media information hub.** Press-conference schedule, news/announcements feed, and
   shuttle-transport information — a read-only reference for media, maintained by
   organisers.

Two faces, same Node process:

| Surface | Route | Audience |
|---|---|---|
| Media Client App | `/` | Journalists on their phones (installable PWA) |
| Admin & Catering Dashboard | `/admin` | Organisers, catering staff, volunteers |

It is one of four apps in a wider "MEO Suite": the Media Hub, a Central Dashboard, a PC
Attendance Counter, and the **MEO Desk Portal** — the accreditation system of record,
which the Media Hub validates against (see §6).

---

## 2. Architecture at a glance

```
Browser (vanilla JS, no framework, no build step)
   │  fetch() → JSON over same-origin /api/*
   ▼
Express 4 (single Node process, server.js)
   ├── helmet CSP + CORS allowlist + express-rate-limit
   ├── src/routes.js        — 67 REST endpoints, all async
   ├── src/rules.js         — voucher allocation policy (pure functions)
   ├── src/time.js          — event-timezone "calendar day"
   ├── src/meo-auth.js      — optional Firestore accreditation gate
   ├── src/push.js          — Web Push (VAPID) broadcast
   └── src/store/index.js   — storage adapter selector
                                 ├── file-store.js   (data.json)
                                 ├── pg-store.js     (PostgreSQL)
                                 └── mongo-store.js  (MongoDB)
```

**Defining characteristics**

- **No front-end framework and no build step.** The client is hand-written ES5/ES6 in
  `<script>` tags. Deployment is "copy the files"; there is no bundler, transpiler or
  `npm run build`. This is deliberate — it works offline and on old phones.
- **Pluggable storage behind one interface.** The backend is chosen at boot from the
  `DATABASE_URL` scheme. All three adapters export the **same 80 methods** (verified);
  `routes.js` never knows which one is live.
- **Server-authoritative business rules.** Nothing about eligibility is trusted from the
  client. Under the strict accreditation gate the server even *re-resolves* the user's
  accreditation number and ignores the value the client sent.
- **Small dependency surface.** Six runtime dependencies: `express`, `helmet`,
  `express-rate-limit`, `qrcode`, `web-push`, `exceljs`. Database drivers
  (`pg`, `mongoose`) and `firebase-admin` are *optional* dependencies, so a file-store
  deployment installs almost nothing.

---

## 3. Repository layout

~11,000 lines of hand-written JS/SQL (excluding `node_modules` and vendored libraries).

```
server.js                 212   boot, helmet/CSP, CORS, dynamic manifest, static, sweep
src/
  env.js                   52   zero-dependency .env loader (host env always wins)
  routes.js             1,948   all 67 API endpoints + auth middleware
  rules.js                 96   voucher allocation policy (pure, testable)
  time.js                  47   event-timezone calendar day via Intl
  meo-auth.js             151   optional Firestore accreditation lookup
  push.js                  98   Web Push broadcast, prunes dead subscriptions
  seed.js                 291   reference data for a fresh database
  xlsx-export.js          303   styled ExcelJS workbook export
  store/
    index.js               24   adapter selection from DATABASE_URL
    file-store.js         834   JSON file backend (local / single-laptop)
    pg-store.js         1,225   PostgreSQL backend (auto-creates + migrates tables)
    mongo-store.js        736   MongoDB backend
    schema.sql            160   reference DDL (pg-store creates these itself)
public/
  index.html / admin.html / share.html     thin shells; all UI is rendered in JS
  js/common.js            672   API client, auth storage, i18n, theming, icons, escaping
  js/app.js             1,227   client app — 4 tabs
  js/admin.js           2,879   admin dashboard — 15 tabs in 5 groups
  js/push.js / share.js / keyboard-nav.js / sw-register.js
  sw.js                   141   service worker (network-first shell, push handlers)
  css/styles.css + admin.css    design system (navy/gold, CSS custom properties)
scripts/                        init-db, reset-db, make-qr, generate-vapid-keys,
                                test-devices (puppeteer screenshots)
```

**Two files carry most of the weight:** `src/routes.js` (1,948 lines) and
`public/js/admin.js` (2,879 lines). Both are coherent and heavily commented, but they are
the obvious candidates for decomposition if the project grows.

---

## 4. Data model

Thirteen tables (Postgres naming; the Mongo and file adapters mirror the same shapes).

| Table | Holds | Notable constraints |
|---|---|---|
| `meta` | Event name, city, subtitle | single row (`CHECK id = 1`) |
| `locations` | Venues: MMC / Stadium / Training | `type` drives catering policy |
| `users` | email → accreditation number | email is the primary key |
| `vouchers` | The core record | `UNIQUE (email, location_id, date, meal_type)` |
| `voucher_logs` | Audit trail, keyed on accreditation number | action = `GENERATED` \| `REDEEMED` |
| `news` | Announcements | `attachments` + `translations` as JSON text |
| `press_conferences` | Schedule | `languages`, `translations` as JSON text |
| `transport` | Shuttle routes | `translations` as JSON text |
| `push_subscriptions` | Web Push endpoints | endpoint is the primary key |
| `staff_accounts` | Venue-bound volunteer/caterer logins | scrypt hash + per-account salt |
| `staff_sessions` | Bearer tokens for those accounts | 12-hour expiry |
| `venue_daily_quotas` | Per venue/date/meal caps | `UNIQUE (venue_id, date, meal_type)` |
| `venue_matchdays` | Stadium operating calendar | `UNIQUE (venue_id, date)` |

**Design points worth noting**

- The daily limit is enforced **twice**: once in application logic and once by the
  `uq_voucher_per_day` UNIQUE constraint. The route catches the resulting `DUP_VOUCHER`
  error as a race-condition backstop and returns a clean 409.
- `date` is a `TEXT` column holding `YYYY-MM-DD` **in the event timezone**, not a
  timestamp. This is what makes "one per day" mean *the venue's day*, not UTC's.
- `generated_count` for quotas is deliberately **not stored** — it is derived from the
  `vouchers` table on read, so it cannot drift from the source of truth.
- Expiry is **lazy plus swept**: `effectiveStatus()` treats any `Pending` voucher dated
  before today as `Expired` on read, and an hourly `setInterval` in `server.js` persists
  that transition.

---

## 5. Authentication and authorisation

This is the most intricate part of the system. There are **two parallel auth mechanisms**
and **six effective roles**.

### 5.1 Shared operator keys (header-based, no cookies, no sessions)

Four long random strings supplied as environment variables. Presented in a request header;
**never accepted in a query string**, so they cannot leak through access logs, browser
history or `Referer`.

| Env var | Header | Scope |
|---|---|---|
| `ADMIN_KEY` | `x-admin-key` | Everything. Required — the server refuses to boot without it. |
| `VOLUNTEER_KEY` | `x-volunteer-key` | Voucher redemption only. Required to boot. |
| `EDITOR_KEY` | `x-editor-key` | News / Press / Transport CRUD only. Optional; unset disables the role. |
| `BROADCAST_KEY` | `x-broadcast-key` | Redemption of HB/RTV (broadcaster) vouchers only. Optional. |

### 5.2 Per-user staff accounts (venue-bound)

Individual `volunteer` / `caterer` logins with username + password:

- **scrypt** hashing with a 16-byte per-account salt, 64-byte key, verified with
  `crypto.timingSafeEqual`.
- Login returns an opaque bearer token (`st_` + 24 random bytes) presented as
  `x-staff-token`, valid for 12 hours.
- **Each account is bound to exactly one venue.** Redeeming a voucher issued for a
  different venue returns `403 WRONG_VENUE` with an explicit message naming both venues.
  This is the key advantage over the shared volunteer key, which is unscoped by design
  (legacy).

### 5.3 Role capability matrix

| Role | Redeem | Content CRUD | Master data | Analytics / export | Quotas | Reset |
|---|---|---|---|---|---|---|
| `admin` | ✅ any venue | ✅ | ✅ | ✅ | ✅ | ✅ |
| `staff` (caterer) | ✅ own venue only | — | — | — | ✅ own venue | — |
| `staff` (volunteer) | ✅ own venue only | — | — | — | — | — |
| `volunteer` (shared key) | ✅ any venue | — | — | — | — | — |
| `broadcast-volunteer` | ✅ HB/RTV vouchers only | — | — | — | — | — |
| `editor` | — | ✅ News/Press/Transport | — | — | — | — |

Resolution order in `requireRedeemer`: a staff bearer token **wins over** a shared
volunteer key, so a venue-bound account stays scoped even if both are presented.

### 5.4 Rate limiting

Per-IP, via `express-rate-limit`, with `trust proxy = 1` so the real client IP is used
behind Railway's proxy:

| Endpoint group | Window | Max |
|---|---|---|
| `/admin/login` | 15 min | 20 |
| `/auth/login` (accreditation check) | 15 min | 40 |
| `POST /vouchers` | 1 min | 20 |
| `POST /admin/redeem` | 1 min | 100 (deliberately generous — a real scanning line) |
| Push subscribe/unsubscribe | 15 min | 30 |

### 5.5 The URL guard (presentation only, not access control)

`UrlGuard` in `common.js` strips query strings from the address bar, suppresses the
long-press/right-click menu on links and images, and **redirects a typed or forwarded
`/admin` link to the client app** unless the user arrived via the in-app Admin button
(a one-shot `sessionStorage` flag) or already holds a session.

The code comments are explicit that this is cosmetic — keeping URLs out of sight on an
installed PWA — and that server-side key checks remain the only real protection. Any
reviewer should read it that way too.

---

## 6. The MEO closed-loop accreditation gate

The **MEO Desk Portal** (Firebase project `meo-desk-operations-portal`) is the system of
record for who is accredited. `src/meo-auth.js` optionally validates login emails against
its Firestore `clients` collection in real time.

- Enabled by setting `MEO_SERVICE_ACCOUNT_JSON` (raw JSON or base64). Unset → the module
  reports `configured: false` and the app keeps its older open behaviour, so the live
  system keeps working until the key is provisioned.
- When **on**: an unknown email gets `403 NOT_ACCREDITED` with a fixed message directing
  them to the Media Welcome desk. A Firestore failure returns a retryable **503 rather
  than failing open** — an outage must never admit an unaccredited user.
- When **on**, voucher creation re-resolves the accreditation number server-side and
  **ignores any client-supplied value**, so a tampered request cannot borrow someone
  else's allowance.
- The broadcast-volunteer scope check **fails closed**: with no roster configured there is
  no way to prove a voucher is HB/RTV, so it returns `503 SCOPE_UNVERIFIABLE` rather than
  permitting the redeem.

`BROADCAST_CLIENT_ROLES = {HB, RTV}` is documented as needing to stay in lock-step with
`BROADCAST_ROLES` in the MEO Desk Portal — a cross-repo coupling worth knowing about.

---

## 7. Business rules

Centralised in `src/rules.js` as pure functions.

### Allocation policy — per accreditation, per venue, per calendar day

| Venue type | Entitlement |
|---|---|
| **MMC** (Main Media Centre) | 1 × Lunch **and** 1 × Dinner |
| **Stadium** | 1 × Meal total (Media Café access) |
| **Training site** | **None** — exists for transport/info only |

Limits are scoped **per location**, so a journalist who legitimately travels between the
MMC and two stadiums may hold a voucher at each. `rules.js` documents how to make the
limit global across a venue category instead (change the query at the call site; the rule
functions need no change).

### Additional gates applied at issue time, in order

1. **Duplicate check** on `accreditation + location + meal + date` — a second device or a
   different email cannot double-claim the same meal at the same venue.
2. **Eligibility** via `checkEligibility()` — defence in depth.
3. **Matchday gate** — Stadium venues only issue on dates present in `venue_matchdays`;
   otherwise `409 STADIUM_CLOSED`.
4. **Venue quota** — if an admin set an `allocated_limit` for that venue/date/meal,
   refuse past it with `409 QUOTA_EXHAUSTED`. An absent row means unlimited, so quota
   enforcement is opt-in per venue.
5. **Database UNIQUE constraint** — the final race-condition backstop.

### Lifecycle

`Pending → Redeemed` (atomic, succeeds once even under concurrency) or
`Pending → Expired` (lazily on read, swept hourly).

---

## 8. API surface

67 endpoints under `/api`. Error responses are uniform JSON — `{ error, code? }` — with
machine-readable codes (`NOT_ACCREDITED`, `LIMIT_REACHED`, `QUOTA_EXHAUSTED`,
`STADIUM_CLOSED`, `WRONG_VENUE`, `OUT_OF_SCOPE`, `ALREADY_REDEEMED`, `EXPIRED`,
`STAFF_SESSION_EXPIRED`, `DUP_VOUCHER`…) that the UI switches on.

**Public (client app)**

```
GET  /api/meta                      event branding, timezone, today
GET  /api/locations                 venues + meals each offers
GET  /api/theme                     admin-configured branding
GET  /api/tabs                      built-in + admin custom tabs
POST /api/auth/login                accreditation gate
POST /api/vouchers                  issue a voucher
GET  /api/vouchers?email=           today's vouchers (cross-device restore)
GET  /api/vouchers/active           active vouchers by accreditation
GET  /api/vouchers/:id              live status (drives the Pending→Redeemed badge)
GET  /api/news | /press-conferences | /transport | /categories | /teams | /rooms
GET  /api/push/vapid-public-key     503 when push is unconfigured
POST /api/push/subscribe | /unsubscribe
```

**Guarded** — `requireAdmin` (32 endpoints), `requireContentEditor` (9),
`requireRedeemer` (1: `POST /admin/redeem`), `requireQuotaAccess` (3).
Also `GET /admin/export.csv`, `GET /admin/export.xlsx` (styled ExcelJS workbook),
`GET /analytics`, `GET /admin/client-profile`, `POST /admin/reset-vouchers`
(requires `confirm: true`).

---

## 9. Front end

### Client app — 4 tabs
Meal Voucher · Press Conferences · News & Media Updates · Transport & Shuttles.
Hash-routed (`#news`). Admins can rename, reorder, re-icon or hide any built-in tab and
append custom tabs (static HTML, feed, or external link); route ids stay fixed so
navigation survives renames.

### Admin dashboard — 15 tabs in 5 groups
`Master Data & Venues` (Venues, Matchdays, Teams, PC Rooms, Categories) ·
`Catering & Vouchers` (Overview, Redeemer, Quotas) ·
`Content & Schedule` (News, Press, Transport) ·
`User Access & Roles` (Staff Accounts) ·
`System` (App Tabs, Design, Reset).

Scoped roles see a flat, much shorter nav. The **Redeemer** scans QR codes with the device
camera (vendored `jsqr.js`, no CDN) or accepts a typed voucher ID.

### Theming
A "Design Studio" writes branding to settings; `applyTheme()` maps it onto CSS custom
properties (`--brand`, `--accent`, `--bg`, `--font`, `--login-bg`) at runtime. The last
theme is cached in `localStorage` and applied on first paint to avoid a flash of
unbranded content. `server.js` serves a **dynamic `manifest.webmanifest`** reflecting the
admin's app name, icon and colours, so the installed PWA matches the branding.

### Internationalisation
English is the source language, with an admin-selectable second language displayed
*stacked underneath* rather than replacing it. 16 languages are offered with RTL support
for Arabic/Persian. Two layers: a fixed `UI_STRINGS` catalogue (admin-overridable) and
per-record `translations` JSON on news, press and transport rows.

### Service worker (`sw.js`, cache `media-hub-v43`)
- `/api/*` — **never cached**; offline returns a synthetic 503 JSON body.
- Documents, CSS, JS, manifest — **network-first**, cache refreshed on success. This is
  what guarantees a deploy is picked up on the next launch instead of a stale shell.
- Icons, fonts, vendor, images — cache-first.
- Handles `push` and `notificationclick` for news notifications (deep-links to `#news`).

---

## 10. Deployment

- **Container:** `node:20-alpine`, `npm install --omit=dev`, `CMD node server.js`.
- **Host:** Railway, service `web`, health check `/healthz`, restart on failure
  (max 10 retries). Deploys are **manual via `railway up`** from the working directory —
  a git push does *not* auto-deploy. `main` is the deploy-of-record.
- Also carries a `fly.toml` and a `Procfile`, so Fly.io and Heroku-style hosts work too.
- `railway up` honours `.gitignore` and `.dockerignore`, so `.env`, `node_modules` and
  the local `data.json` never enter the image.

### Environment variables (names only)
`PORT`, `DATABASE_URL`, `ADMIN_KEY`, `VOLUNTEER_KEY`, `EDITOR_KEY`, `BROADCAST_KEY`,
`EVENT_TIMEZONE` (default `Asia/Riyadh`), `ALLOWED_ORIGINS`, `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `MEO_SERVICE_ACCOUNT_JSON`, `MEO_PROJECT_ID`.

---

## 11. Security posture

### Done well

- **No defaults for secrets.** The server refuses to boot without `ADMIN_KEY` and
  `VOLUNTEER_KEY`, and never prints key values in its startup banner.
- **Header-only auth, no cookies** — which also means no CSRF surface.
- **CORS is an explicit allowlist**, never `*`; unset means no cross-origin browser access.
- **helmet CSP** scoped to what the app actually loads; `objectSrc: 'none'`.
- **Output escaping** is centralised in `esc()` and used consistently; the bilingual
  render helper `bi()` escapes both language variants.
- **Fail-closed** on accreditation and broadcast-scope lookups.
- **scrypt + `timingSafeEqual`** for staff passwords; hashes and salts are never returned
  by the API (there is an explicit `publicStaff()` projection).
- **Error handler** returns clean 4xx/5xx JSON and never leaks stack traces.
- **Audit trail** (`voucher_logs`) records generation and redemption with who scanned it;
  logging failures are best-effort and never block the operation.

### Worth attention

1. **Shared operator-key comparison is not constant-time.** The four keys are compared
   with `!==`. `crypto.timingSafeEqual` appears only in staff password verification.
   With rate limiting at 20 attempts / 15 min the practical risk is low, but it is an
   easy hardening win.
2. **Shared keys are inherently unattributable.** A redeem performed with the shared
   volunteer key logs only `"volunteer"`; a staff-account redeem logs username, role and
   venue. Migrating fully to staff accounts would make the audit trail complete.
3. **Keys live in `sessionStorage`**, readable by any script on the origin. The custom-tab
   feature (below) is the realistic path to such a script.
4. **Custom tab `content` is injected as raw HTML** (`innerHTML`, no escaping) — by
   design, since static tabs are meant to carry markup. It is admin-only, but it means an
   admin key is effectively script execution on every media user's device. Sanitising or
   sandboxing this would remove the sharpest edge in the app.
5. **`styleSrc` allows `'unsafe-inline'`** because the UI sets style attributes and CSS
   variables directly. Tightening it would require refactoring the theming layer.
6. **The CSP allows `https://cdn.jsdelivr.net` for scripts, but nothing loads from it** —
   `jsqr.js` is vendored locally. This allowance appears to be dead and could be dropped.
7. **No automated tests.** The only `devDependency` is `puppeteer`, used by
   `scripts/test-devices.js` to capture responsive screenshots. `rules.js` is pure and
   would be trivial to unit-test; the eligibility/quota/matchday interaction is the
   highest-value target.
8. **`promo_materials/` (~126 MB of marketing images) is not in `.dockerignore`** and is
   therefore baked into every container image. Harmless to behaviour, meaningful to build
   time and image size.
9. **The file store is not safe for concurrent production use** — it is documented as a
   local/single-laptop backend, and production correctly uses PostgreSQL.

---

## 12. Suggested focus areas for review

If asked to improve this codebase, the highest-leverage work, in order:

1. **Add a test suite** around `rules.js` and the voucher-issue path (duplicate detection,
   quota exhaustion, matchday gating, the expiry boundary at local midnight).
2. **Sanitise custom-tab HTML**, or render it in a sandboxed iframe.
3. **Constant-time key comparison** for the four shared operator keys.
4. **Decompose `routes.js` and `admin.js`** into per-domain modules — both are coherent
   today but are the natural friction point for new contributors.
5. **Complete the migration from shared keys to venue-bound staff accounts**, which would
   fix attribution and scoping together.
6. **Add `promo_materials/` to `.dockerignore`.**

---

## 13. Glossary

| Term | Meaning |
|---|---|
| **MMC** | Main Media Centre — the central press facility |
| **SMC** | Stadium Media Centre |
| **ACR** | Accreditation number — the closed-loop primary key for a person |
| **MEO** | Media & Event Operations; the MEO Desk Portal is the accreditation system of record |
| **HB / RTV** | Host Broadcaster / Rights-holding TV — broadcaster client roles |
| **PC** | Press conference |
| **Media Café** | Stadium catering outlet a Stadium voucher grants access to |
| **Matchday** | A date on which a stadium is operationally open for catering |
