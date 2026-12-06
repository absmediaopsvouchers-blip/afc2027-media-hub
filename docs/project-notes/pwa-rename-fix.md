---
name: pwa-rename-fix
description: "How the AFC2027 PWAs propagate an admin name change to installed apps, and the iOS limitation"
metadata: 
  node_type: memory
  type: project
  originSessionId: bc7b02a6-4683-41ca-bd9a-970340b48bcd
  modified: 2026-07-26T21:24:53.063Z
---

Both AFC2027 PWAs (Dashboard, PC Attendance Counter) serve an **admin-branded manifest** from a service-worker cache rather than a static file, so renaming in the Design tab updates the installed app's name. Fixed 2026-07-27 (Dashboard `823ffaf`, PCAC `bc7110a`):

- `public/sw.js`: shell cache `v3`, and the branded manifest lives in `MANIFEST_CACHE = 'manifest-override-v2'` (kept across `activate` so it survives shell upgrades; bump the `-vN` suffix in BOTH sw.js and theme.js together to force-drop a stale one). SW matches `/manifest.webmanifest` with `{ ignoreSearch: true }`.
- `src/lib/theme.js` `applyAppIcon()`: writes the manifest to `manifest-override-v2` and sets `<link rel="manifest">` href to `/manifest.webmanifest?v=<hash(name)>` — the versioned href is what makes Chrome re-parse an installed app's manifest on a name change. `applyBranding()` also updates `<meta name="apple-mobile-web-app-title">` at runtime.

**Platform limits to remember:** existing **iOS** home-screen installs CANNOT be renamed (Apple freezes the title at install time — needs reinstall). Android/desktop Chrome update on their normal manifest-refresh cycle. See [[afc2027-deploy-architecture]] and [[afc2027-shared-appsettings]].
