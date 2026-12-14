'use strict';

/**
 * Match-ticket alerts in P1 → P4 order (src/ticket-alerts.js), driven with a
 * fixed clock against the file store and an in-memory MEO Firestore.
 *
 * What matters: P1 hears first and each later tier one gap after the one
 * before; nobody hears the same thing twice; and only browsers a client tied to
 * their own accreditation get anything.
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-talerts-')), 'data.json');

const store = require('../src/store/file-store');
const alerts = require('../src/ticket-alerts');
const { FakeFirestore } = require('./helpers/fake-firestore');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// Group A: KSA, JPN, QAT, IRN. Group B: KOR, AUS, UAE, IRQ.
const PRIORITY = {
  hostMa: 'KSA',
  groups: { A: ['KSA', 'JPN', 'QAT', 'IRN'], B: ['KOR', 'AUS', 'UAE', 'IRQ'] },
  extraMas: [],
};

const MATCH = {
  matchNumber: 1, teams: ['Saudi Arabia', 'Japan'], venueCode: 'KAS',
  venueName: '[KAS] King Abdullah Sports City', date: '2027-01-07', kickoffTime: '20:00', status: 'open',
};
const KICKOFF = Date.parse('2027-01-07T20:00:00+03:00');
const OPENS = KICKOFF - 48 * HOUR;

// One client per tier, plus a broadcaster (no MT/PPP zone).
const CLIENTS = [
  { accreditationNumber: 'ACR-P1', category: 'PRE', organization: 'Saudi Daily', email: 'p1@example.test' },
  { accreditationNumber: 'ACR-P2', category: 'PRE', organization: 'Doha News', email: 'p2@example.test' },
  // No outlet: the country on the MEO record decides.
  { accreditationNumber: 'ACR-P3', category: 'PHO', organization: 'Freelance', email: 'p3@example.test', rawMeoPayload: { country: 'Korea Republic' } },
  { accreditationNumber: 'ACR-P4', category: 'PRE', organization: 'Reuters', email: 'p4@example.test' },
  { accreditationNumber: 'ACR-RTV', category: 'RTV', organization: 'Saudi Daily', email: 'rtv@example.test' },
];
const ep = (acr) => `https://push.example.test/${acr}`;

function meo(extra = {}) {
  return new FakeFirestore({
    'appSettings/theme': {
      moduleFlags: { mediaTicketing: true },
      ticketReservations: { MT: true, PPP: true, cutoffHours: 48 },
      ticketPriority: PRIORITY,
    },
    'ticketMatches/M01': MATCH,
    'vappOutlets/o1': { name: 'Saudi Daily', country: 'KSA' },
    'vappOutlets/o2': { name: 'doha  news', country: 'QAT' },
    'vappOutlets/o3': { name: 'Reuters', country: 'GBR' },
    ...extra,
  });
}

function recorder() {
  const delivered = [];
  return {
    configured: true,
    delivered,
    async sendToSubscription(sub, payload) { delivered.push({ endpoint: sub.endpoint, payload }); return true; },
  };
}

const who = (push) => push.delivered.map((d) => d.endpoint.split('/').pop());

/** The alert settings for one test (each test also uses its own match id). */
async function resetLog(settings = {}) {
  await store.saveSettings({ ticketAlerts: { waveMinutes: 30, ...settings } });
  alerts.__resetForTests();
}

let logSeq = 0;
/** Each test gets its own match id, so the shared alert log never collides. */
function matchDb(extra = {}) {
  logSeq += 1;
  const id = `M${String(logSeq).padStart(2, '0')}`;
  const db = meo(extra);
  db.docs.delete('ticketMatches/M01');
  db.docs.set(`ticketMatches/${id}`, { ...MATCH, matchNumber: logSeq });
  return { db, id };
}

test.before(async () => {
  await store.init();
  for (const c of CLIENTS) {
    await store.upsertClientProfile(c);
    await store.savePushSubscription({ endpoint: ep(c.accreditationNumber), keys: { p256dh: 'k', auth: 'a' } });
    await store.linkPushSubscription(ep(c.accreditationNumber), c.accreditationNumber);
  }
  // A News-only browser: never gets ticket alerts.
  await store.savePushSubscription({ endpoint: ep('NEWS-ONLY'), keys: { p256dh: 'k', auth: 'a' } });
});

test('requests-open alerts go out P1, then P2, P3, P4 one gap apart, each once', async () => {
  await resetLog();
  const { db } = matchDb();
  const run = async (at) => { const push = recorder(); await alerts.sweepTicketAlerts({ store, push, db, now: at }); return who(push); };

  assert.deepEqual(await run(OPENS - MIN), [], 'nothing before the window opens');
  assert.deepEqual(await run(OPENS + MIN), ['ACR-P1']);
  assert.deepEqual(await run(OPENS + 2 * MIN), [], 'P1 is not told twice');
  assert.deepEqual(await run(OPENS + 31 * MIN), ['ACR-P2']);
  assert.deepEqual(await run(OPENS + 61 * MIN), ['ACR-P3']);
  assert.deepEqual(await run(OPENS + 91 * MIN), ['ACR-P4']);
  assert.deepEqual(await run(OPENS + 2 * HOUR), [], 'the broadcaster (no MT/PPP) is never alerted');
});

