'use strict';

/**
 * Apple Wallet and Google Wallet passes for an approved match ticket
 * (Media Tribune seat or pitch photo position).
 *
 * A pass is the client's own copy of the seat AFC confirmed: match, venue,
 * kick-off, seat and the accreditation number as a QR code, so the Media Desk
 * can find them quickly at collection. The printed ticket from the Media Desk
 * is still what gets the holder in; the pass says so on its back.
 *
 * Each wallet is switched on only by its own environment variables (see
 * .env.example). With none set, the Hub offers no wallet buttons at all.
 *
 *   Apple   APPLE_WALLET_PASS_TYPE_ID, APPLE_WALLET_TEAM_ID,
 *           APPLE_WALLET_CERT, APPLE_WALLET_KEY (PEM or base64 of PEM),
 *           APPLE_WALLET_KEY_PASSPHRASE (if the key has one),
 *           APPLE_WALLET_WWDR (Apple WWDR G4 intermediate, PEM)
 *   Google  GOOGLE_WALLET_ISSUER_ID,
 *           GOOGLE_WALLET_SERVICE_ACCOUNT (the key JSON, or its base64)
 *
 * Links: POST /api/me/tickets/:matchId/wallet signs a short-lived link (HMAC,
 * 10 minutes) that carries what the pass shows; GET /api/wallet/apple/:token
 * builds the .pkpass from it. No session token goes into a URL.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LINK_TTL_MS = 10 * 60 * 1000;
const ICON_DIR = path.join(__dirname, '..', 'public', 'icons');

/** A PEM from an env var: the PEM itself, with \n escapes, or its base64. */
function pemFrom(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (v.includes('-----BEGIN')) return v.replace(/\\n/g, '\n');
  try {
    const decoded = Buffer.from(v, 'base64').toString('utf8');
    return decoded.includes('-----BEGIN') ? decoded : '';
  } catch (e) { return ''; }
}

function jsonFrom(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  try { return JSON.parse(v); } catch (e) { /* maybe base64 */ }
  try { return JSON.parse(Buffer.from(v, 'base64').toString('utf8')); } catch (e) { return null; }
}

function appleConfig() {
  const e = process.env;
  const cfg = {
    passTypeId: (e.APPLE_WALLET_PASS_TYPE_ID || '').trim(),
    teamId: (e.APPLE_WALLET_TEAM_ID || '').trim(),
    cert: pemFrom(e.APPLE_WALLET_CERT),
    key: pemFrom(e.APPLE_WALLET_KEY),
    passphrase: e.APPLE_WALLET_KEY_PASSPHRASE || '',
    wwdr: pemFrom(e.APPLE_WALLET_WWDR),
  };
  return cfg.passTypeId && cfg.teamId && cfg.cert && cfg.key && cfg.wwdr ? cfg : null;
}

function googleConfig() {
  const issuerId = (process.env.GOOGLE_WALLET_ISSUER_ID || '').trim();
  const sa = jsonFrom(process.env.GOOGLE_WALLET_SERVICE_ACCOUNT);
  return issuerId && sa && sa.client_email && sa.private_key ? { issuerId, sa } : null;
}

/** Which wallets this server can issue passes for. */
function available() {
  return { apple: !!appleConfig(), google: !!googleConfig() };
}

// ---- the pass's content ------------------------------------------------------

const ZONE_NAME = { MT: 'Media Tribune', PPP: 'Pitch Photo Position' };

/** "KAS-MT-D017-C" → { short: 'D17 · C', long: 'Desk 17, seat C' }. */
function seatText(code) {
  const s = String(code || '').toUpperCase();
  let m = s.match(/MT-D(\d{3})-([A-Z])$/);
  if (m) return { short: `D${Number(m[1])} · ${m[2]}`, long: `Desk ${Number(m[1])}, seat ${m[2]}`, row: `Desk ${Number(m[1])}`, seat: m[2] };
  m = s.match(/PPP-P(\d{3})$/);
  if (m) return { short: `P${Number(m[1])}`, long: `Position ${Number(m[1])}`, row: '', seat: `P${Number(m[1])}` };
  m = s.match(/PPP-T([A-Z]\d{3})$/);
  if (m) return { short: m[1], long: `Tribune photo seat ${m[1]}`, row: '', seat: m[1] };
  return { short: s, long: s, row: '', seat: s };
}

const venueClean = (name) => String(name || '').replace(/^\[[A-Z0-9]+\]\s*/, '');

/**
 * What the pass shows, from the client and one of their /me/tickets matches.
 * Null when the client holds no confirmed seat for it.
 */
