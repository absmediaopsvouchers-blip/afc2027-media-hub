'use strict';

// Media Tickets from My Hub: requests filed into the MEO Desk Portal's queue.
// Runs against an in-memory Firestore seeded with MEO-shaped documents.

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeFirestore } = require('./helpers/fake-firestore');
const { meoSeed } = require('./helpers/meo-seed');
const tickets = require('../src/meo-tickets');

const press = { accreditationNumber: 'ACR-700101', email: 'demo@example.test', fullName: 'Demo Press', organization: 'Demo Agency', category: 'PRE' };
const nrh = { ...press, accreditationNumber: 'ACR-700103', category: 'NRH' };
const photo = { ...press, accreditationNumber: 'ACR-700102', category: 'PHO' };
const broadcaster = { ...press, accreditationNumber: 'ACR-700109', category: 'RTV' };

function fresh(extra = {}) {
  const db = new FakeFirestore({ ...meoSeed(), ...extra });
  tickets.__setDbForTests(db);
  return db;
}

async function rejects(promise, code) {
  await assert.rejects(promise, (e) => { assert.equal(e.code, code, e.message); return true; });
}

test('lists matches with the request window and category closures', async () => {
  fresh();
  const r = await tickets.listForClient(press);
  assert.equal(r.enabled, true);
  assert.equal(r.zone, 'MT');
  const byId = Object.fromEntries(r.matches.map((m) => [m.id, m]));
  assert.equal(byId.M01.requestsOpen, true);
  assert.equal(byId.M02.requestsOpen, false, 'more than 48 h before kick-off: not open yet');
  assert.equal(byId.M03.closedForRole, true);
  assert.equal(byId.M03.requestsOpen, false);
  assert.deepEqual(r.matches.map((m) => m.id), ['M01', 'M02', 'M03'], 'soonest first');
});

test('match cards: number, stage from the AFC schedule, phase and yes/no availability', async () => {
  fresh({
    // A Round of 16 match whose requests are switched off for now.
    'ticketMatches/M40': { ...meoSeed()['ticketMatches/M01'], matchNumber: 40, reservations: { MT: false, PPP: false } },
  });
  const byId = Object.fromEntries((await tickets.listForClient(press)).matches.map((m) => [m.id, m]));
  assert.equal(byId.M01.matchNumber, 1);
  assert.equal(byId.M01.stage, 'Group A');
  assert.equal(byId.M01.phase, 'open');
  assert.deepEqual(byId.M01.availability, { tribune: true, waitlist: false });
  assert.equal(byId.M02.phase, 'soon', 'opens 48 h before kick-off');
  assert.ok(byId.M02.opensAt && Date.parse(byId.M02.opensAt) === Date.parse(byId.M02.kickoffAt) - 48 * 3600 * 1000, 'opensAt is kick-off minus 48 h');
  assert.equal(byId.M01.closesAt && Date.parse(byId.M01.closesAt), Date.parse(byId.M01.kickoffAt), 'requests close at kick-off');
  assert.equal(byId.M03.phase, 'closed', 'PRE closed for this match');
  assert.equal(byId.M40.stage, 'Round of 16');
  assert.equal(byId.M40.phase, 'soon', 'switched off, kick-off still ahead');
  assert.equal(byId.M40.availability, null, 'no availability for a match that cannot be picked');
});

test('match cards: PHO sees pitch and tribune photo separately, tribune full on its own', async () => {
  fresh();
  const seats = await tickets.seatsForClient(photo, 'M01');
  const tribune = seats.tribunePhoto.map((p) => p.local);
  assert.ok(tribune.length > 0, 'KAS has photo seats on the tribune');
  let m = (await tickets.listForClient(photo)).matches.find((x) => x.id === 'M01');
  assert.deepEqual(m.availability, { pitch: true, tribunePhoto: true, waitlist: false });

  // Every tribune photo seat taken: the tribune is full, the pitch still open.
  fresh({ 'ticketMatches/M01/seatMaps/PPP-01': { seats: Object.fromEntries([['PPP-P003', 'A'], ...tribune.map((l) => [l, 'A'])]) } });
  m = (await tickets.listForClient(photo)).matches.find((x) => x.id === 'M01');
  assert.deepEqual(m.availability, { pitch: true, tribunePhoto: false, waitlist: false });
  assert.equal(m.phase, 'open');
  const after = await tickets.seatsForClient(photo, 'M01');
  assert.ok(after.tribunePhoto.every((p) => p.isAvailable === false));
});

