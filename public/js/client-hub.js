'use strict';

/* =============================================================================
   Client Hub — the "My Accreditation" tab of the Media Client app.
   -----------------------------------------------------------------------------
   Three things live here:

     • the accreditation profile, as the server is willing to show it;
     • correction requests, so a journalist can ask the desk to fix a field
       rather than queue at it;
     • match services — Media Tribune seats, Pitch Photo Positions and vehicle
       parking permits (VAPPs).

   Everything is behind a client session token (ClientAuth), which is issued by
   POST /api/auth/login against the email + accreditation pair. app.js renders
   this tab; the rest of the client app never needs a token.

   Two rules are mirrored from the server rather than trusted to it alone:

     1. The Photo Bib field is only RENDERED for a photographer. The server
        already redacts it to null for everyone else, so this is not what keeps
        it private — it stops the UI offering a field that cannot exist, and
        stops a correction request that would come back 403.
     2. A field with a PENDING correction cannot be submitted again. The store
        refuses a second one (uq_pending_correction_per_field), so without this
        the only feedback would be a 409.
   ========================================================================== */

const hubState = {
  section: 'profile',     // 'profile' | 'services'
  profile: null,
  corrections: [],
  matches: [],
  bookings: [],
  vapps: [],
  inventory: {},          // matchId -> spots, cached per match
  openMatchId: null,      // which match's inventory is expanded
  openForm: null,         // field name of the open correction form
};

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

// The fields a client may ask to have corrected, in the order they are shown.
// `photoOnly` fields are not rendered at all for a non-photographer.
const CORRECTABLE_FIELDS = [
  { field: 'full_name', label: 'Full name', value: (p) => p.fullName || '' },
  { field: 'organization', label: 'Organisation', value: (p) => p.organization || '' },
  { field: 'category', label: 'Category', value: (p) => p.category || '' },
  { field: 'locker_code', label: 'Locker code', value: (p) => (p.locker && p.locker.code) || '' },
  {
    field: 'gift_collected',
    label: 'Welcome gift collected',
    value: (p) => (p.giftCollected ? 'Yes' : 'No'),
    choices: [{ v: 'true', label: 'Yes — I collected it' }, { v: 'false', label: 'No — I have not' }],
  },
  { field: 'photo_bib_number', label: 'Photo bib number', value: (p) => p.photoBibNumber || '', photoOnly: true },
];

const CORRECTION_BADGE = { PENDING: 'badge-amber', APPROVED: 'badge-green', REJECTED: 'badge-red' };
const BOOKING_BADGE = { CONFIRMED: 'badge-green', CANCELLED: 'badge-gray' };
const VAPP_BADGE = { PENDING: 'badge-amber', APPROVED: 'badge-green', REJECTED: 'badge-red', CANCELLED: 'badge-gray' };

const INVENTORY_LABEL = {
  MEDIA_TRIBUNE: 'Media Tribune seat',
  PITCH_PHOTO_POSITION: 'Pitch photo position',
};

/** Fields the correction UI renders for this profile. */
function correctableFor(profile) {
  const photo = canViewPhotoBib(profile);
  return CORRECTABLE_FIELDS.filter((f) => !f.photoOnly || photo);
}

/** The pending correction for a field, if the client has one open. */
function pendingFor(field) {
  return (hubState.corrections || []).find((c) => c.fieldName === field && c.status === 'PENDING') || null;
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
    toast('Your session has expired — please sign in again.', 'error');
    renderMe();
    return;
  }
  toast((e && e.message) || 'Something went wrong.', 'error');
}

/* =============================================================================
   TAB 5 — My Accreditation
   ========================================================================== */

async function renderMe() {
  const head = pageHeadT('me.title', 'me.sub');
  if (!ClientAuth.signedIn()) { renderHubLogin(head); return; }

  view().innerHTML = head + hubSignedInBar() + hubSectionNav() + `<div id="hub-body">${loadingHtml()}</div>`;
  wireHubShell();
  if (hubState.section === 'services') await loadHubServices();
  else await loadHubProfile();
}

/* ---- sign in --------------------------------------------------------------- */

