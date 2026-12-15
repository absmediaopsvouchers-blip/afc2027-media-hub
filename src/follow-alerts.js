'use strict';

/**
 * "Starting soon" alerts for what a browser follows: a shuttle route, a team,
 * a site (training ground, stadium or press room) or a match.
 *
 * A browser's follows live on its push subscription (store.setPushFollows), so
 * a journalist who never signs in can still follow Japan. server.js runs the
 * sweep once a minute; everything it reads is injectable for the tests.
 *
 * What counts as "starting":
 *   press conference  its time               (team; site = its room)
 *   training session  its start time         (team; site = its ground)
 *   match             kick-off               (both teams; site = the stadium)
 *   shuttle route     its first departure today (site = where it goes)
 * A match follow also covers both teams' press conferences and training on
 * the day before and the day of the match, and the shuttles to its stadium on
 * matchday.
 *
 * Each item alerts a browser at most once (claimTicketAlert keeps the log),
 * however many of its follows match it and however often the sweep runs.
 */

const crypto = require('crypto');
const defaultStore = require('./store');
const defaultPush = require('./push');
const { todayInTz, nowHhmmInTz } = require('./time');

const FOLLOW_KINDS = ['route', 'team', 'site', 'match'];
const LEAD_DEFAULT = 30;
const LEAD_MIN = 5;
const LEAD_MAX = 180;
const MAX_FOLLOWS = 60;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const norm = (s) => String(s || '').trim().toLowerCase();

/**
 * A follow list as a browser sent it, cleaned: known kinds, a key, one entry
 * per kind+key, a lead time in range. Returns { ok, follows } or { ok:false, error }.
 */
function sanitizeFollows(input) {
  if (!Array.isArray(input)) return { ok: false, error: 'follows must be a list.' };
  if (input.length > MAX_FOLLOWS) return { ok: false, error: `You can follow up to ${MAX_FOLLOWS} items.` };
  const seen = new Set();
  const follows = [];
  for (const f of input) {
    if (!f || typeof f !== 'object') continue;
    const kind = String(f.kind || '').trim();
    const key = String(f.key || '').trim().slice(0, 160);
    if (!FOLLOW_KINDS.includes(kind) || !key) continue;
    const id = kind + '|' + norm(key);
    if (seen.has(id)) continue;
    seen.add(id);
    const lead = f.leadMinutes === undefined ? LEAD_DEFAULT : Math.round(Number(f.leadMinutes));
    if (!Number.isFinite(lead) || lead < LEAD_MIN || lead > LEAD_MAX) {
      return { ok: false, error: `The reminder time must be between ${LEAD_MIN} and ${LEAD_MAX} minutes.` };
    }
    follows.push({ kind, key, label: String(f.label || '').trim().slice(0, 120), leadMinutes: lead });
  }
  return { ok: true, follows };
}

/** Minutes on the venue's wall clock, as one number, for comparing. */
function localMinutes(date, hhmm) {
  if (!DATE.test(String(date)) || !HHMM.test(String(hhmm))) return NaN;
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h, mi) / 60000;
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

/** The location a free-text place name (a route's "to", a match venue) means. */
function siteIdFor(name, locations) {
  // MEO venue names carry the venue code: '[KAS] King Abdullah Sports City'.
  const n = norm(String(name || '').replace(/^\[[^\]]*\]\s*/, ''));
  if (!n) return '';
  const hit = locations.find((l) => norm(l.name) === n)
    || locations.find((l) => norm(l.name) && (n.includes(norm(l.name)) || norm(l.name).includes(n)));
  return hit ? hit.id : '';
}

function firstDeparture(route) {
  const times = (Array.isArray(route.departures) ? route.departures : [])
    .map((d) => d && d.time).filter((t) => HHMM.test(String(t))).sort();
  return times[0] || (HHMM.test(String(route.firstDeparture || '')) ? route.firstDeparture : '');
}

