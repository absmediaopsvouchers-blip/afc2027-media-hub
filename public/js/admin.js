'use strict';

/* =============================================================================
   Admin & Catering dashboard
     • Overview   — counters, charts, CSV export, auto-refreshing live feed
     • Redeemer   — catering staff: scan QR / type ID to validate & redeem
     • Venues     — add / edit / delete tournament venues (drives allocation)
     • News       — add / edit / delete news items
     • Press      — add / edit / delete press conferences
   Protected by a shared admin key (sent as the x-admin-key header).
   ========================================================================== */

// Tabs are grouped into four operational sections so the dashboard stays
// legible as new managers are added. `group` drives the section header in the
// nav; `id` still maps 1:1 to a render function in renderPanel().
const ADMIN_GROUPS = [
  { id: 'master',  label: 'Master Data & Venues' },
  { id: 'catering', label: 'Catering & Vouchers' },
  { id: 'content', label: 'Content & Schedule' },
  { id: 'hub',     label: 'Client Hub' },
  { id: 'access',  label: 'User Access & Roles' },
  { id: 'system',  label: 'System' },
];
const ADMIN_TABS = [
  { id: 'overview',  label: 'Overview',    group: 'catering' },
  { id: 'redeem',    label: 'Redeemer',    group: 'catering' },
  { id: 'quotas',    label: 'Quotas',      group: 'catering' },
  { id: 'venues',    label: 'Venues & Stadiums', group: 'master' },
  { id: 'matchdays', label: 'Matchdays',   group: 'master' },
  { id: 'teams',     label: 'Teams',       group: 'master' },
  { id: 'rooms',     label: 'PC Rooms',    group: 'master' },
  { id: 'categories', label: 'Categories', group: 'master' },
  { id: 'news',      label: 'News',        group: 'content' },
  { id: 'press',     label: 'Press',       group: 'content' },
  { id: 'transport', label: 'Transport',   group: 'content' },
  { id: 'training',  label: 'Training Schedule', group: 'content' },
  // Client Hub — rendered by public/js/admin-hub.js.
  { id: 'clients',   label: 'Client Profiles', group: 'hub' },
  { id: 'hubmessages', label: 'Request Messages', group: 'hub' },
  { id: 'hubalerts', label: 'Ticket Alerts', group: 'hub' },
  { id: 'staff',     label: 'Staff Accounts', group: 'access' },
  { id: 'apptabs',   label: 'App Tabs',    group: 'system' },
  { id: 'design',    label: 'Design',      group: 'system' },
  { id: 'reset',     label: 'Reset',       group: 'system' },
];
const STAFF_ROLES = [
  { v: 'volunteer', label: 'Volunteer' },
  { v: 'caterer', label: 'Caterer' },
];
const NEWS_CATS = ['Announcement', 'Alert', 'Operations', 'Transport', 'Catering'];
const PC_STATUS = ['Scheduled', 'Live', 'Delayed', 'Concluded'];
const PC_ROOMS = ['PC Room 1', 'PC Room 2', 'Main Auditorium', 'Mixed Zone'];
const VENUE_TYPES = [
  { v: 'MMC', label: 'Main Media Centre' },
  { v: 'Stadium', label: 'Stadium' },
  { v: 'Training', label: 'Training Site' },
];
const VENUE_TYPE_LABEL = { MMC: 'Main Media Centre', Stadium: 'Stadium', Training: 'Training Site' };
const TRANSPORT_TYPES = [
  { v: 'Stadium', label: 'Stadium shuttle' },
  { v: 'Training', label: 'Training-site shuttle' },
];

const adminState = {
  tab: 'overview',
  analytics: null,
  news: [],
  press: [],
  venues: [],
  transport: [],
  categories: [],
  teams: [],
  rooms: [],
  appTabs: [],
  staff: [],           // admin: cached list of staff accounts
  theme: null,
  pollTimer: null,
  scanner: null,       // { stream, video, timer }
  lastRedeemError: null, // last redeem-result kind ('wrong-venue' etc.) for accessibility
};

const view = () => document.getElementById('view');

/* ---- tiny local view helpers (app.js is not loaded here) ------------------ */
function loadingHtml() { return `<div class="loading"><div class="spinner"></div>Loading…</div>`; }
function errorHtml(msg) { return `<div class="alert alert-error">${ICONS.alert}<div>${esc(msg)}</div></div>`; }
function val(id) { const el = document.getElementById(id); return el ? el.value : ''; }

/**
 * Render a "Translations (2nd language)" block for a content editor.
 *   prefix — DOM id namespace unique per editor, e.g. 'ne-tr' / 'pe-tr' / 'te-tr'
 *   fields — [{key, label, multiline}] — text fields on the record that can be
 *            translated. The keys map into record.translations[lang][key].
 *   item   — the record being edited (may have .translations preloaded); '' if new.
 *
 * When the admin has picked a second language in Design Studio → Languages,
 * we surface one input per translatable field, pre-filled from
 * item.translations[secondLang]. When no second language is set, we render a
 * short hint pointing the admin at Design Studio (so they know translations
 * exist as a feature, but there's nowhere to type until they enable one).
 *
 * Reader: `readTranslationsBlock(prefix, fields)` — returns the payload shape
 * { [lang]: { [field]: text } } (or {}) suitable for POST/PUT bodies.
 */
function translationsBlock(prefix, fields, item) {
  const sl = (typeof THEME === 'object' && THEME && THEME.secondLanguage) || '';
  if (!sl) {
    return `<div class="tr-block tr-block-off">${ICONS.globe}
      <div><strong>Translations</strong> — enable a second language in Design Studio → Languages &amp; messages to add translations to this item.</div></div>`;
  }
  const langMeta = LANGUAGES.find((l) => l.code === sl);
  const langName = langMeta ? langMeta.name : sl.toUpperCase();
  const flag = langMeta ? langMeta.flag : '';
  const dir = (langMeta && langMeta.rtl) ? ' dir="rtl"' : '';
  const bucket = (item && item.translations && item.translations[sl]) || {};
  const rows = fields.map((f) => {
    const v = esc(bucket[f.key] || '');
    const id = `${prefix}-${sl}-${f.key}`;
    const input = f.multiline
      ? `<textarea class="textarea"${dir} id="${id}" data-tr-key="${esc(f.key)}" placeholder="${esc(f.label)} — ${esc(langName)}">${v}</textarea>`
      : `<input class="input"${dir} id="${id}" data-tr-key="${esc(f.key)}" value="${v}" placeholder="${esc(f.label)} — ${esc(langName)}">`;
    return `<div class="tr-field"><label>${esc(f.label)}</label>${input}</div>`;
  }).join('');
  return `<div class="tr-block" data-tr-prefix="${esc(prefix)}" data-tr-lang="${esc(sl)}">
    <div class="tr-block-h">${ICONS.globe}<span>Translations · ${flag} <strong>${esc(langName)}</strong></span>
      <span class="hint">Leave blank to skip a field.</span></div>
    ${rows}
  </div>`;
}

/** Collect translated values keyed by field into { [secondLanguage]: {...} } (or {}). */
function readTranslationsBlock(prefix) {
  const block = document.querySelector(`.tr-block[data-tr-prefix="${prefix}"]`);
  if (!block) return {};
  const lang = block.dataset.trLang;
  const out = {};
  block.querySelectorAll('[data-tr-key]').forEach((inp) => {
    const v = inp.value.trim();
    if (v) out[inp.dataset.trKey] = v;
  });
  return Object.keys(out).length ? { [lang]: out } : {};
}

/* ---- shell ---------------------------------------------------------------- */

function init() {
  // Direct-URL guard. Someone who typed or was sent /admin without a session
  // and without coming through the in-app Admin link never sees the sign-in
  // card — they land on the client app with a clean address bar. The real
  // enforcement is the key/token check on every /api/admin route; this only
  // keeps the staff entry point out of circulation.
  if (!UrlGuard.adminEntryAllowed()) { UrlGuard.redirectToRoot(); return; }
  UrlGuard.grantAdminEntry(); // keep the door open across reloads of this tab

  document.getElementById('brand-mark').innerHTML = ICONS.dash;
  wireAccountMenu();
  const logout = document.getElementById('logout-btn');
  logout.innerHTML = ICONS.logout + '<span>Lock &amp; sign out</span>';
  logout.addEventListener('click', async () => {
    closeAccountMenu();
    if (Admin.isStaff()) { try { await API.post('/admin/logout', {}, true); } catch (e) { /* non-fatal */ } }
    Admin.clear();
    teardownTransients();
    showLogin();
  });

  // Apply saved branding to the admin shell too (colours, font, logo, bg).
  // The cached theme is applied synchronously first so the sign-in card is
  // branded on its very first paint — the same "defaults + local cache"
  // pre-auth story as the Dashboard login, which cannot read Firestore until
  // someone is signed in. The live theme then refreshes the card in place.
  THEME = readCachedTheme();
  applyTheme(THEME);
  loadTheme().then(() => { applyLogo(THEME.logo); refreshLoginIdentity(); });

  if (Admin.hasSession()) showDashboard();
  else showLogin();
}

/* ---- login gate ----------------------------------------------------------- */

/* ---- account menu (app bar) ---------------------------------------------- */

/**
 * The app bar carries a single account button; identity, "Client App" and
 * "Lock & sign out" live in the dropdown it opens. Earlier the role chip,
 * venue chip, Client App link and Lock button sat side by side, which pushed
 * Lock off-screen on phones (e.g. iPhone 15 Pro Max with a long venue name).
 */
const ACCT_CHEVRON = '<svg class="acct-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';

function wireAccountMenu() {
  const btn = document.getElementById('acct-btn');
  const menu = document.getElementById('acct-menu');
  document.getElementById('client-link').innerHTML = ICONS.back + '<span>Client App</span>';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.hidden) openAccountMenu(); else closeAccountMenu();
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !document.getElementById('acct').contains(e.target)) closeAccountMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) { closeAccountMenu(); btn.focus(); }
  });
  window.addEventListener('resize', () => closeAccountMenu());
}

function openAccountMenu() {
  const menu = document.getElementById('acct-menu');
  menu.hidden = false;
  document.getElementById('acct-btn').setAttribute('aria-expanded', 'true');
  const first = menu.querySelector('.acct-item');
  if (first) first.focus({ preventScroll: true });
}

function closeAccountMenu() {
  const menu = document.getElementById('acct-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  document.getElementById('acct-btn').setAttribute('aria-expanded', 'false');
}

/**
 * Fill the account button and the identity block at the top of its menu with
 * the current role ("Editor" / "Volunteer" / staff role + venue). Full admins
 * read "Admin". Rebuilds in place; safe to call on every render.
 */
function renderAccountMenu() {
  let label = 'Admin';
  let cls = 'role-badge role-badge-admin';
  let detail = '';
  let scope = 'Full access';
  if (Admin.isStaff()) {
    const s = Admin.staff() || {};
    label = (STAFF_ROLES.find((r) => r.v === s.role) || {}).label || 'Staff';
    cls = 'role-badge role-badge-staff';
    scope = 'Venue-scoped access';
    detail = [
      s.username ? `<div class="acct-user">${esc(s.username)}</div>` : '',
      s.venueName ? `<div class="acct-venue">${ICONS.map}<span>${esc(s.venueName)}</span></div>` : '',
    ].join('');
  } else if (Admin.isEditor()) { label = 'Editor'; cls = 'role-badge role-badge-editor'; scope = 'Limited access'; }
  else if (Admin.isBroadcastVolunteer()) { label = 'Broadcast Vol.'; cls = 'role-badge role-badge-broadcast'; scope = 'Limited access'; }
  else if (Admin.isVolunteer()) { label = 'Volunteer'; cls = 'role-badge role-badge-volunteer'; scope = 'Limited access'; }

  const btn = document.getElementById('acct-btn');
  btn.innerHTML = `${ICONS.shield}<span class="acct-btn-label">${esc(label)}</span>${ACCT_CHEVRON}`;
  btn.setAttribute('aria-label', `Account menu — signed in as ${label}`);
  document.getElementById('acct-id').innerHTML = `
    <div class="acct-id-eyebrow">Signed in as</div>
    <span class="${cls}">${ICONS.shield}<span>${esc(label)}</span></span>
    ${detail ? `<div class="acct-id-detail">${detail}</div>` : ''}
    <div class="acct-id-scope">${esc(scope)}</div>`;
}

/**
 * Identity shown on the sign-in card. Mirrors the Central Dashboard's login,
 * which names the event rather than the module: the app name over the event
 * subtitle. Pre-auth this resolves from defaults plus the cached theme — the
 * live theme refreshes it in place through refreshLoginIdentity().
 */
function loginIdentity() {
  const t = (typeof THEME === 'object' && THEME) ? THEME : {};
  const logo = typeof t.logo === 'string' && t.logo.startsWith('data:') ? t.logo : '';
  return {
    name: t.appName || t.headerTitle || 'AFC Media Hub',
    sub: t.headerSubtitle || 'AFC Asian Cup 2027 · Media Operations',
    logo,
  };
}

/** Repaint the identity on an open sign-in card without touching the fields. */
function refreshLoginIdentity() {
  if (!document.getElementById('login-form')) return;
  const id = loginIdentity();
  const title = document.getElementById('login-title');
  const sub = document.getElementById('login-sub');
  const brand = document.getElementById('login-brand');
  if (title) title.textContent = id.name;
  if (sub) sub.textContent = id.sub;
  if (brand) brand.innerHTML = id.logo ? `<img src="${esc(id.logo)}" alt="">` : ICONS.shield;
}

/**
 * Full-screen sign-in, matched to the Central Dashboard's login: app chrome
 * out of the way, a branded night backdrop, a gold-contoured card carrying the
 * event identity above a gold rule, labelled fields, one inline error line and
 * a gold CTA that reports its own progress.
 *
 * `err` paints the error line. A failed attempt no longer re-renders the card,
 * so what was typed in the username survives — only the secret is cleared.
 */
function showLogin(err) {
  teardownTransients();
  closeAccountMenu();
  document.getElementById('acct').hidden = true;
  document.body.classList.add('login-mode');

  const mode = sessionStorage.getItem('mh.loginMode') === 'key' ? 'key' : 'staff';
  const isStaff = mode === 'staff';
  const id = loginIdentity();

  view().innerHTML = `
    <div class="login-screen">
      <form class="login-card" id="login-form" novalidate>
        <div class="login-brand" id="login-brand">${id.logo ? `<img src="${esc(id.logo)}" alt="">` : ICONS.shield}</div>
        <h1 class="login-title" id="login-title">${esc(id.name)}</h1>
        <p class="login-sub" id="login-sub">${esc(id.sub)}</p>
        <div class="login-rule"></div>

        <div class="login-mode-toggle" role="tablist" aria-label="Sign-in method">
          <button type="button" role="tab" data-lmode="staff" class="${isStaff ? 'active' : ''}" aria-selected="${isStaff}">${ICONS.users}<span>Staff account</span></button>
          <button type="button" role="tab" data-lmode="key" class="${!isStaff ? 'active' : ''}" aria-selected="${!isStaff}">${ICONS.lock}<span>Operator key</span></button>
        </div>

        ${isStaff ? staffLoginFieldsHtml() : keyLoginFieldsHtml()}

        <p class="login-error" id="login-error" role="alert"${err ? '' : ' hidden'}>${err ? esc(err) : ''}</p>

        <button class="btn btn-primary btn-block" id="login-btn" type="submit">${ICONS.lock}<span>${isStaff ? 'Sign in' : 'Unlock dashboard'}</span></button>

        <p class="login-foot">${isStaff
          ? 'Volunteers and caterers — use the account your venue manager issued.'
          : 'Admins and content editors — use your shared operator key.'}</p>
        <a class="login-back" href="/">${ICONS.back}<span>Back to Media Hub</span></a>
      </form>
    </div>`;

  const errEl = document.getElementById('login-error');
  const btn = document.getElementById('login-btn');
  const btnLabel = btn.querySelector('span');
  const idleLabel = btnLabel.textContent;

  const setError = (msg) => {
    errEl.textContent = msg || '';
    errEl.hidden = !msg;
  };
  const setBusy = (busy) => {
    btn.disabled = busy;
    btnLabel.textContent = busy ? 'Signing in…' : idleLabel;
  };

  document.querySelectorAll('[data-lmode]').forEach((b) => b.addEventListener('click', () => {
    sessionStorage.setItem('mh.loginMode', b.dataset.lmode);
    showLogin();
  }));

  const submit = async (ev) => {
    if (ev) ev.preventDefault();
    setError('');
    let payload;
    if (isStaff) {
      const username = (val('login-username') || '').trim();
      const password = val('login-password') || '';
      if (!username || !password) { setError('Enter a username and password.'); return; }
      payload = { username, password };
    } else {
      const key = val('login-key') || '';
      if (!key) { setError('Enter your operator key.'); return; }
      payload = { key };
    }
    setBusy(true);
    try {
      const r = await API.post('/admin/login', payload);
      Admin.clear();
      Admin.setRole(r.role || (isStaff ? 'staff' : 'admin'));
      if (r.role === 'staff') {
        Admin.setStaffToken(r.token || '');
        Admin.setStaff(r.staff || null);
        adminState.tab = 'redeem';
      } else {
        Admin.setKey(payload.key);
        if (Admin.isVolunteer() || Admin.isBroadcastVolunteer()) adminState.tab = 'redeem';
        else if (Admin.isEditor()) adminState.tab = 'news';
      }
      showDashboard();
    } catch (e) {
      setBusy(false);
      setError(e.message || 'Sign-in failed. Please try again.');
      // Clear the secret only — re-typing a username after every slip is the
      // thing that makes a key-entry screen miserable on a phone.
      const secret = document.getElementById(isStaff ? 'login-password' : 'login-key');
      if (secret) { secret.value = ''; secret.focus(); }
    }
  };

  document.getElementById('login-form').addEventListener('submit', submit);
  const first = document.getElementById(isStaff ? 'login-username' : 'login-key');
  if (first) first.focus();
}

function staffLoginFieldsHtml() {
  return `
    <div class="field">
      <label for="login-username">Username</label>
      <input class="input" id="login-username" type="text" autocomplete="username" autocapitalize="off" spellcheck="false">
    </div>
    <div class="field">
      <label for="login-password">Password</label>
      <input class="input" id="login-password" type="password" autocomplete="current-password">
    </div>`;
}

function keyLoginFieldsHtml() {
  return `
    <div class="field">
      <label for="login-key">Operator key</label>
      <input class="input" id="login-key" type="password" autocomplete="current-password" placeholder="Admin, volunteer, editor or broadcast key">
    </div>`;
}

// Content-editor role: News, Press Conferences and Transport CRUD only. No
// analytics, exports, branding, tabs, categories, venues, master lists, or the
// danger-zone reset.
const EDITOR_TAB_IDS = ['news', 'press', 'transport', 'training'];

function visibleTabs() {
  if (Admin.isStaff()) {
    const staff = Admin.staff() || {};
    // Caterers additionally see their venue's Quotas tab (they can top up).
    const ids = staff.role === 'caterer' ? ['redeem', 'quotas'] : ['redeem'];
    return ADMIN_TABS.filter((t) => ids.includes(t.id));
  }
  if (Admin.isVolunteer() || Admin.isBroadcastVolunteer()) return ADMIN_TABS.filter((t) => t.id === 'redeem');
  if (Admin.isEditor()) return ADMIN_TABS.filter((t) => EDITOR_TAB_IDS.includes(t.id));
  return ADMIN_TABS;
}

function showDashboard() {
  document.body.classList.remove('login-mode');
  document.getElementById('acct').hidden = false;
  if (Admin.isVolunteer() || Admin.isBroadcastVolunteer() || Admin.isStaff()) adminState.tab = 'redeem';
  else if (Admin.isEditor() && !EDITOR_TAB_IDS.includes(adminState.tab)) adminState.tab = 'news';
  renderAccountMenu();
  const tabs = visibleTabs();
  // Full admins get the grouped section nav; scoped roles (staff / volunteer /
  // editor) only see a couple of tabs so the flat pill row stays cleaner.
  const grouped = Admin.isAdmin();
  const editorBanner = Admin.isEditor()
    ? `<div class="editor-notice">${ICONS.info}<div><strong>Editor access</strong> — News, Press &amp; Transport changes publish <strong>instantly</strong>. No admin approval required.</div></div>`
    : '';
  let navHtml;
  if (grouped) {
    const byGroup = new Map(ADMIN_GROUPS.map((g) => [g.id, []]));
    for (const t of tabs) {
      if (!byGroup.has(t.group)) byGroup.set(t.group, []);
      byGroup.get(t.group).push(t);
    }
    navHtml = `<nav class="admin-nav" id="admin-tabs" aria-label="Admin sections">
      ${ADMIN_GROUPS.filter((g) => (byGroup.get(g.id) || []).length).map((g) => `
        <section class="admin-nav-group" data-group="${g.id}">
          <div class="admin-nav-h">${esc(g.label)}</div>
          <div class="admin-tabs">
            ${byGroup.get(g.id).map((t) => `<button data-atab="${t.id}" class="${t.id === adminState.tab ? 'active' : ''}">${esc(t.label)}</button>`).join('')}
          </div>
        </section>`).join('')}
    </nav>`;
  } else {
    navHtml = `<div class="admin-tabs" id="admin-tabs">
      ${tabs.map((t) => `<button data-atab="${t.id}" class="${t.id === adminState.tab ? 'active' : ''}">${esc(t.label)}</button>`).join('')}
    </div>`;
  }
  view().innerHTML = `${editorBanner}${navHtml}<div id="panel"></div>`;
  document.getElementById('admin-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-atab]');
    if (b) setTab(b.dataset.atab);
  });
  renderPanel();
}

