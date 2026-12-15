'use strict';

/**
 * Stadium vehicle parking permit (VAPP) requests, filed from My Hub straight
 * into the MEO Desk Portal's own request queue.
 *
 * The Media Hub keeps no matches, quotas or permits of its own for parking.
 * MEO owns all of it:
 *
 *   • publicMatches/{id}       the kick-off list (label, venue, kickoffAt) its
 *                              QR request page uses; publicMatchWindows/{id}
 *                              may give a match its own opening and closing;
 *   • appSettings/publicPage   the default window (48 → 24 h before kick-off)
 *                              and which form fields are asked for;
 *   • vappRequests/{acr}__{id} one request per client per match. AFC decides
 *                              them in the Central Dashboard (approve, reject,
 *                              or reassign to another accredited person); MEO
 *                              managers may decide them in the portal too. An
 *                              approved request is the desk's hand-over list;
 *                              handing over issues the permit in vapps/.
 *
 * The Hub writes the same record the QR page writes, with source 'hub'. Access
 * is the Admin SDK, so MEO's firestore.rules do not run: every check they make
 * for a media request (switches, eligible category, window, one per match) is
 * made here instead, mirroring /vappRequests in the portal's firestore.rules.
 */

const meoDb = require('./meo-db');

const db = () => meoDb.db();

class VappError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const HOUR = 3600 * 1000;
const DEFAULT_OPENS_BEFORE_H = 48;
const DEFAULT_CLOSES_BEFORE_H = 24;
// Categories the portal's rules accept on /vappRequests (mediaClientOk). Rights
// holders (HB / RTV) go through the broadcast desk, not here.
const ELIGIBLE_ROLES = ['PHO', 'PRE', 'NRH', 'DIG'];
const ACTIVE_PERMIT = ['Issued', 'Collected'];
const FIELD_MODES = ['required', 'optional', 'hidden'];
// The portal's defaults for a stadium VAPP request (lib/publicPage.js).
const DEFAULT_FIELDS = { phone: 'required', plate: 'hidden' };

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

/** A field of the client's MEO profile, as last synced (rawMeoPayload). */
function meoField(client, key) {
  const raw = (client && (client.rawMeoPayload || client.raw_meo_payload)) || {};
  return typeof raw[key] === 'string' ? raw[key] : '';
}

/** Firestore Timestamp | Date | ISO string → Date (or null). */
function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value.seconds === 'number') return new Date(value.seconds * 1000);
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
const iso = (v) => { const d = toDate(v); return d ? d.toISOString() : null; };

/** The MEO category code for a Hub profile (PHO, PRE, NRH, DIG…). */
function roleCode(category) {
  const c = String(category || '').trim().toUpperCase();
  if (c.startsWith('PHO')) return 'PHO';
  if (c === 'PRESS') return 'PRE';
  return c;
}

// ---- reads -------------------------------------------------------------------

async function readConfig() {
  const [theme, page] = await Promise.all([
    db().doc('appSettings/theme').get(),
    db().doc('appSettings/publicPage').get(),
  ]);
  const flags = (theme.exists ? (theme.data() || {}).moduleFlags : null) || {};
  const p = page.exists ? (page.data() || {}) : {};
  let opens = Number.isInteger(p.vappOpensBeforeH) ? p.vappOpensBeforeH : DEFAULT_OPENS_BEFORE_H;
  let closes = Number.isInteger(p.vappClosesBeforeH) ? p.vappClosesBeforeH : DEFAULT_CLOSES_BEFORE_H;
  if (closes >= opens) { opens = DEFAULT_OPENS_BEFORE_H; closes = DEFAULT_CLOSES_BEFORE_H; }
  const asked = ((p.fields || {}).vapp) || {};
  const mode = (id) => (FIELD_MODES.includes(asked[id]) ? asked[id] : DEFAULT_FIELDS[id]);
  return {
    // Same switches the portal's rules check: the media request page, and
    // individual permits (on unless switched off).
    enabled: flags.mediaRequests === true && flags.vappIndividual !== false,
    opensBeforeH: opens,
    closesBeforeH: closes,
    fields: { phone: mode('phone'), plate: mode('plate') },
  };
}

