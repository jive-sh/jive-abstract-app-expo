# example-app-expo

An [Expo](https://expo.dev) app drawn with [Tamagui](https://tamagui.dev), extending
[jive-abstract-app-expo](https://github.com/jive-sh/jive-abstract-app-expo), whose pipeline exports the web app to
EAS Hosting on every push to `main`.

## Developing

```sh
bun install
bun run start             # Expo's dev server: press w for the web app, or scan the QR code with Expo Go
bun run dev               # keeps package.schema.json current, so your editor checks the jive block
bun run jive:cicd:build   # validates config and exports the web app into dist/web/
bun run jive:cicd:audit   # type check, unit tests, lint, format check, and affected web + native E2E tests
```

The audit refuses `null` and `undefined`: a value that may be absent is an [Effect](https://effect.website)
`Option`, as `src/App.tsx` reads the phone's light or dark setting.
[What the audit needs](https://github.com/jive-sh/jive-abstract-app-expo#what-the-audit-needs) shows what to write for a
component that draws nothing, a ref and an optional prop. Import Effect's modules by path (`effect/Option`), as Metro
bundles all of Effect for an import from `effect`.

## End-to-end tests

`jive-app-expo cicd audit` owns both web and native E2E execution and runs only the suites affected by files changed
since the last passed pipeline run (on pushes and pull requests):

- **Web (`e2e/**/*.e2e.ts`)**: `e2e/app.e2e.ts` serves `dist/web/Production` with `serveWebExport` from
  `jive-abstract-app-expo/web-e2e.ts` and drives it in headless Chromium via Playwright. The audit installs Chromium into `.e2e/browsers`
  automatically before running affected web E2E files.
- **Native (`e2e/native/**/*.yaml`)**: `e2e/native/home.yaml` is a starter [Maestro](https://maestro.dev) flow using
  `${APP_ID}` (injected automatically from `expo.android.package` or `expo.ios.bundleIdentifier`). Put shared reusable
  subflows under `e2e/native/subflows/`, Android-only flows under `e2e/native/android/`, and iOS-only flows under
  `e2e/native/ios/`. While `jive["app-expo"].native.platforms` is `[]`, native Maestro flows are skipped cleanly.

## Tamagui

- `tamagui.config.ts` is Tamagui's default configuration (`@tamagui/config/v6`): its tokens, fonts, media queries
  and light and dark themes. Change the themes there.
- `src/App.tsx` wraps every screen in `TamaguiProvider` with the light or dark theme the phone or browser is set to,
  so the app follows the system setting and redraws when it changes.
- `src/HomeScreen.tsx` is a sample screen built from Tamagui components. Tamagui 3 names tokens and theme values
  without a `$`: `gap="4"`, `bg="background"`.
- Tamagui needs no compiler: every style resolves at runtime on the web and on phones, so the app keeps Expo's default
  Metro config.

## Before the first deploy

- Link the app to an EAS project once with `eas init --account <account>`, which writes `expo.owner` and
  `expo.extra.eas.projectId` into `app.json`; the build fails until both are set.
- Add the repository secret `EXPO_TOKEN`, an Expo access token for that account.

## Phones

The app is web-only until `jive["app-expo"].native.platforms` names a platform (`["android"]`). Before turning one
on, set in `app.json`: `expo.runtimeVersion` to `{"policy": "appVersion"}`, `expo.updates.url` to
`https://u.expo.dev/<projectId>`, and `expo.android.package` (or `expo.ios.bundleIdentifier`). Then add
`expo-updates` (`bunx expo install expo-updates`). Each deploy then builds the app once per runtime version on EAS
Build and publishes every push as an EAS Update, and you can optionally add `jive["app-expo"].audits.devices` to run
Android/iOS Maestro audits in parallel CI legs; the abstract's README has the details.
