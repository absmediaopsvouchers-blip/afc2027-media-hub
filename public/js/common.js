'use strict';

/* =============================================================================
   Shared helpers for the client app and the admin dashboard.
   Plain browser JS — no build step, no framework, works offline.
   ========================================================================== */

/* ---- API client ----------------------------------------------------------- */

const Admin = {
  key() { return sessionStorage.getItem('mh.adminKey') || ''; },
  setKey(k) { sessionStorage.setItem('mh.adminKey', k); },
  role() { return sessionStorage.getItem('mh.adminRole') || 'admin'; },
  setRole(r) { sessionStorage.setItem('mh.adminRole', r); },
  // Per-user staff sessions (volunteer / caterer). Distinct from the shared
  // admin/volunteer/editor keys — the token identifies the individual account
  // and carries a venue binding server-side.
  staffToken() { return sessionStorage.getItem('mh.staffToken') || ''; },
  setStaffToken(t) { sessionStorage.setItem('mh.staffToken', t || ''); },
  staff() {
    try { return JSON.parse(sessionStorage.getItem('mh.staff') || 'null') || null; }
    catch (e) { return null; }
  },
  setStaff(s) {
    if (s) sessionStorage.setItem('mh.staff', JSON.stringify(s));
    else sessionStorage.removeItem('mh.staff');
  },
  isStaff() { return this.role() === 'staff' && !!this.staffToken(); },
  isVolunteer() { return this.role() === 'volunteer'; },
  isEditor() { return this.role() === 'editor'; },
  isAdmin() { return this.role() === 'admin'; },
  // Broadcasting Volunteer — HB/RTV voucher redemption only. Server-side
  // scope check verifies the voucher's accreditation against MEO before
  // permitting a redeem; here it just gates the UI to the Redeemer tab.
  isBroadcastVolunteer() { return this.role() === 'broadcast-volunteer'; },
  // Any open dashboard session: a shared operator key, or a per-user staff
  // token. Staff sign-ins never set a key, so checking key() alone would drop
  // them back to the login card on every reload.
  hasSession() { return !!this.key() || this.isStaff(); },
  // Anyone who can operate the voucher redeemer — admin, legacy volunteer key,
  // broadcasting volunteer key, or a per-user staff account.
  canRedeem() { return this.isAdmin() || this.isVolunteer() || this.isBroadcastVolunteer() || this.isStaff(); },
  clear() {
    sessionStorage.removeItem('mh.adminKey');
    sessionStorage.removeItem('mh.adminRole');
    sessionStorage.removeItem('mh.staffToken');
    sessionStorage.removeItem('mh.staff');
  },
};

/**
 * The signed-in Client Hub identity: an opaque 'cl_' bearer token from
 * POST /api/auth/login, with the last-seen profile cached beside it.
 *
 * In localStorage, not sessionStorage: a journalist signs in once and stays
 * signed in across app launches for the week the token lives. That is the
 * opposite trade-off from Admin above, where a shared operator key must die
 * with the tab.
 */
const ClientAuth = {
  KEY: 'mh.client',

  _read() {
    try { return JSON.parse(localStorage.getItem(this.KEY) || 'null') || null; }
    catch (e) { return null; }
  },

  /** The live session, or null. An expired token is dropped on the way out. */
  session() {
    const s = this._read();
    if (!s || !s.token) return null;
    // The server would reject it anyway; clearing it here means the UI shows a
    // sign-in card instead of a failed request.
    if (s.expiresAt && new Date(s.expiresAt).getTime() <= Date.now()) { this.clear(); return null; }
    return s;
  },

  token() { const s = this.session(); return s ? s.token : ''; },
  profile() { const s = this.session(); return s ? (s.profile || null) : null; },
  acr() { const s = this.session(); return s ? (s.accreditationNumber || '') : ''; },
  signedIn() { return !!this.token(); },

  set(session) {
    if (session) localStorage.setItem(this.KEY, JSON.stringify(session));
    else localStorage.removeItem(this.KEY);
  },

  /** Refresh the cached profile without disturbing the token. */
  setProfile(profile) {
    const s = this._read();
    if (!s) return;
    s.profile = profile;
    this.set(s);
  },

  clear() { localStorage.removeItem(this.KEY); },
};

const API = {
  async _req(method, path, body, admin) {
    const headers = {};
    const opts = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    if (admin === 'client') {
      // Client Hub calls carry the journalist's own bearer token and never a
      // staff key, so the two credentials cannot be crossed by accident.
      headers['x-client-token'] = ClientAuth.token();
    } else if (admin) {
      if (Admin.isStaff()) {
        headers['x-staff-token'] = Admin.staffToken();
      } else {
        const headerName = Admin.isVolunteer() ? 'x-volunteer-key'
          : Admin.isEditor() ? 'x-editor-key'
          : Admin.isBroadcastVolunteer() ? 'x-broadcast-key'
          : 'x-admin-key';
        headers[headerName] = Admin.key();
      }
    }

    let res;
    try {
      res = await fetch('/api' + path, opts);
    } catch (networkErr) {
      throw new Error('Cannot reach the server. Check your Wi-Fi connection.');
    }

    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = { error: text }; } }

    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = data && data.code;
      err.data = data; // full response body (e.g. redeemedAt on a 409)
      throw err;
    }
    return data;
  },
  get(p, admin) { return this._req('GET', p, undefined, admin); },
  post(p, b, admin) { return this._req('POST', p, b, admin); },
  put(p, b, admin) { return this._req('PUT', p, b, admin); },
  del(p, admin) { return this._req('DELETE', p, undefined, admin); },

  // Client Hub variants — spelled out rather than a boolean flag, so a call
  // site reads as either staff or client and never as "authenticated".
  cget(p) { return this._req('GET', p, undefined, 'client'); },
  cpost(p, b) { return this._req('POST', p, b, 'client'); },
  cdel(p) { return this._req('DELETE', p, undefined, 'client'); },
};

