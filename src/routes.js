'use strict';

/**
 * REST API for the Media Hub. All handlers are async and talk to the storage
 * adapter (file / Postgres / MongoDB) selected at startup — they never care
 * which one is active.
 *
 *   PUBLIC (client app)
 *     GET    /api/meta                      event branding + timezone + today
 *     GET    /api/locations                 venues + the meals each one offers
 *     GET    /api/user/:email               is this email already registered?
 *     POST   /api/auth/login                closed-loop gate: validate email vs MEO roster
 *     POST   /api/vouchers                  request a voucher (ACR-keyed, shift dedup)
 *     GET    /api/vouchers/active           today's active vouchers by accreditation (cross-device)
 *     GET    /api/vouchers/:id              live voucher status (Pending/Redeemed)
 *     GET    /api/news                       news feed
 *     GET    /api/press-conferences          schedule
 *     GET    /api/transport                  shuttle info
 *     GET    /api/push/vapid-public-key      Web Push public key (503 if unconfigured)
 *     POST   /api/push/subscribe             register a browser for News push notifications
 *     POST   /api/push/unsubscribe           remove a push subscription
 *
 *   ADMIN  (require x-admin-key header) — full access
 *     POST   /api/admin/login               validate a key, returns its role
 *     GET    /api/analytics                 dashboard metrics + live feed
 *     GET    /api/admin/client-profile      one client's full meal history (generated vs consumed)
 *     POST   /api/admin/redeem              catering: validate & redeem a voucher (logs REDEEMED)
 *     GET    /api/admin/export.csv          download full voucher log (CSV)
 *     POST·PUT·DELETE /api/locations[/:id]  venue manager
 *     POST·PUT·DELETE /api/news[/:id]       news manager (POST also broadcasts a push notification)
 *     POST·PUT·DELETE /api/press-conferences[/:id]   press manager
 *     POST   /api/admin/reset-vouchers      wipe ALL voucher data (needs confirm:true)
 *     POST·PUT·DELETE /api/admin/tabs[/:id] client-app custom tab manager
 *     GET    /api/tabs                      custom tabs (public sees "all" tabs;
 *                                           admin/volunteer keys widen the list)
 *
 *   VOLUNTEER  (require x-volunteer-key header) — redeem only
 *     POST   /api/admin/redeem              same endpoint as admin, scoped access
 */

const express = require('express');
const os = require('os');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');
const store = require('./store');
const push = require('./push');
const meoAuth = require('./meo-auth');
const { allowedMeals, checkEligibility, STATUS, LOCATION_TYPES } = require('./rules');
const { eventTimezone, todayInTz } = require('./time');
const { buildVoucherWorkbook } = require('./xlsx-export');

// Exact copy the UI shows (and the closed-loop spec mandates) when an email is
// not in the MEO accreditation roster.
const NOT_ACCREDITED_MESSAGE =
  'Your email and accreditation were not found in the system. Please proceed to the MMC/SMC Media Welcome desk.';

const router = express.Router();

// Shared secrets, required from the environment — no defaults (R-2). server.js
// refuses to boot if these are unset, so they are guaranteed non-empty here.
const ADMIN_KEY = process.env.ADMIN_KEY;

// Scoped secret for volunteers — voucher redemption only.
const VOLUNTEER_KEY = process.env.VOLUNTEER_KEY;

// Scoped secret for content editors — News, Press Conferences and Transport
// CRUD only. Optional: leave unset to disable the editor role entirely.
const EDITOR_KEY = process.env.EDITOR_KEY || '';

// Scoped secret for Broadcasting Volunteers — meal-voucher redemption ONLY,
// and (when the MEO closed-loop gate is configured) only for vouchers whose
// accreditation resolves to a broadcast client (HB / RTV) in the MEO Desk
// Portal roster. Optional: leave unset to disable the role entirely.
const BROADCAST_KEY = process.env.BROADCAST_KEY || '';

// Client role codes considered "broadcasting" for the broadcast-volunteer
// redemption scope. Mirrors BROADCAST_ROLES in the MEO Desk Portal
// (src/lib/roles.js) — kept in lock-step so a role added there gets echoed
// here in the same PR.
const BROADCAST_CLIENT_ROLES = new Set(['HB', 'RTV']);

// ---- rate limiting (R-4) ----------------------------------------------------
// Brute-forcing the admin/volunteer key happens at the login endpoint, so that
// gets the strictest limit. Public voucher creation gets a looser cap to stop
// spam. Redemption is already key-gated and used rapidly by catering staff, so
// its limit is generous — high enough never to hinder a real scanning line.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});
const voucherLimiter = rateLimit({
  windowMs: 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down and try again shortly.' },
});
const redeemLimiter = rateLimit({
  windowMs: 60 * 1000, max: 100,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
});
const pushLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
});
// Login/accreditation checks. Moderately strict to blunt email enumeration
// while staying generous enough for real media staff signing in.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 40,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});

// ---- helpers ----------------------------------------------------------------

