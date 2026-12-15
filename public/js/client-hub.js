'use strict';

/* =============================================================================
   My Hub — the signed-in part of the Media Client app.
   -----------------------------------------------------------------------------
   Everything here is behind a client session (ClientAuth), issued by
   POST /api/auth/login. A client's first sign-in is an email + accreditation
   pair matched together against the MEO roster, followed straight away by
   creating a password (POST /api/me/password); after that, email + password
   is the login and the accreditation number no longer works. A forgotten
   password is reset by an admin only. Four sections under the credential pass:

     Meals    today's meal vouchers (QR), and a new one — vouchers exist only
              here; the server issues them for the session's own accreditation
     Tickets  Media Tribune seats (PRE / NRH / DIG) and Pitch Photo Positions
              (PHO): pick a seat on the stadium map and send a request into the
              MEO Desk Portal's queue; AFC decides it in the Central Dashboard
     Parking  stadium parking permit (VAPP) requests, filed into the MEO Desk
              Portal's queue; AFC decides them in the Central Dashboard
     Profile  the MEO accreditation record, read-only (desks correct it in MEO)

   Mirrored rules (the server enforces them; the UI only avoids offering what
   would be refused):
     1. The Photo Bib is only rendered for a photographer (canViewPhotoBib).
     2. Only the seats the desk map would issue are offered as free.
   ========================================================================== */

/** Which My Hub section is showing. app.js sets it for the old #voucher link. */
const HubNav = { section: 'meals' };

const hubState = {
  profile: null,
  vouchers: null,          // today's vouchers (null = not loaded yet)
  voucherOpen: null,       // id of the voucher shown full size
  mealForm: { locationId: '', meal: '' },
  tickets: null,           // GET /me/tickets
  seats: {},               // matchId -> GET /me/tickets/:id/seats
  pick: null,              // { matchId, desk, seat, view: 'map' | 'list', zoom }
  parking: null,           // GET /me/parking: MEO matches, my requests and permits
  qrOff: '',               // set when an MEO admin switched QR meal vouchers off
  summary: null,           // GET /me/summary: the Profile's activity counts
  entSel: 'meals',         // which activity card's details are open
};

let hubPoll = null;
/** Stop the live voucher-status poll (app.js calls this on every tab change). */
function hubStopPolling() {
  if (hubPoll) { clearInterval(hubPoll); hubPoll = null; }
}

const VOUCHER_CACHE_KEY = 'mh.hub.vouchers';

/* ---- shared bits -------------------------------------------------------------- */

/** MEO category code from the profile's category (PHOTO → PHO, PRESS → PRE). */
function roleCode(category) {
  const c = String(category || '').trim().toUpperCase();
  if (c.startsWith('PHO')) return 'PHO';
  if (c === 'PRESS') return 'PRE';
  return c.slice(0, 4);
}

/**
 * Is this client a photographer? A deliberate mirror of canClientViewPhotoBib
 * in src/rules.js — if that rule changes, this has to change with it.
 */
function canViewPhotoBib(profile) {
  if (!profile) return false;
  if (typeof profile.isPhotographer === 'boolean') return profile.isPhotographer;
  const cat = String(profile.category || '').toUpperCase();
  return cat.indexOf('PHOTO') !== -1 || cat.indexOf('PPP') !== -1;
}

/** Venue time for a match (the event runs on Riyadh time wherever the phone is). */
function matchWhen(iso, withTime = true) {
  if (!iso) return '';
  const opts = { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Riyadh' };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit', hour12: false });
  try { return new Intl.DateTimeFormat('en-GB', opts).format(new Date(iso)); } catch (e) { return fmtDateTime(iso); }
}

function teamsOf(m) {
  const t = (m.teams || []).filter(Boolean);
  return t.length ? t.join(' vs ') : m.id;
}

/** "KAS-MT-D017-C" → "Desk 17 · seat C";  "KAS-PPP-P045" → "Position 45". */
function seatLabel(code) {
  const s = String(code || '').toUpperCase();
  let m = s.match(/MT-D(\d{3})-([A-Z])$/);
  if (m) return `Desk ${Number(m[1])} · seat ${m[2]}`;
  m = s.match(/PPP-P(\d{3})$/);
  if (m) return `Position ${Number(m[1])}`;
  m = s.match(/PPP-T([A-Z]\d{3})$/);
  if (m) return `Tribune photo seat ${m[1]}`;
  return s;
}

/** The big code on a ticket stub: "D17 C" / "P45". */
function seatShort(code) {
  const s = String(code || '').toUpperCase();
  let m = s.match(/MT-D(\d{3})-([A-Z])$/);
  if (m) return `D${Number(m[1])}<span>${esc(m[2])}</span>`;
  m = s.match(/PPP-P(\d{3})$/);
  if (m) return `P${Number(m[1])}`;
  m = s.match(/PPP-T([A-Z]\d{3})$/);
  if (m) return esc(m[1]);
  return esc(s);
}

/* ---- errors ---------------------------------------------------------------- */

/**
 * A client-session 401 is not an error to report — the token has simply run
 * out, so drop it and show the sign-in card again.
 */
function hubErr(e) {
  if (e && e.status === 401) {
    ClientAuth.clear();
    hubState.profile = null;
    toast('Your session has ended. Please sign in again.', 'error');
    renderMe();
    return;
  }
  // The session exists but no password does yet (e.g. cached from before):
  // ask for one instead of reporting an error.
  if (e && e.code === 'PASSWORD_SETUP_REQUIRED') {
    const s = ClientAuth.session();
    if (s) ClientAuth.set({ ...s, passwordSetupRequired: true });
    renderMe();
    return;
  }
  toast((e && e.message) || 'Something went wrong.', 'error');
}

/* =============================================================================
   My Hub
   ========================================================================== */

async function renderMe() {
  hubStopPolling();
  if (!ClientAuth.signedIn()) { renderHubLogin(); return; }
  // Signed in with the accreditation number but no password yet: nothing else
  // opens until one is created (the server refuses every other call too).
  const sess = ClientAuth.session();
  if (sess && sess.passwordSetupRequired) { renderHubSetPassword(); return; }

  const p = hubState.profile || ClientAuth.profile() || {};
  view().innerHTML = hubPassHtml(p) + hubSectionNav() + `<div id="hub-body" class="hub-body">${loadingHtml()}</div>`;
  wireHubShell();
  const s = HubNav.section;
  if (s === 'tickets') await loadHubTickets();
  else if (s === 'parking') await loadHubParking();
  else if (s === 'profile') await loadHubProfile();
  else await loadHubMeals();
}

/* ---- sign in --------------------------------------------------------------- */

// Which credential the sign-in card asks for. Email + password is the normal
// login; email + accreditation number is only for a client's first sign-in (or
// the one after an admin reset). The card opens on the password form once this
// device has seen a password set, and on the accreditation form before that.
const HUB_PW_SET_KEY = 'mh.client.pwset';
const hubLogin = { mode: null };

function hubLoginMode() {
  if (hubLogin.mode) return hubLogin.mode;
  let known = false;
  try { known = localStorage.getItem(HUB_PW_SET_KEY) === '1'; } catch (e) { /* storage may be blocked */ }
  return known ? 'password' : 'acr';
}

