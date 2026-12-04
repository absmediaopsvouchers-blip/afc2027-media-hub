'use strict';

/**
 * End-to-end check of the Client Hub API (Milestone 3) against the real server.
 *
 * Boots server.js on a spare port with a throwaway file-store data file, then
 * walks the whole flow over HTTP: an admin creating a client profile, the
 * email + accreditation login pair, the client session, profile redaction,
 * correction requests through desk and admin approval, match and inventory
 * setup, bookings with every eligibility gate, and VAPPs with their quota.
 *
 * It then walks Milestone 4: news document upload and download with the
 * magic-byte checks, the training schedule, and shuttle departure tracking
 * with its service-status push.
 *
 * Run it with: npm run test:hub
 *
 * It asserts the HTTP contract -- status codes and domain codes -- which is
 * what the PWA and the dashboard will depend on. The storage layer underneath
 * has its own checks (npm test, npm run test:pg).
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const PORT = process.env.HUB_PORT || '4123';
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_KEY = 'hub-verify-admin';
const VOLUNTEER_KEY = 'hub-verify-volunteer';
const EDITOR_KEY = 'hub-verify-editor';

// Real VAPID keys, generated per run: without them /api/push/subscribe answers
// 503 and the whole departure-tracking surface would go untested. The
// subscription endpoints point at a closed local port, so every send fails
// immediately — which is the interesting case anyway, since it proves a push
// failure never costs the editor their edit.
const VAPID = require(path.join(ROOT, 'node_modules', 'web-push')).generateVAPIDKeys();
// https, because /api/push/subscribe only accepts https endpoints — which is
// right, since a real push service never speaks anything else.
const DEAD_PUSH = 'https://127.0.0.1:4199/push/';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-hub-'));
const DATA_FILE = path.join(DATA_DIR, 'data.json');

let pass = 0;
const fails = [];

function ok(label, cond, extra) {
  if (cond) { pass += 1; console.log('  ok    ' + label); return true; }
  fails.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '\n          ' + JSON.stringify(extra)));
  return false;
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; console.log('  ok    ' + label); return true; }
  fails.push(label);
  console.log('  FAIL  ' + label);
  console.log('          expected ' + e);
  console.log('          actual   ' + a);
  return false;
}
function section(t) { console.log(''); console.log('== ' + t); }

/** One request. Returns { status, body } -- never throws on a non-2xx. */
async function call(method, pathname, { body, admin, volunteer, editor, client } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (admin) headers['x-admin-key'] = ADMIN_KEY;
  if (volunteer) headers['x-volunteer-key'] = VOLUNTEER_KEY;
  if (editor) headers['x-editor-key'] = EDITOR_KEY;
  if (client) headers['x-client-token'] = client;
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { raw: text.slice(0, 300) }; }
  return { status: res.status, body: parsed };
}
const GET = (p, o) => call('GET', p, o);
const POST = (p, body, o) => call('POST', p, { ...o, body });
const PUT = (p, body, o) => call('PUT', p, { ...o, body });
const DEL = (p, o) => call('DELETE', p, o);

/** status + the domain code, which is the pair every client branches on. */
const sig = (r) => [r.status, (r.body && r.body.code) || null];

/** A raw GET: bytes and headers rather than JSON, for a document download. */
async function rawGet(pathname) {
  const res = await fetch(BASE + pathname);
  const buffer = Buffer.from(await res.arrayBuffer());
  const headers = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, headers, buffer };
}

// Document fixtures. Only the leading bytes matter to the validator, plus the
// Word document part that tells a .docx from any other zip.
const PDF_BYTES = Buffer.concat([
  Buffer.from('%PDF-1.7\n'),
  Buffer.from([0x00, 0xff, 0x80]), // a NUL and high bytes, to prove binary safety
  Buffer.from('\n%%EOF'),
]);
const DOC_BYTES = Buffer.concat([
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  Buffer.alloc(32, 0),
]);
const DOCX_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from('....word/document.xml....', 'latin1'),
]);
const ZIP_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from('....xl/workbook.xml....', 'latin1'),
]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const b64 = (buf) => Buffer.from(buf).toString('base64');

const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT,
    DATA_FILE,
    DATABASE_URL: '',
    ADMIN_KEY,
    VOLUNTEER_KEY,
    EDITOR_KEY,
    VAPID_PUBLIC_KEY: VAPID.publicKey,
    VAPID_PRIVATE_KEY: VAPID.privateKey,
    VAPID_SUBJECT: 'mailto:verify@example.test',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverOut = '';
child.stdout.on('data', (d) => { serverOut += d.toString(); });
child.stderr.on('data', (d) => { serverOut += d.toString(); });

function shutdown(code) {
  try { child.kill(); } catch (e) { /* already gone */ }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  process.exit(code);
}

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(BASE + '/healthz');
      if (res.ok) return await res.json();
    } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server never answered /healthz. Output:\n' + serverOut);
}