async function readMatches() {
  const [matches, windows] = await Promise.all([
    db().collection('publicMatches').get(),
    db().collection('publicMatchWindows').get(),
  ]);
  const override = new Map(windows.docs.map((d) => [d.id, d.data() || {}]));
  return matches.docs.map((d) => ({ id: d.id, ...(d.data() || {}), override: override.get(d.id) || null }));
}

/**
 * Where `now` sits against a match's request window — the portal's
 * requestWindow() / firestore.rules requestWindowOk(): its own window when it
 * has one, otherwise opensBeforeH → closesBeforeH before kick-off.
 */
function requestWindow(match, cfg, now) {
  const customOpens = toDate(match.override && match.override.opensAt);
  const customCloses = toDate(match.override && match.override.closesAt);
  let opensAt = customOpens;
  let closesAt = customCloses;
  if (!(customOpens && customCloses)) {
    const kickoff = toDate(match.kickoffAt);
    if (!kickoff) return { state: 'closed', opensAt: null, closesAt: null };
    opensAt = new Date(kickoff.getTime() - cfg.opensBeforeH * HOUR);
    closesAt = new Date(kickoff.getTime() - cfg.closesBeforeH * HOUR);
  }
  const t = now instanceof Date ? now.getTime() : now;
  const state = t < opensAt.getTime() ? 'upcoming' : t < closesAt.getTime() ? 'open' : 'closed';
  return { state, opensAt: opensAt.toISOString(), closesAt: closesAt.toISOString() };
}

async function readClientRequests(acr) {
  const snap = await db().collection('vappRequests').where('clientId', '==', acr).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
}

// ---- the linked match ticket -----------------------------------------------------
//
// A stadium parking permit goes with the client's match ticket for the same
// match: a Media Tribune seat (PRE / NRH / DIG) or a pitch photo position
// (PHO). No approved ticket, no permit. The parking and ticket lists share
// their ids (M01, M02 … from the match number), so ticketRequests/{acr}__{id}
// and ticketClaims for that id are the ticket for vappRequests/{acr}__{id}.
// The Central Dashboard and the MEO portal refuse to approve a permit until
// the ticket is approved, and declining the ticket rejects the permit.

const TICKET_ZONE_NAME = { MT: 'Media Tribune', PPP: 'pitch photo position' };
const ticketZoneFor = (role) => (role === 'PHO' ? 'PPP' : 'MT');

/**
 * Where the client's ticket for each match stands, from their own
 * ticketRequests and ticketClaims: 'approved' | 'pending' | 'declined'.
 * A match with neither is absent ('none').
 */
async function readClientTickets(acr) {
  const [reqs, claims] = await Promise.all([
    db().collection('ticketRequests').where('clientId', '==', acr).get(),
    db().collection('ticketClaims').where('clientId', '==', acr).get(),
  ]);
  const out = new Map();
  for (const d of reqs.docs) {
    const r = d.data() || {};
    const st = r.status === 'Approved' ? 'approved' : r.status === 'Declined' ? 'declined' : 'pending';
    out.set(r.matchId, { status: st, zone: r.zone || '' });
  }
  for (const d of claims.docs) {
    const c = d.data() || {};
    if (c.status === 'Released') continue;
    out.set(c.matchId, { status: 'approved', zone: c.zone || '' });
  }
  return out;
}

function linkedTicket(tickets, matchId, role) {
  const zone = ticketZoneFor(role);
  const t = tickets.get(matchId);
  return { zone, zoneName: TICKET_ZONE_NAME[zone], status: t ? t.status : 'none' };
}

async function readClientPermits(acr) {
  const snap = await db().collection('vapps').where('clientId', '==', acr).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
}

const permitMatchRefs = (p) => (Array.isArray(p.matchRefs) && p.matchRefs.length ? p.matchRefs : (p.matchRef ? [p.matchRef] : []));
const permitActive = (p) => ACTIVE_PERMIT.includes(p.status || 'Issued');

