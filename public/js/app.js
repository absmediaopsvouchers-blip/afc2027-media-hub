'use strict';

/* =============================================================================
   Media Client app — four built-in tabs:
     1. News & Media Updates   2. PCR Info (press conferences)
     3. Shuttles (transport)   4. My Hub (sign-in: meals, match tickets,
                                  parking, profile — see client-hub.js)
   ========================================================================== */

// Built-in client-app tabs. Admins can rename, reorder, or hide any of these
// via Design Studio → App Tabs; the overrides live in THEME.builtInTabs and
// are merged into the render below. Icons and route ids stay fixed so the
// hash-driven navigation keeps working across renames.
// Default order and names follow the client spec's bottom bar:
//   News | PCR Info | Shuttles | My Hub | Tournament Info (an admin custom tab).
const TABS = [
  { id: 'news', label: 'News', icon: 'news' },
  { id: 'press', label: 'PCR Info', icon: 'mic' },
  { id: 'transport', label: 'Shuttles', icon: 'bus' },
  // My Hub is the Client Hub: meal vouchers, match tickets, parking permits and
  // the accreditation profile. It renders a sign-in card of its own until the
  // journalist signs in with the email + accreditation pair, so it is always
  // visible. Meal vouchers live only here, behind that sign-in.
  { id: 'me', label: 'My Hub', icon: 'users' },
];

// Admin-managed custom tabs (GET /api/tabs) are appended after the built-ins.
const CUSTOM_TAB_ICON = { 'static': 'file', 'feed': 'news', 'external-link': 'arrow' };

// Maps each built-in tab id to its i18n string key for bilingual nav labels.
const TAB_I18N_KEY = { press: 'tab.press', news: 'tab.news', transport: 'tab.transport', me: 'tab.me' };

function customTabId(t) { return 'ct-' + t.id; }

// Merge built-in tabs with THEME.builtInTabs overrides + admin custom tabs.
// Sort order: built-ins default to their declaration index; overrides may set
// a numeric `order`; custom tabs use their own `order` field (falling back to
// after the built-ins). Every tab resolves its icon via THEME override first,
// then per-tab default, then the content-type default for custom tabs.
function allTabs() {
  const overrides = (typeof THEME === 'object' && THEME && THEME.builtInTabs) || {};
  const built = TABS
    .map((t, i) => {
      const o = overrides[t.id] || {};
      const icon = (typeof o.iconName === 'string' && o.iconName && ICONS[o.iconName]) ? o.iconName : t.icon;
      return {
        ...t,
        icon,
        label: (typeof o.label === 'string' && o.label.trim()) ? o.label.trim() : t.label,
        order: Number.isFinite(o.order) ? o.order : i + 1,
        hidden: !!o.hidden,
      };
    })
    .filter((t) => !t.hidden);
  const custom = (state.customTabs || []).map((t, i) => {
    const fallback = CUSTOM_TAB_ICON[t.content_type] || 'file';
    const icon = (typeof t.iconName === 'string' && t.iconName && ICONS[t.iconName]) ? t.iconName : fallback;
    return {
      id: customTabId(t),
      label: t.title,
      icon,
      custom: t,
      order: Number.isFinite(t.order) ? t.order : 100 + i,
    };
  });
  return [...built, ...custom].sort((a, b) => (a.order || 0) - (b.order || 0));
}

/** Which tab should the app land on when there's no hash and no explicit
 *  navigation? Resolves THEME.defaultTab (admin choice) against the currently
 *  available tabs, then falls back to News, then to the first visible tab. */
function resolveDefaultTab() {
  const configured = (typeof THEME === 'object' && THEME && THEME.defaultTab) || '';
  const tabs = allTabs();
  if (configured && tabs.some((t) => t.id === configured)) return configured;
  if (tabs.some((t) => t.id === 'news')) return 'news';
  return tabs.length ? tabs[0].id : 'news';
}

// The address last used to sign in to My Hub, pre-filled on its sign-in card.
const EMAIL_KEY = 'mh.email';
// What the old open voucher flow kept on the device. Removed at start so no
// stale identity is left behind; My Hub caches its own vouchers (client-hub.js).
const LEGACY_KEYS = ['mh.auth', 'mh.vouchers'];

const state = {
  tab: 'news',
  locations: [],
  customTabs: [], // admin-managed extra tabs
  meta: null,
  news: [], // last-loaded news list (for attachment lookups)
  transport: [], // last-loaded shuttle routes (with timetable + service status)
  training: [], // last-loaded training-site sessions
  pushEndpoint: '', // this browser's push endpoint, when it has one
  trackedDepartures: new Map(), // "routeId|departureId" -> subscription row
  newsDeepLinkId: null, // article id to scroll to/highlight, set from a #news?article=ID hash
};

const view = () => document.getElementById('view');

function isEmailLike(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s); }

