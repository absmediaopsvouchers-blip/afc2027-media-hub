'use strict';

/**
 * Match-ticket push alerts to My Hub clients, sent in priority order:
 * P1 first, then P2, P3 and P4.
 *
 * The tiers are the MEO Desk Portal's (src/meo-seatmaps/mediaPriority.mjs, a
 * mirror): from the MA (country) of the client's agency against the match. The
 * two competing MAs are P1; the host and the rest of the group (group stage) or
 * the confirmed next opponent (knockout) are P2; other tournament MAs are P3;
 * everyone else is P4 (spec: ac27_media_ticketing_priority_specification.md).
 *
 * Two alerts, each switchable in Admin › Ticket Alerts:
 *
 *   • "Requests are open": when a match's request window opens (48 h before
 *     kick-off), to clients whose category can request that match and who have
 *     not requested it yet.
 *   • "Approved" / "Declined": when AFC decides the client's request.
 *
 * Each tier waits `waveMinutes` (admin-set, default 30) more than the one
 * before: P1 at the moment it happens, P2 one gap later, P3 two, P4 three. A
 * sweep also sends what is due in tier order, so a backlog still leaves P1 first.
 *
 * Only browsers a client tied to their own accreditation in My Hub › Tickets
 * get these (push_subscriptions.accreditation_number). Each alert is recorded
 * before it is sent (store.claimTicketAlert), so a restart or a second server
 * never sends one twice; as with shuttle alerts, a push service that refuses a
 * send is not retried.
 *
 * server.js runs this every two minutes. The store, the push sender, the MEO
 * database and the clock are injectable for tests.
 */

const defaultStore = require('./store');
const defaultPush = require('./push');
const meoDb = require('./meo-db');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// An alert this far past its due time is dropped rather than sent late: the
// first run after deploying (or a long outage) must not wake everyone up about
// windows that opened yesterday.
const OPEN_STALE_MS = 6 * HOUR;
const DECISION_STALE_MS = 24 * HOUR;

const DECIDED = ['Approved', 'Declined'];
const DEFAULT_WAVE_MINUTES = 30;
const MAX_WAVE_MINUTES = 240;
const OUTLET_TTL_MS = 15 * MINUTE;

let libsPromise = null;
function libs() {
  if (!libsPromise) {
    libsPromise = Promise.all([
      import('./meo-seatmaps/ticketReservations.mjs'),
      import('./meo-seatmaps/ticketApproval.mjs'),
      import('./meo-seatmaps/mediaPriority.mjs'),
    ]).then(([reservations, approval, priority]) => ({ reservations, approval, priority }));
  }
  return libsPromise;
}

/** The admin's alert settings (store settings `ticketAlerts`), with defaults. */
function alertSettings(settings) {
  const t = (settings && settings.ticketAlerts) || {};
  const wave = Number(t.waveMinutes);
  return {
    enabled: t.enabled !== false,
    opening: t.opening !== false,
    decisions: t.decisions !== false,
    waveMinutes: Number.isFinite(wave) ? Math.min(MAX_WAVE_MINUTES, Math.max(0, Math.round(wave))) : DEFAULT_WAVE_MINUTES,
  };
}

/** Validate an admin's ticketAlerts payload. Returns { ok, value | error }. */
function sanitizeAlertSettings(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'ticketAlerts must be an object.' };
  }
  const wave = Number(body.waveMinutes);
  if (body.waveMinutes !== undefined && (!Number.isFinite(wave) || wave < 0 || wave > MAX_WAVE_MINUTES)) {
    return { ok: false, error: `The gap between tiers must be 0 to ${MAX_WAVE_MINUTES} minutes.` };
  }
  return {
    ok: true,
    value: {
      enabled: body.enabled !== false,
      opening: body.opening !== false,
      decisions: body.decisions !== false,
      waveMinutes: body.waveMinutes === undefined ? DEFAULT_WAVE_MINUTES : Math.round(wave),
    },
  };
}

// Agency name → its MA, from the MEO VAPP outlet list. Read at most every 15
// minutes: the list changes a few times a tournament, the sweep runs every two.
let outletCache = { db: null, at: 0, map: null };
const outletKey = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');