/**
 * Everything that can start, as one list. `date` is today (venue time): the
 * shuttles run daily, so only today's first departures are built.
 */
function buildEvents({ press = [], training = [], transport = [], fixtures = [], locations = [], date }) {
  const siteName = (id) => (locations.find((l) => l.id === id) || {}).name || '';
  const events = [];
  for (const p of press) {
    events.push({
      id: `pc:${p.id}`, kind: 'pc', date: p.date, time: p.time,
      teams: [p.team].filter(Boolean), sites: p.room ? ['room:' + p.room] : [],
      off: /cancel|conclud|postpon/i.test(String(p.status || '')),
      title: `Press conference · ${p.team || 'TBC'}`,
      body: `Starts at ${p.time}${p.room ? ' · ' + p.room : ''}.`,
      link: '/#press',
    });
  }
  for (const s of training) {
    events.push({
      id: `trs:${s.id}`, kind: 'trs', date: s.date, time: s.startTime,
      teams: [s.teamName].filter(Boolean), sites: s.locationId ? [s.locationId] : [],
      off: s.status === 'CANCELLED',
      title: `Training · ${s.teamName || 'TBC'}`,
      body: `Starts at ${s.startTime}${s.endTime ? '–' + s.endTime : ''}${siteName(s.locationId) ? ' · ' + siteName(s.locationId) : ''}.`,
      link: '/#press',
    });
  }
  for (const m of fixtures) {
    const site = siteIdFor(m.venueName, locations);
    events.push({
      id: `ko:${m.id}`, kind: 'ko', date: m.date, time: m.kickoffTime, matchId: m.id,
      teams: m.teams || [], sites: site ? [site] : [], venueCode: m.venueCode,
      title: `Kick-off · ${(m.teams || []).join(' v ') || m.id}`,
      body: `Kick-off at ${m.kickoffTime}${m.venueName ? ' · ' + m.venueName : ''}.`,
      link: '/#press',
    });
  }
  for (const r of transport) {
    const time = firstDeparture(r);
    if (!time || !date) continue;
    const site = siteIdFor(r.to, locations);
    events.push({
      id: `rt:${r.id}:${date}`, kind: 'rt', date, time, routeId: r.id,
      teams: [], sites: site ? [site] : [], to: r.to,
      off: r.status === 'CANCELLED' || r.status === 'SUSPENDED',
      title: `Shuttle · ${r.route}`,
      body: `First departure at ${time} from ${r.from || 'the Main Media Centre'}.`,
      link: '/#transport',
    });
  }
  return events.filter((e) => Number.isFinite(localMinutes(e.date, e.time)));
}

/** Whether one follow covers one event. */
function followCovers(f, ev, fixtures, locations) {
  const key = norm(f.key);
  if (f.kind === 'route') return ev.kind === 'rt' && norm(ev.routeId) === key;
  if (f.kind === 'team') return ev.teams.some((t) => norm(t) === key);
  if (f.kind === 'site') return ev.sites.some((s) => norm(s) === key);
  if (f.kind === 'match') {
    if (ev.kind === 'ko') return norm(ev.matchId) === key;
    const m = fixtures.find((x) => norm(x.id) === key);
    if (!m) return false;
    if (ev.kind === 'rt') {
      const site = siteIdFor(m.venueName, locations);
      return ev.date === m.date && !!site && ev.sites.includes(site);
    }
    const days = [m.date, addDays(m.date, -1)];
    return days.includes(ev.date) && ev.teams.some((t) => (m.teams || []).some((mt) => norm(mt) === norm(t)));
  }
  return false;
}

/**
 * The alerts due at `now` for one browser's follows: an item inside the lead
 * time of a follow that covers it and not started yet. One entry per item,
 * with the follow that caught it first.
 */
