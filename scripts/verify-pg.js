// Run src/store/pg-store.js against a REAL PostgreSQL engine. PGlite is the
// Postgres C source compiled to WASM (it reports itself as PostgreSQL 19.0), so
// the parser, planner, partial-index machinery, transaction engine and SQLSTATE
// codes are genuine. Nothing about SQL semantics is stubbed -- only the socket
// is replaced, via the lazy require('pg') inside init(). See scripts/pg-shim.js.
//
// Run it with: npm run test:pg   (needs the @electric-sql/pglite devDependency)
//
// Three phases:
//   1. init() -- the whole migration, including migrateHubFeatures(), for real
//   2. schema introspection from pg_catalog -- tables, columns, partial unique
//      indexes with their predicates, named constraints, foreign keys
//   3. every one of the 34 hub methods, including each constraint-violation path
'use strict';

const path = require('path');
const ROOT = path.join(__dirname, '..');

// Inject the PGlite-backed pg before pg-store's lazy require('pg') runs.
const shim = require('./pg-shim.js');
require.cache[require.resolve('pg', { paths: [ROOT] })] = {
  id: 'pg', filename: 'pg', loaded: true, exports: shim,
};

process.env.DATABASE_URL = 'postgres://verify:verify@localhost:5432/verify?sslmode=disable';
const store = require(path.join(ROOT, 'src', 'store', 'pg-store.js'));