function renderHubLogin(errorMsg) {
  const email = localStorage.getItem(EMAIL_KEY) || '';
  const mode = hubLoginMode();
  const secretField = mode === 'password'
    ? `<div class="field"><label for="hub-secret">${tHtml('me.password.label')}</label>
        <input class="input" id="hub-secret" type="password" autocomplete="current-password"></div>`
    : `<div class="field"><label for="hub-secret">${tHtml('me.acr.label')}</label>
        <input class="input mono" id="hub-secret" autocomplete="off" autocapitalize="characters" spellcheck="false"
               placeholder="As printed on your accreditation"></div>`;
  view().innerHTML = `
    <section class="hub-login">
      <div class="hub-login-pass" aria-hidden="true"><span class="pass-hole"></span></div>
      <h1 class="hub-login-title">${tHtml('me.login.title')}</h1>
      <p class="hub-login-sub">${tHtml(mode === 'password' ? 'me.login.sub' : 'me.login.sub.acr')}</p>
      ${errorMsg ? errorHtml(errorMsg) : ''}
      <div class="field"><label for="hub-email">${tHtml('meals.email.label')}</label>
        <input class="input" id="hub-email" type="email" inputmode="email" autocomplete="username"
               value="${esc(email)}" placeholder="name@agency.com"></div>
      ${secretField}
      <button class="btn btn-primary btn-block" id="hub-signin">${ICONS.lock}<span>${tHtml('me.signin')}</span></button>
      <button type="button" class="link-btn hub-login-switch" id="hub-login-switch">
        ${tHtml(mode === 'password' ? 'me.login.useAcr' : 'me.login.usePassword')}</button>
      <p class="hub-login-help" id="hub-login-forgot">${ICONS.info}<span>${tHtml('me.login.forgot')}</span></p>
    </section>`;
  const submit = () => doHubLogin(mode);
  document.getElementById('hub-signin').addEventListener('click', submit);
  ['hub-email', 'hub-secret'].forEach((id) => {
    document.getElementById(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
  document.getElementById('hub-login-switch').addEventListener('click', () => {
    hubLogin.mode = mode === 'password' ? 'acr' : 'password';
    renderHubLogin();
  });
  document.getElementById(email ? 'hub-secret' : 'hub-email').focus({ preventScroll: true });
}

async function doHubLogin(mode) {
  const btn = document.getElementById('hub-signin');
  const email = (document.getElementById('hub-email').value || '').trim().toLowerCase();
  const secret = document.getElementById('hub-secret').value || '';
  if (!isEmailLike(email)) { toast('Enter a valid email address.', 'error'); return; }
  if (mode === 'password' && !secret) { toast('Enter your password.', 'error'); return; }
  if (mode === 'acr' && !secret.trim()) { toast('Enter your accreditation number.', 'error'); return; }

  btn.disabled = true;
  try {
    const body = mode === 'password' ? { email, password: secret } : { email, accreditationNumber: secret.trim() };
    const r = await API.post('/auth/login', body);
    ClientAuth.set({
      token: r.token,
      expiresAt: r.expiresAt,
      accreditationNumber: r.accreditationNumber,
      profile: r.profile || null,
      passwordSetupRequired: !!r.passwordSetupRequired,
    });
    try {
      localStorage.setItem(EMAIL_KEY, email);
      if (!r.passwordSetupRequired) localStorage.setItem(HUB_PW_SET_KEY, '1');
    } catch (e) { /* storage may be blocked */ }
    hubLogin.mode = null;
    hubState.profile = r.profile || null;
    resetHubData();
    renderMe();
  } catch (e) {
    btn.disabled = false;
    // This client already has a password: the accreditation number no longer
    // signs them in, so move the card to the password form.
    if (e.code === 'PASSWORD_LOGIN_REQUIRED') {
      hubLogin.mode = 'password';
      try { localStorage.setItem(HUB_PW_SET_KEY, '1'); } catch (err) { /* ignore */ }
    }
    // A failed sign-in is the expected case, not a fault: show the message.
    renderHubLogin(e.message);
  }
}

/* ---- first sign-in: create a password ------------------------------------- */

function renderHubSetPassword(errorMsg) {
  view().innerHTML = `
    <section class="hub-login">
      <div class="hub-login-pass" aria-hidden="true"><span class="pass-hole"></span></div>
      <h1 class="hub-login-title">${tHtml('me.setpw.title')}</h1>
      <p class="hub-login-sub">${tHtml('me.setpw.sub')}</p>
      ${errorMsg ? errorHtml(errorMsg) : ''}
      <input type="email" autocomplete="username" value="${esc((ClientAuth.profile() || {}).email || localStorage.getItem(EMAIL_KEY) || '')}" hidden>
      <div class="field"><label for="hub-pw-new">${tHtml('me.setpw.new')}</label>
        <input class="input" id="hub-pw-new" type="password" autocomplete="new-password" minlength="8" maxlength="128"
               aria-describedby="hub-pw-hint">
        <small class="hub-pw-hint" id="hub-pw-hint">At least 8 characters.</small></div>
      <div class="field"><label for="hub-pw-confirm">${tHtml('me.setpw.confirm')}</label>
        <input class="input" id="hub-pw-confirm" type="password" autocomplete="new-password" maxlength="128"></div>
      <button class="btn btn-primary btn-block" id="hub-pw-save">${ICONS.lock}<span>${tHtml('me.setpw.save')}</span></button>
      <button type="button" class="link-btn hub-login-switch" id="hub-pw-cancel">${tHtml('me.signout')}</button>
    </section>`;
  const submit = () => doHubSetPassword();
  document.getElementById('hub-pw-save').addEventListener('click', submit);
  ['hub-pw-new', 'hub-pw-confirm'].forEach((id) => {
    document.getElementById(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
  document.getElementById('hub-pw-cancel').addEventListener('click', hubSignOut);
  document.getElementById('hub-pw-new').focus({ preventScroll: true });
}

async function doHubSetPassword() {
  const btn = document.getElementById('hub-pw-save');
  const password = document.getElementById('hub-pw-new').value || '';
  const confirmPassword = document.getElementById('hub-pw-confirm').value || '';
  // The server checks the same rules; these just save a round trip.
  if (password.length < 8) { renderHubSetPassword('Your password must be at least 8 characters.'); return; }
  if (password !== confirmPassword) { renderHubSetPassword('The two passwords do not match.'); return; }

  btn.disabled = true;
  try {
    const r = await API.cpost('/me/password', { password, confirmPassword });
    const s = ClientAuth.session();
    if (s) ClientAuth.set({ ...s, passwordSetupRequired: false, profile: r.profile || s.profile });
    try { localStorage.setItem(HUB_PW_SET_KEY, '1'); } catch (e) { /* ignore */ }
    if (r.profile) hubState.profile = r.profile;
    toast('Password saved. Use it with your email next time you sign in.', 'success');
    renderMe();
  } catch (e) {
    if (e.status === 401) { hubErr(e); return; }
    if (e.code === 'PASSWORD_ALREADY_SET') {
      const s = ClientAuth.session();
      if (s) ClientAuth.set({ ...s, passwordSetupRequired: false });
      renderMe();
      return;
    }
    renderHubSetPassword(e.message);
  }
}

function resetHubData() {
  hubState.vouchers = null;
  hubState.voucherOpen = null;
  hubState.tickets = null;
  hubState.seats = {};
  closePickSheet();
  hubState.pick = null;
  hubState.parking = null;
  hubState.ticketAlerts = null;
}

async function hubSignOut() {
  // This device stops getting this client's match-ticket alerts. Done while
  // the session still works, but never allowed to hold up the sign-out.
  await Promise.race([untieTicketAlerts(), new Promise((r) => setTimeout(r, 1500))]);
  // Revoke server-side too, so the token is dead even if it is still cached
  // somewhere; a failure there must not leave the device signed in.
  API.cpost('/auth/logout', {}).catch(() => {});
  ClientAuth.clear();
  hubState.profile = null;
  resetHubData();
  try { localStorage.removeItem(VOUCHER_CACHE_KEY); } catch (e) { /* ignore */ }
  toast('Signed out.', 'success');
  renderMe();
}

/* ---- the credential pass --------------------------------------------------- */

// Category code → the words under it on the pass and in the record.
const CATEGORY_NAMES = {
  PRE: 'Press', PHO: 'Photographer', NRH: 'Non-Rights Holder', DIG: 'Digital Content Creator',
  HB: 'Host Broadcaster', RTV: 'Rights-holding Broadcaster',
};

function hubPassHtml(p) {
  const code = roleCode(p.category) || '—';
  const zone = code === 'PHO' ? 'ppp' : ['PRE', 'NRH', 'DIG'].includes(code) ? 'mt' : 'other';
  const acr = p.accreditationNumber || ClientAuth.acr();
  const role = p.position || CATEGORY_NAMES[code] || '';
  return `<section class="pass pass-${zone}" aria-label="Your accreditation">
    <div class="pass-band">
      <span class="pass-event"><span class="pass-live" aria-hidden="true"></span>${esc((THEME && THEME.headerSubtitle) || (state.meta && state.meta.event) || 'AFC Asian Cup 2027')} · Accredited media</span>
      <button type="button" class="pass-out" id="hub-signout">${ICONS.logout}<span>${tHtml('me.signout')}</span></button>
    </div>
    <div class="pass-body">
      <div class="pass-code" title="Accreditation category"><b>${esc(code)}</b><small>${code === 'PHO' ? 'Photo' : 'Media'}</small></div>
      <div class="pass-who">
        <div class="pass-name">${esc(p.fullName || p.email || '')}</div>
        <div class="pass-org">${esc(p.organization || '')}</div>
        <div class="pass-tags">
          ${role ? `<span class="pass-role">${esc(role)}</span>` : ''}
          <button type="button" class="pass-acr mono" id="hub-copy-acr" data-acr="${esc(acr)}" title="Copy accreditation number"
            aria-label="Accreditation number ${esc(acr)}, copy">${esc(acr)}${ICONS.copy}</button>
        </div>
      </div>
    </div>
  </section>`;
}

/** Copy the accreditation number (the desks and forms ask for it). */
async function copyAcr(btn) {
  const text = btn.dataset.acr || '';
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
  }
  toast(ok ? 'Accreditation number copied.' : 'Could not copy. Long-press the number instead.', ok ? 'success' : 'error');
}

function hubSectionNav() {
  const tabs = [
    { id: 'meals', key: 'me.tab.meals', icon: ICONS.utensils },
    { id: 'tickets', key: 'me.tab.tickets', icon: ICONS.ticket },
    { id: 'parking', key: 'me.tab.parking', icon: ICONS.map },
    { id: 'profile', key: 'me.tab.profile', icon: ICONS.users },
  ];
  return `<nav class="hub-tabs" id="hub-tabs" aria-label="My Hub sections">
    ${tabs.map((t) => `<button type="button" data-hub="${t.id}" class="${t.id === HubNav.section ? 'active' : ''}"
      ${t.id === HubNav.section ? 'aria-current="page"' : ''}>${t.icon}<span>${tHtml(t.key)}</span></button>`).join('')}
  </nav>`;
}

function wireHubShell() {
  const out = document.getElementById('hub-signout');
  if (out) out.addEventListener('click', hubSignOut);
  const cp = document.getElementById('hub-copy-acr');
  if (cp) cp.addEventListener('click', () => copyAcr(cp));
  const nav = document.getElementById('hub-tabs');
  if (nav) {
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-hub]');
      if (!b || b.dataset.hub === HubNav.section) return;
      HubNav.section = b.dataset.hub;
      hubState.voucherOpen = null;
      hubState.pick = null;
      renderMe();
    });
  }
}

const hubBody = () => document.getElementById('hub-body');

/* =============================================================================
   Meals
   ========================================================================== */

const MEAL_META = {
  Lunch: { label: 'Lunch', sub: 'Midday service' },
  Dinner: { label: 'Dinner', sub: 'Evening service' },
  Meal: { label: 'Media Café meal', sub: 'One per day' },
};
const mealName = (m) => (MEAL_META[m] ? MEAL_META[m].label : m);

function cachedVouchers() {
  try {
    const c = JSON.parse(localStorage.getItem(VOUCHER_CACHE_KEY) || 'null');
    const today = (state.meta && state.meta.today) || dayStr(0);
    if (c && c.acr === ClientAuth.acr() && c.date === today) return c.list || [];
  } catch (e) { /* ignore a corrupt cache */ }
  return null;
}

function cacheVouchers(date, list) {
  try { localStorage.setItem(VOUCHER_CACHE_KEY, JSON.stringify({ acr: ClientAuth.acr(), date, list })); } catch (e) { /* storage full */ }
}

async function loadHubMeals() {
  // Today's vouchers survive a dead signal at the counter: show the cached
  // copy at once, then refresh from the server.
  if (hubState.vouchers === null) hubState.vouchers = cachedVouchers();
  if (hubState.vouchers) renderHubMeals();
  try {
    const r = await API.cget('/me/vouchers');
    hubState.vouchers = r.vouchers || [];
    hubState.qrOff = r.qrEnabled === false ? (r.qrOffMessage || 'Meal vouchers are handed out at the Media Desk.') : '';
    cacheVouchers(r.date, hubState.vouchers);
  } catch (e) {
    if (e && e.status === 401) { hubErr(e); return; }
    if (hubState.vouchers === null) { hubState.vouchers = []; toast('Could not load your vouchers. Showing what this device has.', 'error'); }
  }
  renderHubMeals();
}

function renderHubMeals() {
  const el = hubBody();
  if (!el) return;
  const open = hubState.voucherOpen && (hubState.vouchers || []).find((v) => v.id === hubState.voucherOpen);
  if (open) { renderVoucherTicket(open); return; }
  hubStopPolling();

  const list = (hubState.vouchers || []).slice().sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)));
  let html = '';
  if (list.length) {
    html += `<h2 class="hub-h">${tHtml('meals.today')}</h2>
      <ul class="rows">${list.map(voucherRowHtml).join('')}</ul>`;
  }
  // An MEO admin can switch QR vouchers off for the event (paper only): the
  // vouchers already issued today still show, but no new one is offered.
  html += hubState.qrOff
    ? `<h2 class="hub-h">${tHtml('meals.new')}</h2><div class="hub-note hub-note-strong" role="note">${ICONS.info}<div class="hub-note-text">${esc(hubState.qrOff)}</div></div>`
    : `<h2 class="hub-h">${tHtml('meals.new')}</h2>${mealFormHtml()}`;
  el.innerHTML = html;

  el.querySelectorAll('[data-vid]').forEach((b) => b.addEventListener('click', () => {
    hubState.voucherOpen = b.dataset.vid;
    renderHubMeals();
    scrollViewTop(true);
  }));
  wireMealForm();
}

function voucherStatusBadge(status) {
  if (status === 'Redeemed') return `<span class="badge badge-gray">${ICONS.check}Redeemed</span>`;
  if (status === 'Expired') return `<span class="badge badge-gray">Expired</span>`;
  return `<span class="badge badge-green"><span class="dot"></span>Ready to use</span>`;
}

function voucherRowHtml(v) {
  return `<li><button type="button" class="row row-btn" data-vid="${esc(v.id)}">
    <span class="row-icon">${ICONS.utensils}</span>
    <span class="row-main">
      <span class="row-title">${esc(mealName(v.mealType))}</span>
      <span class="row-sub">${esc(v.locationName)}</span>
    </span>
    ${voucherStatusBadge(v.status)}
  </button></li>`;
}

function mealLocations() {
  return (state.locations || []).filter((l) => l.allowedMeals && l.allowedMeals.length);
}

/** The meal's serving window from /locations ({ open, state, label, message }), or null. */
function mealWindow(loc, meal) {
  return (loc && loc.mealWindows && loc.mealWindows[meal]) || null;
}

function mealExhausted(loc, meal) {
  const q = loc && loc.quotas && loc.quotas[meal];
  return !!(q && !q.unlimited && q.exhausted);
}

/**
 * A request message, shown as a highlighted callout right above the Send
 * button so it is read before the request goes out. The text is an admin-
 * editable UI string (Admin › Client Hub › Request messages), bilingual when a
 * second language is on.
 */
function hubNoteHtml(key) {
  return `<div class="hub-note" role="note">${ICONS.info}<div class="hub-note-text">${tHtml(key)}</div></div>`;
}

function mealFormHtml() {
  const locs = mealLocations();
  if (!locs.length) return emptyHtml('No venue is serving meals right now.');
  const f = hubState.mealForm;
  if (!locs.some((l) => l.id === f.locationId)) f.locationId = (locs.find((l) => l.operatingToday !== false) || locs[0]).id;
  const groups = { MMC: 'Media centres', Stadium: 'Stadiums', Training: 'Training sites' };
  let options = '';
  for (const type of Object.keys(groups)) {
    const ls = locs.filter((l) => l.type === type);
    if (!ls.length) continue;
    options += `<optgroup label="${esc(groups[type])}">` + ls.map((l) => {
      const closed = l.operatingToday === false;
      const full = (l.allowedMeals || []).every((m) => mealExhausted(l, m));
      const suffix = closed ? ' (no match today)' : full ? ' (all vouchers taken)' : '';
      return `<option value="${esc(l.id)}" ${l.id === f.locationId ? 'selected' : ''} ${closed || full ? 'disabled' : ''}>${esc(l.name + suffix)}</option>`;
    }).join('') + '</optgroup>';
  }
  return `<div class="panel meal-form">
    <div class="field"><label for="meal-loc">Where are you eating?</label>
      <select class="select" id="meal-loc">${options}</select></div>
    <div class="field"><span class="label" id="meal-label">Meal</span>
      <div class="choice" id="meal-choice" role="radiogroup" aria-labelledby="meal-label"></div></div>
    <div id="meal-alert"></div>
    ${hubNoteHtml('note.meals')}
    <button class="btn btn-primary btn-block" id="meal-go">${ICONS.ticket}<span>${tHtml('meals.generate')}</span></button>
  </div>`;
}

function wireMealForm() {
  const sel = document.getElementById('meal-loc');
  if (!sel) return;
  sel.addEventListener('change', () => { hubState.mealForm.locationId = sel.value; paintMeals(); });
  document.getElementById('meal-choice').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-meal]');
    if (!b || b.disabled) return;
    hubState.mealForm.meal = b.dataset.meal;
    paintMeals();
  });
  document.getElementById('meal-go').addEventListener('click', submitMealVoucher);
  paintMeals();
}

function paintMeals() {
  const f = hubState.mealForm;
  const loc = mealLocations().find((l) => l.id === f.locationId);
  const meals = (loc && loc.allowedMeals) || [];
  if (!meals.includes(f.meal) || mealExhausted(loc, f.meal)) f.meal = meals.find((m) => !mealExhausted(loc, m)) || meals[0] || '';
  const host = document.getElementById('meal-choice');
  host.innerHTML = meals.map((m) => {
    const q = loc.quotas && loc.quotas[m];
    const out = mealExhausted(loc, m);
    const w = mealWindow(loc, m);
    const sub = out ? 'All taken today'
      : w && w.label ? w.label
        : q && !q.unlimited ? `${q.remaining} left today` : (MEAL_META[m] ? MEAL_META[m].sub : '');
    return `<button type="button" role="radio" aria-checked="${m === f.meal}" data-meal="${esc(m)}" ${out ? 'disabled' : ''}
      class="${m === f.meal ? 'on' : ''}"><strong>${esc(mealName(m))}</strong><small>${esc(sub)}</small></button>`;
  }).join('');
  const alert = document.getElementById('meal-alert');
  const go = document.getElementById('meal-go');
  let msg = '';
  if (loc && loc.type === 'Stadium' && loc.operatingToday === false) msg = 'This stadium has no match today, so its Media Café is closed.';
  else if (!f.meal) msg = 'All vouchers for this venue are taken today. Try another venue or ask at the Media Desk.';
  else {
    const w = mealWindow(loc, f.meal);
    if (w && w.open === false) msg = w.message || 'This meal is not being served right now.';
  }
  alert.innerHTML = msg ? `<div class="alert alert-warn">${ICONS.info}<div>${esc(msg)}</div></div>` : '';
  go.disabled = !!msg;
}

