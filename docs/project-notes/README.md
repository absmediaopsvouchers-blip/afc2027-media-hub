# Project notes

Decisions and operational facts for the AFC 2027 Media Hub, MEO Desk Portal and Central Dashboard, kept by Claude Code across sessions. Copied here on 2026-12-06 so they are versioned with the code; the working copy lives in Claude Code's memory folder and may be newer.

- [AFC2027 deploy architecture](afc2027-deploy-architecture.md) — Railway services + Firebase wiring; Media Hub auto-deploys on push to main and uses .railway/railway.ts IaC (not railway.json).
- [AFC2027 shared appSettings](afc2027-shared-appsettings.md) — Firestore docs (theme, venues, attendanceDesign, icons) shared between the two apps and managed from the Design tab.
- [PWA rename fix](pwa-rename-fix.md) — how admin name changes reach installed PWAs (SW manifest-override cache + versioned href) and the iOS reinstall limitation.
- [Venue + design feature](afc2027-venue-design-feature.md) — venue dropdown / role filtering / counter design controls (LIVE); open follow-up: replace placeholder stadium names with official ones.
- [Match schedule source](afc2027-match-schedule-source.md) — MEO matches/kick-offs come from Dashboard events (kickOff field, fixed a3f6f8a); AFC 2027 schedule replacement on hold.
- [ZZ TEST live-day data](afc2027-zztest-live-data.md) — fake M81–M88 re-seeded in production 2026-12-06 for testing; user deletes later; client 53588's M87 ticket docs are real, ask before deleting.
- [Client Hub decisions](client-hub-decisions.md) — auth/news decisions; vouchers only in My Hub; MT/PPP via MEO with AFC approval kept; 2026-12-05: MEO owns all profile fields (read-only, no tier, 60s refresh), parking = MEO vappRequests decided in Dashboard + MEO, reassign = another person.
- [Hub↔MEO voucher decisions](hub-meo-voucher-decisions.md) — 2026-12-06: QR vouchers in MEO voucherLog with shared limit, QR/paper switches in MEO admin, messages in Hub admin, real-data profile redesign.