function renderHubLogin(head, errorMsg) {
  // Pre-fill from the Meals identity when there is one: the same person, the
  // same accreditation — there is no reason to make them type it twice.
  const auth = state.auth || {};
  const email = auth.email || localStorage.getItem(EMAIL_KEY) || '';
  const acr = auth.accreditationNumber || '';
  view().innerHTML = head + `
    <div class="card card-pad meals-login-card">
      <div class="meals-login-hint">${tHtml('me.login.sub')}</div>
      ${errorMsg ? errorHtml(errorMsg) : ''}
      <div class="field"><label for="hub-email">${tHtml('meals.email.label')}</label>
        <input class="input" id="hub-email" type="email" inputmode="email" autocomplete="email"
               value="${esc(email)}" placeholder="name@agency.com"></div>
      <div class="field"><label for="hub-acr">${tHtml('me.acr.label')}</label>
        <input class="input mono" id="hub-acr" autocomplete="off" spellcheck="false"
               value="${esc(acr)}" placeholder="ACR-000000"></div>
      <button class="btn btn-primary btn-block" id="hub-signin">${ICONS.lock}<span>${tHtml('me.signin')}</span></button>
      <div class="meals-login-hint" style="margin-top:12px">${ICONS.info}
        <span>Both must match your accreditation record. If they do not, the MMC/SMC Media Welcome desk can help.</span></div>
    </div>`;
  const submit = () => doHubLogin();
  document.getElementById('hub-signin').addEventListener('click', submit);
  ['hub-email', 'hub-acr'].forEach((id) => {
    document.getElementById(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
}

async function doHubLogin() {
  const btn = document.getElementById('hub-signin');
  const email = (document.getElementById('hub-email').value || '').trim().toLowerCase();
  const accreditationNumber = (document.getElementById('hub-acr').value || '').trim();
  if (!isEmailLike(email)) { toast('Please enter a valid email address.', 'error'); return; }
  if (!accreditationNumber) { toast('Please enter your accreditation number.', 'error'); return; }

  btn.disabled = true;
  try {
    const r = await API.post('/auth/login', { email, accreditationNumber });
    ClientAuth.set({
      token: r.token,
      expiresAt: r.expiresAt,
      accreditationNumber: r.accreditationNumber,
      profile: r.profile || null,
    });
    hubState.profile = r.profile || null;
    hubState.section = 'profile';
    toast('Signed in.', 'success');
    renderMe();
  } catch (e) {
    btn.disabled = false;
    // A failed pair is the expected case, not a fault: show the desk message
    // the spec mandates rather than a generic failure.
    renderHubLogin(pageHeadT('me.title', 'me.sub'), e.message);
  }
}

function hubSignOut() {
  // Revoke server-side too, so the token is dead even if it is still cached
  // somewhere; a failure there must not leave the device signed in.
  API.cpost('/auth/logout', {}).catch(() => {});
  ClientAuth.clear();
  hubState.profile = null;
  hubState.corrections = [];
  hubState.bookings = [];
  hubState.vapps = [];
  toast('Signed out.', 'success');
  renderMe();
}

/* ---- shell ----------------------------------------------------------------- */

function hubSignedInBar() {
  const p = hubState.profile || ClientAuth.profile() || {};
  const name = p.fullName || p.email || ClientAuth.acr();
  return `<div class="signed-in-bar">
    <span class="si-who">${ICONS.users}<span>${esc(name)}</span></span>
    <span class="si-acr mono">${esc(ClientAuth.acr())}</span>
    <button class="link-btn" id="hub-signout">${tHtml('me.signout')}</button>
  </div>`;
}

function hubSectionNav() {
  const tabs = [
    { id: 'profile', key: 'me.tab.profile', icon: ICONS.users },
    { id: 'services', key: 'me.tab.services', icon: ICONS.trophy },
  ];
  return `<div class="seg hub-seg" id="hub-seg">
    ${tabs.map((t) => `<button data-hub="${t.id}" class="${t.id === hubState.section ? 'active' : ''}">
      ${t.icon}<span>${tHtml(t.key)}</span></button>`).join('')}
  </div>`;
}

function wireHubShell() {
  const out = document.getElementById('hub-signout');
  if (out) out.addEventListener('click', hubSignOut);
  const seg = document.getElementById('hub-seg');
  if (seg) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-hub]');
      if (!b || b.dataset.hub === hubState.section) return;
      hubState.section = b.dataset.hub;
      hubState.openForm = null;
      renderMe();
    });
  }
}