/** What a client may see of a request: no desk-internal fields. */
function publicRequest(r) {
  if (!r) return null;
  return {
    matchId: r.matchId || '',
    matchLabel: r.matchLabel || '',
    venue: r.venue || '',
    status: ['Pending', 'Approved', 'Rejected', 'Collected'].includes(r.status) ? r.status : 'Pending',
    plateNumber: r.plateNumber || '',
    submittedAt: r.submittedAt || null,
    decidedAt: r.decidedAt || null,
    decisionNote: r.status === 'Pending' ? '' : (r.decisionNote || ''),
    permitRef: r.permitRef || '',
    source: r.source || '',
  };
}

/** A permit as the client sees it: number, scope, status. */
function publicPermit(p) {
  return {
    permitRef: p.permitRef || '',
    venue: p.venue || '',
    matches: permitMatchRefs(p),
    status: p.status || 'Issued',
    plateNumber: p.plateNumber || '',
  };
}

// ---- the client's view ----------------------------------------------------------

/**
 * Everything the My Hub Parking screen shows: whether requests are being
 * taken, the client's permits, and each match with its window and the
 * client's own request for it.
 */
async function listForClient(client, now = Date.now()) {
  if (!meoDb.connected()) return { connected: false, enabled: false, eligible: false, matches: [], permits: [] };
  const acr = client.accreditationNumber;
  const role = roleCode(client.category);
  const [cfg, matches, requests, permits, tickets] = await Promise.all([
    readConfig(), readMatches(), readClientRequests(acr), readClientPermits(acr), readClientTickets(acr),
  ]);
  const byMatch = new Map(requests.map((r) => [r.matchId, r]));
  const rows = matches
    .map((m) => {
      const window = requestWindow(m, cfg, now);
      return {
        id: m.id,
        label: m.label || m.id,
        venue: m.venue || '',
        kickoffAt: iso(m.kickoffAt),
        window,
        request: publicRequest(byMatch.get(m.id)),
        // The match ticket this permit depends on (see linkedTicket).
        ticket: linkedTicket(tickets, m.id, role),
      };
    })
    // A match whose window has passed only stays while it carries a request.
    .filter((m) => m.window.state !== 'closed' || m.request)
    .sort((a, b) => String(a.kickoffAt || '').localeCompare(String(b.kickoffAt || '')));
  return {
    connected: true,
    enabled: cfg.enabled,
    eligible: ELIGIBLE_ROLES.includes(role),
    ticketZone: ticketZoneFor(role),
    fields: cfg.fields,
    // Prefills the phone field; the client may give another for this request.
    phone: meoField(client, 'phone'),
    matches: rows,
    permits: permits.filter(permitActive).map(publicPermit),
  };
}

// ---- writes ---------------------------------------------------------------------

