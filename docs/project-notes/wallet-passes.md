# Wallet passes for approved match tickets

Added 2026-12-15. Code: `src/wallet.js`, routes in `src/routes.js`
(`POST /api/me/tickets/:matchId/wallet`, `GET /api/wallet/apple/:token`),
test: `test/wallet.test.js`.

- An approved Media Tribune seat / pitch photo position can be added to Apple
  Wallet (.pkpass) or Google Wallet (save link). The pass shows match, venue,
  kick-off, seat and a QR of the accreditation number. Its back says the
  printed ticket from the Media Desk is still what admits the holder.
- The server re-reads the client's tickets from MEO before building a pass, so
  only a seat AFC confirmed becomes a pass.
- Apple links are HMAC-signed and live 10 minutes (no session token in a URL).
- Buttons are hidden until the env vars below are set on Railway. iPhone sees
  only Apple, Android only Google, desktop both.

## Turning it on (Railway variables)

Apple Wallet (Apple Developer account):
1. Certificates, IDs & Profiles → Identifiers → Pass Type IDs → "+".
2. Create the Pass Type ID certificate, export it as .p12, then
   `openssl pkcs12 -in pass.p12 -clcerts -nokeys -out cert.pem -legacy` and
   `openssl pkcs12 -in pass.p12 -nocerts -out key.pem -legacy`.
3. Download Apple WWDR G4 (`AppleWWDRCAG4.cer`):
   `openssl x509 -inform der -in AppleWWDRCAG4.cer -out wwdr.pem`.
4. Set `APPLE_WALLET_PASS_TYPE_ID`, `APPLE_WALLET_TEAM_ID`,
   `APPLE_WALLET_CERT`, `APPLE_WALLET_KEY`, `APPLE_WALLET_KEY_PASSPHRASE`
   (if any), `APPLE_WALLET_WWDR` — PEM text or its base64.

Google Wallet (Google Pay & Wallet Console):
1. Create an issuer account; note the Issuer ID.
2. In Google Cloud enable the Google Wallet API, create a service account with
   a JSON key, and add its email as a user in the Wallet console.
3. Set `GOOGLE_WALLET_ISSUER_ID` and `GOOGLE_WALLET_SERVICE_ACCOUNT` (the JSON
   or its base64). New issuers are in demo mode (only test users can save)
   until Google grants publishing access.

Optional: `WALLET_LINK_SECRET` (defaults to one derived from `ADMIN_KEY`).

The buttons are styled black "Add to … Wallet" buttons, not the official
badge artwork; swap in Apple's and Google's badge SVGs before a wide launch
if brand review wants them.
