'use strict';

/* =============================================================================
   Admin dashboard — Client Hub sections.
   -----------------------------------------------------------------------------
   Kept in its own file rather than bolted onto admin.js, which is already the
   largest script in the project. admin.js owns the shell (login, nav, role
   gating, teardown) and dispatches into the renderers below; everything here
   is self-contained and reads admin.js's helpers at call time, because this
   file loads after it.

   Two sections, admin-key only:

     Clients     — client profiles as synced from the MEO Desk Portal, read-only
                   while MEO is connected (desks correct them in the portal).
     Training    — the training-site timetable the client app shows under the
                   press conferences.

   Match tickets and parking permits have no screen here: clients file them
   into the MEO Desk Portal's queues and AFC decides them in the Central
   Dashboard. There are no profile correction requests either.
   ========================================================================== */

// The nav entries for these sections live in ADMIN_TABS in admin.js, which
// owns the shell; renderPanel() dispatches into the renderers below.
const hubAdmin = {
  profile: null,          // the client profile currently open
  profileAcr: '',
  training: [],
  trainingDate: '',
};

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

function hubBadge(status) {
  return `<span class="badge ${HUB_BADGE[status] || 'badge-gray'}"><span class="dot"></span>${esc(status || '')}</span>`;
}

/* =============================================================================
   CLIENT PROFILES — the MEO record as the Hub last synced it
   ========================================================================== */

// With the MEO Desk Portal connected (production) a profile is MEO's record:
// shown here read-only, refreshed when opened, corrected only at a Media
// Operations Desk or by the VMM in the portal. Without MEO (a local setup) an
// admin still creates and edits profiles here, because the login fallback
// matches against them.

async function renderClientsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head"><h2>Client profiles</h2></div>
    <p class="mgr-note">${ICONS.info}<span>Profiles come from the <strong>MEO Desk Portal</strong> and stay in step with it:
      name, category, agency, locker, welcome gift and photo bib are copied from MEO, and a signed-in client's
      copy is refreshed within a minute of any change. Clients cannot change their profile — a Media Operations
      Desk or the VMM corrects it in the portal.</span></p>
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
  let r;
  try {
    r = await API.get('/admin/client-profiles/' + encodeURIComponent(acr), true);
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
  hubAdmin.profile = r.profile;
  if (r.meoManaged) {
    body.innerHTML = clientProfileReadOnlyHtml(r.profile, acr, r.missingInMeo) + clientPasswordSectionHtml(r.hasPassword);
    wireClientPasswordReset(acr);
    return;
  }
  body.innerHTML = clientProfileFormHtml(r.profile, acr) + clientPasswordSectionHtml(r.hasPassword);
  wireClientProfileForm(acr);
  wireClientPasswordReset(acr);
}

/**
 * My Hub sign-in state. A client signs in the first time with email +
 * accreditation number and then creates a password; after that only the
 * password works. A client who forgot it cannot reset it themselves, so the
 * reset is here: it deletes the password and signs them out everywhere.
 */
function clientPasswordSectionHtml(hasPassword) {
  return `<div class="editor" id="cp-password">
    <div class="hub-fix-editor-h">${ICONS.lock}<strong>My Hub sign-in</strong>
      ${hasPassword ? '<span class="badge badge-green">Password set</span>' : '<span class="badge badge-amber">No password yet</span>'}</div>
    <p class="mgr-note">${ICONS.info}<span>${hasPassword
      ? 'This client signs in with their email and password. If they forgot it, reset it here: they are signed out on every device, sign in once more with their email and accreditation number, and create a new password.'
      : 'This client has not created a password yet. Their next sign-in uses their email and accreditation number, then asks them to create one.'}</span></p>
    ${hasPassword ? `<div class="editor-actions">
      <button class="btn btn-danger btn-sm" id="cp-pw-reset">${ICONS.lock}<span>Reset password</span></button>
    </div>` : ''}
  </div>`;
}

function wireClientPasswordReset(acr) {
  const btn = document.getElementById('cp-pw-reset');
  if (btn) btn.addEventListener('click', () => resetClientPassword(acr));
}