async function submitMealVoucher() {
  const btn = document.getElementById('meal-go');
  const { locationId, meal } = hubState.mealForm;
  if (!locationId || !meal) return;
  btn.disabled = true;
  try {
    const r = await API.cpost('/me/vouchers', { locationId, mealType: meal });
    upsertVoucher(r.voucher);
    hubState.voucherOpen = r.voucher.id;
    toast('Voucher ready. Show the QR code at the counter.', 'success');
    renderHubMeals();
    scrollViewTop(true);
  } catch (e) {
    btn.disabled = false;
    if (e && e.code === 'LIMIT_REACHED' && e.data && e.data.voucher) {
      // Already issued today: show that one rather than an error.
      upsertVoucher(e.data.voucher);
      hubState.voucherOpen = e.data.voucher.id;
      toast('You already have this voucher today. Here it is.', 'info');
      renderHubMeals();
      return;
    }
    if (e && (e.code === 'QUOTA_EXHAUSTED' || e.code === 'STADIUM_CLOSED' || e.code === 'MEAL_WINDOW_CLOSED')) {
      // The venue's state changed under us: refresh it and repaint the form.
      try { state.locations = (await API.get('/locations')).filter((l) => l.active !== false); } catch (x) { /* keep */ }
      renderHubMeals();
    }
    hubErr(e);
  }
}

function upsertVoucher(v) {
  const list = (hubState.vouchers || []).filter((x) => x.id !== v.id);
  list.push(v);
  hubState.vouchers = list;
  cacheVouchers((state.meta && state.meta.today) || dayStr(0), list);
}

function renderVoucherTicket(v) {
  const el = hubBody();
  const kicker = v.locationType === 'Stadium' ? 'Stadium Media Café' : v.locationType === 'MMC' ? 'Main Media Centre' : v.locationType;
  el.innerHTML = `
    <button type="button" class="back-link" id="v-back">${ICONS.back}<span>${tHtml('meals.backToVouchers')}</span></button>
    <article class="stub stub-meal">
      <header class="stub-head">
        <div>
          <div class="stub-kicker">${esc(kicker)}</div>
          <div class="stub-title">${esc(mealName(v.mealType))}</div>
        </div>
        <div id="ticket-status">${voucherStatusBadge(v.status)}</div>
      </header>
      <div class="stub-perf" aria-hidden="true"></div>
      <div class="stub-qr">${v.qr ? `<img src="${v.qr}" alt="Voucher QR code ${esc(v.id)}">` : '<div class="fine">QR unavailable offline</div>'}</div>
      <dl class="stub-meta">
        <div><dt>Venue</dt><dd>${esc(v.locationName)}</dd></div>
        <div><dt>Issued</dt><dd>${esc(fmtDateTime(v.issuedAt))}</dd></div>
        <div><dt>Voucher</dt><dd class="mono">${esc(v.id)}</dd></div>
      </dl>
      <footer class="stub-foot">The badge turns to “Redeemed” as soon as the counter scans it.</footer>
    </article>`;
  document.getElementById('v-back').addEventListener('click', () => {
    hubState.voucherOpen = null;
    renderHubMeals();
  });
  if (v.status === 'Pending') startVoucherPoll(v.id);
}

/* Live status: the badge flips to "Redeemed" the moment catering scans it. */
function startVoucherPoll(id) {
  hubStopPolling();
  hubPoll = setInterval(async () => {
    let r;
    try { r = await API.get('/vouchers/' + encodeURIComponent(id)); } catch (e) { return; }
    const host = document.getElementById('ticket-status');
    if (!host) { hubStopPolling(); return; }
    host.innerHTML = voucherStatusBadge(r.status);
    const v = (hubState.vouchers || []).find((x) => x.id === id);
    if (v && v.status !== r.status) { v.status = r.status; v.redeemedAt = r.redeemedAt; upsertVoucher(v); }
    if (r.status !== 'Pending') {
      hubStopPolling();
      if (r.status === 'Redeemed') toast('Voucher redeemed. Enjoy your meal.', 'success');
    }
  }, 4000);
}

/* =============================================================================
   Tickets — Media Tribune and Pitch Photo Positions, via the MEO Desk Portal
   ========================================================================== */

const ZONE_NAME = { MT: 'Media Tribune', PPP: 'Pitch photo positions' };

async function loadHubTickets() {
  try {
    hubState.tickets = await API.cget('/me/tickets');
  } catch (e) {
    if (e && e.status === 401) { hubErr(e); return; }
    hubState.tickets = { connected: false, matches: [] };
  }
  renderHubTickets();
}

function requestBadge(r, t) {
  // A ticket is just "confirmed": whether the desk has handed it over yet is
  // the desk's business, and the server no longer says.
  if (t) return `<span class="badge badge-green">${ICONS.check}Ticket confirmed</span>`;
  const map = {
    Pending: ['badge-amber', 'Waiting for AFC'],
    Waitlisted: ['badge-amber', 'On the waiting list'],
    Approved: ['badge-green', 'Approved'],
    Declined: ['badge-red', 'Declined'],
  };
  const [cls, label] = map[r.status] || ['badge-gray', r.status];
  return `<span class="badge ${cls}">${label === 'Approved' ? ICONS.check : '<span class="dot"></span>'}${esc(label)}</span>`;
}

function renderHubTickets() {
  const el = hubBody();
  if (!el) return;
  const T = hubState.tickets || {};
  if (hubState.pick && !hubState.pick.direct) { renderSeatPicker(); return; }

  if (!T.connected) { el.innerHTML = emptyHtml('Match tickets are not available right now. Please try again later, or ask at the Media Desk.'); return; }
  if (!T.enabled) { el.innerHTML = emptyHtml('Match ticket requests have not opened yet. They will appear here when the Media Desk opens them.'); return; }
  if (!T.zone) {
    el.innerHTML = emptyHtml(`Media Tribune seats are for PRE, NRH and DIG accreditations, and pitch photo positions for PHO. Your category (${T.role || 'none'}) does not include either.`);
    return;
  }

  // Every match falls in exactly one group, so the counts add up.
  const g = { approved: [], submitted: [], open: [], soon: [], closed: [] };
  for (const m of T.matches) {
    const r = m.request;
    if (m.ticket || (r && r.status === 'Approved')) g.approved.push(m);
    else if (r) g.submitted.push(m);
    else if (m.phase === 'open') g.open.push(m);
    else if (m.phase === 'soon') g.soon.push(m);
    else g.closed.push(m);
  }
  // Requests still in play before the ones AFC has turned down.
  g.submitted.sort((a, b) => (a.request.status === 'Declined') - (b.request.status === 'Declined'));
  const filter = hubState.mtFilter || 'all';
  const zoneName = T.zone === 'PPP' ? 'Photo Positions' : 'Media Tribune';

  let html = `<div class="mcards-head">
      <h2 class="hub-h">Match tickets</h2>
      <span class="role-pill">${esc(T.role)} · ${zoneName}</span>
    </div>
    <p class="hub-lede">Choose a seat for an open match, or ask for any available one. AFC reviews every request in priority order; once confirmed, collect the printed ticket at the Media Desk.</p>`;
  html += bkSegHtml('mt', {
    all: T.matches.length, open: g.open.length + g.soon.length, submitted: g.submitted.length, approved: g.approved.length,
  }, filter);
  html += ticketAlertsCardHtml();

  const sections = [];
  if (filter === 'all' || filter === 'approved') {
    sections.push(bkSectionHtml('Your tickets', g.approved, `<div class="stubs">${g.approved.map(ticketStubHtml).join('')}</div>`,
      filter === 'approved' ? 'No confirmed tickets yet. Seats AFC approves for you appear here.' : ''));
  }
  if (filter === 'all' || filter === 'submitted') {
    sections.push(bkSectionHtml('Your requests', g.submitted, `<div class="stubs">${g.submitted.map(ticketStubHtml).join('')}</div>`,
      filter === 'submitted' ? 'No requests waiting. Requests you send show here until AFC decides them.' : ''));
  }
  if (filter === 'all' || filter === 'open') {
    sections.push(bkSectionHtml('Open for requests', g.open, `<div class="mcards">${g.open.map(matchCardHtml).join('')}</div>`,
      filter === 'open' && !g.soon.length ? 'No match is taking requests right now. Requests open 48 hours before kick-off.' : ''));
    sections.push(bkSectionHtml('Opening soon', g.soon, bkRowsHtml(g.soon.map(ticketRowInfo)), ''));
  }
  if (filter === 'all' && g.closed.length) {
    sections.push(`<details class="bk-closed"><summary>Closed for requests <span class="bk-count">${g.closed.length}</span></summary>
      ${bkRowsHtml(g.closed.map(ticketRowInfo))}
      <p class="bk-closed-note">The Media Desk hands out any free seats first come, first served.</p></details>`);
  }
  const body = sections.filter(Boolean).join('');
  html += body || emptyHtml('No matches are listed yet.');
  el.innerHTML = html;

  wireBkSeg(el, 'mtFilter', renderHubTickets);
  el.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => openSeatPicker(b.dataset.pick)));
  el.querySelectorAll('[data-anyseat]').forEach((b) => b.addEventListener('click', () => openAnySeat(b.dataset.anyseat)));
  el.querySelectorAll('[data-withdraw]').forEach((b) => b.addEventListener('click', () => withdrawTicketRequest(b.dataset.withdraw)));
  el.querySelectorAll('[data-wallet]').forEach((b) => b.addEventListener('click', () => addToWallet(b.dataset.match, b.dataset.wallet, b)));
  wireTicketAlerts();
}

/** A not-yet-open or closed match as one compact row. */
function ticketRowInfo(m) {
  const kicker = [m.matchNumber ? `Match ${m.matchNumber}` : '', m.stage].filter(Boolean).join(' · ');
  let note;
  if (m.closedForRole) note = `${hubState.tickets.role} tickets are closed for this match`;
  else if (m.phase === 'soon') note = m.opensAt ? `Opens ${matchWhen(m.opensAt)} · ${relTime(m.opensAt)}` : 'Not open yet';
  else note = 'Requests closed';
  return {
    kicker, title: teamsOf(m),
    sub: `${venueShort(m.venueName) || m.venueCode} · ${matchWhen(m.kickoffAt || m.date)}`,
    note, tone: m.phase === 'soon' ? 'soon' : 'closed',
  };
}

/* =============================================================================
   Bookings overview — shared by Tickets and Parking: one filter bar with
   counts, then confirmed bookings, requests in review, open matches, matches
   opening soon and closed ones, in that order.
   ========================================================================== */

const BK_FILTERS = [['all', 'All'], ['open', 'Open'], ['submitted', 'Submitted'], ['approved', 'Approved']];

function bkSegHtml(scope, counts, active) {
  return `<div class="bk-seg" role="tablist" aria-label="Show">${BK_FILTERS.map(([id, label]) => `
    <button type="button" role="tab" class="bk-seg-btn bk-${id}${id === active ? ' active' : ''}" aria-selected="${id === active}" data-bk-filter="${id}">
      <b>${Number(counts[id]) || 0}</b><span>${label}</span>
    </button>`).join('')}</div>`;
}

function wireBkSeg(el, key, rerender) {
  el.querySelectorAll('[data-bk-filter]').forEach((b) => b.addEventListener('click', () => {
    if (hubState[key] === b.dataset.bkFilter) return;
    hubState[key] = b.dataset.bkFilter;
    rerender();
  }));
}

/** A titled group, or '' when it has nothing (unless an empty message is given). */
function bkSectionHtml(title, items, inner, emptyMsg) {
  if (!items.length && !emptyMsg) return '';
  return `<section class="bk-sec">
    <h3 class="bk-h">${esc(title)}${items.length ? ` <span class="bk-count">${items.length}</span>` : ''}</h3>
    ${items.length ? inner : `<p class="bk-empty">${esc(emptyMsg)}</p>`}
  </section>`;
}

function bkRowsHtml(rows) {
  return `<ul class="bk-rows">${rows.map((r) => `<li class="bk-row bk-row-${r.tone}">
    <span class="bk-row-ico">${r.tone === 'soon' ? ICONS.clock : ICONS.lock}</span>
    <span class="bk-row-main">
      ${r.kicker ? `<span class="bk-row-k">${esc(r.kicker)}</span>` : ''}
      <span class="bk-row-t">${esc(r.title)}</span>
      <span class="bk-row-s">${esc(r.sub)}</span>
      <span class="bk-row-n">${esc(r.note)}</span>
    </span>
  </li>`).join('')}</ul>`;
}

