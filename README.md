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

Emulator for the database:
`npx firebase emulators:start --import ./emulated_database --export-on-exit`

Export data, if "export-on-exit" isn't used:
`npx firebase emulators:export ./emulated_database`

Create test-data automatically:
`npm run seed`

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

Deploy to preview channel:
`npx firebase hosting:channel:deploy <preview_name>`

For booking diagnostics in a preview, build with `VITE_BOOKING_DIAGNOSTICS=true`.
The expandable panel for administrators at the bottom of the home page shows transaction attempts,
document-read phases, booking snapshots and overview updates. The latest 1,000
events are stored locally without booking contents or IDs; storage failures are
shown in the panel. Preview bookings still use the real Firebase project.

Deploy to production:
`npx firebase deploy`

Check _relevant_ vulnerabilities:
`npm audit --omit=dev `