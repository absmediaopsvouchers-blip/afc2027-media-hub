---
name: afc2027-shared-appsettings
description: Firestore appSettings docs shared between the AFC2027 Dashboard and PC Attendance Counter
metadata: 
  node_type: memory
  type: project
  originSessionId: bc7b02a6-4683-41ca-bd9a-970340b48bcd
  modified: 2026-07-26T21:12:33.971Z
---

The AFC2027 apps share config via Firestore `appSettings/*` docs (rule: signed-in read, admin write — a catch-all `match /appSettings/{settingId}`, so new docs need no rules change). Managed from the Dashboard **Design** tab; the Attendance Counter subscribes live (no redeploy):

- `appSettings/theme` — Dashboard identity + colours; also holds `attendanceAppName` used by the counter.
- `appSettings/appIcon` / `appSettings/attendanceAppIcon` — PWA icon sets (dashboard vs counter, independent).
- `appSettings/venues` — `{ list: [{ id, name, type }] }` where type is `mmc`|`stadium`. The official venue catalogue; Events form uses it, and the counter filters by role. Seeded from `src/config/venues.js` in each repo when the doc is absent.
- `appSettings/attendanceDesign` — `{ primaryColor, secondaryColor, headerColor, logoUrl }` for the counter's look; logo stored inline as a downscaled data URL (counter doesn't read the `assets` collection).

Events store `venue` (name), `venueId`, `venueType`; legacy events (name only) are handled by type inference in `src/config/venues.js`. See [[afc2027-deploy-architecture]].