function passData(client, match) {
  if (!match) return null;
  const t = match.ticket;
  const r = match.request;
  const seatCode = t ? t.seatCode : (r && r.status === 'Approved' ? r.assignedSeat : '');
  if (!seatCode) return null;
  return {
    acr: client.accreditationNumber,
    name: client.fullName || client.name || '',
    org: client.organization || client.agencyName || '',
    matchId: match.id,
    matchNumber: match.matchNumber || null,
    stage: match.stage || '',
    teams: (match.teams || []).join(' vs ') || match.id,
    venueCode: match.venueCode || '',
    venue: venueClean(match.venueName) || match.venueCode || '',
    kickoffAt: match.kickoffAt || null,
    zone: (t && t.zone) || (r && r.zone) || '',
    seatCode,
  };
}

// ---- signed links ---------------------------------------------------------------

function linkSecret() {
  const base = process.env.WALLET_LINK_SECRET || process.env.ADMIN_KEY || '';
  return crypto.createHash('sha256').update('mh-wallet-link:' + base).digest();
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function signLink(data, now = Date.now()) {
  const body = b64u(JSON.stringify({ ...data, exp: now + LINK_TTL_MS }));
  const mac = b64u(crypto.createHmac('sha256', linkSecret()).update(body).digest());
  return `${body}.${mac}`;
}

function readLink(token, now = Date.now()) {
  const [body, mac] = String(token || '').replace(/\.pkpass$/, '').split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', linkSecret()).update(body).digest();
  let got;
  try { got = Buffer.from(mac, 'base64url'); } catch (e) { return null; }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!data || !(data.exp > now)) return null;
  return data;
}

// ---- Apple Wallet (.pkpass) -------------------------------------------------------

function readIcon(name) {
  try { return fs.readFileSync(path.join(ICON_DIR, name)); } catch (e) { return null; }
}

function applePassJson(d, cfg) {
  const seat = seatText(d.seatCode);
  const ko = d.kickoffAt ? new Date(d.kickoffAt) : null;
  const kicker = [d.matchNumber ? `MATCH ${d.matchNumber}` : 'MATCH', d.stage].filter(Boolean).join(' · ').toUpperCase();
  const pass = {
    formatVersion: 1,
    passTypeIdentifier: cfg.passTypeId,
    teamIdentifier: cfg.teamId,
    serialNumber: `${d.acr}-${d.matchId}`.replace(/[^A-Za-z0-9._-]/g, '_'),
    organizationName: 'AFC Asian Cup 2027 · Media Hub',
    description: `${ZONE_NAME[d.zone] || 'Media'} ticket · ${d.teams}`,
    logoText: 'Media Hub',
    backgroundColor: 'rgb(20, 29, 99)',
    foregroundColor: 'rgb(255, 255, 255)',
    labelColor: 'rgb(216, 189, 107)',
    sharingProhibited: true,
    barcodes: [{ format: 'PKBarcodeFormatQR', message: d.acr, messageEncoding: 'iso-8859-1', altText: d.acr }],
    eventTicket: {
      headerFields: [{ key: 'seat', label: d.zone === 'PPP' ? 'POSITION' : 'SEAT', value: seat.short }],
      primaryFields: [{ key: 'match', label: kicker, value: d.teams }],
      secondaryFields: [
        { key: 'venue', label: 'VENUE', value: d.venue },
        ...(ko ? [{ key: 'kickoff', label: 'KICK-OFF', value: ko.toISOString(), dateStyle: 'PKDateStyleMedium', timeStyle: 'PKDateStyleShort', ignoresTimeZone: false }] : []),
      ],
      auxiliaryFields: [
        { key: 'zone', label: 'AREA', value: ZONE_NAME[d.zone] || d.zone },
        { key: 'holder', label: 'HOLDER', value: d.name || d.acr },
      ],
      backFields: [
        { key: 'collect', label: 'Collecting your ticket', value: 'This pass is your copy of the seat AFC confirmed. Collect the printed ticket at the Media Desk at the MMC (the day before the match) or at the stadium (matchday), and bring your accreditation. The printed ticket is what admits you.' },
        { key: 'seatLong', label: 'Seat', value: seat.long },
        { key: 'acr', label: 'Accreditation', value: d.acr },
        ...(d.org ? [{ key: 'org', label: 'Organisation', value: d.org }] : []),
      ],
    },
  };
  if (ko) {
    pass.relevantDate = new Date(ko.getTime() - 3 * 3600 * 1000).toISOString();
    pass.expirationDate = new Date(ko.getTime() + 6 * 3600 * 1000).toISOString();
  }
  return pass;
}

