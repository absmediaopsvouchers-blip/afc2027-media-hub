'use strict';

/**
 * Media Tribune (MT) and Pitch Photo Position (PPP) requests, filed from My Hub
 * straight into the MEO Desk Portal's own request queue.
 *
 * The Media Hub keeps no seat inventory of its own for these. The MEO Desk
 * Portal (Firestore project `meo-desk-operations-portal`) owns the matches, the
 * seat maps and the tickets; AFC's appointed approvers decide every request in
 * the Central Dashboard, which writes the ticket that a desk then hands over. The Hub only:
 *
 *   • lists the client's matches and whether requests are being taken, using
 *     the same switches and deadline the desks and the QR page use;
 *   • shows the stadium's seats, free or taken, exactly as the desk map judges
 *     them (the layout and helpers in src/meo-seatmaps are copies, not ports);
 *   • files ticketRequests/{acr}__{matchId} with source 'hub' and an optional
 *     preferred seat, which the Dashboard already reads;
 *   • lets the client withdraw a request nobody has decided yet.
 *
 * Seat or no seat: the client either picks a seat on the map (a preference) or
 * asks for any available one; either way the Appointed Approver allocates the
 * actual seat when approving in the Dashboard.
 *
 * The waiting list: a request is Pending while there is a free seat for it —
 * fewer Pending requests in the zone than free seats — and Waitlisted once
 * every free seat is already spoken for. Waitlisted requests stay in the
 * Dashboard queue, ordered by priority tier (P1 → P4), and the approver
 * approves from it as seats free up (or moves one back to review).
 *
 * Requests from the MEO QR page are written by an anonymous browser, which the
 * MEO rules cannot make count seats, so they arrive Pending. watchQrRequests()
 * puts each one through the same check as it lands (checkQrRequest), counting
 * only the Pending requests filed before it, and stamps queueCheckedAt.
 *
 * Firestore access is the Admin SDK through the MEO service account, so the
 * MEO firestore.rules do not apply: every check those rules make for a media
 * request is made here instead.
 */


// The mirrored ES modules, loaded once. Dynamic import keeps this file plain
// CommonJS on Node 20 (the production image).
let libsPromise = null;
function libs() {
  if (!libsPromise) {
    libsPromise = Promise.all([
      import('./meo-seatmaps/ticketApproval.mjs'),
      import('./meo-seatmaps/ticketReservations.mjs'),
      import('./meo-seatmaps/tribuneLayout.mjs'),
    ]).then(([approval, reservations, layout]) => ({ approval, reservations, layout }));
  }
  return libsPromise;
}

const MAP_LOADERS = {
  KAS: () => import('./meo-seatmaps/KAS.mjs'),
  PAF: () => import('./meo-seatmaps/PAF.mjs'),
};
const layoutCache = new Map();
async function layoutFor(venueCode) {
  if (!MAP_LOADERS[venueCode]) return null;
  if (!layoutCache.has(venueCode)) {
    const { layout } = await libs();
    const raw = (await MAP_LOADERS[venueCode]()).default;
    layoutCache.set(venueCode, layout.normalizeLayout(raw));
  }
  return layoutCache.get(venueCode);
}

// ---- the Firestore handle ----------------------------------------------------

// Shared with the parking and profile modules (src/meo-db.js).
const meoDb = require('./meo-db');
/** Tests and the local fake-MEO launcher hand in a stand-in database. */
function __setDbForTests(db) { meoDb.__setDbForTests(db); }
function db() { return meoDb.db(); }
function connected() { return meoDb.connected(); }

class TicketError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const NOTES_MAX = 500;
const OPEN = ['Pending', 'Waitlisted'];

/**
 * Pending requests in a zone at a match, other than this client's: each one
 * still waits for a seat. Waitlisted ones do not count — they are behind.
 * @param docs ticketRequests docs for the match (a query snapshot's .docs)
 */
function pendingInZone(docs, zone, exceptAcr = '') {
  return docs.filter((d) => {
    const r = d.data() || {};
    return r.status === 'Pending' && r.zone === zone && r.clientId !== exceptAcr;
  }).length;
}

/** Whether a new request joins the waiting list: every free seat is spoken for. */
const queueFull = (freeCount, pending) => freeCount <= pending;

