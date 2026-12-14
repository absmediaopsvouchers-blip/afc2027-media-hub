# MEO seat maps (mirrored files)

My Hub's match-ticket screens (`src/meo-tickets.js`) read and write the MEO Desk
Portal's Firestore. They must agree with the Desk Portal and the Central
Dashboard about which seats exist, which can be issued, and which zone a role
uses. So these files are copies of the MEO originals, not re-implementations.

| File here                | Copied from                                         |
| ------------------------ | --------------------------------------------------- |
| `tribuneLayout.mjs`      | Desk Portal `src/lib/tribuneLayout.js`              |
| `ticketReservations.mjs` | Desk Portal `src/lib/ticketReservations.js`         |
| `mealWindows.mjs`        | Desk Portal `src/lib/mealWindows.js`               |
| `ticketApproval.mjs`     | Central Dashboard `shared/ticketApproval.js`        |
| `mediaPriority.mjs`      | Desk Portal `src/lib/mediaPriority.js` (P1–P4 tiers, used by `src/ticket-alerts.js`; `test/ticket-alerts.test.js` checks it is an exact copy) |
| `KAS.mjs`, `PAF.mjs`     | Desk Portal `src/lib/tribuneMaps/` (generated maps) |

## Rules

- Do not edit these files here. Change the original, then copy it over again
  unchanged, apart from the two-line `MIRROR` header on the hand-written files.
- The generated stadium maps (`KAS.mjs`, `PAF.mjs`) keep their own
  "GENERATED" header. When the Desk Portal adds a stadium map, copy it here too;
  stadiums without a map fall back to a plain desk grid in My Hub.
- They are ES modules. `src/meo-tickets.js` (CommonJS) loads them with dynamic
  `import()`.
- After copying, run `npm test`: `test/meo-tickets.test.js` checks seat states,
  zones and request rules against the seed in `test/helpers/meo-seed.js`.

## Who decides

The Hub only files a request (`ticketRequests/{acr}__{matchId}`, `source: 'hub'`,
status `Pending`, with the client's preferred seat) and lets the client
withdraw it while it is Pending or Waitlisted. AFC approves, waitlists or
declines it in the Central Dashboard, which also assigns the final seat.