/** Split "#news?article=NW-2001" into { tabId: 'news', articleId: 'NW-2001' },
 *  and "#me?section=tickets" (a match-ticket alert) into { tabId: 'me', section: 'tickets' }. */
function parseHash() {
  const raw = location.hash.replace('#', '');
  const [tabId, query] = raw.split('?');
  const params = query ? new URLSearchParams(query) : null;
  const articleId = params ? params.get('article') : null;
  const section = params ? params.get('section') : null;
  return { tabId, articleId, section: HUB_SECTIONS.includes(section) ? section : null };
}

const HUB_SECTIONS = ['meals', 'tickets', 'parking', 'profile'];

/** Open a My Hub section named in the hash, then drop it from the address bar. */
function takeHubSection(section) {
  if (!section) return false;
  HubNav.section = section;
  if (typeof hubState !== 'undefined') hubState.pick = null;
  try { history.replaceState({}, document.title, location.pathname + '#me'); } catch (e) { /* cosmetic */ }
  return true;
}

/* ---- shell ---------------------------------------------------------------- */

/** Apply the header title/subtitle from a theme object (cached or fresh). */
function applyBrandTextFromTheme(t, meta) {
  t = t || {};
  const titleEl = document.querySelector('.brand-title');
  if (titleEl && t.headerTitle) titleEl.textContent = t.headerTitle;
  const subEl = document.getElementById('brand-sub');
  if (subEl) {
    const sub = t.headerSubtitle || (meta && meta.event) || (state.meta && state.meta.event) || '';
    if (sub) subEl.textContent = sub;
  }
}

function init() {
  document.getElementById('brand-mark').innerHTML = ICONS.ticket;
  const adminLink = document.getElementById('admin-link');
  adminLink.innerHTML = ICONS.lock + '<span>Admin</span>';
  // /admin only renders its sign-in card for someone who arrived through this
  // link — a typed or forwarded /admin URL is bounced back to the client app.
  // See UrlGuard in common.js.
  adminLink.addEventListener('click', () => UrlGuard.grantAdminEntry());

  // Apply the last-known branding synchronously, BEFORE the first render, so the
  // custom colours, logo, header text and built-in tab labels are correct on
  // first paint. Without this the app briefly shows the default theme and tab
  // names, then flashes to the admin's branding once /api/theme resolves.
  THEME = readCachedTheme();
  applyTheme(THEME);
  applyLogo(THEME.logo);
  applyBrandTextFromTheme(THEME);

  try { LEGACY_KEYS.forEach((k) => localStorage.removeItem(k)); } catch (e) { /* storage may be blocked */ }

  buildNavs();

  // Restore tab from URL hash first (so a refresh or a tapped push notification
  // lands on the right screen). A hash like "#news?article=NW-2001" also
  // selects which article to scroll to and highlight once News renders.
  const { tabId, articleId, section } = parseHash();
  if (TABS.some((t) => t.id === tabId)) state.tab = tabId;
  if (tabId === 'voucher') { state.tab = 'me'; HubNav.section = 'meals'; }
  if (tabId === 'me') takeHubSection(section);
  if (articleId) {
    state.newsDeepLinkId = articleId;
    // The article id has been read into state — take it back out of the address
    // bar so a forwarded push link doesn't leave a record id on display. The
    // tab part of the hash stays; it's the app's router.
    try {
      history.replaceState({}, document.title, location.pathname + '#' + tabId);
    } catch (e) { /* cosmetic — ignore */ }
  }

  loadConfig().then(() => {
    // No explicit hash yet — apply the admin-configured default tab (falls
    // back to News). Only runs on a clean cold launch, so a mid-session hash
    // navigation is never overridden.
    if (!location.hash) {
      const target = resolveDefaultTab();
      if (target && allTabs().some((t) => t.id === target)) state.tab = target;
    }
    render();
  });

  // A push notification tapped while the app is already open arrives as a
  // hash change on the live document (the service worker calls
  // client.navigate), and so does the Back button. Both land here.
  window.addEventListener('hashchange', onHashNavigation);

  // Re-pull /api/theme when the tab comes back into the foreground — a
  // fresh admin edit made while the user was away lands without a manual
  // reload. API responses are always network (never cached), so this is
  // cheap and doesn't need a cache-buster.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    loadTheme().then(() => {
      buildNavs();
      applyLogo(THEME.logo);
      applyBrandTextFromTheme(THEME);
      updateNavActive();
    });
  });
}

