# RIPEN-TLIC Roster & OT Manager — Project Rules

## Architecture & Stack
- **Zero-Build Frontend:** Pure HTML5 + Tailwind CSS (via CDN) + Modular Vanilla ES6 JavaScript (`type="module"`). **Never** introduce Node.js, npm, React, Vite, bundlers, or build pipelines.
- **Hosting:** Deployed directly from the `main` branch via GitHub Pages: `https://ofungo.github.io/ripen-tlic-roster-system/`.
- **Backend:** Firebase Authentication (Google Sign-In + Email/Password) + Cloud Firestore (`asia-east2`).
- **CDN Libraries (`index.html`):**
  - Tailwind CSS (`https://cdn.tailwindcss.com`)
  - Chart.js `4.4.4`
  - SheetJS (`xlsx` `0.20.3`)
  - Google Identity Services (`https://accounts.google.com/gsi/client`)

## Security & Privacy Rules
- **Never** modify `js/firebase-config.js` unless explicitly instructed by the user.
- **Never** commit secrets, API tokens, webhook URLs, OAuth client IDs, or personal/staff email addresses to this public repository.

## File Map
- `index.html` — Application shell, Google Fonts, Tailwind CDN, mobile bottom nav, global quick-action bar, early PWA install handler, and service worker registration
- `css/styles.css` — Custom design system tokens, hero banner, elevated cards, slide-over drawers, and print/mobile styles
- `manifest.json` — PWA Web App Manifest
- `sw.js` — Service worker (network-first cache strategy, bypassing Firebase/Google/Apps Script hosts)
- `icon-192.png` — 192x192 PWA app icon
- `icon-512.png` — 512x512 PWA app icon
- `.github/workflows/update-hk-holidays.yml` — Scheduled workflow to refresh Hong Kong public holidays data
- `data/hk-holidays.json` — Cached Hong Kong public holidays dataset
- `js/icons.js` — Inline SVG icon library, deterministic staff avatar badges, slide-over drawer controller, and custom confirm/reject modals
- `js/auth.js` — Authentication helpers (Google Sign-In, Email/Password, auth state observer)
- `js/schedule.js` — Unified Schedule & Roster workspace (Matrix & Calendar default, Operator Shifts board, Bulk Grid, Day Inspector drawer, and Calendar Sync menu)
- `js/operators.js` — Dedicated Frontline Shift Operators (OP1/OP2/OP3) schedule board (D1/D2/S3/S4/S5/PH/OFF), auto-rotation generator, coverage row, weekly >54h OT tracker, and shift mix analytics
- `js/roster.js` — Monthly shift roster utilities, CO Full/AM/PM badge classifier, conflict detection, and bulk roster grid editor
- `js/calendar.js` — Visual calendar grid (desktop) and daily agenda cards (mobile) with HK holidays, shifts, and leave overlays
- `js/ot.js` — Overtime wallet, 1-click Roster-to-OT detector, Log OT & unified Time Off drawers, approval workflow, and balance calculations
- `js/reports.js` — Analytics charts, shift fairness analytics, and Excel/CSV/print reporting
- `js/migration.js` — Legacy Excel migration and searchable audit log viewer
- `js/gcal.js` — Google Calendar sync helpers (Shared Calendar webhook & personal OAuth sync)
- `js/app.js` — Main application state, 5-workspace router, Home Command Center, and consolidated Team & Admin hub

## Business Rules
- **Time Zone:** HKT (`Asia/Hong_Kong`).
- **Standard Office Hours:** `09:00-18:00` (Mon–Fri, excluding Hong Kong Public Holidays).
- **Shift Templates & Default OT Hours:**
  - UAT (Mon–Fri): `16:30-22:00` (`2.5h`)
  - UAT+PROD (Mon–Fri): `16:30-04:00` (`3.0h`)
  - Sat PROD: `20:00-04:00` (`8.0h`)
  - Month-End extended: `11.0h`
- **OT Consumption (Comp-Off Claims):**
  - Full Day = `9.0h` (including 1h lunch)
  - Half Day = `4.0h`
  - Custom hour overrides are allowed.

## Roles & Permissions
- **`staff`:**
  - View all rosters, calendars, and team data
  - Edit Roster & Calendar (all changes logged to `audit_logs`)
  - Manage own Leave / availability
  - Submit and delete own `PENDING` OT records
- **`approver`:**
  - All `staff` permissions, plus:
  - Approve, reject, or delete OT records
  - Manage Leave for all staff
  - View the Audit Log
- **`admin`:**
  - All `approver` permissions, plus:
  - Manage Employees (enforcing unique display names)
  - Manage Shifts and global Settings
  - Run Legacy Excel Migration

## Git & Deployment Workflow
- **Always** show `git status` and a concise diff summary and **wait for explicit user approval** before committing or pushing to `main`.