/** Short, human-friendly unique id, e.g. "MV-7F3K9Q". */
function uid(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

const VENUE_PREFIX = { MMC: 'MMC', Stadium: 'STD', Training: 'TRN' };

function isEmail(s) {
  return typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/** Validate the browser-standard PushSubscription JSON shape. */
function isPushSubscription(body) {
  return !!(
    body &&
    typeof body.endpoint === 'string' &&
    /^https:\/\//i.test(body.endpoint) &&
    body.keys &&
    typeof body.keys.p256dh === 'string' &&
    typeof body.keys.auth === 'string'
  );
}

// ---- news attachments (images / PDFs stored as base64 data URLs) ------------
const ATT_ALLOWED = /^(image\/(png|jpe?g|gif|webp)|application\/pdf)$/i;
const ATT_MAX_BYTES = 3 * 1024 * 1024; // 3 MB per file (decoded)
const ATT_MAX_COUNT = 4;

/** Validate/normalise a list of attachments. @returns {ok, attachments}|{ok:false,error} */
function validateAttachments(raw) {
  if (raw === undefined || raw === null) return { ok: true, attachments: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'Attachments must be a list.' };
  if (raw.length > ATT_MAX_COUNT) return { ok: false, error: `Please attach at most ${ATT_MAX_COUNT} files.` };
  const out = [];
  for (const a of raw) {
    if (!a || typeof a.dataUrl !== 'string') return { ok: false, error: 'Invalid attachment.' };
    const m = a.dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return { ok: false, error: 'Each attachment must be a base64 data URL.' };
    if (!ATT_ALLOWED.test(m[1])) return { ok: false, error: 'Only images (PNG/JPG/GIF/WebP) and PDFs are allowed.' };
    if (Math.floor((m[2].length * 3) / 4) > ATT_MAX_BYTES) {
      return { ok: false, error: `“${a.name || 'A file'}” is too large (max 3 MB each).` };
    }
    out.push({ name: String(a.name || 'file').slice(0, 140), type: m[1], dataUrl: a.dataUrl });
  }
  return { ok: true, attachments: out };
}

// ---- theme / design settings ------------------------------------------------
const THEME_FONTS = ['IBM Plex Sans', 'Inter', 'Poppins', 'Montserrat', 'Roboto', 'System'];
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const IMG_DATA_RE = /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/;

// Client-app built-in tab ids (the four hardcoded tabs). Kept in sync with the
// TABS list in public/js/app.js — admins can rename / reorder / hide these but
// not add new ones here (custom tabs go through /api/admin/tabs).
const BUILT_IN_TAB_IDS = ['voucher', 'press', 'news', 'transport'];

/** Validate/normalise submitted theme fields (only those present are touched). */
function sanitizeTheme(body) {
  const t = {};
  for (const k of ['brandColor', 'accentColor', 'bgColor']) {
    if (body[k] === undefined) continue;
    const v = String(body[k] || '').trim();
    if (v === '' || HEX_RE.test(v)) t[k] = v;
    else return { ok: false, error: `Invalid colour value for ${k}.` };
  }
  for (const k of ['headerTitle', 'headerSubtitle']) {
    if (body[k] !== undefined) t[k] = String(body[k]).slice(0, 80);
  }
  // PWA identity (install prompt + home-screen icon label). appName is the full
  // install name; appShortName is the short label shown under the icon.
  if (body.appName !== undefined) t.appName = String(body.appName).slice(0, 60);
  if (body.appShortName !== undefined) t.appShortName = String(body.appShortName).slice(0, 20);
  // Second display language for the bilingual UI. '' disables it; otherwise a
  // 2-letter ISO code (validated against the client LANGUAGES catalogue there —
  // here we only enforce the shape).
  if (body.secondLanguage !== undefined) {
    const c = String(body.secondLanguage || '').trim().toLowerCase();
    if (c === '' || /^[a-z]{2}$/.test(c)) t.secondLanguage = c;
    else return { ok: false, error: 'Invalid second language.' };
  }
  // Admin overrides for the fixed UI strings: { key: { en: '...', ar: '...' } }.
  // Unknown-shaped entries are dropped so the client can trust the structure.
  if (body.uiStrings !== undefined) {
    if (body.uiStrings === null || typeof body.uiStrings !== 'object' || Array.isArray(body.uiStrings)) {
      return { ok: false, error: 'uiStrings must be an object keyed by string id.' };
    }
    const out = {};
    let keyCount = 0;
    for (const key of Object.keys(body.uiStrings)) {
      if (keyCount >= 200 || !/^[a-zA-Z0-9._-]{1,48}$/.test(key)) continue;
      const raw = body.uiStrings[key];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = {};
      for (const lang of Object.keys(raw)) {
        if (!/^[a-z]{2}$/.test(lang)) continue;
        const v = String(raw[lang] == null ? '' : raw[lang]).slice(0, 600);
        if (v.trim()) entry[lang] = v;
      }
      if (Object.keys(entry).length) { out[key] = entry; keyCount++; }
    }
    t.uiStrings = out;
  }
  if (body.font !== undefined) t.font = THEME_FONTS.includes(String(body.font)) ? String(body.font) : 'IBM Plex Sans';
  // logo    = header brand-mark shown in the app bar
  // appIcon = PWA install / home-screen icon (independent of the header logo)
  for (const [k, max, label] of [['logo', 1.2 * 1024 * 1024, 'Logo'], ['appIcon', 1.2 * 1024 * 1024, 'App icon'], ['background', 2.6 * 1024 * 1024, 'Background']]) {
    if (body[k] === undefined) continue;
    const v = String(body[k] || '');
    if (v === '') { t[k] = ''; continue; }
    const m = v.match(IMG_DATA_RE);
    if (!m) return { ok: false, error: `${label} must be an image (PNG/JPG/GIF/WebP/SVG).` };
    if (Math.floor((m[2].length * 3) / 4) > max) return { ok: false, error: `${label} image is too large.` };
    t[k] = v;
  }
  // Per-tab overrides for the client app's built-in tabs — label, order,
  // hidden, iconName. Unknown ids and unknown fields are silently dropped so
  // the client can trust the shape without extra defensive code.
  if (body.builtInTabs !== undefined) {
    if (body.builtInTabs === null || typeof body.builtInTabs !== 'object' || Array.isArray(body.builtInTabs)) {
      return { ok: false, error: 'builtInTabs must be an object keyed by tab id.' };
    }
    const out = {};
    for (const id of BUILT_IN_TAB_IDS) {
      const raw = body.builtInTabs[id];
      if (!raw || typeof raw !== 'object') continue;
      const entry = {};
      if (raw.label !== undefined) entry.label = String(raw.label).slice(0, 30);
      if (raw.order !== undefined) {
        const n = Number(raw.order);
        if (!Number.isFinite(n)) return { ok: false, error: `Invalid order for tab "${id}".` };
        entry.order = Math.round(n);
      }
      if (raw.hidden !== undefined) entry.hidden = !!raw.hidden;
      // Icon name must be a plain identifier — the client resolves it against
      // the ICONS object and falls back to the default glyph on miss, so we
      // just enforce a shape here without a strict allowlist (that would need
      // to stay in sync across two files).
      if (raw.iconName !== undefined) {
        const iconName = String(raw.iconName).trim();
        if (iconName && /^[a-zA-Z][a-zA-Z0-9]{0,30}$/.test(iconName)) entry.iconName = iconName;
        else if (iconName === '') entry.iconName = '';
      }
      if (Object.keys(entry).length) out[id] = entry;
    }
    t.builtInTabs = out;
  }
  // Default landing tab on app launch. Empty string = "no override, use News".
  // The client resolves this at init time; unknown ids are treated as empty.
  if (body.defaultTab !== undefined) {
    const raw = String(body.defaultTab || '').trim();
    // Accept built-in ids as-is, and custom-tab refs of the form "ct-<id>".
    if (raw === '' || BUILT_IN_TAB_IDS.includes(raw) || /^ct-[A-Z0-9-]{1,40}$/i.test(raw)) {
      t.defaultTab = raw;
    } else {
      return { ok: false, error: 'Invalid defaultTab value.' };
    }
  }
  return { ok: true, theme: t };
}

/** A voucher's effective status, applying same-day expiry without a DB write. */
function effectiveStatus(v, today) {
  if (v.status === STATUS.PENDING && v.date < today) return STATUS.EXPIRED;
  return v.status;
}

/** Generate a QR data-URL encoding the voucher id (server-side, offline-friendly). */
async function voucherQr(id) {
  try {
    return await QRCode.toDataURL(id, { margin: 1, scale: 6, errorCorrectionLevel: 'M' });
  } catch (err) {
    console.error('[qr] generation failed:', err.message);
    return '';
  }
}

/** Normalise a scanned/typed voucher id (QR may encode plain id or JSON). */
function normalizeVoucherId(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (s.startsWith('{')) {
    try {
      const o = JSON.parse(s);
      if (o && o.id) s = String(o.id);
    } catch (e) {
      /* not JSON — use as-is */
    }
  }
  return s.toUpperCase();
}

/**
 * Gate admin-only endpoints behind the shared key. Header only (R-6): the key
 * is never accepted in the query string, so it can't leak via access logs,
 * browser history, or Referer headers.
 */
function requireAdmin(req, res, next) {
  const key = req.get('x-admin-key');
  if (!key || key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized — invalid admin key.' });
  }
  req.role = 'admin';
  next();
}

/**
 * Gate CMS endpoints reserved for News / Press / Transport content. Admits the
 * admin key (full access) or the editor key (content-only, no analytics, no
 * exports, no branding, no reset, no client data). Editors present the key in
 * the x-editor-key header so it can't be confused with an admin session.
 */
function requireContentEditor(req, res, next) {
  const adminKey = req.get('x-admin-key');
  if (adminKey && adminKey === ADMIN_KEY) { req.role = 'admin'; return next(); }
  const editorKey = req.get('x-editor-key');
  if (EDITOR_KEY && editorKey && editorKey === EDITOR_KEY) { req.role = 'editor'; return next(); }
  return res.status(401).json({ error: 'Unauthorized — invalid key.' });
}

// ---- staff accounts (venue-scoped) ------------------------------------------
// Scrypt with a per-account salt; parameters chosen so verification stays under
// ~50 ms on modest hardware but is still expensive enough for an offline
// attacker to slow to a crawl.
const SCRYPT_KEYLEN = 64;
const STAFF_SESSION_HOURS = 12;
const STAFF_ROLES = ['volunteer', 'caterer'];
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/i;

function hashStaffPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN);
  return { passwordSalt: salt.toString('hex'), passwordHash: hash.toString('hex') };
}