async function loadConfig() {
  try {
    const [meta, locations, customTabs] = await Promise.all([
      API.get('/meta').catch(() => null),
      API.get('/locations').catch(() => []),
      API.get('/tabs').catch(() => []),
    ]);
    state.meta = meta;
    // Client only sees venues explicitly marked active (default true). Admin
    // still sees the full list via its own /locations fetch.
    state.locations = (locations || []).filter((l) => l.active !== false);
    state.customTabs = customTabs || [];
    // Theme first — allTabs() reads THEME.builtInTabs, so navs must be built
    // after the theme is loaded, otherwise renames and reorders would flash.
    await loadTheme();
    buildNavs();
    const { tabId } = parseHash();
    if (allTabs().some((t) => t.id === tabId)) state.tab = tabId;
    applyLogo(THEME.logo);
    applyBrandTextFromTheme(THEME, meta);
    // Load managed categories (for the News feed badges).
    await loadCategories();
  } catch (e) { /* render will show errors per-tab */ }
}

function buildNavs() {
  const top = document.getElementById('topnav');
  const bottom = document.getElementById('bottomnav');
  const tabs = allTabs();
  // Built-in tabs get a bilingual label (primary = the resolved/admin label,
  // secondary = the 2nd-language translation for that tab). Custom tabs keep
  // their single admin-defined title.
  const btn = (t) => {
    const key = TAB_I18N_KEY[t.id];
    const label = key ? biLabel(t.label, key) : esc(t.label);
    return `<button data-tab="${esc(t.id)}">${ICONS[t.icon] || ICONS.file}<span>${label}</span></button>`;
  };
  top.innerHTML = tabs.map(btn).join('');
  bottom.innerHTML = tabs.map(btn).join('');
  [top, bottom].forEach((nav) => {
    if (nav.dataset.wired) return; // rebuilds only replace the buttons
    nav.dataset.wired = '1';
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tab]');
      if (b) go(b.dataset.tab);
    });
    nav.addEventListener('scroll', () => updateNavScrollIndicator(nav), { passive: true });
    // ResizeObserver fires when the nav's own box or any child's box changes,
    // so the "more content" indicator stays in sync with layout regardless of
    // whether rAF happens to be scheduled. Handles innerHTML rebuilds, window
    // resizes, orientation changes, and font loading all in one hook.
    if (typeof ResizeObserver !== 'undefined' && !nav._sizeObserver) {
      const ro = new ResizeObserver(() => updateNavScrollIndicator(nav));
      ro.observe(nav);
      nav._sizeObserver = ro;
    }
  });
  updateNavActive();
  // Immediate pass so the indicator is right on the first paint even before
  // the ResizeObserver's async callback fires.
  updateNavScrollIndicator(top);
  updateNavScrollIndicator(bottom);
}

/** Show/hide the right-edge fade + chevron on a horizontally scrollable nav. */
function updateNavScrollIndicator(nav) {
  if (!nav) return;
  // Only meaningful when the nav is actually rendered (some breakpoints hide it).
  if (getComputedStyle(nav).display === 'none') { nav.classList.remove('has-more'); return; }
  const overflowing = nav.scrollWidth - nav.clientWidth > 4;
  const atEnd = nav.scrollLeft + nav.clientWidth >= nav.scrollWidth - 4;
  nav.classList.toggle('has-more', overflowing && !atEnd);
}

/**
 * Route to whatever the address bar now says. Called on hashchange only,
 * so go() — which writes the hash itself — lands here a moment later and
 * finds nothing left to do.
 */
function onHashNavigation() {
  const { tabId, articleId, section } = parseHash();
  // The old Meals tab: its vouchers now live in My Hub.
  if (tabId === 'voucher') { HubNav.section = 'meals'; go('me'); return; }
  if (!tabId || !allTabs().some((t) => t.id === tabId)) return;
  // A tapped match-ticket alert: My Hub › Tickets, even if My Hub is open.
  if (tabId === 'me' && takeHubSection(section)) {
    state.tab = 'me';
    hubStopPolling();
    updateNavActive();
    render();
    scrollViewTop();
    return;
  }

  if (articleId) {
    state.newsDeepLinkId = articleId;
    // Same reasoning as the cold-start read: the record id comes out of
    // the address bar once it has been taken into state.
    try {
      history.replaceState({}, document.title, location.pathname + '#' + tabId);
    } catch (e) { /* cosmetic — ignore */ }
  } else if (tabId === state.tab) {
    return; // go() wrote this hash itself, or nothing moved
  }

  state.tab = tabId;
  hubStopPolling();
  updateNavActive();
  render();
  scrollViewTop();
}

function go(tab) {
  // External-link tabs open in a new browser tab instead of navigating away.
  const def = allTabs().find((t) => t.id === tab);
  if (def && def.custom && def.custom.content_type === 'external-link') {
    const w = window.open(def.custom.content, '_blank', 'noopener');
    if (!w) toast('Pop-up blocked — allow pop-ups to open the link.', 'error');
    return;
  }
  state.tab = tab;
  location.hash = tab;
  hubStopPolling();
  updateNavActive();
  render();
  scrollViewTop();
}

