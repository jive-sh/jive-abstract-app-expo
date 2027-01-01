import { Option } from "effect";
import { EXAMPLE_CONFIG, exampleApp, packageJsonText } from "../src/internal/public/example-app.test";
import type { UpdateRow } from "../src/internal/modules/over-the-air-check/expo-updates-database.test";
import type { AppExpoConfig } from "../src/internal/public/manifest";
import type { HookInput, Reply } from "./run-hook";

/** What a hook runs against in the hook tests: an app, a run of the pipeline, and an Expo that refuses nothing. */

export const SHA = "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678";

/** Android and iOS on a domain, installed straight from EAS, as @jive-sh/app deploys. */
export const NATIVE_APP: AppExpoConfig = {
  ...EXAMPLE_CONFIG,
  domain: Option.some("app.example.com"),
  native: { platforms: ["android", "ios"], distribution: "internal" },
};

const PROJECT_ID = "00000000-0000-0000-0000-000000000001";

/** What `expo config` resolves for an app that is ready to deploy on both platforms. */
export const EXPO_CONFIG: Readonly<Record<string, unknown>> = {
  name: "My app",
  slug: "my-app",
  version: "1.0.0",
  owner: "example",
  runtimeVersion: { policy: "appVersion" },
  extra: { eas: { projectId: PROJECT_ID } },
  updates: { url: `https://u.expo.dev/${PROJECT_ID}` },
  android: { package: "com.example.app" },
  ios: { bundleIdentifier: "com.example.app" },
};

export const contextFor = (event: object) =>
  JSON.stringify({ provider: "Github", repository: { owner: "example", name: "my-app" }, sourceBranch: "main", sourceCommitSha: SHA, event });

export const deployJob = (environment: string) => ({
  EXPO_TOKEN: "expo-token",
  ANDROID_HOME: "<root>/sdk",
  JIVE_DEPLOY_ENVIRONMENT: environment,
  JIVE_PIPELINE_CONTEXT: contextFor({ type: "COMMIT" }),
});

export const manifestOf = (config: AppExpoConfig): string => packageJsonText(exampleApp(config));
export const filesOf = (config: AppExpoConfig): HookInput["files"] => ({
  "package.json": manifestOf(config),
  "dist/web/Staging/index.html": "<title>Staging</title>",
  "dist/web/Production/index.html": "<title>Production</title>",
  "dist/web/Preview/index.html": "<title>Preview</title>",
});

const EAS = "package/node_modules/.bin/eas";
const EXPO = "package/node_modules/.bin/expo";
export const TOOLS = [
  EAS,
  EXPO,
  "bin/jive",
  "bin/sudo",
  "sdk/cmdline-tools/latest/bin/sdkmanager",
  "sdk/cmdline-tools/latest/bin/avdmanager",
  "sdk/build-tools/37.0.0/aapt2",
  "sdk/emulator/emulator",
  "sdk/platform-tools/adb",
];

export const printed = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
export const answered = (body: string): Reply => ({ status: 200, contentType: "application/json", body });

/** A build as `eas build:list`, `eas build` and `eas build:view` print it. */
export const buildText = (id: string, status: string, artifacts: object) => JSON.stringify({ id, status, platform: "ANDROID", artifacts });
export const FINISHED_ANDROID = buildText("new-android", "FINISHED", { buildUrl: "https://expo.dev/artifacts/eas/new-android.apk" });
export const FINISHED_IOS = buildText("old-ios", "FINISHED", { buildUrl: "https://expo.dev/artifacts/eas/old-ios.ipa" });