test('switched off in MEO: no matches, nothing to file', async () => {
  fresh({ 'appSettings/theme': { moduleFlags: { mediaTicketing: false } } });
  const r = await tickets.listForClient(press);
  assert.equal(r.enabled, false);
  assert.equal(r.matches.length, 0);
  await rejects(tickets.fileRequest(press, 'M01'), 'TICKETS_OFF');
});

test('MT seat map: the KAS drawing, taken and blocked seats both just unavailable', async () => {
  fresh();
  const s = await tickets.seatsForClient(press, 'M01');
  assert.equal(s.zone, 'MT');
  const desks = s.map.bays.flatMap((b) => b.rows.flat());
  assert.equal(desks.length, 112, 'every desk of the KAS drawing, TV desks included');
  const seat = (local) => desks.flatMap((d) => d.seats).find((x) => x.local === local);
  assert.deepEqual(Object.keys(seat('MT-D017-A')).sort(), ['isAvailable', 'letter', 'local']);
  assert.equal(seat('MT-D017-A').isAvailable, false); // someone holds it
  assert.equal(seat('MT-D017-B').isAvailable, false); // blocked
  assert.equal(seat('MT-D017-C').isAvailable, true);
  // No desk telemetry: no count of what is left, no reason a seat is out.
  assert.equal('freeCount' in s, false);
  assert.equal(JSON.stringify(s).includes('"state"'), false);
});

test('MT map: KAS splits into four bays at the stair aisles, rows from the field out', async () => {
  fresh();
  const s = await tickets.seatsForClient(press, 'M01');
  const bays = s.map.bays;
  assert.deepEqual(bays.map((b) => b.name), ['Left Bay', 'Center-Left', 'Center-Right', 'Right Bay']);
  const rows = (b) => b.rows.map((r) => r.map((d) => d.n));
  // Each row reads left to right as the desks sit in the stand.
  assert.deepEqual(rows(bays[0]).slice(0, 2), [[62, 61, 60, 59], [70, 69, 68, 67, 66]]);
  assert.deepEqual(rows(bays[1])[0], [58, 57]);
  assert.deepEqual(rows(bays[2])[1], [14, 13, 12]);
  assert.deepEqual(rows(bays[3])[0], [4, 3, 2, 1]);
  // TV desks are on the map but never bookable.
  const tv = bays[1].rows.flat().find((d) => d.n === 73);
  assert.ok(tv.seats.every((x) => x.isAvailable === false));
  // Desk positions are relative to their bay.
  for (const b of bays) for (const d of b.rows.flat()) assert.ok(d.x >= 0 && d.x + d.w <= b.width + 1, `desk ${d.n} inside ${b.name}`);
});

test('MT map: PAF splits where the tribune turns, rows as MEO draws them', async () => {
  const layout = await tickets.layoutFor('PAF');
  const { bays } = tickets.tribuneBays(layout.desks.map((d) => ({ n: d.n, cx: d.cx, cy: d.cy, w: d.w, rot: d.rot, seats: [] })));
  const rows = bays.map((b) => b.rows.map((r) => r.map((d) => d.n)));
  assert.deepEqual(rows, [
    [[78, 77, 76, 75], [82, 81, 80, 79], [86, 85, 84, 83], [90, 89, 88, 87]],
    [[44, 43, 42], [50, 49, 48], [56, 55, 54], [62, 61, 60], [68, 67, 66], [74, 73, 72]],
    [[41, 40, 39], [47, 46, 45], [53, 52, 51], [59, 58, 57], [65, 64, 63], [71, 70, 69]],
    [[16, 15], [18, 17], [20, 19], [26, 25, 24], [32, 31, 30], [38, 37, 36]],
    [[14, 13], [23, 22, 21], [29, 28, 27], [35, 34, 33]],
    [[3, 2, 1], [6, 5, 4], [9, 8, 7], [12, 11, 10]],
  ]);
  for (const b of bays) for (const d of b.rows.flat()) assert.ok(d.x >= 0 && d.x + d.w <= b.width + 1, `desk ${d.n} inside ${b.name}`);
});

test('PPP seat map: the pitch positions by side', async () => {
  fresh();
  const s = await tickets.seatsForClient(photo, 'M01');
  assert.equal(s.zone, 'PPP');
  const all = s.pitch.flatMap((g) => g.positions);
  assert.equal(all.length, 120);
  assert.equal(all.find((p) => p.n === 3).isAvailable, false);
  assert.equal(all.find((p) => p.n === 4).isAvailable, true);
});