const hubBody = () => document.getElementById('hub-body');

/* =============================================================================
   Profile + correction requests
   ========================================================================== */

async function loadHubProfile() {
  try {
    const [prof, corr] = await Promise.all([
      API.cget('/me/profile'),
      API.cget('/me/profile/corrections'),
    ]);
    hubState.profile = prof.profile;
    hubState.corrections = corr.corrections || [];
    ClientAuth.setProfile(prof.profile);
  } catch (e) { hubErr(e); if (hubBody()) hubBody().innerHTML = ''; return; }
  renderHubProfile();
}

function renderHubProfile() {
  const el = hubBody();
  if (!el) return;
  const p = hubState.profile;
  if (!p) { el.innerHTML = emptyHtml('Your accreditation record could not be loaded.'); return; }

  const photo = canViewPhotoBib(p);
  const rows = [
    { label: 'Accreditation', value: p.accreditationNumber, mono: true },
    { label: 'Email', value: p.email },
    { label: 'Full name', value: p.fullName },
    { label: 'Organisation', value: p.organization },
    { label: 'Category', value: p.category },
    { label: 'Priority tier', value: p.priorityTier == null ? '' : `Tier ${p.priorityTier}` },
    { label: 'Locker', value: p.locker ? p.locker.code : '' },
    { label: 'Welcome gift', value: p.giftCollected ? 'Collected' : 'Not collected yet' },
  ];
  // Only a photographer has a bib, so only a photographer is shown the field.
  // For anyone else the server sends null and this row does not exist.
  if (photo) rows.push({ label: 'Photo bib', value: p.photoBibNumber || 'Not issued yet', mono: true });

  let html = `<div class="card card-gold card-pad hub-profile">
    ${photo ? `<div class="hub-photo-chip">${ICONS.camera}<span>Photographer</span></div>` : ''}
    <dl class="kv">
      ${rows.map((r) => `<div class="kv-row">
        <dt>${esc(r.label)}</dt>
        <dd class="${r.mono ? 'mono' : ''}">${esc(r.value || '—')}</dd>
      </div>`).join('')}
    </dl>
  </div>`;

  html += `<div class="section-label">${tHtml('me.corrections')}</div>`;
  html += `<div class="card card-pad hub-fix">
    <p class="note">${ICONS.info}<span>Something wrong above? Ask the Media Welcome desk to correct it
      without queueing. One open request per field.</span></p>
    <div class="hub-fix-list">
      ${correctableFor(p).map((f) => hubFixRow(f, p)).join('')}
    </div>
    <div id="hub-fix-form"></div>
  </div>`;

  html += hubCorrectionsListHtml();
  el.innerHTML = html;

  el.querySelectorAll('[data-fix]').forEach((b) =>
    b.addEventListener('click', () => openCorrectionForm(b.dataset.fix)));
  if (hubState.openForm) renderCorrectionForm(hubState.openForm);
}

function hubFixRow(f, profile) {
  const pending = pendingFor(f.field);
  const current = f.value(profile);
  return `<div class="hub-fix-row">
    <div class="hub-fix-main">
      <div class="hub-fix-label">${esc(f.label)}</div>
      <div class="hub-fix-value">${esc(current || '—')}</div>
    </div>
    ${pending
      ? `<span class="badge badge-amber" title="Submitted ${esc(fmtDateTime(pending.createdAt))}">
           <span class="dot"></span>Pending review</span>`
      : `<button class="btn btn-ghost btn-sm" data-fix="${esc(f.field)}">${ICONS.edit}<span>Correct</span></button>`}
  </div>`;
}

function openCorrectionForm(field) {
  // Guard the click as well as the render: a stale button from before another
  // device filed a request would otherwise reach the server and 409.
  if (pendingFor(field)) {
    toast('There is already a request open for that field.', 'error');
    return;
  }
  hubState.openForm = field;
  renderCorrectionForm(field);
}

