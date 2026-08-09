'use strict';

/**
 * Initial seed data for the AFC Asian Cup 2027 Media Hub.
 *
 * getSeedData() is used the first time the store is initialised (no data yet).
 * Press-conference and news dates are generated RELATIVE TO TODAY (in the event
 * timezone) so the system looks live the moment it boots, whenever that is.
 *
 * Venue set follows the brief: 1 Main Media Centre, 2 Stadiums, 2 Training Sites.
 */

const { todayInTz } = require('./time');

// ---- AFC Asian Cup 2027 official venues + matchday reference ----------------
// Source: en.wikipedia.org/wiki/2027_AFC_Asian_Cup.
// Group-stage dates verified against the published Wikipedia schedule (Jan
// 2027); a couple of clearly-invalid summariser dates were dropped. Admins can
// edit any matchday from the Matchdays tab — this table is the on-boot default.
//
// `keywords` is the substring set (lowercase) used to reconcile a canonical
// stadium against whatever it happens to be called in an existing database:
// e.g. legacy prod stores King Fahd Sports City as "King Fahd International
// Stadium", so we match on "king fahd" and copy the matchdays over anyway.
const ASIAN_CUP_2027_STADIUMS = [
  { id: 'STD-KFSC', code: 'KFS', name: 'King Fahd Sports City Stadium', city: 'Riyadh',
    keywords: ['king fahd'],
    dates: ['2027-01-07', '2027-01-09', '2027-01-15', '2027-01-18'] },
  { id: 'STD-KSU',  code: 'KSU', name: 'King Saud University Stadium',  city: 'Riyadh',
    keywords: ['king saud'],
    dates: ['2027-01-08', '2027-01-10', '2027-01-14', '2027-01-20'] },
  { id: 'STD-KA',   code: 'KGA', name: 'Kingdom Arena',                 city: 'Riyadh',
    keywords: ['kingdom arena'],
    dates: ['2027-01-09', '2027-01-13', '2027-01-15', '2027-01-22'] },
  { id: 'STD-IMU',  code: 'IMU', name: 'Imam Mohammed University Stadium', city: 'Riyadh',
    keywords: ['imam mohammed', 'imam mohammad'],
    dates: ['2027-01-08', '2027-01-11', '2027-01-14', '2027-01-18', '2027-01-20'] },
  { id: 'STD-SHB',  code: 'ALS', name: 'Al-Shabab Stadium',             city: 'Riyadh',
    keywords: ['al-shabab stadium', 'al shabab stadium'],
    dates: ['2027-01-10', '2027-01-13', '2027-01-16', '2027-01-19', '2027-01-23', '2027-01-31'] },
  { id: 'STD-KASC', code: 'KAJ', name: 'King Abdullah Sports City Stadium', city: 'Jeddah',
    keywords: ['king abdullah'],
    dates: ['2027-01-09', '2027-01-10', '2027-01-12', '2027-01-17', '2027-01-20'] },
  { id: 'STD-PAF',  code: 'PAF', name: 'Prince Abdullah Al-Faisal Sports City Stadium', city: 'Jeddah',
    keywords: ['prince abdullah', 'al-faisal', 'al faisal'],
    dates: ['2027-01-11', '2027-01-12', '2027-01-14', '2027-01-16', '2027-01-20'] },
  { id: 'STD-ARM',  code: 'ARM', name: 'Aramco Stadium',                city: 'Khobar',
    keywords: ['aramco'],
    dates: ['2027-01-09', '2027-01-12', '2027-01-16', '2027-01-19', '2027-01-24'] },
];

// Non-competition venues (MMC + training) also carry a stable 3-letter code so
// staff/UI badges are uniform across all venue types. Order does not matter.
const NON_COMPETITION_VENUES = [
  { code: 'MMC', keywords: ['main media centre', 'media centre'] },
  { code: 'PFC', keywords: ['prince faisal', 'bin fahd complex'] },
  { code: 'SCT', keywords: ['al-shabab club training', 'shabab club training'] },
];

/** Look up the canonical 3-letter code for a venue by name (case-insensitive
 *  substring match against both stadium and non-competition keyword tables).
 *  Returns '' when nothing matches. */
function codeForVenueName(name) {
  const n = String(name || '').toLowerCase();
  for (const s of ASIAN_CUP_2027_STADIUMS) if (s.keywords.some((k) => n.includes(k))) return s.code;
  for (const v of NON_COMPETITION_VENUES) if (v.keywords.some((k) => n.includes(k))) return v.code;
  return '';
}

/** Return the seeded matchday date list for a stadium, matched by keyword on
 *  its name (case-insensitive substring). '' → returns [] rather than throwing. */
