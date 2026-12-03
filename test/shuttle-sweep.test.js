'use strict';

/**
 * The shuttle departure sweeper. server.js runs it once a minute; here it is
 * driven directly with a fixed clock, so the behaviour that matters can be
 * checked without waiting on a timer.
 *
 * What matters is that it never alerts twice for the same departure. A
 * journalist who gets the same "your bus is leaving" push every minute for
 * twenty minutes will turn notifications off, and then miss the one that
 * counted. So each subscription is marked the moment it has been pushed —
 * whether or not the push service accepted it.
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

// Must be set before file-store is required: it resolves DATA_FILE at load time.
process.env.DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-shuttle-')),
  'data.json'
);

const store = require('../src/store/file-store');
const { sweepShuttleDepartures } = require('../src/shuttle');

const EP1 = 'https://push.example.test/aaa';
const EP2 = 'https://push.example.test/bbb';
const DATE = '2027-01-11';

/** A push sender that records what it was asked to deliver. */
function recorder(accept = true) {
  const delivered = [];
  return {
    configured: true,
    delivered,
    async sendToSubscription(sub, payload) {
      delivered.push({ endpoint: sub && sub.endpoint, payload });
      return accept;
    },
  };
}

let ROUTE;

test.before(async () => {
  await store.init();
  await store.savePushSubscription({ endpoint: EP1, keys: { p256dh: 'k1', auth: 'a1' } });
  await store.savePushSubscription({ endpoint: EP2, keys: { p256dh: 'k2', auth: 'a2' } });
  const route = await store.createTransport({
    id: 'TR-SWEEP', route: 'MMC ⇄ Stadium 1', type: 'Stadium', from: 'MMC', to: 'Stadium 1',
    frequency: '', firstDeparture: '', lastDeparture: '', duration: '', notes: '', translations: {},
    departures: [{ id: 'DEP-0830', time: '08:30' }, { id: 'DEP-0900', time: '09:00' }],
  });
  ROUTE = route.id;
});

/** Fresh tracking for one departure, with its own lead time. */
async function track(endpoint, departureId, departureTime, leadMinutes) {
  return store.upsertDepartureSubscription({
    pushEndpoint: endpoint, date: DATE, routeId: ROUTE, departureId, departureTime, leadMinutes,
  });
}

test('an alert fires once inside the lead window, and never again', async () => {
  const sub = await track(EP1, 'DEP-0830', '08:30', 15);
  const push = recorder();

  const first = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:20' });
  assert.deepEqual([first.total, first.sent, first.failed], [1, 1, 0]);
  assert.equal(push.delivered.length, 1);
  assert.equal(push.delivered[0].endpoint, EP1);

  // The body has to name the route and the time, because that is all the
  // journalist sees on a lock screen.
  assert.equal(push.delivered[0].payload.title, 'Shuttle at 08:30');
  assert.match(push.delivered[0].payload.body, /MMC ⇄ Stadium 1 departs at 08:30 from MMC/);
  assert.equal(push.delivered[0].payload.data.departure_id, 'DEP-0830');
  assert.equal(push.delivered[0].payload.data.deep_link_url, '/#transport');

  // A minute later, and every minute after, nothing more.
  const again = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:21' });
  assert.deepEqual([again.total, again.sent], [0, 0]);
  assert.equal(push.delivered.length, 1, 'still exactly one alert');

  const marked = (await store.listDepartureSubscriptionsByEndpoint(EP1, DATE)).find((r) => r.id === sub.id);
  assert.ok(marked.notifiedLeadAt, 'the send is recorded on the subscription');
  await store.deleteDepartureSubscription(sub.id, EP1);
});