async function outletCountries(db, now) {
  if (outletCache.db === db && outletCache.map && now - outletCache.at < OUTLET_TTL_MS) return outletCache.map;
  const snap = await db.collection('vappOutlets').get();
  const map = new Map();
  for (const d of snap.docs) {
    const o = d.data() || {};
    if (o.name && o.country) map.set(outletKey(o.name), o.country);
  }
  outletCache = { db, at: now, map };
  return map;
}

/**
 * The client's MA, as the MEO queues find it: their agency in the outlet list
 * first, then the country on their MEO record, then the one typed on the request.
 */
function clientMa(P, client, outlets, request) {
  const fromOutlet = outlets.get(outletKey(client.organization));
  const raw = client.rawMeoPayload || {};
  return P.normalizeMa(fromOutlet || raw.country || (request && request.country) || '');
}

function roleCode(category) {
  const c = String(category || '').trim().toUpperCase();
  if (c.startsWith('PHO')) return 'PHO';
  if (c === 'PRESS') return 'PRE';
  return c;
}

function zoneForRole(role) {
  if (role === 'PHO') return 'PPP';
  if (['PRE', 'NRH', 'DIG'].includes(role)) return 'MT';
  return null;
}

const ZONE_NAMES = { MT: 'Media Tribune seat', PPP: 'pitch photo position' };

/** "M15 · KSA vs JPN" */
function matchLabel(m) {
  const n = Number(m.matchNumber) || Number((/^M(\d+)$/.exec(m.id) || [])[1]) || null;
  const teams = (m.teams || []).filter(Boolean).join(' vs ');
  return [n ? `M${n}` : m.id, teams].filter(Boolean).join(' · ');
}

/** "12 Jan, 19:00 · KAS" in venue time, as the match was entered. */
function whenWhere(m) {
  let day = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(m.date || ''))) {
    const [y, mo, d] = m.date.split('-').map(Number);
    day = new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  const time = [day, m.kickoffTime].filter(Boolean).join(', ');
  return [time, m.venueCode || m.venueName].filter(Boolean).join(' · ');
}

const ticketsLink = '/#me?section=tickets';

function openPayload(m, zone) {
  return {
    title: `Ticket requests open · ${matchLabel(m)}`,
    body: `${whenWhere(m)}. Request your ${ZONE_NAMES[zone] || 'seat'} in My Hub.`,
    data: { deep_link_url: ticketsLink, tag: `ticket-${m.id}`, match_id: m.id },
  };
}

function decisionPayload(m, r) {
  const approved = r.status === 'Approved';
  const seat = r.assignedSeat || r.seatCode || '';
  return {
    title: `${approved ? 'Ticket approved' : 'Ticket request declined'} · ${matchLabel(m)}`,
    body: approved
      ? `${seat ? `Your seat is ${seat}. ` : ''}Collect your printed ticket at the Media Desk.`
      : (r.declineReason ? `Reason: ${r.declineReason}.` : 'Open My Hub for details.'),
    data: { deep_link_url: ticketsLink, tag: `ticket-${m.id}`, match_id: m.id },
  };
}

const ms = (v) => {
  if (!v) return NaN;
  if (typeof v === 'number') return v;
  if (typeof v.toMillis === 'function') return v.toMillis();
  return Date.parse(v);
};

/**
 * Send the match-ticket alerts that have come due.
 * @param {{store?, push?, db?, now?: number}} [deps]
 * @returns {Promise<{sent:number, failed:number, alerts:number}>}
 */
