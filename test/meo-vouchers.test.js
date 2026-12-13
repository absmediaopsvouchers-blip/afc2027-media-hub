'use strict';

// Meal vouchers shared with the MEO Desk Portal: channel switches, the shared
// paper/QR meal limit, and the hubVoucherLog mirror on the MEO client doc.
// Also the pure counting behind the My Hub Profile cards (meo-summary).

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeFirestore } = require('./helpers/fake-firestore');
const { meoSeed } = require('./helpers/meo-seed');
const meoDb = require('../src/meo-db');
const mv = require('../src/meo-vouchers');
const summary = require('../src/meo-summary');

function fresh(extra = {}, flags = null) {
  const seed = meoSeed();
  if (flags) seed['appSettings/theme'] = { ...seed['appSettings/theme'], moduleFlags: flags };
  const db = new FakeFirestore({ ...seed, ...extra });
  meoDb.__setDbForTests(db);
  mv.clearCache();
  return db;
}

async function client(db, acr) {
  const snap = await db.collection('clients').doc(acr).get();
  return snap.data();
}

test('both channels are on when no flag is set', async () => {
  fresh({}, { mediaTicketing: true });
  assert.deepEqual(await mv.channels(), { qr: true, paper: true });
});

test('voucherQr / voucherPaper switch each channel; Meal Vouchers off switches both', async () => {
  fresh({}, { voucherQr: false });
  assert.deepEqual(await mv.channels(), { qr: false, paper: true });
  fresh({}, { voucherPaper: false });
  assert.deepEqual(await mv.channels(), { qr: true, paper: false });
  fresh({}, { vouchers: false, voucherQr: true });
  assert.deepEqual(await mv.channels(), { qr: false, paper: false });
});

test('a paper voucher for the same date and meal is found at any venue', async () => {
  fresh({
    'clients/ACR-700102': {
      name: 'Second Photographer',
      voucherLog: [{ date: '2026-12-06', meal: 'Lunch', venue: '[MMC] Main Media Centre', at: 'x', by: 'desk' }],
    },
  });
  assert.ok(await mv.paperVoucherFor('ACR-700102', '2026-12-06', 'Lunch'));
  assert.equal(await mv.paperVoucherFor('ACR-700102', '2026-12-06', 'Dinner'), null);
  assert.equal(await mv.paperVoucherFor('ACR-700102', '2026-12-07', 'Lunch'), null);
  assert.equal(await mv.paperVoucherFor('ACR-NOBODY', '2026-12-06', 'Lunch'), null);
});

test('an issued QR voucher is mirrored once, then marked Redeemed', async () => {
  const db = fresh({ 'appSettings/theme': { activeStadiums: ['[MMC] Main Media Centre', '[KAS] King Abdullah Sports City'] } });
  const voucher = { id: 'V-1', accreditationNumber: 'ACR-700101', date: '2026-12-06', mealType: 'Lunch', issuedAt: '2026-12-06T09:00:00Z' };
  assert.equal(await mv.recordIssued(voucher, { code: 'MMC', name: 'Main Media Centre' }), true);
  await mv.recordIssued(voucher, { code: 'MMC', name: 'Main Media Centre' });
  let c = await client(db, 'ACR-700101');
  assert.equal(c.hubVoucherLog.length, 1, 'a repeat does not add a second entry');
  assert.deepEqual(
    { ...c.hubVoucherLog[0] },
    { voucherId: 'V-1', date: '2026-12-06', meal: 'Lunch', venue: '[MMC] Main Media Centre', at: '2026-12-06T09:00:00Z', status: 'Pending', redeemedAt: null, source: 'hub' },
  );
  assert.equal(c.name, 'Demo Photographer', 'the rest of the MEO profile is untouched');

  assert.equal(await mv.recordRedeemed({ ...voucher, redeemedAt: '2026-12-06T12:30:00Z' }), true);
  c = await client(db, 'ACR-700101');
  assert.equal(c.hubVoucherLog[0].status, 'Redeemed');
  assert.equal(c.hubVoucherLog[0].redeemedAt, '2026-12-06T12:30:00Z');
});

test('no MEO profile: nothing is written and nothing fails', async () => {
  const db = fresh();
  const voucher = { id: 'V-2', accreditationNumber: 'ACR-NOBODY', date: '2026-12-06', mealType: 'Meal', issuedAt: 'x' };
  await mv.recordIssued(voucher, { code: 'KAS', name: 'King Abdullah Sports City' });
  assert.equal(await mv.recordRedeemed(voucher), false);
  const snap = await db.collection('clients').doc('ACR-NOBODY').get();
  assert.equal(snap.exists, false);
});

