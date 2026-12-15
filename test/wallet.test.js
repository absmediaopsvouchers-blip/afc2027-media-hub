'use strict';

// Wallet passes for approved tickets (src/wallet.js), with throwaway
// self-signed certificates standing in for Apple's and a fresh RSA key for
// Google's service account.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const forge = require('node-forge');
const JSZip = require('jszip');

function selfSigned(cn, issuer) {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = String(Math.floor(Math.random() * 1e9));
  cert.validity.notBefore = new Date(Date.now() - 86400e3);
  cert.validity.notAfter = new Date(Date.now() + 86400e3);
  cert.setSubject([{ name: 'commonName', value: cn }]);
  cert.setIssuer([{ name: 'commonName', value: issuer ? issuer.cn : cn }]);
  cert.sign(issuer ? issuer.key : keys.privateKey, forge.md.sha256.create());
  return { cn, cert, key: keys.privateKey };
}

const wwdr = selfSigned('Test WWDR');
const signer = selfSigned('Pass Type ID: pass.test.media', wwdr);
const { privateKey: gKey, publicKey: gPub } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

process.env.ADMIN_KEY = process.env.ADMIN_KEY || 'test-admin-key';
process.env.APPLE_WALLET_PASS_TYPE_ID = 'pass.test.media';
process.env.APPLE_WALLET_TEAM_ID = 'TEAM123456';
process.env.APPLE_WALLET_CERT = Buffer.from(forge.pki.certificateToPem(signer.cert)).toString('base64');
process.env.APPLE_WALLET_KEY = forge.pki.privateKeyToPem(signer.key);
process.env.APPLE_WALLET_WWDR = forge.pki.certificateToPem(wwdr.cert);
process.env.GOOGLE_WALLET_ISSUER_ID = '3388000000000000000';
process.env.GOOGLE_WALLET_SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'wallet@test.iam.gserviceaccount.com',
  private_key: gKey.export({ type: 'pkcs8', format: 'pem' }),
});

const wallet = require('../src/wallet');

const client = { accreditationNumber: 'ACR-700103', fullName: 'Demo Press', organization: 'Example Agency' };
const match = (extra) => ({
  id: 'M01', matchNumber: 7, stage: 'Group D', teams: ['Saudi Arabia', 'Japan'],
  venueCode: 'KAS', venueName: '[KAS] King Abdullah Sports City',
  kickoffAt: '2027-01-10T17:00:00.000Z', request: null, ticket: null, ...extra,
});

test('both wallets report available once configured', () => {
  assert.deepStrictEqual(wallet.available(), { apple: true, google: true });
});

test('only a confirmed seat becomes a pass', () => {
  assert.strictEqual(wallet.passData(client, match({ request: { status: 'Pending', seatCode: 'KAS-MT-D017-C' } })), null);
  assert.strictEqual(wallet.passData(client, match({ request: { status: 'Declined' } })), null);
  const fromRequest = wallet.passData(client, match({ request: { status: 'Approved', zone: 'MT', assignedSeat: 'KAS-MT-D017-C' } }));
  assert.strictEqual(fromRequest.seatCode, 'KAS-MT-D017-C');
  assert.strictEqual(fromRequest.venue, 'King Abdullah Sports City');
  const fromTicket = wallet.passData(client, match({ ticket: { seatCode: 'KAS-PPP-P045', zone: 'PPP' } }));
  assert.strictEqual(fromTicket.zone, 'PPP');
});

test('links are signed and expire', () => {
  const data = { acr: 'ACR-1', matchId: 'M01' };
  const token = wallet.signLink(data, 1000);
  assert.strictEqual(wallet.readLink(token, 2000).acr, 'ACR-1');
  assert.strictEqual(wallet.readLink(token + '.pkpass', 2000).matchId, 'M01');
  assert.strictEqual(wallet.readLink(token, 1000 + wallet.LINK_TTL_MS + 1), null);
  const [body, mac] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ acr: 'ACR-2', matchId: 'M01', exp: 9e15 })).toString('base64url');
  assert.strictEqual(wallet.readLink(`${forged}.${mac}`, 2000), null);
  assert.strictEqual(wallet.readLink(body, 2000), null);
});

test('Apple pass: pass.json, manifest hashes and a detached signature', async () => {
  const d = wallet.passData(client, match({ ticket: { seatCode: 'KAS-MT-D017-C', zone: 'MT' } }));
  const buf = await wallet.applePass(d);
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files).sort();
  assert.deepStrictEqual(names, ['icon.png', 'icon@2x.png', 'logo.png', 'logo@2x.png', 'manifest.json', 'pass.json', 'signature']);

  const pass = JSON.parse(await zip.file('pass.json').async('string'));
  assert.strictEqual(pass.passTypeIdentifier, 'pass.test.media');
  assert.strictEqual(pass.eventTicket.headerFields[0].value, 'D17 · C');
  assert.strictEqual(pass.eventTicket.primaryFields[0].value, 'Saudi Arabia vs Japan');
  assert.strictEqual(pass.barcodes[0].message, 'ACR-700103');
  assert.ok(pass.relevantDate && pass.expirationDate);

  const manifestText = await zip.file('manifest.json').async('string');
  const manifest = JSON.parse(manifestText);
  for (const name of names.filter((n) => n !== 'manifest.json' && n !== 'signature')) {
    const bytes = await zip.file(name).async('nodebuffer');
    assert.strictEqual(manifest[name], crypto.createHash('sha1').update(bytes).digest('hex'), name);
  }

  // The signature is PKCS#7 signed-data over manifest.json, carrying both certificates.
  const sig = await zip.file('signature').async('nodebuffer');
  const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(sig.toString('binary')));
  assert.strictEqual(p7.certificates.length, 2);
  const digestAttr = p7.rawCapture.authenticatedAttributes
    .map((a) => forge.asn1.derToOid(a.value[0].value))
    .includes(forge.pki.oids.messageDigest);
  assert.ok(digestAttr);
});

test('Google: a signed save-to-wallet JWT with the class and object', () => {
  const d = wallet.passData(client, match({ request: { status: 'Approved', zone: 'MT', assignedSeat: 'KAS-MT-D017-C' } }));
  const url = wallet.googleSaveUrl(d, 'https://hub.example.test');
  assert.ok(url.startsWith('https://pay.google.com/gp/v/save/'));
  const jwt = url.slice('https://pay.google.com/gp/v/save/'.length);
  const [h, b, s] = jwt.split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${b}`), gPub, Buffer.from(s, 'base64url')));
  const claims = JSON.parse(Buffer.from(b, 'base64url').toString('utf8'));
  assert.strictEqual(claims.typ, 'savetowallet');
  assert.deepStrictEqual(claims.origins, ['https://hub.example.test']);
  const obj = claims.payload.eventTicketObjects[0];
  assert.strictEqual(obj.classId, claims.payload.eventTicketClasses[0].id);
  assert.match(obj.id, /^3388000000000000000\.[A-Za-z0-9._-]+$/);
  assert.strictEqual(obj.seatInfo.seat.defaultValue.value, 'C');
  assert.strictEqual(obj.seatInfo.row.defaultValue.value, 'Desk 17');
  assert.strictEqual(obj.barcode.value, 'ACR-700103');
});