test('a backlog is still sent in tier order', async () => {
  await resetLog({ waveMinutes: 0 });
  const { db } = matchDb();
  const push = recorder();
  await alerts.sweepTicketAlerts({ store, push, db, now: OPENS + 5 * MIN });
  assert.deepEqual(who(push), ['ACR-P1', 'ACR-P2', 'ACR-P3', 'ACR-P4']);
  const p = push.delivered[2].payload;
  assert.match(p.title, /^Ticket requests open · M\d+ · Saudi Arabia vs Japan$/);
  assert.match(p.body, /pitch photo position/, 'a photographer is told about photo positions');
  assert.equal(p.data.deep_link_url, '/#me?section=tickets');
});

test('an old window does not wake anyone on the first run', async () => {
  await resetLog();
  const { db } = matchDb();
  const push = recorder();
  await alerts.sweepTicketAlerts({ store, push, db, now: OPENS + 8 * HOUR });
  assert.deepEqual(who(push), []);
});

test('decisions follow the same tier gaps, and a requester gets no "open" alert', async () => {
  await resetLog();
  const decided = OPENS + 3 * HOUR;
  const { db, id } = matchDb();
  db.docs.set(`ticketRequests/ACR-P2__${id}`, {
    matchId: id, clientId: 'ACR-P2', status: 'Approved', assignedSeat: 'KAS-MT-D061-B', reviewedAt: new Date(decided).toISOString(),
  });
  db.docs.set(`ticketRequests/ACR-P1__${id}`, {
    matchId: id, clientId: 'ACR-P1', status: 'Declined', declineReason: 'Capacity reached', reviewedAt: new Date(decided).toISOString(),
  });
  db.docs.set(`ticketRequests/ACR-P4__${id}`, { matchId: id, clientId: 'ACR-P4', status: 'Pending' });

  const run = async (at) => { const push = recorder(); await alerts.sweepTicketAlerts({ store, push, db, now: at }); return push; };

  // Window-open alerts: P1, P2 and P4 have requested, so only P3 is told.
  const opened = await run(OPENS + 2 * HOUR);
  assert.deepEqual(who(opened), ['ACR-P3']);

  const first = await run(decided + MIN);
  assert.deepEqual(who(first), ['ACR-P1']);
  assert.match(first.delivered[0].payload.title, /^Ticket request declined/);
  assert.match(first.delivered[0].payload.body, /Capacity reached/);

  const second = await run(decided + 31 * MIN);
  assert.deepEqual(who(second), ['ACR-P2']);
  assert.match(second.delivered[0].payload.title, /^Ticket approved/);
  assert.match(second.delivered[0].payload.body, /KAS-MT-D061-B/);

  assert.deepEqual(who(await run(decided + 2 * HOUR)), [], 'a pending request gets nothing');
});

test('switched off, decisions only, or MEO ticketing off: nothing extra is sent', async () => {
  await resetLog({ enabled: false });
  let { db } = matchDb();
  let push = recorder();
  await alerts.sweepTicketAlerts({ store, push, db, now: OPENS + MIN });
  assert.deepEqual(who(push), [], 'alerts switched off');

  await resetLog({ opening: false });
  ({ db } = matchDb());
  push = recorder();
  await alerts.sweepTicketAlerts({ store, push, db, now: OPENS + MIN });
  assert.deepEqual(who(push), [], 'requests-open alerts switched off');

  await resetLog();
  ({ db } = matchDb({ 'appSettings/theme': { moduleFlags: { mediaTicketing: false } } }));
  push = recorder();
  await alerts.sweepTicketAlerts({ store, push, db, now: OPENS + MIN });
  assert.deepEqual(who(push), [], 'media ticketing off in MEO');
});

test('untying a browser stops its alerts', async () => {
  await resetLog();
  const { db } = matchDb();
  await store.linkPushSubscription(ep('ACR-P1'), null);
  try {
    const push = recorder();
    await alerts.sweepTicketAlerts({ store, push, db, now: OPENS + MIN });
    assert.deepEqual(who(push), []);
  } finally {
    await store.linkPushSubscription(ep('ACR-P1'), 'ACR-P1');
  }
});

test('admin settings are validated', () => {
  assert.equal(alerts.sanitizeAlertSettings({ waveMinutes: 500 }).ok, false);
  assert.equal(alerts.sanitizeAlertSettings([]).ok, false);
  assert.deepEqual(alerts.sanitizeAlertSettings({ waveMinutes: 15, opening: false }).value,
    { enabled: true, opening: false, decisions: true, waveMinutes: 15 });
  assert.equal(alerts.alertSettings({}).waveMinutes, 30, 'default gap');
});

// The tier rules must be the MEO Desk Portal's, byte for byte.
const MEO_SOURCE = path.join(__dirname, '..', '..', 'MEO Desk Portal', 'src', 'lib', 'mediaPriority.js');
test('mediaPriority.mjs is an unchanged copy of the MEO original', { skip: !fs.existsSync(MEO_SOURCE) && 'MEO Desk Portal not checked out next to the Hub' }, () => {
  const lf = (s) => s.replace(/\r\n/g, '\n');
  const mirror = lf(fs.readFileSync(path.join(__dirname, '..', 'src', 'meo-seatmaps', 'mediaPriority.mjs'), 'utf8'));
  const body = mirror.split('\n').slice(2).join('\n');
  assert.equal(body, lf(fs.readFileSync(MEO_SOURCE, 'utf8')));
});