/** Progress of one request: [{ label, sub, state: done | now | fail | todo }]. */
function bkStepsHtml(steps) {
  return `<ol class="bk-steps">${steps.map((s) => `<li class="bk-step is-${s.state}">
    <span class="bk-dot" aria-hidden="true">${s.state === 'done' ? ICONS.check : s.state === 'fail' ? ICONS.close : ''}</span>
    <span class="bk-step-l">${esc(s.label)}</span>
    ${s.sub ? `<span class="bk-step-s">${esc(s.sub)}</span>` : ''}
  </li>`).join('')}</ol>`;
}

/** "in 5 h" / "in 2 days" / "3 h ago". */
function relTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = t - now;
  const a = Math.abs(d);
  const v = a < 3600e3 ? `${Math.max(1, Math.round(a / 60e3))} min`
    : a < 48 * 3600e3 ? `${Math.round(a / 3600e3)} h`
      : `${Math.round(a / 86400e3)} days`;
  return d >= 0 ? `in ${v}` : `${v} ago`;
}

/** True when iso is in the future but less than `ms` away. */
function withinMs(iso, ms, now = Date.now()) {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t > now && t - now < ms;
}

/** Firestore timestamps arrive as ISO strings or { _seconds } objects. */
function isoOf(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  const s = v._seconds != null ? v._seconds : v.seconds;
  return s != null ? new Date(s * 1000).toISOString() : '';
}

/** "[KAS] King Abdullah Sports City" → "King Abdullah Sports City". */
function venueShort(name) {
  return String(name || '').replace(/^\[[A-Z0-9]+\]\s*/, '');
}

/* ---- wallet passes ---------------------------------------------------------- */

const UA = typeof navigator !== 'undefined' ? navigator.userAgent : '';
const IS_ANDROID = /Android/i.test(UA);
const IS_APPLE = /iPhone|iPad|iPod|Macintosh/i.test(UA) && !IS_ANDROID;

/** The wallet buttons this device should see (iPhone: Apple, Android: Google, else both). */
function walletButtonsHtml(m) {
  const W = (hubState.tickets && hubState.tickets.wallet) || {};
  const showApple = W.apple && !IS_ANDROID;
  const showGoogle = W.google && !(IS_APPLE && /iPhone|iPad|iPod/i.test(UA));
  if (!showApple && !showGoogle) return '';
  const id = esc(m.id);
  return `<div class="wallet-row">
    ${showApple ? `<button type="button" class="wallet-btn wallet-apple" data-wallet="apple" data-match="${id}">
      <span class="wallet-glyph" aria-hidden="true">${ICONS.wallet}</span><span><small>Add to</small>Apple Wallet</span></button>` : ''}
    ${showGoogle ? `<button type="button" class="wallet-btn wallet-google" data-wallet="google" data-match="${id}">
      <span class="wallet-glyph" aria-hidden="true">${ICONS.wallet}</span><span><small>Add to</small>Google Wallet</span></button>` : ''}
  </div>`;
}

