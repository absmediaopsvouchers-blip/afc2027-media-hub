/* =============================================================================
   Service worker — offline-friendly app shell for the Media Hub PWA.

   Strategy:
     • Documents / CSS / JS / manifest: NETWORK-FIRST, cache fallback. A deploy
       is picked up on the very next launch — no stale-shell flash, and no
       stale index.html keeping an old viewport meta (which was leaving a dead
       strip below the bottom nav on iOS).
     • Icons / fonts / vendor / images: cache-first (fast, rarely change).
     • API calls (/api/*): always network — never cached (data must be live and
       the daily voucher limits must be enforced server-side).
   ========================================================================== */

const CACHE = 'media-hub-v65';

// SVG country flags for the press-conference language chips (bundled locally so
// they render on every OS — Windows has no Unicode flag glyphs — and offline).
const FLAGS = ['gb', 'sa', 'jp', 'kr', 'ir', 'cn', 'uz', 'th', 'vn', 'id', 'in', 'fr', 'es', 'pt', 'ru', 'de']
  .map((cc) => `/flags/${cc}.svg`);

const SHELL = [
  '/',
  '/index.html',
  '/admin.html',
  '/css/styles.css',
  '/css/client.css',
  '/css/admin.css',
  '/js/common.js',
  '/js/push.js',
  '/js/app.js',
  '/js/client-hub.js',
  '/js/admin.js',
  '/js/admin-hub.js',
  '/js/keyboard-nav.js',
  '/js/sw-register.js',
  '/vendor/jsqr.js',
  '/icons/icon.svg',
  ...FLAGS,
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API responses — always go to the network.
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(req).catch(() => new Response(
      JSON.stringify({ error: 'You appear to be offline.' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    )));
    return;
  }

  // Documents, styles, scripts and the manifest: NETWORK-FIRST. Fetch the live
  // copy, refresh the cache, and only fall back to cache when offline. This is
  // what guarantees a freshly deployed layout/viewport is used on the next
  // launch instead of a cached-from-a-previous-version shell.
  const freshFirst =
    req.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname === '/manifest.webmanifest' ||
    /\.(?:html|css|js|webmanifest)$/.test(url.pathname);

  if (freshFirst) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((c) => c || caches.match('/index.html')))
    );
    return;
  }

  // Everything else (icons, fonts, vendor, images): cache-first for speed.
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).then((res) => {
      if (res && res.status === 200) {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
      return res;
    }))
  );
});

/* ---- Web Push: News notifications ------------------------------------------
   Payload shape (set by src/push.js on the server):
     news     { title, body, icon, badge, data: { article_id, category, deep_link_url } }
     shuttle  { title, body, icon, badge, data: { route_id, departure_id, status,
                                                  deep_link_url } }
   deep_link_url is what notificationclick navigates to -- '/#news?article=ID'
   for a news push and '/#transport' for a shuttle alert.
   ========================================================================== */

self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) { /* non-JSON push — ignore */ }

  const title = payload.title || 'Media Hub update';
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/icons/notification-icon-256.png',
    badge: payload.badge || '/icons/notification-badge-96.png',
    data: payload.data || {},
    // One notification per article, one per tracked departure and one per
    // match ticket: a second push about the same thing replaces the first
    // rather than stacking on a lock screen the journalist is trying to read.
    tag: (payload.data && (payload.data.tag || payload.data.article_id || payload.data.departure_id)) || undefined,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.deep_link_url) || '/#news';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsArr) => {
      for (const client of clientsArr) {
        if ('focus' in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
