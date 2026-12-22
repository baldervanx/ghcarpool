# Carpool webapp

This is initially just an app for registering a trip log for a carpool in order to debit each user for the car usage.

## Documentation for used libraries

* TailwindCSS https://v2.tailwindcss.com/docs
* React
* Vite
* ShadCN 
* Lucide (icons) https://lucide.dev/

## Setting up the project
Use Node.js 22.22.2 or later within version 22, or Node.js 24.15.0 or later within version 24.
With nvm, run `nvm install` and `nvm use` to select the project's Node version.
The npm install-script approvals in `package.json` are pinned to reviewed package
versions; review their scripts again when updating those dependencies.

The npm overrides pin patched transitive versions of `@grpc/grpc-js` for
Firestore and `tar` for Firebase CLI and node-gyp. These versions cross upstream
dependency ranges; review and remove the overrides when upstream fixes are available.

Install dependencies:
`npm install`
Verify the locally installed Firebase CLI:
`npx firebase --version`
Login to firebase:
`npx firebase login`
Select project:
`npx firebase use --add` (select project)

## Starting development environment

The Firestore emulator requires Java 25 or later. When running Firebase CLI in
WSL, Java must be installed and available in WSL as well.

Emulator for the database:
`npx firebase emulators:start --import ./emulated_database --export-on-exit`

Export data, if "export-on-exit" isn't used:
`npx firebase emulators:export ./emulated_database`

Create test-data automatically:
`npm run seed`

The seed script connects to Firestore and Auth emulators on localhost, not production.
It deletes all Firestore emulator data for the configured project before seeding;
existing Auth emulator accounts are retained. For Bil 2, the seed includes an
unlogged booking older than the latest logged booking and another unlogged
booking after it; logging should suggest the latter.

Run the app locally:
`npm run dev`

Run local app with production data:
```
$env:VITE_USE_FIREBASE_EMULATOR="false"
npm run dev
```

Run tests:
`npm run test`

Build the app for deployment:
`npm run build`

Each build creates a unique version ID, embedded in the app and written to
`version.json`. On the home page, the app checks that file when opened, when
returning to the foreground and periodically while active. A new version is
installed only when the user chooses to reload. Existing clients without this
check must first be reloaded manually. Hosting must not cache `version.json` or
the home page HTML; the Firebase Hosting configuration supplies these headers.

Deploy to preview channel:
`npx firebase hosting:channel:deploy <preview_name>`

For booking diagnostics in a preview, build with `VITE_BOOKING_DIAGNOSTICS=true`.
The expandable panel for administrators at the bottom of the home page shows transaction attempts,
document-read phases, booking snapshots and overview updates. The latest 1,000
events are stored locally without booking contents or IDs; storage failures are
shown in the panel. Preview bookings still use the real Firebase project.

When logging a trip, the app suggests the earliest unlogged booking after the
latest logged booking for that car within the previous 14 days through today.
Multi-day bookings count once, on their final day. The trip and its booking
links are saved in one transaction; incomplete or conflicting series must be
resolved before logging.

Booking input rejects invalid times, series date ranges and distances that the
PostgreSQL sync cannot import. Before creating or moving a booking, the app
reads the affected days from the server and checks existing documents inside
the transaction. New day documents use a stable car/date ID so updated clients
contend on the same document. A pending save remains visible and blocks another
save when navigating within the same app session; an interrupted or uncertain
save should still be checked in the booking overview before retrying.

Older clients do not use the stable ID and can still create duplicate day
documents if they race with another client. Current duplicate days block the
PostgreSQL sync. A manually selected trip is checked before linking, but
concurrent trip deletion and linking still require additional coordination.

Deploy to production:
`npx firebase deploy`

Check _relevant_ vulnerabilities:
`npm audit --omit=dev `