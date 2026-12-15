'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../src/follow-alerts');

const DAY = '2027-01-10';
const locations = [
  { id: 'TRN-01', name: 'Prince Faisal bin Fahd Complex', type: 'Training' },
  { id: 'STD-KFS', name: 'King Fahd International Stadium', type: 'Stadium' },
];
const press = [
  { id: 'PC-1', date: DAY, time: '11:00', team: 'Japan', room: 'PC Room 1', status: 'Scheduled' },
  { id: 'PC-2', date: DAY, time: '11:00', team: 'Iran', room: 'PC Room 2', status: 'Cancelled' },
];
const training = [
  { id: 'T-1', date: DAY, startTime: '10:00', endTime: '11:30', teamName: 'Saudi Arabia', locationId: 'TRN-01', status: 'SCHEDULED' },
];
const transport = [
  { id: 'TR-01', route: 'MMC ⇄ King Fahd International Stadium', to: 'King Fahd International Stadium', from: 'Main Media Centre',
    firstDeparture: '08:00', departures: [{ id: 'd2', time: '10:15' }, { id: 'd1', time: '09:45' }] },
];
const fixtures = [
  { id: 'M05', teams: ['Saudi Arabia', 'Japan'], venueName: 'King Fahd International Stadium', date: '2027-01-11', kickoffTime: '20:00' },
];

function fakes(follows) {
  const sent = [];
  const log = new Set();
  const store = {
    listPushSubscriptions: async () => [{ endpoint: 'https://push.example/abc', keys: {}, follows }],
    listPress: async () => press,
    listTrainingSessions: async () => training,
    listTransport: async () => transport,
    listLocations: async () => locations,
    claimTicketAlert: async (key) => (log.has(key) ? false : (log.add(key), true)),
  };
  const push = { configured: true, sendToSubscription: async (sub, msg) => { sent.push(msg); return true; } };
  return { store, push, sent, deps: (hhmm, date = DAY) => ({ store, push, date, hhmm, fixtures: async () => fixtures }) };
}

test('sanitizeFollows: known kinds only, one per key, lead time in range', () => {
  const v = F.sanitizeFollows([
    { kind: 'team', key: 'Japan', leadMinutes: 15 },
    { kind: 'team', key: ' japan ' },
    { kind: 'bogus', key: 'x' },
    { kind: 'site', key: '' },
    { kind: 'route', key: 'TR-01' },
  ]);
  assert.equal(v.ok, true);
  assert.deepEqual(v.follows.map((f) => [f.kind, f.key, f.leadMinutes]), [['team', 'Japan', 15], ['route', 'TR-01', 30]]);
  assert.equal(F.sanitizeFollows([{ kind: 'team', key: 'Japan', leadMinutes: 1 }]).ok, false);
  assert.equal(F.sanitizeFollows('nope').ok, false);
});

test('a followed team: alerted once inside the lead time, never after it starts', async () => {
  const f = fakes([{ kind: 'team', key: 'Japan', leadMinutes: 30 }]);
  assert.equal((await F.sweepFollowAlerts(f.deps('10:29'))).total, 0, 'too early');
  const r = await F.sweepFollowAlerts(f.deps('10:30'));
  assert.equal(r.sent, 1);
  assert.match(f.sent[0].title, /Press conference · Japan/);
  assert.match(f.sent[0].body, /In 30 min/);
  assert.equal((await F.sweepFollowAlerts(f.deps('10:40'))).total, 0, 'not twice');
});

test('a cancelled item never alerts', async () => {
  const f = fakes([{ kind: 'team', key: 'Iran' }]);
  assert.equal((await F.sweepFollowAlerts(f.deps('10:45'))).total, 0);
});

test('a followed site: the training session there and the shuttle that goes there', async () => {
  const f = fakes([{ kind: 'site', key: 'TRN-01', leadMinutes: 60 }, { kind: 'site', key: 'STD-KFS', leadMinutes: 60 }]);
  await F.sweepFollowAlerts(f.deps('09:00'));
  assert.deepEqual(f.sent.map((m) => m.title).sort(), ['Shuttle · MMC ⇄ King Fahd International Stadium', 'Training · Saudi Arabia']);
  // The route's first departure is its earliest timetabled one (09:45), not the summary text.
  assert.match(f.sent.find((m) => /Shuttle/.test(m.title)).body, /09:45/);
});

test('a followed route: before its first departure today', async () => {
  const f = fakes([{ kind: 'route', key: 'TR-01', leadMinutes: 15 }]);
  assert.equal((await F.sweepFollowAlerts(f.deps('09:30'))).sent, 1);
  assert.equal((await F.sweepFollowAlerts(f.deps('09:31'))).total, 0);
});

test('a followed match covers its teams the day before, and kick-off', async () => {
  const f = fakes([{ kind: 'match', key: 'M05', leadMinutes: 90 }]);
  await F.sweepFollowAlerts(f.deps('09:45'));
  assert.deepEqual(f.sent.map((m) => m.title).sort(), ['Press conference · Japan', 'Training · Saudi Arabia']);
  f.sent.length = 0;
  await F.sweepFollowAlerts(f.deps('19:00', '2027-01-11'));
  assert.deepEqual(f.sent.map((m) => m.title), ['Kick-off · Saudi Arabia v Japan']);
});

test('one item, many matching follows: still one alert', async () => {
  const f = fakes([{ kind: 'team', key: 'Japan' }, { kind: 'site', key: 'room:PC Room 1' }, { kind: 'match', key: 'M05' }]);
  await F.sweepFollowAlerts(f.deps('10:45'));
  assert.equal(f.sent.filter((m) => /Japan/.test(m.title)).length, 1);
});

test('no push configured: nothing read, nothing sent', async () => {
  const f = fakes([{ kind: 'team', key: 'Japan' }]);
  f.push.configured = false;
  assert.deepEqual(await F.sweepFollowAlerts(f.deps('10:45')), { sent: 0, failed: 0, total: 0 });
});
