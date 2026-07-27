# Session Handoff — AFC2027 Media Hub (Meal Vouchers System)

## 1. Session Summary & Next Focus

This session hardened the **Media Hub** PWA (AFC Asian Cup 2027 meal-voucher app): shipped a closed-loop MEO accreditation auth gateway, ACR-keyed anti-cheat vouchers, a transactional audit trail + admin Client Profile view, per-location meal allowances, and a batch of iOS PWA UX fixes (bottom safe-area gap, stale-shell FOUC, login gate UX).

**Next focus:** Await user's on-device confirmation that the final fix (SW network-first, commit `db2198e`) resolved the iPhone 15 Pro Max bottom gap + old-design flash after **two clean relaunches**. If the gap persists, the agreed fallback is to swap the app shell from `position:fixed; inset:0` to the `html,body { height:100% }` chain in `public/css/styles.css`.

## 2. Environment & Current State

- **Branch:** `main` (tool-verified). All feature work committed AND pushed to `origin/main`.
- **Working tree:** clean except two PRE-EXISTING, unrelated items — do NOT commit them without asking the user:
  - `D "AFC2027 Media Hub - Onboarding Guide.pptx"` (unstaged deletion, predates session)
  - `?? promo_materials/` (untracked, predates session)
- **Modified/created this session (all committed):**
  - Backend: `src/routes.js`, `src/meo-auth.js` (new), `src/push.js`, `src/rules.js` (read only), `src/seed.js`, `src/store/{file-store,pg-store,mongo-store}.js`, `src/store/schema.sql`, `package.json`, `.env.example`
  - Frontend: `public/js/{app.js,admin.js,common.js}`, `public/css/{styles.css,admin.css}`, `public/index.html`, `public/sw.js`, `public/icons/notification-*.{svg,png}`
- **System status:** Node syntax-checked clean (`node --check` on all changed JS). `vite build` N/A (Media Hub is plain server-rendered JS, no build step). No automated test suite exists in this repo. Production live & verified via curl on Railway.
- **Deployment:** All four apps live in one Railway project `Media Hub and Ops Project` (id `36ce95da-cc7b-4222-9971-c4b00ef356ec`), env `production` (id `fa33f9e0-dca3-48aa-ade3-ffbcf1868597`). Each deploys via `railway up` **from its own repo directory** — git push alone does NOT auto-deploy. Deploy targets (service name · id · URL):
  - **Media Hub** (this app · repo `afc2027-media-hub`) → `web` · `53d642d8-bd77-456d-938e-f0e55b8aac0d` · `https://web-production-28399.up.railway.app`. Postgres backend. Live SW cache `media-hub-v30`.
  - **MEO Desk Portal** (repo `meo-desk-portal`) → `meo-desk-portal` · `17f1d111-8df8-4e9c-b55b-316db65d5b48` · `https://meo-desk-portal-production.up.railway.app`. Vite/React + Firestore.
  - **Central Dashboard** (repo `afc2027-central-dashboard`) → `Dashboard` · `14c248b8-3386-4d55-99c7-bff9e696913f` · `https://afc2027-central-dashboard-production.up.railway.app`. Vite/React + Firestore.
  - **PC Attendance Counter** (repo `afc2027-attendance-counter`) → `PC-Attendance-Counter` · `c1c8d0c1-c1fa-4563-b9da-6d004c9c0971` · `https://afc2027-attendance-counter-production.up.railway.app`. Vite/React + Firestore.

## 3. What's Left To Do (Next Steps)

- [ ] **User verification** of `db2198e` on the physical iPhone 15 Pro Max: fully close + relaunch the PWA **twice** (SW takes one transitional launch to swap from old cache-first v25 to network-first v26). Confirm the bottom gap and old-design flash are gone.
- [ ] **If gap persists:** in `public/css/styles.css`, replace the `body { position: fixed; inset: 0; ... }` shell with `html, body { height: 100%; }` + keep the flex column; bump SW cache to `v27`; redeploy.
- [ ] **Behavior confirmation (open question, not a bug):** the Meals tab now requires accredited-email login for everyone (strict MEO gate is LIVE in prod). User was told; confirm this is acceptable or scope the gate to engage only when MEO key is set.
- [ ] **Optional:** no automated tests exist. If desired, add a minimal test harness for `src/rules.js` (checkEligibility) and the ACR dedup path in `src/routes.js`.

## 4. Key Decisions & Rationale