/** Scroll the content area (the app-shell scroller) back to the top. */
function scrollViewTop(smooth) {
  const v = view();
  if (v && v.scrollTo) v.scrollTo({ top: 0, behavior: smooth ? 'smooth' : 'auto' });
  else if (v) v.scrollTop = 0;
}

function updateNavActive() {
  $all('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
}

function render() {
  updateNavActive();
  if (state.tab === 'press') return renderPress();
  if (state.tab === 'news') return renderNews();
  if (state.tab === 'transport') return renderTransport();
  if (state.tab === 'me') return renderMe();
  const def = allTabs().find((t) => t.id === state.tab && t.custom);
  if (def) return renderCustomTab(def.custom);
  // Unknown tab (e.g. a custom tab that was deleted) — fall back home.
  state.tab = 'news';
  updateNavActive();
  return renderNews();
}

/* ---- admin-managed custom tabs --------------------------------------------- */

function renderCustomTab(t) {
  if (t.content_type === 'feed') return renderNews(t.title, 'Live operational updates and official announcements.');
  if (t.content_type === 'external-link') {
    view().innerHTML = `
      ${pageHead(t.title, 'This tab links to an external site.')}
      <div class="card card-pad" style="text-align:center">
        <a class="btn btn-primary" href="${esc(t.content)}" target="_blank" rel="noopener">${ICONS.arrow}<span>Open ${esc(t.title)}</span></a>
      </div>`;
    return;
  }
  // Static content — HTML authored by the event admins in the dashboard.
  view().innerHTML = `${pageHead(t.title, '')}<div class="card card-pad custom-tab-body">${t.content || '<div class="muted">Nothing here yet.</div>'}</div>`;
}

/* ---- event-timezone day labels ------------------------------------------- */
// Day labels (Today / Tomorrow) are relative to the EVENT timezone reported by
// the server, not the visitor's device clock.

function refToday() { return (state.meta && state.meta.today) || dayStr(0); }
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function eventRelLabel(ymd) {
  const t = refToday();
  if (ymd === t) return 'Today';
  if (ymd === addDays(t, 1)) return 'Tomorrow';
  if (ymd === addDays(t, -1)) return 'Yesterday';
  const [y, m, d] = ymd.split('-').map(Number);
  try { return new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'long' }); }
  catch (e) { return ymd; }
}

// Relative marker (Today / Tomorrow / Yesterday) for a day heading, or '' when
// the date is further out — shown as a small pill beside the full date.
function relDayChip(ymd) {
  const t = refToday();
  if (ymd === t) return 'Today';
  if (ymd === addDays(t, 1)) return 'Tomorrow';
  if (ymd === addDays(t, -1)) return 'Yesterday';
  return '';
}

// Shared day-section heading used identically by the News and Press feeds:
// the canonical "Monday, 15 January 2024" date, plus an optional relative pill.
function dayHeading(ymd) {
  const rel = relDayChip(ymd);
  return `<div class="day-head">
    <span class="d-date">${esc(fullDayDate(ymd))}</span>
    ${rel ? `<span class="d-rel">${esc(rel)}</span>` : ''}
  </div>`;
}

/* ---- shared view helpers -------------------------------------------------- */

function pageHead(title, sub) {
  return `<div class="page-head"><h1>${esc(title)}</h1><p>${esc(sub)}</p></div>`;
}
/** Bilingual page head built from i18n keys (primary + optional 2nd language). */
function pageHeadT(titleKey, subKey) {
  return `<div class="page-head"><h1>${tHtml(titleKey)}</h1><p>${tHtml(subKey)}</p></div>`;
}
function loadingHtml() { return `<div class="loading"><div class="spinner"></div>Loading…</div>`; }
function emptyHtml(msg) { return `<div class="card card-pad empty">${ICONS.info}<div>${esc(msg)}</div></div>`; }
/** Empty-state card whose message is a bilingual i18n key. */
function emptyHtmlT(key) { return `<div class="card card-pad empty">${ICONS.info}<div>${tHtml(key)}</div></div>`; }
function errorHtml(msg) { return `<div class="alert alert-error">${ICONS.alert}<div>${esc(msg)}</div></div>`; }

/* =============================================================================
   TAB 2 — Press Conferences
   ========================================================================== */