async function resetClientPassword(acr) {
  if (!(await askConfirm({ tone: 'warning', title: `Reset the My Hub password for ${acr}?`, body: 'They are signed out on every device and must sign in with their email and accreditation number, then create a new password.', confirmLabel: 'Reset password' }))) return;
  const btn = document.getElementById('cp-pw-reset');
  if (btn) btn.disabled = true;
  try {
    await API.del('/admin/client-profiles/' + encodeURIComponent(acr) + '/password', true);
    toast('Password reset. The client signs in next with their email and accreditation number.', 'success');
    const sec = document.getElementById('cp-password');
    if (sec) sec.outerHTML = clientPasswordSectionHtml(false);
  } catch (e) {
    if (btn) btn.disabled = false;
    handleAdminErr(e);
  }
}

/** The synced MEO record, read-only (MEO connected). */
function clientProfileReadOnlyHtml(p, acr, missingInMeo) {
  const row = (label, value, mono) => `<div class="field"><span class="label">${esc(label)}</span>
    <div class="field-static ${mono ? 'mono' : ''}">${esc(value || '—')}</div></div>`;
  return `<div class="editor">
    <div class="hub-fix-editor-h">${ICONS.users}<strong>${esc(p.fullName || acr)}</strong>
      <span class="mono faint">${esc(acr)}</span>
      ${missingInMeo ? '<span class="badge badge-red">No longer in MEO</span>' : '<span class="badge badge-green">Synced from MEO</span>'}</div>
    <div class="row2">${row('Email', p.email)}${row('Category', p.category)}</div>
    <div class="row2">${row('Organisation', p.organization)}${row('Photographer', p.isPhotographer ? 'Yes' : 'No')}</div>
    <div class="row2">${row('Locker', p.lockerCode ? `${p.lockerCode}${p.lockerVenueId ? ` (${p.lockerVenueId})` : ''}` : 'Not assigned', true)}${row('Photo bib', p.photoBibNumber || 'Not issued', true)}</div>
    <div class="row2">${row('Welcome gift', p.giftCollected ? 'Collected' : 'Not collected')}${row('Last sync', p.meoSyncedAt ? fmtDateTime(p.meoSyncedAt) : '')}</div>
    <p class="mgr-note">${ICONS.info}<span>To change anything, correct the profile in the MEO Desk Portal; it shows here on the next sync.</span></p>
  </div>`;
}