/** The Android update a deploy publishes. An installed app knows it by this id, which expo-updates requires to be a UUID. */
export const ANDROID_UPDATE = "01a177ab-0c1d-7e2f-8a3b-4c5d6e7f8091";
/** What expo-updates records in the emulator: the code in the APK, which has run once, and the update, before and after it ran. */
export const BUILT_IN: UpdateRow = { id: "0d9c1c6e-7b1a-4c55-9d5e-2f1f3c0a9b77", isBuiltIn: true, status: 1, launches: 1, failedLaunches: 0 };
export const DOWNLOADED: UpdateRow = { id: ANDROID_UPDATE, isBuiltIn: false, status: 1, launches: 0, failedLaunches: 0 };
export const RAN: UpdateRow = { ...DOWNLOADED, launches: 1 };

/** An update as `eas update --json` prints it, from `getUpdateJsonInfosForUpdates` in eas-cli 25.3.0's `src/update/utils.ts`. */
const updateText = (platform: string, id: string) =>
  JSON.stringify({
    id,
    createdAt: "2026-12-10T06:28:00.000Z",
    group: `group-${platform}`,
    branch: "production",
    message: `main@${SHA}`,
    runtimeVersion: "1.0.0",
    platform,
    manifestPermalink: `https://u.expo.dev/update/${id}`,
    isRollBackToEmbedded: false,
    gitCommitHash: SHA,
  });

export const COMMANDS: HookInput["commands"] = [
  { matching: "eas update --platform android", result: printed(`[${updateText("android", ANDROID_UPDATE)}]`) },
  { matching: "eas update --platform ios", result: printed(`[${updateText("ios", "update-ios")}]`) },
  { matching: "expo config", result: printed(JSON.stringify(EXPO_CONFIG)) },
  { matching: "eas build:list --platform android", result: printed("[]") },
  { matching: "eas build:list --platform ios", result: printed(`[${FINISHED_IOS}]`) },
  { matching: "eas build --platform android", result: printed(`[${buildText("new-android", "NEW", {})}]`) },
  { matching: "eas build:view new-android", result: printed(FINISHED_ANDROID) },
  {
    matching: "eas deploy ",
    result: printed(
      JSON.stringify({
        identifier: "deployed",
        url: "https://my-app--pr-42-1a2b3c4d.expo.app",
        aliases: [{ id: "alias-1", name: "staging", url: "https://my-app--staging.expo.app" }],
        production: { id: "production-1", url: "https://my-app.expo.app" },
      }),
    ),
  },
  { matching: "aapt2 dump badging", result: printed("package: name='com.example.app' versionCode='13' versionName='1.0.0'\n") },
  { matching: "aapt2 dump resources", result: printed('    resource 0x7f0f0062 string/expo_runtime_version\n      () "1.0.0"\n') },
  { matching: "adb shell getprop sys.boot_completed", result: printed("1\n") },
  { matching: "adb shell id -u", result: printed("0\n") },
  { matching: "adb shell pidof", result: printed("4242\n") },
  {
    matching: "adb shell dumpsys package",
    result: printed("  Package [com.example.app]\n    versionCode=13 minSdk=24\n    firstInstallTime=2026-12-10 06:28:00\n"),
  },
  { matching: "adb shell cat ", result: printed("written-before-the-upgrade\n") },
  {
    matching: 'domain-host.zone get --input @<temporary>/input.json input {"id":"example.com"}',
    result: printed('{"status":"found","resource":{"id":"example.com","name":"example.com","nameServers":["ns1.cloudflare.com"]}}\n'),
  },
  { matching: "domain-host.zone get", result: printed('{"status":"missing"}\n') },
  {
    matching: 'domain-host.record-set get --input @<temporary>/input.json input {"id":"example.com/app/cname"}',
    result: printed(
      '{"status":"found","resource":{"id":"example.com/app/cname","zone":"example.com","name":"app","type":"CNAME","values":["my-app.expo.app"],"ttlSeconds":null}}\n',
    ),
  },
  { matching: "domain-host.record-set get", result: printed('{"status":"missing"}\n') },
  {
    matching: "domain-host.record-set create",
    result: printed(
      '{"status":"ready","resource":{"id":"example.com/_cf.app/txt","zone":"example.com","name":"_cf.app","type":"TXT","values":["proof"],"ttlSeconds":null}}\n',
    ),
  },
];