/* ---- address-bar guard ----------------------------------------------------
   Hides the URL surface of the installed app. Three jobs:

     • Snapshot the launch query string, then strip it off the address bar, so
       a shared link's parameters (accreditation numbers, article ids, keys
       someone pasted in) don't sit on screen or persist into history.
     • Gate /admin so a typed or forwarded deep link lands on the client app
       instead of the staff sign-in card. Entry is granted only by tapping
       Admin inside the app, which sets a one-shot session flag.
     • Suppress the long-press / right-click menu on links and images so
       "Copy Link Address" and "Open in New Tab" are not on offer.

   None of this is access control. Every /api/admin route is checked against
   ADMIN_KEY / VOLUNTEER_KEY / EDITOR_KEY / BROADCAST_KEY or a staff token on
   the server (src/routes.js) and that remains the only thing keeping data
   safe. This layer just keeps URLs out of sight.
   -------------------------------------------------------------------------- */

const UrlGuard = {
  ENTRY_KEY: 'mh.adminEntry',

  // Captured at script-eval time, before scrubQuery() rewrites the address bar.
  _launch: (function () {
    try { return new URLSearchParams(location.search); }
    catch (e) { return new URLSearchParams(''); }
  }()),

  /** Read a query parameter from the URL the page was originally opened with. */
  launchParam(name) { return this._launch.get(name) || ''; },

  /**
   * Drop the query string from the address bar, keeping the path and the hash.
   * The hash is the client app's router (#news, #voucher, …) so it has to
   * survive; app.js cleans the article id out of it once that's been consumed.
   */
  scrubQuery() {
    try {
      if (!location.search) return;
      history.replaceState({}, document.title, location.pathname + location.hash);
    } catch (e) { /* cosmetic — never break boot over it */ }
  },

  /** Replace the address bar with a clean site root and stop rendering. */
  redirectToRoot() {
    try { location.replace('/'); }
    catch (e) { location.href = '/'; }
  },

  /**
   * Mark that the user is heading to /admin from inside the app. Consumed once
   * by adminEntryAllowed(); a typed or pasted /admin never has it.
   */
  grantAdminEntry() {
    try { sessionStorage.setItem(this.ENTRY_KEY, '1'); } catch (e) { /* private mode */ }
  },

  /**
   * True when /admin may render its sign-in card: either a session is already
   * open (a reload mid-shift must not sign anyone out) or the user just came
   * through the in-app Admin link. The flag is one-shot but re-granted on every
   * page load that passes, so refreshing the login screen keeps working.
   */
  adminEntryAllowed() {
    if (Admin.hasSession()) return true;
    try {
      if (sessionStorage.getItem(this.ENTRY_KEY) !== '1') return false;
      return true;
    } catch (e) { return true; } // storage blocked — fail open rather than lock staff out
  },

  /** Suppress "Copy Link Address" / "Open in New Tab" / "Save Image". */
  lockContextMenu() {
    var EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
    var TARGETS = 'a, img, picture, svg, button, [role="button"]';
    document.addEventListener('contextmenu', function (e) {
      var el = e.target;
      if (!el || !el.closest) return;
      if (el.closest(EDITABLE)) return;          // keep paste in form fields
      if (el.closest(TARGETS)) e.preventDefault();
    });
    document.addEventListener('dragstart', function (e) {
      var el = e.target;
      if (el && el.closest && el.closest('a, img')) e.preventDefault();
    });
  },
};

// Runs on every page that loads common.js — client app, admin, share.
UrlGuard.scrubQuery();
document.addEventListener('DOMContentLoaded', function () { UrlGuard.lockContextMenu(); });

/* ---- text / DOM ----------------------------------------------------------- */

/** Escape a value for safe interpolation into innerHTML. */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function $(sel, root) { return (root || document).querySelector(sel); }
function $all(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }

/* ---- date / time formatting (local) --------------------------------------- */

function pad(n) { return String(n).padStart(2, '0'); }