function setTab(tab) {
  if (!visibleTabs().some((t) => t.id === tab)) return;
  adminState.tab = tab;
  teardownTransients();
  $all('[data-atab]').forEach((b) => b.classList.toggle('active', b.dataset.atab === tab));
  renderPanel();
}

/** Stop anything tab-specific (polling, camera) when leaving a tab. */
function teardownTransients() {
  stopPolling();
  stopScanner();
}

function renderPanel() {
  if (adminState.tab === 'overview') return renderOverview();
  if (adminState.tab === 'redeem') return renderRedeemer();
  if (adminState.tab === 'venues') return renderVenuesMgr();
  if (adminState.tab === 'staff') return renderStaffMgr();
  if (adminState.tab === 'quotas') return renderQuotasMgr();
  if (adminState.tab === 'matchdays') return renderMatchdaysMgr();
  if (adminState.tab === 'news') return renderNewsMgr();
  if (adminState.tab === 'categories') return renderCategoriesMgr();
  if (adminState.tab === 'teams') return renderNameMasterMgr('teams');
  if (adminState.tab === 'rooms') return renderNameMasterMgr('rooms');
  if (adminState.tab === 'press') return renderPressMgr();
  if (adminState.tab === 'transport') return renderTransportMgr();
  // Client Hub sections (public/js/admin-hub.js).
  if (adminState.tab === 'training') return renderTrainingMgr();
  if (adminState.tab === 'clients') return renderClientsMgr();
  if (adminState.tab === 'hubmessages') return renderRequestMessagesMgr();
  if (adminState.tab === 'hubalerts') return renderTicketAlertsMgr();
  if (adminState.tab === 'apptabs') return renderAppTabsMgr();
  if (adminState.tab === 'design') return renderDesignMgr();
  if (adminState.tab === 'reset') return renderResetMgr();
}

function handleAdminErr(e) {
  if (e.status === 401) {
    const wasStaff = Admin.isStaff();
    Admin.clear();
    showLogin(wasStaff
      ? 'Your session has expired — please sign in again.'
      : 'Session expired — please re-enter your key.');
  } else {
    toast(e.message || 'Something went wrong.', 'error');
  }
}

/* =============================================================================
   OVERVIEW — analytics + live feed + CSV export
   ========================================================================== */

async function renderOverview() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Analytics &amp; live monitoring</h2>
      <div class="head-actions">
        <span class="refresh-flag"><span class="dot"></span>Auto-refreshing every 5s</span>
        <a class="btn btn-ghost btn-sm" href="/share" target="_blank" rel="noopener">${ICONS.scan}<span>Share QR</span></a>
        <button class="btn btn-ghost btn-sm" id="ov-export">${ICONS.download}<span>Export Excel</span></button>
      </div>
    </div>
    <div id="ov-body">${loadingHtml()}</div>`;
  document.getElementById('ov-export').addEventListener('click', exportXlsx);
  await refreshOverview();
  startPolling();
}

async function exportXlsx() {
  // Fetch with the admin key in a header (R-6 — never in the URL), then save the
  // returned styled workbook as a Blob download.
  toast('Building Excel workbook…', 'success');
  try {
    const res = await fetch('/api/admin/export.xlsx', { headers: { 'x-admin-key': Admin.key() } });
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `afc2027-meal-vouchers-${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    toast(e.message || 'Export failed', 'error');
  }
}

async function refreshOverview() {
  let a;
  try {
    a = await API.get('/analytics', true);
  } catch (e) {
    if (e.status === 401) { Admin.clear(); showLogin('Session expired — please re-enter the admin key.'); return; }
    const body = document.getElementById('ov-body');
    if (body) body.innerHTML = errorHtml(e.message);
    return;
  }
  adminState.analytics = a;
  const body = document.getElementById('ov-body');
  if (body) body.innerHTML = overviewHtml(a);
}

function overviewHtml(a) {
  const m = a.byMeal || {};
  const t = a.byType || {};
  const mealMax = Math.max(1, m.Lunch || 0, m.Dinner || 0, m.Meal || 0);
  const typeMax = Math.max(1, t.MMC || 0, t.Training || 0, t.Stadium || 0);
  const venues = Object.entries(a.byLocation || {}).sort((x, y) => y[1] - x[1]);
  const venueMax = Math.max(1, ...venues.map((v) => v[1]));
  const redeemRate = a.issuedToday ? Math.round((a.redeemedToday / a.issuedToday) * 100) : 0;

  return `
    <div class="metrics">
      ${metric(ICONS.ticket, '', a.issuedToday, 'Issued today', `${a.total} all-time`)}
      ${metric(ICONS.checkCircle, 'accent-green', a.redeemedToday, 'Redeemed today', `${redeemRate}% of today’s`)}
      ${metric(ICONS.users, 'accent-purple', a.uniqueUsers, 'Registered media', 'unique emails')}
      ${metric(ICONS.building, 'accent-amber', a.stadiumMeals || 0, 'Stadium café meals', 'all-time')}
    </div>

    <div class="chart-row">
      <div class="card card-pad chart">
        <h3>Vouchers by meal type</h3>
        ${bar('Lunch', m.Lunch || 0, mealMax, 'c-blue')}
        ${bar('Dinner', m.Dinner || 0, mealMax, 'c-navy')}
        ${bar('Stadium meal', m.Meal || 0, mealMax, 'c-purple')}
      </div>
      <div class="card card-pad chart">
        <h3>Requests by location type</h3>
        ${bar('Main Media Centre', t.MMC || 0, typeMax, 'c-blue')}
        ${bar('Training sites', t.Training || 0, typeMax, 'c-green')}
        ${bar('Stadiums', t.Stadium || 0, typeMax, 'c-purple')}
      </div>
    </div>

    <div class="card card-pad chart" style="margin-top:14px">
      <h3>Breakdown by venue</h3>
      ${venues.length ? venues.map((v) => bar(v[0], v[1], venueMax, 'c-navy')).join('') : '<div class="muted">No vouchers issued yet.</div>'}
    </div>

    <div class="section-label">Live voucher feed</div>
    <div class="card feed">
      ${a.recent && a.recent.length ? a.recent.map(feedItem).join('') : '<div class="empty" style="padding:28px">No vouchers issued yet.</div>'}
    </div>

    ${a.audit && a.audit.length ? `
    <div class="section-label">Admin activity</div>
    <div class="card feed">${a.audit.map(auditItem).join('')}</div>` : ''}`;
}

const AUDIT_LABEL = {
  'reset-vouchers': 'Voucher reset',
  'tab-added': 'Tab added',
  'tab-updated': 'Tab updated',
  'tab-removed': 'Tab removed',
};

function auditItem(e) {
  const danger = e.action === 'reset-vouchers';
  return `<div class="feed-item">
    <div class="feed-dot ${danger ? 't-Stadium' : 't-MMC'}">${danger ? '!' : '⚙'}</div>
    <div class="feed-main">
      <div class="f-email">${esc(AUDIT_LABEL[e.action] || e.action)} · ${esc(e.actor || 'admin')}</div>
      <div class="f-meta">${esc(e.detail || '')}</div>
    </div>
    <div class="feed-right"><div class="feed-time">${esc(fmtDateTime(e.at))}</div></div>
  </div>`;
}

function metric(icon, cls, value, label, sub) {
  return `<div class="card metric ${cls}">
    <div class="m-icon">${icon}</div>
    <div class="m-value">${esc(value)}</div>
    <div class="m-label">${esc(label)}</div>
    <div class="m-sub">${esc(sub)}</div>
  </div>`;
}

function bar(label, valNum, max, cls) {
  const pct = Math.round((valNum / max) * 100);
  return `<div class="bar">
    <div class="bar-top"><span>${esc(label)}</span><span class="b-val">${esc(valNum)}</span></div>
    <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>
  </div>`;
}

function feedItem(v) {
  const ab = v.locationType === 'Stadium' ? 'STD' : v.locationType === 'Training' ? 'TRN' : 'MMC';
  const meal = v.mealType === 'Meal' ? 'Media Café' : v.mealType;
  const redeemed = v.status === 'Redeemed';
  const statusBadge = redeemed
    ? `<span class="feed-status redeemed">${ICONS.check} Redeemed ${esc(fmtTime(v.redeemedAt))}</span>`
    : v.status === 'Expired'
      ? `<span class="feed-status expired">Expired</span>`
      : `<span class="feed-status pending">Pending</span>`;
  // The email opens the client's full meal-history profile (keyed on ACR).
  const acr = v.accreditationNumber || '';
  return `<div class="feed-item">
    <div class="feed-dot t-${esc(v.locationType)}">${ab}</div>
    <div class="feed-main">
      <button type="button" class="f-email f-email-link" data-profile-acr="${esc(acr)}" data-profile-email="${esc(v.email)}">${esc(v.email)}</button>
      <div class="f-meta">${esc(meal)} · ${esc(v.locationName)} · <span class="mono">${esc(v.id)}</span></div>
    </div>
    <div class="feed-right">
      ${statusBadge}
      <div class="feed-time">${esc(fmtTime(v.issuedAt))}</div>
    </div>
  </div>`;
}

/* ---- Client Profile (meal history drill-down) ----------------------------- */

// Delegated once — the live feed re-renders every 5s, so a per-render listener
// would leak. Any clickable client email opens their profile.
document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-profile-acr]');
  if (!link) return;
  openClientProfile(link.dataset.profileAcr, link.dataset.profileEmail);
});

async function openClientProfile(accreditation, email) {
  // Show a loading modal immediately, then fill it.
  showClientProfileModal(`<div class="loading"><div class="spinner"></div>Loading profile…</div>`);
  const qs = accreditation
    ? 'accreditation=' + encodeURIComponent(accreditation)
    : 'email=' + encodeURIComponent(email || '');
  try {
    const data = await API.get('/admin/client-profile?' + qs, true);
    renderClientProfile(data);
  } catch (e) {
    showClientProfileModal(`<div class="alert alert-error">${ICONS.alert}<div>${esc(e.message)}</div></div>`);
  }
}

function showClientProfileModal(inner) {
  let host = document.getElementById('client-profile-modal');
  if (!host) {
    host = document.createElement('div');
    host.id = 'client-profile-modal';
    host.className = 'cp-overlay';
    host.innerHTML = `<div class="cp-card"><button type="button" class="cp-close" id="cp-close">${ICONS.close}</button><div id="cp-body"></div></div>`;
    document.body.appendChild(host);
    host.addEventListener('click', (e) => { if (e.target === host) host.remove(); });
    host.querySelector('#cp-close').addEventListener('click', () => host.remove());
  }
  host.querySelector('#cp-body').innerHTML = inner;
}

function renderClientProfile(d) {
  const s = d.summary || { generated: 0, redeemed: 0, outstanding: 0 };
  const logRows = (d.logs || []).map((l) => {
    const isRedeem = l.action === 'REDEEMED';
    return `<tr>
      <td><span class="cp-tag ${isRedeem ? 'cp-tag-redeem' : 'cp-tag-gen'}">${esc(l.action)}</span></td>
      <td>${esc(l.shiftWindow || '—')}</td>
      <td>${esc(l.location || '—')}</td>
      <td>${esc(l.scannedBy || '—')}</td>
      <td class="mono">${esc(fmtDateTime(l.timestamp))}</td>
    </tr>`;
  }).join('');

  showClientProfileModal(`
    <div class="cp-head">
      <div class="cp-avatar">${ICONS.users}</div>
      <div>
        <div class="cp-acr mono">${esc(d.accreditationNumber)}</div>
        <div class="cp-email">${esc(d.email || '—')}</div>
      </div>
    </div>
    <div class="cp-stats">
      <div class="cp-stat"><div class="cp-stat-n">${s.generated}</div><div class="cp-stat-l">Generated</div></div>
      <div class="cp-stat"><div class="cp-stat-n">${s.redeemed}</div><div class="cp-stat-l">Consumed</div></div>
      <div class="cp-stat"><div class="cp-stat-n">${s.outstanding}</div><div class="cp-stat-l">Outstanding</div></div>
    </div>
    <div class="section-label">Meal history</div>
    ${(d.logs && d.logs.length)
      ? `<div class="cp-table-wrap"><table class="cp-table">
          <thead><tr><th>Action</th><th>Meal</th><th>Location</th><th>Scanned by</th><th>Time</th></tr></thead>
          <tbody>${logRows}</tbody>
        </table></div>`
      : `<div class="empty" style="padding:22px">No meal activity recorded yet.</div>`}
  `);
}

function startPolling() {
  stopPolling();
  adminState.pollTimer = setInterval(() => {
    if (adminState.tab === 'overview') refreshOverview();
  }, 5000);
}
function stopPolling() {
  if (adminState.pollTimer) { clearInterval(adminState.pollTimer); adminState.pollTimer = null; }
}