(async () => {
  const health = await waitForServer();
  console.log('server up on ' + BASE + ' (backend: ' + health.backend + ')');

  const EMAIL_1 = 'reporter@example.test';
  const ACR_1 = 'ACR-001';
  const EMAIL_2 = 'snapper@example.test';
  const ACR_2 = 'ACR-002';

  // -------------------------------------------------------------------------
  section('admin-managed client profiles');

  const venues = await GET('/api/locations');
  const venueId = venues.body && venues.body[0] && venues.body[0].id;
  ok('a seeded venue exists', !!venueId, venues.body && venues.body.slice(0, 1));

  const created = await PUT(`/api/admin/client-profiles/${ACR_1}`, {
    email: EMAIL_1, fullName: 'A Reporter', organization: 'Example Wire',
    category: 'MMC', priorityTier: 2,
  }, { admin: true });
  eq('admin creates a profile', created.status, 201);
  eq('...with the tier it was given', created.body.profile.priorityTier, 2);

  eq('without the admin key it is refused',
    (await PUT(`/api/admin/client-profiles/${ACR_1}`, { priorityTier: 1 })).status, 401);
  eq('a tier outside 1-99 is refused',
    sig(await PUT(`/api/admin/client-profiles/${ACR_1}`, { priorityTier: 150 }, { admin: true })),
    [400, 'INVALID_TIER']);
  eq('a profile with no valid email is refused',
    sig(await PUT('/api/admin/client-profiles/ACR-NOMAIL', { fullName: 'X' }, { admin: true })),
    [400, 'EMAIL_REQUIRED']);

  const stolen = await PUT(`/api/admin/client-profiles/${ACR_2}`, { email: EMAIL_1 }, { admin: true });
  eq('a second accreditation on one email is refused', sig(stolen), [409, 'EMAIL_CONFLICT']);
  eq('...and the response names both sides so an admin can resolve it',
    stolen.body.conflict,
    { field: 'email', email: EMAIL_1, attemptedAccreditationNumber: ACR_2, heldByAccreditationNumber: ACR_1 });

  const photographer = await PUT(`/api/admin/client-profiles/${ACR_2}`, {
    email: EMAIL_2, fullName: 'A Snapper', organization: 'Example Photos',
    category: 'PHOTO', priorityTier: 1, isPhotographer: true,
  }, { admin: true });
  eq('a photographer profile is created', photographer.status, 201);

  // A partial update must not reset the fields it does not mention.
  const partial = await PUT(`/api/admin/client-profiles/${ACR_1}`, { lockerCode: 'L-42' }, { admin: true });
  eq('a partial update sets the named field', partial.body.profile.lockerCode, 'L-42');
  eq('...and leaves the rest alone',
    [partial.body.profile.priorityTier, partial.body.profile.email, partial.body.profile.category],
    [2, EMAIL_1, 'MMC']);

  const gifted = await PUT(`/api/admin/client-profiles/${ACR_1}`, { giftCollected: true }, { admin: true });
  ok('marking the gift collected stamps the time',
    gifted.body.profile.giftCollected === true && !!gifted.body.profile.giftCollectedAt,
    gifted.body.profile);
  const ungifted = await PUT(`/api/admin/client-profiles/${ACR_1}`, { giftCollected: false }, { admin: true });
  eq('...and taking it back clears the time, so the two cannot disagree',
    [ungifted.body.profile.giftCollected, ungifted.body.profile.giftCollectedAt], [false, null]);

  eq('an unknown accreditation reads as not found',
    sig(await GET('/api/admin/client-profiles/ACR-GHOST', { admin: true })), [404, 'CLIENT_NOT_FOUND']);

  // -------------------------------------------------------------------------
  section('login: email alone, and the email + accreditation pair');

  const voucherLogin = await POST('/api/auth/login', { email: EMAIL_1 });
  eq('email alone still answers the voucher flow', voucherLogin.status, 200);
  ok('...and issues no client session token', !voucherLogin.body.token, voucherLogin.body);

  eq('a bad email is refused', (await POST('/api/auth/login', { email: 'nope' })).status, 400);
  eq('an unknown accreditation is refused',
    sig(await POST('/api/auth/login', { email: EMAIL_1, accreditationNumber: 'ACR-GHOST' })),
    [403, 'NOT_ACCREDITED']);
  // The halves must match EACH OTHER: both are real here, but not as a pair.
  eq('a real email with another client\'s accreditation is refused',
    sig(await POST('/api/auth/login', { email: EMAIL_1, accreditationNumber: ACR_2 })),
    [403, 'NOT_ACCREDITED']);

  const login1 = await POST('/api/auth/login', { email: EMAIL_1, accreditationNumber: ACR_1 });
  eq('the matching pair signs in', login1.status, 200);
  ok('...and issues an opaque cl_ bearer token',
    typeof login1.body.token === 'string' && login1.body.token.startsWith('cl_'), login1.body.token);
  const T1 = login1.body.token;

  const login2 = await POST('/api/auth/login', { email: EMAIL_2, accreditationNumber: ACR_2 });
  const T2 = login2.body.token;
  ok('the photographer signs in too', !!T2);

  // -------------------------------------------------------------------------
  section('the client session gate');

  eq('no token is refused', sig(await GET('/api/me/profile')), [401, 'CLIENT_AUTH_REQUIRED']);
  eq('an unknown token is refused',
    sig(await GET('/api/me/profile', { client: 'cl_' + 'f'.repeat(48) })), [401, 'CLIENT_SESSION_EXPIRED']);
  eq('a staff token is not a client token',
    sig(await GET('/api/me/profile', { client: 'st_abc' })), [401, 'CLIENT_SESSION_EXPIRED']);
  eq('the admin key alone opens no client endpoint',
    sig(await GET('/api/me/profile', { admin: true })), [401, 'CLIENT_AUTH_REQUIRED']);

  const me1 = await GET('/api/me/profile', { client: T1 });
  eq('a valid token reads the profile', me1.status, 200);
  eq('...with the identity the admin set',
    [me1.body.profile.accreditationNumber, me1.body.profile.email, me1.body.profile.priorityTier],
    [ACR_1, EMAIL_1, 2]);
  ok('...and no rawMeoPayload ever reaches the client',
    !('rawMeoPayload' in me1.body.profile), Object.keys(me1.body.profile));

  // Photo bib redaction: stored for everyone, visible only to photographers.
  await PUT(`/api/admin/client-profiles/${ACR_1}`, { photoBibNumber: '11' }, { admin: true });
  await PUT(`/api/admin/client-profiles/${ACR_2}`, { photoBibNumber: '77' }, { admin: true });
  eq('a non-photographer never sees a photo bib number',
    (await GET('/api/me/profile', { client: T1 })).body.profile.photoBibNumber, null);
  eq('...but the admin can still read the stored value',
    (await GET(`/api/admin/client-profiles/${ACR_1}`, { admin: true })).body.profile.photoBibNumber, '11');
  eq('a photographer sees theirs',
    (await GET('/api/me/profile', { client: T2 })).body.profile.photoBibNumber, '77');

  // A tier change bites at once, because requireClient re-reads the profile.
  await PUT(`/api/admin/client-profiles/${ACR_1}`, { priorityTier: 3 }, { admin: true });
  eq('a tier change takes effect on the next request, not at session expiry',
    (await GET('/api/me/profile', { client: T1 })).body.profile.priorityTier, 3);
  await PUT(`/api/admin/client-profiles/${ACR_1}`, { priorityTier: 2 }, { admin: true });

  // -------------------------------------------------------------------------
  section('profile correction requests');

  const cor1 = await POST('/api/me/profile/corrections',
    { fieldName: 'organization', requestedValue: 'Example Wire Service', reason: 'rebranded' },
    { client: T1 });
  eq('a client files a correction', cor1.status, 201);
  eq('...with the current value snapshotted', cor1.body.correction.currentValue, 'Example Wire');
  eq('a second request for the same field is refused',
    sig(await POST('/api/me/profile/corrections', { fieldName: 'organization', requestedValue: 'Other' }, { client: T1 })),
    [409, 'CORRECTION_ALREADY_PENDING']);
  eq('a field that decides what you may book cannot be corrected',
    sig(await POST('/api/me/profile/corrections', { fieldName: 'priority_tier', requestedValue: '1' }, { client: T1 })),
    [400, 'INVALID_FIELD']);
  eq('a non-photographer cannot file against the photo bib field',
    sig(await POST('/api/me/profile/corrections', { fieldName: 'photo_bib_number', requestedValue: '9' }, { client: T1 })),
    [403, 'PHOTO_BIB_NOT_ELIGIBLE']);
  eq('an empty value is refused',
    sig(await POST('/api/me/profile/corrections', { fieldName: 'full_name', requestedValue: '   ' }, { client: T1 })),
    [400, 'VALUE_REQUIRED']);
  eq('a client sees only their own requests',
    (await GET('/api/me/profile/corrections', { client: T2 })).body.corrections.length, 0);

  const desk = await POST('/api/desk/profile/corrections',
    { accreditationNumber: ACR_1, fieldName: 'full_name', requestedValue: 'A. Reporter' },
    { volunteer: true });
  eq('a desk volunteer raises one on a client\'s behalf', desk.status, 201);
  eq('...recorded as coming from the desk', desk.body.correction.submittedByRole, 'desk');
  eq('the desk cannot raise one for an unknown client',
    sig(await POST('/api/desk/profile/corrections',
      { accreditationNumber: 'ACR-GHOST', fieldName: 'full_name', requestedValue: 'X' }, { volunteer: true })),
    [404, 'CLIENT_NOT_FOUND']);
  eq('an unauthenticated caller cannot reach the desk endpoint',
    (await POST('/api/desk/profile/corrections', { accreditationNumber: ACR_1 })).status, 401);
  eq('a client token does not open the desk endpoint',
    (await POST('/api/desk/profile/corrections', { accreditationNumber: ACR_1 }, { client: T1 })).status, 401);

  eq('the admin queue shows both pending requests',
    (await GET('/api/admin/profile/corrections?status=PENDING', { admin: true })).body.corrections.length, 2);

  const approved = await POST(`/api/admin/profile/corrections/${cor1.body.correction.id}/decision`,
    { status: 'APPROVED', reviewNote: 'confirmed with the agency' }, { admin: true });
  eq('an admin approves it', [approved.status, approved.body.correction.status], [200, 'APPROVED']);
  eq('...and the profile is changed in the same transaction',
    (await GET('/api/me/profile', { client: T1 })).body.profile.organization, 'Example Wire Service');
  eq('deciding it twice is refused',
    sig(await POST(`/api/admin/profile/corrections/${cor1.body.correction.id}/decision`,
      { status: 'REJECTED' }, { admin: true })), [404, 'CORRECTION_NOT_PENDING']);
  eq('an unknown decision is refused',
    sig(await POST(`/api/admin/profile/corrections/${desk.body.correction.id}/decision`,
      { status: 'MAYBE' }, { admin: true })), [400, 'INVALID_STATUS']);

  const rejected = await POST(`/api/admin/profile/corrections/${desk.body.correction.id}/decision`,
    { status: 'REJECTED', reviewNote: 'spelling as accredited' }, { admin: true });
  eq('rejecting leaves the profile alone',
    [rejected.body.correction.status, (await GET('/api/me/profile', { client: T1 })).body.profile.fullName],
    ['REJECTED', 'A Reporter']);
  eq('a settled request frees the field for a new one',
    (await POST('/api/me/profile/corrections',
      { fieldName: 'organization', requestedValue: 'Example Wire Co' }, { client: T1 })).status, 201);

  // -------------------------------------------------------------------------
  section('matches and inventory');

  const kickoff = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const matchRes = await POST('/api/admin/matches', {
    matchCode: 'afc-m01', homeTeam: 'KSA', awayTeam: 'JPN',
    venueId, matchDate: '2027-01-12', kickoffAt: kickoff,
  }, { admin: true });
  eq('an admin creates a match', matchRes.status, 201);
  eq('...with the match code upper-cased', matchRes.body.match.matchCode, 'AFC-M01');
  const MATCH = matchRes.body.match.id;

  eq('a duplicate match code is refused',
    sig(await POST('/api/admin/matches', { matchCode: 'AFC-M01', venueId, matchDate: '2027-01-13' }, { admin: true })),
    [409, 'MATCH_CODE_TAKEN']);
  eq('a malformed match date is refused',
    (await POST('/api/admin/matches', { matchCode: 'AFC-M09', venueId, matchDate: '12 Jan' }, { admin: true })).status, 400);
  eq('an unknown booking status is refused',
    (await POST('/api/admin/matches',
      { matchCode: 'AFC-M08', venueId, matchDate: '2027-01-13', bookingStatus: 'MAYBE' }, { admin: true })).status, 400);

  const tribune = await POST(`/api/admin/matches/${MATCH}/inventory`, {
    inventoryType: 'MEDIA_TRIBUNE', sectionOrZone: 'North', positionCode: 'block-a',
    allowedCategories: ['MMC'], minPriorityTier: 3, capacity: 2,
  }, { admin: true });
  eq('an admin adds a tribune block', tribune.status, 201);
  eq('...with its position code upper-cased', tribune.body.spot.positionCode, 'BLOCK-A');
  eq('...and the venue defaulted from the match', tribune.body.spot.venueId, venueId);
  const TRIBUNE = tribune.body.spot.id;

  eq('a duplicate position code for the same match and type is refused',
    sig(await POST(`/api/admin/matches/${MATCH}/inventory`,
      { inventoryType: 'MEDIA_TRIBUNE', positionCode: 'BLOCK-A', capacity: 1 }, { admin: true })),
    [409, 'SPOT_EXISTS']);
  eq('an unknown inventory type is refused',
    (await POST(`/api/admin/matches/${MATCH}/inventory`,
      { inventoryType: 'HOSPITALITY_BOX', positionCode: 'H-1' }, { admin: true })).status, 400);
  eq('a capacity below one is refused',
    (await POST(`/api/admin/matches/${MATCH}/inventory`,
      { inventoryType: 'MEDIA_TRIBUNE', positionCode: 'BLOCK-Z', capacity: 0 }, { admin: true })).status, 400);
  eq('inventory on an unknown match is refused',
    sig(await POST('/api/admin/matches/MT-GHOST/inventory',
      { inventoryType: 'MEDIA_TRIBUNE', positionCode: 'B-1' }, { admin: true })), [404, 'MATCH_NOT_FOUND']);

  const photoSpot = await POST(`/api/admin/matches/${MATCH}/inventory`, {
    inventoryType: 'PITCH_PHOTO_POSITION', positionCode: 'P-01', capacity: 1,
  }, { admin: true });
  const PHOTO = photoSpot.body.spot.id;
  const blockB = await POST(`/api/admin/matches/${MATCH}/inventory`, {
    inventoryType: 'MEDIA_TRIBUNE', positionCode: 'BLOCK-B',
    allowedCategories: ['MMC'], minPriorityTier: 3, capacity: 2,
  }, { admin: true });
  const BLOCK_B = blockB.body.spot.id;
  const tierSpot = await POST(`/api/admin/matches/${MATCH}/inventory`, {
    inventoryType: 'MEDIA_TRIBUNE', positionCode: 'BLOCK-VIP', capacity: 4, minPriorityTier: 1,
  }, { admin: true });
  const VIP = tierSpot.body.spot.id;

  // -------------------------------------------------------------------------
  section('what a client is shown');

  eq('the match list needs a client session', (await GET('/api/matches')).status, 401);
  eq('a client sees the match', (await GET('/api/matches', { client: T1 })).body.matches.length, 1);
  eq('...and can filter by date',
    (await GET('/api/matches?date=2027-01-12', { client: T1 })).body.matches.length, 1);
  eq('...and a date with no match returns nothing',
    (await GET('/api/matches?date=2027-02-02', { client: T1 })).body.matches.length, 0);

  const inv1 = await GET(`/api/matches/${MATCH}/inventory`, { client: T1 });
  eq('a non-photographer is not offered pitch photo positions',
    inv1.body.inventory.map((s) => s.positionCode).sort(), ['BLOCK-A', 'BLOCK-B', 'BLOCK-VIP']);
  eq('...and each spot reports its remaining capacity',
    inv1.body.inventory.find((s) => s.positionCode === 'BLOCK-A').remaining, 2);
  const inv2 = await GET(`/api/matches/${MATCH}/inventory`, { client: T2 });
  eq('a photographer is offered all three',
    inv2.body.inventory.map((s) => s.positionCode).sort(), ['BLOCK-A', 'BLOCK-B', 'BLOCK-VIP', 'P-01']);
  eq('inventory for an unknown match is not found',
    sig(await GET('/api/matches/MT-GHOST/inventory', { client: T1 })), [404, 'MATCH_NOT_FOUND']);

  // -------------------------------------------------------------------------
  section('bookings and every eligibility gate');

  eq('a booking with no position is refused',
    sig(await POST('/api/bookings', { matchId: MATCH }, { client: T1 })), [400, 'MISSING_FIELDS']);
  eq('a booking on an unknown match is refused',
    sig(await POST('/api/bookings', { matchId: 'MT-GHOST', inventoryId: TRIBUNE }, { client: T1 })),
    [404, 'MATCH_NOT_FOUND']);
  eq('a booking on an unknown position is refused',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: 'INV-GHOST' }, { client: T1 })),
    [404, 'SPOT_NOT_FOUND']);

  const b1 = await POST('/api/bookings', { matchId: MATCH, inventoryId: TRIBUNE }, { client: T1 });
  eq('an eligible client books a tribune seat', b1.status, 201);
  eq('...taking the first slot', b1.body.booking.slotIndex, 0);
  eq('...with the tier snapshotted at booking time', b1.body.booking.prioritySnapshot, 2);
  eq('the remaining count drops',
    (await GET(`/api/matches/${MATCH}/inventory`, { client: T1 }))
      .body.inventory.find((s) => s.positionCode === 'BLOCK-A').remaining, 1);

  eq('the same client cannot take a second seat in the same match',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: TRIBUNE }, { client: T1 })),
    [409, 'ALREADY_BOOKED']);
  eq('...nor another block of the same type they are equally eligible for',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: BLOCK_B }, { client: T1 })),
    [409, 'ALREADY_BOOKED']);

  eq('a category outside the allow-list is refused',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: TRIBUNE }, { client: T2 })),
    [403, 'CATEGORY_NOT_ELIGIBLE']);

  const b2 = await POST('/api/bookings', { matchId: MATCH, inventoryId: PHOTO }, { client: T2 });
  eq('a photographer takes the pitch position', b2.status, 201);
  eq('a photographer may also hold a tribune seat, being a different type',
    (await POST('/api/bookings', { matchId: MATCH, inventoryId: VIP }, { client: T2 })).status, 201);

  // Filtering the photo position out of the client's list is presentation. The
  // POST has to refuse it on its own, which is what this checks.
  await POST('/api/bookings', { matchId: MATCH, inventoryId: PHOTO }, { client: T1 });
  eq('a non-photographer is refused a pitch position even by direct request',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: PHOTO }, { client: T1 })),
    [403, 'PHOTO_BIB_NOT_ELIGIBLE']);

  // Tier 2 cannot reach a tier-1 block. Priority is a RANK: lower is higher.
  await DEL(`/api/bookings/${b1.body.booking.id}`, { client: T1 });
  eq('a weaker tier cannot book a higher-priority block',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: VIP }, { client: T1 })),
    [403, 'PRIORITY_NOT_ELIGIBLE']);

  const b1b = await POST('/api/bookings', { matchId: MATCH, inventoryId: TRIBUNE }, { client: T1 });
  eq('the cancelled seat can be re-booked', b1b.status, 201);
  eq('...reusing the freed slot rather than growing past capacity', b1b.body.booking.slotIndex, 0);

  eq('a client sees only their own bookings',
    (await GET('/api/bookings', { client: T2 })).body.bookings
      .every((b) => b.accreditationNumber === ACR_2), true);
  eq('one client cannot cancel another\'s booking',
    sig(await DEL(`/api/bookings/${b2.body.booking.id}`, { client: T1 })), [404, 'BOOKING_NOT_FOUND']);
  eq('cancelling a booking twice is refused',
    sig(await DEL(`/api/bookings/${b1.body.booking.id}`, { client: T1 })), [404, 'BOOKING_NOT_FOUND']);

  // Capacity: fill the block, then check the overflow answer.
  await PUT(`/api/admin/client-profiles/${ACR_2}`, { category: 'MMC' }, { admin: true });
  const login2b = await POST('/api/auth/login', { email: EMAIL_2, accreditationNumber: ACR_2 });
  await DEL(`/api/bookings/${b2.body.booking.id}`, { client: login2b.body.token });
  eq('an admin sees every booking',
    (await GET(`/api/admin/bookings?matchId=${MATCH}`, { admin: true })).body.bookings.length >= 1, true);

  eq('capacity cannot be cut below what is already booked',
    sig(await PUT(`/api/admin/inventory/${TRIBUNE}`, { capacity: 0 }, { admin: true })), [400, null]);
  const grow = await PUT(`/api/admin/inventory/${TRIBUNE}`, { capacity: 1 }, { admin: true });
  eq('capacity may be cut to exactly what is booked', grow.status, 200);

  // Match window: a locked match takes no more bookings.
  await PUT(`/api/admin/matches/${MATCH}`, { bookingStatus: 'LOCKED' }, { admin: true });
  eq('a locked match refuses new bookings',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: VIP }, { client: T2 })),
    [409, 'MATCH_LOCKED']);
  await PUT(`/api/admin/matches/${MATCH}`, { bookingStatus: 'OPEN' }, { admin: true });

  // A match that has kicked off takes no more bookings either.
  await PUT(`/api/admin/matches/${MATCH}`, { kickoffAt: '2020-01-01T12:00:00.000Z' }, { admin: true });
  eq('a match that has started refuses new bookings',
    sig(await POST('/api/bookings', { matchId: MATCH, inventoryId: VIP }, { client: T2 })),
    [409, 'MATCH_STARTED']);
  await PUT(`/api/admin/matches/${MATCH}`, { kickoffAt: kickoff }, { admin: true });

  // -------------------------------------------------------------------------
  section('VAPPs and the parking quota');

  eq('a VAPP with no zone is refused',
    sig(await POST('/api/vapps', { matchId: MATCH }, { client: T1 })), [400, 'ZONE_REQUIRED']);
  eq('a VAPP on an unknown match is refused',
    sig(await POST('/api/vapps', { matchId: 'MT-GHOST', parkingZoneCode: 'P1' }, { client: T1 })),
    [404, 'MATCH_NOT_FOUND']);

  const quota = await PUT('/api/admin/vapps/quotas',
    { matchId: MATCH, parkingZoneCode: 'p1', category: '', allocatedLimit: 1 }, { admin: true });
  eq('an admin sets a zone-wide quota', [quota.status, quota.body.quota.allocatedLimit], [200, 1]);
  eq('a negative quota is refused',
    (await PUT('/api/admin/vapps/quotas',
      { matchId: MATCH, parkingZoneCode: 'P1', allocatedLimit: -1 }, { admin: true })).status, 400);

  const v1 = await POST('/api/vapps',
    { matchId: MATCH, parkingZoneCode: 'P1', vehiclePlate: 'ABC-123', notes: 'crew van' }, { client: T1 });
  eq('a client requests a permit', [v1.status, v1.body.vapp.status], [201, 'PENDING']);
  eq('...and the venue is taken from the match, not the request',
    v1.body.vapp.venueId, venueId);
  eq('the same client cannot hold two live permits for one match',
    sig(await POST('/api/vapps', { matchId: MATCH, parkingZoneCode: 'P2' }, { client: T1 })),
    [409, 'VAPP_ALREADY_ACTIVE']);
  eq('another client hits the exhausted quota',
    sig(await POST('/api/vapps', { matchId: MATCH, parkingZoneCode: 'P1' }, { client: T2 })),
    [409, 'VAPP_QUOTA_EXHAUSTED']);

  eq('an admin sees the pending queue',
    (await GET(`/api/admin/vapps?status=PENDING&matchId=${MATCH}`, { admin: true })).body.vapps.length, 1);
  const vDecided = await POST(`/api/admin/vapps/${v1.body.vapp.id}/decision`,
    { status: 'APPROVED', decisionNote: 'zone P1 bay 14' }, { admin: true });
  eq('an admin approves it', [vDecided.status, vDecided.body.vapp.status], [200, 'APPROVED']);
  eq('deciding it twice is refused',
    sig(await POST(`/api/admin/vapps/${v1.body.vapp.id}/decision`, { status: 'REJECTED' }, { admin: true })),
    [404, 'VAPP_NOT_PENDING']);
  eq('an unknown decision is refused',
    sig(await POST(`/api/admin/vapps/${v1.body.vapp.id}/decision`, { status: 'MAYBE' }, { admin: true })),
    [400, 'INVALID_STATUS']);
  eq('an approved permit still counts against the quota',
    sig(await POST('/api/vapps', { matchId: MATCH, parkingZoneCode: 'P1' }, { client: T2 })),
    [409, 'VAPP_QUOTA_EXHAUSTED']);
  eq('an approved permit can no longer be cancelled by the client',
    sig(await DEL(`/api/vapps/${v1.body.vapp.id}`, { client: T1 })), [404, 'VAPP_NOT_FOUND']);

  await PUT('/api/admin/vapps/quotas',
    { matchId: MATCH, parkingZoneCode: 'P1', category: '', allocatedLimit: 5 }, { admin: true });
  const v2 = await POST('/api/vapps', { matchId: MATCH, parkingZoneCode: 'P1' }, { client: T2 });
  eq('raising the quota lets the next client through', v2.status, 201);
  eq('one client cannot cancel another\'s permit',
    sig(await DEL(`/api/vapps/${v2.body.vapp.id}`, { client: T1 })), [404, 'VAPP_NOT_FOUND']);
  eq('cancelling a pending permit of your own works',
    (await DEL(`/api/vapps/${v2.body.vapp.id}`, { client: T2 })).status, 200);
  const v3 = await POST('/api/vapps', { matchId: MATCH, parkingZoneCode: 'P1' }, { client: T2 });
  eq('...and frees the slot for a fresh request', v3.status, 201);

  // Lowering the quota under a waiting request: approval is checked again.
  await PUT('/api/admin/vapps/quotas',
    { matchId: MATCH, parkingZoneCode: 'P1', category: '', allocatedLimit: 1 }, { admin: true });
  eq('approving past a quota lowered after the request is refused',
    sig(await POST(`/api/admin/vapps/${v3.body.vapp.id}/decision`, { status: 'APPROVED' }, { admin: true })),
    [409, 'VAPP_QUOTA_EXHAUSTED']);
  eq('...and the request stays pending',
    (await GET(`/api/admin/vapps?status=PENDING&matchId=${MATCH}`, { admin: true })).body.vapps
      .some((v) => v.id === v3.body.vapp.id), true);
  await PUT('/api/admin/vapps/quotas',
    { matchId: MATCH, parkingZoneCode: 'P1', category: '', allocatedLimit: 2 }, { admin: true });
  eq('...until the quota has room for it',
    (await POST(`/api/admin/vapps/${v3.body.vapp.id}/decision`, { status: 'APPROVED' }, { admin: true })).status, 200);
  eq('a client sees only their own permits',
    (await GET('/api/vapps', { client: T1 })).body.vapps.every((v) => v.accreditationNumber === ACR_1), true);

  // -------------------------------------------------------------------------
  section('news documents (PDF / Word)');

  const article = await POST('/api/news', {
    title: 'Matchday media note', body: 'Please collect bibs by 17:00.', category: 'Announcement',
  }, { admin: true });
  eq('an editor publishes a news item', article.status, 201);
  const NEWS = article.body.id;

  eq('uploading a document needs a key', (await POST(`/api/news/${NEWS}/attachments`, {
    name: 'notes.pdf', type: 'application/pdf', dataBase64: b64(PDF_BYTES),
  })).status, 401);

  const up = await POST(`/api/news/${NEWS}/attachments`, {
    name: 'Match notes.pdf', type: 'application/pdf', dataBase64: b64(PDF_BYTES),
  }, { editor: true });
  eq('the editor key uploads a PDF', up.status, 201);
  eq('...and gets back metadata with a download URL, not the bytes',
    [up.body.kind, up.body.name, up.body.type, up.body.size, up.body.content],
    ['document', 'Match notes.pdf', 'application/pdf', PDF_BYTES.length, undefined]);
  eq('...whose URL is built from the article and the attachment id',
    up.body.url, `/api/news/${NEWS}/attachments/${up.body.id}`);
  const ATT = up.body.id;

  const dl = await rawGet(up.body.url);
  eq('the document downloads', dl.status, 200);
  eq('...with the right content type and length',
    [dl.headers['content-type'], Number(dl.headers['content-length'])],
    ['application/pdf', PDF_BYTES.length]);
  eq('...byte for byte, binary included', dl.buffer.equals(PDF_BYTES), true);
  ok('...named in the Content-Disposition, twice over',
    /filename="Match notes\.pdf"/.test(dl.headers['content-disposition'] || '')
    && /filename\*=UTF-8''Match%20notes\.pdf/.test(dl.headers['content-disposition'] || ''),
    dl.headers['content-disposition']);
  ok('...and a PDF opens inline', /^inline;/.test(dl.headers['content-disposition'] || ''));
  eq('...with sniffing turned off', dl.headers['x-content-type-options'], 'nosniff');
  ok('...and an ETag from the checksum', !!dl.headers.etag, dl.headers.etag);
  ok('?download=1 forces a download instead',
    /^attachment;/.test((await rawGet(up.body.url + '?download=1')).headers['content-disposition'] || ''));

  eq('the URL cannot be rewritten to another article\'s documents',
    (await rawGet(`/api/news/NW-SOMEONE-ELSE/attachments/${ATT}`)).status, 404);
  eq('an unknown attachment id is not found',
    (await rawGet(`/api/news/${NEWS}/attachments/ATT-GHOST`)).status, 404);

  const feed = await GET('/api/news');
  const inFeed = feed.body.find((n) => n.id === NEWS);
  eq('the feed carries the document entry, so the client needs no second call',
    inFeed.attachments.map((a) => [a.kind, a.id, a.url]), [['document', ATT, up.body.url]]);

  // Saving the article by posting the feed back must not disturb the documents.
  const echoed = await PUT(`/api/news/${NEWS}`, {
    title: 'Matchday media note (updated)', attachments: inFeed.attachments,
  }, { editor: true });
  eq('echoing the feed back on save is harmless', echoed.status, 200);
  eq('...and the document survives it',
    echoed.body.attachments.map((a) => a.id), [ATT]);

  // The stored rows are the authority, so a forged entry cannot take hold.
  const forged = await PUT(`/api/news/${NEWS}`, {
    attachments: [
      { kind: 'document', id: 'ATT-FORGED', name: 'payroll.pdf', type: 'application/pdf',
        url: 'https://evil.example.test/payroll.pdf' },
    ],
  }, { editor: true });
  eq('a forged document entry is dropped, not stored',
    forged.body.attachments.map((a) => [a.id, a.url]), [[ATT, up.body.url]]);

  eq('a Word document named .pdf is refused',
    sig(await POST(`/api/news/${NEWS}/attachments`, {
      name: 'release.pdf', type: 'application/pdf', dataBase64: b64(DOCX_BYTES),
    }, { editor: true })), [400, 'FILE_TYPE_MISMATCH']);
  eq('a PDF named .docx is refused too',
    sig(await POST(`/api/news/${NEWS}/attachments`, {
      name: 'release.docx', type: DOCX_MIME, dataBase64: b64(PDF_BYTES),
    }, { editor: true })), [400, 'FILE_TYPE_MISMATCH']);
  eq('a plain zip cannot pass as a .docx',
    sig(await POST(`/api/news/${NEWS}/attachments`, {
      name: 'release.docx', type: DOCX_MIME, dataBase64: b64(ZIP_BYTES),
    }, { editor: true })), [400, 'UNSUPPORTED_FILE_TYPE']);
  eq('an image is not a document',
    sig(await POST(`/api/news/${NEWS}/attachments`, {
      name: 'photo.pdf', type: 'application/pdf',
      dataBase64: b64(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    }, { editor: true })), [400, 'UNSUPPORTED_FILE_TYPE']);
  eq('an empty upload is refused',
    sig(await POST(`/api/news/${NEWS}/attachments`, { name: 'a.pdf' }, { editor: true })),
    [400, 'FILE_REQUIRED']);
  eq('attaching to an unknown article is not found',
    sig(await POST('/api/news/NW-GHOST/attachments', {
      name: 'a.pdf', type: 'application/pdf', dataBase64: b64(PDF_BYTES),
    }, { editor: true })), [404, 'NEWS_NOT_FOUND']);

  const legacyDoc = await POST(`/api/news/${NEWS}/attachments`, {
    name: 'Appendix.doc', type: 'application/msword', dataBase64: b64(DOC_BYTES),
  }, { editor: true });
  eq('a legacy .doc is accepted', legacyDoc.status, 201);
  ok('...and downloads as an attachment, since there is nothing to open it inline',
    /^attachment;/.test((await rawGet(legacyDoc.body.url)).headers['content-disposition'] || ''));

  eq('both documents are listed', (await GET(`/api/news/${NEWS}/attachments`)).body.map((a) => a.name),
    ['Match notes.pdf', 'Appendix.doc']);

  // Fill the remaining slots and confirm the cap.
  for (let i = 0; i < 4; i += 1) {
    await POST(`/api/news/${NEWS}/attachments`, {
      name: `Extra ${i}.pdf`, type: 'application/pdf', dataBase64: b64(PDF_BYTES),
    }, { editor: true });
  }
  eq('a seventh document is refused',
    sig(await POST(`/api/news/${NEWS}/attachments`, {
      name: 'Too many.pdf', type: 'application/pdf', dataBase64: b64(PDF_BYTES),
    }, { editor: true })), [400, 'TOO_MANY_ATTACHMENTS']);

  eq('deleting a document needs a key',
    (await DEL(`/api/news/${NEWS}/attachments/${legacyDoc.body.id}`)).status, 401);
  eq('the editor deletes one', (await DEL(`/api/news/${NEWS}/attachments/${legacyDoc.body.id}`, { editor: true })).status, 200);
  eq('...and it is gone from the download URL',
    (await rawGet(legacyDoc.body.url)).status, 404);
  eq('...and from the feed entry',
    (await GET('/api/news')).body.find((n) => n.id === NEWS).attachments.some((a) => a.id === legacyDoc.body.id),
    false);
  eq('deleting it twice is a miss',
    (await DEL(`/api/news/${NEWS}/attachments/${legacyDoc.body.id}`, { editor: true })).status, 404);

  // Deleting the article has to take its stored bytes with it.
  eq('the article is deleted', (await DEL(`/api/news/${NEWS}`, { admin: true })).status, 200);
  eq('...and its documents are no longer downloadable', (await rawGet(up.body.url)).status, 404);

  // -------------------------------------------------------------------------
  section('training schedule');

  const trainingVenue = await POST('/api/locations',
    { name: 'Training Site A', type: 'Training', zone: 'North' }, { admin: true });
  eq('a training site is created', trainingVenue.status, 201);
  const TRAIN_VENUE = trainingVenue.body.id;

  eq('the schedule is public to read', (await GET('/api/training-schedule')).status, 200);
  eq('writing to it needs a key',
    (await POST('/api/training-schedule', { date: '2027-01-11', teamName: 'KSA', locationId: TRAIN_VENUE })).status,
    401);

  const base = { date: '2027-01-11', startTime: '09:00', endTime: '10:30', teamName: 'KSA', locationId: TRAIN_VENUE };
  eq('a bad date is refused', (await POST('/api/training-schedule', { ...base, date: '11/01/2027' }, { editor: true })).status, 400);
  eq('a bad clock time is refused', (await POST('/api/training-schedule', { ...base, startTime: '9am' }, { editor: true })).status, 400);
  eq('an end before the start is refused', (await POST('/api/training-schedule', { ...base, endTime: '08:00' }, { editor: true })).status, 400);
  eq('a nameless team is refused', (await POST('/api/training-schedule', { ...base, teamName: '' }, { editor: true })).status, 400);
  eq('an unknown access type is refused', (await POST('/api/training-schedule', { ...base, accessType: 'SOMETIMES' }, { editor: true })).status, 400);
  eq('an unknown venue is refused', (await POST('/api/training-schedule', { ...base, locationId: 'VEN-GHOST' }, { editor: true })).status, 400);
  eq('a stadium is not a training site',
    (await POST('/api/training-schedule', { ...base, locationId: venueId }, { editor: true })).status, 400);

  const session1 = await POST('/api/training-schedule',
    { ...base, accessType: 'FIRST_15_MIN', notes: 'closed after 15 minutes' }, { editor: true });
  eq('a valid session is created', session1.status, 201);
  eq('...with the access type it was given', session1.body.accessType, 'FIRST_15_MIN');
  eq('...and defaults to SCHEDULED', session1.body.status, 'SCHEDULED');
  const SESSION = session1.body.id;

  await POST('/api/training-schedule',
    { date: '2027-01-11', startTime: '14:00', teamName: 'JPN', locationId: TRAIN_VENUE }, { editor: true });
  await POST('/api/training-schedule',
    { date: '2027-01-12', startTime: '09:00', teamName: 'KSA', locationId: TRAIN_VENUE }, { editor: true });

  eq('the schedule is ordered by date then time',
    (await GET('/api/training-schedule')).body.map((s) => [s.date, s.startTime]),
    [['2027-01-11', '09:00'], ['2027-01-11', '14:00'], ['2027-01-12', '09:00']]);
  eq('?date narrows it to one day',
    (await GET('/api/training-schedule?date=2027-01-12')).body.map((s) => s.teamName), ['KSA']);
  eq('?team narrows it to one team',
    (await GET('/api/training-schedule?team=JPN')).body.map((s) => s.date), ['2027-01-11']);
  eq('?locationId narrows it to one site',
    (await GET(`/api/training-schedule?locationId=${TRAIN_VENUE}`)).body.length, 3);
  eq('a malformed ?date is refused rather than ignored',
    (await GET('/api/training-schedule?date=tomorrow')).status, 400);

  const moved = await PUT(`/api/training-schedule/${SESSION}`,
    { status: 'MOVED', notes: 'moved to pitch 2' }, { editor: true });
  eq('a partial save patches what it names', [moved.body.status, moved.body.notes], ['MOVED', 'moved to pitch 2']);
  eq('...and leaves the rest of the row alone',
    [moved.body.teamName, moved.body.startTime, moved.body.accessType], ['KSA', '09:00', 'FIRST_15_MIN']);
  eq('a partial save is still validated as a whole',
    (await PUT(`/api/training-schedule/${SESSION}`, { endTime: '08:00' }, { editor: true })).status, 400);
  eq('an unknown session is not found',
    (await PUT('/api/training-schedule/TRS-GHOST', { status: 'CANCELLED' }, { editor: true })).status, 404);

  eq('a session is deleted', (await DEL(`/api/training-schedule/${SESSION}`, { editor: true })).status, 200);
  eq('...and deleting it twice is a miss', (await DEL(`/api/training-schedule/${SESSION}`, { editor: true })).status, 404);

  // -------------------------------------------------------------------------
  section('shuttle timetable, departure tracking and service status');

  eq('a departure with a bad time is refused', (await POST('/api/transport', {
    route: 'MMC ⇄ Stadium', to: 'Stadium', departures: [{ time: 'half eight' }],
  }, { editor: true })).status, 400);
  eq('two departures with the same id are refused', (await POST('/api/transport', {
    route: 'MMC ⇄ Stadium', to: 'Stadium',
    departures: [{ id: 'D1', time: '08:30' }, { id: 'D1', time: '09:00' }],
  }, { editor: true })).status, 400);

  const shuttle = await POST('/api/transport', {
    route: 'MMC ⇄ Stadium 1', type: 'Stadium', from: 'MMC', to: 'Stadium 1',
    departures: [{ time: '09:00' }, { time: '08:30', note: 'extra bus' }],
  }, { editor: true });
  eq('a route with a timetable is created', shuttle.status, 201);
  eq('...sorted by time, with ids derived from it',
    shuttle.body.departures.map((d) => [d.id, d.time]), [['DEP-0830', '08:30'], ['DEP-0900', '09:00']]);
  eq('...and starts on time', [shuttle.body.status, shuttle.body.statusNote], ['ON_TIME', '']);
  const ROUTE = shuttle.body.id;
  const DEP = 'DEP-0830';

  eq('tracking needs a push endpoint',
    (await POST('/api/transport/subscriptions', { routeId: ROUTE, departureId: DEP })).status, 400);
  eq('an unregistered browser cannot track a departure',
    sig(await POST('/api/transport/subscriptions', {
      endpoint: DEAD_PUSH + 'ghost', routeId: ROUTE, departureId: DEP, date: '2027-01-11',
    })), [400, 'UNKNOWN_PUSH_ENDPOINT']);

  const EP1 = DEAD_PUSH + 'aaa';
  const EP2 = DEAD_PUSH + 'bbb';
  for (const endpoint of [EP1, EP2]) {
    const sub = await POST('/api/push/subscribe', { endpoint, keys: { p256dh: 'k', auth: 'a' } });
    eq('a browser registers for push', sub.status, 201);
  }

  eq('an unknown route is not found',
    (await POST('/api/transport/subscriptions', { endpoint: EP1, routeId: 'TR-GHOST', departureId: DEP })).status, 404);
  eq('a departure that is not on the timetable is refused',
    sig(await POST('/api/transport/subscriptions', { endpoint: EP1, routeId: ROUTE, departureId: 'DEP-2359' })),
    [404, 'DEPARTURE_NOT_FOUND']);
  eq('a lead time outside 1-120 minutes is refused',
    (await POST('/api/transport/subscriptions', {
      endpoint: EP1, routeId: ROUTE, departureId: DEP, leadMinutes: 600,
    })).status, 400);

  const track = await POST('/api/transport/subscriptions', {
    endpoint: EP1, routeId: ROUTE, departureId: DEP, date: '2027-01-11', leadMinutes: 20,
  });
  eq('a browser tracks a departure', track.status, 201);
  eq('...recording the departure time from the timetable, not the request',
    [track.body.departureTime, track.body.leadMinutes], ['08:30', 20]);

  const retrack = await POST('/api/transport/subscriptions', {
    endpoint: EP1, routeId: ROUTE, departureId: DEP, date: '2027-01-11', leadMinutes: 5,
  });
  eq('re-tracking the same departure updates in place', retrack.body.id, track.body.id);
  eq('...with the new lead time', retrack.body.leadMinutes, 5);

  const attributed = await POST('/api/transport/subscriptions', {
    endpoint: EP2, routeId: ROUTE, departureId: 'DEP-0900', date: '2027-01-11',
  }, { client: T2 });
  eq('a signed-in client has their tracking attributed', attributed.body.accreditationNumber, ACR_2);
  eq('...while an anonymous browser does not', track.body.accreditationNumber, null);

  eq('a browser sees only its own tracking',
    (await GET(`/api/transport/subscriptions?endpoint=${encodeURIComponent(EP1)}`)).body.map((s) => s.departureId),
    [DEP]);
  eq('...narrowed by date when asked',
    (await GET(`/api/transport/subscriptions?endpoint=${encodeURIComponent(EP1)}&date=2027-01-12`)).body.length, 0);
  eq('listing without an endpoint is refused', (await GET('/api/transport/subscriptions')).status, 400);

  eq('untracking needs the endpoint', (await DEL(`/api/transport/subscriptions/${track.body.id}`)).status, 400);
  eq('one browser cannot untrack another\'s departure',
    (await DEL(`/api/transport/subscriptions/${attributed.body.id}?endpoint=${encodeURIComponent(EP1)}`)).status, 404);

  // -- service status
  eq('publishing a status needs a key',
    (await POST(`/api/admin/transport/${ROUTE}/status`, { status: 'DELAYED' })).status, 401);
  eq('an unknown status is refused',
    (await POST(`/api/admin/transport/${ROUTE}/status`, { status: 'LATE-ISH' }, { editor: true })).status, 400);
  eq('an unknown route is not found',
    (await POST('/api/admin/transport/TR-GHOST/status', { status: 'DELAYED' }, { editor: true })).status, 404);

  const delayed = await POST(`/api/admin/transport/${ROUTE}/status`,
    { status: 'delayed', statusNote: 'Road closure on the ring road' }, { editor: true });
  eq('a delay is published', delayed.status, 200);
  eq('...with the status upper-cased and the note kept',
    [delayed.body.status, delayed.body.statusNote], ['DELAYED', 'Road closure on the ring road']);
  ok('...and stamped', !!delayed.body.statusUpdatedAt, delayed.body.statusUpdatedAt);
  // Both subscriptions are for a future date, so only today's trackers are
  // addressed — which here is none, and the edit still succeeds.
  ok('...reporting what the push attempt did, without ever failing the edit',
    delayed.body.push && typeof delayed.body.push.total === 'number', delayed.body.push);
  eq('the public feed shows the delay',
    (await GET('/api/transport')).body.find((r) => r.id === ROUTE).status, 'DELAYED');
  eq('...and still shows the timetable',
    (await GET('/api/transport')).body.find((r) => r.id === ROUTE).departures.length, 2);

  // A tracker for today, so the push path really runs.
  const todayTrack = await POST('/api/transport/subscriptions',
    { endpoint: EP1, routeId: ROUTE, departureId: 'DEP-0900' });
  eq('tracking defaults to today when no date is given', todayTrack.status, 201);
  const cancelled = await POST(`/api/admin/transport/${ROUTE}/status`,
    { status: 'CANCELLED', statusNote: 'No service' }, { editor: true });
  eq('cancelling the route reaches today\'s tracker', cancelled.body.push.total, 1);
  eq('...and the send fails against a closed port, which is reported not thrown',
    [cancelled.body.push.sent, cancelled.body.push.failed], [0, 1]);
  eq('publishing the same status again notifies nobody a second time',
    (await POST(`/api/admin/transport/${ROUTE}/status`, { status: 'CANCELLED' }, { editor: true })).body.push.total, 0);
  eq('...while a change does notify again',
    (await POST(`/api/admin/transport/${ROUTE}/status`, { status: 'ON_TIME' }, { editor: true })).body.push.total, 1);

  eq('a browser untracks its own departure',
    (await DEL(`/api/transport/subscriptions/${todayTrack.body.id}?endpoint=${encodeURIComponent(EP1)}`)).status, 200);
  eq('...and untracking it twice is a miss',
    (await DEL(`/api/transport/subscriptions/${todayTrack.body.id}?endpoint=${encodeURIComponent(EP1)}`)).status, 404);

  // Unsubscribing from push must take the tracking with it.
  eq('a browser unsubscribes from push',
    (await POST('/api/push/unsubscribe', { endpoint: EP1 })).status, 200);
  eq('...and its departure tracking goes with it',
    (await GET(`/api/transport/subscriptions?endpoint=${encodeURIComponent(EP1)}`)).body.length, 0);

  // -------------------------------------------------------------------------
  section('meal vouchers and match tickets live behind My Hub');

  eq('the public voucher form is closed', sig(await POST('/api/vouchers', { email: 'x@example.com' })), [401, 'HUB_SIGNIN_REQUIRED']);
  eq('...and so is the public voucher list', sig(await GET('/api/vouchers/active?email=x%40example.com')), [401, 'HUB_SIGNIN_REQUIRED']);
  eq('My Hub vouchers need a session', sig(await GET('/api/me/vouchers')), [401, 'CLIENT_AUTH_REQUIRED']);
  eq('...and issuing one does too', sig(await POST('/api/me/vouchers', {})), [401, 'CLIENT_AUTH_REQUIRED']);
  const myV = await GET('/api/me/vouchers', { client: T1 });
  eq('a signed-in client lists today\'s vouchers', myV.status, 200);
  ok('...as an array', Array.isArray(myV.body && myV.body.vouchers));
  eq('match tickets need a session', sig(await GET('/api/me/tickets')), [401, 'CLIENT_AUTH_REQUIRED']);
  const tk = await GET('/api/me/tickets', { client: T1 });
  eq('without the MEO link, tickets say so instead of failing', [tk.status, tk.body && tk.body.connected], [200, false]);

  // -------------------------------------------------------------------------
  section('logout');

  eq('logging out answers ok', (await POST('/api/auth/logout', {}, { client: T1 })).status, 200);
  eq('...and the token is dead', sig(await GET('/api/me/profile', { client: T1 })), [401, 'CLIENT_SESSION_EXPIRED']);
  eq('logging out twice is still fine', (await POST('/api/auth/logout', {}, { client: T1 })).status, 200);
  eq('another client\'s session is untouched', (await GET('/api/me/profile', { client: T2 })).status, 200);

  console.log('');
  console.log(fails.length
    ? fails.length + ' CHECK(S) FAILED out of ' + (pass + fails.length) + ':\n  - ' + fails.join('\n  - ')
    : 'ALL ' + pass + ' CLIENT HUB CHECKS PASSED');
  shutdown(fails.length ? 1 : 0);
})().catch((err) => {
  console.error('\nVERIFY CRASHED: ' + ((err && err.stack) || err));
  if (serverOut) console.error('\n--- server output ---\n' + serverOut.slice(-4000));
  shutdown(1);
});