test('a broadcaster has no MT/PPP zone', async () => {
  fresh();
  await rejects(tickets.seatsForClient(broadcaster, 'M01'), 'ZONE_NOT_ELIGIBLE');
  await rejects(tickets.fileRequest(broadcaster, 'M01'), 'ZONE_NOT_ELIGIBLE');
});

test('files a hub request with a preferred seat, in the shape MEO reads', async () => {
  const db = fresh();
  const r = await tickets.fileRequest(press, 'M01', { seatCode: 'kas-mt-d017-c', notes: ' near the front ' });
  assert.equal(r.status, 'Pending');
  const doc = (await db.collection('ticketRequests').doc('ACR-700101__M01').get()).data();
  assert.equal(doc.source, 'hub');
  assert.equal(doc.clientId, 'ACR-700101');
  assert.equal(doc.zone, 'MT');
  assert.equal(doc.seatCode, 'KAS-MT-D017-C');
  assert.equal(doc.clientRole, 'PRE');
  assert.equal(doc.notes, 'near the front');
  assert.equal(doc.status, 'Pending');
  // One request per match.
  await rejects(tickets.fileRequest(press, 'M01'), 'ALREADY_REQUESTED');
  const list = await tickets.listForClient(press);
  assert.equal(list.matches.find((m) => m.id === 'M01').request.seatCode, 'KAS-MT-D017-C');
});

test('a request without a seat is fine ("any seat")', async () => {
  const db = fresh();
  await tickets.fileRequest(nrh, 'M01');
  assert.equal((await db.doc('ticketRequests/ACR-700103__M01').get()).data().seatCode, '');
});

test('refuses taken, blocked, foreign and wrong-zone seats', async () => {
  fresh();
  await rejects(tickets.fileRequest(press, 'M01', { seatCode: 'KAS-MT-D017-A' }), 'SEAT_TAKEN');
  await rejects(tickets.fileRequest(press, 'M01', { seatCode: 'KAS-MT-D017-B' }), 'SEAT_TAKEN');
  await rejects(tickets.fileRequest(press, 'M01', { seatCode: 'PAF-MT-D001-A' }), 'BAD_SEAT');
  await rejects(tickets.fileRequest(press, 'M01', { seatCode: 'KAS-PPP-P004' }), 'BAD_SEAT');
  await rejects(tickets.fileRequest(photo, 'M01', { seatCode: 'KAS-PPP-P003' }), 'SEAT_TAKEN');
});

test('refuses after the deadline and for a closed category', async () => {
  fresh();
  await rejects(tickets.fileRequest(press, 'M02'), 'REQUESTS_CLOSED');
  await rejects(tickets.fileRequest(press, 'M03'), 'CATEGORY_CLOSED');
  await rejects(tickets.fileRequest(press, 'NOPE'), 'MATCH_NOT_FOUND');
});

test('refuses when the client already holds a ticket for the match', async () => {
  fresh({ 'ticketClaims/M01::KAS-MT-D020-A': { matchId: 'M01', seatCode: 'KAS-MT-D020-A', zone: 'MT', clientId: 'ACR-700101', status: 'Approved' } });
  await rejects(tickets.fileRequest(press, 'M01'), 'ALREADY_HOLDS_TICKET');
  const list = await tickets.listForClient(press);
  assert.deepEqual(list.matches.find((m) => m.id === 'M01').ticket, { seatCode: 'KAS-MT-D020-A', zone: 'MT' });
});

test('withdraws an undecided request, never a decided one', async () => {
  const db = fresh();
  await tickets.fileRequest(press, 'M01');
  await tickets.withdrawRequest(press, 'M01');
  assert.equal((await db.doc('ticketRequests/ACR-700101__M01').get()).exists, false);
  await rejects(tickets.withdrawRequest(press, 'M01'), 'NO_REQUEST');

  await db.doc('ticketRequests/ACR-700101__M01').set({ clientId: 'ACR-700101', matchId: 'M01', zone: 'MT', status: 'Approved', assignedSeat: 'KAS-MT-D021-A', internalNote: 'staff only' });
  await rejects(tickets.withdrawRequest(press, 'M01'), 'ALREADY_DECIDED');
  const mine = (await tickets.listForClient(press)).matches.find((m) => m.id === 'M01').request;
  assert.equal(mine.assignedSeat, 'KAS-MT-D021-A');
  assert.equal(mine.internalNote, undefined, 'staff-only fields stay on the server');
});

test('not connected: an empty, honest answer', async () => {
  tickets.__setDbForTests(null);
  const r = await tickets.listForClient(press);
  assert.equal(r.connected, false);
});

