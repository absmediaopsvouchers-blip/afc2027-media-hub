'use strict';

/**
 * The signed-in client's activity at a glance, for the My Hub Profile cards:
 * meal vouchers (QR from the Hub + paper from the MEO desks), match ticket
 * requests and stadium parking requests. Counts only: no desk-internal fields.
 *
 * Pure counting lives in summarize*() so it is unit-tested without Firestore;
 * forClient() does the reads. Every MEO read is optional: without the link
 * (or if it fails) that card reports `available: false` instead of failing.
 */

const meoDb = require('./meo-db');

/**
 * Meals: QR vouchers from the Hub's audit log, paper ones from MEO voucherLog.
 * A paper voucher is handed over at the counter, so it counts as used.
 */
function summarizeMeals(hubLogs, paperLog) {
  const generated = new Set();
  const redeemed = new Set();
  for (const l of hubLogs || []) {
    if (!l || !l.voucherId) continue;
    if (l.action === 'GENERATED') generated.add(l.voucherId);
    if (l.action === 'REDEEMED') { redeemed.add(l.voucherId); generated.add(l.voucherId); }
  }
  const paper = (Array.isArray(paperLog) ? paperLog : []).filter((e) => e && e.meal).length;
  return {
    available: true,
    qrIssued: generated.size,
    qrRedeemed: redeemed.size,
    paper,
    total: generated.size + paper,
    used: redeemed.size + paper,
  };
}

/** Tickets: requests by status, plus tickets the desk has issued (claims). */
function summarizeTickets(requests, claims) {
  const live = (requests || []).filter((r) => r && r.status !== 'Withdrawn' && r.status !== 'Cancelled');
  const count = (s) => live.filter((r) => r.status === s).length;
  return {
    available: true,
    requested: live.length,
    approved: count('Approved'),
    pending: count('Pending') + count('Waitlisted'),
    declined: count('Declined') + count('Rejected'),
    collected: (claims || []).length,
  };
}

/** Parking: VAPP requests by status (Collected implies it was approved). */
function summarizeParking(requests) {
  const live = (requests || []).filter((r) => r && r.status !== 'Withdrawn' && r.status !== 'Cancelled');
  const count = (s) => live.filter((r) => r.status === s).length;
  return {
    available: true,
    requested: live.length,
    approved: count('Approved') + count('Collected'),
    collected: count('Collected'),
    pending: count('Pending'),
    declined: count('Rejected'),
  };
}

async function safe(fn, fallback) {
  try { return await fn(); } catch (err) {
    console.error('[me-summary]', err.message);
    return fallback;
  }
}

async function forClient(client, store) {
  const acr = client.accreditationNumber;
  const connected = meoDb.connected();
  const db = () => meoDb.db();
  const off = { available: false };

  const hubLogs = await safe(() => store.listVoucherLogsByAccreditation(acr), []);
  const paperLog = connected
    ? await safe(async () => {
      const snap = await db().collection('clients').doc(acr).get();
      return snap.exists ? (snap.data() || {}).voucherLog || [] : [];
    }, [])
    : [];

  const tickets = connected
    ? await safe(async () => {
      const [req, claims] = await Promise.all([
        db().collection('ticketRequests').where('clientId', '==', acr).get(),
        db().collection('ticketClaims').where('clientId', '==', acr).get(),
      ]);
      return summarizeTickets(req.docs.map((d) => d.data()), claims.docs.map((d) => d.data()));
    }, off)
    : off;

  const parking = connected
    ? await safe(async () => {
      const req = await db().collection('vappRequests').where('clientId', '==', acr).get();
      return summarizeParking(req.docs.map((d) => d.data()));
    }, off)
    : off;

  return { meals: summarizeMeals(hubLogs, paperLog), tickets, parking };
}

module.exports = { forClient, summarizeMeals, summarizeTickets, summarizeParking };