async function renderPress() {
  view().innerHTML = pageHeadT('press.title', 'press.sub') + loadingHtml();
  let list;
  try { list = await API.get('/press-conferences'); }
  catch (e) { view().innerHTML = pageHeadT('press.title', 'press.sub') + errorHtml(e.message); return; }

  let html = pageHeadT('press.title', 'press.sub');
  if (!list.length) {
    // Still show the training schedule: the two belong together, and one being
    // empty is no reason to hide the other.
    view().innerHTML = html + emptyHtmlT('press.empty') + await trainingSectionHtml();
    return;
  }

  const byDate = {};
  for (const pc of list) (byDate[pc.date] = byDate[pc.date] || []).push(pc);

  for (const date of Object.keys(byDate).sort()) {
    html += `<div class="day-group">
      ${dayHeading(date)}
      <div class="card card-gold">`;
    for (const pc of byDate[date]) {
      const badge = STATUS_BADGE[pc.status] || 'badge-gray';
      html += `<div class="pc">
        <div class="pc-time">${esc(pc.time || '—')}</div>
        <div class="pc-main">
          <div class="pc-team">${bi(pc, 'team')}</div>
          <div class="pc-meta">${bi(pc, 'room')}</div>
          ${pc.note ? `<div class="pc-note">${bi(pc, 'note')}</div>` : ''}
          ${langChips(pc.languages)}
        </div>
        <span class="badge ${badge}"><span class="dot"></span>${esc(pc.status)}</span>
      </div>`;
    }
    html += `</div></div>`;
  }
  view().innerHTML = html + await trainingSectionHtml();
}

/* ---- training-site schedule (shown under the press conferences) ----------- */

const TRAINING_ACCESS_BADGE = {
  OPEN_MEDIA: 'badge-green',
  FIRST_15_MIN: 'badge-blue',
  MIXED_ZONE: 'badge-amber',
  CLOSED: 'badge-gray',
};

/**
 * The training timetable, grouped by day like the press conferences above it.
 * Returns '' when nothing is published, so the press view can append it
 * unconditionally. A fetch failure is silent for the same reason: the press
 * schedule is the page, and this is a section of it.
 */
async function trainingSectionHtml() {
  let list;
  try { list = await API.get('/training-schedule'); }
  catch (e) { return ''; }
  state.training = list || [];
  if (!state.training.length) return '';

  const venueName = (id) => {
    const v = (state.locations || []).find((x) => x.id === id);
    return v ? v.name : '';
  };

  const byDate = {};
  for (const s of state.training) (byDate[s.date] = byDate[s.date] || []).push(s);

  let html = `<div class="section-label">${tHtml('training.title')}</div>`;
  for (const date of Object.keys(byDate).sort()) {
    html += `<div class="day-group">${dayHeading(date)}<div class="card card-gold">`;
    for (const s of byDate[date]) {
      const badge = TRAINING_ACCESS_BADGE[s.accessType] || 'badge-gray';
      const cancelled = s.status === 'CANCELLED';
      html += `<div class="pc pc-train${cancelled ? ' pc-off' : ''}">
        <div class="pc-time">${esc(s.startTime || '—')}${s.endTime ? `<span class="pc-until">${esc(s.endTime)}</span>` : ''}</div>
        <div class="pc-main">
          <div class="pc-team">${bi(s, 'teamName')}</div>
          <div class="pc-meta">${esc(venueName(s.locationId) || '—')}</div>
          ${s.notes ? `<div class="pc-note">${bi(s, 'notes')}</div>` : ''}
        </div>
        <div class="pc-side">
          <span class="badge ${badge}">${tHtml('training.access.' + s.accessType)}</span>
          ${s.status && s.status !== 'SCHEDULED' ? `<span class="badge badge-red">${esc(s.status)}</span>` : ''}
        </div>
      </div>`;
    }
    html += `</div></div>`;
  }
  return html;
}

/* =============================================================================
   TAB 3 — News & Media Updates
   ========================================================================== */

async function renderNews(title, sub) {
  // Built-in News tab → bilingual head; a custom feed tab passes its own title.
  const head = (title || sub) ? pageHead(title || 'News & Media Updates', sub || 'Live operational updates and official announcements.') : pageHeadT('news.title', 'news.sub');
  view().innerHTML = head + pushToggleHtml() + loadingHtml();
  wirePushToggle();
  let list;
  try { list = await API.get('/news'); }
  catch (e) { view().innerHTML = head + pushToggleHtml() + errorHtml(e.message); wirePushToggle(); return; }

  if (!list.length) { view().innerHTML = head + pushToggleHtml() + emptyHtmlT('news.empty'); wirePushToggle(); return; }

  state.news = list; // kept so attachment clicks can look up the data URL

  // Group articles under daily section headers (newest day first), mirroring the
  // Press Conferences feed. Each day is its own gold-bordered card; the per-item
  // clock time sits under the shared full-date header.
  const byDay = {};
  for (const n of list) (byDay[ymdOf(n.timestamp)] = byDay[ymdOf(n.timestamp)] || []).push(n);

  let html = head + pushToggleHtml();
  for (const ymd of Object.keys(byDay).sort().reverse()) {
    html += `<div class="day-group">${dayHeading(ymd)}<div class="card card-gold">`;
    for (const n of byDay[ymd]) {
      html += `<div class="news-item" id="news-${esc(n.id)}">
        <div class="news-top">
          ${catBadge(n.category)}
          ${n.pinned ? `<span class="badge badge-gold">Pinned</span>` : ''}
          <span class="news-time" style="margin-left:auto">${esc(clockTime(n.timestamp))}</span>
        </div>
        <div class="news-title">${bi(n, 'title')}</div>
        <div class="news-body">${bi(n, 'body')}</div>
        ${attachmentsHtml(n)}
      </div>`;
    }
    html += '</div></div>';
  }
  view().innerHTML = html;
  wirePushToggle();

  view().querySelectorAll('[data-att]').forEach((b) => b.addEventListener('click', () => {
    const [nid, idxStr] = b.dataset.att.split(':');
    const n = (state.news || []).find((x) => x.id === nid);
    const a = n && (n.attachments || [])[Number(idxStr)];
    // Documents are links, not buttons, so anything reaching here has bytes.
    if (!a || typeof a.dataUrl !== 'string') return;
    if (a.type && a.type.indexOf('image/') === 0) openLightbox(a.dataUrl, a.name);
    else openBlob(a.dataUrl);
  }));

  // Jump to and highlight the article a push notification was tapped for.
  if (state.newsDeepLinkId) {
    const target = document.getElementById('news-' + state.newsDeepLinkId);
    state.newsDeepLinkId = null;
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.add('news-highlight');
      setTimeout(() => target.classList.remove('news-highlight'), 2600);
    }
  }
}