/* =============================================================================
   REDEEMER — catering staff scan / manual entry
   ========================================================================== */

function renderRedeemer() {
  const panel = document.getElementById('panel');
  const staff = Admin.isStaff() ? (Admin.staff() || {}) : null;
  const venueBanner = staff ? `
    <div class="venue-banner" role="status" aria-live="polite">
      <div class="venue-banner-icon">${ICONS.map}</div>
      <div class="venue-banner-main">
        <div class="venue-banner-eyebrow">Active venue · vouchers must match</div>
        <div class="venue-banner-name">${esc(staff.venueName || 'No venue assigned')}</div>
        <div class="venue-banner-sub">Signed in as <strong>${esc(staff.username || '')}</strong> · ${esc((STAFF_ROLES.find((r) => r.v === staff.role) || {}).label || 'Staff')}</div>
      </div>
    </div>` : (Admin.isAdmin() ? `
    <div class="venue-banner venue-banner-admin" role="status">
      <div class="venue-banner-icon">${ICONS.shield}</div>
      <div class="venue-banner-main">
        <div class="venue-banner-eyebrow">Administrator override</div>
        <div class="venue-banner-name">All venues</div>
        <div class="venue-banner-sub">Cross-venue checks are bypassed for admin sessions.</div>
      </div>
    </div>` : '');

  panel.innerHTML = `
    <div class="admin-head"><h2>Catering — voucher redeemer</h2></div>
    ${venueBanner}
    <div class="redeem-grid">
      <div class="card card-pad redeem-input-card">
        <label class="redeem-label" for="rd-id">Voucher ID</label>
        <div class="redeem-row">
          <input class="input redeem-id" id="rd-id" type="text" autocomplete="off" autocapitalize="characters"
                 spellcheck="false" placeholder="e.g. MV-7F3K9Q">
          <button class="btn btn-primary" id="rd-go">${ICONS.check}<span>Validate</span></button>
        </div>
        <div class="redeem-or"><span>or</span></div>
        <button class="btn btn-ghost btn-block" id="rd-scan">${ICONS.camera}<span>Scan QR with camera</span></button>
        <div id="rd-scanner" class="scanner hidden">
          <video id="rd-video" playsinline muted></video>
          <div class="scanner-frame"></div>
          <button class="btn btn-ghost btn-sm scanner-stop" id="rd-stop">Stop camera</button>
        </div>
        <p class="redeem-hint">${ICONS.info}<span>Point any phone or laptop camera at the voucher QR to scan it — works across browsers. You can always type the ID by hand.</span></p>
      </div>
      <div class="card redeem-result-card" id="rd-result">
        <div class="redeem-idle">${ICONS.scan}<div>Scan or enter a voucher to begin.</div></div>
      </div>
    </div>`;

  document.getElementById('rd-go').addEventListener('click', () => {
    const id = val('rd-id').trim();
    if (id) doRedeem(id);
    else toast('Enter a voucher ID first.', 'error');
  });
  document.getElementById('rd-id').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const id = e.target.value.trim(); if (id) doRedeem(id); }
  });
  document.getElementById('rd-scan').addEventListener('click', startScanner);
  document.getElementById('rd-stop').addEventListener('click', stopScanner);
  document.getElementById('rd-id').focus();
}

async function doRedeem(rawId) {
  const id = String(rawId).trim();
  const resultEl = document.getElementById('rd-result');
  if (resultEl) resultEl.innerHTML = `<div class="redeem-idle">${loadingHtml()}</div>`;
  try {
    const r = await API.post('/admin/redeem', { voucherId: id }, true);
    buzz([40, 30, 40]);
    showRedeemResult('success', r.voucher);
  } catch (e) {
    if (e.status === 401) { handleAdminErr(e); return; }
    buzz([120]);
    const v = e.data && e.data.voucher;
    if (e.code === 'ALREADY_REDEEMED') showRedeemResult('already', v, e.data && e.data.redeemedAt);
    else if (e.code === 'EXPIRED') showRedeemResult('expired', v);
    else if (e.code === 'MEAL_WINDOW_CLOSED') showRedeemResult('expired', v, null, id, e.message);
    else if (e.code === 'MEAL_WINDOW_NOT_OPEN') showRedeemResult('too-early', v, null, id, e.message);
    else if (e.code === 'WRONG_VENUE') showRedeemResult('wrong-venue', v, null, id, e.message, e.data && e.data.staffVenue);
    else showRedeemResult('invalid', null, null, id, e.message);
  }
  const input = document.getElementById('rd-id');
  if (input) { input.value = ''; input.focus(); }
}

function buzz(pattern) { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* ignore */ } }

function showRedeemResult(kind, v, redeemedAt, triedId, message, staffVenue) {
  const el = document.getElementById('rd-result');
  if (!el) return;
  adminState.lastRedeemError = kind;
  const details = v ? `
    <div class="rr-details">
      <div class="rr-row"><span>Meal</span><strong>${esc(v.mealType === 'Meal' ? 'Media Café Meal' : v.mealType)}</strong></div>
      <div class="rr-row"><span>Location</span><strong>${esc(v.locationName)}</strong></div>
      <div class="rr-row"><span>Media member</span><strong>${esc(v.email)}</strong></div>
      <div class="rr-row"><span>Voucher</span><strong class="mono">${esc(v.id)}</strong></div>
    </div>` : '';

  if (kind === 'success') {
    el.className = 'card redeem-result-card state-success';
    el.innerHTML = `
      <div class="rr-banner">${ICONS.checkCircle}<div class="rr-headline">SUCCESS — MEAL VALID</div></div>
      ${details}
      <div class="rr-foot">Redeemed just now · ${esc(fmtDateTime(v.redeemedAt || new Date().toISOString()))}</div>
      <button class="btn btn-ghost btn-block" id="rr-next">${ICONS.scan}<span>Next voucher</span></button>`;
  } else if (kind === 'already') {
    el.className = 'card redeem-result-card state-danger';
    el.innerHTML = `
      <div class="rr-banner">${ICONS.ban}<div class="rr-headline">WARNING — ALREADY REDEEMED</div></div>
      ${details}
      <div class="rr-foot">Originally redeemed ${esc(fmtDateTime(redeemedAt || (v && v.redeemedAt)))}</div>
      <button class="btn btn-ghost btn-block" id="rr-next">${ICONS.scan}<span>Next voucher</span></button>`;
  } else if (kind === 'expired') {
    el.className = 'card redeem-result-card state-warn';
    el.innerHTML = `
      <div class="rr-banner">${ICONS.alert}<div class="rr-headline">EXPIRED VOUCHER</div></div>
      ${details}
      <div class="rr-foot">${esc(message || 'This voucher was not used on its valid day.')}</div>
      <button class="btn btn-ghost btn-block" id="rr-next">${ICONS.scan}<span>Next voucher</span></button>`;
  } else if (kind === 'too-early') {
    el.className = 'card redeem-result-card state-warn';
    el.innerHTML = `
      <div class="rr-banner">${ICONS.clock}<div class="rr-headline">NOT YET — MEAL NOT SERVED</div></div>
      ${details}
      <div class="rr-foot">${esc(message || 'This meal is not being served yet.')}</div>
      <button class="btn btn-ghost btn-block" id="rr-next">${ICONS.scan}<span>Next voucher</span></button>`;
  } else if (kind === 'wrong-venue') {
    const voucherVenue = (v && v.locationName) || 'another venue';
    const userVenue = (staffVenue && staffVenue.name) || (Admin.staff() && Admin.staff().venueName) || 'your assigned venue';
    el.className = 'card redeem-result-card state-danger state-wrong-venue';
    el.innerHTML = `
      <div class="rr-banner">${ICONS.ban}<div class="rr-headline">ACCESS DENIED — WRONG VENUE</div></div>
      <div class="rr-venue-mismatch">
        <div class="rr-vm-row rr-vm-voucher"><span>Voucher venue</span><strong>${esc(voucherVenue)}</strong></div>
        <div class="rr-vm-vs">≠</div>
        <div class="rr-vm-row rr-vm-user"><span>Your venue</span><strong>${esc(userVenue)}</strong></div>
      </div>
      ${details}
      <div class="rr-foot">${esc(message || `Access Denied: This voucher is valid for ${voucherVenue}, but you are logged into ${userVenue}.`)}</div>
      <button class="btn btn-ghost btn-block" id="rr-next">${ICONS.scan}<span>Next voucher</span></button>`;
  } else {
    el.className = 'card redeem-result-card state-danger';
    el.innerHTML = `
      <div class="rr-banner">${ICONS.ban}<div class="rr-headline">INVALID VOUCHER</div></div>
      <div class="rr-foot">${esc(message || 'No matching voucher found.')}${triedId ? ` (“${esc(triedId)}”)` : ''}</div>
      <button class="btn btn-ghost btn-block" id="rr-next">${ICONS.scan}<span>Try again</span></button>`;
  }
  const next = document.getElementById('rr-next');
  if (next) next.addEventListener('click', () => {
    el.className = 'card redeem-result-card';
    el.innerHTML = `<div class="redeem-idle">${ICONS.scan}<div>Scan or enter a voucher to begin.</div></div>`;
    const input = document.getElementById('rd-id');
    if (input) input.focus();
  });

  // Refresh analytics in the background so counters stay in sync.
  if (kind === 'success') API.get('/analytics', true).then((a) => { adminState.analytics = a; }).catch(() => {});
}

/* ---- camera QR scanning (BarcodeDetector) --------------------------------- */

async function startScanner() {
  const wrap = document.getElementById('rd-scanner');
  if (!wrap) return;

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('No camera available here — please type the voucher ID.', 'error');
    return;
  }
  // Native detector (Chromium) is fastest; jsQR is the cross-browser fallback
  // (iPhone Safari, Firefox, desktop Safari…). One of them will be present.
  const hasNative = 'BarcodeDetector' in window;
  if (!hasNative && typeof window.jsQR !== 'function') {
    toast('QR scanning couldn’t load — please type the voucher ID.', 'error');
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  } catch (e) {
    toast('Camera permission denied. You can still type the ID.', 'error');
    return;
  }

  const video = document.getElementById('rd-video');
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  video.muted = true;
  await video.play().catch(() => {});
  wrap.classList.remove('hidden');

  let detector = null;
  if (hasNative) {
    try { detector = new window.BarcodeDetector({ formats: ['qr_code'] }); }
    catch (e) { try { detector = new window.BarcodeDetector(); } catch (e2) { detector = null; } }
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const timer = setInterval(async () => {
    if (!adminState.scanner) return;
    const v = adminState.scanner.video;
    if (!v || !v.videoWidth) return;
    let value = '';
    try {
      if (detector) {
        const codes = await detector.detect(v);
        if (codes && codes.length) value = codes[0].rawValue || '';
      } else if (window.jsQR) {
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (code && code.data) value = code.data;
      }
    } catch (e) { /* transient frame error — keep trying */ }
    if (value) { stopScanner(); doRedeem(value); }
  }, 300);

  adminState.scanner = { stream, video, timer };
}

function stopScanner() {
  const s = adminState.scanner;
  if (s) {
    clearInterval(s.timer);
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
    if (s.video) s.video.srcObject = null;
    adminState.scanner = null;
  }
  const wrap = document.getElementById('rd-scanner');
  if (wrap) wrap.classList.add('hidden');
}

/* =============================================================================
   VENUE MANAGER (CMS)
   ========================================================================== */

