---
name: afc2027-deploy-architecture
description: "How the AFC2027 Dashboard and PC Attendance Counter deploy, and their Railway/Firebase wiring"
metadata: 
  node_type: memory
  type: project
  originSessionId: bc7b02a6-4683-41ca-bd9a-970340b48bcd
  modified: 2026-12-05T17:52:02.717Z
---

AFC2027 Media Ops suite deploy facts (as of 2026-07-27):

- **Dashboard** and **PC Attendance Counter** are separate git repos that deploy to Railway **manually via `railway up`** (not git-push-triggered). `master` is the deploy-of-record for both — keep master = production to avoid drift.
  - Dashboard → Railway service now named **`Dashboard`** (renamed from `afc2027-central-dashboard`; `railway up --service afc2027-central-dashboard` fails with "Service not found", so deploy by id `14c248b8-3386-4d55-99c7-bff9e696913f`), URL https://afc2027-central-dashboard-production.up.railway.app
  - PC Attendance Counter → Railway service `afc2027-attendance-counter` (id `c1c8d0c1-c1fa-4563-b9da-6d004c9c0971`), URL https://afc2027-attendance-counter-production.up.railway.app
  - **Media Hub** (the Node/Express voucher app, repo `afc2027-media-hub`) → Railway service **`web`** (id `53d642d8-bd77-456d-938e-f0e55b8aac0d`), URL https://web-production-28399.up.railway.app. **As of 2026-12-05 a `git push` to `main` auto-deploys it** (service source = GitHub main); `railway up` also works. Verify live: `/sw.js` contains `media-hub-vNN`; `POST /api/auth/login` with an unknown email returns 403 `NOT_ACCREDITED`.
  - **Railway config moved to IaC on 2026-12-05** (Config as Code / railway.json retired 2026-12-01): Media Hub settings live in `.railway/railway.ts` (partial `web`, variables unmanaged); `railway.json` deleted. `railway config plan`/`apply` — every apply redeploys main. On this Windows box the npm-installed CLI needs PowerShell with `$env:_ = "$env:APPDATA\npm\node_modules\@railway\cli\bin\railway.exe"` and calling `& $env:_ config plan`, or the SDK's version check fails ("requires Railway CLI 5.42.1"). Don't restate Railway defaults (builder DOCKERFILE, restart ON_FAILURE/10) in the file: they read back as null and plan never settles. Dashboard / Counter / MEO portal have no railway.json, so `railway up` there is unaffected.
  - **MEO Desk Portal** (React/Vite + Firestore, repo `meo-desk-portal`) → Railway service `meo-desk-portal` (id `17f1d111-8df8-4e9c-b55b-316db65d5b48`), URL https://meo-desk-portal-production.up.railway.app.
  - Railway project: "Media Hub and Ops Project" (id `36ce95da-cc7b-4222-9971-c4b00ef356ec`), env production (id `fa33f9e0-dca3-48aa-ade3-ffbcf1868597`).
- Both React/Vite apps share **one Firebase project** (afc2027-central-dashboard). Firestore is the shared backend; the PC Attendance Counter reads config the Dashboard writes.
- **Counter roles** are `vmm` (Venue Media Manager → stadiums) and `mmc` (MMC Manager → Main Media Centre); dashboard managers are `vmm_manager`/`mmc_manager` (read-only). See [[afc2027-shared-appsettings]].
- Both apps are installable PWAs; the SW serves an admin-branded manifest from a cache. See [[pwa-rename-fix]] for the rename-propagation behaviour.
- **Media Hub ADMIN_KEY was rotated on 2026-12-01** (Railway `web` service, production env) — any admin key quoted in notes, screenshots or older sessions before that date is dead. The value lives only in Railway and the local `.env` (gitignored); local dev and production deliberately use *different* keys, per the `.env` header. Same for `VOLUNTEER_KEY`/`EDITOR_KEY`/`BROADCAST_KEY` if those are ever rotated.