/* ---- push notification opt-in toggle --------------------------------------- */

function pushToggleHtml() {
  if (!(typeof PushMgr !== 'undefined' && PushMgr.supported())) return '';
  return `<div class="push-toggle" id="push-toggle-card">
    <span class="push-toggle-icon">${ICONS.bell}</span>
    <div class="push-toggle-text">
      <div class="push-toggle-title">News updates</div>
      <div class="push-toggle-sub">Get notified the moment new updates are posted.</div>
    </div>
    <button class="btn btn-sm push-toggle-btn" id="push-toggle-btn">…</button>
  </div>`;
}

function wirePushToggle() {
  const btn = document.getElementById('push-toggle-btn');
  const card = document.getElementById('push-toggle-card');
  const iconWrap = card && card.querySelector('.push-toggle-icon');
  if (!btn) return;

  // Set an interactive default synchronously — never leave the button stuck
  // showing the "…" placeholder if the SW is slow to become ready.
  btn.textContent = 'Enable';
  btn.classList.add('btn-primary');
  btn.dataset.subscribed = '';
  if (iconWrap) iconWrap.innerHTML = ICONS.bell;

  const refreshLabel = async () => {
    const subscribed = await PushMgr.isSubscribed().catch(() => false);
    btn.textContent = subscribed ? 'Turn off' : 'Enable';
    btn.classList.toggle('btn-primary', !subscribed);
    btn.dataset.subscribed = subscribed ? '1' : '';
    if (card) card.classList.toggle('push-on', subscribed);
    if (iconWrap) iconWrap.innerHTML = subscribed ? ICONS.bell : ICONS.bellOff;
  };

  // Attach the click handler BEFORE awaiting — otherwise a slow SW ready state
  // leaves the button unresponsive on first render.
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      if (btn.dataset.subscribed) {
        await PushMgr.unsubscribe();
        toast('Notifications turned off.', 'success');
      } else {
        await PushMgr.subscribe();
        toast('Notifications enabled — you’ll be alerted about new updates.', 'success');
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      btn.disabled = false;
      await refreshLabel();
    }
  });

  // Now resolve the true label in the background.
  refreshLabel();
}

/* ---- news attachments (images / PDFs) ------------------------------------- */

function attachmentsHtml(n) {
  const atts = n.attachments || [];
  if (!atts.length) return '';
  let h = '<div class="news-attach">';
  atts.forEach((a, i) => {
    // A document lives in the database and is fetched from its own URL, so it
    // is a plain link — the browser's own viewer or download handles it, and
    // nothing has to be held in memory. Legacy entries carry a data URL
    // instead and still go through the blob/lightbox path below.
    if (a && a.kind === 'document' && typeof a.url === 'string' && a.url) {
      h += `<a class="att-file" href="${esc(a.url)}" target="_blank" rel="noopener" title="${esc(a.name)}">
        ${ICONS.file}<span>${esc(a.name)}</span>${a.size ? `<span class="att-size">${esc(fmtBytes(a.size))}</span>` : ''}</a>`;
      return;
    }
    if (!a || typeof a.dataUrl !== 'string') return;
    const isImg = a.type && a.type.indexOf('image/') === 0;
    if (isImg) {
      h += `<button type="button" class="att-thumb" data-att="${esc(n.id)}:${i}" title="${esc(a.name)}"><img src="${a.dataUrl}" alt="${esc(a.name)}" loading="lazy"></button>`;
    } else {
      h += `<button type="button" class="att-file" data-att="${esc(n.id)}:${i}">${ICONS.file}<span>${esc(a.name)}</span></button>`;
    }
  });
  return h + '</div>';
}

