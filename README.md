# jive-abstract-app-expo

A [Jive](https://github.com/jive-sh/jive) abstract for [Expo](https://expo.dev) apps. An Expo app whose
`package.json` extends it gets a full CI/CD pipeline with no pipeline code of its own:

- **Web**: every environment is exported with its own variables and deployed to
  [EAS Hosting](https://docs.expo.dev/eas/hosting/introduction/). Pull requests get a preview deployment of
  their own, which [the app's own tests](#tests-of-a-deployed-preview) can check once it is live.
- **Android and iOS**: every environment is a build profile and an update channel. A deploy starts an
  [EAS Build](https://docs.expo.dev/build/introduction/) only when no build exists for the app's runtime
  version, then publishes the code as an [EAS Update](https://docs.expo.dev/eas-update/introduction/) to that
  environment's channel. A production release fails unless its newest Android build, installed in an emulator, takes
  that update.
- **Domain**: with `domain` set, the production deploy registers it on the EAS project and
  idempotently reconciles the DNS records it needs through the organization's `domain-host` connector
  (`domain-host.zone` and least-privilege `domain-host.recordSet`). With native platforms on, the domain also opens the
  Android and iOS apps: the build configures App Links and universal links, and every web export serves the files that
  prove the domain belongs to the apps. The app's own code and Expo config hold no linking setup.

Its CLI is `jive-app-expo`, so the target command for a new app is `jive create app expo`.

## A new app: `jive create app expo`

`jive create app expo --packageName my-app` writes a working app from [`src/template/`](src/template), drawn with
[Tamagui](https://tamagui.dev) 3:

- `tamagui`, `@tamagui/config` and `react-native-safe-area-context`, a peer dependency of `tamagui` that its native
  entry imports when it loads, so a phone build must include it. Every package an Expo SDK pins is at the version
  `expo install --check` accepts for the template's `expo`.
- `tamagui.config.ts`: Tamagui's default configuration (`@tamagui/config/v6`), with its light and dark themes.
- `src/App.tsx`: `TamaguiProvider` at the root, its theme light or dark as the phone or browser is set
  (`useColorScheme`, with `userInterfaceStyle: "automatic"` in `app.json`). `effect` is a dependency of the app: React
  Native can answer null for the setting, which the app reads as an Effect `Option`. It imports `effect/Option`, not
  `effect`, since Metro bundles every module an import reaches: with `import { Option } from "effect"` the new app's web
  bundle is 2.8 MB, and by path it is 1.3 MB.
- `src/HomeScreen.tsx`: a sample screen built from Tamagui components.
- `e2e/app.e2e.ts`: a working Playwright web E2E test against `dist/web/Production` using `serveWebExport` from this
  package.
- `e2e/native/home.yaml`: a starter [Maestro](https://maestro.dev) native E2E flow using `${APP_ID}`, skipped while
  `native.platforms` is `[]` and run automatically once Android or iOS is enabled.
- `tsconfig.json`: Expo's own settings with this package's on top ([What the audit needs](#what-the-audit-needs)).

The app keeps Expo's default Metro config, with no Tamagui compiler. Tamagui resolves every style at runtime, and its
Metro plugin (`@tamagui/metro-plugin` 3.3.3) turns off the runtime's CSS on the web, expecting a generated stylesheet
from `tamagui generate`: with the plugin alone, `expo export --platform web` draws the screen unstyled.

The new app is web-only (`native.platforms: []`) and names no EAS project. Its README lists what to set before the
first deploy (`eas init`, the `EXPO_TOKEN` secret) and before turning on Android or iOS. `test/template.test.ts`
renders the template the way `jive create` does, installs it and runs its build and audit hooks, so a template that stops
building or passing its own audit fails this package's audit.

## Vocabulary

- **Environment**: a deploy target named in `jive["app-expo"].environments`, such as `Staging` or `Production`.
  Jive's pipeline runs `jive:cicd:deploy` once per environment planned by `jive:cicd:deploy:plan` (see
  [the CI/CD contract](https://github.com/jive-sh/jive/blob/main/CICD_API.md)). A pull request deploys the
  environment `Preview` when `jive["app-expo"].preview` is set.
- **Subdomain**: the EAS Hosting *preview subdomain name*. Production is served at
  `https://<subdomain>.expo.app`. EAS reserves it on the first deploy and it can never be reused
  ([deployments and aliases](https://docs.expo.dev/eas/hosting/deployments-and-aliases/#preview-subdomain-name)).
- **Alias**: a name pointing at the newest deployment of an environment, served at
  `https://<subdomain>--<alias>.expo.app`.
- **Runtime version**: what an installed app and an update must agree on for the update to run
  ([runtime versions](https://docs.expo.dev/eas-update/runtime-versions/)).

## Extending it

```jsonc
{
  "$schema": "./package.schema.json",
  "name": "my-app",
  "version": "1.0.0",
  "license": "MIT",
  "scripts": {
    "jive:cicd:build:plan": "jive-app-expo cicd build-plan",
    "jive:cicd:build": "jive-app-expo cicd build",
    "jive:cicd:audit": "jive-app-expo cicd audit",
    "jive:cicd:deploy:plan": "jive-app-expo cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-app-expo cicd upload-artifacts",
    "jive:cicd:deploy": "jive-app-expo cicd deploy",
    "dev": "jive-app-expo dev"
  },
  "dependencies": { "expo": "~58.0.19" },
  "devDependencies": { "@types/bun": "^1.5.0", "eas-cli": "^25.3.0", "jive-abstract-app-expo": "^0.24.0", "playwright": "^1.66.1", "typescript": "~6.0.3" },
  "jive": {
    "app-expo": {
      "web": { "subdomain": "my-app" },
      "domain": null,
      "native": { "platforms": ["android"], "distribution": "internal" },
      "environments": {
        "Staging": {
          "web": { "alias": "staging" },
          "easEnvironment": "preview",
          "variables": { "EXPO_PUBLIC_SERVER_URL": "https://staging-api.example.com" }
        },
        "Production": {
          "web": "production",
          "easEnvironment": "production",
          "variables": { "EXPO_PUBLIC_SERVER_URL": "https://api.example.com" }
        }
      },
      "preview": { "easEnvironment": "preview", "variables": { "EXPO_PUBLIC_SERVER_URL": "https://staging-api.example.com" } },
      "audits": {
        "devices": {
          "android": { "platform": "android" }
        }
      }
    }
  }
}
```

Migrated Expo apps define `jive:cicd:build:plan` and omit `jive.cicd` and `jive:cicd:get-config` from `package.json`:
`build:plan` chooses the parallel build/audit matrix legs, and unified `deploy:plan` schedules
each matching environment sequentially with `EXPO_TOKEN` scoped strictly to deploy jobs (never exposed to build or
assemble jobs). Unmigrated apps that still define `jive:cicd:get-config` and `jive.cicd` continue to work during
transition.

Both `bun run jive:cicd:build` and `jive-app-expo dev` keep `package.schema.json` current, so your editor checks the
block as you type it. The hooks also enforce rules that span fields:

- Each environment in `environments` deploys on its `branch` (defaulting to `"main"`) in declared order; `Preview` is
  configured under `preview` (null disables pull-request previews).
- At most one environment is `"production"`, and no two environments share an alias.
- `domain` is null or a bare lowercase hostname (`app.example.com`, never `https://…`), and when set
  one environment is `"production"`, since that is the deployment the domain serves.
- With native platforms on, each environment's name in lowercase is a valid EAS Update channel, and no two
  environments share one.
- Every entry in `audits.devices` must target a platform present in `native.platforms`, with a non-empty,
  artifact-safe target id other than `"web"` or `"base"`.
- `variables` holds only `EXPO_PUBLIC_` names, the only ones Expo inlines into the app
  ([environment variables](https://docs.expo.dev/guides/environment-variables/)). They ship inside the app,
  so they are never secrets.
- When a transitional `jive.cicd` block is still present, `cicd.deploy.branches`, `cicd.deploy.previews`, and
  `cicd.requiredSecrets` (including `EXPO_TOKEN`) are validated against `jive["app-expo"]`.

The app's own Expo config (`app.json` or `app.config.*`) must also:

- Name its EAS project in `expo.owner` and `expo.extra.eas.projectId`, which `eas init --account <account>`
  writes once. EAS CLI refuses to run with a token otherwise
  ([programmatic access](https://docs.expo.dev/accounts/programmatic-access/#access-tokens-usage)).
- For native platforms, set `expo.runtimeVersion` to `{"policy": "appVersion"}` or a literal,
  `expo.updates.url` to `https://u.expo.dev/<projectId>`, and `expo.android.package` and/or
  `expo.ios.bundleIdentifier`.
- With a domain and native platforms, have no `app.config.*` of its own: the build generates
  `app.config.cjs`, and Expo reads only one dynamic config. Keep `app.config.cjs` out of `.gitignore` too (it
  must reach EAS Build, which uploads only files git doesn't ignore) and out of commits (every build rewrites it). The
  audit reads it like the app's own files, and it passes.

`build` checks all of these, so a pull request fails on a missing setting before anything merges.

The app's repository needs one secret, `EXPO_TOKEN`: an Expo access token for the account that owns the
EAS project, which EAS CLI reads from the environment
([access tokens](https://docs.expo.dev/accounts/programmatic-access/)). A robot user with the Developer
role is enough to create the project with `eas init` and to deploy, though not to set the project's icon
(checked with eas-cli 25.3.0).

## What the audit needs

The audit checks the app's own code before it checks the web exports. It runs
[jive-abstract-library's audit](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings): the
type check, the tests (`bun test`), the lint that bans `null` and `undefined`, and the format check. An app needs:

- a `tsconfig.json` that puts this package's settings on top of the ones its Expo version ships, and `@types/bun`, which
  they name:

```json
{ "extends": ["expo/tsconfig.base", "jive-abstract-app-expo/tsconfig.package.json"] }
```

  [`tsconfig.package.json`](tsconfig.package.json) is jive-abstract-library's strict settings with the browser's types, and
  covers every TypeScript file of the app.
- `expo-public-env.d.ts` in its `.gitignore`, as the template has it. Expo puts a variable's value into the app only where the
  code says `process.env.EXPO_PUBLIC_NAME`
  ([reading environment variables](https://docs.expo.dev/guides/environment-variables/#how-to-read-from-environment-variables)),
  and `noPropertyAccessFromIndexSignature` refuses that dot for a name `process.env` doesn't declare. So every build, and
  `jive-app-expo dev` as it starts, writes that file from `package.json`: each `EXPO_PUBLIC_` name an environment or the
  preview sets becomes a property of `process.env`, typed `string | undefined`, since another environment or `expo start`
  by hand may leave it unset. A variable the app reads is declared in `variables`; reading one that isn't fails the type check.
- `effect` in its dependencies, for `Option`.
- its code formatted with the library's settings. The audit names each file that isn't, and prints the command that formats
  them.
- in a Bun workspace, `"preserveSymlinks": false` in its `compilerOptions`. Bun installs a workspace's packages
  [isolated](https://bun.com/docs/pm/isolated-installs), as links that TypeScript must follow to find Bun's types. The audit
  fails without it, saying so. An app installed on its own, as its pipeline installs it, doesn't need it.

React and React Native take and give null in a few places. None of them needs an exception:

| Place | Write |
| --- | --- |
| A component, `renderItem` or `fallback` that draws nothing | `<></>` |
| A ref to what React drew | `const maybeInput = useRef(Option.none<ComponentRef<typeof TextInput>>())` and `ref={(input) => { maybeInput.current = Option.fromNullOr(input); }}` |
| A ref object, for a library that takes one | `const [ref] = useState(() => createRef<ComponentRef<typeof View>>())`, read with `Option.fromNullOr(ref.current)` |
| An optional prop | `{...Option.match(maybeLabel, { onNone: () => ({}), onSome: (accessibilityLabel) => ({ accessibilityLabel }) })}` |
| `children: ReactNode` | `children: NonNullable<ReactNode>` |
| A context with no value yet | `createContext(Option.none<Session>())` |
| An effect with nothing to clean up on one of its paths | `return () => {};` on that path |
| A hook that can answer null | `Option.fromNullOr(useColorScheme())` |
| A variable of the environment, declared in `variables` | `Option.fromUndefinedOr(process.env.EXPO_PUBLIC_NAME)` |

An app moving from a version before 0.11.0, whose audit checked only the web exports, passes once its code follows these. Its
`jive:cicd:audit` script then needs no `tsc` or `bun test` of its own before `jive-app-expo cicd audit`.

An app moving from a version before 0.23.0 does three things:

- adds `expo-public-env.d.ts` to its `.gitignore`. Otherwise the audit lints that generated file and refuses its `undefined`.
- declares in `variables` each `EXPO_PUBLIC_` variable it reads, and reads it with `Option.fromUndefinedOr`, as in the table above.
- reads any other variable with brackets, as in `process.env["CI"]`, because the type check now refuses a dot there.

## What each hook does

| Hook | Behavior |
| --- | --- |
| `build:plan` | Validates `package.json` and prints the CI/CD `BuildPlan` JSON: always the primary `web` build & audit leg (defaulting to `ubuntu-latest`, `requiredSecrets: []`), plus one parallel matrix leg per entry in `jive["app-expo"].audits.devices` (defaulting to `ubuntu-latest` for `android` and `macos-latest` for `ios`). |
| `build` | Target-aware via `JIVE_BUILD_TARGET`. Writes `package.schema.json` (and sets `"$schema": "./package.schema.json"` via `jive-abstract-library`'s `buildPackageManifest`), validates `package.json` (schema and cross-field rules), writes `app.config.cjs` when a domain and native platforms are set (or removes a stale generated one), writes `expo-public-env.d.ts` (the types of the `EXPO_PUBLIC_` variables), checks the Expo config, and writes `eas.json` when native platforms are on. When `JIVE_BUILD_TARGET` is unset (local dev) or `"web"`, exports the web app into `dist/web/<environment>` for every deployable environment, Preview last and, in a run that deploys one, with [its branch's client](#a-preview-with-its-branchs-server) when `preview.client` names one. When `JIVE_BUILD_TARGET` is `"base"` (the `assemble` job), verifies and preserves the downloaded `dist/web/` exports without wiping or re-exporting them. When `JIVE_BUILD_TARGET` names a device-audit target (e.g. `"android"` or `"ios"`), skips web exports. Never contacts EAS. |
| `audit` | Built on `jive-abstract-library`'s `defineAuditCommand` (supporting `--all` and `JIVE_AUDIT_FULL=1` to bypass affected-file scoping) and target-aware via `JIVE_BUILD_TARGET`. Always validates `package.json` (schema and cross-field rules), verifies `"$schema": "./package.schema.json"`, and verifies `package.schema.json` exists and matches the current generated schema (`auditPackageManifest`). When unset (local dev), runs the shared in-process library audit ([What the audit needs](#what-the-audit-needs)), checks every web export, and runs affected Playwright web E2E and Maestro native E2E suites using the single shared `AuditContext`. On `"web"`, runs the shared in-process library audit, web export check, Playwright web E2E, and Maestro E2E only for native platforms not covered by a dedicated `audits.devices` leg. On a device-audit target (e.g. `"android"`, `"ios"`, or a named device entry in `audits.devices`), skips library/web checks and runs only manifest validation plus that target's affected Maestro flows. On `"base"`, validates the manifest and verifies every web export exists. When `JIVE_CI_STEP_TIMINGS_FILE` is set, records `audit:manifest`, `audit:app-expo`, `audit:web-export-check`, `audit:e2e-web`, and `audit:e2e-native` alongside `jive-abstract-library`'s audit sub-steps. |
| `deploy:plan` | When `JIVE_DEPLOY_ENVIRONMENT` is unset (unified `plan` mode), prints a `UnifiedDeployPlan` scheduling every environment matching the run's branch/event (`Deploy <environment>`, `runsOn`, `requiredSecrets: ["EXPO_TOKEN"]`, sequential ordering). When `JIVE_DEPLOY_ENVIRONMENT` is set (transitional legacy mode), prints `{"deploy":true,"url":…}` for that single environment. |
| `upload-artifacts` | Nothing; the pipeline's artifact already carries `dist/`, `app.config.cjs`, and `eas.json`. |
| `deploy` | In order: for each native platform, runs `eas build` if no build of the environment's profile exists for the runtime version; with `"distribution": "internal"`, waits for that build to finish, proves in an Android emulator that a new Android build upgrades the one `install-links.json` names today (below), and writes `install-links.json` into the export; with a domain, writes the domain's `.well-known` files into the export; runs `eas deploy` for the export and fails if EAS reports a URL other than the one `deploy:plan` printed; for production with a domain, registers it on the EAS project, idempotently reconciles its DNS record sets through the organization's `domain-host` connector (`domain-host.zone` + `domain-host.recordSet`), and reports its status; runs `eas update` to the environment's channel for each native platform, bundling into `dist/eas-update` so the other environments' web exports survive, and logs [each update it published](#the-updates-a-deploy-published); for production, installs the newest Android build in an emulator and launches it until [it runs the update just published](#the-installed-update-check); last, for production, reads the live site and checks that it serves [this release's certificate and install links](#the-live-site-check). The deploy fails when DNS reconciliation or either of these two checks does. Previews skip the native steps, and last run [the app's tests of the preview](#tests-of-a-deployed-preview), if it has any. |
| `get-config` | Transitional fallback for unmigrated apps that still define `jive.cicd`; prints the validated `jive` block as JSON and fails if `jive.cicd` is omitted. |

### Parallel device audits (`audits.devices`)

An app with native platforms can split device E2E audits onto dedicated parallel CI runners via `jive["app-expo"].audits.devices`:

```jsonc
"audits": {
  "devices": {
    "android": { "platform": "android" },
    "ios": { "platform": "ios" }
  }
}
```

Each key becomes a parallel `Build & Audit (<id>)` matrix leg in `jive:cicd:build:plan` (defaulting to `ubuntu-latest` for Android and `macos-latest` for iOS, or a custom `runsOn` runner/label group for specific device profiles such as `"android-pixel-8"` or `"ios-iphone-16"`). The primary `web` leg runs type-check, unit tests, lint, formatting, web exports, and Playwright web E2E while deferring Maestro flows for any platform covered by `audits.devices` to its dedicated leg(s). After all legs pass, `Assemble & Plan Deploy` downloads `dist/web/` from the `web` leg, runs `JIVE_BUILD_TARGET=base` to regenerate `app.config.cjs`/`eas.json` while preserving `dist/web/`, and invokes unified `jive:cicd:deploy:plan`.

Where each environment's web app is served:

| Environment config | `eas deploy` flag | URL |
| --- | --- | --- |
| `"web": "production"` | `--prod` | `https://<subdomain>.expo.app/`, or `https://<domain>/` when one is set (it answers once its DNS records are in place) |
| `"web": { "alias": "staging" }` | `--alias staging` | `https://<subdomain>--staging.expo.app/` |
| `Preview` (pull request 42 at commit `1a2b3c4d…`) | `--id pr-42-1a2b3c4d` | `https://<subdomain>--pr-42-1a2b3c4d.expo.app/` |

Every deployment also gets an id made of its kind and commit (`production-1a2b3c4d`,
`alias-staging-1a2b3c4d`), so it stays reachable at `https://<subdomain>--<id>.expo.app/` after the alias
moves on. Deployments are immutable, so a rerun of the same commit finds its deployment already there; the
hook then points the alias or production at it again. Rerunning an older commit's deploy therefore rolls
back to it.

A preview is a deployment with its own id rather than an alias. Nothing needs cleaning up when the pull request
closes, and previews don't use up aliases, which EAS caps per plan (5 on Free,
[pricing](https://expo.dev/pricing)).

`eas.json` is generated from `package.json` on every build: one profile per environment, the profile and
its `channel` both the environment's name in lowercase (EAS rejects capitals in channel names). Keep it out
of git.

### The updates a deploy published

A deploy logs each update as EAS reports it, one line per platform, with what finds it again in EAS (`eas update:view <group>`):

```text
android: published an update to channel production: update 01a177ab-…, group 5f3c2f5e-…, runtime version 1.0.0, message "main@1a2b3c4d…"
```

The message is the branch and commit the deploy ran for. The line comes from what `eas update --json` prints, so a deploy
fails when EAS CLI reports no update or prints something else.

### A preview with its branch's server

An app that calls a server through an npm client, as [jive-abstract-backend-convex](https://github.com/jive-sh/jive-abstract-backend-convex#the-published-client)
publishes one for each deploy, can have its previews talk to the server's preview of the same branch. Name the client, which must
be in `dependencies`:

```jsonc
"preview": { "easEnvironment": "preview", "variables": {}, "client": "@example/server-client" }
```

In a run that deploys a preview, `build` exports every other environment with what is installed, then asks npm for that package
under the tag of the run's branch ([`previewBranchTag`](https://github.com/jive-sh/jive-abstract-library)):

- **npm has it:** the preview is exported with that client, and talks to that branch's server.
- **npm has none (404):** the preview is exported with the installed client, and talks to whatever server that names.
- **Anything else** fails the build, rather than preview the wrong server.

The log says which it was, and so does the preview at `/preview-client.json`:

```json
{ "branch": "new-login", "commit": "1a2b3c4d…", "client": "@example/server-client@1.4.0-preview-5e6f7081", "isOfSameBranch": true }
```

- **Nothing is installed.** The client's archive is downloaded from npm's own registry, whatever registry the app's settings
  name, checked against the SHA-512 npm recorded, its name and its version, and its files are written into `node_modules`. So no
  install script runs, and `package.json` and `bun.lock` stay as they are. A tag on anything but a preview version of that very package
  is refused.
- **The rest of that job uses it too.** The audit then type-checks and tests the app against the client it is previewed with, so
  an app that calls a function only the branch's server has gets a preview. The same app fails its audit on `main`
  until `package.json` names a released client with that function, so release the server and update the dependency before merging.
- **The server's preview must be published first.** An app built before it gets the installed client: push another commit. Running
  the same commit's pipeline again doesn't help, because EAS keeps the deployment that commit already has. A tag stays when its branch is gone, so a new branch that takes an old one's name gets that branch's last client.
- **By hand**, with no `JIVE_PIPELINE_CONTEXT`, `build` leaves the installed client alone.

## End-to-end tests

`jive-app-expo cicd audit` owns the boilerplate for both web (Playwright) and native (Maestro) E2E testing by
convention, with no extra fields in `package.json`:

### Web E2E (Playwright)

- **Convention**: put browser E2E tests in `e2e/**/*.e2e.ts` (`.e2e.tsx`, `.e2e.js`, `.e2e.jsx` also match; helpers
  under `e2e/support/` do not match and are traced as dependencies).
- **Execution**: when one or more web E2E files are selected, the audit verifies `node_modules/.bin/playwright` is
  installed, runs `playwright install --only-shell chromium` into `PLAYWRIGHT_BROWSERS_PATH` (defaulting to
  `.e2e/browsers`), and executes the selected files with `bun test` (with `GITHUB_TOKEN` stripped).
- **Export server helper**: import `serveWebExport({ environment })` from `jive-abstract-app-expo/web-e2e.ts` to serve
  `dist/web/<environment>` on a free localhost port with single-page-app `index.html` fallback inside an Effect scope.
- **No web E2E files**: an app with no `e2e/**/*.e2e.ts` logs that there is nothing to run and passes.

### Tests of a deployed preview

The audit tests the web export on the runner. What only a deployed preview shows, such as signing in at its own address to its
own server, is tested once it is live, and the pull request's deploy fails when that test does:

- **Convention**: put these tests in `e2e/**/*.preview.ts` (`.preview.tsx`, `.preview.js`, `.preview.jsx` also match). There is no
  setting. The deploy of `Preview` runs all of them after the upload, and no other environment ever does. The audit lints and
  type-checks them and never runs them. An app with no such file gets one log line.
- **Address**: `JIVE_PREVIEW_URL`, such as `https://my-app--pr-42-1a2b3c4d.expo.app/`.
- **Execution**: the deploy reads that address until it answers 200, every 10 seconds and 31 times at most, then installs
  Chromium as for the web E2E tests and runs the files with `bun test`, once. A failed test is never run again. Tests that take over 10
  minutes, the browser's installation included, are stopped and fail. The log says how long all of it took.
- **Environment**: Playwright and the tests get `PATH`, `HOME`, `TMPDIR`, `PLAYWRIGHT_BROWSERS_PATH` and `JIVE_PREVIEW_URL`, and
  nothing else of the deploy job's, such as `EXPO_TOKEN`. This keeps a credential out of a test's log and pages. It is no sandbox: the
  deploy job already runs the app's dependencies with that token.
- **A preview that can't be tested**: the test decides, since only the app knows what it needs of a server. `/preview-client.json` at the
  address says whether the preview has [its branch's server](#a-preview-with-its-branchs-server):

```ts
test.skipIf(!isOfSameBranch)("creates an account", …);
```

- **What a failure leaves**: the deploy job's log, and no files, because the pipeline keeps none from it. So a test prints what the page
  showed. To get screenshots, run it by hand after an audit has installed the browser:
  `JIVE_PREVIEW_URL=https://….expo.app/ PLAYWRIGHT_BROWSERS_PATH=.e2e/browsers bun test ./e2e/signIn.preview.ts`.

### Native E2E (Maestro)

- **Convention**: put [Maestro](https://maestro.dev) YAML flows in `e2e/native/**/*.yaml` (or `.yml`):
  - `e2e/native/android/**/*.yaml` runs only when `"android"` is in `jive["app-expo"].native.platforms`.
  - `e2e/native/ios/**/*.yaml` runs only when `"ios"` is in `jive["app-expo"].native.platforms`.
  - Any other top-level flow under `e2e/native/` runs for every configured native platform.
  - Reusable subflows under any `subflows/` directory (`e2e/native/subflows/*.yaml`) and workspace config
    (`e2e/native/config.yaml`) are never invoked as standalone top-level flows; they are tracked as dependencies.
- **Execution**: when one or more flows are selected for a configured native platform, the audit resolves `maestro`
  from `PATH` or `~/.maestro/bin/maestro`, checks `maestro --version`, logs the resolved CLI path, version, `APP_ID`
  and selected flows, and runs:

```sh
maestro --platform <android|ios> test -e APP_ID=<package-or-bundle-id> <flow1> <flow2> ...
```

  `APP_ID` comes from `expo.android.package` (Android) or `expo.ios.bundleIdentifier` (iOS), so flows can write
  `appId: ${APP_ID}` without hardcoding identifiers. If Maestro is missing or any flow fails, the audit fails closed
  with the failing platform, flows and exit code.
- **When skipped**: apps with `native.platforms: []`, configured native apps with no `e2e/native/**/*.yaml` flows, or
  changes that affect no flow for a platform log why and skip cleanly.

### Incremental E2E selection

To avoid running every web and native E2E test on every commit while never skipping a test whose dependency changed,
the audit reuses `jive-abstract-library`'s pipeline history and git diff:

1. **Baseline**: on `push` and `workflow_dispatch`, compares against the newest passed `push` run on the current branch
   (`GITHUB_REF_NAME`); on `pull_request`, compares against the newest passed `push` run on the PR's base branch
   (`GITHUB_BASE_REF`); locally, compares working-tree changes against the merge-base with `JIVE_AUDIT_BASE` /
   `origin/main` / `origin/master`. Passing `--all` or setting `JIVE_AUDIT_FULL=1` (or when no baseline exists) runs
   every discovered E2E test and flow. On local and `"web"` audits, `defineAuditCommand` resolves this `AuditContext`
   once and shares both the changed-file baseline and TypeScript dependency graph with E2E selection.
2. **Global and platform-aware app bundle impact**:
   - Universal inputs (`package.json`, lockfiles, `bunfig.toml`, `tsconfig*.json`, `app.json`, `app.config.*`,
     `babel.config.*`, `metro.config.*`, `tamagui.config.*`, `eas.json`, `assets/**`) trigger all web E2E tests and all
     configured native Maestro flows.
   - Web-only static assets (`public/**`) trigger only web E2E tests. Native project/config files (`android/**`,
     `google-services.json`, Android plugins/modules) trigger only Android Maestro flows; `ios/**`,
     `GoogleService-Info.plist`, and iOS plugins/modules trigger only iOS Maestro flows.
   - Starting from the app's entrypoint (`package.json` `main`, Expo Router `app/`, or conventional `index`/`App`), the
     selector traces non-type imports using Metro's platform extension priority (`.web.*`, `.android.*`/`.native.*`,
     `.ios.*`/`.native.*`, then base). Changing a web-only file (`*.web.ts`) triggers web E2E without triggering native
     Maestro flows; changing a native-only file (or a base file shadowed by `*.web.ts`) triggers native Maestro flows
     without triggering web E2E; deleting a platform override fails closed for that platform. Computed `import()` /
     `require()` or unresolvable relative imports in bundled code fail closed for that platform.
3. **Suite-level dependency graphs** (when the platform's app bundle itself was not affected):
   - **Web E2E**: delegates to `jive-abstract-library`'s TypeScript import and string-literal dependency graph over
     `e2e/**/*.e2e.ts`, so editing one E2E test or a helper only one test imports runs only that test.
   - **Native Maestro**: parses all tracked `e2e/native/**/*.yaml` files with Bun's YAML parser, follows `runFlow:` and
     `runScript:` references (both shorthand strings and `{ file: ... }` mappings, including nested `commands:`), and
     runs only top-level flows that changed or transitively reference a changed subflow/script. Changes to
     `e2e/native/config.yaml`, malformed YAML, dynamic `${...}` paths, or missing subflow targets fail closed to all
     flows for that platform.
   - Docs (`README.md`), unit tests (`*.test.ts`), and unrelated platform changes run zero E2E tests.

## Domain and universal links

Set `"domain": "app.example.com"` and nothing else. With `"domain": null` none of this runs. EAS calls a domain
registered on a project a custom domain; that is what the deploy registers.

**Registering the domain and reconciling DNS.** Each production deploy reads the EAS project's custom domain through
Expo's GraphQL API and registers `domain` only if it is missing. EAS holds one per project, so a different hostname
registered there (by the dashboard or an earlier `domain`) is removed first. An already registered domain is only checked
again. Next, the deploy idempotently reconciles every DNS record EAS requires (routing `CNAME`, ownership verification
`TXT`, and certificate validation / DCV delegation `CNAME`) through the organization's `domain-host` connector
(`jive org <owner> on domain-host.zone` and `jive org <owner> on domain-host.record-set`, without holding DNS credentials):

- Resolves the owning zone by walking domain suffixes most-specific first via `domain-host.zone get` so the deploy job
  needs only a least-privilege `read` grant on the target `<zone>` (never wildcard `*` zone listing).
- Reconciles each required RRset under its canonical lowercase `<zone>/<relativeName>/<type>` ID (using `@` for the
  zone apex). The deploy reads every required set with `domain-host.record-set get` before creating missing sets
  with `domain-host.record-set create`. Matching sets stay unchanged. If any values differ, the deploy stops before
  creating records. Release the conflicting set through the product that owns it, then deploy again.

Then the deploy log lists every DNS record EAS checks, whether EAS has verified each one yet, and EAS's verification and
SSL status:

```text
Custom domain app.example.com: registered on the EAS project by this deploy.
  Status: setup PENDING, ownership verification PENDING, SSL certificate not reported.
  DNS records EAS checks (1 of 2 not verified by EAS yet; reconciled through domain-host):
    [found  ] CNAME app.example.com -> my-app.expo.app  (routing)
    [missing] TXT   _cf-custom-hostname.app.example.com -> …  (ownership verification)
  https://app.example.com/ serves production once every record is found and the status is ACTIVE; the next deploy checks again.
```

Once DNS records have been reconciled, EAS may still report them unverified until DNS propagates and EAS rechecks; that
logs a warning and the deploy still succeeds so the next deploy checks again. Custom domains need a paid EAS plan
([pricing](https://expo.dev/pricing)); on a free plan the production deploy fails with EAS's refusal and that
requirement. Setting `domain` back to null leaves the registered domain in place.

**Universal links and App Links.** With native platforms on, `build` writes `app.config.cjs`. Expo evaluates
it over your `app.json` and appends, for each platform built:

- iOS: `ios.associatedDomains: ["applinks:app.example.com"]`
  ([iOS universal links](https://docs.expo.dev/linking/ios-universal-links/)).
- Android: an `intentFilters` entry with `action: "VIEW"`, `autoVerify: true`, `data: [{ scheme: "https",
  host: "app.example.com" }]` and `category: ["BROWSABLE", "DEFAULT"]`
  ([Android App Links](https://docs.expo.dev/linking/android-app-links/)).

Entries your config already has are kept, and none is added twice. Every deploy then writes into the web
export it uploads, so the domain serves them:

- `/.well-known/apple-app-site-association`, whose `applinks.details[0].appID` is `<team ID>.<bundle ID>`
  for all paths (`"*"`).
- `/.well-known/assetlinks.json`, one statement for `expo.android.package` with two relations,
  `delegate_permission/common.handle_all_urls` (App Links) and `delegate_permission/common.get_login_creds` (the app
  uses the domain's passkeys and passwords through Credential Manager), listing the SHA-256 fingerprint of every
  keystore EAS holds for it.

The team ID and fingerprints come from EAS's credentials service, read through Expo's GraphQL API with the
same token (the `iosAppCredentials` and `androidAppCredentials` queries `eas credentials` runs; only the
fingerprint and team ID are requested, never a keystore or password). Native builds start before the web
upload, because a project's first `eas build` generates its Android keystore. So the first release already
carries the fingerprint. A file whose identity EAS doesn't report is left out with a warning that says which of two things
is the case: EAS holds nothing for the app yet (iOS has no credentials until they are set up, and an Android keystore
appears with the first build), or it holds a keystore without a fingerprint or credentials without a team. A keystore
without a fingerprint beside others with one is left out of `assetlinks.json`, with a warning too. A production deploy of an
Android app EAS reports no fingerprint for publishes everything, then fails in [the live site check](#the-live-site-check).

## Install links

With `"distribution": "internal"`, every deploy of a branch environment writes `/install-links.json` into the web export it
uploads, naming where each native app installs from:

```json
{ "android": { "buildId": "b9715ece-a28a-4326-bd3d-3b375c197a7c", "url": "https://expo.dev/accounts/jive-sh/projects/jive-sh/builds/b9715ece-a28a-4326-bd3d-3b375c197a7c", "runtimeVersion": "0.5.0", "artifactUrl": "https://expo.dev/artifacts/eas/…apk" } }
```

The build is the one the deploy just found or started for the app's runtime version, so the file always names the
newest build of the environment's profile. When that build hasn't finished, the deploy waits for it (`eas build:view`
every 30 seconds, for up to two hours, failing if it errors or is cancelled) before writing the file, so the file only
ever names a build that installs. `url` is its expo.dev page, which installs an internal build for anyone with the URL
([internal distribution](https://docs.expo.dev/build/internal-distribution/)); `artifactUrl` is its APK, which downloads
the same way; `runtimeVersion` is what over-the-air updates are matched on. The web app reads the file at runtime
(`fetch("/install-links.json")`) to show a QR code or a link, and an installed app compares `runtimeVersion` with its
own to tell that a newer build exists and fetch `artifactUrl`.
EAS expires internal builds after 90 days, so a link older than that answers with an expired build until a version
bump makes a new one, which [the live site check](#the-live-site-check) asks for. A store build writes no file,
since it installs from the stores.

### The upgrade check

Before a deploy names a new Android build in `install-links.json`, it proves that build upgrades the one phones have
installed, which is the build the environment's site names today. The deploy reads that file from where EAS serves the
environment (`https://<subdomain>.expo.app/install-links.json` for production, even with a domain, or the alias's URL),
then, on the deploy runner:

1. Downloads both builds' APKs, installs the SDK's build tools 37.0.0 with `sdkmanager`, and checks with their `aapt2`
   that the new APK is `expo.android.package` and carries the runtime version the deploy names (its
   `expo_runtime_version` string). `aapt2` reads the APK's binary manifest and resource table directly. The SDK's
   `apkanalyzer` can't be used: it re-parses its own decoded manifest as XML, and prints the updates request headers
   Expo writes there, `{"expo-channel-name":"production"}`, with their quotes unescaped, so it failed on
   @jive-sh/app's APKs for runtimes 0.8.0 and 0.9.0.
2. Installs the Android emulator and a Google APIs system image (`system-images;android-35;google_apis;x86_64`) with
   `sdkmanager`, opens KVM to the runner's user with passwordless `sudo`, creates the emulator's AVD (its virtual
   device) and boots it headless, with adb as root. `avdmanager` and the emulator both get `ANDROID_AVD_HOME` set to a
   folder inside the check's own temporary folder, because without it they look for AVDs in different places on
   GitHub's runners: cmdline-tools 20.0 writes under `$XDG_CONFIG_HOME/.android/avd`, which the runner image sets to
   `$HOME/.config`, and emulator 37.3 looks only in `$ANDROID_AVD_HOME`, `$ANDROID_SDK_HOME/avd` and
   `$HOME/.android/avd`. If the emulator exits before it finishes booting, the check fails at once and says so;
   the emulator's own output, which says why, is in the deploy log.
3. Installs the old APK, launches it from its launcher icon and writes a marker file into its private data.
4. Installs the new APK over it with `adb install -r` and launches it.

It passes only when Android accepts the install, the marker and the app's first-install time are unchanged (an
upgrade, not a new install, so the app keeps its data and its sign-in), the device runs the new APK's version code, and
both apps are still running, with no crash in the crash log, 15 seconds after their launch. Otherwise the deploy fails
with the step that broke and its output, before `install-links.json`, the website or the over-the-air update change, so
phones are never told about a build that can't replace theirs. The APKs last only for the check. The emulator runs until
the deploy ends, so [the installed update check](#the-installed-update-check) uses the same one.

It is skipped only when there is nothing to upgrade: a deploy that names the build already named (an over-the-air update
only), and a site that serves no `install-links.json` yet (the first native deploy). EAS Hosting answers a file a
deployment lacks with the app's HTML page and HTTP 200, so any answer that isn't JSON, like a 404, means no file, and
the deploy logs that it found none. A JSON answer that isn't an install-links.json fails the deploy. A file written before 0.9.0 names
its build without the APK, so the deploy asks EAS for that build's APK (`eas build:view`) and fails when EAS can't give
it, rather than name a build it hasn't proven. iOS builds are not checked.

Nothing the deploy reads from the site or EAS reaches the emulator's shell: the marker is a fixed value the check
writes, and `expo.android.package`, which the shell commands name, must be an
[application id](https://developer.android.com/build/configure-app-module#set-application-id) (dot-separated segments
of letters, digits and underscores, each starting with a letter), or the check fails before it downloads anything.

The check needs an x86_64 runner with the Android SDK's command-line tools in `ANDROID_HOME`, Java for `sdkmanager`
and `avdmanager`, passwordless `sudo` and KVM, which GitHub's `ubuntu-latest` runners have. It sets the AVD folder
itself, so it doesn't depend on `HOME`, `XDG_CONFIG_HOME` or any other Android variable the runner sets. Its first live run, on GitHub's ubuntu-26.04
runner, added 147 s: 4 s downloading the two APKs, 45 s installing the emulator and 40 s booting it (below). The deploy
logs the time of each download, the emulator's install and boot, and the whole check.

## The installed update check

The upgrade check proves that a new build replaces the installed one, not that an installed build takes an over-the-air
update. So once a production deploy has published its updates, it installs the build `install-links.json` names, which is the
environment's newest, in the Android emulator and launches it until it runs the update just published:

1. Installs the APK with `adb install -r`. After an upgrade check the emulator is already running, and already has that build.
2. Launches the app from its launcher icon, lets it run for 15 seconds, checks that it is still running without a crash, and stops it.
3. Copies the app's databases off the emulator and reads which updates the app holds, and which of them ran.
4. Repeats 2 and 3 until the update ran, for at most five launches, the later ones longer (15, 15, 30, 30 and 60 seconds).

**Two launches are usual**, for either kind of app. By default expo-updates downloads an update in one launch and runs it in
the next. An app that restarts itself into the download (`Updates.reloadAsync()`) runs it in the first launch, but
expo-updates counts only a launch from a stopped app. The whole check has 15 minutes, the emulator's boot included.

**How it knows what ran**, for any Expo app and without a change to it: expo-updates keeps a SQLite database, `updates.db`, in
the app's private data, with a row for each update the app holds. `successful_launch_count` goes up when a launch of that
update draws its first screen, and `failed_launch_count` when it crashes before that, after which expo-updates goes back
to older code and the app looks healthy. A release APK isn't debuggable, so Android's `run-as` can't read this; adb as root can, which
the emulator's Google APIs image allows. The app is stopped first, so nothing writes to the copy. Two other sources don't tell (expo-updates
58.0.20): no line expo-updates logs names the update that is running, and `last_accessed` in the same table is also set when a
download finishes, while the older code still runs.

By then everything is published, so a failed check means that people's apps don't get the release, not that nothing
shipped. The deploy still reads the live site, then fails with what both found. The log says what should have run and what did:

```text
✗ The release is published, but Android build b9715ece-… (runtime 1.0.0), which people install, was not seen running its update 01a177ab-…: in 5 launches the app downloaded it but kept running other code. It holds the code its APK was built with (ran in 5 launches); update 01a177ab-… (no launch of it recorded)
```

It also fails when the update crashes, when it was published for another runtime version than the build's (no installed app downloads
it), and when another release's update takes its place meanwhile. When the emulator dies or never answers, the message says that
instead, and the update may be fine: rerun the deploy.

**What it skips, each with a line in the log:** iOS updates, which need an iOS simulator; store builds, which are app bundles that an
emulator can't install; and every environment but production. Previews and web-only apps publish no update.

**Time.** Each step was timed on GitHub's ubuntu-26.04 runner in @jive-sh/app's deploys (2026-12-27: emulator installed in 32 s and
booted in 39 s, a 75 MB APK installed in 12 s, 16 s for a launch of 15 s), and adds up to an expected 2 minutes 10 seconds for a release that
ships an update only, and 50 seconds after an upgrade check, whose emulator it uses. An update that never runs takes about two minutes more.

What it doesn't prove:

- **That phones have taken the update.** It proves that a phone that opens the app can. Nothing here reports the devices that have not.
- **That an app updates without being closed.** Each launch starts from a stopped app.
- **That the app works.** It proves a first screen and 15 seconds without a crash. A screen that shows an error counts as drawn.

It needs what the upgrade check needs of the runner, and the emulator needs to reach the internet.

## The live site check

The last step of a production deploy reads the live site as a phone or a browser does, with no credential, and fails the
release unless:

- `/.well-known/assetlinks.json` lists every certificate EAS signs the Android app with, for an app with a domain;
- `/install-links.json` links to the build this deploy named, for each platform with `"distribution": "internal"`;
- that build downloads: a request for the first byte of `artifactUrl` is answered with it. This is meant to catch a release that
  still names a build EAS has expired too. The build's page on expo.dev can't show that, because it answers 200 for a build that
  doesn't exist.

By then everything is published, so a failed check means that what people get is wrong, not that nothing shipped. The log says
what was expected, what the site served and the address:

```text
✗ The release is published, but the live site is still wrong after 16 reads, 20s apart: https://app.example.com/.well-known/assetlinks.json should list the certificate com.example.app is signed with (SHA-256 AB:AB:…), but it lists only CD:CD:… for that app
```

- **Which address.** The domain, once EAS calls it `ACTIVE`, whatever it reports about single DNS records. Before that, as on
  the deploy that first prints the records, the domain need not answer, so the check reads the same files at
  `https://<subdomain>.expo.app/` and the log warns that it did. An app without a domain is read there too.
- **Files from before.** EAS Hosting [drops its cache when a deployment is
  promoted](https://docs.expo.dev/eas/hosting/reference/caching/#asset-caching). In case an address still answers from the
  deployment before, the check reads 16 times over five minutes before it fails.
- **Nothing to check.** A web-only app, a preview and any environment but production skip it. So does a store build without a
  domain. An app that isn't built for Android has no certificate to look for, and a store build no install link.

What it doesn't prove:

- **That the page draws the link.** The page is a single-page app, whose HTML is the same whether it shows a link or not. The
  check proves that the page is given the link to show; whether it shows it is for the app's own
  [web E2E tests](#web-e2e-playwright).
- **Which certificate the APK carries.** It compares with the certificates EAS holds for the app, which EAS Build signs with,
  and doesn't open the APK.
- **That Android accepts the file.** Android verifies the domain itself when the app is installed.

## Limitations and open questions

- **Previews deploy the web app only.** A native preview would need a build listening on a per-pull-request
  channel, which costs a build per pull request.
- **The domain belongs to the app, not to an environment.** `domain` is set once and always
  serves production; the other environments stay on `expo.app` aliases. EAS's registration accepts an alias
  name, so per-environment domains are possible later, but the manifest has no field for them.
- **Custom-domain DNS reconciliation uses least-privilege `domain-host.recordSet` grants.** Reconciling a custom
  domain requires a `domain-host` connector implementing `jive-resource-provider-domain-host` 0.4.0 or later (such as
  `jive-connector-cloudflare` 0.10.0+). Production deploys need `read` on `domain-host.zone` `<zone>` and `read`/`write`
  on each required `domain-host.recordSet` `<zone>/<relativeName>/<type>` (never broad `domain-host.record` wildcard
  grants). The CLI and the organization's connector catalog must support the generated `domain-host.record-set`
  name from [Jive #53](https://github.com/jive-sh/jive/issues/53) before this version can deploy custom domains.
  The provider and its grants use `domain-host.recordSet`.
- **Avoid concurrent DNS changes to the same record set.** The Cloudflare connector's
  [create operation](https://github.com/jive-sh/jive-connector-cloudflare/blob/7443c1c6d38ae5ee95e4edcbdfc25f560b9cea86/src/component/cloudflare/recordSets.ts#L491-L518)
  can replace values another product adds between the deploy's read and create. The provider does not expose
  product ownership or a conditional create.
- **The custom domain API is undocumented.** Expo documents only the dashboard
  ([custom domain](https://docs.expo.dev/eas/hosting/custom-domain/)); this abstract calls the mutations
  the dashboard uses, all of them in `src/internal/modules/custom-domains`, so a change on Expo's side is
  fixed there.
- **Store builds signed by Google Play.** With Play App Signing, Play re-signs the app with its own key, whose
  fingerprint EAS doesn't hold, so App Links from a Play install don't verify until that fingerprint is in
  `assetlinks.json`, which nothing adds yet. Internal builds are signed with the EAS keystore and verify.
- **iOS needs an Apple Developer Program membership** linked to the EAS project, because EAS generates the
  signing credentials with it ([managed credentials](https://docs.expo.dev/app-signing/managed-credentials/)).
  Android needs nothing beyond the token: in non-interactive mode EAS generates the keystore itself.
- **Submitting to the stores is not automated.** `"distribution": "store"` builds store binaries; submitting
  them needs Google Play and App Store Connect access.
- **The `fingerprint` runtime version policy is not supported.** The hooks must know the runtime version
  without a native build, which a literal or `appVersion` allows.

## How it is tested

This repository is a library: its own pipeline publishes it to npm and never deploys to Expo. `bun run
jive:cicd:audit` installs the fixture app's dependencies, then runs
[jive-abstract-library's audit](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings) on this
package: the type check, the tests, the lint and the format check. Its tests run everything up to the point of contacting
EAS:

- Unit tests (`src/**/*.test.ts`) cover the manifest rules, URL and id derivation, the generated `eas.json`
  and `app.config.cjs` (evaluated the way Expo calls it), the `.well-known` files, the deploy sequence against
  fake modules, the EAS module against `eas` CLI output recorded from a real project
  (`src/internal/modules/eas/recorded/`), the GraphQL client against a fake HTTP client, the upgrade check against a
  fake device that plays out each way an upgrade fails (a refused install, lost data, a reinstall, a crash, a wrong
  runtime, an emulator that exits before it boots), checks avdmanager and the emulator get the same AVD folder, and
  checks no build id or unsafe package name reaches the device's shell, the installed update check against a fake device whose
  copied database is a real SQLite file, for each way an update fails to run (never downloaded, not finished, downloaded but not
  run, another update, a crash before or after the first screen, a dead or silent emulator), the reading of an APK against
  `aapt2` output recorded from @jive-sh/app's runtime 0.8.0 APK, reading the served `install-links.json` against a fake
  HTTP client, the live site check against a fake site that serves each wrong answer (a missing or broken file, another
  certificate, another build's link, an APK that doesn't download, no answer at all) or the files of the deployment before,
  `eas update`'s output written from eas-cli 25.3.0's source, the custom domain
  and credentials modules against a fake Expo API answering in the shapes of eas-cli 25.3.0's generated GraphQL
  types, web and native E2E discovery conventions, Maestro YAML `runFlow`/`runScript` dependency graph and incremental
  selection, the tests of a deployed preview (one that answers late or never, a test that fails or hangs, no test, and what they
  get of the environment), platform-aware Expo bundle reachability (`.web.*`, `.android.*`, `.ios.*`, `.native.*`, deleted overrides,
  global configs, and fallback rules), `serveWebExport`, and the Playwright (`WebE2e`) and Maestro (`Maestro`) runners
  against fakes.
- `test/hook-calls.test.ts` runs every hook as the pipeline does, each as its own process, with `eas`, `expo`, `playwright`, `sudo`, the
  Android SDK's tools and the network replaced by fakes. It pins every request and command in order, with its credentials,
  the files each deploy uploads, what the log says, and where a run stops when a step fails.
- `test/hooks.test.ts` runs `get-config`, `build`, `audit` and `deploy:plan` against the fixture app in
  `test/fixture`, and checks each environment's bundle carries only its own variables, and that the audit names an
  environment whose export is missing. It also writes the
  config `build` generates for a domain and checks, with the fixture's own Expo CLI
  (`expo config --type introspect`), that the Android manifest gets the verified intent filter and the iOS
  entitlements the associated domain. The fixture keeps `domain: null`, because it is linked to a real
  EAS project.

- `test/template.test.ts` makes a new app from the template, installs it, builds it and runs its audit (including its
  real Playwright web E2E test `e2e/app.e2e.ts` in headless Chromium against `dist/web/Production`), which passes it as
  created (skipping `e2e/native/home.yaml` while `native.platforms` is empty) and refuses a null, an `Option` whose name
  doesn't start with `maybe`, a value that can be null and an unformatted file. It then gives the app a domain and native
  platforms, builds it again, and checks that `app.config.cjs` is the only file the build writes that git doesn't ignore,
  that the audit passes and invokes Maestro for both `ios` and `android` against `e2e/native/home.yaml` (using a fake
  `maestro` binary), and that every generated config variant passes.

What only an app's own pipeline can test, against its real EAS project: that EAS accepts the token and
serves each deployment at the predicted URL, the first production promotion, the native build itself, and the two
emulator checks on GitHub's runner: its passwordless `sudo` and KVM, a real upgrade from one runtime's APK to the next, and
the installed app taking the update. What has been run so far:

- 0.10.1 on GitHub's ubuntu-26.04 runner (@jive-sh/app 0.62.1's deploy, 2026-12-10): `aapt2` read the new APK, then the
  emulator exited at once with "Unknown AVD name", because `avdmanager` had written the AVD under
  `$XDG_CONFIG_HOME/.android/avd` and the emulator looked in `$HOME/.android/avd`. The check then waited out its
  10-minute boot limit. Nothing was named, because the check failed. An earlier hand run had passed only because it set
  `ANDROID_AVD_HOME` itself, which the runner doesn't.
- 0.10.2 by hand on an x86_64 Linux machine with KVM (2026-12-10), with the runner's environment reproduced (`HOME`,
  `XDG_CONFIG_HOME=$HOME/.config`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, and no other Android variable),
  cmdline-tools 20.0, Java 25 and emulator 37.3.10: with @jive-sh/app's runtime 0.8.0 APK as both builds, every step
  from `sdkmanager` to the marker passed in 287 s, 159 s of it the emulator's boot. The same environment with 0.10.1's
  commands reproduced the runner's "Unknown AVD name" failure.
- 0.10.2 on GitHub's ubuntu-26.04 runner (@jive-sh/app 0.62.2's deploy, 2026-12-10), the first live run to pass: it
  proved build b253652f-c1f1-4a1e-9a28-9c11228ad819 (runtime 0.9.0) upgrades build
  0b2b654f-ac09-4e63-a1a5-a50f03cf71d8 (runtime 0.8.0), which `install-links.json` named. Android accepted the
  install, the app kept its data and first-install time, and both builds were running without a crash after launch. The
  check took 147 s: the APK downloads 3 s and 1 s, the emulator's install 45 s and its boot 40 s. The deploy then named
  b253652f in `install-links.json`.

Also untested live: the tests of a deployed preview (new in 0.22.0), with the time they add to a pull request; the installed
update check (new in 0.21.0), above all copying a real app's `updates.db` off the emulator and
the counts expo-updates writes there, which were read in its source and React Native 0.88.1's; the live site check and the
reading of `eas update`'s output (both new in 0.20.0), what expo.dev answers for
the APK of an expired build (it answers 400 for one that doesn't exist), the custom domain mutations' real responses
and their refusal on a free plan, whether a Developer-role token may register a domain and read credentials,
the format EAS stores fingerprints in (normalized to `AA:BB:…` either way), and whether EAS Build turns on
the Associated Domains capability on the Apple App ID from the entitlement in a pipeline that is not signed
in to Apple ([iOS capabilities](https://docs.expo.dev/build-reference/ios-capabilities/)). One observation from the run that recorded the outputs: a freshly
created alias once answered 404 a minute after `eas deploy` reported it assigned, and served normally when
the same deploy was repeated; the cause is unknown.