/** File vappRequests/{acr}__{matchId} for the signed-in client. */
async function fileRequest(client, matchId, { phone = '', plateNumber = '' } = {}, now = Date.now()) {
  if (!meoDb.connected()) throw new VappError(503, 'MEO_OFFLINE', 'Parking requests are not available right now.');
  const acr = client.accreditationNumber;
  const role = roleCode(client.category);
  if (!ELIGIBLE_ROLES.includes(role)) {
    throw new VappError(403, 'NOT_ELIGIBLE', 'Parking permits for your category are arranged by the broadcast desk.');
  }
  const cfg = await readConfig();
  if (!cfg.enabled) throw new VappError(403, 'VAPP_OFF', 'Parking requests are closed at the moment.');

  const id = String(matchId || '').trim().slice(0, 80);
  const match = (await readMatches()).find((m) => m.id === id);
  if (!match) throw new VappError(404, 'MATCH_NOT_FOUND', 'That match is not on the list.');
  const window = requestWindow(match, cfg, now);
  if (window.state === 'upcoming') throw new VappError(409, 'NOT_OPEN_YET', 'Requests for this match are not open yet.');
  if (window.state === 'closed') throw new VappError(409, 'REQUESTS_CLOSED', 'Requests for this match have closed.');

  const ref = db().collection('vappRequests').doc(`${acr}__${id}`);
  if ((await ref.get()).exists) throw new VappError(409, 'ALREADY_REQUESTED', 'You already have a request for this match.');
  const label = match.label || '';
  const held = (await readClientPermits(acr)).find((p) => permitActive(p) && permitMatchRefs(p).includes(label));
  if (held) throw new VappError(409, 'ALREADY_HOLDS_PERMIT', held.permitRef ? `You already hold permit ${held.permitRef} for this match.` : 'You already hold a permit for this match.');

  // The permit goes with the match ticket: ask for that first.
  const ticket = linkedTicket(await readClientTickets(acr), id, role);
  if (ticket.status === 'none') {
    throw new VappError(409, 'NEEDS_TICKET', `A parking permit is only issued with a ${ticket.zoneName} ticket for the same match. Request your ${ticket.zoneName} first, then come back for parking.`);
  }
  if (ticket.status === 'declined') {
    throw new VappError(409, 'TICKET_DECLINED', `Your ${ticket.zoneName} request for this match was not approved, so a parking permit cannot be issued for it.`);
  }

  const plate = cfg.fields.plate === 'hidden' ? '' : clip(plateNumber, 20).toUpperCase();
  if (cfg.fields.plate === 'required' && !plate) throw new VappError(400, 'PLATE_REQUIRED', 'Please enter your vehicle plate number.');
  const tel = cfg.fields.phone === 'hidden' ? '' : clip(phone || meoField(client, 'phone'), 40);
  if (cfg.fields.phone === 'required' && !tel) throw new VappError(400, 'PHONE_REQUIRED', 'Please enter a phone number the desk can reach you on.');

  const record = {
    clientId: acr,
    matchId: id,
    matchLabel: clip(label, 120),
    venue: clip(match.venue, 120),
    email: clip(client.email, 200),
    phone: tel,
    agency: clip(client.organization, 120),
    country: clip(meoField(client, 'country'), 80),
    mediaRole: role,
    status: 'Pending',
    source: 'hub',
    submittedAt: new Date(now).toISOString(),
    // For the approver: which ticket this permit depends on, as it stood when
    // the request was sent. The Dashboard and the portal read it live too.
    linkedTicket: { zone: ticket.zone, status: ticket.status, requestId: `${acr}__${id}` },
    ...(plate ? { plateNumber: plate } : {}),
  };
  try {
    if (typeof ref.create === 'function') await ref.create(record);
    else await ref.set(record);
  } catch (err) {
    // ALREADY_EXISTS: a second tap or device got there first.
    if (err && (err.code === 6 || /already exists/i.test(err.message || ''))) {
      throw new VappError(409, 'ALREADY_REQUESTED', 'You already have a request for this match.');
    }
    throw err;
  }
  return publicRequest(record);
}

/** Withdraw the client's own request while nobody has decided it. */
async function withdrawRequest(client, matchId, { quiet = false } = {}) {
  if (!meoDb.connected()) throw new VappError(503, 'MEO_OFFLINE', 'Parking requests are not available right now.');
  const acr = client.accreditationNumber;
  const ref = db().collection('vappRequests').doc(`${acr}__${String(matchId || '').trim().slice(0, 80)}`);
  const snap = await ref.get();
  const r = snap.exists ? (snap.data() || {}) : null;
  if (!r || r.clientId !== acr) {
    if (quiet) return false;
    throw new VappError(404, 'NO_REQUEST', 'There is no request for this match.');
  }
  if (r.status && r.status !== 'Pending') {
    if (quiet) return false;
    throw new VappError(409, 'ALREADY_DECIDED', 'This request has already been decided.');
  }
  await ref.delete();
  return true;
}

module.exports = {
  VappError,
  ELIGIBLE_ROLES,
  listForClient,
  fileRequest,
  withdrawRequest,
  ticketZoneFor,
  // exported for tests
  requestWindow,
};