async function addToWallet(matchId, kind, btn) {
  if (btn) btn.disabled = true;
  // Opened before the await so a pop-up blocker treats it as the tap's own window.
  const win = kind === 'google' ? window.open('', '_blank') : null;
  try {
    const r = await API.cpost('/me/tickets/' + encodeURIComponent(matchId) + '/wallet', { kind });
    if (win) win.location.href = r.url;
    else window.location.href = r.url;   // Safari hands a .pkpass straight to Wallet
  } catch (e) {
    if (win) win.close();
    hubErr(e);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---- match ticket alerts (push) ---------------------------------------------
   The client ties this browser's push subscription to their accreditation, so
   the server can tell them when requests open for a match and when AFC decides
   their request. Media with priority for a match (P1 → P4) are told first.
   Hidden until the server says alerts are available here. */

function ticketAlertsCardHtml() {
  if (!(typeof PushMgr !== 'undefined' && PushMgr.supported())) return '';
  return `<div class="push-toggle" id="talert-card" hidden>
    <span class="push-toggle-icon">${ICONS.bell}</span>
    <div class="push-toggle-text">
      <div class="push-toggle-title">Match ticket alerts</div>
      <div class="push-toggle-sub" id="talert-sub">Get notified when requests open for a match and when AFC decides your request.</div>
    </div>
    <button type="button" class="btn btn-sm push-toggle-btn" id="talert-btn">Enable</button>
  </div>`;
}

async function wireTicketAlerts() {
  const card = document.getElementById('talert-card');
  const btn = document.getElementById('talert-btn');
  if (!card || !btn) return;
  const icon = card.querySelector('.push-toggle-icon');

  const show = (on) => {
    btn.textContent = on ? 'Turn off' : 'Enable';
    btn.classList.toggle('btn-primary', !on);
    btn.dataset.on = on ? '1' : '';
    card.classList.toggle('push-on', on);
    if (icon) icon.innerHTML = on ? ICONS.bell : ICONS.bellOff;
  };

  // Asked once per sign-in: the Tickets screen re-renders after every request.
  let status = hubState.ticketAlerts;
  if (!status) {
    try {
      const cur = await PushMgr.current().catch(() => null);
      status = await API.cpost('/me/ticket-alerts/status', { endpoint: cur ? cur.endpoint : '' });
      hubState.ticketAlerts = status;
    } catch (e) { return; }
  }
  // The card may have been re-rendered away while we waited.
  if (!status.available || !document.body.contains(card)) return;
  const sub = document.getElementById('talert-sub');
  if (sub && !status.opening) sub.textContent = 'Get notified when AFC decides your ticket request.';
  if (sub && !status.decisions) sub.textContent = 'Get notified when ticket requests open for a match.';
  show(status.on);
  card.hidden = false;

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      if (btn.dataset.on) {
        const cur = await PushMgr.current();
        if (cur) await API.cpost('/me/ticket-alerts', { on: false, endpoint: cur.endpoint });
        status.on = false;
        show(false);
        toast('Match ticket alerts turned off on this device.', 'success');
      } else {
        const browserSub = await PushMgr.browserSubscription();
        await API.cpost('/me/ticket-alerts', { on: true, subscription: browserSub.toJSON() });
        status.on = true;
        show(true);
        toast('Match ticket alerts are on for this device.', 'success');
      }
    } catch (e) {
      if (e && e.status === 401) { hubErr(e); return; }
      toast(e.message || 'Could not change match ticket alerts.', 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

/** On sign-out: this device stops getting the signed-out client's alerts. */
async function untieTicketAlerts() {
  if (!(typeof PushMgr !== 'undefined' && PushMgr.supported())) return;
  const cur = await PushMgr.current().catch(() => null);
  if (cur) await API.cpost('/me/ticket-alerts', { on: false, endpoint: cur.endpoint }).catch(() => {});
}

function ticketStubHtml(m) {
  const t = m.ticket;
  const r = m.request || {};
  const seat = t ? t.seatCode : (r.assignedSeat || r.seatCode || '');
  const seatIsFinal = !!(t || r.assignedSeat);
  let note = '';
  if (t) note = 'The printed ticket is handed over at the Media Desk at the MMC (day before the match) or the stadium (matchday). Bring your accreditation.';
  else if (r.status === 'Waitlisted') note = 'Every seat was already requested when you applied, so you are on the waiting list. AFC reviews it in priority order and allocates you a seat if one frees up.';
  else if (r.status === 'Pending') note = seat ? `You asked for ${seatLabel(seat)}. AFC may assign a different seat.` : 'You asked for any available seat. AFC allocates your seat when approving.';
  else if (r.status === 'Declined') note = r.declineReason ? `Reason: ${r.declineReason}. The Media Desk can help on matchday.` : 'The Media Desk can help on matchday.';
  const canWithdraw = !t && (r.status === 'Pending' || r.status === 'Waitlisted');
  const ko = m.kickoffAt || m.date;
  const kicker = [m.matchNumber ? `Match ${m.matchNumber}` : '', ZONE_NAME[(t && t.zone) || r.zone] || '', m.venueCode].filter(Boolean).join(' · ');
  const countdown = seatIsFinal && m.kickoffAt ? `<span class="bk-when${withinMs(m.kickoffAt, 24 * 3600e3) ? ' is-soon' : ''}">${ICONS.clock}Kick-off ${esc(relTime(m.kickoffAt))}</span>` : '';
  return `<article class="stub stub-seat ${seatIsFinal ? 'is-final' : ''}${r.status === 'Declined' ? ' is-declined' : ''}">
    <header class="stub-head">
      <div>
        <div class="stub-kicker">${esc(kicker)}</div>
        <div class="stub-title">${esc(teamsOf(m))}</div>
        <div class="stub-when">${esc(venueShort(m.venueName) || m.venueCode)} · ${esc(matchWhen(ko))}</div>
        ${countdown}
      </div>
      ${requestBadge(r, t)}
    </header>
    ${bkStepsHtml(ticketSteps(m))}
    <div class="stub-perf" aria-hidden="true"></div>
    <div class="stub-seatline">
      <div class="stub-seat-code ${seatIsFinal ? '' : 'is-wish'}" aria-label="${esc(seat ? seatLabel(seat) : 'Any seat')}">${seat ? seatShort(seat) : 'Any'}</div>
      <div class="stub-seat-note">${seat ? `<strong>${esc(seatLabel(seat))}</strong>` : ''}<span>${esc(note)}</span></div>
    </div>
    ${seatIsFinal ? walletButtonsHtml(m) : ''}
    ${canWithdraw ? `<footer class="stub-actions"><button type="button" class="btn btn-ghost btn-sm" data-withdraw="${esc(m.id)}">${ICONS.close}<span>Withdraw request</span></button></footer>` : ''}
  </article>`;
}

/** Where a ticket request stands: sent → AFC's decision → collect at the desk. */
function ticketSteps(m) {
  const t = m.ticket;
  const r = m.request;
  const sentAt = r ? isoOf(r.createdAt) : '';
  const first = r
    ? { label: 'Requested', sub: sentAt ? matchWhen(sentAt) : '', state: 'done' }
    : { label: 'Assigned by the desk', state: 'done' };
  if (t || (r && r.status === 'Approved')) {
    return [first, { label: 'AFC confirmed', state: 'done' }, { label: 'Collect at Media Desk', sub: 'Bring your accreditation', state: 'now' }];
  }
  if (r && r.status === 'Declined') {
    return [first, { label: 'Not approved', state: 'fail' }, { label: 'Collect at Media Desk', state: 'todo' }];
  }
  return [first,
    { label: r && r.status === 'Waitlisted' ? 'On the waiting list' : 'AFC reviewing', sub: hubState.ticketAlerts && hubState.ticketAlerts.on ? 'You get an alert when it is decided' : '', state: 'now' },
    { label: 'Collect at Media Desk', state: 'todo' }];
}

/** A seat code as printed on the card pill: "D17-C", "P45", "F001". */
function seatCodeText(code) {
  const c = String(code || '').toUpperCase();
  let m = c.match(/MT-D(\d{3})-([A-Z])$/);
  if (m) return `D${Number(m[1])}-${m[2]}`;
  m = c.match(/PPP-P(\d{3})$/);
  if (m) return `P${Number(m[1])}`;
  m = c.match(/PPP-T([A-Z]\d{3})$/);
  return m ? m[1] : c;
}

/** The card's status pill: what the client holds, else whether requests are open. */
function matchPill(m) {
  const r = m.request;
  const seat = m.ticket ? m.ticket.seatCode : (r && r.status === 'Approved' ? r.assignedSeat : '');
  if (seat) return `<span class="mpill mpill-mine">✓ ${esc(seatCodeText(seat))}</span>`;
  if (r) {
    const map = { Pending: ['amber', 'Waiting for AFC'], Waitlisted: ['amber', 'Waiting list'], Approved: ['mine', '✓ Approved'], Declined: ['red', 'Declined'] };
    const [cls, label] = map[r.status] || ['grey', r.status];
    return `<span class="mpill mpill-${cls}">${esc(label)}</span>`;
  }
  if (m.phase === 'open') return '<span class="mpill mpill-open">Open</span>';
  if (m.phase === 'soon') return '<span class="mpill mpill-grey">Opens Soon</span>';
  return '<span class="mpill mpill-grey">Closed</span>';
}

/** Which seat areas still have a seat (spec §3.3): yes/no, never how many. */
function matchAvailability(m) {
  const a = m.availability;
  if (!a) return '';
  let text;
  let full = false;
  if (a.waitlist) {
    text = `${'tribune' in a ? 'Media Tribune seats' : 'Photo positions'} all requested · new requests join the waiting list`;
    full = true;
  } else if ('tribune' in a) {
    text = a.tribune ? 'Media Tribune seats available' : 'Media Tribune full · your request joins the waiting list';
    full = !a.tribune;
  } else if (a.tribunePhoto == null) {
    text = a.pitch ? 'Pitch Photo open' : 'Pitch Photo full · your request joins the waiting list';
    full = !a.pitch;
  } else if (a.pitch && a.tribunePhoto) {
    text = 'Pitch & Tribune Photo open';
  } else if (a.pitch) {
    text = 'Pitch Photo open · Tribune Photo full';
  } else if (a.tribunePhoto) {
    text = 'Pitch Photo full · Tribune Photo open';
  } else {
    text = 'Photo positions full · your request joins the waiting list';
    full = true;
  }
  return `<p class="mcard-avail${full ? ' is-full' : ''}"><span class="dot"></span>${esc(text)}</p>`;
}

function matchCardHtml(m) {
  const T = hubState.tickets;
  let foot = '';
  if (m.ticket || m.request) {
    foot = '<span class="mcard-note">Details above, under your requests and tickets.</span>';
  } else if (m.phase === 'open') {
    const urgent = m.closesAt && withinMs(m.closesAt, 6 * 3600e3);
    const unit = T.zone === 'PPP' ? 'position' : 'seat';
    const waitlist = !!(m.availability && m.availability.waitlist);
    // Two ways to ask (spec: seat or no preference); once every free seat is
    // requested, only the waiting list.
    const actions = waitlist
      ? `<button type="button" class="btn btn-primary btn-sm" data-anyseat="${esc(m.id)}">Join the waiting list</button>`
      : `<button type="button" class="btn btn-primary btn-sm" data-pick="${esc(m.id)}">Choose a ${unit} →</button>
        <button type="button" class="btn btn-ghost btn-sm" data-anyseat="${esc(m.id)}">Any available ${unit}</button>`;
    foot = `<span class="mcard-note${urgent ? ' is-urgent' : ''}">${m.closesAt ? `${urgent ? ICONS.clock : ''}Closes at kick-off · ${esc(relTime(m.closesAt))}` : 'Open until kick-off'}</span>
      <span class="mcard-actions">${actions}</span>`;
  } else if (m.closedForRole) {
    foot = `<span class="mcard-note">${esc(T.role)} tickets are closed for this match.</span>`;
  } else if (m.phase === 'soon') {
    // Requests open 48 h before kick-off (MEO's cutoffHours) and run until kick-off.
    foot = m.opensAt
      ? `<span class="mcard-note">Requests open ${esc(matchWhen(m.opensAt))}</span>`
      : '<span class="mcard-note">Requests are not open yet.</span>';
  } else {
    foot = '<span class="mcard-note">Requests have closed. The Media Desk hands out any free seats first come, first served.</span>';
  }
  const kicker = [m.matchNumber ? `Match ${m.matchNumber}` : '', m.stage].filter(Boolean).join(' · ');
  return `<article class="mcard${m.phase === 'open' && !m.request && !m.ticket ? ' is-open' : ''}">
    <header class="mcard-head">
      <span class="mcard-kicker">${esc(kicker || 'Match')}</span>
      ${matchPill(m)}
    </header>
    <h3 class="mcard-title">${esc(teamsOf(m))}</h3>
    <p class="mcard-meta">${esc(venueShort(m.venueName) || m.venueCode)} · ${esc(matchWhen(m.kickoffAt || m.date))}</p>
    ${matchAvailability(m)}
    <footer class="mcard-foot">${foot}</footer>
  </article>`;
}

async function withdrawTicketRequest(matchId) {
  const body = 'Your request for this match is cancelled. You can send a new one while requests are open. A parking request you sent for the same match is withdrawn with it, because parking goes with the ticket.';
  if (!(await askConfirm({ title: 'Withdraw your ticket request?', body, confirmLabel: 'Withdraw request', cancelLabel: 'Keep it' }))) return;
  try {
    const r = await API.cdel('/me/tickets/' + encodeURIComponent(matchId) + '/request');
    toast(r && r.parkingWithdrawn ? 'Ticket and parking requests withdrawn.' : 'Request withdrawn.', 'success');
    if (r && r.parkingWithdrawn) hubState.parking = null;
    await loadHubTickets();
  } catch (e) { hubErr(e); await loadHubTickets(); }
}

/* ---- the seat picker --------------------------------------------------------- */

async function openSeatPicker(matchId) {
  hubState.pick = { matchId, seat: '', view: 'map', zoom: 1, photoZone: 'pitch', noticeDismissed: false };
  const el = hubBody();
  el.innerHTML = loadingHtml();
  scrollViewTop();
  try {
    hubState.seats[matchId] = await API.cget('/me/tickets/' + encodeURIComponent(matchId) + '/seats');
  } catch (e) {
    hubState.pick = null;
    hubErr(e);
    renderHubTickets();
    return;
  }
  const s = hubState.seats[matchId];
  if (!s.map) hubState.pick.view = 'list';
  renderSeatPicker();
}

/**
 * "Any available seat" (or the waiting list): straight to the request card,
 * no map. The approver allocates the seat in the Dashboard.
 */
function openAnySeat(matchId) {
  const m = (hubState.tickets.matches || []).find((x) => x.id === matchId);
  if (!m) return;
  hubState.pick = { matchId, seat: '', view: 'list', zoom: 1, photoZone: 'pitch', noticeDismissed: false, direct: true,
    waitlist: !!(m.availability && m.availability.waitlist) };
  openPickSheet({ matchId, zone: hubState.tickets.zone });
}

function closeSeatPicker() {
  closePickSheet();
  hubState.pick = null;
  renderHubTickets();
}

function renderSeatPicker() {
  const el = hubBody();
  const P = hubState.pick;
  const S = hubState.seats[P.matchId];
  const m = (hubState.tickets.matches || []).find((x) => x.id === P.matchId) || { id: P.matchId, teams: [] };
  if (!S) { el.innerHTML = loadingHtml(); return; }

  let body = '';
  if (S.zone === 'MT') {
    const toggle = S.map ? `<div class="mini-seg" role="tablist">
      <button type="button" data-view="map" class="${P.view === 'map' ? 'on' : ''}" role="tab" aria-selected="${P.view === 'map'}">${ICONS.map}<span>Map</span></button>
      <button type="button" data-view="list" class="${P.view === 'list' ? 'on' : ''}" role="tab" aria-selected="${P.view === 'list'}">☰ <span>List view</span></button>
    </div>` : '';
    body = toggle + (P.view === 'map' && S.map ? tribuneMapHtml(S) : deskListHtml(S));
  } else {
    body = photoZoneHtml(S);
  }

  el.innerHTML = `
    <button type="button" class="back-link" id="pick-back">${ICONS.back}<span>All matches</span></button>
    <header class="pick-head">
      <div class="stub-kicker">${esc(S.zone === 'PPP' && P.photoZone === 'tribune' ? 'Tribune Photo Seats' : S.zoneName)} · ${esc(S.venueName.replace(/^\[[A-Z0-9]+\]\s*/, ''))}</div>
      <h2 class="pick-title">${esc(teamsOf(m))}</h2>
      <div class="stub-when">${esc(matchWhen(m.kickoffAt || m.date))}${m.closesAt ? ' · requests open until kick-off' : ''}</div>
    </header>
    <ul class="legend" aria-label="Key">
      <li><i class="sw sw-free"></i>Available</li><li><i class="sw sw-off"></i>Unavailable</li>
      <li><i class="sw sw-on">✓</i>Your choice</li>
    </ul>
    <p class="fine">Tap a free ${S.zone === 'MT' ? 'seat' : 'position'} to request it. Your choice is a preference: AFC confirms the final ${S.zone === 'MT' ? 'seat' : 'position'}.
      <button type="button" class="link-btn pick-any" id="pick-any">No preference? Ask for any available ${S.zone === 'MT' ? 'seat' : 'position'}</button></p>
    <div id="pick-body">${body}</div>`;

  document.getElementById('pick-back').addEventListener('click', closeSeatPicker);
  el.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => { P.view = b.dataset.view; renderSeatPicker(); }));
  wireSeatPicker(S);
}

/* MT: the tribune as a seat grid, bay by bay (spec §3.4). Every desk shows its
   own A/B/C seats so a client sees at a glance where the free seats are, and
   taps the seat itself. Rows run from the field outwards; inside a row a desk
   keeps its place from the stadium drawing (x, w in drawing units), and stair
   aisles separate the bays. */
const TM_K = 0.82;           // px per drawing unit at zoom 1
const TM_ROW_H = 66;         // px per desk row at zoom 1

function tribuneMapHtml(S) {
  const P = hubState.pick;
  const zoom = P.zoom || 1;
  const bays = S.map.bays.map((bay) => {
    const rows = bay.rows.map((row) => `<div class="tm-row">${row.map((d) => {
      const open = d.seats.some((x) => x.isAvailable);
      const cells = d.seats.map((x) => {
        const code = `${S.venueCode}-${x.local}`;
        const on = P.seat === code;
        if (!x.isAvailable) return `<span class="tm-cell st-off" aria-label="${esc(seatLabel(code))}: unavailable">${esc(x.letter)}</span>`;
        return `<button type="button" class="tm-cell st-free${on ? ' st-on' : ''}" data-seat="${esc(code)}" aria-pressed="${on}"
          aria-label="${esc(seatLabel(code))}">${on ? '✓' : esc(x.letter)}</button>`;
      }).join('');
      return `<div class="tm-desk st-${open ? 'free' : 'off'}" style="left:${Math.round(d.x * TM_K)}px;width:${Math.round(d.w * TM_K) - 6}px">
        <span class="tm-desk-n">${d.n}</span><span class="tm-cells">${cells}</span></div>`;
    }).join('')}</div>`).join('');
    return `<section class="tm-bay" id="tm-${esc(bay.id)}" aria-label="${esc(bay.name)}" style="width:${Math.round(bay.width * TM_K)}px">
      <div class="tm-rows" style="height:${bay.rows.length * TM_ROW_H}px">${rows}</div></section>`;
  }).join('<div class="tm-aisle" aria-hidden="true"></div>');
  return `<div class="tm-chips" role="group" aria-label="Jump to a bay">
      ${S.map.bays.map((b) => `<button type="button" class="tm-chip" data-bay="tm-${esc(b.id)}">${esc(b.name)}</button>`).join('')}
    </div>
    <div class="tm-frame">
      <div class="tm-scroll" id="tm-scroll">
        <div class="tm-canvas" style="zoom:${zoom}">
          <div class="tm-field">FIELD OF PLAY</div>
          <div class="tm-bays">${bays}</div>
        </div>
      </div>
      <div class="tm-zoom" role="group" aria-label="Zoom">
        <button type="button" data-zoom="1" aria-label="Zoom in">+</button>
        <button type="button" data-zoom="-1" aria-label="Zoom out">−</button>
        <button type="button" data-zoom="fit" aria-label="Fit the whole tribune">Fit</button>
      </div>
    </div>`;
}

/** Scroll the map so a bay sits at its left edge. */
function jumpToBay(id) {
  const sc = document.getElementById('tm-scroll');
  const bay = document.getElementById(id);
  if (!sc || !bay) return;
  const dx = bay.getBoundingClientRect().left - sc.getBoundingClientRect().left - 8;
  sc.scrollTo({ left: sc.scrollLeft + dx, top: 0, behavior: 'smooth' });
}

const TM_AISLE = 18;          // px between bays at zoom 1 (keep in step with .tm-aisle)
const TM_PAD = 48;            // .tm-canvas margin + padding, both sides

/** The zoom at which the whole tribune fits the map's width. */
function tribuneFitZoom(S) {
  const sc = document.getElementById('tm-scroll');
  if (!sc) return 1;
  const natural = S.map.bays.reduce((w, b) => w + Math.round(b.width * TM_K), 0)
    + TM_AISLE * (S.map.bays.length - 1) + TM_PAD;
  return Math.max(0.2, Math.min(1, Math.floor(((sc.clientWidth - 4) / natural) * 100) / 100));
}

function deskListHtml(S) {
  const P = hubState.pick;
  const desks = S.map
    ? S.map.bays.flatMap((b) => b.rows.flat()).map((d) => ({ n: d.n, seats: d.seats }))
    : (S.grid || []);
  const open = desks.filter((d) => d.seats.some((s) => s.isAvailable)).sort((a, b) => a.n - b.n);
  if (!open.length) return emptyHtml('No desk seats are available for this match. Send the request without a seat to join the queue.');
  return `<ul class="desk-list">${open.map((d) => `<li>
      <span class="desk-n">Desk ${d.n}</span>
      <span class="desk-seats">${d.seats.map((s) => seatButtonHtml(S, s.local, s.letter, s.isAvailable)).join('')}</span>
    </li>`).join('')}</ul>`;
}

/** One seat or position: Available (a button), Unavailable, or Your choice. */
function seatButtonHtml(S, local, label, available) {
  const code = `${S.venueCode}-${local}`;
  const on = hubState.pick.seat === code;
  if (!available) return `<span class="seat st-off" aria-label="${esc(seatLabel(code))}: unavailable">${esc(label)}</span>`;
  return `<button type="button" class="seat st-free${on ? ' st-on' : ''}" data-seat="${esc(code)}" aria-pressed="${on}" aria-label="${esc(seatLabel(code))}">${on ? '✓ ' : ''}${esc(label)}</button>`;
}

const PITCH_SIDE_LABEL = {
  'left-lower': 'Left end, lower', 'left-upper': 'Left end, upper', 'top-left': 'Far side, left', 'top-right': 'Far side, right',
  'right-upper': 'Right end, upper', 'right-lower': 'Right end, lower', 'bottom-left': 'Main stand, left', 'bottom-right': 'Main stand, right',
  left: 'Left end', right: 'Right end', top: 'Far side', bottom: 'Main stand',
};

function pitchHtml(S) {
  const html = (S.pitch || []).map((g) => `<section class="pitch-side">
    <h3>${esc(PITCH_SIDE_LABEL[g.side] || String(g.side).replace(/-/g, ' '))}</h3>
    <div class="seat-grid">${g.positions.map((p) => seatButtonHtml(S, p.local, String(p.n), p.isAvailable)).join('')}</div>
  </section>`).join('');
  return html || emptyHtml('No pitch photo positions are listed for this match.');
}

function tribunePhotoHtml(S) {
  return `<section class="pitch-side"><h3>Photo seats on the Media Tribune</h3>
    <div class="seat-grid">${S.tribunePhoto.map((p) => seatButtonHtml(S, p.local, p.label, p.isAvailable)).join('')}</div></section>`;
}

/**
 * PHO: a two-way switch between Pitch Photo Positions and Tribune Photo Seats
 * (spec §3.4.2), shown when the stadium has photo seats on the tribune. When
 * none of those is free for this match the tab says Full and a notice points
 * back to the pitch, which stays bookable.
 */
function photoZoneHtml(S) {
  const P = hubState.pick;
  const hasTribune = !!(S.tribunePhoto && S.tribunePhoto.length);
  if (!hasTribune) { P.photoZone = 'pitch'; return pitchHtml(S); }
  const tribuneOpen = S.tribunePhoto.some((p) => p.isAvailable);
  const z = P.photoZone || 'pitch';
  const tab = (id, label, tag) => `<button type="button" role="tab" data-pzone="${id}" class="${z === id ? 'on' : ''}" aria-selected="${z === id}">
      <span>${label}</span>${tag ? `<span class="zone-tag">${tag}</span>` : ''}</button>`;
  const notice = !tribuneOpen && !P.noticeDismissed
    ? `<div class="zone-notice" role="status"><p><strong>Tribune photo seats are full for this match.</strong> Pitch photo positions are still open.</p>
        <button type="button" data-dismiss-notice aria-label="Dismiss">×</button></div>`
    : '';
  return `<div class="zone-switch" role="tablist" aria-label="Photo area">
      ${tab('pitch', 'Pitch Photo Positions')}${tab('tribune', 'Tribune Photo Seats', tribuneOpen ? '' : 'Full')}
    </div>${notice}${z === 'tribune' ? tribunePhotoHtml(S) : pitchHtml(S)}`;
}

/*
 * The request popup. The seat map gets the whole screen; picking a seat (or
 * "any free seat") opens this centred card with the choice, AFC's message and
 * the Send button. Closing it drops the choice, so the map is clean again.
 */
function pickSheetHtml(S) {
  const P = hubState.pick;
  const m = (hubState.tickets.matches || []).find((x) => x.id === P.matchId) || { id: P.matchId, teams: [] };
  const unit = S.zone === 'MT' ? 'seat' : 'position';
  const zoneName = S.zone === 'MT' ? 'Media Tribune seat' : 'photo position';
  const kicker = P.waitlist ? 'Waiting list' : P.seat ? `Request this ${unit}` : `Request any available ${unit}`;
  const title = P.waitlist ? 'Join the waiting list' : P.seat ? esc(seatLabel(P.seat)) : `Any available ${unit}`;
  const explain = P.waitlist
    ? `Every ${zoneName} for this match is already requested. Your request goes on the waiting list: AFC reviews it in priority order and allocates you a ${unit} if one frees up.`
    : P.seat ? '' : `You do not choose a ${unit}: AFC allocates one when approving your request.`;
  return `<div class="pick-sheet" role="dialog" aria-modal="true" aria-labelledby="pick-sheet-title">
      <button type="button" class="pick-sheet-x" id="pick-sheet-close" aria-label="Close">${ICONS.close}</button>
      <div class="stub-kicker">${kicker}</div>
      <h2 class="pick-sheet-title" id="pick-sheet-title">${title}</h2>
      <div class="pick-sheet-match">${esc(teamsOf(m))} · ${esc(matchWhen(m.kickoffAt || m.date))}</div>
      ${explain ? `<p class="pick-sheet-explain${P.waitlist ? ' is-wait' : ''}">${explain}</p>` : ''}
      ${hubNoteHtml('note.tickets')}
      <label class="pick-sheet-label" for="pick-notes">Note for AFC <small>(optional)</small></label>
      <textarea class="textarea" id="pick-notes" maxlength="500" rows="2" placeholder="e.g. covering both teams, need a power socket">${esc(P.notes || '')}</textarea>
      <div class="pick-sheet-actions">
        <button type="button" class="btn btn-primary" id="pick-send">${ICONS.check}<span>${P.waitlist ? 'Join the waiting list' : tHtml('tickets.request')}</span></button>
        <button type="button" class="btn btn-ghost" id="pick-cancel">${P.seat ? `Choose another ${unit}` : 'Cancel'}</button>
      </div>
    </div>`;
}

function closePickSheet() {
  const ov = document.getElementById('pick-sheet');
  if (!ov) return;
  document.removeEventListener('keydown', ov._onKey, true);
  window.removeEventListener('hashchange', ov._onNav);
  ov.remove();
}

function openPickSheet(S) {
  closePickSheet();
  const P = hubState.pick;
  const ov = document.createElement('div');
  ov.id = 'pick-sheet';
  ov.className = 'pick-overlay';
  ov.innerHTML = pickSheetHtml(S);
  document.body.appendChild(ov);

  // Close = drop the choice and go back to the map as it was.
  const dismiss = () => {
    const n = document.getElementById('pick-notes');
    if (n) P.notes = n.value;
    closePickSheet();
    if (P.direct) { if (hubState.pick === P) hubState.pick = null; return; }
    if (hubState.pick && P.seat) { P.seat = ''; renderSeatPickerKeepScroll(); }
  };
  ov._onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); dismiss(); } };
  ov._onNav = () => closePickSheet();
  document.addEventListener('keydown', ov._onKey, true);
  window.addEventListener('hashchange', ov._onNav);
  ov.addEventListener('click', (e) => { if (e.target === ov) dismiss(); });
  document.getElementById('pick-sheet-close').addEventListener('click', dismiss);
  document.getElementById('pick-cancel').addEventListener('click', dismiss);
  document.getElementById('pick-send').addEventListener('click', () => sendTicketRequest(S));
  document.getElementById('pick-send').focus({ preventScroll: true });
}