function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const mime = (dataUrl.slice(0, comma).match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
  const bin = atob(dataUrl.slice(comma + 1));
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

/** Open a PDF/file via a blob URL (browsers block navigating to data: URLs). */
function openBlob(dataUrl) {
  try {
    const url = URL.createObjectURL(dataUrlToBlob(dataUrl));
    const w = window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (!w) toast('Pop-up blocked — allow pop-ups to view the file.', 'error');
  } catch (e) { toast('Could not open the file.', 'error'); }
}

function openLightbox(dataUrl, name) {
  const existing = document.getElementById('lightbox');
  if (existing) existing.remove();
  const ov = document.createElement('div');
  ov.id = 'lightbox';
  ov.className = 'lightbox';
  ov.innerHTML = `<button class="lb-close" aria-label="Close">${ICONS.close}</button>
    <img src="${dataUrl}" alt="${esc(name || '')}">
    ${name ? `<div class="lb-name">${esc(name)}</div>` : ''}`;
  ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('.lb-close')) ov.remove(); });
  document.addEventListener('keydown', function esc2(e) { if (e.key === 'Escape') { ov.remove(); document.removeEventListener('keydown', esc2); } });
  document.body.appendChild(ov);
}

/* =============================================================================
   TAB 4 — Transport & Shuttle Info
   ========================================================================== */

const TRANSPORT_STATUS_BADGE = {
  ON_TIME: 'badge-green',
  DELAYED: 'badge-amber',
  CANCELLED: 'badge-red',
  SUSPENDED: 'badge-red',
};

async function renderTransport() {
  const head = pageHeadT('transport.title', 'transport.sub');
  view().innerHTML = head + loadingHtml();
  let list;
  try { list = await API.get('/transport'); }
  catch (e) { view().innerHTML = head + errorHtml(e.message); return; }

  if (!list.length) { view().innerHTML = head + emptyHtmlT('transport.empty'); return; }
  state.transport = list;
  // Read the reminders this browser already holds BEFORE painting, so a
  // tracked departure never renders as untracked and then flips.
  await loadTrackedDepartures();

  const sections = [
    { type: 'Stadium', key: 'transport.stadium' },
    { type: 'Training', key: 'transport.training' },
  ];
  let html = head;
  for (const s of sections) {
    const routes = list.filter((r) => r.type === s.type);
    if (!routes.length) continue;
    html += `<div class="section-label">${tHtml(s.key)}</div><div class="grid grid-auto">`;
    for (const r of routes) html += routeCardHtml(r);
    html += '</div>';
  }
  view().innerHTML = html;
  wireDepartureButtons();
}

function routeCardHtml(r) {
  const badge = r.type === 'Stadium' ? 'badge-blue' : 'badge-green';
  const status = r.status || 'ON_TIME';
  const statusBadge = TRANSPORT_STATUS_BADGE[status] || 'badge-gray';
  // A disrupted route says so at the top of its card, where someone deciding
  // whether to leave now will actually see it.
  const disrupted = status !== 'ON_TIME';
  return `<div class="card card-gold route-card">
    <div class="route-head"><span class="route-name">${bi(r, 'route')}</span><span class="badge ${badge}">${esc(r.type)}</span></div>
    <div class="route-status">
      <span class="badge ${statusBadge}"><span class="dot"></span>${tHtml('transport.status.' + status)}</span>
      ${disrupted && r.statusNote ? `<span class="route-status-note">${esc(r.statusNote)}</span>` : ''}
    </div>
    <div class="route-path"><span class="stop">${bi(r, 'from')}</span><span class="arrow">${ICONS.arrow}</span><span class="stop">${bi(r, 'to')}</span></div>
    <div class="route-freq">${ICONS.refresh}${bi(r, 'frequency')}</div>
    <div class="route-stats">
      <div class="route-stat"><div class="k">First</div><div class="v">${esc(r.firstDeparture)}</div></div>
      <div class="route-stat"><div class="k">Last</div><div class="v">${esc(r.lastDeparture)}</div></div>
      <div class="route-stat"><div class="k">Duration</div><div class="v">${esc(r.duration || '—')}</div></div>
    </div>
    ${r.notes ? `<div class="route-notes">${bi(r, 'notes')}</div>` : ''}
    ${departureBoardHtml(r)}
  </div>`;
}

/* ---- departure board + pre-departure reminders ---------------------------- */

/** True when this browser can hold a reminder at all. */
function remindersPossible() {
  return typeof PushMgr !== 'undefined' && PushMgr.supported();
}

function trackKey(routeId, departureId) { return routeId + '|' + departureId; }