async function renderVenuesMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Venues &amp; Stadiums</h2>
      <button class="btn btn-primary btn-sm" id="ven-add">${ICONS.plus}<span>Add venue</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Every venue carries a <strong>type</strong> (drives allocation: MMC = 1 Lunch + 1 Dinner, Stadium = 1 Media Café meal, Training = no meal vouchers), an optional <strong>3-letter code</strong>, assigned <strong>caterer profiles</strong>, and its supported <strong>operational languages</strong>. Toggle <strong>Active</strong> to hide a venue without deleting its history.</span></p>
    <div id="ven-editor"></div>
    <div class="card" id="ven-list">${loadingHtml()}</div>`;
  document.getElementById('ven-add').addEventListener('click', () => openVenueEditor(null));
  await loadVenues();
}

async function loadVenues() {
  try { adminState.venues = await API.get('/locations'); }
  catch (e) { const el = document.getElementById('ven-list'); if (el) el.innerHTML = errorHtml(e.message); return; }
  renderVenueList();
}

function venueBadge(type) {
  const cls = type === 'Stadium' ? 'badge-purple' : type === 'Training' ? 'badge-green' : 'badge-blue';
  return `<span class="badge ${cls}">${esc(VENUE_TYPE_LABEL[type] || type)}</span>`;
}

function renderVenueList() {
  const el = document.getElementById('ven-list');
  if (!el) return;
  const list = adminState.venues;
  if (!list.length) { el.innerHTML = '<div class="empty" style="padding:28px">No venues yet. Add your first venue.</div>'; return; }
  el.innerHTML = list.map((l) => {
    const codePill = l.code ? `<span class="mono venue-code-pill" title="Venue code">${esc(l.code)}</span>` : '';
    const activeChip = l.active === false ? '<span class="chip chip-off">Inactive</span>' : '<span class="chip chip-on">Active</span>';
    const langs = Array.isArray(l.languages) ? l.languages : [];
    const langBits = langs.length ? ` · <span class="mono" style="color:var(--faint)">${esc(langs.join(', ').toUpperCase())}</span>` : '';
    const caterers = Array.isArray(l.caterers) ? l.caterers : [];
    const catBits = caterers.length ? ` · caterer: ${esc(caterers.join(', '))}` : '';
    return `<div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title">${venueBadge(l.type)}${codePill}<span>${esc(l.name)}</span>${activeChip}</div>
        <div class="mgr-sub">${esc(l.zone || '—')} · ${esc(l.window || 'no window set')} · meals: ${esc((l.allowedMeals || []).join(', ') || '—')}${langBits}${catBits}</div>
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(l.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(l.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openVenueEditor(adminState.venues.find((l) => l.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deleteVenue(b.dataset.del)));
}

function openVenueEditor(item) {
  const ed = document.getElementById('ven-editor');
  const it = item || { name: '', type: 'MMC', zone: '', window: '', code: '', caterers: [], languages: [], active: true };
  const langs = Array.isArray(it.languages) ? it.languages : [];
  const caterers = Array.isArray(it.caterers) ? it.caterers : (it.caterer ? [it.caterer] : []);
  const activeChecked = it.active === false ? '' : 'checked';
  ed.innerHTML = `
    <div class="editor">
      <div class="row2">
        <div class="field"><label>Venue name</label>
          <input class="input" id="ven-name" value="${esc(it.name)}" placeholder="e.g. Main Media Centre"></div>
        <div class="field"><label>Venue code <span class="hint">— 2–5 letters, e.g. MMC, KFS</span></label>
          <input class="input mono" id="ven-code" value="${esc(it.code || '')}" maxlength="5" style="text-transform:uppercase" placeholder="MMC"></div>
      </div>
      <div class="row2">
        <div class="field"><label>Type</label>
          <select class="select" id="ven-type">${VENUE_TYPES.map((t) => `<option value="${t.v}" ${t.v === it.type ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
        <div class="field"><label>Zone</label>
          <input class="input" id="ven-zone" value="${esc(it.zone || '')}" placeholder="e.g. Riyadh — North"></div>
      </div>
      <div class="field"><label>Service window</label>
        <input class="input" id="ven-window" value="${esc(it.window || '')}" placeholder="e.g. 08:00 – 23:00 or Match windows"></div>
      <div class="field"><label>Assigned caterer(s) <span class="hint">— comma-separated, e.g. "SSC MMC Ops, ARAMEX Field"</span></label>
        <input class="input" id="ven-caterers" value="${esc(caterers.join(', '))}" placeholder="Caterer profile names"></div>
      <div class="field"><label>Supported operational languages <span class="hint">— shown to media as flags</span></label>
        <div class="lang-picker" id="ven-langs">${LANGUAGES.map((l) => `
          <label class="lang-opt${langs.includes(l.code) ? ' on' : ''}">
            <input type="checkbox" value="${l.code}" ${langs.includes(l.code) ? 'checked' : ''}>
            <span class="lang-flag">${l.flag}</span><span class="lang-opt-name">${esc(l.name)}</span>
          </label>`).join('')}</div>
      </div>
      <div class="field">
        <label class="switch"><input type="checkbox" id="ven-active" ${activeChecked}><span>Venue is active <span class="hint">— inactive venues are hidden from the client app</span></span></label>
      </div>
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="ven-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="ven-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add venue'}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('ven-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('ven-save').addEventListener('click', () => saveVenue(item ? item.id : null));
  $all('#ven-langs .lang-opt input').forEach((cb) => cb.addEventListener('change', () => {
    cb.closest('.lang-opt').classList.toggle('on', cb.checked);
  }));
  document.getElementById('ven-name').focus();
}

async function saveVenue(id) {
  const codeRaw = val('ven-code').trim().toUpperCase();
  const caterersRaw = val('ven-caterers').trim();
  const payload = {
    name: val('ven-name').trim(),
    type: val('ven-type'),
    zone: val('ven-zone').trim(),
    window: val('ven-window').trim(),
    code: codeRaw,
    caterers: caterersRaw ? caterersRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
    languages: $all('#ven-langs input:checked').map((c) => c.value),
    active: document.getElementById('ven-active').checked,
  };
  if (!payload.name) { toast('Please enter a venue name.', 'error'); return; }
  if (payload.code && !/^[A-Z0-9]{2,5}$/.test(payload.code)) {
    toast('Venue code must be 2–5 uppercase letters or digits.', 'error');
    return;
  }
  try {
    if (id) await API.put('/locations/' + id, payload, true);
    else await API.post('/locations', payload, true);
    document.getElementById('ven-editor').innerHTML = '';
    toast(id ? 'Venue saved.' : 'Venue added.', 'success');
    await loadVenues();
  } catch (e) { handleAdminErr(e); }
}

async function deleteVenue(id) {
  if (!(await askConfirm({ title: 'Delete this venue?', body: 'It will no longer appear in the client app. Existing vouchers are kept for reporting.', confirmLabel: 'Delete venue' }))) return;
  try { await API.del('/locations/' + id, true); toast('Venue deleted.', 'success'); await loadVenues(); }
  catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   QUOTAS — per-venue daily catering quota manager + quick top-ups
   Available to full admins (all venues) and caterer staff (own venue only).
   ========================================================================== */

const MEAL_LABEL = { Lunch: 'Lunch', Dinner: 'Dinner', Meal: 'Media Café Meal' };
const TOPUP_PRESETS = [20, 50, 100];

async function renderQuotasMgr() {
  const panel = document.getElementById('panel');
  const staff = Admin.isStaff() ? (Admin.staff() || {}) : null;
  const scopeLabel = staff
    ? `Scope: <strong>${esc(staff.venueName || '—')}</strong> (caterer)`
    : `Scope: <strong>all venues</strong>`;
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Catering quotas</h2>
      <div class="head-actions">
        <label style="display:inline-flex;align-items:center;gap:8px;font-size:.85rem;font-weight:600;color:var(--muted)">
          Date <input class="input" id="qm-date" type="date" style="width:auto">
        </label>
        <button class="btn btn-ghost btn-sm" id="qm-refresh">${ICONS.refresh}<span>Refresh</span></button>
      </div>
    </div>
    <p class="hint" style="margin:0 0 12px">${scopeLabel} — top-ups apply instantly. No redeploy required.</p>
    <div id="qm-body">${loadingHtml()}</div>`;

  const today = new Date().toISOString().slice(0, 10);
  const dateEl = document.getElementById('qm-date');
  dateEl.value = today;
  dateEl.addEventListener('change', refreshQuotas);
  document.getElementById('qm-refresh').addEventListener('click', refreshQuotas);
  await refreshQuotas();
}

async function refreshQuotas() {
  const dateEl = document.getElementById('qm-date');
  const date = (dateEl && dateEl.value) || new Date().toISOString().slice(0, 10);
  let data;
  try { data = await API.get('/admin/venue-quotas?date=' + encodeURIComponent(date), true); }
  catch (e) { handleAdminErr(e); return; }

  const rowByKey = new Map();
  (data.quotas || []).forEach((q) => rowByKey.set(`${q.venueId}::${q.mealType}`, q));

  // Build one row per (venue × mealType) so the operator sees a slot even when
  // no quota row exists yet — "Not set" with a "Set limit" action.
  const rows = [];
  for (const v of (data.venues || [])) {
    for (const meal of (v.allowedMeals || [])) {
      const q = rowByKey.get(`${v.id}::${meal}`);
      rows.push({ venue: v, mealType: meal, quota: q || null });
    }
  }

  const isAdmin = data.scope === 'admin';
  const html = rows.length ? `
    <div class="card table-card">
      <table class="table table-quotas">
        <thead>
          <tr><th>Venue</th><th>Meal</th><th>Status</th><th>Usage</th><th class="ra-col">Quick actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((r) => quotaRowHtml(r, date, isAdmin)).join('')}
        </tbody>
      </table>
    </div>` : `<div class="card card-pad empty">No venues in scope.</div>`;

  document.getElementById('qm-body').innerHTML = html;

  document.querySelectorAll('[data-qm-topup]').forEach((b) => b.addEventListener('click', () => {
    const { venueId, mealType, amount } = b.dataset;
    doTopup({ venueId, date, mealType, amount: Number(amount) });
  }));
  document.querySelectorAll('[data-qm-custom]').forEach((b) => b.addEventListener('click', async () => {
    const { venueId, mealType } = b.dataset;
    const raw = await askInput({
      title: 'Add vouchers', label: 'How many vouchers to add?', type: 'number', allowNegative: true,
      placeholder: 'e.g. 20', hint: 'Use a negative number to reduce (admin only).', confirmLabel: 'Add vouchers',
      validate: (v) => { const n = Number(v); return v && Number.isInteger(n) && n !== 0 ? '' : 'Enter a non-zero whole number.'; },
    });
    if (raw === null) return;
    const amt = Math.round(Number(raw));
    if (!Number.isFinite(amt) || amt === 0) { toast('Enter a non-zero whole number.', 'error'); return; }
    doTopup({ venueId, date, mealType, amount: amt });
  }));
  document.querySelectorAll('[data-qm-set]').forEach((b) => b.addEventListener('click', async () => {
    const { venueId, mealType, current } = b.dataset;
    const raw = await askInput({
      title: 'Set the allocated quota', label: 'Total vouchers allocated', type: 'number', initial: current || '',
      confirmLabel: 'Set quota',
      validate: (v) => { const n = Number(v); return v !== '' && Number.isInteger(n) && n >= 0 ? '' : 'Enter a whole number, 0 or more.'; },
    });
    if (raw === null) return;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n < 0) { toast('Enter a non-negative whole number.', 'error'); return; }
    doSetQuota({ venueId, date, mealType, allocatedLimit: n });
  }));
}

function quotaRowHtml(r, date, isAdmin) {
  const { venue, mealType, quota } = r;
  const closed = venue.type === 'Stadium' && !venue.operatingToday && date === new Date().toISOString().slice(0, 10);
  const closedBadge = closed ? '<span class="chip chip-off" style="margin-left:6px">Closed today</span>' : '';
  const label = MEAL_LABEL[mealType] || mealType;
  let statusHtml = '';
  let usageHtml = '';
  if (!quota) {
    statusHtml = '<span class="chip">Not set</span>';
    usageHtml = '<span class="muted">Unlimited</span>';
  } else {
    const pct = quota.allocatedLimit > 0 ? Math.min(100, Math.round((quota.generatedCount / quota.allocatedLimit) * 100)) : 100;
    const cls = quota.exhausted ? 'q-bar-exhausted' : (pct >= 80 ? 'q-bar-warn' : 'q-bar-ok');
    statusHtml = quota.exhausted
      ? '<span class="chip chip-off">Exhausted</span>'
      : (pct >= 80 ? `<span class="chip chip-warn">${100 - pct}% left</span>` : `<span class="chip chip-on">${quota.remaining} left</span>`);
    usageHtml = `
      <div class="q-usage">
        <div class="q-usage-nums"><strong>${quota.generatedCount}</strong> / ${quota.allocatedLimit} claimed</div>
        <div class="q-bar"><div class="q-bar-fill ${cls}" style="width:${pct}%"></div></div>
      </div>`;
  }

  const topupBtns = TOPUP_PRESETS.map((n) =>
    `<button class="btn btn-ghost btn-sm" data-qm-topup data-venue-id="${esc(venue.id)}" data-meal-type="${esc(mealType)}" data-amount="${n}">+${n}</button>`
  ).join('');
  const setBtn = isAdmin
    ? `<button class="btn btn-ghost btn-sm" data-qm-set data-venue-id="${esc(venue.id)}" data-meal-type="${esc(mealType)}" data-current="${quota ? quota.allocatedLimit : ''}">Set limit</button>`
    : '';
  const customBtn = `<button class="btn btn-ghost btn-sm" data-qm-custom data-venue-id="${esc(venue.id)}" data-meal-type="${esc(mealType)}">Custom</button>`;

  return `<tr>
    <td><strong>${esc(venue.name)}</strong>${closedBadge}</td>
    <td>${esc(label)}</td>
    <td>${statusHtml}</td>
    <td>${usageHtml}</td>
    <td class="ra-col"><div class="topup-row">${topupBtns}${customBtn}${setBtn}</div></td>
  </tr>`;
}

async function doTopup(payload) {
  try {
    const r = await API.post('/admin/venue-quotas/topup', payload, true);
    toast(`Quota now ${r.allocatedLimit} · ${r.remaining} remaining`, 'success');
    refreshQuotas();
  } catch (e) { toast(e.message || 'Top-up failed.', 'error'); }
}

async function doSetQuota(payload) {
  try {
    const r = await API.put('/admin/venue-quotas', payload, true);
    toast(`Quota set to ${r.allocatedLimit}`, 'success');
    refreshQuotas();
  } catch (e) { toast(e.message || 'Save failed.', 'error'); }
}

/* =============================================================================
   MATCHDAYS — stadium operational calendar (admin-only)
   ========================================================================== */

async function renderMatchdaysMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Stadium matchdays</h2>
    </div>
    <p class="hint" style="margin:0 0 12px">Stadium venues are catering-restricted to dates listed here. Add or remove matchdays to open or close a venue for the day.</p>
    <div class="card card-pad">
      <div class="grid-2" style="align-items:end">
        <div class="field"><label>Stadium</label><select class="input" id="md-venue"></select></div>
        <div class="field"><label>Date</label><input class="input" id="md-date" type="date"></div>
        <div class="field" style="grid-column:1/-1"><label>Note (optional)</label><input class="input" id="md-note" placeholder="e.g. Group C — SA vs UZB (18:00)"></div>
      </div>
      <div class="row-actions" style="margin-top:12px">
        <button class="btn btn-primary" id="md-add">${ICONS.plus}<span>Add matchday</span></button>
      </div>
    </div>
    <div id="md-list" style="margin-top:14px">${loadingHtml()}</div>`;

  document.getElementById('md-date').value = new Date().toISOString().slice(0, 10);
  document.getElementById('md-add').addEventListener('click', addMatchday);
  await refreshMatchdays();
}

async function refreshMatchdays() {
  let venues, matchdays;
  try {
    [venues, matchdays] = await Promise.all([
      API.get('/locations'),
      API.get('/admin/matchdays', true),
    ]);
  } catch (e) { handleAdminErr(e); return; }

  const stadiums = (venues || []).filter((v) => v.type === 'Stadium');
  const sel = document.getElementById('md-venue');
  if (sel) sel.innerHTML = stadiums.length
    ? stadiums.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('')
    : '<option value="" disabled selected>No stadium venues configured.</option>';

  const list = document.getElementById('md-list');
  if (!list) return;
  if (!(matchdays || []).length) {
    list.innerHTML = '<div class="card card-pad empty">No matchdays scheduled yet.</div>';
    return;
  }
  const sorted = matchdays.slice().sort((a, b) => (a.date + a.venueId).localeCompare(b.date + b.venueId));
  adminState._matchdays = sorted;
  list.innerHTML = `<div class="card table-card"><table class="table">
    <thead><tr><th>Date</th><th>Stadium</th><th>Note</th><th></th></tr></thead>
    <tbody>${sorted.map((m) => renderMatchdayRow(m, false)).join('')}</tbody></table></div>`;

  bindMatchdayRowActions(list);
}

function renderMatchdayRow(m, editing) {
  if (editing) {
    return `<tr data-md-row="${esc(m.id)}" class="md-editing">
      <td><input class="input" type="date" data-md-edit-date value="${esc(m.date)}"></td>
      <td>${esc(m.venueName || m.venueId)}</td>
      <td><input class="input" data-md-edit-note maxlength="140" value="${esc(m.note || '')}" placeholder="e.g. Group C — SA vs UZB (18:00)"></td>
      <td class="row-actions">
        <button class="btn btn-primary btn-sm" data-md-save="${esc(m.id)}">${ICONS.check}<span>Save</span></button>
        <button class="btn btn-ghost btn-sm" data-md-cancel="${esc(m.id)}">Cancel</button>
      </td>
    </tr>`;
  }
  return `<tr data-md-row="${esc(m.id)}">
    <td class="mono">${esc(m.date)}</td>
    <td>${esc(m.venueName || m.venueId)}</td>
    <td>${esc(m.note || '—')}</td>
    <td class="row-actions">
      <button class="btn btn-ghost btn-sm" data-md-edit="${esc(m.id)}">${ICONS.edit}<span>Edit</span></button>
      <button class="btn btn-ghost btn-sm" data-md-del="${esc(m.id)}">${ICONS.trash}<span>Remove</span></button>
    </td>
  </tr>`;
}

function bindMatchdayRowActions(root) {
  root.querySelectorAll('[data-md-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await askConfirm({ title: 'Remove this matchday?', body: 'Media Café voucher generation at that stadium will be blocked on that date.', confirmLabel: 'Remove matchday' }))) return;
    try { await API.del('/admin/matchdays/' + encodeURIComponent(b.dataset.mdDel), true); toast('Matchday removed.', 'success'); refreshMatchdays(); }
    catch (e) { toast(e.message || 'Delete failed.', 'error'); }
  }));
  root.querySelectorAll('[data-md-edit]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.mdEdit;
    const m = (adminState._matchdays || []).find((r) => r.id === id);
    if (!m) return;
    const tr = root.querySelector(`[data-md-row="${cssq(id)}"]`);
    if (!tr) return;
    tr.outerHTML = renderMatchdayRow(m, true);
    bindMatchdayRowActions(root);
    const dateInput = root.querySelector(`[data-md-row="${cssq(id)}"] [data-md-edit-date]`);
    if (dateInput) dateInput.focus();
  }));
  root.querySelectorAll('[data-md-cancel]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.mdCancel;
    const m = (adminState._matchdays || []).find((r) => r.id === id);
    if (!m) return;
    const tr = root.querySelector(`[data-md-row="${cssq(id)}"]`);
    if (!tr) return;
    tr.outerHTML = renderMatchdayRow(m, false);
    bindMatchdayRowActions(root);
  }));
  root.querySelectorAll('[data-md-save]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.mdSave;
    const tr = root.querySelector(`[data-md-row="${cssq(id)}"]`);
    if (!tr) return;
    const date = tr.querySelector('[data-md-edit-date]').value.trim();
    const note = tr.querySelector('[data-md-edit-note]').value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('Pick a valid date.', 'error'); return; }
    b.disabled = true;
    try {
      await API.put('/admin/matchdays/' + encodeURIComponent(id), { date, note }, true);
      toast('Matchday updated.', 'success');
      refreshMatchdays();
    } catch (e) { b.disabled = false; toast(e.message || 'Update failed.', 'error'); }
  }));
}