// ---- the waiting list --------------------------------------------------------

// A small stadium with no drawing: one desk, three MT seats, one taken.
function smallMatch() {
  const tomorrow = new Date(Date.now() + 27 * 3600 * 1000).toISOString().slice(0, 10);
  return {
    'ticketMatches/M09': { teams: ['Qatar', 'Iran'], venueCode: 'TST', venueName: '[TST] Test Stadium', date: tomorrow, kickoffTime: '20:00', capacity: { MT: 3, PPP: 0 }, status: 'open' },
    'ticketMatches/M09/seatMaps/MT-01': { seats: { 'MT-D001-A': 'A' } },
  };
}
const asker = (n) => ({ ...press, accreditationNumber: `ACR-80000${n}` });

test('waiting list: once every free seat is requested, new requests are Waitlisted', async () => {
  const db = fresh(smallMatch());
  // Two free seats: the first two requests are Pending.
  assert.equal((await tickets.fileRequest(asker(1), 'M09')).status, 'Pending');
  let card = (await tickets.listForClient(asker(2))).matches.find((m) => m.id === 'M09');
  assert.deepEqual(card.availability, { tribune: true, waitlist: false });
  assert.equal((await tickets.fileRequest(asker(2), 'M09', { seatCode: 'TST-MT-D001-C' })).status, 'Pending');
  // Now both free seats are spoken for.
  card = (await tickets.listForClient(asker(3))).matches.find((m) => m.id === 'M09');
  assert.deepEqual(card.availability, { tribune: false, waitlist: true });
  const third = await tickets.fileRequest(asker(3), 'M09', { seatCode: 'TST-MT-D001-B' });
  assert.equal(third.status, 'Waitlisted');
  assert.equal(third.seatCode, '', 'the approver allocates a seat if one frees up');
  const doc = (await db.doc('ticketRequests/ACR-800003__M09').get()).data();
  assert.equal(doc.status, 'Waitlisted');
  assert.equal(doc.waitlistedBy, 'auto');
  // Waitlisted requests do not hold a place: the fourth joins the list too.
  assert.equal((await tickets.fileRequest(asker(4), 'M09')).status, 'Waitlisted');
  // A withdrawn Pending request frees its place for the next request.
  await tickets.withdrawRequest(asker(1), 'M09');
  assert.equal((await tickets.fileRequest(asker(5), 'M09')).status, 'Pending');
});

test('waiting list: Pending requests of the other zone do not count', async () => {
  fresh({ ...smallMatch(), 'ticketRequests/ACR-1__M09': { clientId: 'ACR-1', matchId: 'M09', zone: 'PPP', status: 'Pending' }, 'ticketRequests/ACR-2__M09': { clientId: 'ACR-2', matchId: 'M09', zone: 'PPP', status: 'Pending' } });
  assert.equal((await tickets.fileRequest(asker(1), 'M09')).status, 'Pending');
});

test('QR page requests: checked once, in the order they arrived', async () => {
  const qr = (n, at) => ({ clientId: `ACR-90000${n}`, matchId: 'M09', zone: 'MT', source: 'qr', status: 'Pending', email: 'x@example.test', createdAt: at });
  const db = fresh({
    ...smallMatch(),
    // Two free seats. One Hub request already waits; two QR requests land.
    'ticketRequests/ACR-1__M09': { clientId: 'ACR-1', matchId: 'M09', zone: 'MT', source: 'hub', status: 'Pending', createdAt: '2026-12-15T08:00:00.000Z' },
    'ticketRequests/ACR-900002__M09': qr(2, '2026-12-15T08:00:02.000Z'),
    'ticketRequests/ACR-900001__M09': qr(1, '2026-12-15T08:00:01.000Z'),
  });
  // Checked in either order, the earlier one keeps the last free place.
  assert.equal(await tickets.checkQrRequest('ACR-900002__M09'), 'Waitlisted');
  assert.equal(await tickets.checkQrRequest('ACR-900001__M09'), 'Pending');
  const late = (await db.doc('ticketRequests/ACR-900002__M09').get()).data();
  assert.equal(late.waitlistedBy, 'auto');
  assert.ok(late.queueCheckedAt);
  assert.ok((await db.doc('ticketRequests/ACR-900001__M09').get()).data().queueCheckedAt);
  // Once checked, never again; other sources are not touched.
  assert.equal(await tickets.checkQrRequest('ACR-900001__M09'), null);
  assert.equal(await tickets.checkQrRequest('ACR-1__M09'), null);
});