async function sweepTicketAlerts(deps) {
  const d = deps || {};
  const store = d.store || defaultStore;
  const push = d.push || defaultPush;
  const db = d.db || meoDb.db();
  const now = d.now == null ? Date.now() : d.now;
  const result = { sent: 0, failed: 0, alerts: 0 };
  if (!push.configured || !db) return result;

  const cfg = alertSettings(await store.getSettings());
  if (!cfg.enabled || (!cfg.opening && !cfg.decisions)) return result;

  // Only clients who switched alerts on, so nothing is read from MEO until
  // someone has.
  const devices = new Map();
  for (const s of await store.listPushSubscriptions()) {
    if (!s.accreditationNumber) continue;
    if (!devices.has(s.accreditationNumber)) devices.set(s.accreditationNumber, []);
    devices.get(s.accreditationNumber).push(s);
  }
  if (!devices.size) return result;
  const clients = new Map();
  for (const acr of devices.keys()) {
    const p = await store.getClientProfileByAcr(acr);
    if (p) clients.set(acr, p);
  }
  if (!clients.size) return result;

  const themeSnap = await db.doc('appSettings/theme').get();
  const theme = themeSnap.exists ? (themeSnap.data() || {}) : {};
  if ((theme.moduleFlags || {}).mediaTicketing !== true) return result;

  const { reservations: R, approval: A, priority: P } = await libs();
  const outlets = await outletCountries(db, now);
  const gap = cfg.waveMinutes * MINUTE;
  const due = [];

  const matchesSnap = await db.collection('ticketMatches').get();
  for (const doc of matchesSnap.docs) {
    const m = { id: doc.id, ...doc.data() };
    const mcfg = R.matchReservations(m, theme.ticketReservations || null);
    const win = R.requestWindow(m, mcfg);
    // Requests exist only once the window has opened; decisions can still come
    // in for a few hours after kick-off.
    if (!Number.isFinite(win.opensAt) || now < win.opensAt || now > win.closesAt + 12 * HOUR) continue;

    const reqSnap = await db.collection('ticketRequests').where('matchId', '==', m.id).get();
    const requests = new Map();
    for (const r of reqSnap.docs) {
      const data = r.data() || {};
      if (data.clientId && clients.has(data.clientId)) requests.set(data.clientId, data);
    }
    const closedRoles = A.matchClosedRoles(m);

    for (const [acr, client] of clients) {
      const request = requests.get(acr) || null;
      // tierFor reads theme.ticketPriority itself.
      const tier = P.tierFor(clientMa(P, client, outlets, request), m, theme);
      const offset = (tier - 1) * gap;

      if (request && DECIDED.includes(request.status)) {
        if (!cfg.decisions) continue;
        const anchor = [request.reviewedAt, request.updatedAt, request.createdAt].map(ms).find(Number.isFinite);
        const at = (Number.isFinite(anchor) ? anchor : win.opensAt) + offset;
        if (now < at || now - at > DECISION_STALE_MS) continue;
        due.push({
          key: `decision:${m.id}:${acr}:${request.status}`, kind: 'decision', tier, acr, matchId: m.id,
          at, payload: decisionPayload(m, request),
        });
        continue;
      }

      if (request || !cfg.opening) continue;
      const role = roleCode(client.category);
      const zone = zoneForRole(role);
      if (!zone || closedRoles.includes(role) || m.status === 'closed' || !R.requestsOpen(m, zone, mcfg, now)) continue;
      const at = win.opensAt + offset;
      if (now < at || now - at > OPEN_STALE_MS) continue;
      due.push({
        key: `open:${m.id}:${acr}`, kind: 'open', tier, acr, matchId: m.id,
        at, payload: openPayload(m, zone),
      });
    }
  }

  // Strict tier order, even when a backlog makes several tiers due at once.
  due.sort((a, b) => a.tier - b.tier || a.at - b.at || a.matchId.localeCompare(b.matchId) || a.acr.localeCompare(b.acr));

  for (const alert of due) {
    const claimed = await store.claimTicketAlert(alert.key, {
      kind: alert.kind, matchId: alert.matchId, acr: alert.acr, tier: alert.tier,
    });
    if (!claimed) continue;
    result.alerts += 1;
    for (const sub of devices.get(alert.acr) || []) {
      const ok = await push.sendToSubscription(sub, alert.payload);
      if (ok) result.sent += 1;
      else result.failed += 1;
    }
  }
  return result;
}

/** Tests: forget the cached outlet list. */
function __resetForTests() { outletCache = { db: null, at: 0, map: null }; }

module.exports = {
  sweepTicketAlerts,
  alertSettings,
  sanitizeAlertSettings,
  DEFAULT_WAVE_MINUTES,
  MAX_WAVE_MINUTES,
  __resetForTests,
};
