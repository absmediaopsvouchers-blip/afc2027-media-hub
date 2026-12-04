'use strict';

/* =============================================================================
   Admin dashboard — Client Hub sections.
   -----------------------------------------------------------------------------
   Kept in its own file rather than bolted onto admin.js, which is already the
   largest script in the project. admin.js owns the shell (login, nav, role
   gating, teardown) and dispatches into the renderers below; everything here
   is self-contained and reads admin.js's helpers at call time, because this
   file loads after it.

   Five sections, all admin-key only:

     Corrections — the queue a journalist's correction request lands in. An
                   approval writes the profile column in the same transaction
                   as the status flip, so there is no "approved but not
                   applied" state to clean up.
     Clients     — the Hub-owned profile fields (priority tier, locker, gift,
                   photo bib). MEO owns name / role / agency and overwrites
                   them on every sync, so they are read-only here.
     Matches     — matches, and the Media Tribune / Pitch Photo inventory
                   hanging off each one, with live booked counts.
     Permits     — the VAPP queue and the per-zone quotas it is judged against.
     Training    — the training-site timetable the client app shows under the
                   press conferences.
   ========================================================================== */

// The nav entries for these sections live in ADMIN_TABS in admin.js, which
// owns the shell; renderPanel() dispatches into the renderers below.
const hubAdmin = {
  correctionStatus: 'PENDING',
  corrections: [],
  profile: null,          // the client profile currently open
  profileAcr: '',
  matches: [],
  openMatchId: null,
  inventory: {},           // matchId -> spots
  bookings: {},            // matchId -> bookings
  vapps: [],
  vappStatus: 'PENDING',
  training: [],
  trainingDate: '',
};

const CORRECTION_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'];
const VAPP_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'];
const HUB_INVENTORY_TYPES = [
  { v: 'MEDIA_TRIBUNE', label: 'Media Tribune seat' },
  { v: 'PITCH_PHOTO_POSITION', label: 'Pitch photo position' },
];
const MATCH_STATUSES = ['OPEN', 'LOCKED', 'CLOSED'];
const TRAINING_ACCESS = [
  { v: 'OPEN_MEDIA', label: 'Open to media' },
  { v: 'FIRST_15_MIN', label: 'First 15 minutes' },
  { v: 'MIXED_ZONE', label: 'Mixed zone only' },
  { v: 'CLOSED', label: 'Closed session' },
];
const TRAINING_STATUSES = ['SCHEDULED', 'MOVED', 'CANCELLED'];

const HUB_BADGE = {
  PENDING: 'badge-amber', APPROVED: 'badge-green', REJECTED: 'badge-red',
  CANCELLED: 'badge-gray', CONFIRMED: 'badge-green',
  OPEN: 'badge-green', CLOSED: 'badge-gray', LOCKED: 'badge-amber',
  SCHEDULED: 'badge-blue', MOVED: 'badge-amber',
};

const CORRECTION_FIELD_LABEL = {
  full_name: 'Full name',
  organization: 'Organisation',
  category: 'Category',
  locker_code: 'Locker code',
  gift_collected: 'Welcome gift collected',
  photo_bib_number: 'Photo bib number',
};

function hubFieldLabel(f) {
  return CORRECTION_FIELD_LABEL[f] || String(f || '').replace(/_/g, ' ');
}

function hubBadge(status) {
  return `<span class="badge ${HUB_BADGE[status] || 'badge-gray'}"><span class="dot"></span>${esc(status || '')}</span>`;
}

/** A filter pill row. `current` is highlighted; '' is the "All" option. */
function hubFilterPills(id, options, current) {
  return `<div class="admin-tabs hub-filter" id="${esc(id)}">
    ${options.map((o) => `<button data-pill="${esc(o.v)}" class="${o.v === current ? 'active' : ''}">${esc(o.label)}</button>`).join('')}
  </div>`;
}

/* =============================================================================
   CORRECTIONS QUEUE
   ========================================================================== */

async function renderCorrectionsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Profile correction requests</h2>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Raised by journalists in the app, or by the Media Welcome desk on their behalf.
      <strong>Approving writes the change immediately</strong> — the profile field and the decision are saved together.</span></p>
    ${hubFilterPills('corr-filter', [
      ...CORRECTION_STATUSES.map((s) => ({ v: s, label: s.charAt(0) + s.slice(1).toLowerCase() })),
      { v: '', label: 'All' },
    ], hubAdmin.correctionStatus)}
    <div class="card" id="corr-list">${loadingHtml()}</div>`;
  document.getElementById('corr-filter').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-pill]');
    if (!b) return;
    hubAdmin.correctionStatus = b.dataset.pill;
    renderCorrectionsMgr();
  });
  await loadCorrections();
}

async function loadCorrections() {
  try {
    const q = hubAdmin.correctionStatus ? '?status=' + encodeURIComponent(hubAdmin.correctionStatus) : '';
    const r = await API.get('/admin/profile/corrections' + q, true);
    hubAdmin.corrections = r.corrections || [];
  } catch (e) {
    const el = document.getElementById('corr-list');
    if (el) el.innerHTML = errorHtml(e.message);
    return;
  }
  renderCorrectionsList();
}

function renderCorrectionsList() {
  const el = document.getElementById('corr-list');
  if (!el) return;
  const list = hubAdmin.corrections;
  if (!list.length) {
    el.innerHTML = `<div class="empty" style="padding:28px">Nothing ${hubAdmin.correctionStatus ? hubAdmin.correctionStatus.toLowerCase() : 'to show'}.</div>`;
    return;
  }
  el.innerHTML = list.map((c) => `<div class="mgr-item mgr-item-decide">
    <div class="mgr-main">
      <div class="mgr-title">
        ${hubBadge(c.status)}
        <span>${esc(hubFieldLabel(c.fieldName))}</span>
        <span class="mono faint">${esc(c.accreditationNumber)}</span>
      </div>
      <div class="mgr-body">
        <span class="faint">${esc(c.currentValue || '—')}</span> ${ICONS.arrow} <strong>${esc(c.requestedValue || '—')}</strong>
      </div>
      <div class="mgr-sub">
        ${esc(c.email || '')} · raised by ${esc(c.submittedByRole || 'client')} · ${esc(relTime(c.createdAt))}
        ${c.reason ? ` · “${esc(c.reason)}”` : ''}
        ${c.reviewNote ? ` · note: ${esc(c.reviewNote)}` : ''}
      </div>
    </div>
    ${c.status === 'PENDING' ? `<div class="mgr-actions">
      <button class="btn btn-primary btn-sm" data-approve="${esc(c.id)}">${ICONS.check}<span>Approve</span></button>
      <button class="btn btn-danger btn-sm" data-reject="${esc(c.id)}">${ICONS.ban}<span>Reject</span></button>
    </div>` : ''}
    <div class="decision-slot" id="corr-dec-${esc(c.id)}"></div>
  </div>`).join('');

  el.querySelectorAll('[data-approve]').forEach((b) =>
    b.addEventListener('click', () => openCorrectionDecision(b.dataset.approve, 'APPROVED')));
  el.querySelectorAll('[data-reject]').forEach((b) =>
    b.addEventListener('click', () => openCorrectionDecision(b.dataset.reject, 'REJECTED')));
}

function openCorrectionDecision(id, status) {
  const host = document.getElementById('corr-dec-' + id);
  const c = hubAdmin.corrections.find((x) => x.id === id);
  if (!host || !c) return;
  const approve = status === 'APPROVED';
  host.innerHTML = `<div class="editor decision-editor">
    <div class="hub-fix-editor-h">${approve ? ICONS.check : ICONS.ban}
      <strong>${approve ? 'Approve' : 'Reject'} this correction</strong>
      <span class="faint">${esc(hubFieldLabel(c.fieldName))} · ${esc(c.accreditationNumber)}</span></div>
    ${approve
      ? `<p class="note">${ICONS.info}<span><strong>${esc(c.requestedValue || '—')}</strong> is written to the profile
          as soon as you confirm.</span></p>`
      : ''}
    <div class="field"><label for="corr-note-${esc(id)}">${approve
        ? 'Note for the record <span class="hint">— optional</span>'
        : 'Why is this being rejected? <span class="hint">— optional, shown to the client</span>'}</label>
      <input class="input" id="corr-note-${esc(id)}" placeholder="${approve ? 'e.g. checked against the accreditation card' : 'e.g. please bring your card to the Welcome desk'}"></div>
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" data-dec-cancel>Cancel</button>
      <button class="btn ${approve ? 'btn-primary' : 'btn-danger'} btn-sm" data-dec-go>
        ${approve ? ICONS.check : ICONS.ban}<span>${approve ? 'Approve and apply' : 'Reject request'}</span></button>
    </div>
  </div>`;
  host.querySelector('[data-dec-cancel]').addEventListener('click', () => { host.innerHTML = ''; });
  host.querySelector('[data-dec-go]').addEventListener('click', () => decideCorrection(id, status));
  const note = document.getElementById('corr-note-' + id);
  if (note) note.focus();
}

async function decideCorrection(id, status) {
  const reviewNote = (val('corr-note-' + id) || '').trim();
  try {
    await API.post(`/admin/profile/corrections/${encodeURIComponent(id)}/decision`,
      { status, reviewNote }, true);
    toast(status === 'APPROVED' ? 'Approved — the profile is updated.' : 'Rejected.', 'success');
    await loadCorrections();
  } catch (e) {
    // Another reviewer got there first: reload rather than leave a decided
    // request sitting in the queue with live buttons.
    if (e.code === 'CORRECTION_NOT_PENDING') {
      toast('That request has already been decided.', 'error');
      await loadCorrections();
      return;
    }
    handleAdminErr(e);
  }
}

/* =============================================================================
   CLIENT PROFILES — the Hub-owned fields
   ========================================================================== */

async function renderClientsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head"><h2>Client profiles</h2></div>
    <p class="mgr-note">${ICONS.info}<span>Name, category and organisation come from the <strong>MEO accreditation roster</strong>
      and are refreshed on every sign-in, so they are read-only here. Priority tier, locker, welcome gift and
      photo bib exist only in the Hub — set them below.</span></p>
    <div class="card card-pad">
      <div class="field"><label for="cp-acr">Accreditation number</label>
        <div class="inline-form">
          <input class="input mono" id="cp-acr" value="${esc(hubAdmin.profileAcr)}" placeholder="ACR-000000">
          <button class="btn btn-primary" id="cp-find">${ICONS.scan}<span>Open</span></button>
        </div>
      </div>
    </div>
    <div id="cp-body"></div>`;
  document.getElementById('cp-find').addEventListener('click', openClientProfile);
  document.getElementById('cp-acr').addEventListener('keydown', (e) => { if (e.key === 'Enter') openClientProfile(); });
  if (hubAdmin.profileAcr) await openClientProfile();
}