function cssq(s) { return String(s).replace(/["\\]/g, '\\$&'); }

async function addMatchday() {
  const venueId = val('md-venue');
  const date = val('md-date');
  const note = val('md-note');
  if (!venueId || !date) { toast('Choose a stadium and date.', 'error'); return; }
  try {
    await API.post('/admin/matchdays', { venueId, date, note }, true);
    toast('Matchday added.', 'success');
    document.getElementById('md-note').value = '';
    refreshMatchdays();
  } catch (e) { toast(e.message || 'Add failed.', 'error'); }
}

/* =============================================================================
   STAFF ACCOUNTS — venue-scoped volunteers & caterers (admin-only)
   ========================================================================== */

async function renderStaffMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Staff accounts</h2>
      <div class="head-actions">
        <button class="btn btn-primary btn-sm" id="staff-add">${ICONS.plus}<span>New account</span></button>
      </div>
    </div>
    <p class="hint" style="margin:0 0 12px">Each volunteer or caterer signs in with their own username and password. Vouchers scanned at the redeemer are enforced against the account's assigned venue.</p>
    <div id="staff-list">${loadingHtml()}</div>
    <div id="staff-editor"></div>`;

  document.getElementById('staff-add').addEventListener('click', () => showStaffEditor(null));
  await refreshStaff();
}

async function refreshStaff() {
  try {
    const [staff, venues] = await Promise.all([
      API.get('/admin/staff', true),
      API.get('/locations'),
    ]);
    adminState.staff = staff || [];
    adminState.venues = venues || [];
  } catch (e) { handleAdminErr(e); return; }

  const host = document.getElementById('staff-list');
  if (!host) return;
  if (!adminState.staff.length) {
    host.innerHTML = `<div class="card card-pad empty">No staff accounts yet. Click <strong>New account</strong> to create the first volunteer or caterer login.</div>`;
    return;
  }

  const venueName = (id) => {
    const v = (adminState.venues || []).find((x) => x.id === id);
    return v ? v.name : (id || '—');
  };
  const rows = adminState.staff.map((a) => {
    const roleLabel = (STAFF_ROLES.find((r) => r.v === a.role) || {}).label || a.role;
    return `<tr data-staff-id="${esc(a.id)}">
      <td><strong>${esc(a.username)}</strong></td>
      <td><span class="chip chip-${esc(a.role)}">${esc(roleLabel)}</span></td>
      <td>${esc(a.venueName || venueName(a.venueId))}</td>
      <td>${a.active === false ? '<span class="chip chip-off">Disabled</span>' : '<span class="chip chip-on">Active</span>'}</td>
      <td class="row-actions">
        <button class="btn btn-ghost btn-sm" data-staff-edit="${esc(a.id)}">${ICONS.edit}<span>Edit</span></button>
        <button class="btn btn-ghost btn-sm" data-staff-del="${esc(a.id)}">${ICONS.trash}<span>Delete</span></button>
      </td>
    </tr>`;
  }).join('');

  host.innerHTML = `<div class="card table-card"><table class="table">
    <thead><tr><th>Username</th><th>Role</th><th>Venue</th><th>Status</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;

  host.querySelectorAll('[data-staff-edit]').forEach((b) => b.addEventListener('click', () => {
    const acc = adminState.staff.find((a) => a.id === b.dataset.staffEdit);
    if (acc) showStaffEditor(acc);
  }));
  host.querySelectorAll('[data-staff-del]').forEach((b) => b.addEventListener('click', async () => {
    const acc = adminState.staff.find((a) => a.id === b.dataset.staffDel);
    if (!acc) return;
    if (!(await askConfirm({ title: `Delete staff account “${acc.username}”?`, body: 'Any active sessions will be revoked immediately.', confirmLabel: 'Delete account' }))) return;
    API.del('/admin/staff/' + encodeURIComponent(acc.id), true)
      .then(() => { toast('Staff account removed.', 'success'); refreshStaff(); })
      .catch(handleAdminErr);
  }));
}

function showStaffEditor(existing) {
  const host = document.getElementById('staff-editor');
  if (!host) return;
  const editing = !!existing;
  const venues = adminState.venues || [];
  const venueOptions = venues.length
    ? venues.map((v) => `<option value="${esc(v.id)}" ${existing && existing.venueId === v.id ? 'selected' : ''}>${esc(v.name)}${v.type ? ` — ${esc(VENUE_TYPE_LABEL[v.type] || v.type)}` : ''}</option>`).join('')
    : `<option value="" disabled selected>No venues configured — add one in the Venues tab first.</option>`;
  const roleOptions = STAFF_ROLES.map((r) => `<option value="${r.v}" ${existing && existing.role === r.v ? 'selected' : ''}>${r.label}</option>`).join('');

  host.innerHTML = `
    <div class="card card-pad staff-editor" style="margin-top:14px">
      <h3>${editing ? 'Edit staff account' : 'New staff account'}</h3>
      <div class="grid-2">
        <div class="field">
          <label>Username</label>
          <input class="input" id="stf-username" type="text" autocapitalize="off" autocomplete="off" spellcheck="false"
                 value="${esc(existing ? existing.username : '')}" placeholder="e.g. sarah.k">
        </div>
        <div class="field">
          <label>Role</label>
          <select class="input" id="stf-role">${roleOptions}</select>
        </div>
        <div class="field">
          <label>Assigned venue</label>
          <select class="input" id="stf-venue" ${venues.length ? '' : 'disabled'}>${venueOptions}</select>
        </div>
        <div class="field">
          <label>${editing ? 'Reset password (optional)' : 'Password'}</label>
          <input class="input" id="stf-password" type="text" autocomplete="new-password"
                 placeholder="${editing ? 'Leave blank to keep current password' : 'At least 6 characters'}">
        </div>
        ${editing ? `<div class="field">
          <label>Status</label>
          <label class="switch"><input type="checkbox" id="stf-active" ${existing.active === false ? '' : 'checked'}><span>Account is active</span></label>
        </div>` : ''}
      </div>
      <div class="row-actions" style="margin-top:14px">
        <button class="btn btn-primary" id="stf-save">${ICONS.check}<span>${editing ? 'Save changes' : 'Create account'}</span></button>
        <button class="btn btn-ghost" id="stf-cancel">${ICONS.close}<span>Cancel</span></button>
      </div>
    </div>`;

  document.getElementById('stf-cancel').addEventListener('click', () => { host.innerHTML = ''; });
  document.getElementById('stf-save').addEventListener('click', async () => {
    const payload = {
      username: val('stf-username').trim().toLowerCase(),
      role: val('stf-role'),
      venueId: val('stf-venue'),
    };
    const pwd = val('stf-password');
    if (pwd) payload.password = pwd;
    if (editing) payload.active = document.getElementById('stf-active').checked;
    try {
      if (editing) await API.put('/admin/staff/' + encodeURIComponent(existing.id), payload, true);
      else await API.post('/admin/staff', payload, true);
      toast(editing ? 'Staff account updated.' : 'Staff account created.', 'success');
      host.innerHTML = '';
      refreshStaff();
    } catch (e) { toast(e.message || 'Save failed.', 'error'); }
  });
}

/* =============================================================================
   NEWS MANAGER
   ========================================================================== */

async function renderNewsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>News manager</h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${Admin.isAdmin() ? `<button class="btn btn-sm" id="news-push-test" title="Send a test push notification to every subscribed browser">
          ${ICONS.bell || ICONS.info}<span id="news-push-test-label">Send test push</span>
        </button>` : ''}
        <button class="btn btn-primary btn-sm" id="news-add">${ICONS.plus}<span>Add update</span></button>
      </div>
    </div>
    <div id="news-editor"></div>
    <div class="card" id="news-list">${loadingHtml()}</div>`;
  document.getElementById('news-add').addEventListener('click', () => openNewsEditor(null));
  if (Admin.isAdmin()) {
    document.getElementById('news-push-test').addEventListener('click', sendTestPush);
    refreshPushStatus();
  }
  await loadNews();
}

async function refreshPushStatus() {
  const label = document.getElementById('news-push-test-label');
  const btn = document.getElementById('news-push-test');
  if (!label || !btn) return;
  try {
    const s = await API.get('/admin/push/status', true);
    if (!s.configured) {
      label.textContent = 'Push not configured';
      btn.disabled = true;
      return;
    }
    label.textContent = s.subscriberCount === 0
      ? 'No subscribers yet'
      : `Send test push (${s.subscriberCount})`;
    btn.disabled = s.subscriberCount === 0;
  } catch (e) { /* leave default label */ }
}

async function sendTestPush() {
  const btn = document.getElementById('news-push-test');
  if (btn) btn.disabled = true;
  try {
    const r = await API.post('/admin/push/test', {}, true);
    toast(`Test push: delivered to ${r.sent}/${r.total} device(s)${r.failed ? `, ${r.failed} failed` : ''}.`, r.sent > 0 ? 'success' : 'error');
  } catch (e) { handleAdminErr(e); }
  finally { refreshPushStatus(); }
}

async function loadNews() {
  try {
    await loadCategories(); // populate the category picker + feed badge colours
    adminState.news = await API.get('/news');
  }
  catch (e) { const el = document.getElementById('news-list'); if (el) el.innerHTML = errorHtml(e.message); return; }
  renderNewsList();
}

function renderNewsList() {
  const el = document.getElementById('news-list');
  if (!el) return;
  const list = adminState.news;
  if (!list.length) { el.innerHTML = '<div class="empty" style="padding:28px">No news items yet.</div>'; return; }
  el.innerHTML = list.map((n) => {
    return `<div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title">
          ${catBadge(n.category)}
          ${n.pinned ? '<span class="badge badge-amber">Pinned</span>' : ''}
          <span>${esc(n.title)}</span>
        </div>
        <div class="mgr-body">${esc(n.body)}</div>
        <div class="mgr-sub">${esc(relTime(n.timestamp))}${n.attachments && n.attachments.length ? ` · <span class="att-count">${ICONS.paperclip} ${n.attachments.length}</span>` : ''}</div>
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(n.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(n.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openNewsEditor(adminState.news.find((n) => n.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deleteNews(b.dataset.del)));
}

// Working set of attachments for the currently-open news editor.
let neAttachments = [];

function readFileAsDataURL(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
}

function renderNeAttachments() {
  const el = document.getElementById('ne-att-list');
  if (!el) return;
  el.innerHTML = neAttachments.map((a, i) => {
    const isImg = a.type && a.type.indexOf('image/') === 0;
    const thumb = isImg ? `<img src="${a.dataUrl}" alt="">` : ICONS.file;
    return `<div class="att-chip"><span class="att-chip-thumb">${thumb}</span><span class="att-chip-name">${esc(a.name)}</span><button type="button" class="att-chip-x" data-rm="${i}" title="Remove">${ICONS.close}</button></div>`;
  }).join('');
  el.querySelectorAll('[data-rm]').forEach((b) =>
    b.addEventListener('click', () => { neAttachments.splice(Number(b.dataset.rm), 1); renderNeAttachments(); }));
}

async function onNeFiles(e) {
  const files = Array.from(e.target.files || []);
  for (const f of files) {
    if (neAttachments.length >= 4) { toast('Up to 4 attachments per post.', 'error'); break; }
    if (f.size > 3 * 1024 * 1024) { toast(`“${f.name}” is too large (max 3 MB).`, 'error'); continue; }
    try {
      const dataUrl = await readFileAsDataURL(f);
      neAttachments.push({ name: f.name, type: f.type || 'application/octet-stream', dataUrl });
    } catch (err) { toast(`Could not read “${f.name}”.`, 'error'); }
  }
  e.target.value = '';
  renderNeAttachments();
}

function openNewsEditor(item) {
  const ed = document.getElementById('news-editor');
  const it = item || { title: '', body: '', category: (CATEGORIES[0] && CATEGORIES[0].name) || 'Announcement', pinned: false };
  neAttachments = (item && Array.isArray(item.attachments)) ? item.attachments.slice() : [];
  // Category options come from the managed list; keep the item's own value even
  // if its category was later deleted.
  const catNames = CATEGORIES.length ? CATEGORIES.map((c) => c.name) : NEWS_CATS.slice();
  if (it.category && !catNames.includes(it.category)) catNames.unshift(it.category);
  ed.innerHTML = `
    <div class="editor">
      <div class="field"><label>Title</label>
        <input class="input" id="ne-title" value="${esc(it.title)}" placeholder="Headline"></div>
      <div class="row2">
        <div class="field"><label>Category</label>
          <select class="select" id="ne-cat">${catNames.map((c) => `<option ${c === it.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
        <div class="field"><label>Visibility</label>
          <div class="check-row"><input type="checkbox" id="ne-pin" ${it.pinned ? 'checked' : ''}><label for="ne-pin">Pin to top of feed</label></div></div>
      </div>
      <div class="field"><label>Body</label>
        <textarea class="textarea" id="ne-body" placeholder="Update details…">${esc(it.body)}</textarea></div>
      <div class="field"><label>Images <span class="hint">— PNG/JPG/GIF/WebP · up to 4 · max 3 MB each</span></label>
        <div class="att-editor">
          <div class="att-list" id="ne-att-list"></div>
          <label class="btn btn-ghost btn-sm att-add">${ICONS.paperclip}<span>Add files</span>
            <input type="file" id="ne-att-input" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf" multiple hidden>
          </label>
        </div>
      </div>
      ${newsDocsSectionHtml(item ? item.id : '')}
      ${translationsBlock('ne-tr', [
        { key: 'title', label: 'Title', multiline: false },
        { key: 'body',  label: 'Body',  multiline: true },
      ], it)}
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="ne-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="ne-save">${ICONS.check}<span>${item ? 'Save changes' : 'Publish update'}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  renderNeAttachments();
  wireNewsDocs(item ? item.id : '');
  document.getElementById('ne-att-input').addEventListener('change', onNeFiles);
  document.getElementById('ne-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('ne-save').addEventListener('click', () => saveNews(item ? item.id : null));
  document.getElementById('ne-title').focus();
}

async function saveNews(id) {
  const payload = {
    title: val('ne-title').trim(),
    body: val('ne-body').trim(),
    category: val('ne-cat'),
    pinned: document.getElementById('ne-pin').checked,
    attachments: neAttachments,
    translations: readTranslationsBlock('ne-tr'),
  };
  if (!payload.title) { toast('Please enter a title.', 'error'); return; }
  try {
    let created = null;
    if (id) await API.put('/news/' + id, payload, true);
    else created = await API.post('/news', payload, true);
    document.getElementById('news-editor').innerHTML = '';
    const liveNote = Admin.isEditor() ? ' — now live in the app' : '';
    if (created && created.push && created.push.total > 0) {
      toast(`Update published${liveNote} — pushed to ${created.push.sent}/${created.push.total} device(s).`, 'success');
    } else {
      toast(id ? `Update saved${liveNote}.` : `Update published${liveNote}.`, 'success');
    }
    await loadNews();
  } catch (e) { handleAdminErr(e); }
}

async function deleteNews(id) {
  if (!(await askConfirm({ title: 'Delete this news item?', body: 'This cannot be undone.', confirmLabel: 'Delete' }))) return;
  try { await API.del('/news/' + id, true); toast('Deleted.', 'success'); await loadNews(); }
  catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   PRESS CONFERENCE MANAGER
   ========================================================================== */

async function renderPressMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Press conference manager</h2>
      <button class="btn btn-primary btn-sm" id="pc-add">${ICONS.plus}<span>Add conference</span></button>
    </div>
    <div id="pc-editor"></div>
    <div class="card" id="pc-list">${loadingHtml()}</div>`;
  document.getElementById('pc-add').addEventListener('click', () => openPressEditor(null));
  // Load the Team + Room master lists so the editor's dropdowns are populated.
  try { adminState.teams = await API.get('/teams'); } catch (e) { /* editor falls back to legacy value */ }
  try { adminState.rooms = await API.get('/rooms'); } catch (e) { /* editor falls back to legacy value */ }
  await loadPress();
}

async function loadPress() {
  try { adminState.press = await API.get('/press-conferences'); }
  catch (e) { const el = document.getElementById('pc-list'); if (el) el.innerHTML = errorHtml(e.message); return; }
  renderPressList();
}

function renderPressList() {
  const el = document.getElementById('pc-list');
  if (!el) return;
  const list = adminState.press;
  if (!list.length) { el.innerHTML = '<div class="empty" style="padding:28px">No press conferences yet.</div>'; return; }
  el.innerHTML = list.map((p) => {
    const badge = STATUS_BADGE[p.status] || 'badge-gray';
    return `<div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title">
          <span class="badge ${badge}"><span class="dot"></span>${esc(p.status)}</span>
          <span>${esc(p.team)}</span>
        </div>
        <div class="mgr-sub">${esc(dayLabel(p.date))} · ${esc(p.time || '—')} · ${esc(p.room || '')}</div>
        ${p.note ? `<div class="mgr-body">${esc(p.note)}</div>` : ''}
        ${langChips(p.languages)}
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(p.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(p.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openPressEditor(adminState.press.find((p) => p.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deletePress(b.dataset.del)));
}

function openPressEditor(item) {
  const ed = document.getElementById('pc-editor');
  const it = item || { date: dayStr(0), time: '11:00', team: '', room: 'PC Room 1', status: 'Scheduled', note: '', languages: [] };
  const langs = Array.isArray(it.languages) ? it.languages : [];
  ed.innerHTML = `
    <div class="editor">
      <div class="row2">
        <div class="field"><label>Date</label><input class="input" id="pe-date" type="date" value="${esc(it.date)}"></div>
        <div class="field"><label>Time</label><input class="input" id="pe-time" type="time" value="${esc(it.time)}"></div>
      </div>
      <div class="field"><label>Team / organisation</label>
        <select class="select" id="pe-team">${masterOptions(adminState.teams, it.team, '— Select team —')}</select></div>
      <div class="row2">
        <div class="field"><label>Room</label>
          <select class="select" id="pe-room">${masterOptions(adminState.rooms, it.room)}</select></div>
        <div class="field"><label>Status</label>
          <select class="select" id="pe-status">${PC_STATUS.map((s) => `<option ${s === it.status ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>Notes</label>
        <textarea class="textarea" id="pe-note" placeholder="Speakers, topic, advisories…">${esc(it.note)}</textarea></div>
      <div class="field"><label>Official languages <span class="hint">— shown to media as country flags</span></label>
        <div class="lang-picker" id="pe-langs">${LANGUAGES.map((l) => `
          <label class="lang-opt${langs.includes(l.code) ? ' on' : ''}">
            <input type="checkbox" value="${l.code}" ${langs.includes(l.code) ? 'checked' : ''}>
            <span class="lang-flag">${l.flag}</span><span class="lang-opt-name">${esc(l.name)}</span>
          </label>`).join('')}</div>
      </div>
      ${translationsBlock('pe-tr', [
        { key: 'team',  label: 'Team / organisation', multiline: false },
        { key: 'room',  label: 'Room',                multiline: false },
        { key: 'note',  label: 'Notes',               multiline: true  },
      ], it)}
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="pe-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="pe-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add conference'}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('pe-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('pe-save').addEventListener('click', () => savePress(item ? item.id : null));
  // Toggle the selected style on each language chip as it's checked/unchecked.
  $all('#pe-langs .lang-opt input').forEach((cb) => cb.addEventListener('change', () => {
    cb.closest('.lang-opt').classList.toggle('on', cb.checked);
  }));
  document.getElementById('pe-team').focus();
}

async function savePress(id) {
  const payload = {
    date: val('pe-date'),
    time: val('pe-time'),
    team: val('pe-team').trim(),
    room: val('pe-room'),
    status: val('pe-status'),
    note: val('pe-note').trim(),
    languages: $all('#pe-langs input:checked').map((c) => c.value),
    translations: readTranslationsBlock('pe-tr'),
  };
  if (!payload.team) { toast('Please enter a team / organisation.', 'error'); return; }
  if (!payload.date || !payload.time) { toast('Please set a date and time.', 'error'); return; }
  try {
    if (id) await API.put('/press-conferences/' + id, payload, true);
    else await API.post('/press-conferences', payload, true);
    document.getElementById('pc-editor').innerHTML = '';
    const liveNote = Admin.isEditor() ? ' — now live in the app' : '';
    toast((id ? 'Conference saved' : 'Conference added') + liveNote + '.', 'success');
    await loadPress();
  } catch (e) { handleAdminErr(e); }
}

async function deletePress(id) {
  if (!(await askConfirm({ title: 'Delete this press conference?', confirmLabel: 'Delete' }))) return;
  try { await API.del('/press-conferences/' + id, true); toast('Deleted.', 'success'); await loadPress(); }
  catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   TRANSPORT / SHUTTLE MANAGER
   ========================================================================== */

async function renderTransportMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Transport &amp; shuttle manager</h2>
      <button class="btn btn-primary btn-sm" id="tr-add">${ICONS.plus}<span>Add route</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Routes appear on the client app's <strong>Transport</strong> tab, grouped by type (Stadium / Training-site shuttles).</span></p>
    <div id="tr-editor"></div>
    <div class="card" id="tr-list">${loadingHtml()}</div>`;
  document.getElementById('tr-add').addEventListener('click', () => openTransportEditor(null));
  await loadTransport();
}

async function loadTransport() {
  try {
    const [routes, venues] = await Promise.all([
      API.get('/transport'),
      API.get('/locations'),
    ]);
    adminState.transport = routes;
    adminState.venues = venues;
  } catch (e) { const el = document.getElementById('tr-list'); if (el) el.innerHTML = errorHtml(e.message); return; }
  renderTransportList();
}

function renderTransportList() {
  const el = document.getElementById('tr-list');
  if (!el) return;
  const list = adminState.transport;
  if (!list.length) { el.innerHTML = '<div class="empty" style="padding:28px">No shuttle routes yet. Add your first route.</div>'; return; }
  el.innerHTML = list.map((t) => {
    const cls = t.type === 'Training' ? 'badge-green' : 'badge-blue';
    return `<div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title"><span class="badge ${cls}">${esc(t.type)}</span><span>${esc(t.route)}</span></div>
        <div class="mgr-sub">${esc(t.frequency || '—')} · first ${esc(t.firstDeparture || '—')} · last ${esc(t.lastDeparture || '—')} · ${esc(t.duration || '—')}</div>
        <div class="mgr-sub route-status">${routeStatusLineHtml(t)}</div>
        ${t.notes ? `<div class="mgr-body">${esc(t.notes)}</div>` : ''}
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-sm" data-status="${esc(t.id)}">${ICONS.bell}<span>Status</span></button>
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(t.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(t.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openTransportEditor(adminState.transport.find((t) => t.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deleteTransport(b.dataset.del)));
  el.querySelectorAll('[data-status]').forEach((b) =>
    b.addEventListener('click', () => openRouteStatusEditor(
      adminState.transport.find((t) => t.id === b.dataset.status))));
}

function openTransportEditor(item) {
  const ed = document.getElementById('tr-editor');
  const it = item || { route: '', type: 'Stadium', from: 'Main Media Centre', to: '', frequency: '', firstDeparture: '', lastDeparture: '', duration: '', notes: '' };
  ed.innerHTML = `
    <div class="editor">
      <div class="field"><label>Route name <span class="hint">— leave blank to auto-build from destination</span></label>
        <input class="input" id="tr-route" value="${esc(it.route)}" placeholder="e.g. MMC ⇄ King Fahd International Stadium"></div>
      <div class="row2">
        <div class="field"><label>Type</label>
          <select class="select" id="tr-type">${TRANSPORT_TYPES.map((t) => `<option value="${t.v}" ${t.v === it.type ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
        <div class="field"><label>Frequency</label>
          <input class="input" id="tr-freq" value="${esc(it.frequency)}" placeholder="e.g. Every 20 min"></div>
      </div>
      <div class="row2">
        <div class="field"><label>From</label>${venuePickerHtml('tr-from', it.from)}</div>
        <div class="field"><label>To (destination)</label>${venuePickerHtml('tr-to', it.to)}</div>
      </div>
      <div class="row2">
        <div class="field"><label>First departure</label><input class="input" id="tr-first" value="${esc(it.firstDeparture)}" placeholder="08:00"></div>
        <div class="field"><label>Last departure</label><input class="input" id="tr-last" value="${esc(it.lastDeparture)}" placeholder="23:30"></div>
      </div>
      <div class="field"><label>Duration</label><input class="input" id="tr-duration" value="${esc(it.duration)}" placeholder="~25 min"></div>
      <div class="field"><label>Notes</label><textarea class="textarea" id="tr-notes" placeholder="Boarding bay, advisories…">${esc(it.notes)}</textarea></div>
      ${departuresEditorHtml(it.departures)}
      ${translationsBlock('te-tr', [
        { key: 'route',     label: 'Route name',   multiline: false },
        { key: 'from',      label: 'From',         multiline: false },
        { key: 'to',        label: 'To',           multiline: false },
        { key: 'frequency', label: 'Frequency',    multiline: false },
        { key: 'notes',     label: 'Notes',        multiline: true  },
      ], it)}
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="tr-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="tr-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add route'}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('tr-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('tr-save').addEventListener('click', () => saveTransport(item ? item.id : null));
  wireDeparturesEditor();
  bindVenuePicker('tr-from');
  bindVenuePicker('tr-to');
  const toSel = document.getElementById('tr-to');
  if (toSel) toSel.focus();
}

function venuePickerHtml(id, current) {
  const venues = adminState.venues || [];
  const groups = { MMC: [], Stadium: [], Training: [] };
  for (const v of venues) if (groups[v.type]) groups[v.type].push(v);
  const groupLabels = { MMC: 'Media Centres', Stadium: 'Stadiums', Training: 'Training sites' };
  const cur = String(current || '');
  const knownNames = new Set(venues.map((v) => v.name));
  const isCustom = cur && !knownNames.has(cur);
  const optGroups = Object.keys(groups)
    .filter((t) => groups[t].length)
    .map((t) => `<optgroup label="${esc(groupLabels[t] || t)}">${groups[t].map((v) =>
      `<option value="${esc(v.name)}" ${!isCustom && v.name === cur ? 'selected' : ''}>${esc(v.name)}</option>`
    ).join('')}</optgroup>`).join('');
  const customOpt = `<option value="__custom__" ${isCustom || !cur ? '' : ''} ${isCustom ? 'selected' : ''}>— Custom text —</option>`;
  const placeholder = cur ? '' : '<option value="" disabled selected>Choose a venue…</option>';
  return `
    <select class="select" id="${id}" data-venue-picker>${placeholder}${optGroups}${customOpt}</select>
    <input class="input" id="${id}-custom" style="margin-top:6px;${isCustom ? '' : 'display:none'}" value="${esc(isCustom ? cur : '')}" placeholder="Enter a custom location">`;
}

function bindVenuePicker(id) {
  const sel = document.getElementById(id);
  const custom = document.getElementById(id + '-custom');
  if (!sel || !custom) return;
  sel.addEventListener('change', () => {
    if (sel.value === '__custom__') {
      custom.style.display = '';
      custom.focus();
    } else {
      custom.style.display = 'none';
      custom.value = '';
    }
  });
}

function readVenuePicker(id) {
  const sel = document.getElementById(id);
  if (!sel) return '';
  if (sel.value === '__custom__') return (document.getElementById(id + '-custom').value || '').trim();
  return sel.value === '' ? '' : sel.value;
}

async function saveTransport(id) {
  const payload = {
    route: val('tr-route').trim(),
    type: val('tr-type'),
    from: readVenuePicker('tr-from'),
    to: readVenuePicker('tr-to'),
    frequency: val('tr-freq').trim(),
    firstDeparture: val('tr-first').trim(),
    lastDeparture: val('tr-last').trim(),
    duration: val('tr-duration').trim(),
    notes: val('tr-notes').trim(),
    departures: readDeparturesEditor(),
    translations: readTranslationsBlock('te-tr'),
  };
  if (!payload.route && !payload.to) { toast('Enter a destination or a route name.', 'error'); return; }
  try {
    if (id) await API.put('/transport/' + id, payload, true);
    else await API.post('/transport', payload, true);
    document.getElementById('tr-editor').innerHTML = '';
    const liveNote = Admin.isEditor() ? ' — now live in the app' : '';
    toast((id ? 'Route saved' : 'Route added') + liveNote + '.', 'success');
    await loadTransport();
  } catch (e) { handleAdminErr(e); }
}

async function deleteTransport(id) {
  if (!(await askConfirm({ title: 'Delete this shuttle route?', confirmLabel: 'Delete' }))) return;
  try { await API.del('/transport/' + id, true); toast('Deleted.', 'success'); await loadTransport(); }
  catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   CATEGORY MANAGER
   ========================================================================== */

async function renderCategoriesMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Category manager</h2>
      <button class="btn btn-primary btn-sm" id="cat-add">${ICONS.plus}<span>Add category</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Categories tag News posts. Create new ones any time — they show up in the News editor and are colour-coded in the client feed.</span></p>
    <div id="cat-editor"></div>
    <div class="card" id="cat-list">${loadingHtml()}</div>`;
  document.getElementById('cat-add').addEventListener('click', () => openCategoryEditor(null));
  await loadCategoriesAdmin();
}

async function loadCategoriesAdmin() {
  try {
    adminState.categories = await API.get('/categories');
    CATEGORIES = adminState.categories; // keep the shared badge map in sync
  } catch (e) {
    const el = document.getElementById('cat-list'); if (el) el.innerHTML = errorHtml(e.message); return;
  }
  renderCategoryList();
}

function catChip(c) {
  return `<span class="badge cat-badge" style="color:${esc(c.color)};background:${esc(c.color)}1f;border-color:${esc(c.color)}3d">${esc(c.name)}</span>`;
}

function renderCategoryList() {
  const el = document.getElementById('cat-list');
  if (!el) return;
  const list = adminState.categories;
  if (!list.length) { el.innerHTML = '<div class="empty" style="padding:28px">No categories yet. Add your first category.</div>'; return; }
  el.innerHTML = list.map((c) => `
    <div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title">${catChip(c)}<span class="mono" style="color:var(--faint);font-size:.8rem">${esc(c.color)}</span></div>
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(c.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(c.id)}">${ICONS.trash}</button>
      </div>
    </div>`).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openCategoryEditor(adminState.categories.find((c) => c.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deleteCategory(b.dataset.del)));
}

function openCategoryEditor(item) {
  const ed = document.getElementById('cat-editor');
  const it = item || { name: '', color: '#2f6bff' };
  ed.innerHTML = `
    <div class="editor">
      <div class="row2">
        <div class="field"><label>Name</label>
          <input class="input" id="cat-name" value="${esc(it.name)}" placeholder="e.g. Security"></div>
        <div class="field"><label>Colour</label>
          <div class="color-row">
            <input type="color" id="cat-color" value="${esc(it.color || '#2f6bff')}">
            <input class="input mono" id="cat-color-hex" value="${esc(it.color || '#2f6bff')}" placeholder="#2f6bff">
          </div>
        </div>
      </div>
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="cat-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="cat-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add category'}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  const picker = document.getElementById('cat-color');
  const hex = document.getElementById('cat-color-hex');
  picker.addEventListener('input', () => { hex.value = picker.value; });
  hex.addEventListener('input', () => { if (/^#[0-9a-fA-F]{6}$/.test(hex.value)) picker.value = hex.value; });
  document.getElementById('cat-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('cat-save').addEventListener('click', () => saveCategory(item ? item.id : null));
  document.getElementById('cat-name').focus();
}

async function saveCategory(id) {
  const name = val('cat-name').trim();
  let color = val('cat-color-hex').trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) color = val('cat-color'); // fall back to the picker
  if (!name) { toast('Please enter a category name.', 'error'); return; }
  try {
    if (id) await API.put('/categories/' + id, { name, color }, true);
    else await API.post('/categories', { name, color }, true);
    document.getElementById('cat-editor').innerHTML = '';
    toast(id ? 'Category saved.' : 'Category added.', 'success');
    await loadCategoriesAdmin();
  } catch (e) { handleAdminErr(e); }
}

async function deleteCategory(id) {
  if (!(await askConfirm({ title: 'Delete this category?', body: 'Existing news keeps its label but loses the colour.', confirmLabel: 'Delete' }))) return;
  try { await API.del('/categories/' + id, true); toast('Category deleted.', 'success'); await loadCategoriesAdmin(); }
  catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   TEAMS & PC ROOMS — simple name-only master lists (feed the Press editor)
   ========================================================================== */

const NAME_MASTERS = {
  teams: { title: 'Team manager', add: 'Add team', endpoint: '/teams', state: 'teams', ph: 'e.g. Japan',
    hasCode: true, codePh: 'e.g. JPN', codeLabel: 'Team code (FIFA 3-letter)',
    note: 'Teams populate the <strong>Team</strong> dropdown in the Press Conference editor. The optional 3-letter code renders on stadium boards and match cards.' },
  rooms: { title: 'PC Room manager', add: 'Add room', endpoint: '/rooms', state: 'rooms', ph: 'e.g. PC Room 3',
    note: 'PC rooms populate the <strong>Room</strong> dropdown in the Press Conference editor.' },
};

// Build <option>s from a master list, preserving a legacy/custom current value
// that may not be present in the list.
function masterOptions(list, current, blankLabel) {
  const names = (list || []).map((x) => x.name);
  const out = [];
  if (blankLabel !== undefined) out.push(`<option value="">${esc(blankLabel)}</option>`);
  if (current && !names.includes(current)) out.push(`<option selected>${esc(current)}</option>`);
  for (const n of names) out.push(`<option ${n === current ? 'selected' : ''}>${esc(n)}</option>`);
  return out.join('');
}

async function renderNameMasterMgr(kind) {
  const cfg = NAME_MASTERS[kind];
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>${cfg.title}</h2>
      <button class="btn btn-primary btn-sm" id="nm-add">${ICONS.plus}<span>${cfg.add}</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>${cfg.note}</span></p>
    <div id="nm-editor"></div>
    <div class="card" id="nm-list">${loadingHtml()}</div>`;
  document.getElementById('nm-add').addEventListener('click', () => openNameEditor(kind, null));
  await loadNameMaster(kind);
}

async function loadNameMaster(kind) {
  const cfg = NAME_MASTERS[kind];
  try {
    adminState[cfg.state] = await API.get(cfg.endpoint);
  } catch (e) {
    const el = document.getElementById('nm-list'); if (el) el.innerHTML = errorHtml(e.message); return;
  }
  renderNameList(kind);
}

function renderNameList(kind) {
  const cfg = NAME_MASTERS[kind];
  const el = document.getElementById('nm-list');
  if (!el) return;
  const list = adminState[cfg.state];
  if (!list.length) { el.innerHTML = `<div class="empty" style="padding:28px">Nothing here yet — ${esc(cfg.add.toLowerCase())}.</div>`; return; }
  el.innerHTML = list.map((it) => {
    const codePill = (cfg.hasCode && it.code)
      ? `<span class="mono venue-code-pill" title="${esc(cfg.codeLabel || 'Code')}">${esc(it.code)}</span>`
      : '';
    return `<div class="mgr-item">
      <div class="mgr-main"><div class="mgr-title">${codePill}<span>${esc(it.name)}</span></div></div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(it.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(it.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openNameEditor(kind, adminState[cfg.state].find((x) => x.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deleteName(kind, b.dataset.del)));
}

function openNameEditor(kind, item) {
  const cfg = NAME_MASTERS[kind];
  const ed = document.getElementById('nm-editor');
  const it = item || { name: '', code: '' };
  const codeRow = cfg.hasCode ? `
    <div class="field"><label>${esc(cfg.codeLabel || 'Code')} <span class="hint">— optional, 2–4 letters</span></label>
      <input class="input mono" id="nm-code" value="${esc(it.code || '')}" maxlength="4" style="text-transform:uppercase" placeholder="${esc(cfg.codePh || '')}"></div>` : '';
  ed.innerHTML = `
    <div class="editor">
      <div class="field"><label>Name</label>
        <input class="input" id="nm-name" value="${esc(it.name)}" placeholder="${esc(cfg.ph)}"></div>
      ${codeRow}
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="nm-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="nm-save">${ICONS.check}<span>${item ? 'Save changes' : cfg.add}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('nm-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('nm-save').addEventListener('click', () => saveName(kind, item ? item.id : null));
  document.getElementById('nm-name').focus();
}

async function saveName(kind, id) {
  const cfg = NAME_MASTERS[kind];
  const name = val('nm-name').trim();
  if (!name) { toast('Please enter a name.', 'error'); return; }
  const payload = { name };
  if (cfg.hasCode) {
    const code = (val('nm-code') || '').trim().toUpperCase();
    if (code && !/^[A-Z0-9]{2,4}$/.test(code)) {
      toast('Code must be 2–4 uppercase letters or digits.', 'error');
      return;
    }
    payload.code = code;
  }
  try {
    if (id) await API.put(cfg.endpoint + '/' + id, payload, true);
    else await API.post(cfg.endpoint, payload, true);
    document.getElementById('nm-editor').innerHTML = '';
    toast(id ? 'Saved.' : 'Added.', 'success');
    await loadNameMaster(kind);
  } catch (e) { handleAdminErr(e); }
}

async function deleteName(kind, id) {
  if (!(await askConfirm({ title: 'Delete this entry?', body: 'Existing records keep their text label.', confirmLabel: 'Delete' }))) return;
  try { await API.del(NAME_MASTERS[kind].endpoint + '/' + id, true); toast('Deleted.', 'success'); await loadNameMaster(kind); }
  catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   APP TABS — add / customise tabs in the Media Client app
   ========================================================================== */

const TAB_TYPES = [
  { v: 'static', label: 'Static content (HTML)' },
  { v: 'feed', label: 'News feed' },
  { v: 'external-link', label: 'External link' },
];
const TAB_PERMS = [
  { v: 'all', label: 'Everyone' },
  { v: 'admin', label: 'Admins only' },
  { v: 'volunteer', label: 'Volunteers only' },
];
const TAB_TYPE_LABEL = { 'static': 'Static', 'feed': 'Feed', 'external-link': 'Link' };

// Built-in client-app tabs — must mirror the TABS list in public/js/app.js.
// Admins can rename, reorder or hide these, but not delete them.
// (Meal vouchers moved into My Hub, so there is no Voucher tab any more.)
const BUILT_IN_TABS = [
  { id: 'news', defaultLabel: 'News' },
  { id: 'press', defaultLabel: 'PCR Info' },
  { id: 'transport', defaultLabel: 'Shuttles' },
  { id: 'me', defaultLabel: 'My Hub' },
];

async function renderAppTabsMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head">
      <h2>Client app tabs</h2>
      <button class="btn btn-primary btn-sm" id="tab-add">${ICONS.plus}<span>Add tab</span></button>
    </div>
    <p class="mgr-note">${ICONS.info}<span>Rename, reorder, or restyle the built-in tabs below, and pick which tab the client app opens by default. Lower <strong>Order</strong> values appear first; hide a built-in tab without deleting it via the toggle. Changes are logged in the Overview activity feed.</span></p>

    <div class="card card-pad" id="builtin-tabs-section" style="margin-bottom:14px">
      <h3 style="margin:0 0 10px;font-size:.98rem">Built-in tabs</h3>
      <div id="builtin-tabs-list">${loadingHtml()}</div>
      <div class="field" style="margin-top:14px;margin-bottom:0">
        <label>Default landing tab <span class="hint">— what the client app opens on launch</span></label>
        <select class="select" id="default-tab" style="max-width:360px"></select>
      </div>
      <div class="editor-actions" style="margin-top:12px">
        <button class="btn btn-ghost btn-sm" id="builtin-reset">Reset all</button>
        <button class="btn btn-primary btn-sm" id="builtin-save">${ICONS.check}<span>Save built-in tab changes</span></button>
      </div>
    </div>

    <div id="tab-editor"></div>
    <div class="card" id="tab-list">${loadingHtml()}</div>`;
  document.getElementById('tab-add').addEventListener('click', () => openTabEditor(null));
  document.getElementById('builtin-save').addEventListener('click', saveBuiltInTabs);
  document.getElementById('builtin-reset').addEventListener('click', resetBuiltInTabs);
  await Promise.all([loadBuiltInTabs(), loadAppTabs()]);
}

const DEFAULT_BUILT_IN_ICON = { news: 'news', press: 'mic', transport: 'bus', me: 'users' };

async function loadBuiltInTabs() {
  try {
    const theme = await API.get('/theme');
    adminState.builtInTabs = (theme && theme.builtInTabs) || {};
    adminState.defaultTab = (theme && theme.defaultTab) || '';
  } catch (e) {
    adminState.builtInTabs = {};
    adminState.defaultTab = '';
  }
  renderBuiltInTabsList();
  renderDefaultTabSelect();
}

/** Compact icon-picker cell: shows the currently selected glyph in a rounded
 *  tile that opens a small popover of alternatives from TAB_ICON_GALLERY. */
function iconPickerHtml(fieldName, currentIcon, fallbackIcon) {
  const chosen = (currentIcon && ICONS[currentIcon]) ? currentIcon : fallbackIcon;
  const glyph = ICONS[chosen] || ICONS.file;
  return `<div class="icon-picker" data-field="${esc(fieldName)}" data-value="${esc(currentIcon || '')}">
    <button type="button" class="icon-picker-trigger" title="Change icon">${glyph}</button>
    <div class="icon-picker-menu" hidden>
      ${(currentIcon ? `<button type="button" class="icon-picker-clear" data-icon="">Use default (${esc(fallbackIcon)})</button>` : '')}
      <div class="icon-picker-grid">
        ${(TAB_ICON_GALLERY || []).map((name) => `
          <button type="button" class="icon-picker-option ${name === chosen ? 'active' : ''}" data-icon="${esc(name)}" title="${esc(name)}">${ICONS[name] || ICONS.file}</button>
        `).join('')}
      </div>
    </div>
  </div>`;
}

function wireIconPicker(root) {
  root.querySelectorAll('.icon-picker').forEach((picker) => {
    const trigger = picker.querySelector('.icon-picker-trigger');
    const menu = picker.querySelector('.icon-picker-menu');
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      // Close any other open pickers first — only one open at a time.
      document.querySelectorAll('.icon-picker-menu:not([hidden])').forEach((m) => { if (m !== menu) m.hidden = true; });
      menu.hidden = !menu.hidden;
    });
    menu.querySelectorAll('button[data-icon]').forEach((opt) => {
      opt.addEventListener('click', () => {
        const iconName = opt.dataset.icon;
        picker.dataset.value = iconName;
        // Repaint the trigger with the newly selected glyph.
        const fallback = picker.dataset.fallback || 'file';
        const preview = (iconName && ICONS[iconName]) ? ICONS[iconName] : (ICONS[fallback] || ICONS.file);
        trigger.innerHTML = preview;
        menu.hidden = true;
      });
    });
  });
}

// Global click closes any open picker menus when tapping outside.
document.addEventListener('click', (e) => {
  if (!e.target.closest('.icon-picker')) {
    document.querySelectorAll('.icon-picker-menu:not([hidden])').forEach((m) => { m.hidden = true; });
  }
});

function renderBuiltInTabsList() {
  const el = document.getElementById('builtin-tabs-list');
  if (!el) return;
  const overrides = adminState.builtInTabs || {};
  el.innerHTML = BUILT_IN_TABS.map((t, i) => {
    const o = overrides[t.id] || {};
    const label = typeof o.label === 'string' && o.label ? o.label : t.defaultLabel;
    const order = Number.isFinite(o.order) ? o.order : i + 1;
    const hidden = !!o.hidden;
    const fallbackIcon = DEFAULT_BUILT_IN_ICON[t.id] || 'file';
    return `<div class="mgr-item" data-builtin="${esc(t.id)}">
      <div class="mgr-main" style="display:grid;grid-template-columns:auto 1fr 90px auto;gap:8px;align-items:center">
        <div data-fallback="${esc(fallbackIcon)}">${iconPickerHtml('iconName', o.iconName || '', fallbackIcon)}</div>
        <input class="input" data-field="label" value="${esc(label)}" placeholder="${esc(t.defaultLabel)}" maxlength="30" aria-label="Label for ${esc(t.id)}">
        <input class="input" data-field="order" type="number" value="${esc(order)}" step="1" aria-label="Order for ${esc(t.id)}">
        <label style="display:flex;align-items:center;gap:6px;font-size:.85rem;color:var(--muted);white-space:nowrap">
          <input type="checkbox" data-field="hidden" ${hidden ? 'checked' : ''}>
          Hide
        </label>
      </div>
    </div>`;
  }).join('');
  // Copy the fallback icon down to each picker so the "clear" option previews correctly.
  el.querySelectorAll('[data-builtin]').forEach((row) => {
    const fallback = row.querySelector('[data-fallback]')?.dataset.fallback || 'file';
    const picker = row.querySelector('.icon-picker');
    if (picker) picker.dataset.fallback = fallback;
  });
  wireIconPicker(el);
}

function renderDefaultTabSelect() {
  const sel = document.getElementById('default-tab');
  if (!sel) return;
  const current = adminState.defaultTab || '';
  const custom = adminState.appTabs || [];
  const opts = [
    `<option value="">News (default)</option>`,
    ...BUILT_IN_TABS.map((t) => {
      const label = adminState.builtInTabs?.[t.id]?.label || t.defaultLabel;
      return `<option value="${esc(t.id)}" ${current === t.id ? 'selected' : ''}>${esc(label)}</option>`;
    }),
    ...custom.map((t) => {
      const id = 'ct-' + t.id;
      return `<option value="${esc(id)}" ${current === id ? 'selected' : ''}>${esc(t.title)} (custom)</option>`;
    }),
  ];
  sel.innerHTML = opts.join('');
}

async function saveBuiltInTabs() {
  const payload = {};
  document.querySelectorAll('#builtin-tabs-list [data-builtin]').forEach((row) => {
    const id = row.dataset.builtin;
    const def = BUILT_IN_TABS.find((t) => t.id === id);
    const label = row.querySelector('[data-field="label"]').value.trim();
    const order = Number(row.querySelector('[data-field="order"]').value);
    const hidden = row.querySelector('[data-field="hidden"]').checked;
    const iconName = row.querySelector('.icon-picker').dataset.value || '';
    const entry = {};
    if (label && label !== def.defaultLabel) entry.label = label;
    if (Number.isFinite(order)) entry.order = order;
    if (hidden) entry.hidden = true;
    if (iconName) entry.iconName = iconName;
    if (Object.keys(entry).length) payload[id] = entry;
  });
  const defaultTab = document.getElementById('default-tab').value || '';
  const btn = document.getElementById('builtin-save');
  if (btn) btn.disabled = true;
  try {
    const r = await API.put('/theme', { builtInTabs: payload, defaultTab }, true);
    adminState.builtInTabs = (r && r.builtInTabs) || {};
    adminState.defaultTab = (r && r.defaultTab) || '';
    renderBuiltInTabsList();
    renderDefaultTabSelect();
    toast('Built-in tab settings updated.', 'success');
  } catch (e) { handleAdminErr(e); }
  finally { if (btn) btn.disabled = false; }
}

async function resetBuiltInTabs() {
  if (!(await askConfirm({ tone: 'warning', title: 'Reset all built-in tabs?', body: 'Each tab goes back to its default label, icon and order, and the default landing tab is cleared.', confirmLabel: 'Reset tabs' }))) return;
  try {
    const r = await API.put('/theme', { builtInTabs: {}, defaultTab: '' }, true);
    adminState.builtInTabs = (r && r.builtInTabs) || {};
    adminState.defaultTab = (r && r.defaultTab) || '';
    renderBuiltInTabsList();
    renderDefaultTabSelect();
    toast('Built-in tabs reset.', 'success');
  } catch (e) { handleAdminErr(e); }
}

async function loadAppTabs() {
  try { adminState.appTabs = await API.get('/tabs', true); }
  catch (e) { const el = document.getElementById('tab-list'); if (el) el.innerHTML = errorHtml(e.message); return; }
  renderAppTabList();
  // The default-tab dropdown lists custom tabs too, so re-render it once
  // the custom list is known.
  renderDefaultTabSelect();
}

function renderAppTabList() {
  const el = document.getElementById('tab-list');
  if (!el) return;
  const list = adminState.appTabs;
  if (!list.length) { el.innerHTML = '<div class="empty" style="padding:28px">No custom tabs yet. Add your first tab.</div>'; return; }
  el.innerHTML = list.map((t) => {
    const perm = TAB_PERMS.find((p) => p.v === (t.permissions || 'all'));
    return `<div class="mgr-item">
      <div class="mgr-main">
        <div class="mgr-title">
          <span class="badge badge-blue">${esc(TAB_TYPE_LABEL[t.content_type] || t.content_type)}</span>
          ${t.permissions && t.permissions !== 'all' ? `<span class="badge badge-amber">${esc(perm ? perm.label : t.permissions)}</span>` : ''}
          <span>${esc(t.title)}</span>
        </div>
        <div class="mgr-sub">order ${esc(t.order || 0)} · <span class="mono">${esc(t.route)}</span>${t.content_type === 'external-link' && t.content ? ` · ${esc(t.content)}` : ''}</div>
      </div>
      <div class="mgr-actions">
        <button class="btn btn-ghost btn-icon" title="Edit" data-edit="${esc(t.id)}">${ICONS.edit}</button>
        <button class="btn btn-danger btn-icon" title="Delete" data-del="${esc(t.id)}">${ICONS.trash}</button>
      </div>
    </div>`;
  }).join('');
  el.querySelectorAll('[data-edit]').forEach((b) =>
    b.addEventListener('click', () => openTabEditor(adminState.appTabs.find((t) => t.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', () => deleteAppTab(b.dataset.del)));
}

function tabContentField(type, content) {
  if (type === 'feed') {
    return '<div class="muted" style="font-size:.9rem;padding:4px 2px">This tab shows the live News feed — no content needed.</div>';
  }
  if (type === 'external-link') {
    return `<input class="input" id="tab-content" type="url" value="${esc(content || '')}" placeholder="https://example.com/media-guide">`;
  }
  return `<textarea class="textarea" id="tab-content" placeholder="&lt;h1&gt;Welcome to the Custom Tab&lt;/h1&gt;">${esc(content || '')}</textarea>`;
}

function openTabEditor(item) {
  const ed = document.getElementById('tab-editor');
  const it = item || { title: '', route: '', content_type: 'static', content: '', order: (adminState.appTabs.length + 1) * 10, permissions: 'all', iconName: '' };
  const fallbackIcon = CUSTOM_TAB_ICON[it.content_type] || 'file';
  ed.innerHTML = `
    <div class="editor">
      <div class="row2">
        <div class="field"><label>Title</label>
          <input class="input" id="tab-title" value="${esc(it.title)}" placeholder="e.g. Media Guide"></div>
        <div class="field"><label>Route <span class="hint">— leave blank to auto-build from the title</span></label>
          <input class="input mono" id="tab-route" value="${esc(it.route)}" placeholder="/media-guide"></div>
      </div>
      <div class="row2">
        <div class="field"><label>Content type</label>
          <select class="select" id="tab-type">${TAB_TYPES.map((t) => `<option value="${t.v}" ${t.v === it.content_type ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
        <div class="field"><label>Visible to</label>
          <select class="select" id="tab-perm">${TAB_PERMS.map((p) => `<option value="${p.v}" ${p.v === (it.permissions || 'all') ? 'selected' : ''}>${p.label}</option>`).join('')}</select></div>
      </div>
      <div class="row2">
        <div class="field"><label>Icon <span class="hint">— shown in the client nav bar</span></label>
          <div id="tab-icon-wrap" data-fallback="${esc(fallbackIcon)}">${iconPickerHtml('iconName', it.iconName || '', fallbackIcon)}</div>
        </div>
        <div class="field"><label>Order <span class="hint">— lower numbers appear first</span></label>
          <input class="input" id="tab-order" type="number" value="${esc(it.order || 0)}"></div>
      </div>
      <div class="field"><label>Content</label><div id="tab-content-wrap">${tabContentField(it.content_type, it.content)}</div></div>
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="tab-cancel">Cancel</button>
        <button class="btn btn-primary btn-sm" id="tab-save">${ICONS.check}<span>${item ? 'Save changes' : 'Add tab'}</span></button>
      </div>
    </div>`;
  ed.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('tab-type').addEventListener('change', (e) => {
    const cur = document.getElementById('tab-content');
    document.getElementById('tab-content-wrap').innerHTML = tabContentField(e.target.value, cur ? cur.value : '');
  });
  const iconWrap = document.getElementById('tab-icon-wrap');
  const picker = iconWrap.querySelector('.icon-picker');
  if (picker) picker.dataset.fallback = iconWrap.dataset.fallback;
  wireIconPicker(iconWrap);
  document.getElementById('tab-cancel').addEventListener('click', () => { ed.innerHTML = ''; });
  document.getElementById('tab-save').addEventListener('click', () => saveAppTab(item ? item.id : null));
  document.getElementById('tab-title').focus();
}

async function saveAppTab(id) {
  const contentEl = document.getElementById('tab-content');
  const iconPicker = document.querySelector('#tab-icon-wrap .icon-picker');
  const payload = {
    title: val('tab-title').trim(),
    route: val('tab-route').trim(),
    content_type: val('tab-type'),
    content: contentEl ? contentEl.value : '',
    order: Number(val('tab-order')) || 0,
    permissions: val('tab-perm'),
    iconName: iconPicker ? (iconPicker.dataset.value || '') : '',
  };
  if (!payload.title) { toast('Please enter a tab title.', 'error'); return; }
  if (payload.content_type === 'external-link' && !/^https?:\/\//i.test(payload.content.trim())) {
    toast('External-link tabs need a full URL (https://…).', 'error');
    return;
  }
  try {
    const r = id
      ? await API.put('/admin/tabs/' + id, payload, true)
      : await API.post('/admin/tabs', payload, true);
    adminState.appTabs = r.tabs || [];
    document.getElementById('tab-editor').innerHTML = '';
    toast(id ? 'Tab saved.' : 'Tab added — it is now live in the client app.', 'success');
    renderAppTabList();
  } catch (e) { handleAdminErr(e); }
}

async function deleteAppTab(id) {
  if (!(await askConfirm({ title: 'Remove this tab from the client app?', confirmLabel: 'Remove tab' }))) return;
  try {
    const r = await API.del('/admin/tabs/' + id, true);
    adminState.appTabs = r.tabs || [];
    toast('Tab removed.', 'success');
    renderAppTabList();
  } catch (e) { handleAdminErr(e); }
}

/* =============================================================================
   RESET — wipe all voucher data (danger zone)
   ========================================================================== */

function renderResetMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="admin-head"><h2>Reset voucher data</h2></div>
    <div class="card card-pad" style="border-color:#e5b6b6">
      <div class="alert alert-error" style="margin-bottom:14px">${ICONS.alert}
        <div><strong>Danger zone.</strong> This permanently deletes <strong>every voucher</strong> — Pending, Redeemed and Expired — and resets all counters and the live analytics feed. Registered media, venues, news, press conferences, transport and design settings are kept. This cannot be undone.</div>
      </div>
      <div class="field">
        <label for="reset-confirm">Type <strong>RESET</strong> to confirm</label>
        <input class="input mono" id="reset-confirm" autocomplete="off" placeholder="RESET" style="max-width:240px">
      </div>
      <button class="btn btn-danger" id="reset-go" disabled>${ICONS.trash}<span>Clear all voucher data</span></button>
      <p class="mgr-note" style="margin-top:14px">${ICONS.info}<span>Every reset is recorded in the Overview <strong>Admin activity</strong> feed with a timestamp, for accountability.</span></p>
    </div>`;

  const input = document.getElementById('reset-confirm');
  const btn = document.getElementById('reset-go');
  input.addEventListener('input', () => { btn.disabled = input.value.trim() !== 'RESET'; });
  btn.addEventListener('click', doResetVouchers);
}

async function doResetVouchers() {
  if (!(await askConfirm({ title: 'Final check: delete ALL voucher data?', body: 'Every voucher is permanently deleted. This cannot be undone.', confirmLabel: 'Delete all vouchers' }))) return;
  const btn = document.getElementById('reset-go');
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner" style="width:16px;height:16px;border-width:2px;margin:0"></span><span>Resetting…</span>`;
  try {
    const r = await API.post('/admin/reset-vouchers', { confirm: true }, true);
    toast(`Voucher data cleared (${r.removed} removed).`, 'success');
    renderResetMgr();
  } catch (e) {
    handleAdminErr(e);
    btn.disabled = false;
    btn.innerHTML = `${ICONS.trash}<span>Clear all voucher data</span>`;
  }
}

/* =============================================================================
   DESIGN & BRANDING
   ========================================================================== */

const DESIGN_DEFAULTS = {
  brandColor: '#12274a', accentColor: '#2f6bff', bgColor: '#eef1f5',
  font: 'IBM Plex Sans', headerTitle: '', headerSubtitle: '', logo: '', appIcon: '', background: '',
  appName: '', appShortName: '',
};
let designLogo = '';
let designAppIcon = '';
let designBg = '';

async function renderDesignMgr() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `<div class="admin-head"><h2>Design &amp; branding</h2></div><div id="design-body">${loadingHtml()}</div>`;
  try { adminState.theme = await API.get('/theme'); }
  catch (e) { const el = document.getElementById('design-body'); if (el) el.innerHTML = errorHtml(e.message); return; }
  renderDesignForm();
}

function designColorField(id, label, value) {
  return `<div class="field"><label>${label}</label>
    <div class="color-row">
      <input type="color" id="${id}" value="${esc(value)}">
      <input class="input mono" id="${id}-hex" value="${esc(value)}">
    </div></div>`;
}

function renderDesignForm() {
  const t = { ...DESIGN_DEFAULTS, ...(adminState.theme || {}) };
  designLogo = t.logo || '';
  designAppIcon = t.appIcon || '';
  designBg = t.background || '';
  document.getElementById('design-body').innerHTML = `
    <p class="mgr-note">${ICONS.info}<span>Tailor the look for your event — changes preview instantly. Click <strong>Save &amp; apply</strong> to publish for everyone (client &amp; admin).</span></p>
    <div id="design-preview"></div>
    <div class="card card-pad">
      <div class="row2">
        <div class="field"><label>App name <span class="hint">— install prompt &amp; app title</span></label><input class="input" id="d-appname" value="${esc(t.appName)}" placeholder="AFC 2027 Media Hub — Meal Vouchers"></div>
        <div class="field"><label>Short name <span class="hint">— label under the home-screen icon</span></label><input class="input" id="d-appshort" value="${esc(t.appShortName)}" placeholder="Media Hub"></div>
      </div>
      <div class="row2">
        <div class="field"><label>Header title</label><input class="input" id="d-title" value="${esc(t.headerTitle)}" placeholder="Media Hub"></div>
        <div class="field"><label>Header subtitle</label><input class="input" id="d-sub" value="${esc(t.headerSubtitle)}" placeholder="AFC Asian Cup 2027"></div>
      </div>
      <div class="row2">
        ${designColorField('d-brand', 'Brand colour (header)', t.brandColor)}
        ${designColorField('d-accent', 'Accent colour (buttons)', t.accentColor)}
      </div>
      <div class="row2">
        ${designColorField('d-bg', 'Page background colour', t.bgColor)}
        <div class="field"><label>Font</label><select class="select" id="d-font">${THEME_FONTS.map((f) => `<option ${f.name === t.font ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select></div>
      </div>
      <div class="row2">
        <div class="field"><label>Header logo <span class="hint">— brand-mark in the app bar · max 1 MB</span></label>
          <div class="att-editor"><div class="att-list" id="d-logo-list"></div>
            <label class="btn btn-ghost btn-sm att-add">${ICONS.plus}<span>Upload logo</span><input type="file" id="d-logo-input" accept="image/png,image/jpeg,image/webp,image/svg+xml" hidden></label></div>
        </div>
        <div class="field"><label>App / install icon <span class="hint">— home-screen icon · max 1 MB</span></label>
          <div class="att-editor"><div class="att-list" id="d-appicon-list"></div>
            <label class="btn btn-ghost btn-sm att-add">${ICONS.plus}<span>Upload icon</span><input type="file" id="d-appicon-input" accept="image/png,image/jpeg,image/webp,image/svg+xml" hidden></label></div>
          <p class="hint" style="margin:6px 2px 0">Leave empty to reuse the header logo for the installed-app icon.</p>
        </div>
      </div>
      <div class="row2">
        <div class="field"><label>Background image <span class="hint">— optional · max 2.5 MB</span></label>
          <div class="att-editor"><div class="att-list" id="d-bg-list"></div>
            <label class="btn btn-ghost btn-sm att-add">${ICONS.plus}<span>Upload background</span><input type="file" id="d-bg-input" accept="image/png,image/jpeg,image/webp" hidden></label></div>
        </div>
        <div class="field"></div>
      </div>
      <div class="lang-section">
        <h3 class="lang-h">${ICONS.globe}<span>Languages &amp; messages</span></h3>
        <p class="hint" style="margin:0 2px 12px">Pick a second language to show <strong>stacked under</strong> the English text across the app. You can also edit any English message or its translation below.</p>
        <div class="field" style="max-width:340px"><label>Second language</label>
          <select class="select" id="d-secondlang">
            <option value="">None — English only</option>
            ${LANGUAGES.filter((l) => l.code !== 'en').map((l) => `<option value="${l.code}" ${t.secondLanguage === l.code ? 'selected' : ''}>${l.flag} ${esc(l.name)} — ${esc(l.native)}</option>`).join('')}
          </select>
        </div>
        <div id="ui-tr-wrap"></div>
      </div>
      <div class="editor-actions">
        <button class="btn btn-ghost btn-sm" id="d-reset">Reset to defaults</button>
        <button class="btn btn-primary btn-sm" id="d-save">${ICONS.check}<span>Save &amp; apply</span></button>
      </div>
    </div>`;

  ['d-appname', 'd-appshort', 'd-title', 'd-sub', 'd-font'].forEach((id) => document.getElementById(id).addEventListener('input', onDesignChange));
  [['d-brand', 'd-brand-hex'], ['d-accent', 'd-accent-hex'], ['d-bg', 'd-bg-hex']].forEach(([p, h]) => {
    const pk = document.getElementById(p), hx = document.getElementById(h);
    pk.addEventListener('input', () => { hx.value = pk.value; onDesignChange(); });
    hx.addEventListener('input', () => { if (/^#[0-9a-fA-F]{6}$/.test(hx.value)) { pk.value = hx.value; onDesignChange(); } });
  });
  document.getElementById('d-logo-input').addEventListener('change', (e) => onDesignFile(e, 'logo'));
  document.getElementById('d-appicon-input').addEventListener('change', (e) => onDesignFile(e, 'appicon'));
  document.getElementById('d-bg-input').addEventListener('change', (e) => onDesignFile(e, 'bg'));
  document.getElementById('d-save').addEventListener('click', saveDesign);
  document.getElementById('d-reset').addEventListener('click', resetDesign);
  const slSel = document.getElementById('d-secondlang');
  slSel.addEventListener('change', () => renderUiTranslations(slSel.value));
  renderUiTranslations(slSel.value);
  renderDesignAssets();
  onDesignChange();
}

// Build the grouped translation editor: an English "message" field for every
// UI string, plus a second-language field when one is selected. Pre-filled from
// the saved admin overrides (THEME.uiStrings) falling back to the shipped
// catalogue (UI_STRINGS). Uses data-key/data-lang so keys with dots are safe.
function renderUiTranslations(sl) {
  const wrap = document.getElementById('ui-tr-wrap');
  if (!wrap) return;
  const ov = (adminState.theme && adminState.theme.uiStrings) || {};
  const slLang = langByCode(sl);
  const dir = (slLang && slLang.rtl) ? ' dir="rtl"' : '';
  const cols = sl ? ' two-col' : '';
  let html = '';
  for (const g of UI_STRING_GROUPS) {
    html += `<div class="tr-group"><div class="tr-group-h">${esc(g.label)}</div>`;
    for (const key of g.keys) {
      const def = UI_STRINGS[key] || {};
      const enVal = (ov[key] && ov[key].en) || def.en || '';
      html += `<div class="tr-row${cols}">
        <div class="tr-cell"><span class="tr-lang">EN</span>
          <input class="input ui-tr" data-key="${esc(key)}" data-lang="en" value="${esc(enVal)}"></div>`;
      if (sl) {
        const slVal = (ov[key] && ov[key][sl]) || def[sl] || '';
        html += `<div class="tr-cell"><span class="tr-lang">${esc(String(sl).toUpperCase())}</span>
          <input class="input ui-tr"${dir} data-key="${esc(key)}" data-lang="${esc(sl)}" value="${esc(slVal)}" placeholder="${esc(def[sl] || 'Translation…')}"></div>`;
      }
      html += `</div>`;
    }
    html += `</div>`;
  }
  wrap.innerHTML = html;
}

// Collect only the values that DIFFER from the shipped catalogue default, so the
// saved override map stays small (untouched fields fall back to the defaults).
function readUiStrings() {
  const out = {};
  $all('#ui-tr-wrap .ui-tr').forEach((inp) => {
    const key = inp.dataset.key;
    const lang = inp.dataset.lang;
    const v = inp.value.trim();
    const def = (UI_STRINGS[key] && UI_STRINGS[key][lang]) || '';
    if (v && v !== def) { (out[key] = out[key] || {})[lang] = v; }
  });
  return out;
}

function readDesignForm() {
  return {
    appName: val('d-appname').trim(),
    appShortName: val('d-appshort').trim(),
    headerTitle: val('d-title').trim(),
    headerSubtitle: val('d-sub').trim(),
    brandColor: val('d-brand-hex').trim() || val('d-brand'),
    accentColor: val('d-accent-hex').trim() || val('d-accent'),
    bgColor: val('d-bg-hex').trim() || val('d-bg'),
    font: val('d-font'),
    logo: designLogo,
    appIcon: designAppIcon,
    background: designBg,
    secondLanguage: val('d-secondlang'),
    uiStrings: readUiStrings(),
  };
}

function onDesignChange() {
  const t = readDesignForm();
  applyTheme(t);      // live-recolour the admin page
  if (t.logo) applyLogo(t.logo);
  else { const m = document.getElementById('brand-mark'); if (m) { m.innerHTML = ICONS.dash; m.style.background = ''; m.style.boxShadow = ''; } }
  renderDesignPreview(t);
}

function renderDesignPreview(t) {
  const el = document.getElementById('design-preview');
  if (!el) return;
  const brand = /^#[0-9a-fA-F]{6}$/.test(t.brandColor) ? t.brandColor : '#12274a';
  const accent = /^#[0-9a-fA-F]{6}$/.test(t.accentColor) ? t.accentColor : '#2f6bff';
  const mark = t.logo
    ? `<img src="${t.logo}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">`
    : ICONS.ticket;
  el.innerHTML = `
    <div class="design-preview-card">
      <div class="dp-bar" style="background:linear-gradient(120deg, ${brand}, ${mixHex(brand, '#ffffff', 0.16)})">
        <div class="dp-mark" style="background:${t.logo ? 'none' : 'linear-gradient(135deg,' + accent + ',#5b8bff)'}">${mark}</div>
        <div class="dp-text"><div class="dp-title">${esc(t.headerTitle || 'Media Hub')}</div><div class="dp-sub">${esc(t.headerSubtitle || 'AFC Asian Cup 2027')}</div></div>
      </div>
      <div class="dp-body">
        <button class="btn btn-primary btn-sm" style="pointer-events:none;background:${accent}">Generate Voucher</button>
        <div class="dp-icon-preview" title="Home-screen / install icon">
          <div class="dp-icon" style="background:${(t.appIcon || t.logo) ? '#fff' : 'linear-gradient(135deg,' + brand + ',' + accent + ')'}">${
            (t.appIcon || t.logo)
              ? `<img src="${t.appIcon || t.logo}" alt="" style="width:100%;height:100%;object-fit:cover">`
              : `<span style="color:#fff">${ICONS.ticket}</span>`
          }</div>
          <span class="dp-hint">${esc(t.appShortName || t.headerTitle || 'Media Hub')}</span>
        </div>
      </div>
    </div>`;
}

async function onDesignFile(e, kind) {
  const f = (e.target.files || [])[0];
  e.target.value = '';
  if (!f) return;
  const max = kind === 'bg' ? 2.5 * 1024 * 1024 : 1024 * 1024;
  if (f.size > max) { toast(`Image too large (max ${kind === 'bg' ? '2.5' : '1'} MB).`, 'error'); return; }
  try {
    const dataUrl = await readFileAsDataURL(f);
    if (kind === 'logo') designLogo = dataUrl;
    else if (kind === 'appicon') designAppIcon = dataUrl;
    else designBg = dataUrl;
    renderDesignAssets();
    onDesignChange();
  } catch (err) { toast('Could not read the image.', 'error'); }
}

function designAssetChip(dataUrl, kind) {
  const label = kind === 'logo' ? 'Logo' : kind === 'appicon' ? 'App icon' : 'Background';
  return `<div class="att-chip"><span class="att-chip-thumb"><img src="${dataUrl}" alt=""></span><span class="att-chip-name">${label}</span><button type="button" class="att-chip-x" data-rmasset="${kind}" title="Remove">${ICONS.close}</button></div>`;
}

function renderDesignAssets() {
  const lg = document.getElementById('d-logo-list');
  const ic = document.getElementById('d-appicon-list');
  const bg = document.getElementById('d-bg-list');
  if (lg) lg.innerHTML = designLogo ? designAssetChip(designLogo, 'logo') : '';
  if (ic) ic.innerHTML = designAppIcon ? designAssetChip(designAppIcon, 'appicon') : '';
  if (bg) bg.innerHTML = designBg ? designAssetChip(designBg, 'bg') : '';
  document.querySelectorAll('[data-rmasset]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.rmasset === 'logo') designLogo = '';
    else if (b.dataset.rmasset === 'appicon') designAppIcon = '';
    else designBg = '';
    renderDesignAssets();
    onDesignChange();
  }));
}

async function saveDesign() {
  try {
    const saved = await API.put('/theme', readDesignForm(), true);
    THEME = saved; adminState.theme = saved;
    toast('Design saved & applied.', 'success');
  } catch (e) { handleAdminErr(e); }
}

async function resetDesign() {
  if (!(await askConfirm({ tone: 'warning', title: 'Reset all design settings?', body: 'Everything goes back to the defaults.', confirmLabel: 'Reset design' }))) return;
  try {
    await API.put('/theme', { brandColor: '', accentColor: '', bgColor: '', font: 'IBM Plex Sans', headerTitle: '', headerSubtitle: '', logo: '', appIcon: '', background: '', secondLanguage: '', uiStrings: {} }, true);
    toast('Reset to defaults — reloading…', 'success');
    setTimeout(() => location.reload(), 700);
  } catch (e) { handleAdminErr(e); }
}

window.addEventListener('DOMContentLoaded', init);