test('a departure outside its own lead window is left alone', async () => {
  const sub = await track(EP1, 'DEP-0900', '09:00', 10);
  const push = recorder();

  // 20 minutes out, with a 10-minute lead: not yet.
  assert.equal((await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:40' })).total, 0);
  // Already gone: an alert now would only confuse.
  assert.equal((await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '09:05' })).total, 0);
  // Inside the window.
  assert.equal((await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:55' })).total, 1);
  assert.equal(push.delivered.length, 1);
  await store.deleteDepartureSubscription(sub.id, EP1);
});

test('two journalists on one departure are judged by their own lead times', async () => {
  const early = await track(EP1, 'DEP-0830', '08:30', 30);
  const late = await track(EP2, 'DEP-0830', '08:30', 5);
  const push = recorder();

  const first = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:10' });
  assert.equal(first.total, 1, 'only the 30-minute lead is due at 08:10');
  assert.equal(push.delivered[0].endpoint, EP1);

  const second = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:27' });
  assert.equal(second.total, 1, 'the 5-minute lead comes due at 08:27');
  assert.equal(push.delivered[1].endpoint, EP2);

  assert.equal((await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:28' })).total, 0);
  await store.deleteDepartureSubscription(early.id, EP1);
  await store.deleteDepartureSubscription(late.id, EP2);
});

test('a refused push is still marked, so it is not retried every minute', async () => {
  const sub = await track(EP1, 'DEP-0830', '08:30', 15);
  const push = recorder(false);

  const r = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:20' });
  assert.deepEqual([r.total, r.sent, r.failed], [1, 0, 1]);

  const retry = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:21' });
  assert.equal(retry.total, 0, 'a failure is not a reason to try again next minute');
  assert.equal(push.delivered.length, 1);
  await store.deleteDepartureSubscription(sub.id, EP1);
});

test('re-tracking a departure clears the marker, so the alert can fire again', async () => {
  // A journalist who untracks and tracks again is asking to be reminded.
  const sub = await track(EP1, 'DEP-0830', '08:30', 15);
  const push = recorder();
  await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:20' });
  assert.equal(push.delivered.length, 1);

  await track(EP1, 'DEP-0830', '08:30', 15);
  await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:20' });
  assert.equal(push.delivered.length, 2);
  await store.deleteDepartureSubscription(sub.id, EP1);
});

test('tracking for another day is never swept', async () => {
  const sub = await store.upsertDepartureSubscription({
    pushEndpoint: EP1, date: '2027-01-12', routeId: ROUTE,
    departureId: 'DEP-0830', departureTime: '08:30', leadMinutes: 15,
  });
  const push = recorder();
  assert.equal((await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:20' })).total, 0);
  assert.equal((await sweepShuttleDepartures({ store, push, date: '2027-01-12', hhmm: '08:20' })).total, 1);
  await store.deleteDepartureSubscription(sub.id, EP1);
});

test('with push unconfigured the sweep does nothing at all', async () => {
  // Including no database reads: this runs once a minute for the whole
  // tournament on installations that never set up VAPID keys.
  const sub = await track(EP1, 'DEP-0830', '08:30', 15);
  let touched = false;
  const spyStore = {
    listDueDepartureSubscriptions: async () => { touched = true; return []; },
    listPushSubscriptions: async () => [],
    listTransport: async () => [],
    markDepartureSubscriptionNotified: async () => null,
  };
  const r = await sweepShuttleDepartures({ store: spyStore, push: { configured: false }, date: DATE, hhmm: '08:20' });
  assert.deepEqual([r.total, r.sent, r.failed], [0, 0, 0]);
  assert.equal(touched, false, 'the store is not queried');
  await store.deleteDepartureSubscription(sub.id, EP1);
});

test('a departure whose route has since been deleted still gets an alert', async () => {
  // The subscription carries the departure time, so the alert is accurate even
  // when the route has gone — and a silent drop would be worse than a push
  // without the route name in it.
  const sub = await store.upsertDepartureSubscription({
    pushEndpoint: EP1, date: DATE, routeId: 'TR-GONE',
    departureId: 'DEP-0830', departureTime: '08:30', leadMinutes: 15,
  });
  const push = recorder();
  const r = await sweepShuttleDepartures({ store, push, date: DATE, hhmm: '08:20' });
  assert.equal(r.total, 1);
  assert.equal(push.delivered[0].payload.body, 'Your shuttle departs at 08:30.');
  await store.deleteDepartureSubscription(sub.id, EP1);
});