const TM_ZOOM_MIN = 0.2;
const TM_ZOOM_MAX = 2;

/**
 * Set the tribune map's zoom in place (no repaint), keeping the point at
 * (fx, fy), in px from the map frame's top-left, where it is on screen.
 * CSS zoom scales the canvas's layout, so a content point at u (zoom-1 px)
 * sits at u × zoom in the scroller.
 */
function setTribuneZoom(z, fx = 0, fy = 0) {
  const P = hubState.pick;
  const sc = document.getElementById('tm-scroll');
  const canvas = sc && sc.querySelector('.tm-canvas');
  if (!P || !canvas) return;
  const from = P.zoom || 1;
  const to = Math.min(TM_ZOOM_MAX, Math.max(TM_ZOOM_MIN, Math.round(z * 100) / 100));
  if (to === from) return;
  const ux = (sc.scrollLeft + fx) / from;
  const uy = (sc.scrollTop + fy) / from;
  P.zoom = to;
  canvas.style.zoom = String(to);
  sc.scrollLeft = ux * to - fx;
  sc.scrollTop = uy * to - fy;
}

/**
 * The tribune map's gestures (spec §3.4.4):
 *   one finger   pans — the scroller's own touch scrolling, left alone;
 *   two fingers  pinch-zoom around the point between them, and pan with it;
 *   trackpad     pinch (ctrl + wheel) zooms around the cursor;
 *   mouse        drag on the map pans it.
 * Touch events rather than pointer events: once one finger has started a
 * native scroll the browser cancels its pointer, and iOS Safari only reports
 * a two-finger pinch reliably as touches.
 */
function wireTribuneGestures() {
  const sc = document.getElementById('tm-scroll');
  if (!sc) return;
  const P = hubState.pick;
  const rel = (x, y) => { const r = sc.getBoundingClientRect(); return [x - r.left, y - r.top]; };
  let pinch = null;

  const pinchState = (t) => {
    const [a, b] = [t[0], t[1]];
    const [mx, my] = rel((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    return { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, mx, my };
  };
  sc.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) { pinch = { ...pinchState(e.touches), zoom: P.zoom || 1 }; e.preventDefault(); }
  }, { passive: false });
  sc.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault(); // no native scroll or page zoom while two fingers are down
    const now = pinchState(e.touches);
    // Pan with the fingers' midpoint, then zoom around where it is now.
    sc.scrollLeft -= now.mx - pinch.mx;
    sc.scrollTop -= now.my - pinch.my;
    setTribuneZoom(pinch.zoom * (now.dist / pinch.dist), now.mx, now.my);
    pinch.mx = now.mx;
    pinch.my = now.my;
  }, { passive: false });
  const endPinch = (e) => {
    if (pinch && e.touches.length < 2) { pinch = null; P.gestureEndedAt = Date.now(); }
  };
  sc.addEventListener('touchend', endPinch);
  sc.addEventListener('touchcancel', endPinch);
  // iOS Safari's own page-zoom gesture, which ignores user-scalable=no.
  ['gesturestart', 'gesturechange'].forEach((t) => sc.addEventListener(t, (e) => e.preventDefault()));

  sc.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return; // plain wheel scrolls as usual
    e.preventDefault();
    const [fx, fy] = rel(e.clientX, e.clientY);
    setTribuneZoom((P.zoom || 1) * Math.exp(-e.deltaY * 0.01), fx, fy);
  }, { passive: false });

  let drag = null;
  sc.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, left: sc.scrollLeft, top: sc.scrollTop, moved: false };
  });
  sc.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId == null) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return; // still a click
    if (!drag.moved) {
      drag.moved = true;
      sc.classList.add('is-dragging');
      // Capture only once it is a drag, so a plain click still reaches its seat.
      try { sc.setPointerCapture(e.pointerId); } catch (x) { /* pointer already gone */ }
    }
    sc.scrollLeft = drag.left - dx;
    sc.scrollTop = drag.top - dy;
  });
  const endDrag = () => {
    if (!drag) return;
    if (drag.moved) P.gestureEndedAt = Date.now();
    sc.classList.remove('is-dragging');
    drag = null;
  };
  sc.addEventListener('pointerup', endDrag);
  sc.addEventListener('pointercancel', endDrag);
  sc.addEventListener('lostpointercapture', endDrag);
}

function wireSeatPicker(S) {
  const P = hubState.pick;
  const body = document.getElementById('pick-body');
  body.addEventListener('click', (e) => {
    const seat = e.target.closest('[data-seat]');
    // A finger lifted at the end of a pinch or a mouse drag is not a tap.
    if (seat && Date.now() - (P.gestureEndedAt || 0) < 350) return;
    if (seat) {
      P.seat = seat.dataset.seat;
      renderSeatPickerKeepScroll();
      openPickSheet(S);
      return;
    }
    const pz = e.target.closest('[data-pzone]');
    if (pz) { P.photoZone = pz.dataset.pzone; renderSeatPicker(); return; }
    if (e.target.closest('[data-dismiss-notice]')) { P.noticeDismissed = true; renderSeatPickerKeepScroll(); return; }
    const chip = e.target.closest('[data-bay]');
    if (chip) { jumpToBay(chip.dataset.bay); return; }
    const z = e.target.closest('[data-zoom]');
    if (z) {
      const sc = document.getElementById('tm-scroll');
      if (z.dataset.zoom === 'fit') { setTribuneZoom(tribuneFitZoom(S)); sc.scrollTo(0, 0); return; }
      // The buttons zoom around the middle of what is on screen.
      setTribuneZoom((P.zoom || 1) * (Number(z.dataset.zoom) > 0 ? 1.25 : 0.8), sc.clientWidth / 2, sc.clientHeight / 2);
    }
  });
  wireTribuneGestures();
  document.getElementById('pick-any').addEventListener('click', () => { P.seat = ''; openPickSheet(S); });
}

/** Repaint after a choice without losing the map's scroll position. */
function renderSeatPickerKeepScroll() {
  const sc = document.getElementById('tm-scroll');
  const pos = sc ? [sc.scrollLeft, sc.scrollTop] : null;
  const y = window.scrollY;
  renderSeatPicker();
  const sc2 = document.getElementById('tm-scroll');
  if (sc2 && pos) { sc2.scrollLeft = pos[0]; sc2.scrollTop = pos[1]; }
  window.scrollTo(0, y);
}

async function sendTicketRequest(S) {
  const P = hubState.pick;
  const btn = document.getElementById('pick-send');
  const notes = (document.getElementById('pick-notes').value || '').trim();
  btn.disabled = true;
  try {
    const res = await API.cpost('/me/tickets/' + encodeURIComponent(P.matchId) + '/request', { seatCode: P.seat, notes });
    closePickSheet();
    const waitlisted = res && res.request && res.request.status === 'Waitlisted';
    toast(waitlisted
      ? 'Every seat is already requested, so you are on the waiting list. You will see any change here.'
      : 'Request sent to AFC. You will see the decision here.', 'success');
    hubState.pick = null;
    delete hubState.seats[S.matchId];
    await loadHubTickets();
    scrollViewTop(true);
  } catch (e) {
    btn.disabled = false;
    if (e && e.code === 'SEAT_TAKEN' && !P.direct) {
      // Someone got there first: reload the map so it shows the truth.
      P.notes = notes;
      closePickSheet();
      toast(e.message, 'error');
      try { hubState.seats[P.matchId] = await API.cget('/me/tickets/' + encodeURIComponent(P.matchId) + '/seats'); } catch (x) { /* keep */ }
      P.seat = '';
      renderSeatPickerKeepScroll();
      return;
    }
    hubErr(e);
    if (e && ['ALREADY_REQUESTED', 'ALREADY_HOLDS_TICKET', 'REQUESTS_CLOSED', 'CATEGORY_CLOSED'].includes(e.code)) {
      closePickSheet();
      hubState.pick = null;
      await loadHubTickets();
    }
  }
}