function renderCorrectionForm(field) {
  const host = document.getElementById('hub-fix-form');
  if (!host) return;
  const p = hubState.profile || {};
  const f = correctableFor(p).find((x) => x.field === field);
  if (!f) { host.innerHTML = ''; hubState.openForm = null; return; }

  const input = f.choices
    ? `<select class="select" id="fix-value">${f.choices.map((c) =>
        `<option value="${esc(c.v)}">${esc(c.label)}</option>`).join('')}</select>`
    : `<input class="input" id="fix-value" value="" placeholder="${esc(f.label)} — as it should read">`;

  host.innerHTML = `<div class="editor hub-fix-editor">
    <div class="hub-fix-editor-h">${ICONS.edit}<strong>${tText('me.requestFix')}</strong> · ${esc(f.label)}</div>
    <div class="field"><label>Currently</label>
      <input class="input" value="${esc(f.value(p) || '—')}" disabled></div>
    <div class="field"><label for="fix-value">Should be</label>${input}</div>
    <div class="field"><label for="fix-reason">Reason <span class="hint">— optional, helps the desk decide</span></label>
      <textarea class="textarea" id="fix-reason" placeholder="e.g. my agency name changed"></textarea></div>
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" id="fix-cancel">Cancel</button>
      <button class="btn btn-primary btn-sm" id="fix-send">${ICONS.check}<span>Send request</span></button>
    </div>
  </div>`;
  host.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('fix-cancel').addEventListener('click', () => {
    hubState.openForm = null;
    host.innerHTML = '';
  });
  document.getElementById('fix-send').addEventListener('click', () => submitCorrection(field));
  const v = document.getElementById('fix-value');
  if (v && v.focus) v.focus();
}