- **MEO auth via Firebase Admin, env-gated:** `src/meo-auth.js` lazily requires `firebase-admin` and reads `MEO_SERVICE_ACCOUNT_JSON` (already set in Railway by the user; strict gate is ACTIVE). If unset it degrades to open behavior — same pattern as VAPID push keys. MEO client docs use the accreditation number as the Firestore doc id; lookup is by `email` field (lowercased, with raw fallback).
- **ACR_ID as primary key + per-location dedup:** anti-cheat key is `(accreditationNumber, locationId, mealType, date)` — enforced app-level via `store.findAcrMealVouchers(...)`, NOT a DB unique constraint (avoids risky migration on live data). Per-location so a client can hold Lunch+Dinner at MMC AND a Media Café Meal at each stadium, while still blocking same-meal/same-venue double-claims from a second device. Meal/"shift" = the existing meal type (Lunch/Dinner/Meal).
- **iOS bottom gap root cause was the service worker, not CSS:** the SW was cache-first for the whole shell, serving a stale `index.html` whose old `<meta viewport>` lacked `viewport-fit=cover`, so `position:fixed` stopped above the home indicator. Fix = SW **network-first** for HTML/CSS/JS/manifest (cache fallback offline); icons stay cache-first. This also killed the old-design flash.
- **Branding FOUC fix:** theme cached to `localStorage['mh.theme']` and applied synchronously in `init()` (via `readCachedTheme()` + `applyTheme` + `applyBrandTextFromTheme`) BEFORE first paint/`buildNavs`, so custom colors + tab labels are right on frame one.
- **Login no longer auto-opens a ticket:** `fetchActiveForAuth()` now lists today's vouchers instead of calling `showTicket()` — the earlier auto-display read as "auto-generation." Server confirmed to create zero vouchers on login.

## 5. Suggested Next Actions (Skills & Commands)

- **Suggested Skills:**
  - `anthropic-skills:session-handoff` — re-run at the next pause point.
  - No project-specific test/build skill applies (no build step, no test suite). If adding tests later, use the general coding flow.
- **Terminal commands to run first on waking up:**
  - `cd "/c/Magic Folder/AFC2027 Asian Cup Riyadh/Meal Vouchers System" && git log --oneline -5` — confirm HEAD is `db2198e`.
  - `curl -s https://web-production-28399.up.railway.app/sw.js | grep -oE "media-hub-v[0-9]+" | head -1` — confirm prod is `v26`.
  - `curl -s -w "\n%{http_code}\n" -X POST https://web-production-28399.up.railway.app/api/auth/login -H "Content-Type: application/json" -d '{"email":"nobody@nowhere.test"}'` — expect `403 NOT_ACCREDITED` (confirms MEO strict gate live).
  - Redeploy after any change: `railway up --detach` from the app's own repo dir (each is linked to its service — see §2 deploy targets). Media Hub dir is now `…/AFC2027 Asian Cup Riyadh/Media Hub` (renamed from `Meal Vouchers System`). Sibling apps redeploy the same way from their own dirs.
  - Local dev: `ADMIN_KEY=local-dev-admin VOLUNTEER_KEY=local-dev-vol node server.js` (file-store backend, MEO gate off → legacy open mode for easy testing).

## 6. Artifact References

- Recent commits (newest first): `db2198e`, `52c83b3`, `76f00f2`, `b8eab3e`, `46f856d` — on `origin/main`, repo `github.com/absmediaopsvouchers-blip/afc2027-media-hub`.
- Closed-loop auth module: `src/meo-auth.js`; login route + ACR dedup + audit logging: `src/routes.js` (`/api/auth/login`, `/api/vouchers`, `/api/vouchers/active`, `/api/admin/client-profile`).
- Voucher business policy: `src/rules.js` (`checkEligibility`, `MEALS_BY_TYPE`).
- Frontend Meals flow: `public/js/app.js` (`renderMealsLogin`, `renderVoucherForm`, `fetchActiveForAuth`, `showTicket`/`closeTicket`).
- Env/config reference: `.env.example` (documents `MEO_SERVICE_ACCOUNT_JSON`, `VAPID_*`, `DATABASE_URL`, `ADMIN_KEY`, `VOLUNTEER_KEY`).
- Persistent project memory: `C:\Users\adilo\.claude\projects\C--Magic-Folder-AFC2027-Asian-Cup-Riyadh-Meal-Vouchers-System\memory\MEMORY.md`.
- Secrets (NOT in repo): Railway env vars — `MEO_SERVICE_ACCOUNT_JSON`, `VAPID_PRIVATE_KEY`, `ADMIN_KEY`, `VOLUNTEER_KEY`, `DATABASE_URL` = `[REDACTED — set in Railway dashboard]`. Volunteer key backup file at `C:\Users\adilo\OneDrive\Desktop\afc2027-railway-keys.txt`.