const ZONE_NAMES = { MT: 'Media Tribune', PPP: 'Pitch Photo Positions' };

// ---- reads -------------------------------------------------------------------

async function readSettings() {
  const snap = await db().doc('appSettings/theme').get();
  const data = snap.exists ? (snap.data() || {}) : {};
  return {
    enabled: (data.moduleFlags || {}).mediaTicketing === true,
    reservations: data.ticketReservations || null,
    seatCategories: data.ticketSeatCategories || null,
  };
}

async function readMatch(matchId) {
  const snap = await db().collection('ticketMatches').doc(matchId).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

/** The seat map shards of a match, merged: { local: 'A' | 'B' }. */
async function readSeatMap(matchId) {
  const snap = await db().collection('ticketMatches').doc(matchId).collection('seatMaps').get();
  const seats = {};
  for (const d of snap.docs) Object.assign(seats, (d.data() || {}).seats || {});
  return seats;
}

/** Seats the desks may issue at this stadium (null = no map: the whole inventory). */
async function issuableFor(venueCode, settings) {
  const layout = await layoutFor(venueCode);
  if (!layout) return null;
  const L = (await libs()).layout;
  const venue = await db().collection('ticketVenues').doc(venueCode).get();
  const categories = L.resolveCategories(settings.seatCategories);
  const overrides = L.cleanOverrides(venue.exists ? (venue.data() || {}).seatCategories : null);
  return L.issuableLocals(layout, categories, overrides);
}

/**
 * The MEO category code for a Hub profile. MEO stores the codes (PHO, PRE,
 * NRH, DIG…); profiles set up by hand may say PHOTO or PRESS.
 */
function roleCode(category) {
  const c = String(category || '').trim().toUpperCase();
  if (c.startsWith('PHO')) return 'PHO';
  if (c === 'PRESS') return 'PRE';
  return c;
}

function zoneForRole(role) {
  const r = roleCode(role);
  if (r === 'PHO') return 'PPP';
  if (['PRE', 'NRH', 'DIG'].includes(r)) return 'MT';
  return null;
}

function kickoffIso(match, R) {
  const ms = R.kickoffMs(match);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** What the client sees of their own request. Staff-only fields never leave. */
function publicRequest(r) {
  if (!r) return null;
  return {
    status: r.status,
    zone: r.zone,
    seatCode: r.seatCode || '',
    assignedSeat: r.status === 'Approved' ? (r.assignedSeat || '') : '',
    declineReason: r.status === 'Declined' ? (r.declineReason || '') : '',
    createdAt: r.createdAt || null,
    source: r.source || '',
  };
}

/**
 * The client's own ticket: the seat and zone only. Whether the desk has handed
 * it over yet ("Awaiting collection" / "Collected") is desk telemetry and stays
 * on the desk side.
 */
function publicTicket(t) {
  if (!t) return null;
  return { seatCode: t.seatCode, zone: t.zone };
}

// The group of each group-stage match, by match number, from AFC's published
// schedule (AFC Asian Cup Saudi Arabia 2027 Match Schedule, Feb 2026): matches
// 1-36 are the group stage, 37-44 the Round of 16, 45-48 the quarter-finals,
// 49-50 the semi-finals and 51 the final.
const GROUP_OF_MATCH = 'AABBCCDDEFFEAABBCDDCEEFFBBAACCDDEEFF';

/** "Group A" / "Round of 16" / … for a match number, or '' if unknown. */
function stageOf(n) {
  if (!Number.isInteger(n) || n < 1) return '';
  if (n <= 36) return `Group ${GROUP_OF_MATCH[n - 1]}`;
  if (n <= 44) return 'Round of 16';
  if (n <= 48) return 'Quarter-final';
  if (n <= 50) return 'Semi-final';
  if (n === 51) return 'Final';
  return '';
}

/**
 * The client's matches: every MEO ticket match from today on, with whether a
 * request can be filed now and what they already have for it.
 * @param client the Hub client profile (req.client)
 */
async function listForClient(client, now = Date.now()) {
  if (!connected()) return { connected: false, enabled: false, zone: null, matches: [] };
  const { reservations: R, approval: A } = await libs();
  const settings = await readSettings();
  const role = roleCode(client.category);
  const zone = zoneForRole(role);
  const acr = client.accreditationNumber;
  if (!settings.enabled) return { connected: true, enabled: false, zone, role, matches: [] };

  const [matchesSnap, requestsSnap, claimsSnap] = await Promise.all([
    db().collection('ticketMatches').get(),
    db().collection('ticketRequests').where('clientId', '==', acr).get(),
    db().collection('ticketClaims').where('clientId', '==', acr).get(),
  ]);
  const requests = new Map(requestsSnap.docs.map((d) => [d.data().matchId, d.data()]));
  const claims = new Map(claimsSnap.docs.map((d) => [d.data().matchId, d.data()]));

  // "From today on", in venue time (+03:00), like the desks count matchday.
  const today = new Date(now + 3 * 3600 * 1000).toISOString().slice(0, 10);
  const issuableByVenue = new Map();
  const matches = [];
  for (const d of matchesSnap.docs) {
    const m = { id: d.id, ...d.data() };
    if (!m.date || m.date < today) continue;
    const cfg = R.matchReservations(m, settings.reservations);
    const zoneOn = !!(zone && cfg[zone]);
    // Requests open cutoffHours (48) before kick-off and close at kick-off.
    const win = R.requestWindow(m, cfg);
    const closedForRole = A.matchClosedRoles(m).includes(role);
    const request = requests.get(m.id) || null;
    const ticket = claims.get(m.id) || null;
    const requestsOpen = !!zone && !closedForRole && m.status !== 'closed' && R.requestsOpen(m, zone, cfg, now);
    const phase = requestsOpen ? 'open'
      : (closedForRole || m.status === 'closed' || (Number.isFinite(win.closesAt) && now >= win.closesAt)) ? 'closed'
        : 'soon';
    // Whether each seat area still has a seat, for a match the client can
    // still pick in. Yes/no only: how many are left stays with the desks.
    // `waitlist`: every free seat is already requested, so a new request
    // joins the waiting list.
    let availability = null;
    if (requestsOpen && !request && !ticket) {
      if (!issuableByVenue.has(m.venueCode)) issuableByVenue.set(m.venueCode, await issuableFor(m.venueCode, settings));
      const [seatMap, others] = await Promise.all([
        readSeatMap(m.id),
        db().collection('ticketRequests').where('matchId', '==', m.id).get(),
      ]);
      const free = A.freeSeats(m, seatMap, zone, issuableByVenue.get(m.venueCode));
      const waitlist = queueFull(free.length, pendingInZone(others.docs, zone, acr));
      if (zone === 'MT') availability = { tribune: free.length > 0 && !waitlist, waitlist };
      else {
        const issuable = issuableByVenue.get(m.venueCode);
        const hasTribunePhoto = !!issuable && [...issuable].some((l) => l.startsWith('PPP-T'));
        availability = {
          pitch: !waitlist && free.some((c) => c.includes('-PPP-P')),
          tribunePhoto: hasTribunePhoto ? (!waitlist && free.some((c) => c.includes('-PPP-T'))) : null,
          waitlist,
        };
      }
    }
    const number = Number(m.matchNumber) || Number((/^M(\d+)$/.exec(m.id) || [])[1]) || null;
    matches.push({
      id: m.id,
      matchNumber: number,
      stage: stageOf(number),
      phase,
      availability,
      teams: (m.teams || []).filter(Boolean),
      venueCode: m.venueCode || '',
      venueName: m.venueName || '',
      date: m.date,
      kickoffTime: m.kickoffTime || '',
      kickoffAt: kickoffIso(m, R),
      opensAt: Number.isFinite(win.opensAt) ? new Date(win.opensAt).toISOString() : null,
      closesAt: Number.isFinite(win.closesAt) ? new Date(win.closesAt).toISOString() : null,
      zoneOn,
      closedForRole,
      requestsOpen,
      request: publicRequest(request),
      ticket: publicTicket(ticket),
    });
  }
  matches.sort((a, b) => String(a.kickoffAt || a.date).localeCompare(String(b.kickoffAt || b.date)));
  return { connected: true, enabled: true, zone, role, matches };
}

let fixturesCache = { at: 0, list: [] };
const FIXTURES_TTL = 5 * 60 * 1000;

/**
 * The public match schedule, from today on (venue time): which teams play
 * where and when. Read by the shuttle and press-conference filters and by the
 * "follow a match" alerts, so it holds only what the published schedule
 * shows. Cached for five minutes; an empty list when MEO is not connected.
 */
async function listFixtures(now = Date.now()) {
  if (!connected()) return [];
  if (fixturesCache.list.length && now - fixturesCache.at < FIXTURES_TTL) return fixturesCache.list;
  const { reservations: R } = await libs();
  const today = new Date(now + 3 * 3600 * 1000).toISOString().slice(0, 10);
  const snap = await db().collection('ticketMatches').get();
  const list = [];
  for (const d of snap.docs) {
    const m = { id: d.id, ...d.data() };
    if (!m.date || m.date < today) continue;
    const number = Number(m.matchNumber) || Number((/^M(\d+)$/.exec(m.id) || [])[1]) || null;
    list.push({
      id: m.id,
      matchNumber: number,
      stage: stageOf(number),
      teams: (m.teams || []).filter(Boolean),
      venueCode: m.venueCode || '',
      venueName: m.venueName || '',
      date: m.date,
      kickoffTime: m.kickoffTime || '',
      kickoffAt: kickoffIso(m, R),
    });
  }
  list.sort((a, b) => String(a.kickoffAt || a.date).localeCompare(String(b.kickoffAt || b.date)));
  fixturesCache = { at: now, list };
  return list;
}

const BAY_GAP = 100;   // drawing units: an aisle between bays is wider than this
const ROW_GAP = 45;    // a new desk row starts when the desk centre drops this far
const BAY_TURN = 3;    // degrees: where the desks' angle turns this much, a new section starts
const BAY_NAMES_4 = ['Left Bay', 'Center-Left', 'Center-Right', 'Right Bay'];

/**
 * The tribune as the client map draws it: bays (split at the stair aisles,
 * found as the wide gaps between desk columns, or where the tribune turns, as
 * a change in the desks' angle) and, inside each bay, rows of desks from the
 * field outwards, each desk left to right. Rows are read along the bay's own
 * angle, so an angled section (PAF) groups as MEO's drawing shows it. The
 * drawing's own coordinates decide it all, so another layout works unchanged.
 * Each desk keeps `x` (its left edge from the bay's left edge) and `w`, in
 * drawing units, so the map can keep a desk where it sits in its row.
 */
function tribuneBays(desks) {
  const byX = [...desks].sort((a, b) => a.cx - b.cx);
  const groups = [];
  for (const d of byX) {
    const g = groups[groups.length - 1];
    const rot = d.rot || 0;
    const turned = g && Math.abs(rot - g.rot) > BAY_TURN;
    if (g && !turned && d.cx - g.maxCx <= BAY_GAP) { g.desks.push(d); g.maxCx = d.cx; } else groups.push({ desks: [d], maxCx: d.cx, rot });
  }
  const bays = groups.map((g, i) => {
    // Turn the bay level: each desk's centre in the bay's own frame.
    const a = (g.desks.reduce((t, d) => t + (d.rot || 0), 0) / g.desks.length) * Math.PI / 180;
    const level = g.desks.map((d) => ({ ...d,
      cx: d.cx * Math.cos(a) + d.cy * Math.sin(a),
      cy: -d.cx * Math.sin(a) + d.cy * Math.cos(a) }));
    const x0 = Math.min(...level.map((d) => d.cx - d.w / 2));
    const x1 = Math.max(...level.map((d) => d.cx + d.w / 2));
    const rows = [];
    for (const d of level.sort((p, q) => p.cy - q.cy)) {
      const r = rows[rows.length - 1];
      if (r && d.cy - r.cy <= ROW_GAP) r.desks.push(d); else rows.push({ cy: d.cy, desks: [d] });
    }
    return {
      id: `bay${i + 1}`,
      name: groups.length === 4 ? BAY_NAMES_4[i] : `Bay ${i + 1}`,
      width: Math.round(x1 - x0),
      rows: rows.map((r) => r.desks.sort((a, b) => a.cx - b.cx).map((d) => ({
        n: d.n, x: Math.round(d.cx - d.w / 2 - x0), w: Math.round(d.w), seats: d.seats,
      }))),
    };
  });
  return { bays };
}

/**
 * The seats of the client's zone at one match, as the desk map shows them.
 * MT: the stadium drawing (when there is one) with each desk seat's state.
 * PPP: the pitch positions by side, plus any photo seats on the tribune.
 */
async function seatsForClient(client, matchId) {
  if (!connected()) throw new TicketError(503, 'MEO_OFFLINE', 'Match tickets are not available right now.');
  const { approval: A, layout: L } = await libs();
  const settings = await readSettings();
  if (!settings.enabled) throw new TicketError(409, 'TICKETS_OFF', 'Match tickets are not open yet.');
  const zone = zoneForRole(client.category);
  if (!zone) throw new TicketError(403, 'ZONE_NOT_ELIGIBLE', 'Your accreditation category does not include Media Tribune or pitch photo tickets.');
  const match = await readMatch(matchId);
  if (!match) throw new TicketError(404, 'MATCH_NOT_FOUND', 'That match is no longer listed.');

  const [seatMap, issuable] = await Promise.all([readSeatMap(matchId), issuableFor(match.venueCode, settings)]);
  const free = new Set(A.freeSeats(match, seatMap, zone, issuable));
  const code = match.venueCode || '';
  // One yes/no per seat. Why a seat cannot be had (someone holds it, it is
  // blocked, it is a TV desk, it is not issued here) and how many are left are
  // desk telemetry: none of it leaves the server.
  const isAvailable = (local) => free.has(`${code}-${local}`);

  const out = { matchId, zone, zoneName: ZONE_NAMES[zone], venueCode: code, venueName: match.venueName || '' };

  if (zone === 'MT') {
    const layout = await layoutFor(code);
    if (layout) {
      out.map = tribuneBays(layout.desks.map((d) => ({
        n: d.n, cx: d.cx, cy: d.cy, w: d.w, rot: d.rot,
        seats: d.seats.map((s) => ({ letter: s.letter, local: s.local, isAvailable: isAvailable(s.local) })),
      })));
    } else {
      // No drawing for this stadium: the plain desk grid, as the desks see it.
      const { mtDesks } = A.matchInventory(match);
      out.grid = [];
      for (let n = 1; n <= mtDesks; n++) {
        const pad = String(n).padStart(3, '0');
        out.grid.push({ n, seats: ['A', 'B', 'C'].map((letter) => ({ letter, local: `MT-D${pad}-${letter}`, isAvailable: isAvailable(`MT-D${pad}-${letter}`) })) });
      }
    }
  } else {
    const { pppPositions } = A.matchInventory(match);
    const venue = await db().collection('ticketVenues').doc(code).get();
    const segments = A.pitchSegmentsFor(venue.exists ? venue.data() : null, pppPositions);
    out.pitch = segments.map((s) => {
      const positions = [];
      for (let p = s.from; p <= Math.min(s.to, pppPositions); p++) {
        const local = `PPP-P${String(p).padStart(3, '0')}`;
        positions.push({ n: p, local, isAvailable: isAvailable(local) });
      }
      return { side: s.side, positions };
    });
    if (issuable) {
      out.tribunePhoto = [...issuable].filter((l) => l.startsWith('PPP-T')).sort()
        .map((local) => ({ local, label: local.replace('PPP-T', ''), isAvailable: isAvailable(local) }));
    }
  }
  return out;
}

/**
 * File a request: ticketRequests/{acr}__{matchId}, source 'hub'.
 * Mirrors what MEO's rules check for a media request, plus the preferred seat.
 */
async function fileRequest(client, matchId, { seatCode = '', notes = '' } = {}, now = Date.now()) {
  if (!connected()) throw new TicketError(503, 'MEO_OFFLINE', 'Match tickets are not available right now.');
  const { approval: A, reservations: R } = await libs();
  const settings = await readSettings();
  if (!settings.enabled) throw new TicketError(409, 'TICKETS_OFF', 'Match tickets are not open yet.');

  const acr = String(client.accreditationNumber || '').trim();
  const role = roleCode(client.category);
  const zone = zoneForRole(role);
  if (!zone) throw new TicketError(403, 'ZONE_NOT_ELIGIBLE', 'Your accreditation category does not include Media Tribune or pitch photo tickets.');
  const cleanNotes = String(notes || '').trim().slice(0, NOTES_MAX);
  const wanted = String(seatCode || '').trim().toUpperCase();

  const match = await readMatch(matchId);
  if (!match) throw new TicketError(404, 'MATCH_NOT_FOUND', 'That match is no longer listed.');
  if (A.matchClosedRoles(match).includes(role)) throw new TicketError(409, 'CATEGORY_CLOSED', `${role} tickets are closed for this match.`);
  const cfg = R.matchReservations(match, settings.reservations);
  if (match.status === 'closed' || !R.requestsOpen(match, zone, cfg, now)) {
    throw new TicketError(409, 'REQUESTS_CLOSED', `${ZONE_NAMES[zone]} requests for this match are closed. Ask at the Media Desk on matchday.`);
  }

  if (wanted) {
    const seat = A.parseSeatCode(wanted);
    if (!seat || seat.venueCode !== match.venueCode || seat.zone !== zone) {
      throw new TicketError(400, 'BAD_SEAT', 'Pick a seat from the map.');
    }
  }
  const issuable = await issuableFor(match.venueCode, settings);

  const reqRef = db().collection('ticketRequests').doc(R.ticketRequestId(acr, matchId));
  const doc = {
    clientId: acr,
    matchId,
    zone,
    source: 'hub',
    status: 'Pending',
    email: String(client.email || '').slice(0, 200),
    clientName: String(client.fullName || '').slice(0, 200),
    clientRole: role,
    agencyName: String(client.organization || '').slice(0, 200),
    seatCode: wanted,
    venueName: String(match.venueName || '').slice(0, 200),
    notes: cleanNotes,
    createdAt: new Date(now).toISOString(),
  };

  await db().runTransaction(async (tx) => {
    const existing = await tx.get(reqRef);
    if (existing.exists) {
      const st = (existing.data() || {}).status;
      throw new TicketError(409, 'ALREADY_REQUESTED', st === 'Declined'
        ? 'Your request for this match was declined. The Media Desk can help on matchday.'
        : 'You already have a request for this match.');
    }
    const held = await tx.get(db().collection('ticketClaims').where('matchId', '==', matchId).where('clientId', '==', acr));
    if (!held.empty) throw new TicketError(409, 'ALREADY_HOLDS_TICKET', 'You already hold a ticket for this match.');
    // The seat map and the other requests, read in the transaction: a free
    // seat for every Pending request in the zone, then the waiting list.
    const [shards, others] = await Promise.all([
      tx.get(db().collection('ticketMatches').doc(matchId).collection('seatMaps')),
      tx.get(db().collection('ticketRequests').where('matchId', '==', matchId)),
    ]);
    const seats = {};
    for (const d of shards.docs) Object.assign(seats, (d.data() || {}).seats || {});
    const free = A.freeSeats(match, seats, zone, issuable);
    const full = queueFull(free.length, pendingInZone(others.docs, zone, acr));
    if (wanted && !full) {
      const local = A.parseSeatCode(wanted).local;
      if (seats[local] || !A.seatIssuable(local, issuable)) {
        throw new TicketError(409, 'SEAT_TAKEN', `${wanted} is no longer free. Pick another seat, or ask for any available seat.`);
      }
    }
    if (full) {
      // No seat left for it: the waiting list. A seat picked on the map is
      // not kept — the approver allocates one if a seat frees up.
      doc.status = 'Waitlisted';
      doc.seatCode = '';
      doc.waitlistedAt = doc.createdAt;
      doc.waitlistedBy = 'auto';
    }
    tx.create(reqRef, doc);
  });
  return publicRequest(doc);
}

/** Withdraw a request nobody has decided yet. */
async function withdrawRequest(client, matchId) {
  if (!connected()) throw new TicketError(503, 'MEO_OFFLINE', 'Match tickets are not available right now.');
  const { reservations: R } = await libs();
  const ref = db().collection('ticketRequests').doc(R.ticketRequestId(client.accreditationNumber, matchId));
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new TicketError(404, 'NO_REQUEST', 'There is no request for this match.');
    const st = (snap.data() || {}).status;
    if (!OPEN.includes(st)) throw new TicketError(409, 'ALREADY_DECIDED', `Your request is already ${String(st).toLowerCase()} and can no longer be withdrawn.`);
    tx.delete(ref);
  });
}