function verifyStaffPassword(password, saltHex, expectedHex) {
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

function newStaffToken() {
  return 'st_' + crypto.randomBytes(24).toString('hex');
}

/** Public projection of a staff account (never leaks the hash / salt). */
function publicStaff(a) {
  if (!a) return null;
  return {
    id: a.id,
    username: a.username,
    role: a.role,
    venueId: a.venueId,
    venueName: a.venueName,
    active: a.active !== false,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt || a.createdAt,
  };
}

/**
 * Resolve the current caller into { role, staff }. Staff bearer wins over the
 * shared volunteer key so a venue-bound account is scoped even if both are
 * presented. On failure calls next with a 401; on success attaches req.role /
 * req.staff and calls next.
 */
async function requireRedeemer(req, res, next) {
  const staffToken = req.get('x-staff-token');
  if (staffToken) {
    try {
      const session = await store.getStaffSession(staffToken);
      if (!session || (session.expiresAt || '') <= new Date().toISOString()) {
        return res.status(401).json({ code: 'STAFF_SESSION_EXPIRED', error: 'Your session has expired. Please sign in again.' });
      }
      const staff = await store.getStaffAccount(session.staffId);
      if (!staff || staff.active === false) {
        return res.status(401).json({ code: 'STAFF_ACCOUNT_DISABLED', error: 'This account is no longer active.' });
      }
      req.role = 'staff';
      req.staff = staff;
      return next();
    } catch (err) {
      console.error('[staff] session lookup failed:', err.message);
      return res.status(500).json({ error: 'Server error. Please try again.' });
    }
  }
  const adminKey = req.get('x-admin-key');
  if (adminKey && adminKey === ADMIN_KEY) { req.role = 'admin'; return next(); }
  const volunteerKey = req.get('x-volunteer-key');
  if (volunteerKey && volunteerKey === VOLUNTEER_KEY) { req.role = 'volunteer'; return next(); }
  const broadcastKey = req.get('x-broadcast-key');
  if (BROADCAST_KEY && broadcastKey && broadcastKey === BROADCAST_KEY) {
    req.role = 'broadcast-volunteer';
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized — invalid key.' });
}

/**
 * Append a voucher lifecycle event to the transactional audit trail, keyed on
 * the accreditation number. Best-effort — a logging failure never blocks the
 * voucher operation itself.
 *   action: 'GENERATED' | 'REDEEMED'
 *   extra:  { shiftWindow, location, scannedBy }
 */
function logVoucher(action, voucher, extra) {
  const entry = {
    id: uid('VLOG'),
    accreditationNumber: voucher.accreditationNumber || '',
    voucherId: voucher.id,
    action,
    shiftWindow: (extra && extra.shiftWindow) || voucher.mealType || '',
    location: (extra && extra.location) || voucher.locationName || '',
    scannedBy: (extra && extra.scannedBy) || '',
    timestamp: new Date().toISOString(),
  };
  Promise.resolve()
    .then(() => store.addVoucherLog(entry))
    .catch((err) => console.error('[voucher-log] failed to record:', err.message));
  return entry;
}

/** Record an admin action in the audit log (best-effort — never blocks the response). */
async function logAudit(action, detail, actor) {
  try {
    await store.addAudit({
      id: uid('LOG'),
      action,
      detail: String(detail || '').slice(0, 300),
      actor: String(actor || 'admin').slice(0, 80),
      at: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[audit] failed to record action:', err.message);
  }
}

// ---- custom client-app tabs ---------------------------------------------------
const TAB_CONTENT_TYPES = ['static', 'feed', 'external-link'];
const TAB_PERMISSIONS = ['all', 'admin', 'volunteer'];

/** Validate/normalise a submitted tab. Partial=true keeps only provided fields. */
function sanitizeTab(body, partial) {
  const t = {};
  if (!partial || body.title !== undefined) {
    const title = String(body.title || '').trim().slice(0, 60);
    if (!title) return { ok: false, error: 'Please enter a tab title.' };
    t.title = title;
  }
  if (!partial || body.route !== undefined) {
    let route = String(body.route || '').trim().toLowerCase();
    if (!route && t.title) route = '/' + t.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!/^\/[a-z0-9\-\/]{1,60}$/.test(route)) {
      return { ok: false, error: 'Route must look like /custom-tab (letters, numbers, dashes).' };
    }
    t.route = route;
  }
  if (!partial || body.content_type !== undefined) {
    const ct = String(body.content_type || 'static').trim();
    if (!TAB_CONTENT_TYPES.includes(ct)) {
      return { ok: false, error: `content_type must be one of: ${TAB_CONTENT_TYPES.join(', ')}.` };
    }
    t.content_type = ct;
  }
  if (!partial || body.content !== undefined) {
    const content = String(body.content || '');
    if (content.length > 200 * 1024) return { ok: false, error: 'Tab content is too large (max 200 KB).' };
    t.content = content;
  }
  if (!partial || body.order !== undefined) {
    const order = Number(body.order);
    t.order = Number.isFinite(order) ? Math.round(order) : 0;
  }
  if (!partial || body.permissions !== undefined) {
    const perm = String(body.permissions || 'all').trim().toLowerCase();
    if (!TAB_PERMISSIONS.includes(perm)) {
      return { ok: false, error: `permissions must be one of: ${TAB_PERMISSIONS.join(', ')}.` };
    }
    t.permissions = perm;
  }
  // Optional icon override — a name resolved by the client against its ICONS
  // registry. Empty string is a valid "clear override" value.
  if (body.iconName !== undefined) {
    const iconName = String(body.iconName || '').trim();
    if (iconName === '' || /^[a-zA-Z][a-zA-Z0-9]{0,30}$/.test(iconName)) t.iconName = iconName;
    else return { ok: false, error: 'iconName must be a simple identifier.' };
  }
  return { ok: true, tab: t };
}

function sortTabs(list) {
  return list.slice().sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.title).localeCompare(String(b.title)));
}

/** Wrap an async handler so rejections become clean 500s. */
function wrap(fn) {
  return (req, res) => fn(req, res).catch((err) => {
    console.error(`[api] ${req.method} ${req.path} failed:`, err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Server error. Please try again.' });
  });
}

// =============================================================================
//  PUBLIC
// =============================================================================

router.get('/meta', wrap(async (req, res) => {
  const meta = await store.getMeta();
  res.json({ ...meta, timezone: eventTimezone(), today: todayInTz() });
}));

// Venues, each annotated with the meal types it offers plus today's operating
// window (matchday for stadiums) and per-meal quota state, so the client can
// build the meal selector, grey-out closed stadiums, and warn on exhausted
// quotas without a second round-trip.
router.get('/locations', wrap(async (req, res) => {
  const today = todayInTz();
  const [locations, quotas, matchdays] = await Promise.all([
    store.listLocations(),
    store.listVenueQuotas({ date: today }),
    store.listMatchdays({ date: today }),
  ]);
  const matchdaySet = new Set(matchdays.map((m) => m.venueId));

  const enriched = await Promise.all(locations.map(async (l) => {
    const meals = allowedMeals(l.type);
    const isStadium = l.type === 'Stadium';
    const isOperatingToday = isStadium ? matchdaySet.has(l.id) : true;
    const closedReason = (isStadium && !isOperatingToday)
      ? 'This venue is closed for catering today as there is no match scheduled.'
      : '';
    // Per-meal quota snapshot for today. { Lunch: {allocated, generated, remaining}, ... }
    const quotaSnap = {};
    for (const meal of meals) {
      const row = quotas.find((r) => r.venueId === l.id && r.mealType === meal);
      if (!row) { quotaSnap[meal] = { unlimited: true }; continue; }
      const generated = await store.countVouchersFor({ venueId: l.id, date: today, mealType: meal });
      const remaining = Math.max(0, row.allocatedLimit - generated);
      quotaSnap[meal] = {
        unlimited: false,
        allocatedLimit: row.allocatedLimit,
        generatedCount: generated,
        remaining,
        exhausted: remaining <= 0,
      };
    }
    return {
      ...l,
      allowedMeals: meals,
      operatingToday: isOperatingToday,
      closedReason,
      quotas: quotaSnap,
    };
  }));
  res.json(enriched);
}));

// Lets the client hide the accreditation field for returning users. Returns
// only whether the email is on file — never the accreditation number itself
// (R-3): this endpoint is public and email-addressable, so echoing PII would
// let anyone harvest accreditation numbers by guessing emails.
router.get('/user/:email', wrap(async (req, res) => {
  const email = String(req.params.email || '').trim().toLowerCase();
  const user = await store.getUserByEmail(email);
  res.json({ known: !!user });
}));

// ---- Closed-loop authentication gateway -------------------------------------
// Validates a login email against the MEO Desk Portal's accreditation roster.
// The Meals/Voucher flow calls this before letting anyone generate a voucher.
router.post('/auth/login', authLimiter, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!isEmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  // Strict gate off (no MEO key configured yet): keep the app's open behaviour
  // so the live system works until the service account is set. The client then
  // uses the legacy first-contact accreditation flow.
  if (!meoAuth.configured) {
    const existing = await store.getUserByEmail(email);
    return res.json({
      ok: true,
      strict: false,
      accreditationNumber: existing ? existing.accreditationNumber : null,
      knownLocally: !!existing,
    });
  }

  let result;
  try {
    result = await meoAuth.lookupClientByEmail(email);
  } catch (err) {
    // A backend/Firestore failure must not silently let an unaccredited user
    // through — surface a retryable error instead.
    return res.status(503).json({ error: 'Could not verify accreditation right now. Please try again.' });
  }

  if (!result.found) {
    return res.status(403).json({ code: 'NOT_ACCREDITED', error: NOT_ACCREDITED_MESSAGE });
  }

  // Mirror the roster identity into the local users table so downstream lookups
  // and the audit trail have a consistent record.
  const existing = await store.getUserByEmail(email);
  if (!existing) {
    await store.createUser({ email, accreditationNumber: result.accreditationNumber, createdAt: new Date().toISOString() });
  }

  res.json({
    ok: true,
    strict: true,
    accreditationNumber: result.accreditationNumber,
    name: result.name || '',
  });
}));

// Issue a voucher — the heart of the system. Every rule is enforced here,
// server-side, so the browser cannot talk its way around the daily limits.
router.post('/vouchers', voucherLimiter, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const accreditationNumber = String(req.body.accreditationNumber || '').trim();
  const locationId = String(req.body.locationId || '').trim();
  const mealType = String(req.body.mealType || '').trim();

  if (!isEmail(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const location = await store.getLocation(locationId);
  if (!location) {
    return res.status(400).json({ error: 'Please choose a valid location.' });
  }
  if (!allowedMeals(location.type).includes(mealType)) {
    return res.status(400).json({ error: `Please choose a valid meal type for ${location.name}.` });
  }

  // --- Identity: the accreditation number is the primary key (R: closed loop).
  // When the MEO gate is on, we re-resolve the accreditation from the roster
  // server-side and IGNORE any client-supplied value, so a tampered request
  // can't spoof someone else's allowance. When the gate is off, we fall back to
  // the legacy first-contact behaviour.
  let acr = accreditationNumber;
  let firstTime = false;
  if (meoAuth.configured) {
    let lookup;
    try { lookup = await meoAuth.lookupClientByEmail(email); }
    catch (err) { return res.status(503).json({ error: 'Could not verify accreditation right now. Please try again.' }); }
    if (!lookup.found) {
      return res.status(403).json({ code: 'NOT_ACCREDITED', error: NOT_ACCREDITED_MESSAGE });
    }
    acr = lookup.accreditationNumber;
    const existing = await store.getUserByEmail(email);
    firstTime = !existing;
    if (!existing) await store.createUser({ email, accreditationNumber: acr, createdAt: new Date().toISOString() });
  } else {
    let user = await store.getUserByEmail(email);
    firstTime = !user;
    if (!user) {
      if (!accreditationNumber) {
        return res.status(400).json({
          code: 'ACCREDITATION_REQUIRED',
          error: 'First-time request: please provide your accreditation number.',
        });
      }
      user = { email, accreditationNumber, createdAt: new Date().toISOString() };
      await store.createUser(user);
    }
    acr = user.accreditationNumber;
  }

  const date = todayInTz();

  // --- Anti-cheat: one voucher per [ACR_ID] + [location] + [shift(=meal type)]
  // per day, enforced on the accreditation number so a second device / different
  // email can't double-claim the SAME meal at the SAME venue. Scoped per-location
  // so a client can legitimately hold Lunch + Dinner at the MMC and a Media Café
  // Meal at each stadium they attend. ---
  const acrMeal = await store.findAcrMealVouchers({ accreditationNumber: acr, locationId, mealType, date });
  if (acrMeal.length) {
    const prior = acrMeal[0];
    return res.status(409).json({
      code: 'LIMIT_REACHED',
      error: `Your ${mealType === 'Meal' ? 'Media Café meal' : mealType} voucher at ${location.name} for today has already been issued.`,
      voucher: { ...prior, status: effectiveStatus(prior, date), qr: await voucherQr(prior.id) },
    });
  }

  // Secondary per-location eligibility (kept as a defence-in-depth check).
  const existingAtLocation = await store.findDayVouchers({ email, locationId, date });
  const eligibility = checkEligibility({ existing: existingAtLocation, location, mealType });
  if (!eligibility.ok) {
    return res.status(409).json({ code: eligibility.code, error: eligibility.message });
  }

  // --- Matchday gate: stadium venues only operate on scheduled matchdays. ---
  if (location.type === 'Stadium') {
    const open = await store.hasMatchday({ venueId: location.id, date });
    if (!open) {
      return res.status(409).json({
        code: 'STADIUM_CLOSED',
        error: 'This venue is closed for catering today as there is no match scheduled.',
      });
    }
  }

  // --- Venue daily quota: when an admin has set an allocated_limit for this
  // venue/date/meal, refuse to generate more than that many vouchers. Absent
  // row = unlimited (opt-in enforcement). ---
  const quota = await store.getVenueQuota({ venueId: location.id, date, mealType });
  if (quota) {
    const generated = await store.countVouchersFor({ venueId: location.id, date, mealType });
    if (generated >= quota.allocatedLimit) {
      return res.status(409).json({
        code: 'QUOTA_EXHAUSTED',
        error: "Sorry, today's meal voucher quota for this venue has been fully claimed. Please check back later or visit the Media Desk.",
      });
    }
  }

  // --- Issue. ---
  const issuedAt = new Date().toISOString();
  const voucher = {
    id: uid('MV'),
    email,
    accreditationNumber: acr,
    locationId: location.id,
    locationName: location.name,
    locationType: location.type,
    mealType,
    date,
    status: STATUS.PENDING,
    issuedAt,
    redeemedAt: null,
  };

  try {
    await store.createVoucher(voucher);
  } catch (err) {
    // Backstop: the DB UNIQUE constraint caught a duplicate (e.g. a race).
    if (err.code === 'DUP_VOUCHER') {
      return res.status(409).json({
        code: 'LIMIT_REACHED',
        error: `You have already claimed your ${mealType === 'Meal' ? 'Media Café meal' : mealType} at ${location.name} today.`,
      });
    }
    throw err;
  }

  // Transactional audit log — GENERATED. Best-effort (never blocks the issue).
  logVoucher('GENERATED', voucher, { shiftWindow: mealType, location: location.name });

  // QR encodes the Voucher ID (generated server-side, so the client needs no
  // QR library or internet connection). The catering scanner reads this id.
  const qr = await voucherQr(voucher.id);

  res.status(201).json({ voucher: { ...voucher, qr }, registeredNow: firstTime });
}));

