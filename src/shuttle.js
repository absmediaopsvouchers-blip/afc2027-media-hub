'use strict';

/**
 * Pre-departure shuttle alerts.
 *
 * server.js runs this once a minute. It lives here rather than inline in
 * server.js so it can be tested without binding a port or waiting on a timer:
 * both the store and the push sender are injectable, and the defaults are the
 * real ones.
 *
 * A minute is the right granularity — the lead times an editor can offer are
 * whole minutes, and anything slower would start delivering alerts late.
 */

const defaultStore = require('./store');
const defaultPush = require('./push');
const { todayInTz, nowHhmmInTz } = require('./time');

/**
 * Send the "your shuttle is about to leave" alerts that have come due.
 *
 * The store decides what is due, because each subscription carries its own lead
 * time: a journalist who asked for 30 minutes and one who asked for 5 are
 * judged separately, and a departure already in the past is never included, so
 * a restart cannot fire a burst of stale alerts.
 *
 * Each subscription is marked as soon as it has been pushed, so a crash
 * mid-sweep can at worst skip an alert rather than repeat one. Marking happens
 * whether or not the push service accepted it: a service that refused this send
 * will refuse the next, and retrying every minute would be worse than one
 * missed alert.
 *
 * @param {{store?: object, push?: object, date?: string, hhmm?: string}} [deps]
 * @returns {Promise<{sent: number, failed: number, total: number}>}
 */
async function sweepShuttleDepartures(deps) {
  const d = deps || {};
  const store = d.store || defaultStore;
  const push = d.push || defaultPush;

  // Nothing to deliver with, so nothing to do — and no reason to touch the
  // database once a minute on an installation without push configured.
  if (!push.configured) return { sent: 0, failed: 0, total: 0 };

  const date = d.date || todayInTz();
  const hhmm = d.hhmm || nowHhmmInTz();
  const due = await store.listDueDepartureSubscriptions(date, hhmm);
  if (!due.length) return { sent: 0, failed: 0, total: 0 };

  // Both read once per sweep rather than once per subscription: on a matchday a
  // single departure can have dozens of trackers.
  const browsers = new Map((await store.listPushSubscriptions()).map((p) => [p.endpoint, p]));
  const routes = new Map((await store.listTransport()).map((r) => [r.id, r]));

  let sent = 0;
  let failed = 0;
  for (const sub of due) {
    const route = routes.get(sub.routeId);
    const ok = await push.sendToSubscription(browsers.get(sub.pushEndpoint), {
      title: `Shuttle at ${sub.departureTime}`,
      body: route
        ? `${route.route} departs at ${sub.departureTime} from ${route.from || 'the Main Media Centre'}.`
        : `Your shuttle departs at ${sub.departureTime}.`,
      data: {
        deep_link_url: '/#transport',
        route_id: sub.routeId,
        departure_id: sub.departureId,
      },
    });
    if (ok) sent += 1;
    else failed += 1;
    await store.markDepartureSubscriptionNotified(sub.id, {
      notifiedLeadAt: new Date().toISOString(),
    });
  }
  return { sent, failed, total: due.length };
}

module.exports = { sweepShuttleDepartures };