/** The install-links.json the site serves before the deploy, naming the build phones have. */
export const INSTALLED = {
  matching: "install-links.json",
  reply: answered(
    JSON.stringify({
      android: {
        buildId: "old-android",
        url: "https://expo.dev/old-android",
        runtimeVersion: "0.9.0",
        artifactUrl: "https://expo.dev/artifacts/eas/old-android.apk",
      },
    }),
  ),
};

export const FINGERPRINT = "0123456789ABCDEF".repeat(4);

/** One custom domain as Expo's API describes it, its unset parts null. */
const customDomain = (hostname: string, status = "PENDING") => `{
  "id": "domain-1", "hostname": "${hostname}",
  "dnsRecord": { "dnsName": "${hostname}", "dnsType": "CNAME", "dnsContent": "my-app.expo.app", "isConfigured": true },
  "verificationRecord": { "dnsName": "_cf.${hostname}", "dnsType": "TXT", "dnsContent": "proof", "isConfigured": false },
  "dcvDelegationRecord": null,
  "setup": { "status": "${status}", "verificationStatus": "${status}", "sslStatus": null, "verificationErrors": null, "sslErrors": ["waiting for DNS"] }
}`;
export const FOUND_DOMAIN = (hostname: string) => answered(`{ "data": { "app": { "byId": { "id": "p", "workerCustomDomain": ${customDomain(hostname)} } } } }`);
export const REFRESHED_DOMAIN = (status: string) =>
  answered(`{ "data": { "customDomain": { "refreshCustomDomain": ${customDomain("app.example.com", status)} } } }`);
export const NO_DOMAIN = answered('{ "data": { "app": { "byId": { "id": "p", "workerCustomDomain": null } } } }');

export const REPLIES: HookInput["replies"] = [
  INSTALLED,
  { matching: "/artifacts/eas/", reply: { status: 200, contentType: "application/octet-stream", body: "apk" } },
  {
    matching: "JiveAppExpoIosSigning",
    reply: answered(
      '{ "data": { "app": { "byId": { "id": "p", "iosAppCredentials": [{ "appleTeam": null, "appleAppIdentifier": { "bundleIdentifier": "com.example.app", "appleTeam": { "appleTeamIdentifier": "ABCDE12345" } } }] } } } }',
    ),
  },
  {
    matching: "JiveAppExpoAndroidSigning",
    reply: answered(
      `{ "data": { "app": { "byId": { "id": "p", "androidAppCredentials": [{ "androidAppBuildCredentialsList": [{ "androidKeystore": { "sha256CertificateFingerprint": "${FINGERPRINT}" } }, { "androidKeystore": null }] }] } } } }`,
    ),
  },
  { matching: "JiveAppExpoFindCustomDomain", reply: NO_DOMAIN },
  {
    matching: "JiveAppExpoRegisterCustomDomain",
    reply: answered(`{ "data": { "customDomain": { "registerCustomDomain": ${customDomain("app.example.com")} } } }`),
  },
  { matching: "JiveAppExpoRefreshCustomDomain", reply: REFRESHED_DOMAIN("PENDING") },
  { matching: "JiveAppExpoDeleteCustomDomain", reply: answered('{ "data": { "customDomain": { "deleteCustomDomain": { "id": "domain-1" } } } }') },
];

/** The deploy hook for Production of `NATIVE_APP`: a new Android build, an iOS build that exists, and a new domain. */
export const PRODUCTION_DEPLOY: HookInput = {
  hook: "deploy",
  environment: deployJob("Production"),
  files: filesOf(NATIVE_APP),
  tools: TOOLS,
  replies: REPLIES,
  commands: COMMANDS,
  keepsRunning: ["emulator -avd"],
  updateRecords: [
    [BUILT_IN, DOWNLOADED],
    [BUILT_IN, RAN],
  ],
};
