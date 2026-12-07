'use strict';

/**
 * MEO Desk Portal documents for the Media Tickets tests and the local
 * fake-MEO server: KAS with its real tribune drawing, PAF without overrides.
 *
 *   M01  KAS, tomorrow   — inside the 48 h before kick-off: requests open (MT + PPP)
 *   M02  PAF, in 6 days  — requests not open yet (they open 48 h before kick-off)
 *   M03  KAS, in 8 days  — PRE closed for this match
 *
 * Stadium parking (publicMatches, read by meo-vapps.js), window 48 → 24 h:
 *   P01  KAS, in 36 h    — requests open
 *   P02  PAF, in 5 days  — not open yet
 *   P03  KAS, in 12 h    — closed
 *
 * clients/* are the MEO profiles of the local demo accounts, which the Hub
 * refreshes from while they are signed in.
 */

function ymd(ms) { return new Date(ms + 3 * 3600 * 1000).toISOString().slice(0, 10); }

function meoSeed(now = Date.now()) {
  const day = 24 * 3600 * 1000;
  const match = (id, venueCode, venueName, offsetDays, extra = {}) => ({
    [`ticketMatches/${id}`]: {
      teams: extra.teams || ['Saudi Arabia', 'Japan'],
      venueCode,
      venueName,
      date: ymd(now + offsetDays * day),
      kickoffTime: '20:00',
      capacity: venueCode === 'KAS' ? { MT: 336, PPP: 120 } : { MT: 270, PPP: 120 },
      status: 'open',
      ...extra,
    },
  });
  const hour = 3600 * 1000;
  const kick = (id, venue, offsetH, label) => ({
    [`publicMatches/${id}`]: { label, venue, kickoffAt: new Date(now + offsetH * hour) },
  });
  return {
    'appSettings/theme': {
      moduleFlags: { mediaTicketing: true, mediaRequests: true },
      ticketReservations: { MT: true, PPP: true, qr: false, cutoffHours: 48 },
    },
    'ticketVenues/KAS': { venueName: '[KAS] King Abdullah Sports City' },
    'ticketVenues/PAF': { venueName: '[PAF] Prince Abdullah Al-Faisal Sports City' },
    ...match('M01', 'KAS', '[KAS] King Abdullah Sports City', 1),
    ...match('M02', 'PAF', '[PAF] Prince Abdullah Al-Faisal Sports City', 6, { teams: ['Qatar', 'Iran'] }),
    ...match('M03', 'KAS', '[KAS] King Abdullah Sports City', 8, { teams: ['Korea Republic', 'Australia'], closedRoles: ['PRE'] }),
    // A taken desk seat, a blocked one, and a taken pitch position at M01.
    'ticketMatches/M01/seatMaps/MT-01': { seats: { 'MT-D017-A': 'A', 'MT-D017-B': 'B' } },
    'ticketMatches/M01/seatMaps/PPP-01': { seats: { 'PPP-P003': 'A' } },
    'appSettings/publicPage': { vappOpensBeforeH: 48, vappClosesBeforeH: 24, fields: { vapp: { phone: 'required', plate: 'optional' } } },
    ...kick('P01', 'KAS', 36, 'Saudi Arabia v Japan'),
    ...kick('P02', 'PAF', 120, 'Qatar v Iran'),
    ...kick('P03', 'KAS', 12, 'Korea Republic v Australia'),
    'clients/ACR-700101': { name: 'Demo Photographer', email: 'demo.photographer@example.test', role: 'PHO', agencyName: 'Example Picture Agency', position: 'Photographer', phone: '+966 50 000 0101', country: 'Japan', lockers: { KAS: 'K-14' }, lockerNumber: '31', giftReceived: true, photoBib: '27', photoBibVenue: 'KAS' },
    'clients/ACR-700102': { name: 'Second Photographer', email: 'demo.second@example.test', role: 'PHO', agencyName: 'Example Wire', position: 'Photographer', phone: '+966 50 000 0102' },
    'clients/ACR-700103': { name: 'Demo Press', email: 'demo.press@example.test', role: 'PRE', agencyName: 'Example Picture Agency', position: 'Reporter', phone: '+966 50 000 0103', country: 'Saudi Arabia', lockerNumber: '12' },
    'ticketClaims/M01::KAS-MT-D017-A': { matchId: 'M01', seatCode: 'KAS-MT-D017-A', zone: 'MT', clientId: 'ACR-OTHER', status: 'Approved' },
  };
}

module.exports = { meoSeed };
