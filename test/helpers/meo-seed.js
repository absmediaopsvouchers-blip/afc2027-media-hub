'use strict';

/**
 * MEO Desk Portal documents for the Media Tickets tests and the local
 * fake-MEO server: KAS with its real tribune drawing, PAF without overrides.
 *
 *   M01  KAS, in 6 days  — requests open (MT + PPP)
 *   M02  PAF, tomorrow   — inside the 48 h deadline: closed
 *   M03  KAS, in 8 days  — PRE closed for this match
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
  return {
    'appSettings/theme': {
      moduleFlags: { mediaTicketing: true },
      ticketReservations: { MT: true, PPP: true, qr: false, cutoffHours: 48 },
    },
    'ticketVenues/KAS': { venueName: '[KAS] King Abdullah Sports City' },
    'ticketVenues/PAF': { venueName: '[PAF] Prince Abdullah Al-Faisal Sports City' },
    ...match('M01', 'KAS', '[KAS] King Abdullah Sports City', 6),
    ...match('M02', 'PAF', '[PAF] Prince Abdullah Al-Faisal Sports City', 1, { teams: ['Qatar', 'Iran'] }),
    ...match('M03', 'KAS', '[KAS] King Abdullah Sports City', 8, { teams: ['Korea Republic', 'Australia'], closedRoles: ['PRE'] }),
    // A taken desk seat, a blocked one, and a taken pitch position at M01.
    'ticketMatches/M01/seatMaps/MT-01': { seats: { 'MT-D017-A': 'A', 'MT-D017-B': 'B' } },
    'ticketMatches/M01/seatMaps/PPP-01': { seats: { 'PPP-P003': 'A' } },
    'ticketClaims/M01::KAS-MT-D017-A': { matchId: 'M01', seatCode: 'KAS-MT-D017-A', zone: 'MT', clientId: 'ACR-OTHER', status: 'Approved' },
  };
}

module.exports = { meoSeed };