/* =============================================================================
   Parking permits (stadium VAPP) — requests go to the MEO Desk Portal's queue
   (src/meo-vapps.js); AFC decides them in the Central Dashboard
   ========================================================================== */

const VAPP_BADGE = {
  Pending: ['badge-amber', 'Waiting for AFC'],
  Approved: ['badge-green', 'Approved'],
  Rejected: ['badge-red', 'Not approved'],
  Collected: ['badge-gray', 'Collected'],
};

async function loadHubParking() {
  try {
    hubState.parking = await API.cget('/me/parking');
  } catch (e) { hubErr(e); if (hubBody()) hubBody().innerHTML = ''; return; }
  renderHubParking();
}

function parkingWindowText(w) {
  if (!w) return '';
  if (w.state === 'open') return `Requests close ${matchWhen(w.closesAt)}`;
  if (w.state === 'upcoming') return `Requests open ${matchWhen(w.opensAt)}`;
  return 'Requests closed';
}

function renderHubParking() {
  const el = hubBody();
  if (!el) return;
  const P = hubState.parking || {};
  let html = `<div class="mcards-head"><h2 class="hub-h">${tHtml('me.vapps')}</h2></div>
    <p class="hub-lede">Ask for a stadium parking permit for a match. AFC reviews every request; once approved, collect the permit at the Media Desk.</p>`;
  if (P.eligible && P.connected !== false) html += parkingRuleHtml(P.ticketZone);

  if (P.connected === false) { el.innerHTML = html + emptyHtml('Parking requests are not available right now.'); return; }

  const rows = P.matches || [];
  const canAsk = P.enabled;
  // Permits the desk issued that no request of this client points at
  // (e.g. a permit handed out over the counter) still count as bookings.
  const refs = new Set(rows.map((m) => m.request && m.request.permitRef).filter(Boolean));
  const loosePermits = (P.permits || []).filter((p) => !p.permitRef || !refs.has(p.permitRef));

  const g = { approved: [], submitted: [], open: [], soon: [], closed: [] };
  if (P.eligible) {
    for (const m of rows) {
      const r = m.request;
      const st = m.window && m.window.state;
      if (r && (r.status === 'Approved' || r.status === 'Collected')) g.approved.push(m);
      else if (r) g.submitted.push(m);
      else if (canAsk && st === 'open') g.open.push(m);
      else if (canAsk && st === 'upcoming') g.soon.push(m);
      else g.closed.push(m);
    }
    g.submitted.sort((a, b) => (a.request.status === 'Rejected') - (b.request.status === 'Rejected'));
  }
  const filter = hubState.pkFilter || 'all';
  html += bkSegHtml('pk', {
    all: rows.length + loosePermits.length,
    open: g.open.length + g.soon.length,
    submitted: g.submitted.length,
    approved: g.approved.length + loosePermits.length,
  }, filter);

  const sections = [];
  if (filter === 'all' || filter === 'approved') {
    const items = [...g.approved, ...loosePermits];
    sections.push(bkSectionHtml('Your permits', items,
      `<div class="stubs">${g.approved.map(parkingStubHtml).join('')}${loosePermits.map(loosePermitHtml).join('')}</div>`,
      filter === 'approved' ? 'No approved permits yet. Permits AFC approves for you appear here.' : ''));
  }
  if (!P.eligible) {
    el.innerHTML = html + sections.join('') + emptyHtml('Parking permits for your category are arranged by the broadcast desk.');
    wireBkSeg(el, 'pkFilter', renderHubParking);
    return;
  }
  if (filter === 'all' || filter === 'submitted') {
    sections.push(bkSectionHtml('Your requests', g.submitted, `<div class="stubs">${g.submitted.map(parkingStubHtml).join('')}</div>`,
      filter === 'submitted' ? 'No requests waiting. Requests you send show here until AFC decides them.' : ''));
  }
  if (filter === 'all' || filter === 'open') {
    sections.push(bkSectionHtml('Open for requests', g.open, `<div class="mcards">${g.open.map(parkingCardHtml).join('')}</div>`,
      filter === 'open' && !g.soon.length ? (canAsk ? 'No match is taking parking requests right now.' : 'Parking requests are closed at the moment.') : ''));
    sections.push(bkSectionHtml('Opening soon', g.soon, bkRowsHtml(g.soon.map(parkingRowInfo)), ''));
  }
  if (filter === 'all' && g.closed.length) {
    sections.push(`<details class="bk-closed"><summary>Closed for requests <span class="bk-count">${g.closed.length}</span></summary>
      ${bkRowsHtml(g.closed.map(parkingRowInfo))}</details>`);
  }
  const body = sections.filter(Boolean).join('');
  html += body || emptyHtml(canAsk ? 'No matches are taking parking requests yet.' : 'Parking requests are closed at the moment.');
  el.innerHTML = html;
  wireBkSeg(el, 'pkFilter', renderHubParking);
  el.querySelectorAll('[data-vapp-for]').forEach((b) => b.addEventListener('click', () => openVappForm(b.dataset.vappFor)));
  el.querySelectorAll('[data-cancel-vapp]').forEach((b) => b.addEventListener('click', () => cancelVapp(b.dataset.cancelVapp)));
  el.querySelectorAll('[data-goto-tickets]').forEach((b) => b.addEventListener('click', () => {
    HubNav.section = 'tickets';
    renderMe();
    scrollViewTop(true);
  }));
}

/** The dependency, said once at the top of the Parking tab. */
function parkingRuleHtml(zone) {
  const seat = zone === 'PPP' ? 'pitch photo position' : 'Media Tribune seat';
  return `<div class="park-rule" role="note">
    <span class="park-rule-ico">${ICONS.ticket}</span>
    <div><strong>Parking goes with your ${esc(seat)}</strong>
      <span>You can ask for a permit only for a match where you have requested a ${esc(seat)}. AFC approves parking only after your seat is approved; if the seat is not approved, the parking request is rejected too.</span></div>
  </div>`;
}

/** "M113 ZZ TEST M v ZZ TEST B" → { kicker: 'Match 113', title: 'ZZ TEST M vs ZZ TEST B' }. */
function parkingTitle(m) {
  const label = String(m.label || m.id);
  const hit = label.match(/^M(\d+)\s+(.+)$/);
  const title = (hit ? hit[2] : label).replace(/\s+v\s+/i, ' vs ');
  return { kicker: hit ? `Match ${Number(hit[1])}` : '', title };
}

function parkingWhere(m) {
  return [venueShort(m.venue), m.kickoffAt ? matchWhen(m.kickoffAt) : ''].filter(Boolean).join(' · ');
}

function parkingRowInfo(m) {
  const t = parkingTitle(m);
  return { kicker: t.kicker, title: t.title, sub: parkingWhere(m), note: parkingWindowText(m.window) + (m.window && m.window.state === 'upcoming' && m.window.opensAt ? ` · ${relTime(m.window.opensAt)}` : ''), tone: m.window && m.window.state === 'upcoming' ? 'soon' : 'closed' };
}

/** An open match: request a permit, with the form opening in place. */
function parkingCardHtml(m) {
  const t = parkingTitle(m);
  const w = m.window || {};
  const urgent = w.closesAt && withinMs(w.closesAt, 6 * 3600e3);
  return `<article class="mcard is-open">
    <header class="mcard-head">
      <span class="mcard-kicker">${esc(t.kicker || 'Match')}</span>
      <span class="mpill mpill-open">Open</span>
    </header>
    <h3 class="mcard-title">${esc(t.title)}</h3>
    <p class="mcard-meta">${esc(parkingWhere(m))}</p>
    ${linkedTicketHtml(m.ticket)}
    <footer class="mcard-foot">
      <span class="mcard-note${urgent ? ' is-urgent' : ''}">${urgent ? ICONS.clock : ''}${esc(w.closesAt ? `Requests close ${matchWhen(w.closesAt)} · ${relTime(w.closesAt)}` : 'Requests open')}</span>
      ${parkingCta(m)}
    </footer>
    <div class="row-full" id="hub-vapp-${esc(m.id)}"></div>
  </article>`;
}

function parkingSteps(r, ticket) {
  const sent = { label: 'Requested', sub: r.submittedAt ? matchWhen(isoOf(r.submittedAt)) : '', state: 'done' };
  const tk = ticket || { status: 'none', zone: 'MT' };
  const short = tk.zone === 'PPP' ? 'Photo position' : 'Media Tribune';
  const final = r.status === 'Approved' || r.status === 'Collected';
  // The ticket step: approved before parking can be, so a decided permit shows it done.
  const tStep = final || tk.status === 'approved' ? { label: `${short} approved`, state: 'done' }
    : tk.status === 'declined' ? { label: `${short} not approved`, state: 'fail' }
      : { label: `${short} in review`, sub: 'Decided first', state: r.status === 'Rejected' ? 'todo' : 'now' };
  if (r.status === 'Collected') return [sent, tStep, { label: 'Parking approved', state: 'done' }, { label: 'Permit collected', state: 'done' }];
  if (r.status === 'Approved') return [sent, tStep, { label: 'Parking approved', sub: r.decidedAt ? matchWhen(isoOf(r.decidedAt)) : '', state: 'done' }, { label: 'Collect at Media Desk', state: 'now' }];
  if (r.status === 'Rejected') return [sent, tStep, { label: 'Not approved', state: 'fail' }, { label: 'Collect at Media Desk', state: 'todo' }];
  return [sent, tStep, { label: 'Parking decision', state: tk.status === 'approved' ? 'now' : 'todo' }, { label: 'Collect at Media Desk', state: 'todo' }];
}

/** The Media Tribune / photo position ticket this permit depends on, as one line. */
function linkedTicketHtml(t) {
  if (!t) return '';
  const name = t.zone === 'PPP' ? 'pitch photo position' : 'Media Tribune seat';
  const map = {
    approved: ['ok', ICONS.check, `Your ${name} for this match is confirmed.`],
    pending: ['wait', ICONS.clock, `Your ${name} request is in review. AFC decides parking after it.`],
    declined: ['no', ICONS.close, `Your ${name} request was not approved, so parking cannot be issued for this match.`],
    none: ['need', ICONS.info, `Parking goes with a ${name}. Request your seat for this match first.`],
  };
  const [tone, icon, text] = map[t.status] || map.none;
  return `<p class="link-tk link-tk-${tone}">${icon}<span>${esc(text)}</span></p>`;
}

/** The open card's button: ask for a ticket first when there is none to go with. */
function parkingCta(m) {
  const t = m.ticket || { status: 'none' };
  if (t.status === 'declined') return '';
  if (t.status === 'none') {
    return `<button type="button" class="btn btn-ghost btn-sm" data-goto-tickets>${ICONS.ticket}<span>${t.zone === 'PPP' ? 'Request a photo position' : 'Request a Media Tribune seat'}</span></button>`;
  }
  return `<button type="button" class="btn btn-primary btn-sm" data-vapp-for="${esc(m.id)}">${ICONS.car}<span>Request permit</span></button>`;
}

/** A request or approved permit for one match, as a ticket stub. */
function parkingStubHtml(m) {
  const r = m.request;
  const t = parkingTitle(m);
  const [cls, label] = VAPP_BADGE[r.status] || ['badge-gray', r.status];
  const final = r.status === 'Approved' || r.status === 'Collected';
  const ref = r.permitRef || '';
  let note;
  if (r.status === 'Approved') note = 'Collect the permit at the Media Desk and display it on your dashboard.';
  else if (r.status === 'Collected') note = 'Display the permit on your dashboard at the stadium car park.';
  else if (r.status === 'Rejected') note = r.decisionNote ? `Reason: ${r.decisionNote}` : 'The Media Desk can help on matchday.';
  else if (m.ticket && m.ticket.status === 'declined') note = `Your ${m.ticket.zone === 'PPP' ? 'pitch photo position' : 'Media Tribune'} request was not approved, so this parking request will be rejected.`;
  else if (m.ticket && m.ticket.status !== 'approved') note = `AFC decides parking once your ${m.ticket.zone === 'PPP' ? 'pitch photo position' : 'Media Tribune'} request is approved.`;
  else note = 'AFC reviews every request before the window closes.';
  const countdown = final && m.kickoffAt && Date.parse(m.kickoffAt) > Date.now()
    ? `<span class="bk-when${withinMs(m.kickoffAt, 24 * 3600e3) ? ' is-soon' : ''}">${ICONS.clock}Kick-off ${esc(relTime(m.kickoffAt))}</span>` : '';
  return `<article class="stub stub-seat stub-park ${final ? 'is-final' : ''}${r.status === 'Rejected' ? ' is-declined' : ''}">
    <header class="stub-head">
      <div>
        <div class="stub-kicker">${esc([t.kicker, 'Stadium parking'].filter(Boolean).join(' · '))}</div>
        <div class="stub-title">${esc(t.title)}</div>
        <div class="stub-when">${esc(parkingWhere(m))}</div>
        ${countdown}
      </div>
      <span class="badge ${cls}">${final ? ICONS.check : '<span class="dot"></span>'}${esc(label)}</span>
    </header>
    ${bkStepsHtml(parkingSteps(r, m.ticket))}
    <div class="stub-perf" aria-hidden="true"></div>
    <div class="stub-seatline">
      <div class="stub-seat-code ${final ? '' : 'is-wish'} is-park" aria-hidden="true">${ICONS.car}</div>
      <div class="stub-seat-note">
        ${ref ? `<strong>Permit <span class="mono">${esc(ref)}</span></strong>` : ''}
        ${r.plateNumber ? `<span>Vehicle <span class="mono">${esc(r.plateNumber)}</span></span>` : ''}
        <span>${esc(note)}</span>
      </div>
    </div>
    ${r.status === 'Pending' ? `<footer class="stub-actions"><button type="button" class="btn btn-ghost btn-sm" data-cancel-vapp="${esc(m.id)}">${ICONS.close}<span>Withdraw request</span></button></footer>` : ''}
  </article>`;
}