// All of a media member's vouchers for TODAY (the event-tz calendar day), each
// with a freshly generated QR. This is what lets the client re-display a user's
// vouchers after they close/reopen the app — from any device — until the day
// rolls over. Keyed on email (the cached identity).
router.get('/vouchers', wrap(async (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!isEmail(email)) return res.status(400).json({ error: 'A valid email is required.' });

  const today = todayInTz();
  const list = (await store.findUserDayVouchers({ email, date: today }))
    .sort((a, b) => String(a.issuedAt).localeCompare(String(b.issuedAt)));

  const vouchers = await Promise.all(
    list.map(async (v) => ({ ...v, status: effectiveStatus(v, today), qr: await voucherQr(v.id) }))
  );
  res.json({ date: today, vouchers });
}));

// Cross-device retrieval: today's active (Pending) vouchers for an accreditation
// number, each with a fresh QR. On login the client calls this so a voucher
// generated on a laptop shows instantly on the phone without re-generating.
router.get('/vouchers/active', wrap(async (req, res) => {
  const accreditationNumber = String(req.query.accreditation || '').trim();
  if (!accreditationNumber) return res.status(400).json({ error: 'An accreditation number is required.' });

  const today = todayInTz();
  const list = (await store.findActiveVouchersByAccreditation({ accreditationNumber, date: today }))
    .sort((a, b) => String(a.issuedAt).localeCompare(String(b.issuedAt)));

  const vouchers = await Promise.all(
    list.map(async (v) => ({ ...v, status: effectiveStatus(v, today), qr: await voucherQr(v.id) }))
  );
  res.json({ date: today, vouchers });
}));

// Live voucher status — lets the client card flip Pending → Redeemed in real time.
router.get('/vouchers/:id', wrap(async (req, res) => {
  const id = normalizeVoucherId(req.params.id);
  const v = await store.getVoucher(id);
  if (!v) return res.status(404).json({ error: 'Voucher not found.' });
  const today = todayInTz();
  res.json({
    id: v.id,
    status: effectiveStatus(v, today),
    mealType: v.mealType,
    locationName: v.locationName,
    locationType: v.locationType,
    date: v.date,
    issuedAt: v.issuedAt,
    redeemedAt: v.redeemedAt,
  });
}));

router.get('/news', wrap(async (req, res) => {
  const news = (await store.listNews()).sort(
    (a, b) =>
      (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
      new Date(b.timestamp) - new Date(a.timestamp)
  );
  res.json(news);
}));

router.get('/press-conferences', wrap(async (req, res) => {
  const list = (await store.listPress()).sort((a, b) =>
    (a.date + a.time).localeCompare(b.date + b.time)
  );
  res.json(list);
}));

router.get('/transport', wrap(async (req, res) => {
  res.json(await store.listTransport());
}));

router.get('/categories', wrap(async (req, res) => {
  res.json(await store.listCategories());
}));

router.get('/theme', wrap(async (req, res) => {
  res.json(await store.getSettings());
}));

// Custom tabs for the Media Client app. Public callers only see tabs marked
// "all"; presenting a valid admin/volunteer key widens the visible set.
router.get('/tabs', wrap(async (req, res) => {
  const adminKey = req.get('x-admin-key') || req.query.key;
  const volunteerKey = req.get('x-volunteer-key');
  const role = adminKey === ADMIN_KEY ? 'admin' : volunteerKey === VOLUNTEER_KEY ? 'volunteer' : 'public';
  const tabs = sortTabs(await store.listTabs()).filter((t) => {
    const perm = t.permissions || 'all';
    if (perm === 'all') return true;
    if (role === 'admin') return true; // admins see everything
    return perm === role;
  });
  res.json(tabs);
}));

// A shareable QR code that opens the Media Client app. The encoded URL is the
// address the app is actually being served on (the request Host), so it works
// both on the venue LAN and once deployed to the cloud — no hardcoding. When
// opened via localhost, we substitute a LAN IP so other devices can reach it.
router.get('/share', wrap(async (req, res) => {
  const url = shareBaseUrl(req);
  let qr = '';
  try {
    qr = await QRCode.toDataURL(url, { margin: 1, scale: 9, errorCorrectionLevel: 'M', color: { dark: '#12274a', light: '#ffffff' } });
  } catch (err) {
    console.error('[qr] share generation failed:', err.message);
  }
  res.json({ url, qr });
}));

// ---- Web Push (VAPID) --------------------------------------------------------

// The public key is not secret (it's embedded in every subscribe request the
// browser makes) — safe to serve to anyone.
router.get('/push/vapid-public-key', (req, res) => {
  if (!push.configured) return res.status(503).json({ error: 'Push notifications are not configured.' });
  res.json({ publicKey: push.publicKey });
});

router.post('/push/subscribe', pushLimiter, wrap(async (req, res) => {
  if (!push.configured) return res.status(503).json({ error: 'Push notifications are not configured.' });
  if (!isPushSubscription(req.body)) return res.status(400).json({ error: 'Invalid push subscription.' });
  await store.savePushSubscription({
    endpoint: req.body.endpoint,
    keys: { p256dh: req.body.keys.p256dh, auth: req.body.keys.auth },
    createdAt: new Date().toISOString(),
  });
  res.status(201).json({ ok: true });
}));

router.post('/push/unsubscribe', pushLimiter, wrap(async (req, res) => {
  const endpoint = String(req.body.endpoint || '');
  if (!endpoint) return res.status(400).json({ error: 'endpoint is required.' });
  await store.deletePushSubscription(endpoint);
  res.json({ ok: true });
}));

// Admin diagnostic: how many subscribers exist, and can we deliver to them?
router.get('/admin/push/status', requireAdmin, wrap(async (req, res) => {
  const subs = await store.listPushSubscriptions();
  res.json({ configured: push.configured, subscriberCount: subs.length });
}));

router.post('/admin/push/test', requireAdmin, wrap(async (req, res) => {
  if (!push.configured) return res.status(503).json({ error: 'Push notifications are not configured.' });
  const result = await push.sendTestPush();
  res.json({ ok: true, ...result });
}));

function firstLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const net of ifaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return null;
}

function shareBaseUrl(req) {
  const host = req.get('host') || `localhost:${process.env.PORT || 3000}`;
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0];
  // Behind a localhost address, swap in a LAN IP so phones can actually reach it.
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
    const ip = firstLanIp();
    if (ip) {
      const port = host.includes(':') ? host.split(':')[1] : (process.env.PORT || 3000);
      return `http://${ip}:${port}/`;
    }
  }
  return `${proto}://${host}/`;
}

// =============================================================================
//  ADMIN
// =============================================================================

router.post('/admin/login', loginLimiter, wrap(async (req, res) => {
  // The dashboard's unlock screen accepts either the shared operator key OR
  // a per-user staff account (username + password) — both call this endpoint
  // so the client only has one login flow to render.
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (username && password) {
    const account = await store.getStaffAccountByUsername(username);
    if (!account || account.active === false || !verifyStaffPassword(password, account.passwordSalt, account.passwordHash)) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    // Housekeeping: drop expired sessions before issuing a new one.
    try { await store.pruneStaffSessions(new Date().toISOString()); } catch (e) { /* non-fatal */ }
    const now = new Date();
    const session = {
      token: newStaffToken(),
      staffId: account.id,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + STAFF_SESSION_HOURS * 3600 * 1000).toISOString(),
    };
    await store.createStaffSession(session);
    return res.json({ ok: true, role: 'staff', token: session.token, staff: publicStaff(account), expiresAt: session.expiresAt });
  }
  const key = String(req.body.key || '');
  if (key === ADMIN_KEY) return res.json({ ok: true, role: 'admin' });
  if (key === VOLUNTEER_KEY) return res.json({ ok: true, role: 'volunteer' });
  if (EDITOR_KEY && key === EDITOR_KEY) return res.json({ ok: true, role: 'editor' });
  if (BROADCAST_KEY && key === BROADCAST_KEY) return res.json({ ok: true, role: 'broadcast-volunteer' });
  return res.status(401).json({ error: 'Incorrect key.' });
}));