async function submitCorrection(field) {
  const btn = document.getElementById('fix-send');
  const requestedValue = (document.getElementById('fix-value').value || '').trim();
  const reason = (document.getElementById('fix-reason').value || '').trim();
  if (!requestedValue) { toast('Please enter the corrected value.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    await API.cpost('/me/profile/corrections', { fieldName: field, requestedValue, reason });
    hubState.openForm = null;
    toast('Request sent to the Media Welcome desk.', 'success');
    await loadHubProfile();
  } catch (e) {
    if (btn) btn.disabled = false;
    // Another device got there first; reloading shows the request that
    // already exists instead of letting them try again.
    if (e && e.code === 'CORRECTION_ALREADY_PENDING') {
      toast('A request for that field is already open.', 'error');
      hubState.openForm = null;
      await loadHubProfile();
      return;
    }
    hubErr(e);
  }
}

function hubCorrectionsListHtml() {
  const list = hubState.corrections || [];
  if (!list.length) return '';
  return `<div class="card hub-list">
    ${list.map((c) => {
      const badge = CORRECTION_BADGE[c.status] || 'badge-gray';
      return `<div class="hub-row">
        <div class="hub-row-main">
          <div class="hub-row-title">${esc(fieldLabel(c.fieldName))}</div>
          <div class="hub-row-sub">
            <span class="faint">${esc(c.currentValue || '—')}</span>
            ${ICONS.arrow}
            <strong>${esc(c.requestedValue || '—')}</strong>
          </div>
          <div class="hub-row-meta">${esc(relTime(c.createdAt))}${c.reviewNote ? ` · ${esc(c.reviewNote)}` : ''}</div>
        </div>
        <span class="badge ${badge}"><span class="dot"></span>${esc(c.status)}</span>
      </div>`;
    }).join('')}
  </div>`;
}

function fieldLabel(fieldName) {
  const f = CORRECTABLE_FIELDS.find((x) => x.field === fieldName);
  return f ? f.label : String(fieldName || '').replace(/_/g, ' ');
}

/* =============================================================================
   Match services — seats, photo positions and parking permits
   ========================================================================== */

async function loadHubServices() {
  try {
    const [matches, bookings, vapps] = await Promise.all([
      API.cget('/matches'),
      API.cget('/bookings'),
      API.cget('/vapps'),
    ]);
    hubState.matches = matches.matches || [];
    hubState.bookings = bookings.bookings || [];
    hubState.vapps = vapps.vapps || [];
  } catch (e) { hubErr(e); if (hubBody()) hubBody().innerHTML = ''; return; }
  renderHubServices();
}

function renderHubServices() {
  const el = hubBody();
  if (!el) return;

  let html = '';

  // What the client already holds comes first: on a matchday that is the thing
  // they open the app to check.
  const confirmed = hubState.bookings.filter((b) => b.status === 'CONFIRMED');
  html += `<div class="section-label">${tHtml('me.bookings')}</div>`;
  html += confirmed.length
    ? `<div class="card hub-list">${confirmed.map(bookingRowHtml).join('')}</div>`
    : emptyHtml('No seats or photo positions booked yet.');

  const liveVapps = hubState.vapps.filter((v) => v.status === 'PENDING' || v.status === 'APPROVED');
  html += `<div class="section-label">${tHtml('me.vapps')}</div>`;
  html += liveVapps.length
    ? `<div class="card hub-list">${liveVapps.map(vappRowHtml).join('')}</div>`
    : emptyHtml('No parking permits requested yet.');

  html += `<div class="section-label">Matches</div>`;
  if (!hubState.matches.length) {
    html += emptyHtml('No matches are open for booking yet.');
  } else {
    const byDate = {};
    for (const m of hubState.matches) (byDate[m.matchDate] = byDate[m.matchDate] || []).push(m);
    for (const date of Object.keys(byDate).sort()) {
      html += `<div class="day-group">${dayHeading(date)}<div class="card card-gold">`;
      for (const m of byDate[date]) html += matchRowHtml(m);
      html += '</div></div>';
    }
  }

  el.innerHTML = html;

  el.querySelectorAll('[data-cancel-booking]').forEach((b) =>
    b.addEventListener('click', () => cancelBooking(b.dataset.cancelBooking)));
  el.querySelectorAll('[data-cancel-vapp]').forEach((b) =>
    b.addEventListener('click', () => cancelVapp(b.dataset.cancelVapp)));
  el.querySelectorAll('[data-match]').forEach((b) =>
    b.addEventListener('click', () => toggleMatch(b.dataset.match)));
  el.querySelectorAll('[data-vapp-for]').forEach((b) =>
    b.addEventListener('click', () => openVappForm(b.dataset.vappFor)));

  if (hubState.openMatchId) renderInventory(hubState.openMatchId);
}

function matchTitle(m) {
  if (m.homeTeam && m.awayTeam) return `${m.homeTeam} v ${m.awayTeam}`;
  return m.matchCode || 'Match';
}

function matchRowHtml(m) {
  const open = m.bookingStatus === 'OPEN';
  const badge = open ? 'badge-green' : m.bookingStatus === 'CLOSED' ? 'badge-gray' : 'badge-amber';
  const expanded = hubState.openMatchId === m.id;
  return `<div class="hub-match">
    <div class="hub-match-head">
      <div class="hub-match-main">
        <div class="hub-row-title">${esc(matchTitle(m))}</div>
        <div class="hub-row-meta mono">${esc(m.matchCode || '')}${m.kickoffAt ? ` · ${esc(clockTime(m.kickoffAt))}` : ''}</div>
      </div>
      <span class="badge ${badge}"><span class="dot"></span>${esc(m.bookingStatus)}</span>
    </div>
    <div class="hub-match-actions">
      <button class="btn btn-ghost btn-sm" data-match="${esc(m.id)}">
        ${ICONS.ticket}<span>${expanded ? 'Hide positions' : 'Seats & positions'}</span></button>
      <button class="btn btn-ghost btn-sm" data-vapp-for="${esc(m.id)}">${ICONS.map}<span>Parking permit</span></button>
    </div>
    ${expanded ? `<div class="hub-inv" id="hub-inv-${esc(m.id)}">${loadingHtml()}</div>` : ''}
    <div id="hub-vapp-${esc(m.id)}"></div>
  </div>`;
}

async function toggleMatch(matchId) {
  if (hubState.openMatchId === matchId) {
    hubState.openMatchId = null;
    renderHubServices();
    return;
  }
  hubState.openMatchId = matchId;
  renderHubServices();
  if (!hubState.inventory[matchId]) {
    try {
      const r = await API.cget('/matches/' + encodeURIComponent(matchId) + '/inventory');
      hubState.inventory[matchId] = r.inventory || [];
    } catch (e) { hubErr(e); hubState.inventory[matchId] = []; }
  }
  renderInventory(matchId);
}

function renderInventory(matchId) {
  const el = document.getElementById('hub-inv-' + matchId);
  if (!el) return;
  const spots = hubState.inventory[matchId];
  if (!spots) { el.innerHTML = loadingHtml(); return; }
  if (!spots.length) { el.innerHTML = `<div class="empty hub-inv-empty">${ICONS.info}<div>Nothing published for this match yet.</div></div>`; return; }

  // What this client already holds for this match, so a booked position reads
  // as booked rather than offering a second seat the server would refuse.
  const mine = new Set(hubState.bookings
    .filter((b) => b.matchId === matchId && b.status === 'CONFIRMED')
    .map((b) => b.inventoryId));

  el.innerHTML = spots.map((s) => {
    const full = Number(s.remaining) <= 0;
    const closed = s.status !== 'OPEN';
    const booked = mine.has(s.id);
    const label = INVENTORY_LABEL[s.inventoryType] || s.inventoryType;
    let action;
    if (booked) action = `<span class="badge badge-green"><span class="dot"></span>Booked</span>`;
    else if (closed) action = `<span class="badge badge-gray">Closed</span>`;
    else if (full) action = `<span class="badge badge-red">Full</span>`;
    else action = `<button class="btn btn-primary btn-sm" data-book="${esc(s.id)}" data-book-match="${esc(matchId)}">${ICONS.check}<span>Book</span></button>`;
    return `<div class="hub-spot">
      <div class="hub-spot-main">
        <div class="hub-row-title">${esc(s.positionCode)} <span class="faint">· ${esc(label)}</span></div>
        <div class="hub-row-meta">
          ${esc(s.sectionOrZone || '')}${s.sectionOrZone ? ' · ' : ''}
          Tier ${esc(String(s.minPriorityTier))} and above
          ${s.allowedCategories && s.allowedCategories.length ? ` · ${esc(s.allowedCategories.join(', '))}` : ''}
          · <strong>${esc(String(s.remaining))}</strong> of ${esc(String(s.capacity))} free
        </div>
      </div>
      ${action}
    </div>`;
  }).join('');

  el.querySelectorAll('[data-book]').forEach((b) =>
    b.addEventListener('click', () => bookSpot(b.dataset.bookMatch, b.dataset.book, b)));
}

async function bookSpot(matchId, inventoryId, btn) {
  if (btn) btn.disabled = true;
  try {
    await API.cpost('/bookings', { matchId, inventoryId });
    toast('Booked. Your reference is in "My seats & positions".', 'success');
    // The counts just changed for everyone, so re-read rather than guess.
    delete hubState.inventory[matchId];
    await loadHubServices();
    if (hubState.openMatchId === matchId) await toggleMatchReload(matchId);
  } catch (e) {
    if (btn) btn.disabled = false;
    hubErr(e);
    delete hubState.inventory[matchId];
    if (hubState.openMatchId === matchId) await toggleMatchReload(matchId);
  }
}

/** Re-fetch and repaint one match's inventory without collapsing it. */
async function toggleMatchReload(matchId) {
  try {
    const r = await API.cget('/matches/' + encodeURIComponent(matchId) + '/inventory');
    hubState.inventory[matchId] = r.inventory || [];
  } catch (e) { hubState.inventory[matchId] = []; }
  renderInventory(matchId);
}

function bookingRowHtml(b) {
  const badge = BOOKING_BADGE[b.status] || 'badge-gray';
  const match = hubState.matches.find((m) => m.id === b.matchId);
  return `<div class="hub-row">
    <div class="hub-row-main">
      <div class="hub-row-title">${esc(INVENTORY_LABEL[b.inventoryType] || b.inventoryType)}</div>
      <div class="hub-row-sub">${esc(match ? matchTitle(match) : b.matchId)}</div>
      <div class="hub-row-meta mono">${esc(b.id)}</div>
    </div>
    <div class="hub-row-side">
      <span class="badge ${badge}"><span class="dot"></span>${esc(b.status)}</span>
      ${b.status === 'CONFIRMED'
        ? `<button class="btn btn-ghost btn-sm" data-cancel-booking="${esc(b.id)}">${ICONS.close}<span>Cancel</span></button>`
        : ''}
    </div>
  </div>`;
}

async function cancelBooking(id) {
  if (!confirm('Give up this seat? Someone else may take it straight away.')) return;
  try {
    await API.cdel('/bookings/' + encodeURIComponent(id));
    toast('Cancelled.', 'success');
    hubState.inventory = {};
    await loadHubServices();
  } catch (e) { hubErr(e); }
}

function vappRowHtml(v) {
  const badge = VAPP_BADGE[v.status] || 'badge-gray';
  const match = hubState.matches.find((m) => m.id === v.matchId);
  return `<div class="hub-row">
    <div class="hub-row-main">
      <div class="hub-row-title">Zone ${esc(v.parkingZoneCode)}</div>
      <div class="hub-row-sub">${esc(match ? matchTitle(match) : v.matchId)}</div>
      <div class="hub-row-meta">${v.vehiclePlate ? `${esc(v.vehiclePlate)} · ` : ''}<span class="mono">${esc(v.id)}</span>
        ${v.decisionNote ? ` · ${esc(v.decisionNote)}` : ''}</div>
    </div>
    <div class="hub-row-side">
      <span class="badge ${badge}"><span class="dot"></span>${esc(v.status)}</span>
      ${v.status === 'PENDING'
        ? `<button class="btn btn-ghost btn-sm" data-cancel-vapp="${esc(v.id)}">${ICONS.close}<span>Withdraw</span></button>`
        : ''}
    </div>
  </div>`;
}

function openVappForm(matchId) {
  const host = document.getElementById('hub-vapp-' + matchId);
  if (!host) return;
  if (host.innerHTML) { host.innerHTML = ''; return; }
  host.innerHTML = `<div class="editor hub-vapp-editor">
    <div class="hub-fix-editor-h">${ICONS.map}<strong>Vehicle parking permit</strong></div>
    <div class="row2">
      <div class="field"><label for="vapp-zone-${esc(matchId)}">Parking zone</label>
        <input class="input mono" id="vapp-zone-${esc(matchId)}" placeholder="e.g. P1"></div>
      <div class="field"><label for="vapp-plate-${esc(matchId)}">Vehicle plate <span class="hint">— optional</span></label>
        <input class="input" id="vapp-plate-${esc(matchId)}" placeholder="Plate number"></div>
    </div>
    <div class="field"><label for="vapp-note-${esc(matchId)}">Notes <span class="hint">— optional</span></label>
      <textarea class="textarea" id="vapp-note-${esc(matchId)}" placeholder="Anything the parking team should know"></textarea></div>
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" data-vapp-cancel>Cancel</button>
      <button class="btn btn-primary btn-sm" data-vapp-send>${ICONS.check}<span>Request permit</span></button>
    </div>
  </div>`;
  host.querySelector('[data-vapp-cancel]').addEventListener('click', () => { host.innerHTML = ''; });
  host.querySelector('[data-vapp-send]').addEventListener('click', () => submitVapp(matchId, host));
}

async function submitVapp(matchId, host) {
  const btn = host.querySelector('[data-vapp-send]');
  const parkingZoneCode = (document.getElementById('vapp-zone-' + matchId).value || '').trim();
  const vehiclePlate = (document.getElementById('vapp-plate-' + matchId).value || '').trim();
  const notes = (document.getElementById('vapp-note-' + matchId).value || '').trim();
  if (!parkingZoneCode) { toast('Please enter a parking zone.', 'error'); return; }
  if (btn) btn.disabled = true;
  try {
    await API.cpost('/vapps', { matchId, parkingZoneCode, vehiclePlate, notes });
    toast('Permit requested — the parking team will review it.', 'success');
    await loadHubServices();
  } catch (e) {
    if (btn) btn.disabled = false;
    hubErr(e);
  }
}

async function cancelVapp(id) {
  if (!confirm('Withdraw this parking permit request?')) return;
  try {
    await API.cdel('/vapps/' + encodeURIComponent(id));
    toast('Withdrawn.', 'success');
    await loadHubServices();
  } catch (e) { hubErr(e); }
}