async function openClientProfile() {
  const acr = (val('cp-acr') || '').trim();
  const body = document.getElementById('cp-body');
  if (!acr) { toast('Enter an accreditation number.', 'error'); return; }
  hubAdmin.profileAcr = acr;
  body.innerHTML = loadingHtml();
  // The locker-venue picker needs the venue list, which is otherwise only
  // loaded by tabs the operator may not have opened this session.
  if (!adminState.venues || !adminState.venues.length) {
    try { adminState.venues = await API.get('/locations'); } catch (e) { /* picker falls back to — none — */ }
  }
  try {
    const r = await API.get('/admin/client-profiles/' + encodeURIComponent(acr), true);
    hubAdmin.profile = r.profile;
  } catch (e) {
    if (e.status === 404) {
      hubAdmin.profile = null;
      body.innerHTML = clientProfileFormHtml(null, acr);
      wireClientProfileForm(acr);
      return;
    }
    body.innerHTML = errorHtml(e.message);
    return;
  }
  body.innerHTML = clientProfileFormHtml(hubAdmin.profile, acr);
  wireClientProfileForm(acr);
}

function clientProfileFormHtml(p, acr) {
  const isNew = !p;
  const prof = p || {};
  const venues = adminState.venues || [];
  const tier = prof.priorityTier == null ? 99 : prof.priorityTier;
  return `<div class="editor">
    <div class="hub-fix-editor-h">${ICONS.users}<strong>${isNew ? 'New profile' : esc(prof.fullName || acr)}</strong>
      <span class="mono faint">${esc(acr)}</span>
      ${isNew ? '<span class="badge badge-amber">Not in the Hub yet</span>' : ''}</div>

    ${isNew ? `<p class="note">${ICONS.alert}<span>No Hub record for that accreditation. Saving creates one —
      use this only for a client the roster sync has not reached yet.</span></p>` : ''}

    <div class="row2">
      <div class="field"><label for="cp-email">Email <span class="hint">— half of the client's sign-in</span></label>
        <input class="input" id="cp-email" value="${esc(prof.email || '')}" placeholder="name@agency.com"></div>
      <div class="field"><label for="cp-name">Full name ${isNew ? '' : '<span class="hint">— from MEO</span>'}</label>
        <input class="input" id="cp-name" value="${esc(prof.fullName || '')}" placeholder="As accredited"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="cp-org">Organisation ${isNew ? '' : '<span class="hint">— from MEO</span>'}</label>
        <input class="input" id="cp-org" value="${esc(prof.organization || '')}"></div>
      <div class="field"><label for="cp-cat">Category ${isNew ? '' : '<span class="hint">— from MEO</span>'}</label>
        <input class="input" id="cp-cat" value="${esc(prof.category || '')}" placeholder="MMC / PHOTO / RTV…"></div>
    </div>

    <div class="section-label">Hub-owned</div>
    <div class="row2">
      <div class="field"><label for="cp-tier">Priority tier <span class="hint">— 1 is highest, 99 the default</span></label>
        <input class="input" id="cp-tier" type="number" min="1" max="99" value="${esc(String(tier))}"></div>
      <div class="field"><label for="cp-bib">Photo bib number</label>
        <input class="input mono" id="cp-bib" value="${esc(prof.photoBibNumber || '')}" placeholder="e.g. 114"
          ></div>
    </div>
    <div class="row2">
      <div class="field"><label for="cp-locker">Locker code</label>
        <input class="input mono" id="cp-locker" value="${esc(prof.lockerCode || '')}" placeholder="e.g. L-42"></div>
      <div class="field"><label for="cp-locker-venue">Locker venue</label>
        <select class="select" id="cp-locker-venue">
          <option value="">— none —</option>
          ${venues.map((v) => `<option value="${esc(v.id)}" ${v.id === prof.lockerVenueId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
        </select></div>
    </div>
    <div class="row2">
      <div class="field"><label>Photographer</label>
        <div class="check-row"><input type="checkbox" id="cp-photo" ${prof.isPhotographer ? 'checked' : ''}>
          <label for="cp-photo">Eligible for pitch positions and a photo bib</label></div></div>
      <div class="field"><label>Welcome gift</label>
        <div class="check-row"><input type="checkbox" id="cp-gift" ${prof.giftCollected ? 'checked' : ''}>
          <label for="cp-gift">Collected${prof.giftCollectedAt ? ` · ${esc(fmtDateTime(prof.giftCollectedAt))}` : ''}</label></div></div>
    </div>
    ${prof.meoSyncedAt ? `<div class="mgr-sub">Last roster sync: ${esc(fmtDateTime(prof.meoSyncedAt))}</div>` : ''}
    <div class="editor-actions">
      <button class="btn btn-primary btn-sm" id="cp-save">${ICONS.check}<span>${isNew ? 'Create profile' : 'Save changes'}</span></button>
    </div>
  </div>`;
}

function wireClientProfileForm(acr) {
  const save = document.getElementById('cp-save');
  if (save) save.addEventListener('click', () => saveClientProfile(acr));
}

async function saveClientProfile(acr) {
  const tier = Number(val('cp-tier'));
  const payload = {
    email: val('cp-email').trim(),
    fullName: val('cp-name').trim(),
    organization: val('cp-org').trim(),
    category: val('cp-cat').trim(),
    priorityTier: Number.isFinite(tier) ? tier : 99,
    isPhotographer: document.getElementById('cp-photo').checked,
    giftCollected: document.getElementById('cp-gift').checked,
    lockerCode: val('cp-locker').trim(),
    lockerVenueId: val('cp-locker-venue'),
    photoBibNumber: val('cp-bib').trim(),
  };
  try {
    const r = await API.put('/admin/client-profiles/' + encodeURIComponent(acr), payload, true);
    hubAdmin.profile = r.profile;
    toast('Profile saved.', 'success');
    document.getElementById('cp-body').innerHTML = clientProfileFormHtml(r.profile, acr);
    wireClientProfileForm(acr);
  } catch (e) {
    // An email already attached to another accreditation is the one conflict an
    // admin has to resolve by hand, so name both sides rather than just failing.
    if (e.code === 'EMAIL_CONFLICT' && e.data && e.data.conflict) {
      const c = e.data.conflict;
      toast(`That email already belongs to ${c.heldByAccreditationNumber}. Clear it there first.`, 'error');
      return;
    }
    handleAdminErr(e);
  }
}

/* =============================================================================
   MATCHES & SEATING — matches, their inventory, and who holds what
   ========================================================================== */

async function renderMatchesMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Matches &amp; seating</h2>
      <button class="btn btn-primary btn-sm" id="mh-add">${ICONS.plus}<span>Add match</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Media Tribune seats and Pitch Photo Positions are booked by clients against these matches.
      A position's <strong>minimum tier</strong> is the weakest tier allowed — tier 1 can take a tier-3 seat, never the reverse.</span></p>
    <div id="mh-editor"></div>
    <div class="card" id="mh-list">${loadingHtml()}</div>`;
  document.getElementById('mh-add').addEventListener('click', () => openMatchEditor(null));
  await loadHubMatches();
}

async function loadHubMatches() {
  try {
    const [m, venues] = await Promise.all([
      API.get('/admin/matches', true),
      adminState.venues && adminState.venues.length ? Promise.resolve(adminState.venues) : API.get('/locations'),
    ]);
    hubAdmin.matches = m.matches || [];
    adminState.venues = venues;
  } catch (e) {
    const el = document.getElementById('mh-list');
    if (el) el.innerHTML = errorHtml(e.message);
    return;
  }
  renderHubMatchList();
}

function venueName(id) {
  const v = (adminState.venues || []).find((x) => x.id === id);
  return v ? v.name : id || '—';
}

function renderHubMatchList() {
  const el = document.getElementById('mh-list');
  if (!el) return;
  if (!hubAdmin.matches.length) {
    el.innerHTML = '<div class="empty" style="padding:28px">No matches yet. Add the first one.</div>';
    return;
  }
  el.innerHTML = hubAdmin.matches.map((m) => {
    const open = hubAdmin.openMatchId === m.id;
    return `<div class="mgr-item mgr-item-stack">
      <div class="mgr-row">
        <div class="mgr-main">
          <div class="mgr-title">${hubBadge(m.bookingStatus)}
            <span>${esc(m.homeTeam && m.awayTeam ? `${m.homeTeam} v ${m.awayTeam}` : m.matchCode)}</span>
            <span class="mono faint">${esc(m.matchCode)}</span></div>
          <div class="mgr-sub">${esc(m.matchDate)} · ${esc(venueName(m.venueId))}${m.kickoffAt ? ` · KO ${esc(fmtTime(m.kickoffAt))}` : ''}</div>
        </div>
        <div class="mgr-actions">
          <button class="btn btn-ghost btn-sm" data-inv="${esc(m.id)}">${ICONS.ticket}<span>${open ? 'Hide' : 'Inventory'}</span></button>
          <button class="btn btn-ghost btn-icon" title="Edit" data-edit-match="${esc(m.id)}">${ICONS.edit}</button>
        </div>
      </div>
      ${open ? `<div class="hub-inv-admin" id="mh-inv-${esc(m.id)}">${loadingHtml()}</div>` : ''}
    </div>`;
  }).join('');

  el.querySelectorAll('[data-edit-match]').forEach((b) =>
    b.addEventListener('click', () => openMatchEditor(hubAdmin.matches.find((m) => m.id === b.dataset.editMatch))));
  el.querySelectorAll('[data-inv]').forEach((b) =>
    b.addEventListener('click', () => toggleAdminInventory(b.dataset.inv)));
  if (hubAdmin.openMatchId) renderAdminInventory(hubAdmin.openMatchId);
}

/**
 * An ISO instant as the "YYYY-MM-DDTHH:mm" a datetime-local input expects, in
 * the browser's own zone. Slicing the ISO string instead hands the field UTC
 * wall-clock time, which saveMatch() then reads back as local — so every save
 * of an unchanged match moved its kick-off by the UTC offset.
 */
function isoToLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openMatchEditor(item) {
  const ed = document.getElementById('mh-editor');
  const it = item || { matchCode: '', homeTeam: '', awayTeam: '', venueId: '', matchDate: '', kickoffAt: '', bookingStatus: 'OPEN' };
  const stadiums = (adminState.venues || []).filter((v) => v.type === 'Stadium');
  const venues = stadiums.length ? stadiums : (adminState.venues || []);
  const ko = isoToLocalInput(it.kickoffAt);
  ed.innerHTML = `<div class="editor">
    <div class="row2">
      <div class="field"><label for="mh-code">Match code</label>
        <input class="input mono" id="mh-code" value="${esc(it.matchCode)}" placeholder="e.g. AFC27-M01"></div>
      <div class="field"><label for="mh-date">Date</label>
        <input class="input" id="mh-date" type="date" value="${esc(it.matchDate)}"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="mh-home">Home team</label>
        <input class="input" id="mh-home" value="${esc(it.homeTeam || '')}"></div>
      <div class="field"><label for="mh-away">Away team</label>
        <input class="input" id="mh-away" value="${esc(it.awayTeam || '')}"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="mh-venue">Venue</label>
        <select class="select" id="mh-venue">
          <option value="" ${it.venueId ? '' : 'selected'} disabled>Choose a stadium…</option>
          ${venues.map((v) => `<option value="${esc(v.id)}" ${v.id === it.venueId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="mh-ko">Kick-off <span class="hint">— optional</span></label>
        <input class="input" id="mh-ko" type="datetime-local" value="${esc(ko)}"></div>
    </div>
    <div class="field"><label for="mh-status">Booking status</label>
      <select class="select" id="mh-status">
        ${MATCH_STATUSES.map((s) => `<option value="${s}" ${s === it.bookingStatus ? 'selected' : ''}>${s}</option>`).join('')}
      </select></div>
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" id="mh-cancel">Cancel</button>
      <button class="btn btn-primary btn-sm" id="mh-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add match'}</span></button>
    </div>
  </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('mh-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('mh-save').addEventListener('click', () => saveMatch(item ? item.id : null));
  document.getElementById('mh-code').focus();
}

async function saveMatch(id) {
  const ko = val('mh-ko').trim();
  const payload = {
    matchCode: val('mh-code').trim(),
    homeTeam: val('mh-home').trim(),
    awayTeam: val('mh-away').trim(),
    venueId: val('mh-venue'),
    matchDate: val('mh-date').trim(),
    // A datetime-local value has no zone, so the browser reads it as local
    // time — the same zone fmtTime() shows it back in.
    kickoffAt: ko ? new Date(ko).toISOString() : '',
    bookingStatus: val('mh-status'),
  };
  if (!payload.matchCode) { toast('Please enter a match code.', 'error'); return; }
  if (!payload.venueId) { toast('Please choose a venue.', 'error'); return; }
  try {
    if (id) await API.put('/admin/matches/' + encodeURIComponent(id), payload, true);
    else await API.post('/admin/matches', payload, true);
    document.getElementById('mh-editor').innerHTML = '';
    toast(id ? 'Match saved.' : 'Match added.', 'success');
    await loadHubMatches();
  } catch (e) {
    if (e.code === 'MATCH_CODE_TAKEN') { toast('That match code is already in use.', 'error'); return; }
    handleAdminErr(e);
  }
}

/* ---- inventory for one match ---------------------------------------------- */

async function toggleAdminInventory(matchId) {
  if (hubAdmin.openMatchId === matchId) {
    hubAdmin.openMatchId = null;
    renderHubMatchList();
    return;
  }
  hubAdmin.openMatchId = matchId;
  renderHubMatchList();
  await reloadAdminInventory(matchId);
}

async function reloadAdminInventory(matchId) {
  try {
    const [inv, bk] = await Promise.all([
      API.get(`/admin/matches/${encodeURIComponent(matchId)}/inventory`, true),
      API.get('/admin/bookings?matchId=' + encodeURIComponent(matchId), true),
    ]);
    hubAdmin.inventory[matchId] = inv.inventory || [];
    hubAdmin.bookings[matchId] = bk.bookings || [];
  } catch (e) {
    hubAdmin.inventory[matchId] = [];
    hubAdmin.bookings[matchId] = [];
    handleAdminErr(e);
  }
  renderAdminInventory(matchId);
}

function renderAdminInventory(matchId) {
  const el = document.getElementById('mh-inv-' + matchId);
  if (!el) return;
  const spots = hubAdmin.inventory[matchId];
  if (!spots) { el.innerHTML = loadingHtml(); return; }
  const bookings = hubAdmin.bookings[matchId] || [];
  const confirmedFor = (spotId) => bookings.filter((b) => b.inventoryId === spotId && b.status === 'CONFIRMED').length;

  let html = `<div class="inv-head">
    <strong>Seats &amp; positions</strong>
    <button class="btn btn-primary btn-sm" data-add-spot="${esc(matchId)}">${ICONS.plus}<span>Add position</span></button>
  </div>
  <div id="inv-editor-${esc(matchId)}"></div>`;

  if (!spots.length) {
    html += `<div class="empty" style="padding:18px">Nothing published for this match yet.</div>`;
  } else {
    html += '<div class="inv-list">' + spots.map((s) => {
      const taken = confirmedFor(s.id);
      const cap = Math.max(1, Number(s.capacity || 1));
      return `<div class="inv-row">
        <div class="inv-main">
          <div class="mgr-title"><span class="mono">${esc(s.positionCode)}</span>
            <span class="faint">${esc((HUB_INVENTORY_TYPES.find((t) => t.v === s.inventoryType) || {}).label || s.inventoryType)}</span>
            ${hubBadge(s.status)}</div>
          <div class="mgr-sub">${esc(s.sectionOrZone || '—')} · tier ${esc(String(s.minPriorityTier))} and above
            ${s.allowedCategories && s.allowedCategories.length ? ` · ${esc(s.allowedCategories.join(', '))}` : ' · any category'}</div>
        </div>
        <div class="inv-count">
          <div class="k">booked</div>
          <div class="v ${taken >= cap ? 'v-full' : ''}">${esc(String(taken))} / ${esc(String(cap))}</div>
        </div>
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit-spot="${esc(s.id)}" data-spot-match="${esc(matchId)}">${ICONS.edit}</button>
      </div>`;
    }).join('') + '</div>';
  }

  const confirmed = bookings.filter((b) => b.status === 'CONFIRMED');
  if (confirmed.length) {
    html += `<div class="inv-head"><strong>Who holds what</strong><span class="faint">${esc(String(confirmed.length))} confirmed</span></div>
      <div class="inv-list">${confirmed.map((b) => {
        const spot = spots.find((s) => s.id === b.inventoryId);
        return `<div class="inv-row">
          <div class="inv-main">
            <div class="mgr-title"><span class="mono">${esc(b.accreditationNumber)}</span>
              <span class="faint">${esc(b.categorySnapshot || '')}</span></div>
            <div class="mgr-sub">${esc(spot ? spot.positionCode : b.inventoryId)} · slot ${esc(String(b.slotIndex))} · tier ${esc(String(b.prioritySnapshot))} · ${esc(relTime(b.createdAt))}</div>
          </div>
        </div>`;
      }).join('')}</div>`;
  }

  el.innerHTML = html;
  el.querySelector('[data-add-spot]').addEventListener('click', () => openSpotEditor(matchId, null));
  el.querySelectorAll('[data-edit-spot]').forEach((b) =>
    b.addEventListener('click', () => openSpotEditor(b.dataset.spotMatch,
      (hubAdmin.inventory[b.dataset.spotMatch] || []).find((s) => s.id === b.dataset.editSpot))));
}

function openSpotEditor(matchId, spot) {
  const ed = document.getElementById('inv-editor-' + matchId);
  if (!ed) return;
  const it = spot || {
    inventoryType: 'MEDIA_TRIBUNE', positionCode: '', sectionOrZone: '',
    capacity: 1, minPriorityTier: 99, allowedCategories: [], status: 'OPEN',
  };
  ed.innerHTML = `<div class="editor">
    <div class="row2">
      <div class="field"><label for="sp-type-${esc(matchId)}">Type</label>
        <select class="select" id="sp-type-${esc(matchId)}">
          ${HUB_INVENTORY_TYPES.map((t) => `<option value="${t.v}" ${t.v === it.inventoryType ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="sp-code-${esc(matchId)}">Position code</label>
        <input class="input mono" id="sp-code-${esc(matchId)}" value="${esc(it.positionCode)}" placeholder="e.g. TRIB-A"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="sp-zone-${esc(matchId)}">Section / zone</label>
        <input class="input" id="sp-zone-${esc(matchId)}" value="${esc(it.sectionOrZone || '')}" placeholder="e.g. North stand"></div>
      <div class="field"><label for="sp-cap-${esc(matchId)}">Capacity</label>
        <input class="input" id="sp-cap-${esc(matchId)}" type="number" min="1" value="${esc(String(it.capacity || 1))}"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="sp-tier-${esc(matchId)}">Minimum tier <span class="hint">— weakest tier allowed</span></label>
        <input class="input" id="sp-tier-${esc(matchId)}" type="number" min="1" max="99" value="${esc(String(it.minPriorityTier || 99))}"></div>
      <div class="field"><label for="sp-status-${esc(matchId)}">Status</label>
        <select class="select" id="sp-status-${esc(matchId)}">
          <option value="OPEN" ${it.status === 'OPEN' ? 'selected' : ''}>OPEN</option>
          <option value="CLOSED" ${it.status === 'CLOSED' ? 'selected' : ''}>CLOSED</option>
        </select></div>
    </div>
    <div class="field"><label for="sp-cats-${esc(matchId)}">Allowed categories <span class="hint">— comma separated; blank means any</span></label>
      <input class="input" id="sp-cats-${esc(matchId)}" value="${esc((it.allowedCategories || []).join(', '))}" placeholder="PHOTO, RTV"></div>
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" data-sp-cancel>Cancel</button>
      <button class="btn btn-primary btn-sm" data-sp-save>${ICONS.check}<span>${spot ? 'Save position' : 'Add position'}</span></button>
    </div>
  </div>`;
  ed.querySelector('[data-sp-cancel]').addEventListener('click', () => { ed.innerHTML = ''; });
  ed.querySelector('[data-sp-save]').addEventListener('click', () => saveSpot(matchId, spot ? spot.id : null));
}

async function saveSpot(matchId, id) {
  const cats = val('sp-cats-' + matchId).split(',').map((s) => s.trim()).filter(Boolean);
  const payload = {
    inventoryType: val('sp-type-' + matchId),
    positionCode: val('sp-code-' + matchId).trim(),
    sectionOrZone: val('sp-zone-' + matchId).trim(),
    capacity: Number(val('sp-cap-' + matchId)),
    minPriorityTier: Number(val('sp-tier-' + matchId)),
    allowedCategories: cats,
    status: val('sp-status-' + matchId),
  };
  if (!payload.positionCode) { toast('Please enter a position code.', 'error'); return; }
  try {
    if (id) await API.put('/admin/inventory/' + encodeURIComponent(id), payload, true);
    else await API.post(`/admin/matches/${encodeURIComponent(matchId)}/inventory`, payload, true);
    toast(id ? 'Position saved.' : 'Position added.', 'success');
    await reloadAdminInventory(matchId);
  } catch (e) {
    if (e.code === 'SPOT_EXISTS') { toast('That position code already exists for this match and type.', 'error'); return; }
    if (e.code === 'CAPACITY_BELOW_BOOKED') { toast(e.message, 'error'); return; }
    handleAdminErr(e);
  }
}

/* =============================================================================
   PARKING PERMITS — the VAPP queue and its quotas
   ========================================================================== */

async function renderPermitsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head"><h2>Vehicle parking permits</h2></div>
    <p class="mgr-note">${ICONS.info}<span>A permit is judged against the quota for its <strong>zone</strong> — and, if one exists,
      the tighter quota for the client's category. Approving one that would exceed the quota is refused.</span></p>
    ${hubFilterPills('vapp-filter', [
      ...VAPP_STATUSES.map((s) => ({ v: s, label: s.charAt(0) + s.slice(1).toLowerCase() })),
      { v: '', label: 'All' },
    ], hubAdmin.vappStatus)}
    <div class="card" id="vapp-list">${loadingHtml()}</div>
    <div class="section-label">Zone quotas</div>
    <div class="card card-pad" id="quota-form">${loadingHtml()}</div>`;
  document.getElementById('vapp-filter').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-pill]');
    if (!b) return;
    hubAdmin.vappStatus = b.dataset.pill;
    renderPermitsMgr();
  });
  await loadVapps();
  renderQuotaForm();
}

async function loadVapps() {
  try {
    if (!hubAdmin.matches.length) {
      const m = await API.get('/admin/matches', true);
      hubAdmin.matches = m.matches || [];
    }
    if (!adminState.venues || !adminState.venues.length) adminState.venues = await API.get('/locations');
    const q = hubAdmin.vappStatus ? '?status=' + encodeURIComponent(hubAdmin.vappStatus) : '';
    const r = await API.get('/admin/vapps' + q, true);
    hubAdmin.vapps = r.vapps || [];
  } catch (e) {
    const el = document.getElementById('vapp-list');
    if (el) el.innerHTML = errorHtml(e.message);
    return;
  }
  renderVappList();
}

function hubMatchLabel(matchId) {
  const m = hubAdmin.matches.find((x) => x.id === matchId);
  if (!m) return matchId || '—';
  return (m.homeTeam && m.awayTeam) ? `${m.homeTeam} v ${m.awayTeam}` : m.matchCode;
}

function renderVappList() {
  const el = document.getElementById('vapp-list');
  if (!el) return;
  if (!hubAdmin.vapps.length) {
    el.innerHTML = `<div class="empty" style="padding:28px">Nothing ${hubAdmin.vappStatus ? hubAdmin.vappStatus.toLowerCase() : 'to show'}.</div>`;
    return;
  }
  el.innerHTML = hubAdmin.vapps.map((v) => `<div class="mgr-item mgr-item-decide">
    <div class="mgr-main">
      <div class="mgr-title">${hubBadge(v.status)}<span>Zone ${esc(v.parkingZoneCode)}</span>
        <span class="mono faint">${esc(v.accreditationNumber)}</span></div>
      <div class="mgr-sub">${esc(hubMatchLabel(v.matchId))} · ${esc(v.categorySnapshot || '')} · tier ${esc(String(v.prioritySnapshot))}
        ${v.vehiclePlate ? ` · ${esc(v.vehiclePlate)}` : ''} · ${esc(relTime(v.createdAt))}</div>
      ${v.notes ? `<div class="mgr-body">${esc(v.notes)}</div>` : ''}
      ${v.decisionNote ? `<div class="mgr-sub">Decision note: ${esc(v.decisionNote)}</div>` : ''}
    </div>
    ${v.status === 'PENDING' ? `<div class="mgr-actions">
      <button class="btn btn-primary btn-sm" data-vapp-ok="${esc(v.id)}">${ICONS.check}<span>Approve</span></button>
      <button class="btn btn-danger btn-sm" data-vapp-no="${esc(v.id)}">${ICONS.ban}<span>Reject</span></button>
    </div>` : ''}
    <div class="decision-slot" id="vapp-dec-${esc(v.id)}"></div>
  </div>`).join('');

  el.querySelectorAll('[data-vapp-ok]').forEach((b) =>
    b.addEventListener('click', () => openVappDecision(b.dataset.vappOk, 'APPROVED')));
  el.querySelectorAll('[data-vapp-no]').forEach((b) =>
    b.addEventListener('click', () => openVappDecision(b.dataset.vappNo, 'REJECTED')));
}

function openVappDecision(id, status) {
  const host = document.getElementById('vapp-dec-' + id);
  const v = hubAdmin.vapps.find((x) => x.id === id);
  if (!host || !v) return;
  const approve = status === 'APPROVED';
  host.innerHTML = `<div class="editor decision-editor">
    <div class="hub-fix-editor-h">${approve ? ICONS.check : ICONS.ban}
      <strong>${approve ? 'Approve' : 'Reject'} this permit</strong>
      <span class="faint">Zone ${esc(v.parkingZoneCode)} · ${esc(v.accreditationNumber)}</span></div>
    ${approve
      ? `<p class="note">${ICONS.info}<span>Checked against the quota for this zone — and the client's category,
          where that has a quota of its own.</span></p>`
      : ''}
    <div class="field"><label for="vapp-note-${esc(id)}">${approve
        ? 'Note for the record <span class="hint">— optional</span>'
        : 'Why is this being rejected? <span class="hint">— optional, shown to the client</span>'}</label>
      <input class="input" id="vapp-note-${esc(id)}" placeholder="${approve ? 'e.g. bay allocated on arrival' : 'e.g. zone full for this match'}"></div>
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" data-dec-cancel>Cancel</button>
      <button class="btn ${approve ? 'btn-primary' : 'btn-danger'} btn-sm" data-dec-go>
        ${approve ? ICONS.check : ICONS.ban}<span>${approve ? 'Approve permit' : 'Reject permit'}</span></button>
    </div>
  </div>`;
  host.querySelector('[data-dec-cancel]').addEventListener('click', () => { host.innerHTML = ''; });
  host.querySelector('[data-dec-go]').addEventListener('click', () => decideVapp(id, status));
  const note = document.getElementById('vapp-note-' + id);
  if (note) note.focus();
}

async function decideVapp(id, status) {
  const decisionNote = (val('vapp-note-' + id) || '').trim();
  try {
    await API.post(`/admin/vapps/${encodeURIComponent(id)}/decision`, { status, decisionNote }, true);
    toast(status === 'APPROVED' ? 'Permit approved.' : 'Permit rejected.', 'success');
    await loadVapps();
  } catch (e) {
    if (e.code === 'VAPP_ALREADY_ACTIVE') { toast(e.message, 'error'); return; }
    if (e.code === 'VAPP_NOT_PENDING') {
      toast('That permit has already been decided.', 'error');
      await loadVapps();
      return;
    }
    handleAdminErr(e);
  }
}

function renderQuotaForm() {
  const el = document.getElementById('quota-form');
  if (!el) return;
  el.innerHTML = `
    <p class="note">${ICONS.info}<span>A quota with no category applies to every category that has no row of its own.
      Set it to 0 to close a zone.</span></p>
    <div class="row2">
      <div class="field"><label for="qz-match">Match</label>
        <select class="select" id="qz-match">
          <option value="" selected disabled>Choose a match…</option>
          ${hubAdmin.matches.map((m) => `<option value="${esc(m.id)}">${esc(m.matchCode)} · ${esc(hubMatchLabel(m.id))}</option>`).join('')}
        </select></div>
      <div class="field"><label for="qz-zone">Parking zone</label>
        <input class="input mono" id="qz-zone" placeholder="e.g. P1"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="qz-cat">Category <span class="hint">— blank for the whole zone</span></label>
        <input class="input" id="qz-cat" placeholder="e.g. PHOTO"></div>
      <div class="field"><label for="qz-limit">Allocated limit</label>
        <input class="input" id="qz-limit" type="number" min="0" value="0"></div>
    </div>
    <div class="editor-actions">
      <button class="btn btn-primary btn-sm" id="qz-save">${ICONS.check}<span>Save quota</span></button>
    </div>`;
  document.getElementById('qz-save').addEventListener('click', saveQuota);
}

async function saveQuota() {
  const limit = Number(val('qz-limit'));
  const payload = {
    matchId: val('qz-match'),
    parkingZoneCode: val('qz-zone').trim(),
    category: val('qz-cat').trim(),
    allocatedLimit: Number.isFinite(limit) ? limit : 0,
  };
  if (!payload.matchId) { toast('Please choose a match.', 'error'); return; }
  if (!payload.parkingZoneCode) { toast('Please enter a parking zone.', 'error'); return; }
  try {
    const r = await API.put('/admin/vapps/quotas', payload, true);
    const q = r.quota || {};
    toast(`Quota saved — ${q.allocatedLimit} permit(s) for zone ${payload.parkingZoneCode}.`, 'success');
  } catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   TRAINING SCHEDULE
   ========================================================================== */

async function renderTrainingMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Training schedule</h2>
      <button class="btn btn-primary btn-sm" id="tn-add">${ICONS.plus}<span>Add session</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Shown in the client app under <strong>Press Conferences</strong>.
      Sessions can only be hung off a venue of type <strong>Training</strong>.</span></p>
    <div class="card card-pad">
      <div class="field"><label for="tn-filter">Show</label>
        <div class="inline-form">
          <input class="input" id="tn-filter" type="date" value="${esc(hubAdmin.trainingDate)}">
          <button class="btn btn-ghost" id="tn-filter-clear">All dates</button>
        </div>
      </div>
    </div>
    <div id="tn-editor"></div>
    <div class="card" id="tn-list">${loadingHtml()}</div>`;
  document.getElementById('tn-add').addEventListener('click', () => openTrainingEditor(null));
  document.getElementById('tn-filter').addEventListener('change', () => {
    hubAdmin.trainingDate = val('tn-filter');
    loadTraining();
  });
  document.getElementById('tn-filter-clear').addEventListener('click', () => {
    hubAdmin.trainingDate = '';
    renderTrainingMgr();
  });
  // The team master list only feeds the editor's suggestions, so a failure
  // here costs the datalist and nothing else.
  if (!(adminState.teams || []).length) {
    try { adminState.teams = await API.get('/teams'); } catch (e) { /* free text still works */ }
  }
  await loadTraining();
}

async function loadTraining() {
  try {
    if (!adminState.venues || !adminState.venues.length) adminState.venues = await API.get('/locations');
    const q = hubAdmin.trainingDate ? '?date=' + encodeURIComponent(hubAdmin.trainingDate) : '';
    hubAdmin.training = await API.get('/training-schedule' + q);
  } catch (e) {
    const el = document.getElementById('tn-list');
    if (el) el.innerHTML = errorHtml(e.message);
    return;
  }
  renderTrainingList();
}

function renderTrainingList() {
  const el = document.getElementById('tn-list');
  if (!el) return;
  if (!hubAdmin.training.length) {
    el.innerHTML = '<div class="empty" style="padding:28px">No sessions for that selection.</div>';
    return;
  }
  el.innerHTML = hubAdmin.training.map((s) => {
    const access = (TRAINING_ACCESS.find((a) => a.v === s.accessType) || {}).label || s.accessType;
    return `<div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title">${hubBadge(s.status)}<span>${esc(s.teamName)}</span>
          <span class="badge badge-blue">${esc(access)}</span></div>
        <div class="mgr-sub">${esc(s.date)} · ${esc(s.startTime || '—')}${s.endTime ? `–${esc(s.endTime)}` : ''} · ${esc(venueName(s.locationId))}</div>
        ${s.notes ? `<div class="mgr-body">${esc(s.notes)}</div>` : ''}
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit-tn="${esc(s.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del-tn="${esc(s.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit-tn]').forEach((b) =>
    b.addEventListener('click', () => openTrainingEditor(hubAdmin.training.find((s) => s.id === b.dataset.editTn))));
  el.querySelectorAll('[data-del-tn]').forEach((b) =>
    b.addEventListener('click', () => deleteTraining(b.dataset.delTn)));
}

function openTrainingEditor(item) {
  const ed = document.getElementById('tn-editor');
  const it = item || {
    date: hubAdmin.trainingDate || '', startTime: '', endTime: '', teamName: '',
    locationId: '', accessType: 'FIRST_15_MIN', notes: '', status: 'SCHEDULED',
  };
  const sites = (adminState.venues || []).filter((v) => v.type === 'Training');
  const teams = (adminState.teams || []).map((t) => t.name).filter(Boolean);
  ed.innerHTML = `<div class="editor">
    ${sites.length ? '' : `<p class="note">${ICONS.alert}<span>No venues of type <strong>Training</strong> yet —
      add one under Venues &amp; Stadiums first.</span></p>`}
    <div class="row2">
      <div class="field"><label for="tn-date">Date</label>
        <input class="input" id="tn-date" type="date" value="${esc(it.date)}"></div>
      <div class="field"><label for="tn-team">Team</label>
        <input class="input" id="tn-team" value="${esc(it.teamName)}" placeholder="e.g. Saudi Arabia"
          list="tn-team-list"><datalist id="tn-team-list">${teams.map((t) => `<option value="${esc(t)}"></option>`).join('')}</datalist></div>
    </div>
    <div class="row2">
      <div class="field"><label for="tn-start">Start time</label>
        <input class="input" id="tn-start" type="time" value="${esc(it.startTime || '')}"></div>
      <div class="field"><label for="tn-end">End time <span class="hint">— optional</span></label>
        <input class="input" id="tn-end" type="time" value="${esc(it.endTime || '')}"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="tn-site">Training site</label>
        <select class="select" id="tn-site">
          <option value="" ${it.locationId ? '' : 'selected'} disabled>Choose a site…</option>
          ${sites.map((v) => `<option value="${esc(v.id)}" ${v.id === it.locationId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="tn-access">Media access</label>
        <select class="select" id="tn-access">
          ${TRAINING_ACCESS.map((a) => `<option value="${a.v}" ${a.v === it.accessType ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}
        </select></div>
    </div>
    <div class="field"><label for="tn-status">Status</label>
      <select class="select" id="tn-status">
        ${TRAINING_STATUSES.map((s) => `<option value="${s}" ${s === it.status ? 'selected' : ''}>${s}</option>`).join('')}
      </select></div>
    <div class="field"><label for="tn-notes">Notes</label>
      <textarea class="textarea" id="tn-notes" placeholder="Access details, media entrance…">${esc(it.notes || '')}</textarea></div>
    ${translationsBlock('tn-tr', [
      { key: 'teamName', label: 'Team', multiline: false },
      { key: 'notes', label: 'Notes', multiline: true },
    ], it)}
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" id="tn-cancel">Cancel</button>
      <button class="btn btn-primary btn-sm" id="tn-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add session'}</span></button>
    </div>
  </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('tn-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('tn-save').addEventListener('click', () => saveTraining(item ? item.id : null));
  document.getElementById('tn-date').focus();
}

async function saveTraining(id) {
  const payload = {
    date: val('tn-date').trim(),
    startTime: val('tn-start').trim(),
    endTime: val('tn-end').trim(),
    teamName: val('tn-team').trim(),
    locationId: val('tn-site'),
    accessType: val('tn-access'),
    status: val('tn-status'),
    notes: val('tn-notes').trim(),
    translations: readTranslationsBlock('tn-tr'),
  };
  if (!payload.date) { toast('Please choose a date.', 'error'); return; }
  if (!payload.teamName) { toast('Please name the team.', 'error'); return; }
  if (!payload.locationId) { toast('Please choose a training site.', 'error'); return; }
  try {
    if (id) await API.put('/training-schedule/' + encodeURIComponent(id), payload, true);
    else await API.post('/training-schedule', payload, true);
    document.getElementById('tn-editor').innerHTML = '';
    const liveNote = Admin.isEditor() ? ' — now live in the app' : '';
    toast((id ? 'Session saved' : 'Session added') + liveNote + '.', 'success');
    await loadTraining();
  } catch (e) { handleAdminErr(e); }
}

async function deleteTraining(id) {
  if (!confirm('Delete this training session?')) return;
  try {
    await API.del('/training-schedule/' + encodeURIComponent(id), true);
    toast('Deleted.', 'success');
    await loadTraining();
  } catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   NEWS DOCUMENTS — PDF / Word stored as bytes in the database
   -----------------------------------------------------------------------------
   The news editor in admin.js owns images, which ride along in the news row as
   base64 data URLs. Documents cannot: a 6 MB press release would be re-read on
   every feed load, so it is uploaded on its own to
   POST /api/news/:id/attachments and lives in news_attachments.

   That endpoint needs a news id, so documents can only be managed on an update
   that has already been published once. The section below says so plainly
   rather than offering an upload that would 404.
   ========================================================================== */

const DOC_ACCEPT = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf', '.doc', '.docx',
].join(',');
const DOC_MAX_BYTES = 8 * 1024 * 1024;
const DOC_MAX_PER_NEWS = 6;

/** The editor's Documents block. `newsId` is '' for an unsaved item. */
function newsDocsSectionHtml(newsId) {
  if (!newsId) {
    return `<div class="field"><label>Documents <span class="hint">— PDF or Word</span></label>
      <div class="doc-empty">${ICONS.file}<span>Publish this update first, then reopen it to attach documents.</span></div>
    </div>`;
  }
  return `<div class="field">
    <label>Documents <span class="hint">— PDF or Word · up to ${DOC_MAX_PER_NEWS} · max 8 MB each · saved immediately</span></label>
    <div class="doc-editor" data-news="${esc(newsId)}">
      <div class="doc-list" id="nd-list">${loadingHtml()}</div>
      <label class="btn btn-ghost btn-sm att-add">${ICONS.paperclip}<span>Upload a document</span>
        <input type="file" id="nd-input" accept="${esc(DOC_ACCEPT)}" hidden>
      </label>
    </div>
  </div>`;
}

/** Wire the block and load what is already attached. Safe to call with ''. */
function wireNewsDocs(newsId) {
  if (!newsId) return;
  const input = document.getElementById('nd-input');
  if (input) input.addEventListener('change', (e) => uploadNewsDocs(newsId, e));
  loadNewsDocs(newsId);
}

async function loadNewsDocs(newsId) {
  const el = document.getElementById('nd-list');
  if (!el) return;
  let list;
  try {
    list = await API.get(`/news/${encodeURIComponent(newsId)}/attachments`);
  } catch (e) {
    el.innerHTML = errorHtml(e.message);
    return;
  }
  renderNewsDocs(newsId, list);
}

function renderNewsDocs(newsId, list) {
  const el = document.getElementById('nd-list');
  if (!el) return;
  if (!list.length) { el.innerHTML = '<div class="doc-none">No documents attached.</div>'; return; }
  el.innerHTML = list.map((d) => `<div class="doc-row">
    ${ICONS.file}
    <a class="doc-name" href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.name)}</a>
    <span class="doc-size">${esc(fmtBytes(d.size))}</span>
    <button class="btn btn-danger btn-icon" title="Remove" data-doc-del="${esc(d.id)}">${ICONS.trash}</button>
  </div>`).join('');
  el.querySelectorAll('[data-doc-del]').forEach((b) =>
    b.addEventListener('click', () => deleteNewsDoc(newsId, b.dataset.docDel)));
}

function readFileBase64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    // The server accepts a data: URL as readily as bare base64, so the free
    // FileReader output goes straight across.
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}

async function uploadNewsDocs(newsId, e) {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  for (const f of files) {
    if (f.size > DOC_MAX_BYTES) { toast(`“${f.name}” is too large (max 8 MB).`, 'error'); continue; }
    let dataBase64;
    try { dataBase64 = await readFileBase64(f); }
    catch (err) { toast(`Could not read “${f.name}”.`, 'error'); continue; }
    try {
      await API.post(`/news/${encodeURIComponent(newsId)}/attachments`,
        { name: f.name, type: f.type || '', dataBase64 }, true);
      toast(`“${f.name}” uploaded.`, 'success');
    } catch (err) {
      // The server sniffs the bytes rather than trusting the browser's guess,
      // so a mismatch is worth naming instead of a generic failure.
      if (err.code === 'FILE_TYPE_MISMATCH' || err.code === 'UNSUPPORTED_FILE_TYPE') {
        toast(`“${f.name}” is not a PDF or Word document.`, 'error');
      } else if (err.code === 'EXTENSION_MISMATCH') {
        toast(`“${f.name}” does not match its contents — check the file extension.`, 'error');
      } else {
        handleAdminErr(err);
      }
    }
  }
  await loadNewsDocs(newsId);
  // The feed's metadata entries are re-derived server-side on every upload, so
  // the list behind the editor is now stale.
  if (typeof loadNews === 'function') await loadNews();
}

async function deleteNewsDoc(newsId, id) {
  if (!confirm('Remove this document? The file is deleted for good.')) return;
  try {
    await API.del(`/news/${encodeURIComponent(newsId)}/attachments/${encodeURIComponent(id)}`, true);
    toast('Document removed.', 'success');
    await loadNewsDocs(newsId);
    if (typeof loadNews === 'function') await loadNews();
  } catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   SHUTTLE TIMETABLE & SERVICE STATUS
   -----------------------------------------------------------------------------
   Departures are ordinary route fields, saved with the rest of the editor.
   Status is not: publishing one pushes a notification to every device tracking
   a departure on that route today, so it gets its own deliberate control and
   its own confirmation.
   ========================================================================== */

const HUB_TRANSPORT_STATUSES = [
  { v: 'ON_TIME', label: 'On time' },
  { v: 'DELAYED', label: 'Delayed' },
  { v: 'CANCELLED', label: 'Cancelled' },
  { v: 'SUSPENDED', label: 'Suspended' },
];
const TRANSPORT_STATUS_BADGE = {
  ON_TIME: 'badge-green', DELAYED: 'badge-amber',
  CANCELLED: 'badge-red', SUSPENDED: 'badge-gray',
};
const MAX_DEPARTURES_UI = 60;

/** Timetable rows for the route editor. Blank is fine — the board hides. */
function departuresEditorHtml(departures) {
  const rows = (departures || []).map((d, i) => departureRowEditorHtml(d, i)).join('');
  return `<div class="field">
    <label>Departure board <span class="hint">— exact times a journalist can set a reminder for · up to ${MAX_DEPARTURES_UI}</span></label>
    <div class="dep-editor">
      <div id="dep-rows">${rows}</div>
      <button type="button" class="btn btn-ghost btn-sm" id="dep-add">${ICONS.plus}<span>Add a departure</span></button>
    </div>
  </div>`;
}

function departureRowEditorHtml(d, i) {
  const it = d || { time: '', note: '', id: '' };
  return `<div class="dep-edit-row" data-dep-row>
    <input class="input dep-edit-time" type="time" value="${esc(it.time || '')}" data-dep-time>
    <input class="input dep-edit-note" value="${esc(it.note || '')}" placeholder="Bay, service note…" data-dep-note>
    <input type="hidden" value="${esc(it.id || '')}" data-dep-id>
    <button type="button" class="btn btn-ghost btn-icon" title="Remove" data-dep-rm>${ICONS.close}</button>
  </div>`;
}

function wireDeparturesEditor() {
  const rows = document.getElementById('dep-rows');
  const add = document.getElementById('dep-add');
  if (!rows || !add) return;
  const bindRemove = (row) => {
    const b = row.querySelector('[data-dep-rm]');
    if (b) b.addEventListener('click', () => row.remove());
  };
  rows.querySelectorAll('[data-dep-row]').forEach(bindRemove);
  add.addEventListener('click', () => {
    if (rows.querySelectorAll('[data-dep-row]').length >= MAX_DEPARTURES_UI) {
      toast(`Up to ${MAX_DEPARTURES_UI} departures per route.`, 'error');
      return;
    }
    const wrap = document.createElement('div');
    wrap.innerHTML = departureRowEditorHtml(null, 0);
    const row = wrap.firstElementChild;
    rows.appendChild(row);
    bindRemove(row);
    const t = row.querySelector('[data-dep-time]');
    if (t) t.focus();
  });
}

/**
 * Read the timetable back. An existing row keeps its id so a reminder someone
 * already set still points at the same departure; a new row leaves the id
 * blank and the server derives one from the time.
 */
function readDeparturesEditor() {
  const rows = document.getElementById('dep-rows');
  if (!rows) return [];
  const out = [];
  rows.querySelectorAll('[data-dep-row]').forEach((row) => {
    const time = (row.querySelector('[data-dep-time]').value || '').trim();
    if (!time) return;
    const note = (row.querySelector('[data-dep-note]').value || '').trim();
    const id = (row.querySelector('[data-dep-id]').value || '').trim();
    out.push(id ? { id, time, note } : { time, note });
  });
  return out;
}

/** The status line shown on a route in the manager list. */
function routeStatusLineHtml(route) {
  const status = route.status || 'ON_TIME';
  const cls = TRANSPORT_STATUS_BADGE[status] || 'badge-gray';
  const label = (HUB_TRANSPORT_STATUSES.find((s) => s.v === status) || {}).label || status;
  const deps = (route.departures || []).length;
  return `<span class="badge ${cls}"><span class="dot"></span>${esc(label)}</span>
    ${route.statusNote ? `<span class="faint">${esc(route.statusNote)}</span>` : ''}
    ${deps ? `<span class="faint">${esc(String(deps))} departure${deps === 1 ? '' : 's'}</span>` : ''}`;
}

/** Status editor, rendered into the transport manager's editor slot. */
function openRouteStatusEditor(route) {
  const ed = document.getElementById('tr-editor');
  if (!ed || !route) return;
  const status = route.status || 'ON_TIME';
  ed.innerHTML = `<div class="editor">
    <div class="hub-fix-editor-h">${ICONS.bell}<strong>Service status</strong><span class="faint">${esc(route.route)}</span></div>
    <p class="note">${ICONS.alert}<span>Publishing a <strong>change</strong> alerts every device tracking a departure on this
      route today. Saving the same status twice sends nothing, so correcting the note is safe.</span></p>
    <div class="row2">
      <div class="field"><label for="rs-status">Status</label>
        <select class="select" id="rs-status">
          ${HUB_TRANSPORT_STATUSES.map((s) => `<option value="${s.v}" ${s.v === status ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="rs-note">Note <span class="hint">— shown with the status</span></label>
        <input class="input" id="rs-note" value="${esc(route.statusNote || '')}" placeholder="e.g. 20 min delay on Northern Ring Road"></div>
    </div>
    ${route.statusUpdatedAt ? `<div class="mgr-sub">Last published ${esc(relTime(route.statusUpdatedAt))}</div>` : ''}
    <div class="editor-actions">
      <button class="btn btn-ghost btn-sm" id="rs-cancel">Cancel</button>
      <button class="btn btn-primary btn-sm" id="rs-save">${ICONS.bell}<span>Publish status</span></button>
    </div>
  </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('rs-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('rs-save').addEventListener('click', () => publishRouteStatus(route));
}

async function publishRouteStatus(route) {
  const status = val('rs-status');
  const statusNote = val('rs-note').trim();
  const changed = status !== (route.status || 'ON_TIME');
  if (changed && status !== 'ON_TIME'
    && !confirm(`Publish “${status}” for ${route.route}? Everyone tracking a departure today is alerted.`)) return;
  try {
    const r = await API.post(`/admin/transport/${encodeURIComponent(route.id)}/status`, { status, statusNote }, true);
    const sent = (r.push && r.push.sent) || 0;
    toast(sent ? `Status published — alerted ${sent} device(s).` : 'Status published.', 'success');
    document.getElementById('tr-editor').innerHTML = '';
    if (typeof loadTransport === 'function') await loadTransport();
  } catch (e) { handleAdminErr(e); }
}
