'use strict';

/**
 * AFC Asian Cup 2027 — Meal Vouchers & Media Info Hub
 *
 * A cloud-deployable Express server with a pluggable storage backend:
 *   • no DATABASE_URL  → local JSON file store (data.json)        [default]
 *   • postgres://...    → PostgreSQL (Neon / Supabase / Railway)
 *   • mongodb://...     → MongoDB (Atlas)
 *
 * Deploy to Railway / Fly.io / any Node host. Locally:
 *   npm start         (or double-click start.bat on Windows)
 */

require('./src/env'); // load .env into process.env before anything reads it

const express = require('express');
const helmet = require('helmet');
const path = require('path');
const os = require('os');

const store = require('./src/store');
const { router, ADMIN_KEY, VOLUNTEER_KEY, EDITOR_KEY, BROADCAST_KEY } = require('./src/routes');
const { eventTimezone, todayInTz } = require('./src/time');
const { sweepShuttleDepartures } = require('./src/shuttle');
const { sweepTicketAlerts } = require('./src/ticket-alerts');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

// CORS allowlist (R-7): comma-separated origins allowed to call the API from a
// browser (e.g. the Central Dashboard). The Media Hub's own pages are
// same-origin and don't need this. Unset = no cross-origin access (secure
// default) — set ALLOWED_ORIGINS on the host to let the Dashboard read it.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

async function main() {
  // Refuse to boot without real keys (R-2). There are no built-in defaults, so
  // an unset key would otherwise leave the API unguarded.
  if (!ADMIN_KEY || !VOLUNTEER_KEY) {
    console.error('\n[fatal] ADMIN_KEY and VOLUNTEER_KEY must be set as environment variables (no defaults).');
    console.error('        Set them in your .env for local dev, or in the host dashboard for deploys.\n');
    process.exit(1);
  }

  // Connect / migrate / seed the chosen backend before serving any requests.
  await store.init();

  const app = express();
  app.disable('x-powered-by');
  // Behind Railway/Fly's proxy: trust one hop so express-rate-limit keys off the
  // real client IP (X-Forwarded-For) rather than the proxy's.
  app.set('trust proxy', 1);

  // Security headers (R-10). CSP is scoped to what the app actually loads:
  // scripts from self + the jsdelivr QR CDN, styles inline (the UI sets style
  // attributes and CSS vars), fonts from Google, images as data/blob URLs.
  // CORP is 'cross-origin' so the Dashboard can still fetch the JSON API.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://cdn.jsdelivr.net'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'self'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // CORS allowlist (R-7): reflect only known origins, never '*'. No cookies are
  // used (auth is a header), so this simply controls which sites' JS may read
  // the API cross-origin.
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key, x-volunteer-key, x-editor-key, x-broadcast-key, x-staff-token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Larger limit so News posts can carry base64 image/PDF attachments.
  app.use(express.json({ limit: '16mb' }));

  // Health check (used by cloud platforms to verify the instance is live).
  app.get('/healthz', (req, res) => res.json({ ok: true, backend: store.backend, today: todayInTz() }));

  // API.
  app.use('/api', router);

  // Dynamic web-app manifest — reflects the admin-configured app name and logo
  // (Design tab) so the PWA install prompt and home-screen icon match the event
  // branding. Defined before express.static so it overrides the static
  // manifest.webmanifest, which stays as an offline/no-settings fallback.
  app.get('/manifest.webmanifest', async (req, res) => {
    let s = {};
    let meta = {};
    try { [s, meta] = await Promise.all([store.getSettings(), store.getMeta()]); } catch (e) { /* use defaults */ }
    const hex = (v, fallback) => (/^#[0-9a-fA-F]{6}$/.test(v || '') ? v : fallback);
    const name = String(s.appName || s.headerTitle || (meta && meta.event) || 'AFC 2027 Media Hub — Meal Vouchers').slice(0, 60);
    const shortName = String(s.appShortName || s.headerTitle || 'Media Hub').slice(0, 20);
    // The PWA install / home-screen icon is its own setting (appIcon), falling
    // back to the header logo, then the built-in SVG — so admins can give the
    // installed app a different icon from the in-app header brand-mark.
    const iconData = (typeof s.appIcon === 'string' && s.appIcon.startsWith('data:')) ? s.appIcon
      : (typeof s.logo === 'string' && s.logo.startsWith('data:')) ? s.logo : null;
    const iconType = iconData ? (iconData.slice(5, iconData.indexOf(';')) || 'image/png') : null;
    const icons = iconData
      ? [{ src: iconData, sizes: 'any', type: iconType, purpose: 'any' }]
      : [{ src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }];
    res.set('Cache-Control', 'no-cache');
    res.type('application/manifest+json').send(JSON.stringify({
      name,
      short_name: shortName,
      description: 'Digital meal vouchers and media information hub for AFC Asian Cup 2027.',
      start_url: '/',
      scope: '/',
      // Mirrors public/manifest.webmanifest. This response replaces the static
      // manifest entirely, so it has to restate the standalone contract —
      // otherwise a re-install after a branding change opens in a browser tab
      // with the address bar showing.
      display: 'standalone',
      display_override: ['standalone', 'fullscreen'],
      orientation: 'portrait',
      background_color: hex(s.bgColor, '#12274a'),
      theme_color: hex(s.brandColor, '#12274a'),
      categories: ['sports', 'utilities', 'food'],
      icons,
    }));
  });

  // Static client + admin assets (also serves sw.js, icons, and the fallback
  // manifest.webmanifest for offline use).
  app.use(express.static(PUBLIC_DIR));
  app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));
  app.get('/share', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'share.html')));

  // Error handler (last). Keeps malformed input and unexpected failures from
  // leaking stack traces to clients — body-parser JSON syntax errors and
  // oversized bodies surface here as clean 4xx JSON; anything else is a 500.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const badJson = err.type === 'entity.parse.failed' || err instanceof SyntaxError;
    const status = badJson ? 400 : (err.status || err.statusCode || 500);
    if (status >= 500) console.error('[error]', err.message);
    res.status(status).json({
      error: badJson ? 'Invalid JSON in request body.'
        : status < 500 ? (err.message || 'Request error.')
          : 'Server error. Please try again.',
    });
  });

  // Hourly housekeeping: roll any still-Pending vouchers from past days to Expired.
  const sweep = setInterval(() => {
    store.expireStale(todayInTz()).catch((e) => console.error('[sweep]', e.message));
  }, 60 * 60 * 1000);
  if (sweep.unref) sweep.unref();

  // Pre-departure shuttle alerts. A minute is the right granularity: the lead
  // times editors offer are whole minutes, and anything slower would start
  // firing alerts late.
  const shuttleSweep = setInterval(() => {
    sweepShuttleDepartures().catch((e) => console.error('[shuttle]', e.message));
  }, 60 * 1000);
  // unref'd, exactly like the voucher sweep: a background timer must never be
  // the reason the process stays alive, or a test run and a clean shutdown
  // would both hang on it.
  if (shuttleSweep.unref) shuttleSweep.unref();

  // "Starting soon" alerts for followed routes, teams, sites and matches
  // (src/follow-alerts.js). Each item alerts a browser once, so every minute
  // is safe and keeps them on time.
  const followSweep = setInterval(() => {
    require('./src/follow-alerts').sweepFollowAlerts().catch((e) => console.error('[follows]', e.message));
  }, 60 * 1000);
  if (followSweep.unref) followSweep.unref();

  // Match-ticket alerts to My Hub clients, P1 → P4 (src/ticket-alerts.js). The
  // waves are minutes apart, so every two minutes is close enough and keeps the
  // MEO Firestore reads down.
  const ticketAlertSweep = setInterval(() => {
    sweepTicketAlerts().catch((e) => console.error('[ticket-alerts]', e.message));
  }, 2 * 60 * 1000);
  if (ticketAlertSweep.unref) ticketAlertSweep.unref();

  // QR-page ticket requests join the waiting list when every seat is taken
  // (src/meo-tickets.js): checked as they land in the MEO queue.
  try { require('./src/meo-tickets').watchQrRequests(); } catch (e) { console.error('[meo-tickets]', e.message); }

  app.listen(PORT, HOST, () => printBanner(PORT));
}