/** Create / edit form — only without MEO (local setups). */
function clientProfileFormHtml(p, acr) {
  const isNew = !p;
  const prof = p || {};
  return `<div class="editor">
    <div class="hub-fix-editor-h">${ICONS.users}<strong>${isNew ? 'New profile' : esc(prof.fullName || acr)}</strong>
      <span class="mono faint">${esc(acr)}</span>
      ${isNew ? '<span class="badge badge-amber">Not in the Hub yet</span>' : ''}</div>

    <p class="note">${ICONS.alert}<span>The MEO Desk Portal is not connected on this server, so profiles are kept here by hand.
      Once MEO is connected they come from the portal and this form is read-only.</span></p>

    <div class="row2">
      <div class="field"><label for="cp-email">Email <span class="hint">— half of the client's sign-in</span></label>
        <input class="input" id="cp-email" value="${esc(prof.email || '')}" placeholder="name@agency.com"></div>
      <div class="field"><label for="cp-name">Full name</label>
        <input class="input" id="cp-name" value="${esc(prof.fullName || '')}" placeholder="As accredited"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="cp-org">Organisation</label>
        <input class="input" id="cp-org" value="${esc(prof.organization || '')}"></div>
      <div class="field"><label for="cp-cat">Category</label>
        <input class="input" id="cp-cat" value="${esc(prof.category || '')}" placeholder="PRE / PHO / NRH…"></div>
    </div>
    <div class="row2">
      <div class="field"><label for="cp-locker">Locker</label>
        <input class="input mono" id="cp-locker" value="${esc(prof.lockerCode || '')}" placeholder="e.g. M096"></div>
      <div class="field"><label for="cp-bib">Photo bib number</label>
        <input class="input mono" id="cp-bib" value="${esc(prof.photoBibNumber || '')}" placeholder="e.g. 114"></div>
    </div>
    <div class="row2">
      <div class="field"><label>Photographer</label>
        <div class="check-row"><input type="checkbox" id="cp-photo" ${prof.isPhotographer ? 'checked' : ''}>
          <label for="cp-photo">Eligible for pitch positions and a photo bib</label></div></div>
      <div class="field"><label>Welcome gift</label>
        <div class="check-row"><input type="checkbox" id="cp-gift" ${prof.giftCollected ? 'checked' : ''}>
          <label for="cp-gift">Collected${prof.giftCollectedAt ? ` · ${esc(fmtDateTime(prof.giftCollectedAt))}` : ''}</label></div></div>
    </div>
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
  const payload = {
    email: val('cp-email').trim(),
    fullName: val('cp-name').trim(),
    organization: val('cp-org').trim(),
    category: val('cp-cat').trim(),
    isPhotographer: document.getElementById('cp-photo').checked,
    giftCollected: document.getElementById('cp-gift').checked,
    lockerCode: val('cp-locker').trim(),
    photoBibNumber: val('cp-bib').trim(),
  };
  try {
    const r = await API.put('/admin/client-profiles/' + encodeURIComponent(acr), payload, true);
    hubAdmin.profile = r.profile;
    toast('Profile saved.', 'success');
    const sec = document.getElementById('cp-password');
    document.getElementById('cp-body').innerHTML = clientProfileFormHtml(r.profile, acr) + (sec ? sec.outerHTML : clientPasswordSectionHtml(false));
    wireClientProfileForm(acr);
    wireClientPasswordReset(acr);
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
   REQUEST MESSAGES
   -----------------------------------------------------------------------------
   The notes My Hub shows in a highlighted box right above each Send button
   (meal voucher, match ticket request, stadium parking request). They are UI
   strings (note.*), so they live in THEME.uiStrings next to every other
   override and follow the second language picked in Design › Languages. Only
   text that differs from the shipped default is stored.
   ========================================================================== */

const REQUEST_MESSAGES = [
  { key: 'note.meals', title: 'Meal vouchers', where: 'My Hub › Meals, above “Generate voucher”' },
  { key: 'note.tickets', title: 'Match ticket requests', where: 'My Hub › Tickets, above “Send request” on the seat map' },
  { key: 'note.parking', title: 'Stadium parking requests', where: 'My Hub › Parking, above “Send request”' },
];

async function renderRequestMessagesMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = loadingHtml();
  try { adminState.theme = await API.get('/theme'); } catch (e) { panel.innerHTML = errorHtml(e.message); return; }
  const ov = adminState.theme.uiStrings || {};
  const sl = adminState.theme.secondLanguage || '';
  const slLang = langByCode(sl);
  const dir = slLang && slLang.rtl ? ' dir="rtl"' : '';
  const value = (key, lang) => (ov[key] && ov[key][lang]) || (UI_STRINGS[key] && UI_STRINGS[key][lang]) || '';

  panel.innerHTML = `
    <div class="admin-head"><h2>Request messages</h2></div>
    <p class="mgr-note">${ICONS.info}<span>These messages show in a highlighted box right above the Send button in My Hub,
      so clients read them before a request goes out. ${sl
        ? `The ${esc(slLang ? slLang.name : sl.toUpperCase())} text shows under the English one.`
        : 'To add a translation, pick a second language in Design › Languages.'}</span></p>
    ${REQUEST_MESSAGES.map((m) => `
      <div class="editor" data-msg="${esc(m.key)}">
        <div class="hub-fix-editor-h">${ICONS.info}<strong>${esc(m.title)}</strong><span class="faint">${esc(m.where)}</span></div>
        <div class="field"><label>English</label>
          <textarea class="textarea" rows="3" maxlength="600" data-lang="en">${esc(value(m.key, 'en'))}</textarea></div>
        ${sl ? `<div class="field"><label>${esc(slLang ? slLang.name : sl.toUpperCase())}</label>
          <textarea class="textarea" rows="3" maxlength="600" data-lang="${esc(sl)}"${dir}>${esc(value(m.key, sl))}</textarea></div>` : ''}
        <div class="editor-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-msg-reset>Reset to default</button>
        </div>
      </div>`).join('')}
    <div class="editor-actions">
      <button class="btn btn-primary" id="msg-save">${ICONS.check}<span>Save messages</span></button>
    </div>`;

  panel.querySelectorAll('[data-msg-reset]').forEach((b) => b.addEventListener('click', () => {
    const box = b.closest('[data-msg]');
    box.querySelectorAll('textarea').forEach((ta) => {
      ta.value = (UI_STRINGS[box.dataset.msg] && UI_STRINGS[box.dataset.msg][ta.dataset.lang]) || '';
    });
  }));
  document.getElementById('msg-save').addEventListener('click', saveRequestMessages);
}

async function saveRequestMessages() {
  const btn = document.getElementById('msg-save');
  // Start from the stored overrides so every other UI string is kept, then
  // replace just these keys (an empty or default value means "use the default").
  const next = { ...((adminState.theme && adminState.theme.uiStrings) || {}) };
  document.querySelectorAll('#panel [data-msg]').forEach((box) => {
    const key = box.dataset.msg;
    const entry = {};
    box.querySelectorAll('textarea').forEach((ta) => {
      const v = ta.value.trim();
      const def = (UI_STRINGS[key] && UI_STRINGS[key][ta.dataset.lang]) || '';
      if (v && v !== def) entry[ta.dataset.lang] = v;
    });
    // Keep a stored translation for a language not on screen right now.
    const kept = { ...(next[key] || {}) };
    box.querySelectorAll('textarea').forEach((ta) => { delete kept[ta.dataset.lang]; });
    const merged = { ...kept, ...entry };
    if (Object.keys(merged).length) next[key] = merged; else delete next[key];
  });
  btn.disabled = true;
  try {
    const saved = await API.put('/theme', { uiStrings: next }, true);
    adminState.theme = saved;
    THEME = saved;
    try { localStorage.setItem(THEME_CACHE_KEY, JSON.stringify(saved)); } catch (e) { /* ignore */ }
    toast('Messages saved. My Hub shows them on the next screen load.', 'success');
  } catch (e) {
    handleAdminErr(e);
  } finally {
    btn.disabled = false;
  }
}

/* =============================================================================
   TICKET ALERTS
   -----------------------------------------------------------------------------
   Push notifications about match tickets, to My Hub clients who switched them
   on in My Hub › Tickets (src/ticket-alerts.js). They go out in the MEO
   priority order: P1 (the two competing MAs) first, then P2, P3 and P4, each
   tier one gap after the one before. Stored as THEME.ticketAlerts.
   ========================================================================== */

async function renderTicketAlertsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = loadingHtml();
  let pushStatus = null;
  try {
    adminState.theme = await API.get('/theme');
    pushStatus = await API.get('/admin/push/status', true).catch(() => null);
  } catch (e) { panel.innerHTML = errorHtml(e.message); return; }
  const a = adminState.theme.ticketAlerts || {};
  const on = (v) => (v === false ? '' : 'checked');
  const wave = Number.isFinite(Number(a.waveMinutes)) && a.waveMinutes !== undefined ? Number(a.waveMinutes) : 30;
  const configured = !pushStatus || pushStatus.configured;

  panel.innerHTML = `
    <div class="admin-head"><h2>Ticket alerts</h2></div>
    <p class="mgr-note">${ICONS.info}<span>Push notifications about match tickets, for clients who switch on
      “Match ticket alerts” in My Hub › Tickets. They go out in priority order: <strong>P1</strong> (the two
      competing MAs) first, then <strong>P2</strong> (host and the rest of the group, or the next opponent),
      <strong>P3</strong> (other tournament MAs) and <strong>P4</strong> (everyone else). Tiers come from each
      agency’s Country / MA in the MEO Desk Portal.</span></p>
    ${configured ? '' : `<p class="mgr-note">${ICONS.info}<span><strong>Push is not configured on this server</strong>
      (VAPID keys), so no alert can be sent until it is.</span></p>`}
    <div class="editor">
      <label class="switch"><input type="checkbox" id="ta-enabled" ${on(a.enabled)}><span>Send match ticket alerts</span></label>
      <label class="switch"><input type="checkbox" id="ta-opening" ${on(a.opening)}><span>Requests are open
        <span class="hint">— when a match’s request window opens (48 h before kick-off), to clients who can request it and have not yet</span></span></label>
      <label class="switch"><input type="checkbox" id="ta-decisions" ${on(a.decisions)}><span>Request decided
        <span class="hint">— when AFC approves (with the seat) or declines the client’s request</span></span></label>
      <div class="field"><label for="ta-wave">Gap between tiers (minutes)</label>
        <input class="input" id="ta-wave" type="number" min="0" max="240" step="5" value="${esc(String(wave))}" style="max-width:9rem">
        <p class="hint" id="ta-example"></p></div>
      <div class="editor-actions">
        <button class="btn btn-primary" id="ta-save">${ICONS.check}<span>Save alert settings</span></button>
      </div>
    </div>
    ${pushStatus ? `<p class="faint">${pushStatus.ticketAlertClients || 0} client(s) have alerts on, on
      ${pushStatus.ticketAlertDevices || 0} device(s).</p>` : ''}`;

  const example = () => {
    const g = Math.max(0, Math.round(Number(document.getElementById('ta-wave').value) || 0));
    document.getElementById('ta-example').textContent = g === 0
      ? 'All tiers at once, P1 first.'
      : `P1 at once, P2 after ${g} min, P3 after ${2 * g} min, P4 after ${3 * g} min.`;
  };
  document.getElementById('ta-wave').addEventListener('input', example);
  example();
  document.getElementById('ta-save').addEventListener('click', saveTicketAlerts);
}

async function saveTicketAlerts() {
  const btn = document.getElementById('ta-save');
  const wave = Number(document.getElementById('ta-wave').value);
  if (!Number.isFinite(wave) || wave < 0 || wave > 240) {
    toast('The gap between tiers must be 0 to 240 minutes.', 'error');
    return;
  }
  btn.disabled = true;
  try {
    const saved = await API.put('/theme', {
      ticketAlerts: {
        enabled: document.getElementById('ta-enabled').checked,
        opening: document.getElementById('ta-opening').checked,
        decisions: document.getElementById('ta-decisions').checked,
        waveMinutes: Math.round(wave),
      },
    }, true);
    adminState.theme = saved;
    THEME = saved;
    try { localStorage.setItem(THEME_CACHE_KEY, JSON.stringify(saved)); } catch (e) { /* ignore */ }
    toast('Alert settings saved.', 'success');
  } catch (e) {
    handleAdminErr(e);
  } finally {
    btn.disabled = false;
  }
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
  if (!(await askConfirm({ title: 'Delete this training session?', confirmLabel: 'Delete' }))) return;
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
  if (!(await askConfirm({ title: 'Remove this document?', body: 'The file is deleted for good.', confirmLabel: 'Remove' }))) return;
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
    && !(await askConfirm({ tone: 'warning', title: `Publish “${status}” for ${route.route}?`, body: 'Everyone tracking a departure today is alerted.', confirmLabel: 'Publish' }))) return;
  try {
    const r = await API.post(`/admin/transport/${encodeURIComponent(route.id)}/status`, { status, statusNote }, true);
    const sent = (r.push && r.push.sent) || 0;
    toast(sent ? `Status published — alerted ${sent} device(s).` : 'Status published.', 'success');
    document.getElementById('tr-editor').innerHTML = '';
    if (typeof loadTransport === 'function') await loadTransport();
  } catch (e) { handleAdminErr(e); }
}
