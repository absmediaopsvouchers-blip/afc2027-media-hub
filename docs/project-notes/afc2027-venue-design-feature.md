---
name: afc2027-venue-design-feature
description: "Venue catalogue + role filtering + Attendance Counter design controls — shipped, with one open follow-up"
metadata: 
  node_type: memory
  type: project
  originSessionId: bc7b02a6-4683-41ca-bd9a-970340b48bcd
  modified: 2026-07-26T21:27:20.251Z
---

Shipped live to production 2026-07-27 (Dashboard `f148ff5`, PCAC `54ad52d`):

- **Venue dropdown** in the Dashboard Events form, backed by a central catalogue.
- **Role-based filtering** in the PC Attendance Counter: `mmc` role sees only the Main Media Centre, `vmm` sees only stadiums (multi-stadium: VMM picks from all stadiums each session — no per-user venue assignment, chosen deliberately).
- **Attendance Counter design controls** (Dashboard → Design → Attendance Counter): logo upload + primary/secondary/header colours, fetched live by the counter (no redeploy).
- Data model lives in `appSettings/venues` + `appSettings/attendanceDesign` — see [[afc2027-shared-appsettings]].

**OPEN FOLLOW-UP (as of 2026-07-27):** the venue catalogue still holds the *placeholder* seed stadium names from `src/config/venues.js` (King Fahd International, King Saud University, Prince Faisal bin Fahd, Al-Awwal Park). The user needs to replace these with the official AFC 2027 venue list via Dashboard → Design → Venues. These names were seeded as editable defaults, NOT verified as authoritative — don't treat them as final. Once replaced, this follow-up is done.