test('Hub locations map onto MEO venue names by code, then name', () => {
  const theme = { activeStadiums: ['[MMC] Main Media Centre', '[KAS] King Abdullah Sports City', 'Media Café North'] };
  assert.equal(mv.meoVenueFor({ code: 'kas', name: 'Anything' }, theme), '[KAS] King Abdullah Sports City');
  assert.equal(mv.meoVenueFor({ code: '', name: 'Main Media Centre' }, theme), '[MMC] Main Media Centre');
  assert.equal(mv.meoVenueFor({ code: 'XYZ', name: 'Media Café North' }, theme), 'Media Café North');
  assert.equal(mv.meoVenueFor({ code: 'XYZ', name: 'Unknown Hall' }, theme), 'Unknown Hall');
});

test('meal summary: QR from the Hub log, paper counts as used', () => {
  const s = summary.summarizeMeals(
    [
      { voucherId: 'A', action: 'GENERATED' },
      { voucherId: 'A', action: 'REDEEMED' },
      { voucherId: 'B', action: 'GENERATED' },
      { voucherId: 'C', action: 'REDEEMED' },
    ],
    [{ meal: 'Lunch' }, { meal: 'Dinner' }, {}],
  );
  assert.deepEqual(s, { available: true, qrIssued: 3, qrRedeemed: 2, paper: 2, total: 5, used: 4 });
});

test('ticket and parking summaries count live requests by status', () => {
  const t = summary.summarizeTickets(
    [{ status: 'Approved' }, { status: 'Pending' }, { status: 'Waitlisted' }, { status: 'Rejected' }, { status: 'Withdrawn' }],
    [{}, {}],
  );
  assert.deepEqual(t, { available: true, requested: 4, approved: 1, pending: 2, declined: 1, collected: 2 });
  const p = summary.summarizeParking([{ status: 'Approved' }, { status: 'Collected' }, { status: 'Pending' }, { status: 'Rejected' }, { status: 'Cancelled' }]);
  assert.deepEqual(p, { available: true, requested: 4, approved: 2, collected: 1, pending: 1, declined: 1 });
});

// ---- Meal windows (2026-12-13) -------------------------------------------------

const T = (s) => new Date(`${s}+03:00`).getTime();
const MMC = { type: 'MMC', code: 'MMC', name: 'Main Media Centre' };
const PAF = { type: 'Stadium', code: 'PAF', name: 'Prince Abdullah Al Faisal' };

test('MMC windows: Lunch 12:00–15:00, Dinner 18:00–21:00 by default', async () => {
  fresh();
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T11:59') })).state, 'before');
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T12:00') })).open, true);
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T15:00') })).state, 'after');
  assert.equal((await mv.mealWindow(MMC, 'Dinner', { now: T('2026-12-20T20:59') })).open, true);
  const w = await mv.mealWindow(MMC, 'Dinner', { now: T('2026-12-20T13:00') });
  assert.match(w.message, /18:00/);
});

test('stadium window: 3 h before kick-off to full time; no match = closed', async () => {
  fresh({ 'ticketMatches/MX1': { date: '2026-12-20', kickoffTime: '20:00', venueCode: 'PAF' } });
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T16:59') })).state, 'before');
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T17:00') })).open, true);
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T21:59') })).open, true);
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T22:00') })).state, 'after');
  assert.equal((await mv.mealWindow({ ...PAF, code: 'KAS' }, 'Meal', { now: T('2026-12-20T18:00') })).state, 'noMatch');
});

test('admin times override the defaults, and windows can be switched off', async () => {
  fresh({ 'appSettings/theme': { mealWindows: { lunchFrom: '11:30', lunchTo: '14:00', stadiumBeforeH: 4 } },
    'ticketMatches/MX1': { date: '2026-12-20', kickoffTime: '20:00', venueCode: 'PAF' } });
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T11:30') })).open, true);
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T14:30') })).open, false);
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T16:00') })).open, true);
  fresh({ 'appSettings/theme': { mealWindows: { enabled: false } } });
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T03:00') })).open, true);
});

test('a voucher from an earlier day is outside its window', async () => {
  fresh();
  const w = await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-21T13:00'), date: '2026-12-20' });
  assert.equal(w.open, false);
  assert.equal(w.state, 'after');
});

test('no MEO link: no windows', async () => {
  meoDb.__setDbForTests(null);
  mv.clearCache();
  assert.equal((await mv.mealWindow(MMC, 'Lunch', { now: T('2026-12-20T03:00') })).open, true);
});

test('a match can open its stadium café earlier than the rule (KO−4)', async () => {
  fresh({ 'appSettings/theme': { mealWindows: { matchBeforeH: { MX1: 4 } } },
    'ticketMatches/MX1': { date: '2026-12-20', kickoffTime: '20:00', venueCode: 'PAF' },
    'ticketMatches/MX2': { date: '2026-12-20', kickoffTime: '20:00', venueCode: 'KAS' } });
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T16:00') })).open, true);
  assert.equal((await mv.mealWindow(PAF, 'Meal', { now: T('2026-12-20T15:59') })).open, false);
  assert.equal((await mv.mealWindow({ ...PAF, code: 'KAS' }, 'Meal', { now: T('2026-12-20T16:00') })).open, false);
});
