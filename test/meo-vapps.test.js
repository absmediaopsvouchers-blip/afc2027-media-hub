'use strict';

// Stadium parking from My Hub: requests filed into the MEO Desk Portal's own
// vappRequests queue, decided in the Central Dashboard or the portal.
// Runs against an in-memory Firestore seeded with MEO-shaped documents.

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeFirestore } = require('./helpers/fake-firestore');
const { meoSeed } = require('./helpers/meo-seed');
const meoDb = require('../src/meo-db');
const vapps = require('../src/meo-vapps');

const NOW = Date.now();
const press = {
  accreditationNumber: 'ACR-700103', email: 'demo.press@example.test', fullName: 'Demo Press',
  organization: 'Example Picture Agency', category: 'PRE',
  rawMeoPayload: { phone: '+966 50 000 0103', country: 'Saudi Arabia' },
};
const photo = { ...press, accreditationNumber: 'ACR-700101', category: 'PHOTO' };
const broadcaster = { ...press, accreditationNumber: 'ACR-700109', category: 'RTV' };

// Parking goes with the match ticket for the same match, so by default both
// demo clients have a ticket request in for P01.
const TICKETS = {
  'ticketRequests/ACR-700103__P01': { clientId: 'ACR-700103', matchId: 'P01', zone: 'MT', status: 'Pending' },
  'ticketRequests/ACR-700101__P01': { clientId: 'ACR-700101', matchId: 'P01', zone: 'PPP', status: 'Pending' },
};

function fresh(extra = {}, { tickets = true } = {}) {
  const db = new FakeFirestore({ ...meoSeed(NOW), ...(tickets ? TICKETS : {}), ...extra });
  meoDb.__setDbForTests(db);
  return db;
}

async function rejects(promise, code) {
  await assert.rejects(promise, (e) => { assert.equal(e.code, code, e.message); return true; });
}

test('lists the matches with their windows, soonest first, closed ones hidden', async () => {
  fresh();
  const r = await vapps.listForClient(press, NOW);
  assert.equal(r.connected, true);
  assert.equal(r.enabled, true);
  assert.equal(r.eligible, true);
  assert.equal(r.phone, '+966 50 000 0103', 'the MEO phone prefills the form');
  assert.deepEqual(r.fields, { phone: 'required', plate: 'optional' });
  assert.deepEqual(r.matches.map((m) => [m.id, m.window.state]), [['P01', 'open'], ['P02', 'upcoming']]);
  assert.equal(r.matches[0].label, 'Saudi Arabia v Japan');
});

test('a closed match stays on the list while it carries the client\'s request', async () => {
  fresh({ 'vappRequests/ACR-700103__P03': { clientId: 'ACR-700103', matchId: 'P03', status: 'Approved', decisionNote: 'Gate 4' } });
  const r = await vapps.listForClient(press, NOW);
  const p03 = r.matches.find((m) => m.id === 'P03');
  assert.equal(p03.window.state, 'closed');
  assert.equal(p03.request.status, 'Approved');
  assert.equal(p03.request.decisionNote, 'Gate 4');
});

test('a match window of its own beats the default hours', async () => {
  const opensAt = new Date(NOW - 3600e3);
  const closesAt = new Date(NOW + 3600e3);
  fresh({ 'publicMatchWindows/P02': { opensAt, closesAt } });
  const r = await vapps.listForClient(press, NOW);
  assert.equal(r.matches.find((m) => m.id === 'P02').window.state, 'open');
});

test('files the request MEO reads, in the portal\'s shape, with source hub', async () => {
  const db = fresh();
  const out = await vapps.fileRequest(press, 'P01', { plateNumber: ' ab 123 ' }, NOW);
  assert.equal(out.status, 'Pending');
  const doc = (await db.doc('vappRequests/ACR-700103__P01').get()).data();
  assert.equal(doc.clientId, 'ACR-700103');
  assert.equal(doc.matchLabel, 'Saudi Arabia v Japan');
  assert.equal(doc.venue, 'KAS');
  assert.equal(doc.mediaRole, 'PRE');
  assert.equal(doc.phone, '+966 50 000 0103', 'the MEO phone when none is typed');
  assert.equal(doc.plateNumber, 'AB 123');
  assert.equal(doc.country, 'Saudi Arabia');
  assert.equal(doc.status, 'Pending');
  assert.equal(doc.source, 'hub');
  assert.deepEqual(doc.linkedTicket, { zone: 'MT', status: 'pending', requestId: 'ACR-700103__P01' }, 'the approver sees the ticket it depends on');
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'ALREADY_REQUESTED');
});

test('parking goes with the match ticket: none or declined is refused', async () => {
  fresh({}, { tickets: false });
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'NEEDS_TICKET');
  await rejects(vapps.fileRequest(photo, 'P01', {}, NOW), 'NEEDS_TICKET');
  const list = await vapps.listForClient(press, NOW);
  assert.equal(list.ticketZone, 'MT');
  assert.deepEqual(list.matches.find((m) => m.id === 'P01').ticket, { zone: 'MT', zoneName: 'Media Tribune', status: 'none' });

  fresh({ 'ticketRequests/ACR-700103__P01': { clientId: 'ACR-700103', matchId: 'P01', zone: 'MT', status: 'Declined' } }, { tickets: false });
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'TICKET_DECLINED');
});

