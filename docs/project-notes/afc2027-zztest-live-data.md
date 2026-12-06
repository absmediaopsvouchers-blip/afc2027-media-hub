---
name: afc2027-zztest-live-data
description: ZZ TEST fake matches M81–M88 (6–9 Dec 2026) are seeded in PRODUCTION for testing; the user will ask to delete them later
metadata:
  node_type: memory
  type: project
  originSessionId: f9a40cea-8f65-4bb1-b85a-66959eed87db
  modified: 2026-12-06T20:44:52.292Z
---

Fake "live days" test data is in **production** (there is no staging): M81–M88 on 6–9 Dec 2026, PAF 18:00 + KAS 21:00 AST, teams "ZZ TEST A".."P", every doc `testData: true`.
- Dashboard: 56 events (7 per match), drsMatchDays 2026-12-06..09.
- MEO: publicMatches + ticketMatches (68 seatMaps) M81–M88; clients ZZTEST-LIVE-1/2/3 (@example.test); 4 pending vappRequests; 5 pending ticketRequests.

History: seeded 2026-12-06 morning, removed that evening, re-seeded the same evening because the user wants to keep testing ("I will delete it later").

**Real client 53588 on M87:** `ticketRequests/53588__M87` and `ticketClaims/M87::PAF-MT-D021-C` (Approved, issued from the Dashboard by the user) are NOT tagged testData. The user chose to keep them when deleting. After the re-seed the seat MT-D021-C was marked taken again ('A' in seatMaps/MT-01, counts["MT::MMC"]=1) so it can't be double-issued.

**How to delete when asked:** the script `C:\Magic Folder\AFC2027 Asian Cup Riyadh\test-data\zztest-live.mjs --remove` (via `railway run` on the Dashboard service, id 14c248b8-…; copy it to a path without spaces first or cmd breaks the quoting) deletes every request/claim on M81–M88 even if untagged, so ask about 53588's two docs again or filter by `testData`. Running sheets (drsHeaders) and audit-log entries are not removed by it. Related: [[afc2027-match-schedule-source]].