/** A byte count as a short human string, for an attachment chip. */
function fmtBytes(n) {
  const b = Number(n || 0);
  if (!b) return '';
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return Math.round(b / 1024) + ' KB';
  return (b / (1024 * 1024)).toFixed(b < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  try {
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return `${pad(d.getDate())} ${fmtTime(iso)}`;
  }
}

/** Relative time: "just now", "12 min ago", "3 h ago", then a date. */
function relTime(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} h ago`;
  const day = Math.floor(hr / 24);
  if (day === 1) return 'Yesterday';
  if (day < 7) return `${day} days ago`;
  try { return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }
  catch (e) { return ''; }
}

/** "YYYY-MM-DD" for an ISO timestamp, in the local timezone (news grouping). */
function ymdOf(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Clock time "14:30" for an ISO timestamp — shown per news item within a day. */
function clockTime(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }
  catch (e) { return ''; }
}

/** "YYYY-MM-DD" today + offset. */
function dayStr(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Friendly label for a "YYYY-MM-DD" string: Today / Tomorrow / weekday. */
function dayLabel(ymd) {
  if (ymd === dayStr(0)) return 'Today';
  if (ymd === dayStr(1)) return 'Tomorrow';
  if (ymd === dayStr(-1)) return 'Yesterday';
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  try { return date.toLocaleDateString('en-GB', { weekday: 'long' }); }
  catch (e) { return ymd; }
}

function longDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  try { return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }); }
  catch (e) { return ymd; }
}

/** Canonical day-heading format shared by the News and Press feeds:
 *  "Monday, 15 January 2024" (weekday, zero-padded day, long month, year).
 *  Built in two parts so the comma is guaranteed regardless of ICU locale data. */
function fullDayDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  try {
    const weekday = date.toLocaleDateString('en-GB', { weekday: 'long' });
    const rest = date.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
    return `${weekday}, ${rest}`;
  } catch (e) { return ymd; }
}

/* ---- inline SVG icons ------------------------------------------------------ */

const ICONS = {
  ticket: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2 2 2 0 0 0 0 4 2 2 0 0 1-2 2H5a2 2 0 0 1-2-2 2 2 0 0 0 0-4z"/><path d="M13 5v2M13 17v2M13 11v2"/></svg>',
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/></svg>',
  news: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l16-6v14L3 13v-2z"/><path d="M11.6 16.8a3 3 0 0 1-5.6-1.4V13"/><path d="M19 8a3 3 0 0 1 0 6"/></svg>',
  bus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="14" rx="2"/><path d="M4 10h16M8 17v2M16 17v2M8 3v7M16 3v7"/><circle cx="8.5" cy="14" r=".6" fill="currentColor"/><circle cx="15.5" cy="14" r=".6" fill="currentColor"/></svg>',
  dash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="5" rx="1.5"/><rect x="13" y="10" width="8" height="11" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36M21 4v5h-5"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 4l6 6-3 1-3 3-1 5-2-2-4 4-1-1 4-4-2-2 5-1 3-3 1-3z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
  checkCircle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.1V12a10 10 0 1 1-5.9-9.1"/><path d="M22 4L12 14.01l-3-3"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>',
  ban: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  pin2: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-5.7-7-11a7 7 0 1 1 14 0c0 5.3-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  briefcase: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>',
  phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/></svg>',
  gift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/></svg>',
  car: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9L18 10l-2.7-3.4A2 2 0 0 0 13.7 6H8.2a2 2 0 0 0-1.7.9L4 10l-1.6.5C1.7 10.8 1 11.5 1 12.4V16c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/><path d="M9 17h6"/></svg>',
  badge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z"/><path d="m9 12 2 2 4-4"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M11 18l-6-6 6-6"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5M12 15V3"/></svg>',
  camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
  scan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M3 12h18"/></svg>',
  building: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 7h.01M15 7h.01M9 11h.01M15 11h.01M9 15h.01M15 15h.01"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg>',
  paperclip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a5 5 0 0 1-7.07-7.07l9.19-9.19a3.5 3.5 0 1 1 4.95 4.95L9.6 18.66a2 2 0 0 1-2.83-2.83l8.49-8.49"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
  bellOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.7 21a2 2 0 0 1-3.4 0"/><path d="M18.6 13.4A8.6 8.6 0 0 0 19 11a7 7 0 0 0-11.9-5"/><path d="M6 8v3c0 3.5-1.5 5-3 6h13"/><path d="M2 2l20 20"/></svg>',
  coffee: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z"/><line x1="6" y1="2" x2="6" y2="4"/><line x1="10" y1="2" x2="10" y2="4"/><line x1="14" y1="2" x2="14" y2="4"/></svg>',
  calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"/><path d="M21 8h-6a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h6z"/><circle cx="16.5" cy="11" r=".6" fill="currentColor"/></svg>',
  map: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  utensils: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v7c0 1.1.9 2 2 2h1v10a1 1 0 0 0 2 0V11h1c1.1 0 2-.9 2-2V2"/><path d="M7 2v9"/><path d="M21 15V2a5 5 0 0 0-3 4.5V13c0 1.1.9 2 2 2h1z"/><path d="M19 15v6a1 1 0 0 0 2 0v-6"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15 8.5 22 9.3 17 14.1 18.4 21 12 17.7 5.6 21 7 14.1 2 9.3 9 8.5 12 2"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 1 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12" y2="20"/></svg>',
  trophy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17a2 2 0 0 1-2 2h-.7L6 22"/><path d="M14 14.66V17a2 2 0 0 0 2 2h.7l1.3 3"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2z"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
  award: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="7"/><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"/></svg>',
  mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>',
  compass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  megaphone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l18-7v16z"/><path d="M11 11v6a3 3 0 0 1-6 0v-1"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12l9-9 9 9"/><path d="M5 10v10a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V10"/></svg>',
  stadium: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="12" rx="10" ry="5"/><ellipse cx="12" cy="12" rx="5" ry="2"/><path d="M2 12v3c0 2.8 4.5 5 10 5s10-2.2 10-5v-3"/><path d="M5 8.4V3M19 8.4V3M3.5 3h3M17.5 3h3"/></svg>',
};

// Curated icon gallery for the Admin → App Tabs icon picker. Names refer to
// keys in the ICONS object above; keep this in sync when adding new tab icons.
const TAB_ICON_GALLERY = [
  'ticket', 'mic', 'news', 'bus', 'calendar', 'map', 'coffee', 'utensils',
  'info', 'star', 'heart', 'globe', 'wifi', 'trophy', 'play', 'video',
  'camera', 'building', 'file', 'award', 'mail', 'compass', 'shield',
  'megaphone', 'home', 'stadium', 'bell', 'users', 'lock',
];

/* ---- languages (press-conf official languages + app 2nd language) --------- */

// Shared catalogue used by (a) the Press-conference "official languages" picker
// and its flag chips, and (b) the app-wide configurable second language. Each
// entry carries an ISO code, the English name, the endonym (native name), a
// flag emoji, and an rtl flag so Arabic/Persian can drive layout direction.
const LANGUAGES = [
  { code: 'en', name: 'English',    native: 'English',          flag: '🇬🇧', rtl: false },
  { code: 'ar', name: 'Arabic',     native: 'العربية',           flag: '🇸🇦', rtl: true  },
  { code: 'ja', name: 'Japanese',   native: '日本語',            flag: '🇯🇵', rtl: false },
  { code: 'ko', name: 'Korean',     native: '한국어',            flag: '🇰🇷', rtl: false },
  { code: 'fa', name: 'Persian',    native: 'فارسی',             flag: '🇮🇷', rtl: true  },
  { code: 'zh', name: 'Chinese',    native: '中文',              flag: '🇨🇳', rtl: false },
  { code: 'uz', name: 'Uzbek',      native: 'Oʻzbekcha',         flag: '🇺🇿', rtl: false },
  { code: 'th', name: 'Thai',       native: 'ไทย',               flag: '🇹🇭', rtl: false },
  { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt',        flag: '🇻🇳', rtl: false },
  { code: 'id', name: 'Indonesian', native: 'Bahasa Indonesia',  flag: '🇮🇩', rtl: false },
  { code: 'hi', name: 'Hindi',      native: 'हिन्दी',             flag: '🇮🇳', rtl: false },
  { code: 'fr', name: 'French',     native: 'Français',          flag: '🇫🇷', rtl: false },
  { code: 'es', name: 'Spanish',    native: 'Español',           flag: '🇪🇸', rtl: false },
  { code: 'pt', name: 'Portuguese', native: 'Português',         flag: '🇵🇹', rtl: false },
  { code: 'ru', name: 'Russian',    native: 'Русский',           flag: '🇷🇺', rtl: false },
  { code: 'de', name: 'German',     native: 'Deutsch',           flag: '🇩🇪', rtl: false },
];

function langByCode(code) {
  return LANGUAGES.find((l) => l.code === String(code || '').toLowerCase()) || null;
}

// Language code → ISO 3166-1 country code for the bundled SVG flags. Native
// Unicode flag emoji don't render on Windows (no regional-indicator glyphs), so
// the app serves real SVG flag assets from /flags/<cc>.svg — reliable on every
// OS (Windows, iOS, macOS, Android).
const LANG_CC = {
  en: 'gb', ar: 'sa', ja: 'jp', ko: 'kr', fa: 'ir', zh: 'cn', uz: 'uz', th: 'th',
  vi: 'vn', id: 'id', hi: 'in', fr: 'fr', es: 'es', pt: 'pt', ru: 'ru', de: 'de',
};

/** A compact SVG flag + name chip for one language code (used on press cards). */
function langChip(code) {
  const l = langByCode(code);
  if (!l) return '';
  const cc = LANG_CC[l.code];
  const flag = cc
    ? `<img class="lang-flag" src="/flags/${cc}.svg" width="20" height="15" alt="" loading="lazy" decoding="async">`
    : '';
  return `<span class="lang-chip" title="${esc(l.name)} · ${esc(l.native)}">${flag}<span class="lang-name">${esc(l.name)}</span></span>`;
}

/** A row of flag chips for a list of language codes; '' when none. */
function langChips(codes) {
  if (!Array.isArray(codes) || !codes.length) return '';
  const chips = codes.map(langChip).filter(Boolean).join('');
  return chips ? `<div class="lang-chips">${chips}</div>` : '';
}

/* ---- i18n: fixed UI strings (English + configurable second language) ------- */

// Canonical catalogue of the app's fixed UI strings. `en` is the source text;
// other keys are shipped translations. Admins can OVERRIDE any of these (both
// the English "message" and the second-language translation) via
// Design Studio → Languages, stored in THEME.uiStrings. The app shows English
// as the primary line and the admin-chosen second language stacked underneath.
const UI_STRINGS = {
  'tab.press':        { en: 'PCR Info',         ar: 'الصحافة' },
  'tab.news':         { en: 'News',             ar: 'الأخبار' },
  'tab.transport':    { en: 'Shuttles',         ar: 'النقل' },
  'tab.me':           { en: 'My Hub',           ar: 'حسابي' },

  'meals.email.label':{ en: 'Accredited email address', ar: 'البريد الإلكتروني المعتمد' },
  'meals.today':      { en: 'Today’s vouchers', ar: 'قسائم اليوم' },
  'meals.new':        { en: 'Get a meal voucher', ar: 'احصل على قسيمة وجبة' },
  'meals.generate':   { en: 'Get voucher',      ar: 'احصل على القسيمة' },
  'meals.backToVouchers': { en: 'Back to my vouchers', ar: 'العودة إلى قسائمي' },

  'press.title':      { en: 'Press Conferences', ar: 'المؤتمرات الصحفية' },
  'press.sub':        { en: 'Official team media availabilities and briefings.', ar: 'اللقاءات والإحاطات الإعلامية الرسمية للفرق.' },
  'press.empty':      { en: 'No press conferences scheduled yet.', ar: 'لا توجد مؤتمرات صحفية مجدولة بعد.' },

  'news.title':       { en: 'News & Media Updates', ar: 'الأخبار والتحديثات الإعلامية' },
  'news.sub':         { en: 'Live operational updates and official announcements.', ar: 'تحديثات تشغيلية مباشرة وإعلانات رسمية.' },
  'news.empty':       { en: 'No updates posted yet.', ar: 'لا توجد تحديثات منشورة بعد.' },

  'transport.title':  { en: 'Transport & Shuttles', ar: 'النقل والحافلات' },
  'transport.sub':    { en: 'Shuttle services from the Main Media Centre to stadiums and training sites — and back.', ar: 'خدمات النقل من المركز الإعلامي الرئيسي إلى الملاعب ومواقع التدريب والعودة.' },
  'transport.stadium':{ en: 'Stadium shuttles', ar: 'حافلات الملاعب' },
  'transport.training':{ en: 'Training-site shuttles', ar: 'حافلات مواقع التدريب' },
  'transport.empty':  { en: 'No shuttle information available.', ar: 'لا تتوفر معلومات عن الحافلات.' },
  'transport.departures': { en: 'Departure board', ar: 'لوحة المغادرة' },
  'transport.remind':  { en: 'Remind me',        ar: 'نبّهني' },
  'transport.reminding': { en: 'Reminder on',    ar: 'التنبيه مفعل' },
  'transport.status.ON_TIME':   { en: 'On time',   ar: 'في الوقت المحدد' },
  'transport.status.DELAYED':   { en: 'Delayed',   ar: 'متأخرة' },
  'transport.status.CANCELLED': { en: 'Cancelled', ar: 'ملغاة' },
  'transport.status.SUSPENDED': { en: 'Suspended', ar: 'موقوفة' },

  'training.title':   { en: 'Training sessions', ar: 'حصص التدريب' },
  'training.empty':   { en: 'No training sessions published yet.', ar: 'لم يتم نشر حصص تدريب بعد.' },
  'training.access.OPEN_MEDIA':   { en: 'Open to media',       ar: 'مفتوحة للإعلام' },
  'training.access.FIRST_15_MIN': { en: 'First 15 minutes',    ar: 'أول 15 دقيقة' },
  'training.access.MIXED_ZONE':   { en: 'Mixed zone only',     ar: 'المنطقة المختلطة فقط' },
  'training.access.CLOSED':       { en: 'Closed session',      ar: 'حصة مغلقة' },

  'me.title':         { en: 'My Hub',            ar: 'حسابي' },
  'me.login.title':   { en: 'Sign in to My Hub', ar: 'تسجيل الدخول إلى حسابي' },
  'me.login.sub':     { en: 'Sign in with your email and password. Meal vouchers, match tickets and parking permits are here.', ar: 'سجّل الدخول بالبريد الإلكتروني وكلمة المرور. قسائم الوجبات وتذاكر المباريات وتصاريح الركن هنا.' },
  'me.login.sub.acr': { en: 'First sign-in: use the email and accreditation number on your accreditation record. You will then create a password.', ar: 'أول تسجيل دخول: استخدم البريد الإلكتروني ورقم الاعتماد المسجلين في سجل اعتمادك، ثم أنشئ كلمة مرور.' },
  'me.acr.label':     { en: 'Accreditation number', ar: 'رقم الاعتماد' },
  'me.password.label': { en: 'Password',         ar: 'كلمة المرور' },
  'me.login.useAcr':  { en: 'First sign-in, or password reset by an admin? Use your accreditation number', ar: 'أول تسجيل دخول أو أعاد المسؤول تعيين كلمة المرور؟ استخدم رقم الاعتماد' },
  'me.login.usePassword': { en: 'Already created a password? Sign in with it', ar: 'أنشأت كلمة مرور من قبل؟ سجّل الدخول بها' },
  'me.login.forgot':  { en: 'Forgot your password? You cannot reset it here. Please contact an admin at the Media Welcome desk; once they reset it, sign in with your accreditation number and create a new one.', ar: 'نسيت كلمة المرور؟ لا يمكنك إعادة تعيينها هنا. يرجى التواصل مع المسؤول في مكتب استقبال الإعلاميين؛ بعد إعادة التعيين سجّل الدخول برقم الاعتماد وأنشئ كلمة مرور جديدة.' },
  'me.setpw.title':   { en: 'Create your password', ar: 'أنشئ كلمة المرور' },
  'me.setpw.sub':     { en: 'From now on you will sign in to My Hub with your email and this password. Your accreditation number will no longer work as a login.', ar: 'من الآن ستسجل الدخول إلى حسابي بالبريد الإلكتروني وكلمة المرور هذه، ولن يعمل رقم الاعتماد لتسجيل الدخول.' },
  'me.setpw.new':     { en: 'New password',      ar: 'كلمة المرور الجديدة' },
  'me.setpw.confirm': { en: 'Confirm password',  ar: 'تأكيد كلمة المرور' },
  'me.setpw.save':    { en: 'Save password and continue', ar: 'حفظ كلمة المرور والمتابعة' },
  'me.signin':        { en: 'Sign in',           ar: 'تسجيل الدخول' },
  'me.signout':       { en: 'Sign out',          ar: 'تسجيل الخروج' },
  'me.tab.meals':     { en: 'Meals',             ar: 'الوجبات' },
  'me.tab.tickets':   { en: 'Tickets',           ar: 'التذاكر' },
  'me.tab.parking':   { en: 'Parking',           ar: 'الركن' },
  'me.tab.profile':   { en: 'Profile',           ar: 'الملف' },
  'me.vapps':         { en: 'Stadium parking',    ar: 'تصاريح الركن' },
  // Request messages: shown as a highlighted callout right above each Send
  // button in My Hub. Editable in Admin › Client Hub › Request messages.
  'note.meals':       { en: 'One voucher per meal, per venue, per day. Show its QR code at the counter. A meal you already received as a paper voucher at the Media Desk cannot be claimed again here.', ar: 'قسيمة واحدة لكل وجبة ولكل موقع في اليوم. أظهر رمز QR عند المنضدة. لا يمكن طلب وجبة استلمتها كقسيمة ورقية من مكتب الإعلام.' },
  'note.tickets':     { en: 'This is a request, not a ticket. AFC approves or declines it, and the printed ticket is handed over at the Media Desk at the MMC (day before the match) or the stadium (matchday).', ar: 'هذا طلب وليس تذكرة. يوافق الاتحاد الآسيوي على الطلب أو يرفضه، وتُسلَّم التذكرة المطبوعة في مكتب الإعلام بالمركز الإعلامي الرئيسي (قبل المباراة بيوم) أو في الملعب (يوم المباراة).' },
  'note.parking':     { en: 'One request per match. AFC approves or declines it; an approved permit is handed over at the Media Desk.', ar: 'طلب واحد لكل مباراة. يوافق الاتحاد الآسيوي على الطلب أو يرفضه، ويُسلَّم التصريح المعتمد في مكتب الإعلام.' },
  'tickets.mine':     { en: 'Your tickets',      ar: 'تذاكرك' },
  'tickets.matches':  { en: 'Upcoming matches',  ar: 'المباريات القادمة' },
  'tickets.request':  { en: 'Send request',      ar: 'إرسال الطلب' },
};

// Ordered groups purely for the admin translation editor's layout.
const UI_STRING_GROUPS = [
  { label: 'Navigation tabs', keys: ['tab.press', 'tab.news', 'tab.transport', 'tab.me'] },
  { label: 'Meal vouchers (My Hub)', keys: ['meals.today', 'meals.new', 'meals.generate', 'meals.backToVouchers'] },
  { label: 'Match tickets (My Hub)', keys: ['tickets.mine', 'tickets.matches', 'tickets.request'] },
  { label: 'Press conferences', keys: ['press.title', 'press.sub', 'press.empty'] },
  { label: 'News & media', keys: ['news.title', 'news.sub', 'news.empty'] },
  { label: 'Transport', keys: ['transport.title', 'transport.sub', 'transport.stadium', 'transport.training', 'transport.empty', 'transport.departures', 'transport.remind', 'transport.reminding', 'transport.status.ON_TIME', 'transport.status.DELAYED', 'transport.status.CANCELLED', 'transport.status.SUSPENDED'] },
  { label: 'Training sessions', keys: ['training.title', 'training.empty', 'training.access.OPEN_MEDIA', 'training.access.FIRST_15_MIN', 'training.access.MIXED_ZONE', 'training.access.CLOSED'] },
  { label: 'Request messages (My Hub, before sending)', keys: ['note.meals', 'note.tickets', 'note.parking'] },
  { label: 'My Hub', keys: ['me.title', 'me.login.title', 'me.login.sub', 'me.login.sub.acr', 'meals.email.label', 'me.password.label', 'me.acr.label', 'me.login.useAcr', 'me.login.usePassword', 'me.login.forgot', 'me.setpw.title', 'me.setpw.sub', 'me.setpw.new', 'me.setpw.confirm', 'me.setpw.save', 'me.signin', 'me.signout', 'me.tab.meals', 'me.tab.tickets', 'me.tab.parking', 'me.tab.profile', 'me.vapps'] },
];

/** The admin-chosen second language code ('' = bilingual display off). */
function secondLang() {
  const c = (typeof THEME === 'object' && THEME && THEME.secondLanguage) || '';
  return langByCode(c) ? String(c).toLowerCase() : '';
}

/** Admin override for a string, or ''. lang is 'en' (primary) or a 2nd-lang code. */
function _uiOverride(key, lang) {
  const o = (typeof THEME === 'object' && THEME && THEME.uiStrings) || {};
  const e = o[key];
  return (e && typeof e[lang] === 'string' && e[lang].trim()) ? e[lang] : '';
}

/** Primary (English) text for a key: admin override → shipped en → the key. */
function tPrimary(key) {
  return _uiOverride(key, 'en') || (UI_STRINGS[key] && UI_STRINGS[key].en) || key;
}

/** Second-language text for a key: admin override → shipped → '' (none). */
function tSecondary(key) {
  const sl = secondLang();
  if (!sl) return '';
  return _uiOverride(key, sl) || (UI_STRINGS[key] && UI_STRINGS[key][sl]) || '';
}

// Stack a primary line above an optional second-language line. When no second
// language is active (or no translation exists) it degrades to the plain
// escaped primary text, so every call site is safe to switch over.
function _stack(primaryText, key) {
  const s = key ? tSecondary(key) : '';
  if (!s) return esc(primaryText);
  const l = langByCode(secondLang());
  const dir = (l && l.rtl) ? ' dir="rtl"' : '';
  return `<span class="i18n-primary">${esc(primaryText)}</span><span class="i18n-secondary"${dir}>${esc(s)}</span>`;
}

/** Bilingual HTML for a UI-string key (primary from the catalogue). */
function tHtml(key) { return _stack(tPrimary(key), key); }

/** Bilingual HTML where the primary text is supplied (e.g. an admin tab label). */
function biLabel(primaryText, key) { return _stack(primaryText, key); }

/** Plain primary text (no markup) — for attributes / aria / titles. */
function tText(key) { return tPrimary(key); }

/**
 * Bilingual stacked HTML for a single field on a content record (news item,
 * press conference, transport route). Returns the English value on top and,
 * when the admin has picked a second language AND supplied a translation for
 * this record.field, that translation stacked underneath — mirroring the
 * fixed-string layout. Falls back to a plain escaped English value in every
 * other case, so any call site is safe to switch from esc(record.field) to
 * bi(record, 'field') without regressions.
 */
function bi(record, field) {
  const primary = String((record && record[field]) || '');
  const sl = secondLang();
  if (!sl || !record || !record.translations) return esc(primary);
  const langBucket = record.translations[sl];
  const sec = (langBucket && typeof langBucket[field] === 'string') ? langBucket[field].trim() : '';
  if (!sec) return esc(primary);
  const l = langByCode(sl);
  const dir = (l && l.rtl) ? ' dir="rtl"' : '';
  return `<span class="i18n-primary">${esc(primary)}</span><span class="i18n-secondary"${dir}>${esc(sec)}</span>`;
}

/* ---- in-app dialogs (replace window.confirm / window.prompt) ---------------
   The browser's own popups open at the top of the window in its own styling
   (and an installed PWA shows the site address in them). These are centred
   cards in the app's style, used by both the client app and the admin panel.

     if (!(await askConfirm({ title: 'Delete this route?', body: '…', confirmLabel: 'Delete', tone: 'danger' }))) return;
     const raw = await askInput({ title: 'Set quota', label: 'Vouchers', initial: '120', type: 'number' });
     if (raw === null) return;           // cancelled

   title, body, label and hint are plain text (escaped here). tone: 'danger'
   (red), 'warning' (amber) or 'primary' (gold). Cancel holds the focus in a
   confirm, so a stray Enter never confirms. */

const UI_DIALOG_TONES = {
  danger: { cls: 'ui-dlg-danger', icon: 'trash', btn: 'btn-danger-solid' },
  warning: { cls: 'ui-dlg-warning', icon: 'alert', btn: 'btn-warning-solid' },
  primary: { cls: 'ui-dlg-primary', icon: 'checkCircle', btn: 'btn-primary' },
};

function openUiDialog(opts, inner, onReady) {
  return new Promise((resolve) => {
    const prev = document.getElementById('ui-dialog');
    if (prev && prev._close) prev._close(null);
    const t = UI_DIALOG_TONES[opts.tone] || UI_DIALOG_TONES.danger;
    const ov = document.createElement('div');
    ov.id = 'ui-dialog';
    ov.className = 'ui-dlg-overlay';
    ov.innerHTML = `<form class="ui-dlg ${t.cls}" role="dialog" aria-modal="true" aria-labelledby="ui-dlg-title" novalidate>
        <div class="ui-dlg-icon">${ICONS[opts.icon] || ICONS[t.icon]}</div>
        <h2 class="ui-dlg-title" id="ui-dlg-title">${esc(opts.title || '')}</h2>
        ${opts.subtitle ? `<p class="ui-dlg-sub">${esc(opts.subtitle)}</p>` : ''}
        ${opts.body ? `<p class="ui-dlg-body">${esc(opts.body)}</p>` : ''}
        ${inner}
        <div class="ui-dlg-actions">
          <button type="submit" class="btn ${t.btn}" data-ok>${esc(opts.confirmLabel || 'OK')}</button>
          <button type="button" class="btn btn-ghost" data-cancel>${esc(opts.cancelLabel || 'Cancel')}</button>
        </div>
      </form>`;
    const lastFocus = document.activeElement;
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('hashchange', onNav);
      ov.remove();
      if (lastFocus && lastFocus.focus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
      resolve(value);
    };
    ov._close = close;
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(opts.cancelValue); return; }
      if (e.key !== 'Tab') return;
      // Keep Tab inside the dialog.
      const f = [...ov.querySelectorAll('button, input, textarea, select')].filter((x) => !x.disabled);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    const onNav = () => close(opts.cancelValue);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', onNav);
    ov.addEventListener('click', (e) => { if (e.target === ov) close(opts.cancelValue); });
    ov.querySelector('[data-cancel]').addEventListener('click', () => close(opts.cancelValue));
    document.body.appendChild(ov);
    onReady(ov, close);
  });
}

/** In-app confirm. Resolves true on confirm, false on cancel. */
function askConfirm(opts) {
  const o = { cancelValue: false, ...(typeof opts === 'string' ? { title: opts } : opts) };
  return openUiDialog(o, '', (ov, close) => {
    ov.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); close(true); });
    ov.querySelector('[data-cancel]').focus({ preventScroll: true });
  });
}

/** In-app prompt. Resolves the trimmed text, or null on cancel. */
function askInput(opts) {
  const o = { tone: 'primary', icon: 'edit', cancelValue: null, ...opts };
  const numeric = o.type === 'number';
  const field = `<label class="ui-dlg-label" for="ui-dlg-input">${esc(o.label || '')}</label>
    <input class="input" id="ui-dlg-input" type="text" autocomplete="off"
      ${numeric ? `inputmode="${o.allowNegative ? 'text' : 'numeric'}" pattern="-?[0-9]*"` : ''}
      value="${esc(o.initial == null ? '' : String(o.initial))}" placeholder="${esc(o.placeholder || '')}">
    ${o.hint ? `<p class="ui-dlg-hint">${esc(o.hint)}</p>` : ''}
    <p class="ui-dlg-error" id="ui-dlg-error" hidden></p>`;
  return openUiDialog(o, field, (ov, close) => {
    const input = ov.querySelector('#ui-dlg-input');
    const err = ov.querySelector('#ui-dlg-error');
    ov.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = input.value.trim();
      const problem = o.validate ? o.validate(v) : '';
      if (problem) { err.textContent = problem; err.hidden = false; input.focus(); return; }
      close(v);
    });
    input.addEventListener('input', () => { err.hidden = true; });
    input.focus({ preventScroll: true });
    input.select();
  });
}

/* ---- toast ---------------------------------------------------------------- */

function toast(msg, type) {
  let host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' toast-' + type : '');
  const icon = type === 'error' ? ICONS.alert : type === 'success' ? ICONS.check : ICONS.info;
  el.innerHTML = icon + '<span>' + esc(msg) + '</span>';
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 300);
  }, 2600);
}

/* ---- misc ----------------------------------------------------------------- */

const STATUS_BADGE = {
  Scheduled: 'badge-blue',
  Live: 'badge-live',
  Delayed: 'badge-amber',
  Concluded: 'badge-gray',
};

const CATEGORY_BADGE = {
  Announcement: 'badge-blue',
  Alert: 'badge-red',
  Operations: 'badge-gray',
  Transport: 'badge-green',
  Catering: 'badge-amber',
};

/* ---- dynamic categories (managed via the admin panel) --------------------- */

let CATEGORIES = [];

async function loadCategories() {
  try { CATEGORIES = await API.get('/categories'); } catch (e) { /* keep last */ }
  return CATEGORIES;
}

/** Colour for a category name; falls back to a neutral grey. */
function categoryColor(name) {
  const c = CATEGORIES.find((x) => x.name === name);
  return (c && c.color) || '#5c6a7e';
}

/** Render a category chip tinted with the category's own colour. */
function catBadge(name) {
  const color = categoryColor(name);
  return `<span class="badge cat-badge" style="color:${esc(color)};background:${esc(color)}1f;border-color:${esc(color)}3d">${esc(name)}</span>`;
}

/* ---- theme / design (managed via the admin panel) ------------------------- */

const THEME_FONTS = [
  { name: 'IBM Plex Sans', google: 'IBM+Plex+Sans:wght@400;500;600;700' },
  { name: 'Inter', google: 'Inter:wght@400;500;600;700' },
  { name: 'Poppins', google: 'Poppins:wght@400;500;600;700' },
  { name: 'Montserrat', google: 'Montserrat:wght@400;500;600;700' },
  { name: 'Roboto', google: 'Roboto:wght@400;500;700' },
  { name: 'System', google: null },
];

let THEME = {};

function isHex(v) { return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v); }
function _hexRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function _hex(r, g, b) { return '#' + [r, g, b].map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0')).join(''); }
function mixHex(hex, target, amt) { const a = _hexRgb(hex), b = _hexRgb(target); return _hex(a[0] + (b[0] - a[0]) * amt, a[1] + (b[1] - a[1]) * amt, a[2] + (b[2] - a[2]) * amt); }

/** Lazily load a Google web font for the chosen family. */
function ensureFont(name) {
  const f = THEME_FONTS.find((x) => x.name === name);
  if (!f || !f.google) return;
  const id = 'font-' + name.replace(/\s+/g, '-');
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id; link.rel = 'stylesheet';
  link.href = 'https://fonts.googleapis.com/css2?family=' + f.google + '&display=swap';
  document.head.appendChild(link);
}

/** Apply theme overrides to CSS variables + page background. Empty fields are ignored. */
function applyTheme(t) {
  t = t || {};
  const s = document.documentElement.style;
  if (isHex(t.brandColor)) {
    s.setProperty('--brand', t.brandColor);
    s.setProperty('--brand-2', mixHex(t.brandColor, '#ffffff', 0.16));
    // Sign-in backdrop: the same hue, taken down to a night tone so the
    // login screen stays on-brand without hard-coding a second colour.
    s.setProperty('--login-bg', mixHex(t.brandColor, '#000000', 0.66));
  }
  if (isHex(t.accentColor)) {
    s.setProperty('--accent', t.accentColor);
    s.setProperty('--accent-press', mixHex(t.accentColor, '#000000', 0.14));
    s.setProperty('--accent-soft', mixHex(t.accentColor, '#ffffff', 0.88));
  }
  if (t.font === 'System') s.setProperty('--font', "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif");
  else if (t.font) { ensureFont(t.font); s.setProperty('--font', "'" + t.font + "', system-ui, -apple-system, sans-serif"); }
  if (isHex(t.bgColor)) s.setProperty('--bg', t.bgColor);
  if (document.body) {
    if (t.background) {
      document.body.style.backgroundImage = 'linear-gradient(rgba(255,255,255,.78),rgba(255,255,255,.78)), url("' + t.background + '")';
      document.body.style.backgroundSize = 'cover';
      document.body.style.backgroundPosition = 'center';
      document.body.style.backgroundAttachment = 'fixed';
    } else {
      document.body.style.backgroundImage = '';
    }
  }
}

/** Replace the brand mark with a logo image (if provided). */
function applyLogo(logo) {
  const mark = document.getElementById('brand-mark');
  if (!mark || !logo) return;
  mark.innerHTML = '<img src="' + logo + '" alt="logo" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">';
  mark.style.background = 'none';
  mark.style.boxShadow = 'none';
}

// Last-known theme is cached so it can be applied on the very first paint,
// before the network round-trip — this removes the default→custom "flash of
// unbranded content" (wrong colours and built-in tab labels appearing for a
// moment before the admin's branding loads).
const THEME_CACHE_KEY = 'mh.theme';

/** Read the cached theme (or {}). Safe to call before the DOM is ready. */
function readCachedTheme() {
  try { return JSON.parse(localStorage.getItem(THEME_CACHE_KEY) || 'null') || {}; }
  catch (e) { return {}; }
}

async function loadTheme() {
  try {
    THEME = (await API.get('/theme')) || {};
    try { localStorage.setItem(THEME_CACHE_KEY, JSON.stringify(THEME)); } catch (e) { /* storage may be full/blocked */ }
  } catch (e) {
    // Offline / error — keep the cached theme rather than reverting to defaults.
    THEME = readCachedTheme();
  }
  applyTheme(THEME);
  return THEME;
}
