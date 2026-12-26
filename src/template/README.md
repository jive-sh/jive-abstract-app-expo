# example-app-expo

An [Expo](https://expo.dev) app drawn with [Tamagui](https://tamagui.dev), extending
[jive-abstract-app-expo](https://github.com/jive-sh/jive-abstract-app-expo), whose pipeline exports the web app to
EAS Hosting on every push to `main`.

## Developing

```sh
bun install
bun run start      # Expo's dev server: press w for the web app, or scan the QR code with Expo Go
bun run dev        # keeps package.schema.json current, so your editor checks the jive block
bun run jive:cicd:audit   # after a build: the type check, tests, lint and format check the pipeline runs
```

The audit refuses `null` and `undefined`: a value that may be absent is an [Effect](https://effect.website)
`Option`, as `src/App.tsx` reads the phone's light or dark setting.
[What the audit needs](https://github.com/jive-sh/jive-abstract-app-expo#what-the-audit-needs) shows what to write for a
component that draws nothing, a ref and an optional prop. Import Effect's modules by path (`effect/Option`), as Metro
bundles all of Effect for an import from `effect`.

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
Build and publishes every push as an EAS Update; the abstract's README has the details.
