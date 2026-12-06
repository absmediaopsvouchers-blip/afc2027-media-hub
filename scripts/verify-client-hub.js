'use strict';

/**
 * End-to-end check of the Client Hub API (Milestone 3) against the real server.
 *
 * Boots server.js on a spare port with a throwaway file-store data file, then
 * walks the whole flow over HTTP: an admin creating a client profile, the
 * email + accreditation login pair, the client session and profile redaction.
 * Clients cannot change their own profile (only a Media Operations Desk or the
 * VMM can, in the MEO Desk Portal), and match tickets and stadium parking are
 * MEO requests, so with no MEO link those answer "not connected".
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
    category: 'MMC',
  }, { admin: true });
  eq('admin creates a profile', created.status, 201);
  ok('...and no priority tier is shown', !('priorityTier' in created.body.profile), Object.keys(created.body.profile));
  eq('...and says it is not MEO-managed (no MEO link here)', created.body.meoManaged, false);

  eq('without the admin key it is refused',
    (await PUT(`/api/admin/client-profiles/${ACR_1}`, { fullName: 'X' })).status, 401);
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
    category: 'PHOTO', isPhotographer: true,
  }, { admin: true });
  eq('a photographer profile is created', photographer.status, 201);

  // A partial update must not reset the fields it does not mention.
  const partial = await PUT(`/api/admin/client-profiles/${ACR_1}`, { lockerCode: 'L-42' }, { admin: true });
  eq('a partial update sets the named field', partial.body.profile.lockerCode, 'L-42');
  eq('...and leaves the rest alone',
    [partial.body.profile.fullName, partial.body.profile.email, partial.body.profile.category],
    ['A Reporter', EMAIL_1, 'MMC']);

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
  let T1 = login1.body.token;

  const login2 = await POST('/api/auth/login', { email: EMAIL_2, accreditationNumber: ACR_2 });
  let T2 = login2.body.token;
  ok('the photographer signs in too', !!T2);

  // -------------------------------------------------------------------------
  section('first sign-in creates a password; then email + password is the login');

  const PW_1 = 'reporter-pass-1';
  const PW_2 = 'snapper-pass-2';
  eq('the first (accreditation) sign-in asks for a password', login1.body.passwordSetupRequired, true);
  eq('...and until one exists the session opens nothing else',
    sig(await GET('/api/me/profile', { client: T1 })), [403, 'PASSWORD_SETUP_REQUIRED']);
  eq('...not even meal vouchers', sig(await GET('/api/me/vouchers', { client: T1 })), [403, 'PASSWORD_SETUP_REQUIRED']);
  eq('setting a password needs a session', sig(await POST('/api/me/password', { password: PW_1, confirmPassword: PW_1 })),
    [401, 'CLIENT_AUTH_REQUIRED']);
  eq('a short password is refused',
    sig(await POST('/api/me/password', { password: 'short', confirmPassword: 'short' }, { client: T1 })), [400, 'PASSWORD_TOO_SHORT']);
  eq('a confirmation that does not match is refused',
    sig(await POST('/api/me/password', { password: PW_1, confirmPassword: PW_1 + 'x' }, { client: T1 })), [400, 'PASSWORD_MISMATCH']);
  const set1 = await POST('/api/me/password', { password: PW_1, confirmPassword: PW_1 }, { client: T1 });
  eq('a valid password is saved', set1.status, 200);
  ok('...and the response never echoes it', !JSON.stringify(set1.body).includes(PW_1), set1.body);
  eq('the same session now opens My Hub', (await GET('/api/me/profile', { client: T1 })).status, 200);
  eq('a password cannot be set twice (no self-service change)',
    sig(await POST('/api/me/password', { password: 'another-pass', confirmPassword: 'another-pass' }, { client: T1 })),
    [409, 'PASSWORD_ALREADY_SET']);
  eq('the photographer sets one too',
    (await POST('/api/me/password', { password: PW_2, confirmPassword: PW_2 }, { client: T2 })).status, 200);

  eq('the accreditation number no longer signs in once a password exists',
    sig(await POST('/api/auth/login', { email: EMAIL_1, accreditationNumber: ACR_1 })), [403, 'PASSWORD_LOGIN_REQUIRED']);
  eq('...while a wrong pair still reads as not accredited',
    sig(await POST('/api/auth/login', { email: EMAIL_1, accreditationNumber: ACR_2 })), [403, 'NOT_ACCREDITED']);
  const badPw = await POST('/api/auth/login', { email: EMAIL_1, password: 'wrong-password' });
  eq('a wrong password is refused', sig(badPw), [401, 'INVALID_CREDENTIALS']);
  ok('...and tells the client to contact an admin', /contact an admin/i.test(badPw.body.error || ''), badPw.body);
  eq('an unknown email gets the same answer',
    sig(await POST('/api/auth/login', { email: 'nobody@example.test', password: PW_1 })), [401, 'INVALID_CREDENTIALS']);
  eq('another client\'s password does not open this account',
    sig(await POST('/api/auth/login', { email: EMAIL_1, password: PW_2 })), [401, 'INVALID_CREDENTIALS']);
  const pwLogin = await POST('/api/auth/login', { email: EMAIL_1.toUpperCase(), password: PW_1 });
  eq('email + password signs in (email case-insensitive)', pwLogin.status, 200);
  ok('...with a cl_ token and no password step',
    pwLogin.body.token && pwLogin.body.token.startsWith('cl_') && pwLogin.body.passwordSetupRequired === false, pwLogin.body);
  T1 = pwLogin.body.token;
  eq('...and that session opens My Hub', (await GET('/api/me/profile', { client: T1 })).status, 200);

  // -------------------------------------------------------------------------
  section('a forgotten password is reset by an admin only');

  eq('the admin sees a password is set',
    (await GET(`/api/admin/client-profiles/${ACR_1}`, { admin: true })).body.hasPassword, true);
  eq('a reset needs the admin key', (await DEL(`/api/admin/client-profiles/${ACR_1}/password`)).status, 401);
  eq('...a volunteer key is not enough',
    (await DEL(`/api/admin/client-profiles/${ACR_1}/password`, { volunteer: true })).status, 401);
  eq('...nor a client session',
    (await DEL(`/api/admin/client-profiles/${ACR_1}/password`, { client: T1 })).status, 401);
  eq('resetting an unknown client is a 404',
    sig(await DEL('/api/admin/client-profiles/ACR-GHOST/password', { admin: true })), [404, 'CLIENT_NOT_FOUND']);
  const reset = await DEL(`/api/admin/client-profiles/${ACR_1}/password`, { admin: true });
  eq('the admin resets it', [reset.status, reset.body.hadPassword], [200, true]);
  ok('...signing the client out everywhere', reset.body.sessionsRevoked >= 1, reset.body);
  eq('the old session is dead', sig(await GET('/api/me/profile', { client: T1 })), [401, 'CLIENT_SESSION_EXPIRED']);
  eq('the old password no longer works',
    sig(await POST('/api/auth/login', { email: EMAIL_1, password: PW_1 })), [401, 'INVALID_CREDENTIALS']);
  eq('the admin sees no password now',
    (await GET(`/api/admin/client-profiles/${ACR_1}`, { admin: true })).body.hasPassword, false);
  eq('the photographer was not touched',
    (await GET('/api/me/profile', { client: T2 })).status, 200);
  const relogin = await POST('/api/auth/login', { email: EMAIL_1, accreditationNumber: ACR_1 });
  eq('the next sign-in is email + accreditation number again, asking for a new password',
    [relogin.status, relogin.body.passwordSetupRequired], [200, true]);
  T1 = relogin.body.token;
  const PW_1B = 'reporter-pass-new';
  eq('...and a new password can be set',
    (await POST('/api/me/password', { password: PW_1B, confirmPassword: PW_1B }, { client: T1 })).status, 200);
  eq('...which is the login from then on',
    (await POST('/api/auth/login', { email: EMAIL_1, password: PW_1B })).status, 200);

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
    [me1.body.profile.accreditationNumber, me1.body.profile.email, me1.body.profile.fullName],
    [ACR_1, EMAIL_1, 'A Reporter']);
  ok('...with no priority tier', !('priorityTier' in me1.body.profile), Object.keys(me1.body.profile));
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

  // A change bites at once, because requireClient re-reads the profile.
  await PUT(`/api/admin/client-profiles/${ACR_1}`, { organization: 'Example Wire Service' }, { admin: true });
  eq('a profile change takes effect on the next request, not at session expiry',
    (await GET('/api/me/profile', { client: T1 })).body.profile.organization, 'Example Wire Service');
  await PUT(`/api/admin/client-profiles/${ACR_1}`, { organization: 'Example Wire' }, { admin: true });

  // -------------------------------------------------------------------------
  section('clients cannot change their profile; matches and parking are MEO’s');

  eq('there is no correction request endpoint any more',
    (await POST('/api/me/profile/corrections', { fieldName: 'organization', requestedValue: 'X' }, { client: T1 })).status, 404);
  eq('...nor the Hub’s own match list', (await GET('/api/matches', { client: T1 })).status, 404);
  eq('...nor its own parking permits', (await GET('/api/vapps', { client: T1 })).status, 404);
  eq('stadium parking needs a session', sig(await GET('/api/me/parking')), [401, 'CLIENT_AUTH_REQUIRED']);
  const pk = await GET('/api/me/parking', { client: T1 });
  eq('without the MEO link, parking says so instead of failing', [pk.status, pk.body && pk.body.connected], [200, false]);
  eq('...and filing a request is refused politely',
    sig(await POST('/api/me/parking/P01/request', {}, { client: T1 })), [503, 'MEO_OFFLINE']);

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