/**
 * Load the departure reminders this browser holds for today. Tracking is
 * scoped by push endpoint, not by the signed-in client, so a journalist who
 * never signs in still gets their bus alert.
 *
 * Failures are swallowed: the timetable is the point of the page, and a
 * reminder is an extra on top of it.
 */
async function loadTrackedDepartures() {
  state.trackedDepartures = new Map();
  state.pushEndpoint = '';
  if (!remindersPossible()) return;
  let sub = null;
  try { sub = await PushMgr.current(); } catch (e) { sub = null; }
  if (!sub || !sub.endpoint) return;
  state.pushEndpoint = sub.endpoint;
  try {
    const rows = await API.get('/transport/subscriptions?endpoint='
      + encodeURIComponent(state.pushEndpoint) + '&date=' + encodeURIComponent(todayRef()));
    for (const row of rows || []) state.trackedDepartures.set(trackKey(row.routeId, row.departureId), row);
  } catch (e) { /* reminders are an enhancement — never block the timetable */ }
}

function departureBoardHtml(r) {
  const deps = Array.isArray(r.departures) ? r.departures : [];
  if (!deps.length) return '';
  const cancelled = r.status === 'CANCELLED' || r.status === 'SUSPENDED';
  return `<div class="dep-board" data-dep-route="${esc(r.id)}">
    <div class="dep-board-h">${ICONS.clock}<span>${tHtml('transport.departures')}</span></div>
    <div class="dep-list">${deps.map((d) => departureRowHtml(r, d, cancelled)).join('')}</div>
    ${remindersPossible() ? '' : `<div class="dep-hint">${ICONS.info}<span>Reminders need notification support — open the app in your browser to enable them.</span></div>`}
  </div>`;
}

function departureRowHtml(r, d, cancelled) {
  const tracked = state.trackedDepartures.has(trackKey(r.id, d.id));
  const btn = cancelled
    ? `<span class="badge badge-red">${tHtml('transport.status.' + (r.status || 'CANCELLED'))}</span>`
    : remindersPossible()
      ? `<button type="button" class="btn btn-sm ${tracked ? 'btn-primary' : 'btn-ghost'} dep-btn"
            data-dep="${esc(r.id)}:${esc(d.id)}"
            aria-pressed="${tracked ? 'true' : 'false'}">
          ${tracked ? ICONS.bell : ICONS.bellOff}<span>${tracked ? tHtml('transport.reminding') : tHtml('transport.remind')}</span>
        </button>`
      : '';
  return `<div class="dep-row${tracked ? ' dep-row-on' : ''}">
    <span class="dep-time mono">${esc(d.time)}</span>
    <span class="dep-note">${esc(d.note || '')}</span>
    ${btn}
  </div>`;
}

function wireDepartureButtons() {
  view().querySelectorAll('[data-dep]').forEach((b) => b.addEventListener('click', () => {
    const [routeId, departureId] = b.dataset.dep.split(':');
    toggleDepartureReminder(routeId, departureId, b);
  }));
}

async function toggleDepartureReminder(routeId, departureId, btn) {
  const route = (state.transport || []).find((r) => r.id === routeId);
  const dep = route && (route.departures || []).find((d) => d.id === departureId);
  if (!dep) { toast('That departure is no longer on the timetable.', 'error'); return; }

  btn.disabled = true;
  const key = trackKey(routeId, departureId);
  const existing = state.trackedDepartures.get(key);
  try {
    if (existing) {
      await API.del('/transport/subscriptions/' + encodeURIComponent(existing.id)
        + '?endpoint=' + encodeURIComponent(state.pushEndpoint));
      state.trackedDepartures.delete(key);
      toast(`Reminder off for ${dep.time}.`, 'success');
    } else {
      // The endpoint has to be registered before it can hold a reminder, so
      // subscribe here rather than sending the user to the News tab for it.
      if (!state.pushEndpoint) {
        const sub = await PushMgr.subscribe();
        state.pushEndpoint = sub.endpoint;
      }
      const row = await API.post('/transport/subscriptions', {
        endpoint: state.pushEndpoint,
        routeId,
        departureId,
        date: todayRef(),
        leadMinutes: 15,
      });
      state.trackedDepartures.set(key, row);
      toast(`We'll remind you 15 minutes before ${dep.time}.`, 'success');
    }
  } catch (e) {
    toast((e && e.message) || 'Could not change that reminder.', 'error');
  }
  // Repaint just this route's board, so the rest of the page (and the scroll
  // position) stays exactly where it was.
  const board = view().querySelector('[data-dep-route="' + routeId + '"] .dep-list');
  if (board) {
    const cancelled = route.status === 'CANCELLED' || route.status === 'SUSPENDED';
    board.innerHTML = (route.departures || []).map((d) => departureRowHtml(route, d, cancelled)).join('');
    wireDepartureButtons();
  } else {
    btn.disabled = false;
  }
}

window.addEventListener('DOMContentLoaded', init);
