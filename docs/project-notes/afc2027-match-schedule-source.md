---
name: afc2027-match-schedule-source
description: "Where MEO's match list and kick-off times come from (Dashboard Events tab), and the on-hold AFC 2027 schedule replacement"
metadata:
  node_type: memory
  type: project
  originSessionId: 164df768-cffc-4947-99ad-388d5e668dca
  modified: 2026-12-05T19:55:19.153Z
---

MEO `publicMatches` (parking/VAPP) and `ticketMatches` are written by the Dashboard's sync from its `events` collection (shared/vappMatch.js, shared/ticketMatch.js) — never edit them directly in MEO; the next Events-tab save overwrites them. Kick-off = the `kickOff` field the Events tab's match setup stores on every event (fixed in Dashboard a3f6f8a on 2026-12-05; before that the sync ignored it and every match reached MEO with kickoffAt null).

As of 2026-12-05 the 15 matches (M01–M15) are Gulf-side matches at KAS/PAF dated 23 Sep–6 Oct 2026, with 108 attendance records + 42 photos and 17 MEO ticket matches tied to their 106 events. The user chose to keep them and **hold** replacing them with the AFC Asian Cup 2027 schedule (51 matches, official PDF in the project root has dates/venues but no kick-off times). Replacing needs a backup first because match numbers collide (M01–M15). M12's kick-off was a 20:29 typo; corrected to 20:30 on 2026-12-05 at the user's request.

Re-sync script pattern: scratchpad resync.mjs run via `railway run` on the Dashboard service (has FIREBASE_SERVICE_ACCOUNT + MEO_FIREBASE_SERVICE_ACCOUNT). See [[afc2027-deploy-architecture]].