function dueFor(follows, events, { fixtures = [], locations = [], nowMin }) {
  const out = [];
  for (const ev of events) {
    if (ev.off) continue;
    const at = localMinutes(ev.date, ev.time);
    if (!(nowMin < at)) continue;
    const f = follows.find((x) => at - (x.leadMinutes || LEAD_DEFAULT) <= nowMin && followCovers(x, ev, fixtures, locations));
    if (f) out.push({ ev, follow: f, minutes: at - nowMin });
  }
  return out;
}

const endpointTag = (endpoint) => crypto.createHash('sha1').update(String(endpoint)).digest('hex').slice(0, 20);

/**
 * Send the follow alerts that have come due.
 * @param {{store?, push?, fixtures?: () => Promise<Array>, date?: string, hhmm?: string}} [deps]
 */
async function sweepFollowAlerts(deps) {
  const d = deps || {};
  const store = d.store || defaultStore;
  const push = d.push || defaultPush;
  if (!push.configured) return { sent: 0, failed: 0, total: 0 };

  const subs = (await store.listPushSubscriptions()).filter((s) => Array.isArray(s.follows) && s.follows.length);
  if (!subs.length) return { sent: 0, failed: 0, total: 0 };

  const date = d.date || todayInTz();
  const hhmm = d.hhmm || nowHhmmInTz();
  const nowMin = localMinutes(date, hhmm);
  const loadFixtures = d.fixtures || (() => require('./meo-tickets').listFixtures());
  const [press, training, transport, locations, fixtures] = await Promise.all([
    store.listPress(),
    store.listTrainingSessions(),
    store.listTransport(),
    store.listLocations(),
    Promise.resolve().then(loadFixtures).catch(() => []),
  ]);
  // Only what can still come due today or tomorrow (a 3-hour lead crosses midnight).
  const soon = new Set([date, addDays(date, 1)]);
  const events = buildEvents({ press, training, transport, fixtures, locations, date }).filter((e) => soon.has(e.date));

  let sent = 0;
  let failed = 0;
  let total = 0;
  for (const sub of subs) {
    for (const { ev, minutes } of dueFor(sub.follows, events, { fixtures, locations, nowMin })) {
      // Claimed before sending: a crash can skip one alert, never repeat it.
      const fresh = await store.claimTicketAlert(`follow:${endpointTag(sub.endpoint)}:${ev.id}`, { kind: 'follow' });
      if (!fresh) continue;
      total += 1;
      const ok = await push.sendToSubscription(sub, {
        title: ev.title,
        body: `${ev.body} In ${minutes} min.`,
        data: { deep_link_url: ev.link, follow_event: ev.id },
      });
      if (ok) sent += 1;
      else failed += 1;
    }
  }
  return { sent, failed, total };
}

/**
 * Browsers that follow a route, a site it serves, or a match at its stadium
 * today: told when the route's service status changes, like its departure
 * trackers. Returns the subscriptions to tell (not yet told of this status).
 */
async function routeFollowers(route, status, { store = defaultStore, date = todayInTz(), fixtures = [] } = {}) {
  const locations = await store.listLocations();
  const site = siteIdFor(route.to, locations);
  const ev = { kind: 'rt', routeId: route.id, date, teams: [], sites: site ? [site] : [] };
  const out = [];
  for (const sub of await store.listPushSubscriptions()) {
    if (!Array.isArray(sub.follows) || !sub.follows.some((f) => followCovers(f, ev, fixtures, locations))) continue;
    if (await store.claimTicketAlert(`followstatus:${endpointTag(sub.endpoint)}:${route.id}:${date}:${status}`, { kind: 'follow' })) out.push(sub);
  }
  return out;
}

module.exports = {
  FOLLOW_KINDS, LEAD_DEFAULT, LEAD_MIN, LEAD_MAX,
  sanitizeFollows, buildEvents, followCovers, dueFor, localMinutes, siteIdFor,
  sweepFollowAlerts, routeFollowers,
};