// Staff logout — best-effort session revoke. Idempotent.
router.post('/admin/logout', wrap(async (req, res) => {
  const token = req.get('x-staff-token') || String(req.body.token || '');
  if (token) { try { await store.deleteStaffSession(token); } catch (e) { /* non-fatal */ } }
  res.json({ ok: true });
}));

// ---- Staff account manager (admin) ------------------------------------------

function normalizeStaffPayload(body, { requirePassword }) {
  const username = String(body.username || '').trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    return { error: 'Username must be 3–32 characters (letters, digits, dot, underscore or hyphen).' };
  }
  const role = String(body.role || 'volunteer').trim().toLowerCase();
  if (!STAFF_ROLES.includes(role)) {
    return { error: `Role must be one of: ${STAFF_ROLES.join(', ')}.` };
  }
  const venueId = String(body.venueId || '').trim();
  if (!venueId) return { error: 'Please assign a venue.' };
  const password = String(body.password || '');
  if (requirePassword && password.length < 6) {
    return { error: 'Password must be at least 6 characters.' };
  }
  if (!requirePassword && password && password.length < 6) {
    return { error: 'Password must be at least 6 characters.' };
  }
  return { username, role, venueId, password };
}

router.get('/admin/staff', requireAdmin, wrap(async (req, res) => {
  const rows = (await store.listStaffAccounts()) || [];
  res.json(rows.map(publicStaff));
}));

router.post('/admin/staff', requireAdmin, wrap(async (req, res) => {
  const p = normalizeStaffPayload(req.body || {}, { requirePassword: true });
  if (p.error) return res.status(400).json({ error: p.error });
  const venue = await store.getLocation(p.venueId);
  if (!venue) return res.status(400).json({ error: 'Assigned venue not found.' });
  const clash = await store.getStaffAccountByUsername(p.username);
  if (clash) return res.status(409).json({ error: 'A staff account with that username already exists.' });
  const now = new Date().toISOString();
  const { passwordHash, passwordSalt } = hashStaffPassword(p.password);
  const account = {
    id: uid('STF'),
    username: p.username,
    passwordHash,
    passwordSalt,
    role: p.role,
    venueId: venue.id,
    venueName: venue.name,
    active: req.body.active === undefined ? true : !!req.body.active,
    createdAt: now,
    updatedAt: now,
  };
  await store.createStaffAccount(account);
  await logAudit('staff-added', `Added ${account.role} account "${account.username}" @ ${account.venueName}.`, req.body.admin);
  res.status(201).json(publicStaff(account));
}));