/**
 * The waiting-list check for one QR request: Waitlisted when every free seat
 * in its zone was already requested by an earlier Pending request, otherwise
 * left Pending. Either way it is stamped queueCheckedAt, so it is checked once.
 * Returns the resulting status, or null when there was nothing to check.
 */
async function checkQrRequest(requestId, now = Date.now()) {
  if (!connected()) return null;
  const { approval: A } = await libs();
  const settings = await readSettings();
  if (!settings.enabled) return null;
  const ref = db().collection('ticketRequests').doc(requestId);
  const unchecked = (r) => !!r && r.source === 'qr' && r.status === 'Pending' && !r.queueCheckedAt;
  const first = await ref.get();
  const r0 = first.exists ? first.data() : null;
  if (!unchecked(r0)) return null;
  const match = await readMatch(r0.matchId);
  const issuable = match ? await issuableFor(match.venueCode, settings) : null;

  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const r = snap.exists ? snap.data() : null;
    if (!unchecked(r)) return null;
    const at = new Date(now).toISOString();
    if (!match || !ZONE_NAMES[r.zone]) {
      tx.update(ref, { queueCheckedAt: at });
      return 'Pending';
    }
    const [shards, others] = await Promise.all([
      tx.get(db().collection('ticketMatches').doc(r.matchId).collection('seatMaps')),
      tx.get(db().collection('ticketRequests').where('matchId', '==', r.matchId)),
    ]);
    const seats = {};
    for (const d of shards.docs) Object.assign(seats, (d.data() || {}).seats || {});
    const free = A.freeSeats(match, seats, r.zone, issuable);
    // Only requests filed before this one (ties by id), so two QR requests
    // that land together are ranked the way they arrived.
    const mine = String(r.createdAt || '');
    const earlier = others.docs.filter((d) => {
      if (d.id === requestId) return false;
      const o = d.data() || {};
      if (o.status !== 'Pending' || o.zone !== r.zone) return false;
      const t = String(o.createdAt || '');
      return t < mine || (t === mine && d.id < requestId);
    }).length;
    if (queueFull(free.length, earlier)) {
      tx.update(ref, { status: 'Waitlisted', waitlistedAt: at, waitlistedBy: 'auto', queueCheckedAt: at });
      return 'Waitlisted';
    }
    tx.update(ref, { queueCheckedAt: at });
    return 'Pending';
  });
}