test('an approved request or a held ticket counts; a released one does not', async () => {
  const db = fresh({ 'ticketRequests/ACR-700103__P01': { clientId: 'ACR-700103', matchId: 'P01', zone: 'MT', status: 'Approved' } }, { tickets: false });
  await vapps.fileRequest(press, 'P01', {}, NOW);
  assert.equal((await db.doc('vappRequests/ACR-700103__P01').get()).data().linkedTicket.status, 'approved');

  fresh({ 'ticketClaims/P01::KAS-PPP-P001': { clientId: 'ACR-700101', matchId: 'P01', zone: 'PPP', seatCode: 'KAS-PPP-P001', status: 'Approved' } }, { tickets: false });
  const r = await vapps.listForClient(photo, NOW);
  assert.deepEqual(r.matches.find((m) => m.id === 'P01').ticket, { zone: 'PPP', zoneName: 'pitch photo position', status: 'approved' });
  await vapps.fileRequest(photo, 'P01', {}, NOW);

  fresh({ 'ticketClaims/P01::KAS-MT-D001-A': { clientId: 'ACR-700103', matchId: 'P01', zone: 'MT', status: 'Released' } }, { tickets: false });
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'NEEDS_TICKET');
});

test('quiet withdraw (with the ticket) never throws', async () => {
  const db = fresh();
  assert.equal(await vapps.withdrawRequest(press, 'P01', { quiet: true }), false);
  await vapps.fileRequest(press, 'P01', {}, NOW);
  assert.equal(await vapps.withdrawRequest(press, 'P01', { quiet: true }), true);
  await db.doc('vappRequests/ACR-700103__P01').set({ clientId: 'ACR-700103', matchId: 'P01', status: 'Approved' });
  assert.equal(await vapps.withdrawRequest(press, 'P01', { quiet: true }), false);
});

test('photographers are eligible; rights holders are not', async () => {
  fresh();
  await vapps.fileRequest(photo, 'P01', {}, NOW);
  await rejects(vapps.fileRequest(broadcaster, 'P01', {}, NOW), 'NOT_ELIGIBLE');
  assert.equal((await vapps.listForClient(broadcaster, NOW)).eligible, false);
});

test('refuses outside the window and for unknown matches', async () => {
  fresh();
  await rejects(vapps.fileRequest(press, 'P02', {}, NOW), 'NOT_OPEN_YET');
  await rejects(vapps.fileRequest(press, 'P03', {}, NOW), 'REQUESTS_CLOSED');
  await rejects(vapps.fileRequest(press, 'NOPE', {}, NOW), 'MATCH_NOT_FOUND');
});

test('switched off in MEO: nothing to file', async () => {
  fresh({ 'appSettings/theme': { moduleFlags: { mediaRequests: true, vappIndividual: false } } });
  assert.equal((await vapps.listForClient(press, NOW)).enabled, false);
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'VAPP_OFF');
});

test('refuses when the client already holds a permit for the match', async () => {
  fresh({ 'vapps/V1': { clientId: 'ACR-700103', permitRef: 'VAPP-0042', matchRefs: ['Saudi Arabia v Japan'], status: 'Issued', venue: 'KAS' } });
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'ALREADY_HOLDS_PERMIT');
  const r = await vapps.listForClient(press, NOW);
  assert.deepEqual(r.permits.map((p) => p.permitRef), ['VAPP-0042']);
});

test('a returned or cancelled permit does not count', async () => {
  fresh({ 'vapps/V1': { clientId: 'ACR-700103', permitRef: 'VAPP-0042', matchRefs: ['Saudi Arabia v Japan'], status: 'Cancelled' } });
  await vapps.fileRequest(press, 'P01', {}, NOW);
  assert.equal((await vapps.listForClient(press, NOW)).permits.length, 0);
});

test('field modes: required plate and phone are enforced, hidden ones dropped', async () => {
  fresh({ 'appSettings/publicPage': { fields: { vapp: { phone: 'required', plate: 'required' } } } });
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'PLATE_REQUIRED');
  const noPhone = { ...press, rawMeoPayload: {} };
  await rejects(vapps.fileRequest(noPhone, 'P01', { plateNumber: 'X1' }, NOW), 'PHONE_REQUIRED');

  const db = fresh({ 'appSettings/publicPage': { fields: { vapp: { phone: 'hidden', plate: 'hidden' } } } });
  await vapps.fileRequest(press, 'P01', { phone: '123', plateNumber: 'X1' }, NOW);
  const doc = (await db.doc('vappRequests/ACR-700103__P01').get()).data();
  assert.equal(doc.phone, '');
  assert.equal('plateNumber' in doc, false);
});

test('withdraws an undecided request, never a decided or someone else\'s one', async () => {
  const db = fresh();
  await vapps.fileRequest(press, 'P01', {}, NOW);
  await vapps.withdrawRequest(press, 'P01');
  assert.equal((await db.doc('vappRequests/ACR-700103__P01').get()).exists, false);
  await rejects(vapps.withdrawRequest(press, 'P01'), 'NO_REQUEST');

  await db.doc('vappRequests/ACR-700103__P01').set({ clientId: 'ACR-700103', matchId: 'P01', status: 'Approved', decidedBy: 'afc@x' });
  await rejects(vapps.withdrawRequest(press, 'P01'), 'ALREADY_DECIDED');
  const mine = (await vapps.listForClient(press, NOW)).matches.find((m) => m.id === 'P01').request;
  assert.equal(mine.decidedBy, undefined, 'staff-only fields stay on the server');
});

test('a pending request shows no decision note yet', async () => {
  fresh({ 'vappRequests/ACR-700103__P01': { clientId: 'ACR-700103', matchId: 'P01', status: 'Pending', decisionNote: 'draft' } });
  const r = await vapps.listForClient(press, NOW);
  assert.equal(r.matches.find((m) => m.id === 'P01').request.decisionNote, '');
});

test('not connected: an empty, honest answer', async () => {
  meoDb.__setDbForTests(null);
  const r = await vapps.listForClient(press, NOW);
  assert.equal(r.connected, false);
  await rejects(vapps.fileRequest(press, 'P01', {}, NOW), 'MEO_OFFLINE');
});
