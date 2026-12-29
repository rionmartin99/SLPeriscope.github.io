# Periscope | Parent Portal (`SLPeriscope.github.io`)

Installable Progressive Web App (PWA) for parents and guardians to monitor their learner's attendance, consecutive absence alerts, pending activities, and raw academic balance in the Solo Leveling classroom system.

## What's included (v2.0.0)

- **`index.html`** — Zero-dependency, offline-capable Parent Portal (no Tailwind/Chart.js/font CDNs, auto light/dark mode, inline SVG triangle balance matrix, XSS-safe rendering).
- **`manifest.json`** — Standalone PWA manifest with `any` and `maskable` icons.
- **`sw.js`** — Offline app-shell Service Worker (`periscope-shell-v2.0.0`), bypassing `script.google.com` and proxy APIs.
- **`icons/`** — `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`.
- **`backend/periscope_backend_patch.gs`** — Drop-in Google Apps Script module adding secure `ParentPairs` storage, salted SHA-256 PIN auth, scoped `parentToken` sessions, full `Attendance` history, and active-season + ongoing `Repeatable` quests.
- **`backend/INTEGRATION_GUIDE.md`** — Exact 3-hook installation steps for `Code.gs` (Solo Leveling v2.5.4 → v2.6.0).