let qrUnsub = null;
let qrChain = Promise.resolve();
/**
 * Watch the MEO queue for unchecked QR requests and check them one at a time,
 * oldest first. Started once by server.js; re-arms itself after an error.
 */
function watchQrRequests() {
  if (qrUnsub || !connected()) return;
  const q = db().collection('ticketRequests').where('source', '==', 'qr').where('status', '==', 'Pending');
  if (typeof q.onSnapshot !== 'function') return;
  qrUnsub = q.onSnapshot((snap) => {
    const fresh = snap.docChanges()
      .filter((c) => c.type === 'added' && !(c.doc.data() || {}).queueCheckedAt)
      .map((c) => ({ id: c.doc.id, at: String((c.doc.data() || {}).createdAt || '') }))
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    for (const { id } of fresh) {
      qrChain = qrChain.then(() => checkQrRequest(id))
        .then((st) => { if (st === 'Waitlisted') console.log(`[meo-tickets] QR request ${id} → waiting list`); })
        .catch((e) => console.error('[meo-tickets] QR waiting-list check:', e.message));
    }
  }, (err) => {
    console.error('[meo-tickets] QR watcher:', err.message);
    qrUnsub = null;
    const t = setTimeout(watchQrRequests, 60 * 1000);
    if (t.unref) t.unref();
  });
}

module.exports = {
  TicketError,
  checkQrRequest,
  watchQrRequests,
  connected,
  zoneForRole,
  listForClient,
  seatsForClient,
  fileRequest,
  withdrawRequest,
  tribuneBays,
  layoutFor,
  listFixtures,
  __resetFixturesCache: () => { fixturesCache = { at: 0, list: [] }; },
  __setDbForTests,
};