let pass = 0;
const fails = [];
function ok(label, cond, extra) {
  if (cond) { pass += 1; console.log('  ok    ' + label); return true; }
  fails.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  <- ' + JSON.stringify(extra)));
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
/** Call fn and report whether it threw, with the domain code it threw. */
async function codeOf(fn) {
  try { const r = await fn(); return { threw: false, value: r }; }
  catch (e) { return { threw: true, code: e && e.code, message: e && e.message }; }
}
function section(t) { console.log(''); console.log('== ' + t); }

(async () => {
  // ---------------------------------------------------------------- phase 1
  section('PHASE 1 -- init(): migrate + migrateHubFeatures + seeders, for real');
  const db = await shim.__open();
  const ver = await db.query('SELECT version() AS v');
  console.log('  engine: ' + ver.rows[0].v.split(',')[0]);

  const t0 = Date.now();
  await store.init();
  console.log('  init() completed in ' + (Date.now() - t0) + 'ms, ' + shim.__log.length + ' statements');

  // ---------------------------------------------------------------- phase 2
  section('PHASE 2 -- schema as Postgres actually built it');

  const tables = (await db.query(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"
  )).rows.map((r) => r.tablename);
  console.log('  ' + tables.length + ' tables: ' + tables.join(', '));

  const HUB_TABLES = [
    'client_profiles', 'profile_correction_requests', 'matches',
    'seating_ppp_inventory', 'seating_ppp_bookings', 'vapp_match_quotas',
    'vapp_requests', 'training_sessions', 'shuttle_departure_subscriptions',
    'client_sessions', 'news_attachments',
  ];
  for (const t of HUB_TABLES) ok('table ' + t + ' exists', tables.includes(t));

  // Partial unique indexes, with the predicate Postgres parsed and stored.
  const idx = (await db.query(
    "SELECT i.relname AS name, t.relname AS tbl, ix.indisunique AS uniq," +
    "       pg_get_expr(ix.indpred, ix.indrelid) AS predicate," +
    "       pg_get_indexdef(ix.indexrelid) AS def" +
    "  FROM pg_index ix" +
    "  JOIN pg_class i ON i.oid = ix.indexrelid" +
    "  JOIN pg_class t ON t.oid = ix.indrelid" +
    "  JOIN pg_namespace n ON n.oid = t.relnamespace" +
    " WHERE n.nspname = 'public' AND ix.indpred IS NOT NULL" +
    " ORDER BY i.relname"
  )).rows;
  console.log('  partial indexes Postgres built:');
  for (const r of idx) console.log('    ' + r.name + '  uniq=' + r.uniq + '  WHERE ' + r.predicate);

  const byName = Object.fromEntries(idx.map((r) => [r.name, r]));
  ok('uq_confirmed_inventory_slot exists and is unique',
    byName.uq_confirmed_inventory_slot && byName.uq_confirmed_inventory_slot.uniq === true);
  ok('uq_confirmed_inventory_slot keys on (inventory_id, slot_index)',
    byName.uq_confirmed_inventory_slot &&
    /\(inventory_id,\s*slot_index\)/.test(byName.uq_confirmed_inventory_slot.def),
    byName.uq_confirmed_inventory_slot && byName.uq_confirmed_inventory_slot.def);
  ok('the old flat uq_confirmed_inventory_spot is gone', !byName.uq_confirmed_inventory_spot);
  ok('uq_confirmed_acr_match_type exists', !!byName.uq_confirmed_acr_match_type);
  ok('uq_pending_correction_per_field exists', !!byName.uq_pending_correction_per_field);
  ok('uq_active_vapp_per_match exists', !!byName.uq_active_vapp_per_match);
  ok('uq_active_vapp_per_match predicate covers PENDING and APPROVED',
    byName.uq_active_vapp_per_match &&
    /PENDING/.test(byName.uq_active_vapp_per_match.predicate) &&
    /APPROVED/.test(byName.uq_active_vapp_per_match.predicate),
    byName.uq_active_vapp_per_match && byName.uq_active_vapp_per_match.predicate);

  // slot_index landed with the right type and default.
  const slotCol = (await db.query(
    "SELECT data_type, column_default, is_nullable FROM information_schema.columns" +
    " WHERE table_name='seating_ppp_bookings' AND column_name='slot_index'"
  )).rows[0];
  ok('slot_index is a NOT NULL integer defaulting to 0',
    slotCol && slotCol.data_type === 'integer' && slotCol.is_nullable === 'NO' &&
    /0/.test(String(slotCol.column_default)), slotCol);

  // Named table constraints and foreign keys.
  const cons = (await db.query(
    "SELECT conname, contype, conrelid::regclass::text AS tbl," +
    "       pg_get_constraintdef(oid) AS def" +
    "  FROM pg_constraint" +
    " WHERE connamespace = 'public'::regnamespace AND contype IN ('u','f')" +
    " ORDER BY conname"
  )).rows;
  const consByName = Object.fromEntries(cons.map((r) => [r.conname, r]));
  ok('uq_inventory_spot UNIQUE (match_id, inventory_type, position_code)',
    consByName.uq_inventory_spot && /match_id, inventory_type, position_code/.test(consByName.uq_inventory_spot.def),
    consByName.uq_inventory_spot && consByName.uq_inventory_spot.def);
  ok('uq_vapp_quota UNIQUE on the four quota columns',
    consByName.uq_vapp_quota && /match_id, venue_id, parking_zone_code, category/.test(consByName.uq_vapp_quota.def));
  ok('uq_departure_sub UNIQUE on endpoint+date+route+departure',
    consByName.uq_departure_sub && /push_endpoint, date, route_id, departure_id/.test(consByName.uq_departure_sub.def));

  const fks = cons.filter((r) => r.contype === 'f');
  console.log('  foreign keys: ' + fks.length);
  for (const f of fks) console.log('    ' + f.tbl + ' ' + f.conname + ': ' + f.def);
  ok('the shuttle push_endpoint FK references push_subscriptions(endpoint) with CASCADE',
    fks.some((f) => f.tbl === 'shuttle_departure_subscriptions' &&
      /push_subscriptions\(endpoint\)/.test(f.def) && /ON DELETE CASCADE/.test(f.def)));
  ok('bookings cascade from both matches and inventory',
    fks.filter((f) => f.tbl === 'seating_ppp_bookings' && /ON DELETE CASCADE/.test(f.def)).length === 2);

  // Idempotency: the whole migration must survive a second run unchanged.
  const before = JSON.stringify((await db.query(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY indexname")).rows);
  await store.init();
  const after = JSON.stringify((await db.query(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY indexname")).rows);
  ok('a second init() changes no index (the migration is idempotent)', before === after);

  // ---------------------------------------------------------------- phase 3
  section('PHASE 3 -- the 34 hub methods against real Postgres');
  const called = new Set();
  const call = async (name, ...args) => { called.add(name); return store[name](...args); };

  // -- client profiles (1-3)
  const venue = (await store.listLocations())[0];
  ok('a seeded venue exists to hang fixtures on', !!venue && !!venue.id);

  const prof = await call('upsertClientProfile', {
    accreditationNumber: 'ACR-100', email: '  Reporter@Example.TEST ', fullName: 'A Reporter',
    organization: 'Example Wire', category: 'MMC', priorityTier: 2, isPhotographer: false,
    rawMeoPayload: { source: 'meo', n: 1 },
  });
  eq('upsertClientProfile normalizes the email', prof.email, 'reporter@example.test');
  eq('upsertClientProfile keeps the tier', prof.priorityTier, 2);
  const prof2 = await call('upsertClientProfile', {
    accreditationNumber: 'ACR-100', email: 'reporter@example.test', fullName: 'A. Reporter',
    organization: 'Example Wire', category: 'MMC', priorityTier: 1,
  });
  eq('upsertClientProfile updates in place on the same ACR', [prof2.fullName, prof2.priorityTier], ['A. Reporter', 1]);
  eq('only one profile row after the upsert',
    (await db.query('SELECT COUNT(*)::int n FROM client_profiles')).rows[0].n, 1);

  const byEmail = await call('getClientProfileByEmail', 'REPORTER@EXAMPLE.TEST');
  eq('getClientProfileByEmail is case-insensitive', byEmail && byEmail.accreditationNumber, 'ACR-100');
  const byAcr = await call('getClientProfileByAcr', 'ACR-100');
  eq('getClientProfileByAcr finds it', byAcr && byAcr.email, 'reporter@example.test');
  eq('getClientProfileByAcr on an unknown ACR is null', await store.getClientProfileByAcr('nope'), null);

  // The email UNIQUE the user chose to keep: a second ACR on the same address.
  let dupEmailErr = null;
  const dupEmail = await codeOf(() => store.upsertClientProfile({
    accreditationNumber: 'ACR-200', email: '  REPORTER@example.test  ', fullName: 'Someone Else',
  }).catch((e) => { dupEmailErr = e; throw e; }));
  console.log('  same email, different ACR -> threw=' + dupEmail.threw + ' code=' + dupEmail.code);
  ok('a second ACR on one email is rejected by Postgres', dupEmail.threw === true);
  eq('...and it surfaces as EMAIL_CONFLICT, not a raw 23505', dupEmail.code, 'EMAIL_CONFLICT');
  eq('...carrying both sides of the clash so an admin can resolve it',
    dupEmailErr && dupEmailErr.conflict,
    { field: 'email', email: 'reporter@example.test',
      attemptedAccreditationNumber: 'ACR-200', heldByAccreditationNumber: 'ACR-100' });
  eq('...and the sync is not left half-applied',
    await store.getClientProfileByAcr('ACR-200'), null);

  await store.upsertClientProfile({
    accreditationNumber: 'ACR-200', email: 'snapper@example.test', fullName: 'A Snapper',
    category: 'PHOTO', priorityTier: 3, isPhotographer: true,
  });

  // -- client sessions
  const SESSION_TOKEN = 'cl_' + 'a'.repeat(48);
  const future = new Date(Date.now() + 3600 * 1000).toISOString();
  await call('createClientSession', {
    token: SESSION_TOKEN, accreditationNumber: 'ACR-100',
    email: '  REPORTER@Example.TEST ', createdAt: new Date().toISOString(), expiresAt: future,
  });
  const loaded = await call('getClientSession', SESSION_TOKEN);
  eq('getClientSession round-trips the session',
    loaded && [loaded.accreditationNumber, loaded.email], ['ACR-100', 'reporter@example.test']);
  eq('an unknown token is null', await store.getClientSession('cl_nope'), null);

  // An expired session must still be readable: requireClient compares the
  // expiry itself, so the store handing back null would hide the reason.
  const STALE = 'cl_' + 'b'.repeat(48);
  await store.createClientSession({
    token: STALE, accreditationNumber: 'ACR-100', email: 'reporter@example.test',
    createdAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-02T00:00:00.000Z',
  });
  ok('an expired session is still readable, for the caller to judge',
    !!(await store.getClientSession(STALE)));

  await call('pruneClientSessions', new Date().toISOString());
  eq('pruneClientSessions drops the expired one', await store.getClientSession(STALE), null);
  ok('...and keeps the live one', !!(await store.getClientSession(SESSION_TOKEN)));

  eq('deleteClientSession revokes it', await call('deleteClientSession', SESSION_TOKEN), true);
  eq('...and deleting it twice reports a miss', await store.deleteClientSession(SESSION_TOKEN), false);
  eq('...leaving nothing behind', await store.getClientSession(SESSION_TOKEN), null);

  // -- client credentials (Client Hub passwords; scrypt hash + salt only)
  eq('no credential until a password is set', await call('getClientCredential', 'ACR-100'), null);
  await call('setClientCredential', { accreditationNumber: ' ACR-100 ', passwordHash: 'aa'.repeat(64), passwordSalt: 'bb'.repeat(16) });
  await store.setClientCredential({ accreditationNumber: 'ACR-100', passwordHash: 'cc'.repeat(64), passwordSalt: 'dd'.repeat(16) });
  const cred = await store.getClientCredential('ACR-100');
  eq('setClientCredential upserts by accreditation',
    cred && [cred.accreditationNumber, cred.passwordHash, cred.passwordSalt, !!cred.updatedAt],
    ['ACR-100', 'cc'.repeat(64), 'dd'.repeat(16), true]);
  for (const t of ['cl_' + 'c'.repeat(48), 'cl_' + 'd'.repeat(48)]) {
    await store.createClientSession({ token: t, accreditationNumber: 'ACR-100', email: 'reporter@example.test', createdAt: new Date().toISOString(), expiresAt: future });
  }
  eq('deleteClientSessionsByAcr signs the client out everywhere', await call('deleteClientSessionsByAcr', 'ACR-100'), 2);
  eq('deleteClientCredential resets the password', await call('deleteClientCredential', 'ACR-100'), true);
  eq('...leaving no credential', await store.getClientCredential('ACR-100'), null);
  eq('...and a second reset reports a miss', await store.deleteClientCredential('ACR-100'), false);

  // -- corrections (4-6)
  const cor = await call('createProfileCorrectionRequest', {
    accreditationNumber: 'ACR-100', email: 'reporter@example.test', fieldName: 'organization',
    currentValue: 'Example Wire', requestedValue: 'Example Wire Service', reason: 'rebranded',
  });
  ok('createProfileCorrectionRequest returns a PENDING row', cor && cor.status === 'PENDING', cor);
  const corDup = await codeOf(() => store.createProfileCorrectionRequest({
    accreditationNumber: 'ACR-100', fieldName: 'organization', requestedValue: 'Third try',
  }));
  eq('a second pending request for the same field is CORRECTION_ALREADY_PENDING',
    corDup.code, 'CORRECTION_ALREADY_PENDING');
  const corOther = await store.createProfileCorrectionRequest({
    accreditationNumber: 'ACR-100', fieldName: 'photo_bib_number', requestedValue: '77',
  });
  ok('a pending request on a different field is allowed', !!corOther && corOther.status === 'PENDING');

  eq('listProfileCorrectionRequests filters by status',
    (await call('listProfileCorrectionRequests', { status: 'PENDING' })).length, 2);
  eq('listProfileCorrectionRequests filters by ACR',
    (await store.listProfileCorrectionRequests({ accreditationNumber: 'ACR-200' })).length, 0);

  const decided = await call('decideProfileCorrectionRequest', cor.id,
    { status: 'APPROVED', reviewedBy: 'admin', reviewNote: 'ok' });
  eq('decideProfileCorrectionRequest flips the status', decided && decided.status, 'APPROVED');
  eq('...and writes the whitelisted profile column in the same transaction',
    (await store.getClientProfileByAcr('ACR-100')).organization, 'Example Wire Service');
  eq('deciding it twice returns null (no longer PENDING)',
    await store.decideProfileCorrectionRequest(cor.id, { status: 'REJECTED', reviewedBy: 'admin' }), null);
  eq('an approved request frees the partial index for a new one',
    (await store.createProfileCorrectionRequest({
      accreditationNumber: 'ACR-100', fieldName: 'organization', requestedValue: 'Example Wire Co',
    })).status, 'PENDING');
  const badStatus = await codeOf(() => store.decideProfileCorrectionRequest(corOther.id, { status: 'MAYBE' }));
  eq('an unknown decision status is INVALID_STATUS', badStatus.code, 'INVALID_STATUS');

  // A non-whitelisted field must roll the transaction back, leaving it PENDING.
  await db.query(
    "INSERT INTO profile_correction_requests (id, accreditation_number, field_name, requested_value)" +
    " VALUES ('CPR-EVIL','ACR-100','priority_tier','1')");
  const evil = await codeOf(() => store.decideProfileCorrectionRequest('CPR-EVIL',
    { status: 'APPROVED', reviewedBy: 'admin' }));
  eq('approving a non-whitelisted field is INVALID_FIELD', evil.code, 'INVALID_FIELD');
  eq('...and the ROLLBACK left the request PENDING',
    (await db.query("SELECT status FROM profile_correction_requests WHERE id='CPR-EVIL'")).rows[0].status, 'PENDING');
  eq('...and the profile tier was not touched', (await store.getClientProfileByAcr('ACR-100')).priorityTier, 1);

  // gift_collected takes the boolean branch with its timestamp.
  await db.query(
    "INSERT INTO profile_correction_requests (id, accreditation_number, field_name, requested_value)" +
    " VALUES ('CPR-GIFT','ACR-100','gift_collected','yes')");
  await store.decideProfileCorrectionRequest('CPR-GIFT', { status: 'APPROVED', reviewedBy: 'admin' });
  const gifted = (await db.query(
    "SELECT gift_collected, gift_collected_at FROM client_profiles WHERE accreditation_number='ACR-100'")).rows[0];
  ok('approving gift_collected sets the flag and its timestamp',
    gifted.gift_collected === true && gifted.gift_collected_at != null, gifted);

  // -- matches (7-9)
  const match = await call('upsertMatch', {
    matchCode: 'AFC-M01', homeTeam: 'KSA', awayTeam: 'JPN', venueId: venue.id,
    matchDate: '2027-01-12', kickoffAt: '2027-01-12T18:00:00.000Z', bookingStatus: 'OPEN',
  });
  ok('upsertMatch inserts', match && match.matchCode === 'AFC-M01', match);
  const match2 = await store.upsertMatch({
    id: match.id, matchCode: 'AFC-M01', homeTeam: 'KSA', awayTeam: 'JPN',
    venueId: venue.id, matchDate: '2027-01-12', bookingStatus: 'CLOSED',
  });
  eq('upsertMatch updates on the same id', match2.bookingStatus, 'CLOSED');
  const matchB = await store.upsertMatch({
    matchCode: 'AFC-M02', homeTeam: 'IRN', awayTeam: 'KOR', venueId: venue.id, matchDate: '2027-01-13',
  });
  eq('listMatches returns both, ordered by date',
    (await call('listMatches', {})).map((m) => m.matchCode), ['AFC-M01', 'AFC-M02']);
  eq('listMatches filters by date', (await store.listMatches({ date: '2027-01-13' })).length, 1);
  eq('listMatches filters by venue', (await store.listMatches({ venueId: venue.id })).length, 2);
  eq('getMatchById finds it', (await call('getMatchById', match.id)).matchCode, 'AFC-M01');
  eq('getMatchById on an unknown id is null', await store.getMatchById('nope'), null);
  const dupCode = await codeOf(() => store.upsertMatch({
    matchCode: 'AFC-M01', venueId: venue.id, matchDate: '2027-01-14',
  }));
  console.log('  a new match reusing match_code -> threw=' + dupCode.threw + ' code=' + dupCode.code);
  ok('match_code UNIQUE is enforced by Postgres', dupCode.threw === true);
  eq('...and surfaces as MATCH_CODE_TAKEN', dupCode.code, 'MATCH_CODE_TAKEN');

  // -- inventory (10-12)
  const spot3 = await call('upsertInventorySpot', {
    matchId: match.id, venueId: venue.id, inventoryType: 'TRIBUNE', sectionOrZone: 'North',
    positionCode: 'BLOCK-A', allowedCategories: ['MMC'], minPriorityTier: 99, capacity: 3, status: 'OPEN',
  });
  eq('upsertInventorySpot stores capacity', spot3.capacity, 3);
  eq('...and round-trips allowedCategories through the JSON column', spot3.allowedCategories, ['MMC']);
  const spot1 = await store.upsertInventorySpot({
    matchId: match.id, venueId: venue.id, inventoryType: 'PITCH_PHOTO_POSITION',
    positionCode: 'P-01', capacity: 1, status: 'OPEN',
  });
  const spotOther = await store.upsertInventorySpot({
    matchId: match.id, venueId: venue.id, inventoryType: 'TRIBUNE',
    positionCode: 'BLOCK-B', capacity: 5, status: 'OPEN',
  });
  eq('listInventoryByMatch returns all three', (await call('listInventoryByMatch', match.id)).length, 3);
  // ORDER BY inventory_type, section_or_zone, position_code -- BLOCK-B has no
  // section, and '' sorts before 'North', so it leads.
  eq('listInventoryByMatch filters by type and orders by section then position',
    (await store.listInventoryByMatch(match.id, 'TRIBUNE')).map((s) => s.positionCode), ['BLOCK-B', 'BLOCK-A']);
  eq('getInventorySpotById finds it', (await call('getInventorySpotById', spot1.id)).positionCode, 'P-01');
  const dupSpot = await codeOf(() => store.upsertInventorySpot({
    matchId: match.id, venueId: venue.id, inventoryType: 'TRIBUNE', positionCode: 'BLOCK-A', capacity: 2,
  }));
  console.log('  a new spot reusing (match, type, position) -> threw=' + dupSpot.threw + ' code=' + dupSpot.code);
  ok('uq_inventory_spot is enforced by Postgres', dupSpot.threw === true);
  eq('...and surfaces as SPOT_EXISTS', dupSpot.code, 'SPOT_EXISTS');

  // -- bookings (13-17): the capacity fix, on real partial unique indexes
  const bookOne = async (spotId, acr, type, matchId) => {
    try {
      const r = await store.createSeatingPppBooking({
        matchId: matchId || match.id, inventoryId: spotId, inventoryType: type || 'TRIBUNE',
        accreditationNumber: acr, email: acr + '@example.test',
        categorySnapshot: 'MMC', prioritySnapshot: 1,
      });
      return { ok: true, slot: r.slotIndex, status: r.status };
    } catch (e) { return { ok: false, code: e.code }; }
  };
  called.add('createSeatingPppBooking');
  eq('capacity-3 spot, booking 1', await bookOne(spot3.id, 'ACR-A'), { ok: true, slot: 0, status: 'CONFIRMED' });
  eq('capacity-3 spot, booking 2', await bookOne(spot3.id, 'ACR-B'), { ok: true, slot: 1, status: 'CONFIRMED' });
  eq('capacity-3 spot, booking 3', await bookOne(spot3.id, 'ACR-C'), { ok: true, slot: 2, status: 'CONFIRMED' });
  eq('capacity-3 spot, booking 4 is SPOT_FULL', await bookOne(spot3.id, 'ACR-D'), { ok: false, code: 'SPOT_FULL' });
  eq('countConfirmedBookingsForSpot agrees', await call('countConfirmedBookingsForSpot', spot3.id), 3);
  eq('capacity-1 spot takes one',
    await bookOne(spot1.id, 'ACR-E', 'PITCH_PHOTO_POSITION'), { ok: true, slot: 0, status: 'CONFIRMED' });
  eq('capacity-1 spot refuses the second',
    await bookOne(spot1.id, 'ACR-F', 'PITCH_PHOTO_POSITION'), { ok: false, code: 'SPOT_FULL' });
  eq('one client cannot take a second TRIBUNE in the same match',
    await bookOne(spotOther.id, 'ACR-A'), { ok: false, code: 'ALREADY_BOOKED' });

  const mine = await call('listBookingsForClient', 'ACR-B');
  eq('listBookingsForClient returns the one booking', mine.length, 1);
  const target = mine[0];
  const cancelled = await call('cancelSeatingPppBooking', target.id, 'ACR-B');
  eq('cancelSeatingPppBooking flips to CANCELLED', cancelled && cancelled.status, 'CANCELLED');
  eq('another client cannot cancel it', await store.cancelSeatingPppBooking(target.id, 'ACR-Z'), null);
  eq('the confirmed count drops', await store.countConfirmedBookingsForSpot(spot3.id), 2);
  eq('the freed slot 1 is reused, not appended past capacity',
    await bookOne(spot3.id, 'ACR-G'), { ok: true, slot: 1, status: 'CONFIRMED' });
  eq('still exactly capacity confirmed', await store.countConfirmedBookingsForSpot(spot3.id), 3);
  eq('listAllBookings filters by match', (await call('listAllBookings', { matchId: match.id })).length, 5);
  eq('listAllBookings filters by type',
    (await store.listAllBookings({ matchId: match.id, inventoryType: 'PITCH_PHOTO_POSITION' })).length, 1);

  // Concurrency: five clients race for three seats on one spot.
  const raceSpot = await store.upsertInventorySpot({
    matchId: matchB.id, venueId: venue.id, inventoryType: 'MIXED_ZONE', positionCode: 'MZ-RACE', capacity: 3,
  });
  const raceResults = await Promise.all(['R1', 'R2', 'R3', 'R4', 'R5'].map(async (acr) => {
    try {
      const r = await store.createSeatingPppBooking({
        matchId: matchB.id, inventoryId: raceSpot.id, inventoryType: 'MIXED_ZONE',
        accreditationNumber: acr, email: acr + '@example.test',
      });
      return 'slot' + r.slotIndex;
    } catch (e) { return e.code; }
  }));
  const won = raceResults.filter((r) => /^slot/.test(r)).sort();
  eq('five concurrent clients, three seats: exactly three distinct slots won', won, ['slot0', 'slot1', 'slot2']);
  eq('...and the other two got SPOT_FULL', raceResults.filter((r) => r === 'SPOT_FULL').length, 2);
  eq('...and the database holds exactly three confirmed',
    await store.countConfirmedBookingsForSpot(raceSpot.id), 3);

  // -- VAPPs (18-24)
  const vapp = await call('createVappRequest', {
    matchId: match.id, venueId: venue.id, accreditationNumber: 'ACR-100',
    email: 'reporter@example.test', categorySnapshot: 'MMC', prioritySnapshot: 1,
    parkingZoneCode: 'P1', vehiclePlate: 'ABC-123', notes: 'van',
  });
  ok('createVappRequest returns PENDING', vapp && vapp.status === 'PENDING', vapp);
  const vappDup = await codeOf(() => store.createVappRequest({
    matchId: match.id, venueId: venue.id, accreditationNumber: 'ACR-100', parkingZoneCode: 'P2',
  }));
  eq('a second live VAPP for the same client+match is VAPP_ALREADY_ACTIVE', vappDup.code, 'VAPP_ALREADY_ACTIVE');
  eq('listVappsForClient returns it', (await call('listVappsForClient', 'ACR-100')).length, 1);
  eq('listAllVapps filters by match', (await call('listAllVapps', { matchId: match.id })).length, 1);
  eq('listAllVapps filters by status', (await store.listAllVapps({ status: 'PENDING' })).length, 1);
  const vappDecided = await call('decideVappRequest', vapp.id,
    { status: 'APPROVED', reviewedBy: 'admin', decisionNote: 'ok' });
  eq('decideVappRequest approves', vappDecided && vappDecided.status, 'APPROVED');
  eq('deciding it again returns null',
    await store.decideVappRequest(vapp.id, { status: 'REJECTED', reviewedBy: 'admin' }), null);
  const vappBadStatus = await codeOf(() => store.decideVappRequest(vapp.id, { status: 'HMM' }));
  eq('an unknown VAPP decision status is INVALID_STATUS', vappBadStatus.code, 'INVALID_STATUS');
  eq('an APPROVED VAPP still blocks a new one for that client+match',
    (await codeOf(() => store.createVappRequest({
      matchId: match.id, venueId: venue.id, accreditationNumber: 'ACR-100', parkingZoneCode: 'P3',
    }))).code, 'VAPP_ALREADY_ACTIVE');

  const vapp2 = await store.createVappRequest({
    matchId: match.id, venueId: venue.id, accreditationNumber: 'ACR-200',
    categorySnapshot: 'PHOTO', parkingZoneCode: 'P1',
  });
  const vappCancelled = await call('cancelVappRequest', vapp2.id, 'ACR-200');
  eq('cancelVappRequest cancels own pending request', vappCancelled && vappCancelled.status, 'CANCELLED');
  eq('another client cannot cancel it', await store.cancelVappRequest(vapp2.id, 'ACR-999'), null);
  eq('a cancelled VAPP frees the partial index',
    (await store.createVappRequest({
      matchId: match.id, venueId: venue.id, accreditationNumber: 'ACR-200',
      categorySnapshot: 'PHOTO', parkingZoneCode: 'P1',
    })).status, 'PENDING');

  eq('no quota row means UNLIMITED',
    await call('getVappQuotaAndUsage', matchB.id, venue.id, 'P9', 'MMC'),
    { limit: null, used: 0, remaining: null, scope: 'UNLIMITED' });
  const zoneQuota = await call('upsertVappQuota', {
    matchId: match.id, venueId: venue.id, parkingZoneCode: 'P1', category: '', allocatedLimit: 5,
  });
  eq('upsertVappQuota stores the zone-wide limit', zoneQuota.allocatedLimit, 5);
  const bumped = await store.upsertVappQuota({
    matchId: match.id, venueId: venue.id, parkingZoneCode: 'P1', category: '', allocatedLimit: 9,
  });
  eq('upsertVappQuota updates on the unique key, not a duplicate row', bumped.allocatedLimit, 9);
  eq('only one quota row for that key',
    (await db.query(
      "SELECT COUNT(*)::int n FROM vapp_match_quotas WHERE parking_zone_code='P1' AND category=''")).rows[0].n, 1);
  eq('the zone-wide quota counts every live request in the zone',
    await store.getVappQuotaAndUsage(match.id, venue.id, 'P1', 'MMC'),
    { limit: 9, used: 2, remaining: 7, scope: 'ZONE' });
  await store.upsertVappQuota({
    matchId: match.id, venueId: venue.id, parkingZoneCode: 'P1', category: 'PHOTO', allocatedLimit: 1,
  });
  eq('a category row wins over the zone row and counts only its own category',
    await store.getVappQuotaAndUsage(match.id, venue.id, 'P1', 'PHOTO'),
    { limit: 1, used: 1, remaining: 0, scope: 'CATEGORY' });
  eq('the other category still falls back to the zone row',
    (await store.getVappQuotaAndUsage(match.id, venue.id, 'P1', 'MMC')).scope, 'ZONE');

  // -- training sessions (25-28)
  const trs = await call('createTrainingSession', {
    date: '2027-01-11', startTime: '09:00', endTime: '10:30', teamName: 'KSA',
    locationId: venue.id, accessType: 'FIRST_15_MIN', notes: 'closed after 15',
    translations: { ar: 'tadreeb' }, status: 'SCHEDULED',
  });
  ok('createTrainingSession inserts', trs && trs.teamName === 'KSA', trs);
  eq('...and round-trips the translations JSON', trs.translations, { ar: 'tadreeb' });
  await store.createTrainingSession({
    date: '2027-01-11', startTime: '14:00', teamName: 'JPN', locationId: venue.id,
  });
  eq('listTrainingSessions orders by date then time',
    (await call('listTrainingSessions', { date: '2027-01-11' })).map((s) => s.teamName), ['KSA', 'JPN']);
  eq('listTrainingSessions filters by team', (await store.listTrainingSessions({ team: 'JPN' })).length, 1);
  eq('listTrainingSessions filters by location',
    (await store.listTrainingSessions({ locationId: venue.id })).length, 2);
  const trsUp = await call('updateTrainingSession', trs.id, { status: 'CANCELLED', notes: 'rain' });
  eq('updateTrainingSession patches named fields', [trsUp.status, trsUp.notes], ['CANCELLED', 'rain']);
  const trsNoop = await store.updateTrainingSession(trs.id, {});
  eq('an empty patch returns the row unchanged', trsNoop.status, 'CANCELLED');
  const trsTrans = await store.updateTrainingSession(trs.id, { translations: { fr: 'entrainement' } });
  eq('updateTrainingSession replaces the translations JSON', trsTrans.translations, { fr: 'entrainement' });
  eq('deleteTrainingSession reports a hit', await call('deleteTrainingSession', trs.id), true);
  eq('deleteTrainingSession on a missing id reports a miss', await store.deleteTrainingSession(trs.id), false);

  // -- shuttle departure subscriptions (29-34)
  const EP = 'https://push.example.test/endpoint/aaa';
  const EP2 = 'https://push.example.test/endpoint/bbb';
  await store.savePushSubscription({ endpoint: EP, keys: { p256dh: 'k1', auth: 'a1' } });
  await store.savePushSubscription({ endpoint: EP2, keys: { p256dh: 'k2', auth: 'a2' } });

  const orphan = await codeOf(() => store.upsertDepartureSubscription({
    pushEndpoint: 'https://push.example.test/endpoint/ghost', date: '2027-01-12',
    routeId: 'R1', departureId: 'D1', departureTime: '08:30',
  }));
  console.log('  subscribing an unknown endpoint -> threw=' + orphan.threw + ' code=' + orphan.code);
  ok('the push_endpoint FK is enforced by Postgres', orphan.threw === true);
  eq('...and surfaces as UNKNOWN_PUSH_ENDPOINT', orphan.code, 'UNKNOWN_PUSH_ENDPOINT');

  const sub = await call('upsertDepartureSubscription', {
    pushEndpoint: EP, accreditationNumber: 'ACR-100', date: '2027-01-12',
    routeId: 'R1', departureId: 'D1', departureTime: '08:30', leadMinutes: 20,
  });
  ok('upsertDepartureSubscription inserts', sub && sub.leadMinutes === 20, sub);
  const subAgain = await store.upsertDepartureSubscription({
    pushEndpoint: EP, date: '2027-01-12', routeId: 'R1', departureId: 'D1',
    departureTime: '08:45', leadMinutes: 10,
  });
  eq('re-subscribing updates in place on the unique key',
    [subAgain.id, subAgain.departureTime, subAgain.leadMinutes], [sub.id, '08:45', 10]);
  eq('only one row for that endpoint+date+route+departure',
    (await db.query('SELECT COUNT(*)::int n FROM shuttle_departure_subscriptions')).rows[0].n, 1);

  await store.upsertDepartureSubscription({
    pushEndpoint: EP, date: '2027-01-12', routeId: 'R1', departureId: 'D2',
    departureTime: '09:30', leadMinutes: 15,
  });
  await store.upsertDepartureSubscription({
    pushEndpoint: EP2, date: '2027-01-12', routeId: 'R1', departureId: 'D1',
    departureTime: '08:45', leadMinutes: 15,
  });
  await store.upsertDepartureSubscription({
    pushEndpoint: EP2, date: '2027-01-13', routeId: 'R2', departureId: 'D7',
    departureTime: '07:05', leadMinutes: 15,
  });
  eq('listDepartureSubscriptionsByEndpoint without a date returns every date',
    (await call('listDepartureSubscriptionsByEndpoint', EP2)).length, 2);
  eq('...and with a date it narrows',
    (await store.listDepartureSubscriptionsByEndpoint(EP2, '2027-01-12')).length, 1);
  eq('listSubscriptionsForRoute returns both endpoints on that route and date',
    (await call('listSubscriptionsForRoute', 'R1', '2027-01-12')).length, 3);
  eq('...and narrows to one departure',
    (await store.listSubscriptionsForRoute('R1', '2027-01-12', 'D1')).length, 2);

  // The SQL time arithmetic: split_part plus the regex guard, run by Postgres.
  await db.query(
    "INSERT INTO shuttle_departure_subscriptions" +
    " (id, push_endpoint, date, route_id, departure_id, departure_time, lead_minutes)" +
    " VALUES ('DSUB-JUNK',$1,'2027-01-12','R1','DX','not a time',15)", [EP]);
  // At 08:30 two rows sit on an 08:45 departure: EP's with lead_minutes 10 and
  // EP2's with 15. The departure is 15 minutes out, so only EP2's is inside its
  // own window -- each row is judged against its own lead, not a global one.
  const due = await call('listDueDepartureSubscriptions', '2027-01-12', '08:30');
  eq('each row is judged against its own lead_minutes',
    due.map((d) => [d.departureTime, d.leadMinutes, d.pushEndpoint === EP2]), [['08:45', 15, true]]);
  ok('...and the regex guard skips the malformed departure_time instead of erroring',
    !due.some((d) => d.departureTime === 'not a time'));
  eq('at 08:35 the lead-10 row comes due as well',
    (await store.listDueDepartureSubscriptions('2027-01-12', '08:35')).length, 2);
  eq('a departure already past is not due',
    (await store.listDueDepartureSubscriptions('2027-01-12', '08:46')).map((d) => d.departureTime), []);
  eq('the 09:30 departure is due at 09:20, inside its 15-minute lead',
    (await store.listDueDepartureSubscriptions('2027-01-12', '09:20')).map((d) => d.departureTime), ['09:30']);
  eq('a departure beyond its lead window is not yet due',
    (await store.listDueDepartureSubscriptions('2027-01-12', '07:00')).length, 0);
  eq('a malformed clock time returns nothing rather than throwing',
    await store.listDueDepartureSubscriptions('2027-01-12', 'half eight'), []);

  const marked = await call('markDepartureSubscriptionNotified', due[0].id,
    { notifiedLeadAt: new Date().toISOString(), lastNotifiedStatus: 'SENT' });
  eq('markDepartureSubscriptionNotified records the send', marked && marked.lastNotifiedStatus, 'SENT');
  eq('...and a notified subscription is no longer due',
    (await store.listDueDepartureSubscriptions('2027-01-12', '08:30')).length, 0);
  eq('an empty patch is a no-op returning null',
    await store.markDepartureSubscriptionNotified(due[0].id, {}), null);

  eq('deleteDepartureSubscription scoped to the wrong endpoint is a miss',
    await call('deleteDepartureSubscription', due[0].id, EP), false);
  eq('...and with the owning endpoint it deletes',
    await store.deleteDepartureSubscription(due[0].id, EP2), true);

  // Deleting the push subscription must cascade its remaining tracking away.
  const beforeCascade = (await db.query(
    'SELECT COUNT(*)::int n FROM shuttle_departure_subscriptions WHERE push_endpoint=$1', [EP2])).rows[0].n;
  await store.deletePushSubscription(EP2);
  const afterCascade = (await db.query(
    'SELECT COUNT(*)::int n FROM shuttle_departure_subscriptions WHERE push_endpoint=$1', [EP2])).rows[0].n;
  eq('deleting a push subscription cascades its departure tracking away', [beforeCascade, afterCascade], [1, 0]);

  // -- news documents (35-39): the bytea round-trip
  // The whole point of storing documents in Postgres is that Railway's
  // filesystem does not survive a redeploy. So what matters here is that the
  // bytes come back byte-identical, and that nothing outlives its article.
  const PDF = Buffer.concat([
    Buffer.from('%PDF-1.7\n'),
    // Deliberately includes a NUL and a high byte: a column or a driver that
    // treated this as text would mangle exactly these.
    Buffer.from([0x00, 0xff, 0x80, 0x0a]),
    Buffer.from('%%EOF'),
  ]);
  const article = await store.createNews({
    id: 'NW-VERIFY', title: 'Verification update', body: 'body', category: 'Announcement',
    pinned: false, timestamp: new Date().toISOString(), attachments: [], translations: {},
  });
  ok('a news item exists to attach documents to', !!article && !!article.id);

  const orphanAtt = await codeOf(() => store.putNewsAttachment({
    newsId: 'NW-NOPE', name: 'ghost.pdf', mimeType: 'application/pdf',
    byteSize: PDF.length, sha256: 'x', content: PDF,
  }));
  console.log('  attaching to an unknown news id -> threw=' + orphanAtt.threw + ' code=' + orphanAtt.code);
  ok('the news_id FK is enforced by Postgres', orphanAtt.threw === true);
  eq('...and surfaces as NEWS_NOT_FOUND', orphanAtt.code, 'NEWS_NOT_FOUND');

  const meta = await call('putNewsAttachment', {
    newsId: article.id, name: 'Match notes.pdf', mimeType: 'application/pdf',
    byteSize: PDF.length, sha256: 'abc123', content: PDF,
  });
  ok('putNewsAttachment stores the row and returns metadata', !!meta && !!meta.id, meta);
  eq('...with the size and checksum it was given', [meta.byteSize, meta.sha256], [PDF.length, 'abc123']);
  eq('the metadata carries no bytes', meta.content, undefined);

  const back = await call('getNewsAttachment', meta.id);
  ok('getNewsAttachment returns a Buffer', Buffer.isBuffer(back && back.content), typeof (back && back.content));
  eq('the bytes survive the round trip through bytea exactly', back.content.equals(PDF), true);
  eq('...including the NUL and the high bytes', [...back.content.subarray(9, 13)], [0x00, 0xff, 0x80, 0x0a]);
  eq('an unknown attachment id is null', await store.getNewsAttachment('ATT-nope'), null);

  const second = await store.putNewsAttachment({
    newsId: article.id, name: 'Appendix.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    byteSize: 4, sha256: 'def456', content: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  });
  const listed = await call('listNewsAttachments', article.id);
  eq('listNewsAttachments returns both, oldest first', listed.map((a) => a.name),
    ['Match notes.pdf', 'Appendix.docx']);
  eq('a list never drags the bytes along', listed.filter((a) => a.content !== undefined).length, 0);
  eq('listNewsAttachments on another article is empty',
    (await store.listNewsAttachments('NW-OTHER')).length, 0);

  eq('deleteNewsAttachment reports a hit', await call('deleteNewsAttachment', second.id), true);
  eq('...and a second delete reports a miss', await store.deleteNewsAttachment(second.id), false);
  eq('...leaving the other one alone', (await store.listNewsAttachments(article.id)).length, 1);

  // deleteNews has to take the bytes with it. On Postgres that is the FK's
  // ON DELETE CASCADE rather than application code, so this proves the DDL.
  await store.deleteNews(article.id);
  eq('deleting a news item cascades its stored documents away',
    (await db.query('SELECT COUNT(*)::int n FROM news_attachments WHERE news_id=$1', [article.id])).rows[0].n, 0);

  // deleteNewsAttachmentsForNews is what the file and Mongo adapters use in
  // place of the cascade; it still has to work here, for a caller that clears
  // an article's documents without deleting the article.
  const keep = await store.createNews({
    id: 'NW-VERIFY-2', title: 'Second update', body: '', category: 'Announcement',
    pinned: false, timestamp: new Date().toISOString(), attachments: [], translations: {},
  });
  for (const n of ['a.pdf', 'b.pdf']) {
    await store.putNewsAttachment({
      newsId: keep.id, name: n, mimeType: 'application/pdf', byteSize: 5, sha256: '', content: PDF,
    });
  }
  eq('deleteNewsAttachmentsForNews returns how many it removed',
    await call('deleteNewsAttachmentsForNews', keep.id), 2);
  eq('...and on an article with none it removes nothing',
    await store.deleteNewsAttachmentsForNews(keep.id), 0);

  // -- shuttle service status + timetable (40-41)
  const shuttle = await store.createTransport({
    id: 'TR-VERIFY', route: 'MMC ⇄ Stadium 1', type: 'Stadium', from: 'MMC', to: 'Stadium 1',
    frequency: 'every 20 min', firstDeparture: '07:00', lastDeparture: '23:00',
    duration: '25 min', notes: '', translations: {},
    departures: [{ id: 'DEP-0830', time: '08:30', note: '' }, { id: 'DEP-0900', time: '09:00', note: '' }],
  });
  const reread = (await store.listTransport()).find((r) => r.id === shuttle.id);
  eq('a new route defaults to ON_TIME with no note',
    [reread.status, reread.statusNote, reread.statusUpdatedAt], ['ON_TIME', '', null]);
  eq('the timetable round-trips through the departures JSON',
    reread.departures.map((d) => d.id), ['DEP-0830', 'DEP-0900']);

  const delayed = await call('setTransportStatus', shuttle.id, { status: 'DELAYED', statusNote: 'road closure' });
  eq('setTransportStatus records the status and the note',
    [delayed.status, delayed.statusNote], ['DELAYED', 'road closure']);
  ok('...and stamps when it changed', !!delayed.statusUpdatedAt, delayed.statusUpdatedAt);
  eq('...without disturbing the timetable', delayed.departures.map((d) => d.time), ['08:30', '09:00']);
  eq('setTransportStatus on a missing route is null',
    await store.setTransportStatus('TR-nope', { status: 'ON_TIME' }), null);

  const cleared = await store.setTransportStatus(shuttle.id, { status: 'ON_TIME' });
  eq('clearing the status drops the stale note', [cleared.status, cleared.statusNote], ['ON_TIME', '']);

  const viaUpdate = await store.updateTransport(shuttle.id, { departures: [{ id: 'DEP-1000', time: '10:00' }] });
  eq('updateTransport replaces the timetable', viaUpdate.departures.map((d) => d.id), ['DEP-1000']);
  eq('...and leaves the service status where it was', viaUpdate.status, 'ON_TIME');

  // Deleting a match must cascade inventory and bookings.
  await db.query('DELETE FROM matches WHERE id = $1', [matchB.id]);
  eq('deleting a match cascades its inventory and bookings away',
    [(await db.query('SELECT COUNT(*)::int n FROM seating_ppp_inventory WHERE match_id=$1', [matchB.id])).rows[0].n,
     (await db.query('SELECT COUNT(*)::int n FROM seating_ppp_bookings WHERE match_id=$1', [matchB.id])).rows[0].n],
    [0, 0]);

  // ---------------------------------------------------------------- coverage
  section('COVERAGE');
  const HUB_METHODS = [
    'upsertClientProfile', 'getClientProfileByEmail', 'getClientProfileByAcr',
    'createClientSession', 'getClientSession', 'deleteClientSession', 'pruneClientSessions',
    'getClientCredential', 'setClientCredential', 'deleteClientCredential', 'deleteClientSessionsByAcr',
    'createProfileCorrectionRequest', 'listProfileCorrectionRequests', 'decideProfileCorrectionRequest',
    'listMatches', 'getMatchById', 'upsertMatch',
    'listInventoryByMatch', 'getInventorySpotById', 'upsertInventorySpot',
    'createSeatingPppBooking', 'cancelSeatingPppBooking', 'listBookingsForClient',
    'listAllBookings', 'countConfirmedBookingsForSpot',
    'createVappRequest', 'cancelVappRequest', 'listVappsForClient', 'listAllVapps',
    'decideVappRequest', 'upsertVappQuota', 'getVappQuotaAndUsage',
    'listTrainingSessions', 'createTrainingSession', 'updateTrainingSession', 'deleteTrainingSession',
    'upsertDepartureSubscription', 'deleteDepartureSubscription',
    'listDepartureSubscriptionsByEndpoint', 'listSubscriptionsForRoute',
    'listDueDepartureSubscriptions', 'markDepartureSubscriptionNotified',
    'putNewsAttachment', 'getNewsAttachment', 'listNewsAttachments',
    'deleteNewsAttachment', 'deleteNewsAttachmentsForNews', 'setTransportStatus',
  ];
  const missed = HUB_METHODS.filter((m) => !called.has(m));
  eq('all ' + HUB_METHODS.length + ' hub + session methods were exercised', missed, []);
  console.log('  total SQL statements sent to Postgres: ' + shim.__log.length);

  console.log('');
  console.log(fails.length
    ? fails.length + ' CHECK(S) FAILED out of ' + (pass + fails.length) + ':\n  - ' + fails.join('\n  - ')
    : 'ALL ' + pass + ' POSTGRES CHECKS PASSED');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('\nVERIFY CRASHED: ' + ((e && e.stack) || e)); process.exit(1); });