router.put('/admin/staff/:id', requireAdmin, wrap(async (req, res) => {
  const existing = await store.getStaffAccount(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Staff account not found.' });
  const updates = {};
  if (req.body.username !== undefined) {
    const username = String(req.body.username).trim().toLowerCase();
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Username must be 3–32 characters (letters, digits, dot, underscore or hyphen).' });
    }
    if (username !== existing.username) {
      const clash = await store.getStaffAccountByUsername(username);
      if (clash && clash.id !== existing.id) return res.status(409).json({ error: 'That username is already taken.' });
    }
    updates.username = username;
  }
  if (req.body.role !== undefined) {
    const role = String(req.body.role).trim().toLowerCase();
    if (!STAFF_ROLES.includes(role)) return res.status(400).json({ error: `Role must be one of: ${STAFF_ROLES.join(', ')}.` });
    updates.role = role;
  }
  if (req.body.venueId !== undefined) {
    const venue = await store.getLocation(String(req.body.venueId).trim());
    if (!venue) return res.status(400).json({ error: 'Assigned venue not found.' });
    updates.venueId = venue.id;
    updates.venueName = venue.name;
  }
  if (req.body.active !== undefined) updates.active = !!req.body.active;
  if (req.body.password) {
    if (String(req.body.password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const { passwordHash, passwordSalt } = hashStaffPassword(req.body.password);
    updates.passwordHash = passwordHash;
    updates.passwordSalt = passwordSalt;
  }
  updates.updatedAt = new Date().toISOString();
  const updated = await store.updateStaffAccount(existing.id, updates);
  await logAudit('staff-updated', `Updated staff account "${updated.username}" (${updated.role} @ ${updated.venueName}).`, req.body.admin);
  res.json(publicStaff(updated));
}));

/**
 * Gate the quota management endpoints. Full admins can see & manage every
 * venue; caterer staff accounts can see & top up ONLY their own assigned
 * venue. Volunteers and editors have no access.
 */
async function requireQuotaAccess(req, res, next) {
  const staffToken = req.get('x-staff-token');
  if (staffToken) {
    try {
      const session = await store.getStaffSession(staffToken);
      if (!session || (session.expiresAt || '') <= new Date().toISOString()) {
        return res.status(401).json({ code: 'STAFF_SESSION_EXPIRED', error: 'Your session has expired. Please sign in again.' });
      }
      const staff = await store.getStaffAccount(session.staffId);
      if (!staff || staff.active === false || staff.role !== 'caterer') {
        return res.status(403).json({ error: 'Caterer or administrator access is required to manage quotas.' });
      }
      req.role = 'staff';
      req.staff = staff;
      return next();
    } catch (err) {
      console.error('[quota-access] session lookup failed:', err.message);
      return res.status(500).json({ error: 'Server error. Please try again.' });
    }
  }
  const adminKey = req.get('x-admin-key');
  if (adminKey && adminKey === ADMIN_KEY) { req.role = 'admin'; return next(); }
  return res.status(401).json({ error: 'Unauthorized.' });
}

// ---- Venue quotas + matchdays ----------------------------------------------

const MEAL_TYPES_ALL = ['Lunch', 'Dinner', 'Meal'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Enrich a raw quota row with the venue name + live generated count. */
async function decorateQuota(row) {
  const venue = await store.getLocation(row.venueId);
  const generated = await store.countVouchersFor({ venueId: row.venueId, date: row.date, mealType: row.mealType });
  const remaining = Math.max(0, (row.allocatedLimit || 0) - generated);
  return {
    ...row,
    venueName: venue ? venue.name : row.venueId,
    venueType: venue ? venue.type : '',
    generatedCount: generated,
    remaining,
    exhausted: remaining <= 0,
  };
}

router.get('/admin/venue-quotas', requireQuotaAccess, wrap(async (req, res) => {
  const date = String(req.query.date || todayInTz());
  if (!DATE_RE.test(date)) return res.status(400).json({ error: 'Invalid date.' });
  const filter = { date };
  if (req.staff) filter.venueId = req.staff.venueId; // caterer: scope to own venue
  const rows = await store.listVenueQuotas(filter);
  const decorated = await Promise.all(rows.map(decorateQuota));

  // Also surface unset venues so the admin can see "no quota configured yet"
  // and quickly add one — but only for MMC & Stadium types that actually
  // offer meals (Training sites are excluded from catering).
  const allVenues = await store.listLocations();
  const matchdaysToday = req.staff
    ? [{ venueId: req.staff.venueId, date }]  // caterer only needs their own
    : await store.listMatchdays({ date });
  const matchdaySet = new Set(matchdaysToday.map((m) => m.venueId));
  const venuesInScope = allVenues.filter((v) => {
    if (req.staff && v.id !== req.staff.venueId) return false;
    return allowedMeals(v.type).length > 0;
  });

  res.json({
    date,
    quotas: decorated,
    venues: venuesInScope.map((v) => ({
      id: v.id, name: v.name, type: v.type,
      allowedMeals: allowedMeals(v.type),
      operatingToday: v.type === 'Stadium' ? matchdaySet.has(v.id) : true,
    })),
    scope: req.staff ? 'caterer' : 'admin',
  });
}));

router.put('/admin/venue-quotas', requireQuotaAccess, wrap(async (req, res) => {
  // Admin-only: hard-set the allocated_limit for a slot.
  if (req.role !== 'admin') return res.status(403).json({ error: 'Only administrators may hard-set a quota. Caterers may top up.' });
  const venueId = String(req.body.venueId || '').trim();
  const date = String(req.body.date || '').trim();
  const mealType = String(req.body.mealType || '').trim();
  const allocatedLimit = Math.round(Number(req.body.allocatedLimit));
  if (!venueId || !DATE_RE.test(date) || !MEAL_TYPES_ALL.includes(mealType)) {
    return res.status(400).json({ error: 'Provide venueId, date (YYYY-MM-DD) and a valid mealType.' });
  }
  if (!Number.isFinite(allocatedLimit) || allocatedLimit < 0 || allocatedLimit > 100000) {
    return res.status(400).json({ error: 'allocatedLimit must be a non-negative integer.' });
  }
  const venue = await store.getLocation(venueId);
  if (!venue) return res.status(404).json({ error: 'Venue not found.' });
  if (!allowedMeals(venue.type).includes(mealType)) {
    return res.status(400).json({ error: `${mealType} is not a valid meal at ${venue.name}.` });
  }
  const row = await store.upsertVenueQuota({ venueId, date, mealType, allocatedLimit });
  await logAudit('quota-set', `${venue.name} · ${date} · ${mealType} → ${allocatedLimit}`, req.body.admin || (req.staff && req.staff.username));
  res.json(await decorateQuota(row));
}));

router.post('/admin/venue-quotas/topup', requireQuotaAccess, wrap(async (req, res) => {
  const venueId = String(req.body.venueId || '').trim();
  const date = String(req.body.date || '').trim();
  const mealType = String(req.body.mealType || '').trim();
  const amount = Math.round(Number(req.body.amount));
  if (!venueId || !DATE_RE.test(date) || !MEAL_TYPES_ALL.includes(mealType)) {
    return res.status(400).json({ error: 'Provide venueId, date (YYYY-MM-DD) and a valid mealType.' });
  }
  if (!Number.isFinite(amount) || amount === 0) {
    return res.status(400).json({ error: 'amount must be a non-zero integer.' });
  }
  // Caterers may only top-up their own venue and may only increase (never decrement).
  if (req.staff) {
    if (venueId !== req.staff.venueId) return res.status(403).json({ error: 'You can only top up quotas for your assigned venue.' });
    if (amount < 0) return res.status(403).json({ error: 'Caterers can only add to a quota. Ask an administrator to reduce it.' });
  }
  const venue = await store.getLocation(venueId);
  if (!venue) return res.status(404).json({ error: 'Venue not found.' });
  if (!allowedMeals(venue.type).includes(mealType)) {
    return res.status(400).json({ error: `${mealType} is not a valid meal at ${venue.name}.` });
  }
  const row = await store.topupVenueQuota({ venueId, date, mealType, amount });
  const actor = (req.staff && `${req.staff.username} (caterer)`) || req.body.admin || 'admin';
  await logAudit('quota-topup', `${venue.name} · ${date} · ${mealType} ${amount >= 0 ? '+' : ''}${amount} → ${row.allocatedLimit}`, actor);
  res.json(await decorateQuota(row));
}));

router.delete('/admin/venue-quotas/:id', requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteVenueQuota(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Quota not found.' });
  await logAudit('quota-removed', `Removed quota ${req.params.id}`, req.query.admin);
  res.json({ ok: true });
}));

// ---- Matchday manager (admin-only) ------------------------------------------

router.get('/admin/matchdays', requireAdmin, wrap(async (req, res) => {
  const filter = {};
  if (req.query.venueId) filter.venueId = String(req.query.venueId);
  if (req.query.date && DATE_RE.test(String(req.query.date))) filter.date = String(req.query.date);
  const rows = await store.listMatchdays(filter);
  const venues = await store.listLocations();
  const byId = Object.fromEntries(venues.map((v) => [v.id, v]));
  res.json(rows.map((r) => ({ ...r, venueName: (byId[r.venueId] || {}).name || r.venueId })));
}));

router.post('/admin/matchdays', requireAdmin, wrap(async (req, res) => {
  const venueId = String(req.body.venueId || '').trim();
  const date = String(req.body.date || '').trim();
  const note = String(req.body.note || '').slice(0, 140);
  if (!venueId || !DATE_RE.test(date)) return res.status(400).json({ error: 'Provide venueId and date (YYYY-MM-DD).' });
  const venue = await store.getLocation(venueId);
  if (!venue) return res.status(404).json({ error: 'Venue not found.' });
  if (venue.type !== 'Stadium') return res.status(400).json({ error: 'Matchdays apply to stadium venues only.' });
  const row = await store.addMatchday({ venueId, date, note });
  await logAudit('matchday-added', `${venue.name} · ${date}${note ? ` — ${note}` : ''}`, req.body.admin);
  res.status(201).json({ ...row, venueName: venue.name });
}));

router.put('/admin/matchdays/:id', requireAdmin, wrap(async (req, res) => {
  const existing = (await store.listMatchdays()).find((m) => m.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Matchday not found.' });
  const updates = {};
  if (req.body.date !== undefined) {
    const date = String(req.body.date || '').trim();
    if (!DATE_RE.test(date)) return res.status(400).json({ error: 'Provide date as YYYY-MM-DD.' });
    updates.date = date;
  }
  if (req.body.note !== undefined) updates.note = String(req.body.note || '').slice(0, 140);
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to update.' });
  let row;
  try { row = await store.updateMatchday(req.params.id, updates); }
  catch (e) {
    if (e && e.code === 'DUPLICATE') return res.status(409).json({ error: e.message });
    throw e;
  }
  if (!row) return res.status(404).json({ error: 'Matchday not found.' });
  const venue = await store.getLocation(row.venueId);
  const bits = [];
  if (updates.date && updates.date !== existing.date) bits.push(`date ${existing.date} → ${updates.date}`);
  if (updates.note !== undefined && updates.note !== (existing.note || '')) bits.push(`note updated`);
  await logAudit('matchday-updated', `${(venue && venue.name) || row.venueId} · ${bits.join('; ') || 'no-op'}`, req.body.admin);
  res.json({ ...row, venueName: venue ? venue.name : row.venueId });
}));

router.delete('/admin/matchdays/:id', requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteMatchday(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Matchday not found.' });
  await logAudit('matchday-removed', `Removed matchday ${req.params.id}`, req.query.admin);
  res.json({ ok: true });
}));

router.delete('/admin/staff/:id', requireAdmin, wrap(async (req, res) => {
  const existing = await store.getStaffAccount(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Staff account not found.' });
  await store.deleteStaffAccount(existing.id);
  await logAudit('staff-removed', `Removed staff account "${existing.username}".`, req.query.admin);
  res.json({ ok: true });
}));

router.get('/analytics', requireAdmin, wrap(async (req, res) => {
  const today = todayInTz();
  await store.expireStale(today);
  const [vouchers, uniqueUsers] = await Promise.all([store.listVouchers(), store.countUsers()]);

  const byMeal = { Lunch: 0, Dinner: 0, Meal: 0 };
  const byType = { MMC: 0, Training: 0, Stadium: 0 };
  const byStatus = { Pending: 0, Redeemed: 0, Expired: 0 };
  const byLocation = {};
  let issuedToday = 0;
  let redeemedToday = 0;

  for (const v of vouchers) {
    byMeal[v.mealType] = (byMeal[v.mealType] || 0) + 1;
    byType[v.locationType] = (byType[v.locationType] || 0) + 1;
    byStatus[v.status] = (byStatus[v.status] || 0) + 1;
    byLocation[v.locationName] = (byLocation[v.locationName] || 0) + 1;
    if (v.date === today) {
      issuedToday += 1;
      if (v.status === STATUS.REDEEMED) redeemedToday += 1;
    }
  }

  // Feed: most-recent activity first (a fresh scan jumps to the top).
  const recent = vouchers
    .map((v) => ({ ...v, activityAt: v.redeemedAt || v.issuedAt }))
    .sort((a, b) => new Date(b.activityAt) - new Date(a.activityAt))
    .slice(0, 30);

  // Admin action log (voucher resets, tab changes) for the activity feed.
  let audit = [];
  try { audit = await store.listAudit(20); } catch (err) { /* older DBs may lack the table */ }

  res.json({
    total: vouchers.length,
    issuedToday,
    redeemedToday,
    redeemedTotal: byStatus.Redeemed,
    uniqueUsers,
    stadiumMeals: byMeal.Meal,
    byMeal,
    byType,
    byStatus,
    byLocation,
    recent,
    audit,
    today,
  });
}));

// ---- Client Profile (admin) --------------------------------------------------
// Full meal history for one accredited client, keyed on accreditation number.
// Powers the Admin "Client Profile" drill-down: generated vs consumed meals.
router.get('/admin/client-profile', requireAdmin, wrap(async (req, res) => {
  const accreditation = String(req.query.accreditation || '').trim();
  const email = String(req.query.email || '').trim().toLowerCase();

  // Resolve the accreditation number from an email if that's what was given.
  let acr = accreditation;
  let user = null;
  if (!acr && email) {
    user = await store.getUserByEmail(email);
    if (user) acr = user.accreditationNumber;
  }
  if (!acr) return res.status(400).json({ error: 'Provide an accreditation number or a known email.' });

  const today = todayInTz();
  const [logs, allVouchers] = await Promise.all([
    store.listVoucherLogsByAccreditation(acr).catch(() => []),
    store.listVouchers(),
  ]);

  // Every voucher this accreditation holds (across days), newest first.
  const vouchers = allVouchers
    .filter((v) => v.accreditationNumber === acr)
    .map((v) => ({ ...v, status: effectiveStatus(v, today) }))
    .sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)));

  const generated = logs.filter((l) => l.action === 'GENERATED').length;
  const redeemed = logs.filter((l) => l.action === 'REDEEMED').length;

  res.json({
    accreditationNumber: acr,
    email: (user && user.email) || (vouchers[0] && vouchers[0].email) || email || '',
    summary: { generated, redeemed, outstanding: Math.max(0, generated - redeemed) },
    logs,
    vouchers,
  });
}));

// ---- Voucher reset (danger zone) ---------------------------------------------
// Wipes ALL voucher data (Pending, Redeemed, Expired). Counters and the live
// feed are derived from vouchers, so they reset with it. Users, venues, news
// and settings are untouched. Requires an explicit confirm flag.

router.post('/admin/reset-vouchers', requireAdmin, wrap(async (req, res) => {
  if (req.body.confirm !== true && req.body.confirm !== 'true') {
    return res.status(400).json({
      code: 'CONFIRM_REQUIRED',
      error: 'Reset not performed — send confirm: true to wipe all voucher data.',
    });
  }
  const removed = await store.resetVouchers();
  await logAudit('reset-vouchers', `Cleared ${removed} voucher(s) and reset analytics counters.`, req.body.admin);
  console.log(`[admin] voucher data reset — ${removed} voucher(s) removed.`);
  res.json({ ok: true, removed });
}));

// ---- Client-app tab manager ----------------------------------------------------

router.post('/admin/tabs', requireAdmin, wrap(async (req, res) => {
  const s = sanitizeTab(req.body || {}, false);
  if (!s.ok) return res.status(400).json({ error: s.error });
  const tab = { id: uid('TAB'), content: '', order: 0, permissions: 'all', iconName: '', ...s.tab };
  const existing = await store.listTabs();
  if (existing.some((t) => t.route === tab.route)) {
    return res.status(409).json({ error: `A tab already uses the route ${tab.route}.` });
  }
  await store.createTab(tab);
  await logAudit('tab-added', `Added client tab “${tab.title}” (${tab.route}).`, req.body.admin);
  res.status(201).json({ ok: true, tab, tabs: sortTabs(await store.listTabs()) });
}));