function matchdaysForVenueName(name) {
  const n = String(name || '').toLowerCase();
  for (const s of ASIAN_CUP_2027_STADIUMS) {
    if (s.keywords.some((k) => n.includes(k))) return s.dates.slice();
  }
  return [];
}

// ---- small date helpers -----------------------------------------------------

/** "YYYY-MM-DD" for today (event tz) + offset days. */
function dayStr(offset = 0) {
  const base = todayInTz(); // YYYY-MM-DD in the event timezone
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + offset);
  return dt.toISOString().slice(0, 10);
}

/** ISO timestamp for "hours ago". */
function hoursAgo(h) {
  return new Date(Date.now() - h * 3600 * 1000).toISOString();
}

function getSeedData() {
  return {
    // Event metadata (drives the app header / branding).
    meta: {
      event: 'AFC Asian Cup 2027',
      city: 'Riyadh',
      subtitle: 'Media Operations Hub',
    },

    // Admin-editable theme (colours, fonts, header, logo, background). Empty =
    // use the built-in defaults; the client applies any overrides via CSS vars.
    settings: {},

    // Registered media members: email -> accreditation. Filled in as people
    // make their first request. Seeded with one demo account.
    users: [
      {
        email: 'demo.reporter@press.example',
        accreditationNumber: 'AFC-MED-10293',
        createdAt: hoursAgo(48),
      },
    ],

    // Issued vouchers (the audit trail the rules engine checks against).
    vouchers: [],

    // Custom tabs added to the Media Client app via the admin panel.
    tabs: [],

    // Admin action log (voucher resets, tab changes) shown in the analytics feed.
    auditLog: [],

    // Web Push subscriptions (endpoint + keys) registered by client-app browsers.
    pushSubscriptions: [],

    // Transactional audit trail of voucher generation/redemption, keyed on the
    // client's accreditation number (see the VoucherLogs feature).
    voucherLogs: [],

    // Venue-scoped staff accounts (volunteers / caterers). Admin manages via
    // the Staff Accounts tab. Each account is bound to a single venue and
    // presented as a bearer token at /api/admin/redeem, which enforces that
    // the scanned voucher's venue matches the account's assigned venue.
    staffAccounts: [],

    // Active bearer sessions for staff accounts. Kept small (housekeeping
    // clears expired ones on next login); each row is { token, staffId, expiresAt }.
    staffSessions: [],

    // Per-venue daily catering quotas. Row: { id, venueId, date, mealType,
    // allocatedLimit, createdAt, updatedAt }. Uniqueness on (venueId, date,
    // mealType). Absent row = unlimited (opt-in enforcement); present row = a
    // hard cap on the number of vouchers that can be generated for that
    // venue/day/meal. `generated_count` is derived from the vouchers table at
    // read time so it never drifts out of sync with the source of truth.
    venueDailyQuotas: [],

    // Stadium operational calendar. Row: { id, venueId, date, note?, createdAt }.
    // Stadium-type venues are catering-restricted to dates that have a matching
    // row; MMC and Training-site venues ignore this list. Seeded from the
    // published Asian Cup 2027 schedule.
    venueMatchdays: ASIAN_CUP_2027_STADIUMS.flatMap((s, i) => s.dates.map((date, j) => ({
      id: `MD-${s.id.slice(4)}-${date.replace(/-/g, '')}`,
      venueId: s.id,
      date,
      note: `AFC Asian Cup 2027 — ${s.city}`,
      createdAt: hoursAgo(1 + i * 0.1 + j * 0.01),
    }))),

    // Managed content categories (used by the News feed). Admin-editable so new
    // categories can be added without code changes. Each has a display colour.
    categories: [
      { id: 'CAT-ANNOUNCE', name: 'Announcement', color: '#2f6bff' },
      { id: 'CAT-ALERT', name: 'Alert', color: '#d12626' },
      { id: 'CAT-OPS', name: 'Operations', color: '#5c6a7e' },
      { id: 'CAT-TRANSPORT', name: 'Transport', color: '#138a4a' },
      { id: 'CAT-CATERING', name: 'Catering', color: '#b9710a' },
    ],

    // Participating teams (Admin CMS master list). Populates the Team dropdown
    // in the Press Conference editor. Admin-editable.
    teams: [
      { id: 'TEAM-SAUDI-ARABIA', name: 'Saudi Arabia' },
      { id: 'TEAM-AUSTRALIA', name: 'Australia' },
      { id: 'TEAM-BAHRAIN', name: 'Bahrain' },
      { id: 'TEAM-CHINA-PR', name: 'China PR' },
      { id: 'TEAM-INDIA', name: 'India' },
      { id: 'TEAM-INDONESIA', name: 'Indonesia' },
      { id: 'TEAM-IR-IRAN', name: 'IR Iran' },
      { id: 'TEAM-IRAQ', name: 'Iraq' },
      { id: 'TEAM-JAPAN', name: 'Japan' },
      { id: 'TEAM-JORDAN', name: 'Jordan' },
      { id: 'TEAM-KOREA-DPR', name: 'Korea DPR' },
      { id: 'TEAM-KOREA-REPUBLIC', name: 'South Korea' },
      { id: 'TEAM-KUWAIT', name: 'Kuwait' },
      { id: 'TEAM-KYRGYZ-REPUBLIC', name: 'Kyrgyz Republic' },
      { id: 'TEAM-LEBANON', name: 'Lebanon' },
      { id: 'TEAM-OMAN', name: 'Oman' },
      { id: 'TEAM-PALESTINE', name: 'Palestine' },
      { id: 'TEAM-QATAR', name: 'Qatar' },
      { id: 'TEAM-SYRIA', name: 'Syria' },
      { id: 'TEAM-TAJIKISTAN', name: 'Tajikistan' },
      { id: 'TEAM-THAILAND', name: 'Thailand' },
      { id: 'TEAM-UAE', name: 'United Arab Emirates' },
      { id: 'TEAM-UZBEKISTAN', name: 'Uzbekistan' },
      { id: 'TEAM-VIETNAM', name: 'Vietnam' },
    ],

    // PC (press conference) rooms (Admin CMS master list). Populates the Room
    // dropdown in the Press Conference editor. Admin-editable.
    rooms: [
      { id: 'ROOM-PC1', name: 'PC Room 1' },
      { id: 'ROOM-PC2', name: 'PC Room 2' },
      { id: 'ROOM-AUDITORIUM', name: 'Main Auditorium' },
      { id: 'ROOM-MIXED-ZONE', name: 'Mixed Zone' },
    ],

    // Venues available in the request dropdown (managed via the Admin CMS).
    // Stadiums = the AFC Asian Cup 2027 official venue set. Fresh installs
    // start with all eight; existing databases keep whatever ids they were
    // provisioned with and are enriched on boot by the idempotent seeder.
    locations: [
      { id: 'MMC-01', code: 'MMC', name: 'Main Media Centre', type: 'MMC', zone: 'Riyadh — Central', window: '08:00 – 23:00' },
      ...ASIAN_CUP_2027_STADIUMS.map((s) => ({
        id: s.id, code: s.code, name: s.name, type: 'Stadium', zone: `${s.city} — Stadium`, window: 'Match windows',
      })),
      { id: 'TRN-01', code: 'PFC', name: 'Prince Faisal bin Fahd Complex', type: 'Training', zone: 'Riyadh — Central', window: '09:00 – 20:00' },
      { id: 'TRN-02', code: 'SCT', name: 'Al-Shabab Club Training Field', type: 'Training', zone: 'Riyadh — East', window: '09:00 – 19:00' },
    ],

    // Press conference schedule (Tab 2 / Admin CMS).
    pressConferences: [
      { id: 'PC-1001', date: dayStr(0), time: '11:00', team: 'Saudi Arabia', room: 'PC Room 1', status: 'Concluded', note: 'Head Coach & Captain — matchday-minus-one briefing.', languages: ['ar', 'en'] },
      { id: 'PC-1002', date: dayStr(0), time: '12:30', team: 'Japan', room: 'PC Room 2', status: 'Live', note: 'Head Coach & Goalkeeper — tactical preview and squad health.', languages: ['ja', 'en'] },
      { id: 'PC-1003', date: dayStr(0), time: '14:00', team: 'Australia', room: 'PC Room 1', status: 'Delayed', note: 'Team Manager — delayed ~20 min, awaiting squad arrival.', languages: ['en'] },
      { id: 'PC-1004', date: dayStr(0), time: '16:00', team: 'Iran', room: 'PC Room 2', status: 'Scheduled', note: 'Head Coach & Designated Player — Group C preview.', languages: ['fa', 'en'] },
      { id: 'PC-1005', date: dayStr(0), time: '18:30', team: 'South Korea', room: 'Main Auditorium', status: 'Scheduled', note: 'Pre-match press conference — full squad availability.', languages: ['ko', 'en'] },
      { id: 'PC-1006', date: dayStr(1), time: '10:30', team: 'Qatar', room: 'PC Room 1', status: 'Scheduled', note: 'Defending champions — tournament opener media call.', languages: ['ar', 'en'] },
      { id: 'PC-1007', date: dayStr(1), time: '11:30', team: 'Uzbekistan', room: 'PC Room 1', status: 'Scheduled', note: 'Head Coach & Captain — opening fixture preview.', languages: ['uz', 'en'] },
      { id: 'PC-1008', date: dayStr(1), time: '13:00', team: 'Iraq', room: 'PC Room 2', status: 'Scheduled', note: 'National Press Officer — squad announcement.', languages: ['ar', 'en'] },
    ],

    // News & media updates feed (Tab 3 / Admin CMS).
    news: [
      {
        id: 'NW-2001',
        title: 'Main Media Centre now open 08:00–23:00',
        body: 'The MMC is fully operational for the duration of the group stage. Workstations, high-speed Wi-Fi, the Media Café and the volunteer help desk are all available. Accreditation collection has moved to Entrance B.',
        category: 'Announcement',
        pinned: true,
        timestamp: hoursAgo(2),
      },
      {
        id: 'NW-2002',
        title: 'Shuttle frequency increased for evening matches',
        body: 'Due to high demand, MMC → King Fahd International Stadium shuttles will run every 10 minutes from 16:00 on matchdays. Allow 25 minutes for travel and security screening.',
        category: 'Transport',
        pinned: false,
        timestamp: hoursAgo(5),
      },
      {
        id: 'NW-2003',
        title: 'Mixed-zone access guidelines updated',
        body: 'Photographers and rights-holding broadcasters should collect coloured mixed-zone bibs from the venue media manager 60 minutes before kickoff. Written press access opens at full-time.',
        category: 'Operations',
        pinned: false,
        timestamp: hoursAgo(9),
      },
      {
        id: 'NW-2004',
        title: 'Media Café dinner service extended at MMC',
        body: 'Following feedback, hot dinner service at the MMC Media Café is extended to 22:30. Remember to generate your Dinner voucher in the app before joining the queue.',
        category: 'Catering',
        pinned: false,
        timestamp: hoursAgo(20),
      },
      {
        id: 'NW-2005',
        title: 'WEATHER: Heat advisory for afternoon training sessions',
        body: 'Temperatures are expected to reach 41°C this afternoon. Open training sessions at outdoor grounds may be shortened. Stay hydrated — water stations are available at all media positions.',
        category: 'Alert',
        pinned: false,
        timestamp: hoursAgo(26),
      },
      {
        id: 'NW-2006',
        title: 'Photographers’ briefing — King Saud University Stadium',
        body: 'A mandatory pitch-side photographers’ briefing will be held at King Saud University Stadium tomorrow at 09:30. Pitch access positions and flash restrictions will be confirmed.',
        category: 'Operations',
        pinned: false,
        timestamp: hoursAgo(30),
      },
    ],

    // Transport & shuttle information (Tab 4). MMC ⇄ stadiums / training sites.
    transport: [
      { id: 'TR-01', route: 'MMC ⇄ King Fahd International Stadium', type: 'Stadium', from: 'Main Media Centre', to: 'King Fahd International Stadium', frequency: 'Every 10 min (matchdays from 16:00)', firstDeparture: '08:00', lastDeparture: '00:30', duration: '~25 min', notes: 'Express service on matchdays. Boards at MMC Transport Mall, Bay 1.' },
      { id: 'TR-02', route: 'MMC ⇄ King Saud University Stadium', type: 'Stadium', from: 'Main Media Centre', to: 'King Saud University Stadium', frequency: 'Every 20 min', firstDeparture: '08:30', lastDeparture: '23:30', duration: '~30 min', notes: 'Boards at Bay 2. Add 15 min during peak traffic.' },
      { id: 'TR-03', route: 'MMC ⇄ Prince Faisal bin Fahd Complex', type: 'Training', from: 'Main Media Centre', to: 'Prince Faisal bin Fahd Complex', frequency: 'Every 30 min', firstDeparture: '08:45', lastDeparture: '20:00', duration: '~20 min', notes: 'Aligned with published open-training windows. Bay 4.' },
      { id: 'TR-04', route: 'MMC ⇄ Al-Shabab Club Training Field', type: 'Training', from: 'Main Media Centre', to: 'Al-Shabab Club Training Field', frequency: 'Every 45 min', firstDeparture: '09:00', lastDeparture: '19:30', duration: '~30 min', notes: 'On-request return after late sessions. Bay 5.' },
    ],
  };
}

module.exports = { getSeedData, ASIAN_CUP_2027_STADIUMS, matchdaysForVenueName, codeForVenueName };