/** A permit the desk issued without a matching request here. */
function loosePermitHtml(p) {
  const done = p.status === 'Collected';
  return `<article class="stub stub-seat stub-park is-final">
    <header class="stub-head">
      <div>
        <div class="stub-kicker">Stadium parking permit</div>
        <div class="stub-title">${esc(p.matches && p.matches.length ? p.matches.join(', ') : 'All matches')}</div>
        <div class="stub-when">${esc(venueShort(p.venue))}</div>
      </div>
      <span class="badge ${done ? 'badge-gray' : 'badge-green'}">${ICONS.check}${esc(done ? 'Collected' : 'Ready at the desk')}</span>
    </header>
    <div class="stub-perf" aria-hidden="true"></div>
    <div class="stub-seatline">
      <div class="stub-seat-code is-park" aria-hidden="true">${ICONS.car}</div>
      <div class="stub-seat-note">
        <strong>Permit <span class="mono">${esc(p.permitRef || '—')}</span></strong>
        ${p.plateNumber ? `<span>Vehicle <span class="mono">${esc(p.plateNumber)}</span></span>` : ''}
        <span>${esc(done ? 'Display the permit on your dashboard at the stadium car park.' : 'Collect the permit at the Media Desk.')}</span>
      </div>
    </div>
  </article>`;
}

function openVappForm(matchId) {
  const host = document.getElementById('hub-vapp-' + matchId);
  if (!host) return;
  if (host.innerHTML) { host.innerHTML = ''; return; }
  const P = hubState.parking || {};
  const f = P.fields || {};
  const id = esc(matchId);
  const hint = (mode) => (mode === 'required' ? '' : ' <span class="hint">(optional)</span>');
  host.innerHTML = `<div class="panel">
    ${f.phone === 'hidden' ? '' : `<div class="field"><label for="vapp-phone-${id}">Phone${hint(f.phone)}</label>
      <input class="input" id="vapp-phone-${id}" type="tel" autocomplete="tel" value="${esc(P.phone || '')}" placeholder="+966 …"></div>`}
    ${f.plate === 'hidden' ? '' : `<div class="field"><label for="vapp-plate-${id}">Vehicle plate${hint(f.plate)}</label>
      <input class="input mono" id="vapp-plate-${id}" maxlength="20" placeholder="Plate number"></div>`}
    <p class="link-tk link-tk-wait">${ICONS.info}<span>This permit depends on your ${(P.ticketZone === 'PPP') ? 'pitch photo position' : 'Media Tribune seat'} for the same match. If AFC does not approve the seat, this parking request is rejected too.</span></p>
    ${hubNoteHtml('note.parking')}
    <div class="editor-actions">
      <button type="button" class="btn btn-ghost btn-sm" data-vapp-cancel>Cancel</button>
      <button type="button" class="btn btn-primary btn-sm" data-vapp-send>${ICONS.check}<span>Send request</span></button>
    </div>
  </div>`;
  host.querySelector('[data-vapp-cancel]').addEventListener('click', () => { host.innerHTML = ''; });
  host.querySelector('[data-vapp-send]').addEventListener('click', () => submitVapp(matchId, host));
}

async function submitVapp(matchId, host) {
  const btn = host.querySelector('[data-vapp-send]');
  const val = (id) => { const i = document.getElementById(id + matchId); return i ? i.value.trim() : ''; };
  const body = { phone: val('vapp-phone-'), plateNumber: val('vapp-plate-') };
  if (btn) btn.disabled = true;
  try {
    await API.cpost('/me/parking/' + encodeURIComponent(matchId) + '/request', body);
    toast('Request sent. AFC will review it.', 'success');
    await loadHubParking();
  } catch (e) {
    if (btn) btn.disabled = false;
    hubErr(e);
  }
}

async function cancelVapp(matchId) {
  if (!(await askConfirm({ title: 'Withdraw this parking permit request?', body: 'You can send a new one while requests are open.', confirmLabel: 'Withdraw request', cancelLabel: 'Keep it' }))) return;
  try {
    await API.cdel('/me/parking/' + encodeURIComponent(matchId) + '/request');
    toast('Request withdrawn.', 'success');
    await loadHubParking();
  } catch (e) { hubErr(e); }
}

/* =============================================================================
   Profile — the MEO Desk Portal record, read-only
   ========================================================================== */

// The client cannot change anything here. The MEO Desk Portal profile is the
// record; the Hub re-reads it within a minute of any change, and only a Media
// Operations Desk or the VMM corrects it.

async function loadHubProfile() {
  if (hubState.profile) renderHubProfile();
  try {
    const [prof, summary] = await Promise.all([
      API.cget('/me/profile'),
      API.cget('/me/summary').catch(() => null),
    ]);
    hubState.profile = prof.profile;
    hubState.summary = summary;
    ClientAuth.setProfile(prof.profile);
  } catch (e) { hubErr(e); if (hubBody()) hubBody().innerHTML = ''; return; }
  renderHubProfile();
}

function profileFactHtml(icon, label, value, { mono = false, aside = '', tone = '' } = {}) {
  return `<li class="rec-row${tone ? ' rec-' + tone : ''}">
    <span class="rec-icon" aria-hidden="true">${icon}</span>
    <span class="rec-main"><span class="rec-k">${esc(label)}</span><span class="rec-v${mono ? ' mono' : ''}">${esc(value || '—')}</span></span>
    ${aside ? `<span class="rec-aside">${aside}</span>` : ''}
  </li>`;
}

// The three activity cards: what each counts, and where its "open" link goes.
function entitlementCards(s) {
  const m = (s && s.meals) || { available: false };
  const t = (s && s.tickets) || { available: false };
  const k = (s && s.parking) || { available: false };
  return [
    {
      id: 'meals', section: 'meals', icon: ICONS.utensils, title: 'Meal vouchers', tone: 'amber', data: m,
      done: m.used, total: m.total, sub: m.available ? `${m.total} issued · ${m.used} used` : '',
      stats: [['QR issued', m.qrIssued], ['QR used', m.qrRedeemed], ['Paper', m.paper]],
      badge: m.available ? `${Math.max(0, (m.qrIssued || 0) - (m.qrRedeemed || 0))} QR not used` : '',
      note: 'QR vouchers from My Hub and paper vouchers from the Media Desk share one limit per meal.',
      open: 'Open Meals',
    },
    {
      id: 'tickets', section: 'tickets', icon: ICONS.ticket, title: 'Match tickets', tone: 'green', data: t,
      done: t.approved, total: t.requested, sub: t.available ? `${t.requested} asked · ${t.approved} approved` : '',
      stats: [['Pending', t.pending], ['Approved', t.approved], ['Collected', t.collected]],
      badge: t.available ? `${t.pending || 0} pending` : '',
      note: 'AFC decides each request. Approved tickets are printed and handed over at the Media Desk.',
      open: 'Open Tickets',
    },
    {
      id: 'parking', section: 'parking', icon: ICONS.car, title: 'Stadium parking', tone: 'indigo', data: k,
      done: k.collected, total: k.approved, sub: k.available ? `${k.approved} approved · ${k.collected} collected` : '',
      stats: [['Pending', k.pending], ['Approved', k.approved], ['Collected', k.collected]],
      badge: k.available ? `${Math.max(0, (k.approved || 0) - (k.collected || 0))} to collect` : '',
      note: 'Approved parking permits are collected at the Media Desk.',
      open: 'Open Parking',
    },
  ];
}

function entitlementCardHtml(c, active) {
  const ok = c.data && c.data.available;
  const total = ok ? Number(c.total) || 0 : 0;
  const done = ok ? Number(c.done) || 0 : 0;
  const pct = total ? Math.round((done / total) * 100) : 0;
  return `<button type="button" class="ent ent-${c.tone}${active ? ' active' : ''}" data-ent="${c.id}" aria-pressed="${active}">
    <span class="ent-top"><span class="ent-icon">${c.icon}</span>${ok && total ? `<span class="ent-pct">${pct}%</span>` : ''}</span>
    <span class="ent-num">${ok ? `${done}<small> / ${total}</small>` : '—'}</span>
    <span class="ent-title">${esc(c.title)}</span>
    <span class="ent-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
    <span class="ent-sub">${ok ? esc(c.sub) : 'Not available right now'}</span>
  </button>`;
}

function entitlementDetailHtml(c) {
  const ok = c.data && c.data.available;
  if (!ok) return `<div class="ent-detail"><p class="ent-note">${esc(c.title)} come from the MEO Desk Portal, which cannot be reached right now.</p></div>`;
  return `<div class="ent-detail">
    <div class="ent-detail-h"><strong>${esc(c.title)}</strong>${c.badge ? `<span class="ent-badge ent-${c.tone}">${esc(c.badge)}</span>` : ''}</div>
    <div class="ent-stats">${c.stats.map(([k, v]) => `<div><b>${Number(v) || 0}</b><small>${esc(k)}</small></div>`).join('')}</div>
    <div class="ent-foot"><p class="ent-note">${esc(c.note)}</p>
      <button type="button" class="link-btn ent-open" data-ent-open="${c.section}">${esc(c.open)} ${ICONS.arrow}</button></div>
  </div>`;
}

function renderHubProfile() {
  const el = hubBody();
  if (!el) return;
  const p = hubState.profile;
  if (!p) { el.innerHTML = emptyHtml('Your accreditation record could not be loaded.'); return; }

  const cards = entitlementCards(hubState.summary);
  const sel = cards.find((c) => c.id === hubState.entSel) || cards[0];
  const code = roleCode(p.category);
  const lockers = (p.lockers || []).map((l) => (l.venue ? `${l.code} (${l.venue})` : l.code)).join(', ');

  const rows = [
    profileFactHtml(ICONS.briefcase, 'Position', p.position || CATEGORY_NAMES[code] || ''),
    profileFactHtml(ICONS.badge, 'Media category', CATEGORY_NAMES[code] ? `${code} · ${CATEGORY_NAMES[code]}` : (p.category || ''),
      { aside: code ? `<span class="rec-code">${esc(code)}</span>` : '' }),
    profileFactHtml(ICONS.mail, 'Email', p.email),
    p.phone ? profileFactHtml(ICONS.phone, 'Phone', p.phone, { mono: true }) : '',
    profileFactHtml(ICONS.key, p.lockers && p.lockers.length > 1 ? 'Lockers' : 'Locker', lockers || 'Not assigned'),
    profileFactHtml(ICONS.gift, 'Welcome gift', p.giftCollected ? 'Collected' : 'Not collected yet'),
    canViewPhotoBib(p)
      ? profileFactHtml(ICONS.camera, 'Photo bib', p.photoBibNumber ? `${p.photoBibNumber}${p.photoBibVenue ? ` (${p.photoBibVenue})` : ''}` : 'Not issued yet', { mono: true })
      : '',
    profileFactHtml(ICONS.shield, 'Accreditation', 'Active', {
      tone: 'strong', aside: '<span class="rec-synced">Synced from MEO</span>',
    }),
  ].join('');

  el.innerHTML = `
    <div class="sec-h"><h2 class="hub-h">Activity</h2><span class="sec-hint">Tap a card for details</span></div>
    <div class="ent-grid">${cards.map((c) => entitlementCardHtml(c, c.id === sel.id)).join('')}</div>
    ${entitlementDetailHtml(sel)}
    <div class="sec-h"><h2 class="hub-h">Your record</h2></div>
    <ul class="rec">${rows}</ul>
    <p class="hub-help">${ICONS.info}<span>This is your MEO accreditation record. If anything is wrong, visit a Media Operations Desk or speak to your Venue Media Manager (VMM); changes they make show here automatically.</span></p>`;

  el.querySelectorAll('[data-ent]').forEach((b) => b.addEventListener('click', () => {
    hubState.entSel = b.dataset.ent;
    renderHubProfile();
  }));
  const open = el.querySelector('[data-ent-open]');
  if (open) open.addEventListener('click', () => {
    HubNav.section = open.dataset.entOpen;
    renderMe();
    scrollViewTop(true);
  });
}