router.put('/admin/tabs/:id', requireAdmin, wrap(async (req, res) => {
  const s = sanitizeTab(req.body || {}, true);
  if (!s.ok) return res.status(400).json({ error: s.error });
  if (s.tab.route) {
    const clash = (await store.listTabs()).find((t) => t.route === s.tab.route && t.id !== req.params.id);
    if (clash) return res.status(409).json({ error: `A tab already uses the route ${s.tab.route}.` });
  }
  const updated = await store.updateTab(req.params.id, s.tab);
  if (!updated) return res.status(404).json({ error: 'Tab not found.' });
  await logAudit('tab-updated', `Updated client tab “${updated.title}” (${updated.route}).`, req.body.admin);
  res.json({ ok: true, tab: updated, tabs: sortTabs(await store.listTabs()) });
}));

router.delete('/admin/tabs/:id', requireAdmin, wrap(async (req, res) => {
  const tabs = await store.listTabs();
  const tab = tabs.find((t) => t.id === req.params.id);
  const ok = await store.deleteTab(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Tab not found.' });
  await logAudit('tab-removed', `Removed client tab “${tab ? tab.title : req.params.id}”.`);
  res.json({ ok: true, tabs: sortTabs(await store.listTabs()) });
}));

// ---- Catering Staff Voucher Redeemer ----------------------------------------

router.post('/admin/redeem', redeemLimiter, requireRedeemer, wrap(async (req, res) => {
  const id = normalizeVoucherId(req.body.voucherId || req.body.id);
  if (!id) return res.status(400).json({ code: 'INVALID', error: 'Please scan or enter a voucher ID.' });

  const today = todayInTz();
  const v = await store.getVoucher(id);
  if (!v) {
    return res.status(404).json({ code: 'NOT_FOUND', error: `No voucher found for "${id}".` });
  }

  // Venue-scope check — a staff account is bound to exactly one venue and
  // must not redeem vouchers issued for a different one. Admins keep their
  // global override; the shared volunteer key is unscoped by design (legacy).
  if (req.staff && v.locationId !== req.staff.venueId) {
    return res.status(403).json({
      code: 'WRONG_VENUE',
      error: `Access Denied: This voucher is valid for ${v.locationName}, but you are logged into ${req.staff.venueName}.`,
      voucher: v,
      staffVenue: { id: req.staff.venueId, name: req.staff.venueName },
    });
  }

  // Broadcasting-scope check — the broadcast-volunteer key is intended for
  // HB/RTV client vouchers only. When the MEO closed-loop gate is
  // configured, verify the client's role in the roster; when unconfigured
  // we fail-closed (no roster = no way to prove scope), except vouchers
  // with no accreditation are already impossible under closed-loop.
  if (req.role === 'broadcast-volunteer') {
    if (!meoAuth.configured) {
      return res.status(503).json({
        code: 'SCOPE_UNVERIFIABLE',
        error: 'Broadcasting scope requires the MEO closed-loop gate. Ask an admin to configure MEO_SERVICE_ACCOUNT_JSON.',
      });
    }
    let lookup;
    try {
      lookup = await meoAuth.lookupClientByAccreditation(v.accreditationNumber);
    } catch (err) {
      return res.status(503).json({ code: 'SCOPE_LOOKUP_FAILED', error: 'Could not verify client scope right now. Please try again.' });
    }
    if (!lookup.found || !BROADCAST_CLIENT_ROLES.has(lookup.role)) {
      return res.status(403).json({
        code: 'OUT_OF_SCOPE',
        error: 'This voucher belongs to a non-broadcasting client. Broadcasting volunteers may only redeem HB/RTV vouchers.',
        voucher: v,
      });
    }
  }

  const status = effectiveStatus(v, today);
  if (status === STATUS.EXPIRED) {
    return res.status(409).json({ code: 'EXPIRED', error: 'This voucher has expired.', voucher: v });
  }
  if (status === STATUS.REDEEMED) {
    return res.status(409).json({
      code: 'ALREADY_REDEEMED',
      error: 'This voucher has already been redeemed.',
      voucher: v,
      redeemedAt: v.redeemedAt,
    });
  }

  // Atomic Pending → Redeemed (only succeeds once, even under concurrency).
  const redeemed = await store.redeemVoucher(id, new Date().toISOString());
  if (!redeemed) {
    const fresh = await store.getVoucher(id);
    return res.status(409).json({
      code: 'ALREADY_REDEEMED',
      error: 'This voucher has already been redeemed.',
      voucher: fresh,
      redeemedAt: fresh && fresh.redeemedAt,
    });
  }

  // Transactional audit log — REDEEMED, with the redeeming location + who
  // scanned it (admin or volunteer, per the key presented).
  logVoucher('REDEEMED', redeemed, {
    shiftWindow: redeemed.mealType,
    location: redeemed.locationName,
    scannedBy: req.staff
      ? `${req.staff.username} (${req.staff.role} @ ${req.staff.venueName})`
      : (req.role || 'staff'),
  });

  res.json({ ok: true, code: 'REDEEMED', voucher: redeemed });
}));

// ---- CSV export -------------------------------------------------------------

router.get('/admin/export.csv', requireAdmin, wrap(async (req, res) => {
  const today = todayInTz();
  await store.expireStale(today);
  const vouchers = (await store.listVouchers()).sort((a, b) =>
    String(a.issuedAt).localeCompare(String(b.issuedAt))
  );

  const cols = [
    ['Voucher ID', (v) => v.id],
    ['Email', (v) => v.email],
    ['Accreditation', (v) => v.accreditationNumber],
    ['Location', (v) => v.locationName],
    ['Location Type', (v) => v.locationType],
    ['Meal Type', (v) => v.mealType],
    ['Date', (v) => v.date],
    ['Status', (v) => v.status],
    ['Issued At', (v) => v.issuedAt],
    ['Redeemed At', (v) => v.redeemedAt || ''],
  ];

  const cell = (val) => {
    const s = String(val == null ? '' : val);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map((c) => c[0]).join(',')];
  for (const v of vouchers) lines.push(cols.map((c) => cell(c[1](v))).join(','));

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="afc2027-vouchers-${today}.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM for Excel compatibility
}));

// ---- Excel export (executive-styled .xlsx) ----------------------------------

router.get('/admin/export.xlsx', requireAdmin, wrap(async (req, res) => {
  const today = todayInTz();
  await store.expireStale(today);
  const vouchers = (await store.listVouchers()).sort((a, b) =>
    String(a.issuedAt).localeCompare(String(b.issuedAt))
  );

  const wb = buildVoucherWorkbook(vouchers, { generatedOn: new Date().toISOString() });
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="afc2027-vouchers-${today}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

// ---- Venue Manager (CMS) ----------------------------------------------------

const VENUE_CODE_RE = /^[A-Z0-9]{2,5}$/;

// Normalise the optional extended fields (code, caterers[], languages[],
// active). Returns { ok, fields } — invalid values become a 400.
function sanitizeVenueExtras(body) {
  const out = {};
  if (body.code !== undefined) {
    const c = String(body.code || '').trim().toUpperCase();
    if (c === '' || VENUE_CODE_RE.test(c)) out.code = c;
    else return { ok: false, error: 'Venue code must be 2–5 uppercase letters or digits.' };
  }
  if (body.caterers !== undefined) {
    let arr = body.caterers;
    if (typeof arr === 'string') arr = arr.split(',');
    if (!Array.isArray(arr)) return { ok: false, error: 'Caterers must be a list.' };
    const clean = [];
    for (const v of arr) {
      const s = String(v || '').trim();
      if (s && !clean.includes(s)) clean.push(s.slice(0, 80));
      if (clean.length >= 6) break;
    }
    out.caterers = clean;
  }
  if (body.languages !== undefined) {
    out.languages = sanitizeLangCodes(body.languages);
  }
  if (body.active !== undefined) out.active = !!body.active;
  return { ok: true, fields: out };
}

router.post('/locations', requireAdmin, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const type = String(req.body.type || '').trim();
  if (!name) return res.status(400).json({ error: 'Please enter a venue name.' });
  if (!LOCATION_TYPES.includes(type)) {
    return res.status(400).json({ error: 'Type must be one of: MMC, Stadium, Training.' });
  }
  const extras = sanitizeVenueExtras(req.body);
  if (!extras.ok) return res.status(400).json({ error: extras.error });
  const loc = {
    id: uid(VENUE_PREFIX[type] || 'VEN'),
    name,
    type,
    zone: String(req.body.zone || '').trim(),
    window: String(req.body.window || '').trim(),
    code: '',
    caterers: [],
    languages: [],
    active: true,
    ...extras.fields,
  };
  await store.createLocation(loc);
  res.status(201).json(loc);
}));

router.put('/locations/:id', requireAdmin, wrap(async (req, res) => {
  const fields = {};
  if (req.body.name !== undefined) fields.name = String(req.body.name).trim();
  if (req.body.zone !== undefined) fields.zone = String(req.body.zone).trim();
  if (req.body.window !== undefined) fields.window = String(req.body.window).trim();
  if (req.body.type !== undefined) {
    const type = String(req.body.type).trim();
    if (!LOCATION_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Type must be one of: MMC, Stadium, Training.' });
    }
    fields.type = type;
  }
  const extras = sanitizeVenueExtras(req.body);
  if (!extras.ok) return res.status(400).json({ error: extras.error });
  Object.assign(fields, extras.fields);
  const updated = await store.updateLocation(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'Venue not found.' });
  res.json(updated);
}));

router.delete('/locations/:id', requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteLocation(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Venue not found.' });
  res.json({ ok: true });
}));

// ---- News CMS ---------------------------------------------------------------

router.post('/news', requireContentEditor, wrap(async (req, res) => {
  const att = validateAttachments(req.body.attachments);
  if (!att.ok) return res.status(400).json({ error: att.error });
  const item = {
    id: uid('NW'),
    title: String(req.body.title || '').trim() || 'Untitled update',
    body: String(req.body.body || '').trim(),
    category: String(req.body.category || 'Announcement').trim(),
    pinned: !!req.body.pinned,
    timestamp: new Date().toISOString(),
    attachments: att.attachments,
    translations: sanitizeTranslations(req.body.translations, ['title', 'body']),
  };
  await store.createNews(item);
  // Notify subscribed browsers. Best-effort — a broadcast failure never blocks
  // the publish itself, so the admin's save always succeeds.
  let pushResult = { sent: 0, failed: 0, total: 0 };
  try { pushResult = await push.sendNewsPush(item); } catch (err) { console.error('[push] broadcast failed:', err.message); }
  res.status(201).json({ ...item, push: pushResult });
}));