/** Print a friendly banner with config + every URL the server is reachable on. */
function printBanner(port) {
  const line = '='.repeat(62);
  console.log('\n' + line);
  console.log('  AFC Asian Cup 2027 | Media Hub  -  server running');
  console.log(line);
  console.log(`  Storage backend : ${store.backend}`);
  console.log(`  Event timezone  : ${eventTimezone()}  (today: ${todayInTz()})`);
  // Never print the actual keys (R-2/M-6) — logs may be captured by the host.
  console.log(`  Admin key       : set ✓  (from ADMIN_KEY)`);
  console.log(`  Volunteer key   : set ✓  (from VOLUNTEER_KEY) — redeem only`);
  console.log(`  Editor key      : ${EDITOR_KEY ? 'set ✓  (from EDITOR_KEY) — News / Press / Transport only' : 'not set — editor role disabled'}`);
  console.log(`  Broadcast key   : ${BROADCAST_KEY ? 'set ✓  (from BROADCAST_KEY) — HB/RTV voucher redemption only' : 'not set — broadcast-volunteer role disabled'}`);
  console.log(line);
  console.log('  On this computer:');
  console.log(`     Client app   ->  http://localhost:${port}`);
  console.log(`     Admin panel  ->  http://localhost:${port}/admin`);

  const lanIps = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const net of ifaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) lanIps.push(net.address);
    }
  }
  if (lanIps.length) {
    console.log('\n  On phones / tablets (same Wi-Fi):');
    for (const ip of lanIps) console.log(`     Client app   ->  http://${ip}:${port}`);
    console.log('     (Admin panel is at the same address with /admin)');
  }
  console.log(line + '\n');
}

main().catch((err) => {
  console.error('\n[fatal] Failed to start server:\n', err);
  process.exit(1);
});
