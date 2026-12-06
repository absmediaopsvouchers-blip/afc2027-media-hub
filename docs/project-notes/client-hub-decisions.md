---
name: client-hub-decisions
description: "The three locked Client Hub decisions; M1-M5 all shipped, with what is still unverified."
metadata:
  node_type: memory
  type: project
  originSessionId: 9015fc5e-2357-45ca-885c-ba503e1abe04
  modified: 2026-12-05T13:17:16.993Z
---

Three decisions the user locked in on 2026-12-03 for the Client Hub build:

1. **Client auth** — `/api/auth/login` requires email AND accreditation number
   matched together against the same MEO roster record, issuing an opaque `cl_`
   bearer token (`client_sessions`, `x-client-token`). Since 2026-12-04 meal
   vouchers need this session too (see below). **Shipped** in Milestone 3.
2. **MEO profile fields** — SUPERSEDED on 2026-12-05: MEO now owns every
   profile field (see the 2026-12-05 entry at the end). The Hub no longer owns
   tier, locker, gift or bib, and there are no correction requests.
3. **News attachments** — PDF/Word uploads live in a `news_attachments` table
   (`content BYTEA`, FK to `news(id)` ON DELETE CASCADE), with metadata entries
   in the `news.attachments` JSON column carrying a download URL. **Shipped**
   in Milestone 4 (commit `a74c53d`). The legacy image path in
   `validateAttachments` (small files as base64 data URLs) was deliberately
   left in place.

Also decided: keep `client_profiles.email` UNIQUE and always normalized
(`TRIM(LOWER(...))`), and surface a clash as a structured `EMAIL_CONFLICT`
naming both accreditations so an admin can resolve it, rather than failing the
MEO sync.

All five milestones are shipped. **M5** (commit `fe4e15a`, 2026-12-04) added
`public/js/client-hub.js` (the `#me` tab) and `public/js/admin-hub.js` (the
admin Client Hub group plus Training Schedule), with `admin.js` kept as the
shell that only dispatches into it.

All admin Hub screens were clicked through on 2026-12-04 (uncommitted fixes:
decision panel layout, locker-venue list, kick-off drifting by the UTC offset on
every match save, cache `media-hub-v45`). Also decided then: approving a VAPP
re-checks the quota against already-approved permits (409
`VAPP_QUOTA_EXHAUSTED`), so lowering a quota under waiting requests holds them.

Decided by the user on 2026-12-04 (built, not yet committed):
- **Meal vouchers only inside My Hub.** Public `/api/vouchers` POST/list answer
  401 `HUB_SIGNIN_REQUIRED`; vouchers come from `POST /api/me/vouchers`. The old
  Meals tab is gone and `#voucher` links open My Hub > Meals.
- **Match tickets (MT/PPP) come from the MEO Desk Portal Firestore**, not the
  Hub's own inventory. Clients choose a seat in My Hub; the Hub writes
  `ticketRequests/{acr}__{matchId}` with `source: 'hub'`, status Pending.
  **AFC approves in the Central Dashboard only.** The Hub's own matches remain
  for VAPP parking; its old seat inventory/booking code is left dormant.
  Seat-layout files are mirrored copies (`src/meo-seatmaps/README.md`).
- The PWA was restyled (`public/css/client.css`, cache `media-hub-v46`).
- The Desk Portal's `SOURCE_LABELS` names `hub` "Media Hub" with its own filter
  chip (uncommitted in that repo); the Central Dashboard already had it.

Known gap flagged to the user: a MEO roster record with no `email` field can
never log into the Hub, since there is no stored half to match the pair
against. That is the correct security answer but a silent lockout — the desk
message is all the client sees.

See [[afc2027-deploy-architecture]] for how this reaches production.

Decided by the user on 2026-12-05: the client ticket-booking spec
(`claude_code_spec_media_hub_client_ticket_booking.md`) does **not** replace
AFC approval. Its self-service parts (instant "Your Seat", QR e-ticket,
Modify/Cancel, atomic seat swap) stay out; MT/PPP remain requests decided in
the Central Dashboard with a printed ticket from the Media Desk. The spec's
other parts (3-state legend, hiding free counts and collection status, styling,
match cards, PHO switch, pinch-zoom) are still open to adopt.

Decided by the user on 2026-12-05 (built; Media Hub and Dashboard both
uncommitted at the time of writing):
- **Clients cannot change their profile.** Correction requests are gone; the
  only route is a Media Operations Desk or the VMM, in the MEO portal. My Hub
  Profile is read-only.
- **No priority tier** shown or edited anywhere (the column stays only because
  the store writes whole rows).
- **MEO owns all profile fields** (name, role, agency, position, phone, lockers,
  gift, photo bib, photographer flag from role). requireClient re-reads
  `clients/{acr}` when the stored copy is over 60 s old; a missing MEO doc
  ends the session. Admin Client Profiles is read-only when MEO is connected.
- **Hub matches/permits/VAPP quota removed.** Stadium parking = MEO
  `vappRequests/{acr}__{matchId}` (source 'hub'), filed from My Hub > Parking.
- **Parking is decided in the Central Dashboard AND the MEO portal.** The
  Dashboard's Vehicle Permits page has a Parking Requests view (admins plus
  approvers holding the vapp tab): approve, reject, or **reassign to another
  person**. A reassignment writes a new Approved request for the new person
  and closes the original as Rejected (`reassignedTo`). The applicant's note
  never names the new holder.