router.put('/news/:id', requireContentEditor, wrap(async (req, res) => {
  const fields = {};
  for (const f of ['title', 'body', 'category']) {
    if (req.body[f] !== undefined) fields[f] = String(req.body[f]).trim();
  }
  if (req.body.pinned !== undefined) fields.pinned = !!req.body.pinned;
  if (req.body.attachments !== undefined) {
    const att = validateAttachments(req.body.attachments);
    if (!att.ok) return res.status(400).json({ error: att.error });
    fields.attachments = att.attachments;
  }
  if (req.body.translations !== undefined) fields.translations = sanitizeTranslations(req.body.translations, ['title', 'body']);
  const updated = await store.updateNews(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'News item not found.' });
  res.json(updated);
}));

router.delete('/news/:id', requireContentEditor, wrap(async (req, res) => {
  const ok = await store.deleteNews(req.params.id);
  if (!ok) return res.status(404).json({ error: 'News item not found.' });
  res.json({ ok: true });
}));

// ---- Categories CMS ---------------------------------------------------------

router.post('/categories', requireAdmin, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Please enter a category name.' });
  const item = {
    id: uid('CAT'),
    name,
    color: String(req.body.color || '#5c6a7e').trim() || '#5c6a7e',
  };
  await store.createCategory(item);
  res.status(201).json(item);
}));

router.put('/categories/:id', requireAdmin, wrap(async (req, res) => {
  const fields = {};
  if (req.body.name !== undefined) fields.name = String(req.body.name).trim();
  if (req.body.color !== undefined) fields.color = String(req.body.color).trim();
  const updated = await store.updateCategory(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'Category not found.' });
  res.json(updated);
}));

router.delete('/categories/:id', requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteCategory(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Category not found.' });
  res.json({ ok: true });
}));

// ---- Teams (master list) ----------------------------------------------------

router.get('/teams', wrap(async (req, res) => {
  res.json(await store.listTeams());
}));

const TEAM_CODE_RE = /^[A-Z0-9]{2,4}$/;

router.post('/teams', requireAdmin, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Please enter a team name.' });
  const code = String(req.body.code || '').trim().toUpperCase();
  if (code && !TEAM_CODE_RE.test(code)) {
    return res.status(400).json({ error: 'Team code must be 2–4 uppercase letters or digits.' });
  }
  const item = { id: uid('TEAM'), name, code };
  await store.createTeam(item);
  res.status(201).json(item);
}));

router.put('/teams/:id', requireAdmin, wrap(async (req, res) => {
  const fields = {};
  if (req.body.name !== undefined) fields.name = String(req.body.name).trim();
  if (req.body.code !== undefined) {
    const code = String(req.body.code || '').trim().toUpperCase();
    if (code && !TEAM_CODE_RE.test(code)) {
      return res.status(400).json({ error: 'Team code must be 2–4 uppercase letters or digits.' });
    }
    fields.code = code;
  }
  const updated = await store.updateTeam(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'Team not found.' });
  res.json(updated);
}));

router.delete('/teams/:id', requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteTeam(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Team not found.' });
  res.json({ ok: true });
}));

// ---- PC Rooms (master list) -------------------------------------------------

router.get('/rooms', wrap(async (req, res) => {
  res.json(await store.listRooms());
}));

router.post('/rooms', requireAdmin, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Please enter a room name.' });
  const item = { id: uid('ROOM'), name };
  await store.createRoom(item);
  res.status(201).json(item);
}));

router.put('/rooms/:id', requireAdmin, wrap(async (req, res) => {
  const fields = {};
  if (req.body.name !== undefined) fields.name = String(req.body.name).trim();
  const updated = await store.updateRoom(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'Room not found.' });
  res.json(updated);
}));

router.delete('/rooms/:id', requireAdmin, wrap(async (req, res) => {
  const ok = await store.deleteRoom(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Room not found.' });
  res.json({ ok: true });
}));

// ---- Theme / Design ---------------------------------------------------------

router.put('/theme', requireAdmin, wrap(async (req, res) => {
  const s = sanitizeTheme(req.body || {});
  if (!s.ok) return res.status(400).json({ error: s.error });
  const merged = { ...(await store.getSettings()), ...s.theme };
  await store.saveSettings(merged);
  res.json(merged);
}));

// ---- Press conference CMS ---------------------------------------------------

// Normalise a submitted list of official-language codes to a deduped array of
// lowercase 2-letter ISO codes (e.g. ['ar','en','ja']). Accepts an array or a
// comma-separated string; caps at 8 so a record can't carry an unbounded list.
// Normalise a submitted { lang: { field: text } } translations map for a
// content record (news / press / transport). Silently drops unknown fields and
// bad shapes so the client can trust the structure. `allowedFields` is the
// per-model list of translatable properties; values are trimmed + length-capped.
function sanitizeTranslations(raw, allowedFields) {
  if (raw == null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const lang of Object.keys(raw)) {
    if (!/^[a-z]{2}$/.test(lang)) continue;
    const entry = raw[lang];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const fields = {};
    for (const f of allowedFields) {
      if (entry[f] === undefined) continue;
      const v = String(entry[f] == null ? '' : entry[f]).slice(0, 4000).trim();
      if (v) fields[f] = v;
    }
    if (Object.keys(fields).length) out[lang] = fields;
    if (Object.keys(out).length >= 8) break; // cap languages per record
  }
  return out;
}

function sanitizeLangCodes(raw) {
  let arr = raw;
  if (typeof raw === 'string') arr = raw.split(',');
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const v of arr) {
    const code = String(v || '').trim().toLowerCase();
    if (/^[a-z]{2}$/.test(code) && !out.includes(code)) out.push(code);
    if (out.length >= 8) break;
  }
  return out;
}

router.post('/press-conferences', requireContentEditor, wrap(async (req, res) => {
  const item = {
    id: uid('PC'),
    date: String(req.body.date || '').trim(),
    time: String(req.body.time || '').trim(),
    team: String(req.body.team || '').trim() || 'TBC',
    room: String(req.body.room || '').trim() || 'PC Room 1',
    status: String(req.body.status || 'Scheduled').trim(),
    note: String(req.body.note || '').trim(),
    languages: sanitizeLangCodes(req.body.languages),
    translations: sanitizeTranslations(req.body.translations, ['note', 'team', 'room']),
  };
  await store.createPress(item);
  res.status(201).json(item);
}));

router.put('/press-conferences/:id', requireContentEditor, wrap(async (req, res) => {
  const fields = {};
  for (const f of ['date', 'time', 'team', 'room', 'status', 'note']) {
    if (req.body[f] !== undefined) fields[f] = String(req.body[f]).trim();
  }
  if (req.body.languages !== undefined) fields.languages = sanitizeLangCodes(req.body.languages);
  if (req.body.translations !== undefined) fields.translations = sanitizeTranslations(req.body.translations, ['note', 'team', 'room']);
  const updated = await store.updatePress(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'Press conference not found.' });
  res.json(updated);
}));

router.delete('/press-conferences/:id', requireContentEditor, wrap(async (req, res) => {
  const ok = await store.deletePress(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Press conference not found.' });
  res.json({ ok: true });
}));

// ---- Transport / shuttle CMS ------------------------------------------------

const TRANSPORT_TYPES = ['Stadium', 'Training'];

router.post('/transport', requireContentEditor, wrap(async (req, res) => {
  const type = TRANSPORT_TYPES.includes(String(req.body.type || '').trim())
    ? String(req.body.type).trim()
    : 'Stadium';
  const to = String(req.body.to || '').trim();
  const item = {
    id: uid('TR'),
    route: String(req.body.route || '').trim() || (to ? `MMC ⇄ ${to}` : 'New shuttle route'),
    type,
    from: String(req.body.from || '').trim() || 'Main Media Centre',
    to,
    frequency: String(req.body.frequency || '').trim(),
    firstDeparture: String(req.body.firstDeparture || '').trim(),
    lastDeparture: String(req.body.lastDeparture || '').trim(),
    duration: String(req.body.duration || '').trim(),
    notes: String(req.body.notes || '').trim(),
    translations: sanitizeTranslations(req.body.translations, ['route', 'from', 'to', 'frequency', 'notes']),
  };
  await store.createTransport(item);
  res.status(201).json(item);
}));

router.put('/transport/:id', requireContentEditor, wrap(async (req, res) => {
  const fields = {};
  for (const f of ['route', 'from', 'to', 'frequency', 'firstDeparture', 'lastDeparture', 'duration', 'notes']) {
    if (req.body[f] !== undefined) fields[f] = String(req.body[f]).trim();
  }
  if (req.body.type !== undefined) {
    const type = String(req.body.type).trim();
    if (!TRANSPORT_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Type must be Stadium or Training.' });
    }
    fields.type = type;
  }
  if (req.body.translations !== undefined) fields.translations = sanitizeTranslations(req.body.translations, ['route', 'from', 'to', 'frequency', 'notes']);
  const updated = await store.updateTransport(req.params.id, fields);
  if (!updated) return res.status(404).json({ error: 'Shuttle route not found.' });
  res.json(updated);
}));

router.delete('/transport/:id', requireContentEditor, wrap(async (req, res) => {
  const ok = await store.deleteTransport(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Shuttle route not found.' });
  res.json({ ok: true });
}));

module.exports = { router, ADMIN_KEY, VOLUNTEER_KEY, EDITOR_KEY, BROADCAST_KEY };