function signManifest(manifest, cfg) {
  const forge = require('node-forge');
  const cert = forge.pki.certificateFromPem(cfg.cert);
  const wwdr = forge.pki.certificateFromPem(cfg.wwdr);
  const key = cfg.passphrase
    ? forge.pki.decryptRsaPrivateKey(cfg.key, cfg.passphrase)
    : forge.pki.privateKeyFromPem(cfg.key);
  if (!key) throw new Error('APPLE_WALLET_KEY could not be read (wrong passphrase?)');
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(manifest.toString('binary'));
  p7.addCertificate(cert);
  p7.addCertificate(wwdr);
  p7.addSigner({
    key,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign({ detached: true });
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

/** The .pkpass bytes for one pass. */
async function applePass(d) {
  const cfg = appleConfig();
  if (!cfg) throw new Error('Apple Wallet is not configured');
  const JSZip = require('jszip');
  const icon = readIcon('notification-icon-96.png');
  const icon2x = readIcon('notification-icon-256.png') || icon;
  const files = {
    'pass.json': Buffer.from(JSON.stringify(applePassJson(d, cfg))),
    'icon.png': icon,
    'icon@2x.png': icon2x,
    'logo.png': icon,
    'logo@2x.png': icon2x,
  };
  const manifest = {};
  for (const [name, buf] of Object.entries(files)) {
    if (buf) manifest[name] = crypto.createHash('sha1').update(buf).digest('hex');
  }
  const manifestBuf = Buffer.from(JSON.stringify(manifest));
  const zip = new JSZip();
  for (const [name, buf] of Object.entries(files)) if (buf) zip.file(name, buf);
  zip.file('manifest.json', manifestBuf);
  zip.file('signature', signManifest(manifestBuf, cfg));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---- Google Wallet ("Save to Google Wallet" link) ------------------------------------

const gid = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');
const loc = (value) => ({ defaultValue: { language: 'en-GB', value: String(value) } });

/** The https://pay.google.com/gp/v/save/… link for one pass. */
function googleSaveUrl(d, origin) {
  const cfg = googleConfig();
  if (!cfg) throw new Error('Google Wallet is not configured');
  const seat = seatText(d.seatCode);
  const classId = `${cfg.issuerId}.afc2027-media-${gid(d.matchId)}-${gid(d.zone || 'MT')}`;
  const objectId = `${cfg.issuerId}.${gid(d.acr)}-${gid(d.matchId)}`;
  const ko = d.kickoffAt ? new Date(d.kickoffAt) : null;
  const logo = origin && origin.startsWith('https://') ? { sourceUri: { uri: `${origin}/icons/notification-icon-256.png` } } : undefined;
  const cls = {
    id: classId,
    issuerName: 'AFC Asian Cup 2027 · Media Hub',
    reviewStatus: 'UNDER_REVIEW',
    eventName: loc(d.teams),
    venue: { name: loc(d.venue || d.venueCode), address: loc('Riyadh, Saudi Arabia') },
    hexBackgroundColor: '#141D63',
    ...(logo ? { logo } : {}),
    ...(ko ? { dateTime: { start: ko.toISOString() } } : {}),
  };
  const obj = {
    id: objectId,
    classId,
    state: 'ACTIVE',
    ticketHolderName: d.name || d.acr,
    seatInfo: {
      section: loc(ZONE_NAME[d.zone] || d.zone || 'Media'),
      ...(seat.row ? { row: loc(seat.row) } : {}),
      seat: loc(seat.seat),
    },
    barcode: { type: 'QR_CODE', value: d.acr, alternateText: d.acr },
    textModulesData: [{
      id: 'collect',
      header: 'Collecting your ticket',
      body: 'Collect the printed ticket at the Media Desk (MMC the day before, or the stadium on matchday) with your accreditation. The printed ticket is what admits you.',
    }],
    ...(ko ? { validTimeInterval: { end: { date: new Date(ko.getTime() + 6 * 3600 * 1000).toISOString() } } } : {}),
  };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: cfg.sa.client_email,
    aud: 'google',
    typ: 'savetowallet',
    iat: now,
    ...(origin ? { origins: [origin] } : {}),
    payload: { eventTicketClasses: [cls], eventTicketObjects: [obj] },
  };
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify(claims));
  const sig = b64u(crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), cfg.sa.private_key));
  return `https://pay.google.com/gp/v/save/${head}.${body}.${sig}`;
}

module.exports = {
  available,
  passData,
  signLink,
  readLink,
  applePass,
  applePassJson,
  googleSaveUrl,
  seatText,
  LINK_TTL_MS,
};
