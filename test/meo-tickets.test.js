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
  assert.equal(byId.M02.requestsOpen, false, 'inside the 48 h deadline');
  assert.equal(byId.M03.closedForRole, true);
  assert.equal(byId.M03.requestsOpen, false);
  assert.deepEqual(r.matches.map((m) => m.id), ['M02', 'M01', 'M03'], 'soonest first');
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
  assert.ok(s.map && s.map.desks.length > 50, 'the stadium drawing');
  const seat = (local) => s.map.desks.flatMap((d) => d.seats).find((x) => x.local === local);
  assert.equal(seat('MT-D017-A').isAvailable, false); // someone holds it
  assert.equal(seat('MT-D017-B').isAvailable, false); // blocked
  assert.equal(seat('MT-D017-C').isAvailable, true);
  // No desk telemetry: no count of what is left, no reason a seat is out.
  assert.equal('freeCount' in s, false);
  assert.equal(JSON.stringify(s).includes('"state"'), false);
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
