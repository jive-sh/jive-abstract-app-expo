import { describe, expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { BuildPlan, PACKAGE_SCHEMA_FILE, UnifiedDeployPlan, previewBranchTag, renderPackageSchema } from "jive-abstract-library";
import { PackageJsonSchema } from "../src/internal/public/manifest";
import { PROCESS_ENV_DECLARATION_FILE } from "../src/internal/variables/process-env-declaration";
import { EXAMPLE_CONFIG, examplePlanApp, packageJsonText } from "../src/internal/public/example-app.test";
import {
  ANDROID_UPDATE,
  BUILT_IN,
  DOWNLOADED,
  EXPO_CONFIG,
  FINGERPRINT,
  FINISHED_ANDROID,
  FOUND_DOMAIN,
  NATIVE_APP,
  PRODUCTION_DEPLOY,
  RAN,
  REFRESHED_DOMAIN,
  SHA,
  TOOLS,
  answered,
  buildText,
  contextFor,
  deployJob,
  filesOf,
  manifestOf,
  printed,
} from "./hook-scenarios";
import { withHookRun, type HookInput, type HookRun, type Reply } from "./run-hook";

/**
 * What each hook does, as the pipeline sees it: every request and command in order, with its credentials and body, the
 * files each deploy uploads, what reaches stdout and stderr, and where a run stops when a step fails. audit checks a whole
 * app, its installed dependencies included, so hooks.test.ts and template.test.ts run it.
 */

const TIMEOUT_MS = 300_000;

const withReply = (input: HookInput, matching: string, reply: Reply): HookInput => ({ ...input, replies: [{ matching, reply }, ...input.replies] });
const withCommand = (input: HookInput, matching: string, result: HookInput["commands"][number]["result"]): HookInput => ({
  ...input,
  commands: [{ matching, result }, ...input.commands],
});
const failing = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
const without = (input: HookInput, variable: string): HookInput => ({ ...input, environment: Record.remove(input.environment, variable) });
const lines = (...text: ReadonlyArray<string>) => `${text.join("\n")}\n`;

const TOKEN = '{"EXPO_TOKEN":"expo-token"}';
const WITH_AVD = '{"EXPO_TOKEN":"expo-token","ANDROID_AVD_HOME":"<temporary>/avd"}';
const MESSAGE = `main@${SHA}`;
const PROJECT_ID = "00000000-0000-0000-0000-000000000001";
const ran = (argv: ReadonlyArray<string>, variables = TOKEN) => `${JSON.stringify(argv)} ${variables}`;
const jive = (resource: string, action: string, input: object) =>
  `${ran(["jive", "org", "example", "on", resource, action, "--input", "@<temporary>/input.json"])} input ${JSON.stringify(input)}`;
const eas = (...args: ReadonlyArray<string>) => ran(["eas", ...args, "--json", "--non-interactive"]);
const adb = (...args: ReadonlyArray<string>) => ran(["adb", ...args]);

const READ_CONFIG = ran(["expo", "config", "--json", "--type", "public"]);
const READ_LINKS = "GET https://my-app.expo.app/install-links.json (no authorization)";
const findBuild = (platform: string, profile = "production") =>
  eas("build:list", "--platform", platform, "--build-profile", profile, "--runtime-version", "1.0.0", "--limit", "10");
const START_BUILD = eas("build", "--platform", "android", "--profile", "production", "--message", MESSAGE, "--no-wait");
const VIEW_BUILD = ran(["eas", "build:view", "new-android", "--json"]);
const DOWNLOADS = [
  "GET https://expo.dev/artifacts/eas/old-android.apk (no authorization)",
  "GET https://expo.dev/artifacts/eas/new-android.apk (no authorization)",
];
const READ_APK = [
  ran(["sdkmanager", "--licenses"]),
  ran(["sdkmanager", "--install", "build-tools;37.0.0"]),
  ran(["aapt2", "dump", "badging", "<temporary>/upgrade.apk"]),
  ran(["aapt2", "dump", "resources", "<temporary>/upgrade.apk"]),
];
const PREPARE_EMULATOR = [
  ran(["sdkmanager", "--licenses"]),
  ran(["sdkmanager", "--install", "emulator", "platform-tools", "system-images;android-35;google_apis;x86_64"]),
  ran([
    "sudo",
    "-n",
    "sh",
    "-c",
    `echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' > /etc/udev/rules.d/99-jive-deploy-check-kvm.rules && udevadm control --reload-rules && udevadm trigger --name-match=kvm`,
  ]),
  ran(
    [
      "avdmanager",
      "create",
      "avd",
      "--force",
      "--name",
      "jive-deploy-check",
      "--package",
      "system-images;android-35;google_apis;x86_64",
      "--device",
      "pixel_6",
    ],
    WITH_AVD,
  ),
];
/** Started in the background, so it reports itself to the test before or after the first adb command. */
const EMULATOR = ran(
  ["emulator", "-avd", "jive-deploy-check", "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-wipe-data", "-gpu", "swiftshader_indirect"],
  WITH_AVD,
);
const BOOT = [adb("wait-for-device"), adb("shell", "getprop", "sys.boot_completed"), adb("root"), adb("wait-for-device"), adb("shell", "id", "-u")];
const LAUNCH = [
  adb("logcat", "-b", "crash", "-c"),
  adb("shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"),
  adb("logcat", "-b", "crash", "-d"),
  adb("shell", "pidof", "com.example.app"),
];
const UPGRADE = [
  adb("install", "<temporary>/installed.apk"),
  ...LAUNCH,
  adb("shell", "echo written-before-the-upgrade > /data/data/com.example.app/jive-upgrade-check"),
  adb("shell", "dumpsys", "package", "com.example.app"),
  adb("install", "-r", "<temporary>/upgrade.apk"),
  ...LAUNCH,
  adb("shell", "dumpsys", "package", "com.example.app"),
  adb("shell", "cat /data/data/com.example.app/jive-upgrade-check"),
];
/** The check that an installed app takes the update: the newest build, launched and then asked what it ran. */
const DOWNLOAD_NEWEST = "GET https://expo.dev/artifacts/eas/new-android.apk (no authorization)";
const INSTALL_NEWEST = adb("install", "-r", "<temporary>/newest.apk");
const launchAndRead = (index: number) => [
  ...LAUNCH,
  adb("shell", "am", "force-stop", "com.example.app"),
  adb("pull", "/data/data/com.example.app/databases", `<temporary>/databases-${index}`),
];

/** Not named graphql: the formatter rewrites the documents in a call of that name, and these are compared as text. */
const expoApiCall = (operationName: string, query: string, variables: object) =>
  `POST https://api.expo.dev/graphql (Bearer expo-token) ${JSON.stringify({ operationName, query, variables })}`;
const DOMAIN_FIELDS = `
fragment JiveAppExpoCustomDomainFields on WorkerCustomDomain {
  id
  hostname
  dnsRecord { dnsName dnsType dnsContent isConfigured }
  verificationRecord { dnsName dnsType dnsContent isConfigured }
  dcvDelegationRecord { dnsName dnsType dnsContent isConfigured }
  setup { status verificationStatus sslStatus verificationErrors sslErrors }
}`;
const IOS_SIGNING = expoApiCall(
  "JiveAppExpoIosSigning",
  `query JiveAppExpoIosSigning($appId: String!) {
  app { byId(appId: $appId) { id iosAppCredentials {
    appleTeam { appleTeamIdentifier }
    appleAppIdentifier { bundleIdentifier appleTeam { appleTeamIdentifier } }
  } } }
}`,
  { appId: PROJECT_ID },
);
const ANDROID_SIGNING = expoApiCall(
  "JiveAppExpoAndroidSigning",
  `query JiveAppExpoAndroidSigning($appId: String!, $packageName: String!) {
  app { byId(appId: $appId) { id androidAppCredentials(filter: { applicationIdentifier: $packageName }) {
    androidAppBuildCredentialsList { androidKeystore { sha256CertificateFingerprint } }
  } } }
}`,
  { appId: PROJECT_ID, packageName: "com.example.app" },
);
const FIND_DOMAIN = expoApiCall(
  "JiveAppExpoFindCustomDomain",
  `query JiveAppExpoFindCustomDomain($appId: String!) {
  app { byId(appId: $appId) { id workerCustomDomain { ...JiveAppExpoCustomDomainFields } } }
}${DOMAIN_FIELDS}`,
  { appId: PROJECT_ID },
);
const REGISTER_DOMAIN = expoApiCall(
  "JiveAppExpoRegisterCustomDomain",
  `mutation JiveAppExpoRegisterCustomDomain($appId: ID!, $hostname: String!) {
  customDomain { registerCustomDomain(appId: $appId, hostname: $hostname) { ...JiveAppExpoCustomDomainFields } }
}${DOMAIN_FIELDS}`,
  { appId: PROJECT_ID, hostname: "app.example.com" },
);
const REFRESH_DOMAIN = expoApiCall(
  "JiveAppExpoRefreshCustomDomain",
  `mutation JiveAppExpoRefreshCustomDomain($customDomainId: ID!) {
  customDomain { refreshCustomDomain(customDomainId: $customDomainId) { ...JiveAppExpoCustomDomainFields } }
}${DOMAIN_FIELDS}`,
  { customDomainId: "domain-1" },
);
const DELETE_DOMAIN = expoApiCall(
  "JiveAppExpoDeleteCustomDomain",
  `mutation JiveAppExpoDeleteCustomDomain($customDomainId: ID!) {
  customDomain { deleteCustomDomain(customDomainId: $customDomainId) { id } }
}`,
  { customDomainId: "domain-1" },
);

const APPLE_ASSOCIATION = `{
  "applinks": {
    "apps": [],
    "details": [
      {
        "appID": "ABCDE12345.com.example.app",
        "paths": [
          "*"
        ]
      }
    ]
  }
}
`;
const ASSET_LINKS = `[
  {
    "relation": [
      "delegate_permission/common.handle_all_urls",
      "delegate_permission/common.get_login_creds"
    ],
    "target": {
      "namespace": "android_app",
      "package_name": "com.example.app",
      "sha256_cert_fingerprints": [
        "01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF"
      ]
    }
  }
]
`;
const INSTALL_LINKS = `{
  "android": {
    "buildId": "new-android",
    "url": "https://expo.dev/accounts/example/projects/my-app/builds/new-android",
    "runtimeVersion": "1.0.0",
    "artifactUrl": "https://expo.dev/artifacts/eas/new-android.apk"
  },
  "ios": {
    "buildId": "old-ios",
    "url": "https://expo.dev/accounts/example/projects/my-app/builds/old-ios",
    "runtimeVersion": "1.0.0",
    "artifactUrl": "https://expo.dev/artifacts/eas/old-ios.ipa"
  }
}
`;
const uploading = (call: string, files: Readonly<Record<string, string>>) => `${call} uploads ${JSON.stringify(files)}`;
const deployed = (environment: string, easEnvironment: string, id: string, ...promotion: ReadonlyArray<string>) =>
  eas("deploy", "--export-dir", `dist/web/${environment}`, "--dev-domain", "my-app", "--environment", easEnvironment, "--id", id, ...promotion);
const DEPLOY_WEB = uploading(deployed("Production", "production", "production-1a2b3c4d", "--prod"), {
  ".well-known/apple-app-site-association": APPLE_ASSOCIATION,
  ".well-known/assetlinks.json": ASSET_LINKS,
  "index.html": "<title>Production</title>",
  "install-links.json": INSTALL_LINKS,
});
const updated = (platform: string, channel: string, easEnvironment: string, label: string) =>
  ran(
    [
      "eas",
      "update",
      "--platform",
      platform,
      "--channel",
      channel,
      "--environment",
      easEnvironment,
      "--message",
      MESSAGE,
      "--input-dir",
      "dist/eas-update",
      "--json",
      "--non-interactive",
    ],
    `{"EXPO_TOKEN":"expo-token","EXPO_PUBLIC_LABEL":"${label}"}`,
  );
const UPDATES = [updated("android", "production", "production", "Production"), updated("ios", "production", "production", "Production")];

/** The end of a production deploy: the live site must serve the certificate and links it published, and the builds must download. */
const readLiveSite = (siteUrl: string) => [
  `GET ${siteUrl}.well-known/assetlinks.json (no authorization)`,
  `GET ${siteUrl}install-links.json (no authorization)`,
  "GET https://expo.dev/artifacts/eas/new-android.apk (no authorization)",
  "GET https://expo.dev/artifacts/eas/old-ios.ipa (no authorization)",
];
const LIVE_SITE = readLiveSite("https://my-app.expo.app/");
/** Why a release fails when nothing says which certificate its APK is signed with. */
const NO_CERTIFICATE =
  "✗ The release is published, but EAS reports no signing certificate for com.example.app, so https://my-app.expo.app/.well-known/assetlinks.json can't list the one its APK is signed with, and the domain's links will not open the app\n";

/**
 * A deploy that names the Android build phones already have: an update only. The app has it running by the end of its first
 * launch, since each launch takes these tests 15 seconds.
 */
const SAME_BUILD: HookInput = {
  ...withReply(
    withCommand(PRODUCTION_DEPLOY, "build:list --platform android", printed(`[${FINISHED_ANDROID}]`)),
    "install-links.json",
    answered('{ "android": { "buildId": "new-android" } }'),
  ),
  updateRecords: [[BUILT_IN, RAN]],
};
const DNS_RECONCILE = [
  jive("domain-host.zone", "get", { id: "app.example.com" }),
  jive("domain-host.zone", "get", { id: "example.com" }),
  jive("domain-host.record-set", "get", { id: "example.com/app/cname" }),
  jive("domain-host.record-set", "get", { id: "example.com/_cf.app/txt" }),
  jive("domain-host.record-set", "create", { spec: { zone: "example.com", name: "_cf.app", type: "TXT", values: ["proof"] } }),
];
const UPDATE_CHECK = [DOWNLOAD_NEWEST, ...PREPARE_EMULATOR, ...BOOT, INSTALL_NEWEST, ...launchAndRead(0)];
const SAME_BUILD_CALLS = [
  READ_CONFIG,
  READ_LINKS,
  findBuild("android"),
  findBuild("ios"),
  IOS_SIGNING,
  ANDROID_SIGNING,
  DEPLOY_WEB,
  FIND_DOMAIN,
  REGISTER_DOMAIN,
  ...DNS_RECONCILE,
  ...UPDATES,
  ...UPDATE_CHECK,
  ...LIVE_SITE,
];
/** Every call but the emulator's own, whose place among the others isn't fixed. */
const callsInOrder = ({ calls }: HookRun) => calls.filter((call) => call !== EMULATOR);

const PREVIEW_DEPLOY: HookInput = {
  ...PRODUCTION_DEPLOY,
  environment: { ...deployJob("Preview"), JIVE_PIPELINE_CONTEXT: contextFor({ type: "PULL_REQUEST", id: "42", destinationBranch: "main" }) },
};

const WEB_ONLY: HookInput = { ...PRODUCTION_DEPLOY, files: filesOf(EXAMPLE_CONFIG) };
const DEPLOY_WEB_ONLY = uploading(deployed("Production", "production", "production-1a2b3c4d", "--prod"), { "index.html": "<title>Production</title>" });

const PREVIEW_URL = "https://my-app--pr-42-1a2b3c4d.expo.app/";
const READ_PREVIEW = `GET ${PREVIEW_URL} (no authorization)`;
/** A pull request of a web-only app that has a test of its preview beside one the audit runs. */
const TESTED_PREVIEW_DEPLOY: HookInput = {
  ...withCommand(PREVIEW_DEPLOY, "bun test", printed("(pass) signs in\n")),
  files: { ...filesOf(EXAMPLE_CONFIG), "e2e/app.e2e.ts": "", "e2e/signIn.preview.ts": "" },
  tools: [...TOOLS, "package/node_modules/.bin/playwright", "bin/bun"],
  replies: [{ matching: READ_PREVIEW, reply: { status: 200, contentType: "text/html", body: "<title>Preview</title>" } }],
};
const decodeVariables = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));
const decodeArgv = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
/** A command of `calls`, its variables read, since a command that is given a new environment gets them in no fixed order. */
const commandOf = (call: string) => {
  const end = call.indexOf("] {") + 1;
  return { argv: decodeArgv(call.slice(0, end)), variables: decodeVariables(call.slice(end)) };
};

describe("deploy", () => {
  test.concurrent(
    "proves a new Android build, uploads the web app with its files, registers the domain, updates, then checks the update and the live site",
    () =>
      withHookRun(PRODUCTION_DEPLOY, (run) => {
        expect(run.calls.filter((call) => call === EMULATOR)).toEqual([EMULATOR]);
        expect(callsInOrder(run)).toEqual([
          READ_CONFIG,
          READ_LINKS,
          findBuild("android"),
          START_BUILD,
          VIEW_BUILD,
          ...DOWNLOADS,
          ...READ_APK,
          ...PREPARE_EMULATOR,
          ...BOOT,
          ...UPGRADE,
          findBuild("ios"),
          IOS_SIGNING,
          ANDROID_SIGNING,
          DEPLOY_WEB,
          FIND_DOMAIN,
          REGISTER_DOMAIN,
          ...DNS_RECONCILE,
          ...UPDATES,
          DOWNLOAD_NEWEST,
          INSTALL_NEWEST,
          ...launchAndRead(0),
          ...launchAndRead(1),
          ...LIVE_SITE,
        ]);
        expect(run.stdout).toBe("");
        expect(run.stderr).toBe(
          lines(
            "android: no build runs runtime 1.0.0, so started build new-android",
            "android: waiting for build new-android to finish, so the install link names a binary that exists",
            "android: proving build new-android (runtime 1.0.0) upgrades build old-android, which install-links.json names today",
            "android: downloaded build old-android's APK (0 MB) in <n> s",
            "android: downloaded build new-android's APK (0 MB) in <n> s",
            "android: installed the emulator in <n> s",
            "android: booted the emulator in <n> s",
            "android: build old-android launched and is running",
            "android: build new-android launched and is running",
            "android: build new-android upgrades build old-android, keeps its data and runs runtime 1.0.0; the check took <n> s",
            "ios: build old-ios (FINISHED) already runs runtime 1.0.0",
            "Wrote dist/web/Production/install-links.json",
            "Wrote dist/web/Production/.well-known/apple-app-site-association",
            "Wrote dist/web/Production/.well-known/assetlinks.json",
            "Deploying the Production web app as production-1a2b3c4d, served at https://app.example.com/",
            "Deployed deployed; Production is live at https://my-app.expo.app/",
            "DNS CNAME app.example.com -> my-app.expo.app is already configured in zone example.com (example.com/app/cname)",
            "Creating DNS TXT _cf.app.example.com -> proof (example.com/_cf.app/txt)",
            "DNS TXT _cf.app.example.com -> proof is configured (example.com/_cf.app/txt)",
            "Custom domain app.example.com: registered on the EAS project by this deploy.",
            "  Status: setup PENDING, ownership verification PENDING, SSL certificate not reported.",
            "  DNS records EAS checks (1 of 2 not verified by EAS yet; reconciled through domain-host):",
            "    [found  ] CNAME app.example.com -> my-app.expo.app  (routing)",
            "    [missing] TXT   _cf.app.example.com -> proof  (ownership verification)",
            "  EAS reports: waiting for DNS",
            "  https://app.example.com/ serves production once every record is found and the status is ACTIVE; the next deploy checks again.",
            `android: published an update to channel production: update ${ANDROID_UPDATE}, group group-android, runtime version 1.0.0, message "${MESSAGE}"`,
            `ios: published an update to channel production: update update-ios, group group-ios, runtime version 1.0.0, message "${MESSAGE}"`,
            "ios: not checked that an installed app takes this update: that needs an iOS simulator, and a deploy runs only an Android emulator",
            `android: checking that build new-android, which people install, takes update ${ANDROID_UPDATE}`,
            "android: downloaded build new-android's APK (0 MB) in <n> s",
            "android: build new-android launched and is running",
            `android: launch 1 of at most 5 did not run the update yet; the app holds the code its APK was built with (ran in 1 launch); update ${ANDROID_UPDATE} (no launch of it recorded)`,
            "android: build new-android launched and is running",
            `android: build new-android runs update ${ANDROID_UPDATE}; the check took <n> s`,
            "EAS does not serve https://app.example.com/ yet, so this release is checked at https://my-app.expo.app/ instead",
            "Reading https://my-app.expo.app/ to check that it serves this release",
            "https://my-app.expo.app/ serves this release: .well-known/assetlinks.json lists the certificate of com.example.app; install-links.json links to android build new-android, which downloads; install-links.json links to ios build old-ios, which downloads",
          ),
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "ships an update only, and checks that the build phones already have takes it",
    () =>
      withHookRun(SAME_BUILD, (run) => {
        expect(run.calls.filter((call) => call === EMULATOR)).toEqual([EMULATOR]);
        expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "fails when the update crashes in the build phones have, saying it is published, once the live site is checked too",
    () =>
      withHookRun({ ...SAME_BUILD, updateRecords: [[BUILT_IN, { ...DOWNLOADED, failedLaunches: 1 }]] }, (run) => {
        expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS);
        expect(run.stderr).toContain("https://my-app.expo.app/ serves this release: ");
        expect(run.stderr).toEndWith(
          `✗ The release is published, but Android build new-android (runtime 1.0.0), which people install, was not seen running its update ${ANDROID_UPDATE}: it crashed before its first screen, and expo-updates never launches such an update again. The app holds the code its APK was built with (ran in 1 launch); update ${ANDROID_UPDATE} (crashed in 1 launch)\n`,
        );
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "says that an environment other than production publishes its updates unchecked, and starts no emulator",
    () =>
      withHookRun({ ...SAME_BUILD, environment: deployJob("Staging") }, (run) => {
        expect(run.calls.slice(-2)).toEqual([updated("android", "staging", "preview", "Staging"), updated("ios", "staging", "preview", "Staging")]);
        expect(run.calls).not.toContain(EMULATOR);
        expect(run.stderr).toEndWith("Staging: not checked that installed apps take these updates, which a deploy checks for production only\n");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "checks a registered domain again instead of registering it twice",
    () =>
      withHookRun(withReply(SAME_BUILD, "JiveAppExpoFindCustomDomain", FOUND_DOMAIN("app.example.com")), (run) => {
        expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS.map((call) => (call === REGISTER_DOMAIN ? REFRESH_DOMAIN : call)));
        expect(run.stderr).toContain("Custom domain app.example.com: already registered; EAS checked its DNS and certificate again.\n");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "checks the live site at the domain once EAS serves it, even while EAS reports one of its DNS records missing",
    () =>
      withHookRun(
        withReply(
          withReply(SAME_BUILD, "JiveAppExpoFindCustomDomain", FOUND_DOMAIN("app.example.com")),
          "JiveAppExpoRefreshCustomDomain",
          REFRESHED_DOMAIN("ACTIVE"),
        ),
        (run) => {
          const atDomain = readLiveSite("https://app.example.com/");
          expect(run.calls.slice(-atDomain.length)).toEqual(atDomain);
          expect(run.stderr).toContain("[missing] TXT   _cf.app.example.com -> proof  (ownership verification)\n");
          expect(run.stderr).toContain("Reading https://app.example.com/ to check that it serves this release\n");
          expect(run.stderr).not.toContain("EAS does not serve");
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "removes another registered domain before registering the app's",
    () =>
      withHookRun(withReply(SAME_BUILD, "JiveAppExpoFindCustomDomain", FOUND_DOMAIN("old.example.com")), (run) => {
        expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS.flatMap((call) => (call === REGISTER_DOMAIN ? [DELETE_DOMAIN, REGISTER_DOMAIN] : [call])));
        expect(run.stderr).toContain("registered by this deploy, replacing old.example.com (EAS allows one custom domain per project)");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "reconciles custom-domain DNS idempotently when all record sets already match, refuses differing values, and walks suffixes under least-privilege zone grants",
    async () => {
      await withHookRun(
        withCommand(
          withCommand(
            SAME_BUILD,
            'domain-host.zone get --input @<temporary>/input.json input {"id":"app.example.com"}',
            failing('repository:1 has no grant of "read" on the zone "app.example.com"\n'),
          ),
          'domain-host.record-set get --input @<temporary>/input.json input {"id":"example.com/_cf.app/txt"}',
          printed(
            '{"status":"found","resource":{"id":"example.com/_cf.app/txt","zone":"example.com","name":"_cf.app","type":"TXT","values":["proof"],"ttlSeconds":null}}\n',
          ),
        ),
        (run) => {
          const createTxt = jive("domain-host.record-set", "create", { spec: { zone: "example.com", name: "_cf.app", type: "TXT", values: ["proof"] } });
          expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS.filter((call) => call !== createTxt));
          expect(run.stderr).toContain("DNS CNAME app.example.com -> my-app.expo.app is already configured in zone example.com (example.com/app/cname)");
          expect(run.stderr).toContain("DNS TXT _cf.app.example.com -> proof is already configured in zone example.com (example.com/_cf.app/txt)");
          expect(run.exitCode).toBe(0);
        },
      );

      await withHookRun(
        withCommand(
          SAME_BUILD,
          'domain-host.record-set get --input @<temporary>/input.json input {"id":"example.com/app/cname"}',
          printed(
            '{"status":"found","resource":{"id":"example.com/app/cname","zone":"example.com","name":"app","type":"CNAME","values":["old.expo.app"],"ttlSeconds":null}}\n',
          ),
        ),
        (run) => {
          expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS.slice(0, 12));
          expect(run.stderr).toContain('DNS record set "example.com/app/cname" has different values. Release it through the product that owns it');
          expect(run.stderr).not.toContain("is configured (example.com/app/cname)");
          expect(run.exitCode).not.toBe(0);
        },
      );
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "writes no install links and reads none for store builds",
    () =>
      withHookRun(
        { ...SAME_BUILD, files: filesOf({ ...NATIVE_APP, domain: Option.none(), native: { platforms: ["android"], distribution: "store" } }) },
        (run) => {
          expect(run.calls).toEqual([READ_CONFIG, findBuild("android"), DEPLOY_WEB_ONLY, updated("android", "production", "production", "Production")]);
          expect(run.stderr).toEndWith(
            "android: not checked that an installed app takes this update: a store build is an app bundle, which an emulator can't install\n",
          );
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "leaves out the association files of apps EAS holds no signing identity for, says so, and fails once all is published",
    () =>
      withHookRun(
        withReply(
          withReply(SAME_BUILD, "JiveAppExpoIosSigning", answered('{ "data": { "app": { "byId": { "iosAppCredentials": [] } } } }')),
          "JiveAppExpoAndroidSigning",
          answered('{ "data": { "app": { "byId": { "androidAppCredentials": [] } } } }'),
        ),
        (run) => {
          expect(Object.keys(run.files)).toEqual([
            "dist/web/Preview/index.html",
            "dist/web/Production/index.html",
            "dist/web/Production/install-links.json",
            "dist/web/Staging/index.html",
            "package.json",
          ]);
          expect(run.stderr).toContain("ios: EAS holds no credentials for com.example.app yet, so this export has no .well-known/apple-app-site-association");
          expect(run.stderr).toContain("android: EAS holds no keystore for com.example.app yet, so this export has no .well-known/assetlinks.json");
          expect(callsInOrder(run).slice(-(UPDATES.length + UPDATE_CHECK.length))).toEqual([...UPDATES, ...UPDATE_CHECK]);
          expect(run.stderr).toEndWith(NO_CERTIFICATE);
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent.each([
    {
      name: "a keystore without a fingerprint",
      keystores: '{ "androidKeystore": { "sha256CertificateFingerprint": null } }',
      written: false,
      exitCode: 1,
      log: "android: EAS holds a keystore for com.example.app but reports no SHA-256 fingerprint for it, so this export has no .well-known/assetlinks.json and App Links will not open an app signed with that keystore\n",
    },
    {
      name: "a keystore without a fingerprint beside one with",
      keystores: `{ "androidKeystore": { "sha256CertificateFingerprint": null } }, { "androidKeystore": { "sha256CertificateFingerprint": "${FINGERPRINT}" } }`,
      written: true,
      exitCode: 0,
      log: "android: EAS holds a keystore for com.example.app but reports no SHA-256 fingerprint for it, so .well-known/assetlinks.json leaves it out and App Links will not open an app signed with that keystore\n",
    },
  ])(
    "tells $name from no keystore",
    ({ keystores, written, exitCode, log }) =>
      withHookRun(
        withReply(
          SAME_BUILD,
          "JiveAppExpoAndroidSigning",
          answered(`{ "data": { "app": { "byId": { "androidAppCredentials": [{ "androidAppBuildCredentialsList": [${keystores}] }] } } } }`),
        ),
        (run) => {
          expect(Record.has(run.files, "dist/web/Production/.well-known/assetlinks.json")).toBe(written);
          expect(run.stderr).toContain(log);
          expect(run.stderr).not.toContain("EAS holds no keystore");
          expect(run.stderr.includes(NO_CERTIFICATE)).toBe(!written);
          expect(run.exitCode).toBe(exitCode);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "tells iOS credentials that name no team from no credentials",
    () =>
      withHookRun(
        withReply(
          SAME_BUILD,
          "JiveAppExpoIosSigning",
          answered(
            '{ "data": { "app": { "byId": { "iosAppCredentials": [{ "appleTeam": null, "appleAppIdentifier": { "bundleIdentifier": "com.example.app", "appleTeam": null } }] } } } }',
          ),
        ),
        (run) => {
          expect(Record.has(run.files, "dist/web/Production/.well-known/apple-app-site-association")).toBe(false);
          expect(run.stderr).toContain(
            "ios: EAS holds credentials for com.example.app but reports no Apple team for them, so this export has no .well-known/apple-app-site-association and universal links will not open the app until a deploy after EAS reports one\n",
          );
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a site that serves no install-links.json has nothing to prove",
    () =>
      withHookRun(withReply(SAME_BUILD, "install-links.json", { status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html>" }), (run) => {
        expect(callsInOrder(run)).toEqual(SAME_BUILD_CALLS);
        expect(run.stderr).toContain(
          "https://my-app.expo.app/install-links.json answered text/html; charset=utf-8, not JSON, so this deployment serves no install-links.json yet\n",
        );
        expect(run.stderr).toContain("android: install-links.json names no Android build yet, so build new-android has nothing to upgrade\n");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "an aliased environment of a web-only app is one upload",
    () =>
      withHookRun({ ...WEB_ONLY, environment: deployJob("Staging") }, (run) => {
        expect(run.calls).toEqual([
          uploading(deployed("Staging", "preview", "alias-staging-1a2b3c4d", "--alias", "staging"), { "index.html": "<title>Staging</title>" }),
        ]);
        expect(run.stderr).toBe(
          lines(
            "Deploying the Staging web app as alias-staging-1a2b3c4d, served at https://my-app--staging.expo.app/",
            "Deployed deployed; Staging is live at https://my-app--staging.expo.app/",
          ),
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a pull request uploads the web app under its own id, with no build, update or domain",
    () =>
      withHookRun(PREVIEW_DEPLOY, (run) => {
        expect(run.calls).toEqual([
          READ_CONFIG,
          IOS_SIGNING,
          ANDROID_SIGNING,
          uploading(deployed("Preview", "preview", "pr-42-1a2b3c4d"), {
            ".well-known/apple-app-site-association": APPLE_ASSOCIATION,
            ".well-known/assetlinks.json": ASSET_LINKS,
            "index.html": "<title>Preview</title>",
          }),
        ]);
        expect(run.stderr).toEndWith(
          "Previews deploy the web app only; native apps update from branch deploys\nNothing to run against the preview: the app has no e2e/**/*.preview.ts file\n",
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a pull request's preview is tested by the app once it answers, by commands that get no credential of the deploy's",
    () =>
      withHookRun(TESTED_PREVIEW_DEPLOY, (run) => {
        expect(run.calls.slice(0, 2)).toEqual([
          uploading(deployed("Preview", "preview", "pr-42-1a2b3c4d"), { "index.html": "<title>Preview</title>" }),
          READ_PREVIEW,
        ]);
        // All that the fakes report of their environment, which would include EXPO_TOKEN.
        const variables = { PLAYWRIGHT_BROWSERS_PATH: "<package>/.e2e/browsers", JIVE_PREVIEW_URL: PREVIEW_URL };
        expect(run.calls.slice(2).map(commandOf)).toEqual([
          { argv: ["playwright", "install", "--only-shell", "chromium"], variables },
          { argv: ["bun", "test", "./e2e/signIn.preview.ts"], variables },
        ]);
        expect(run.stderr).toContain(`${PREVIEW_URL} answers after <n> s; running against it:\n  e2e/signIn.preview.ts\n(pass) signs in\n`);
        expect(run.stderr).toEndWith("No test of the preview failed; reaching it, installing the browser and running them took <n> s\n");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a pull request whose preview fails the app's test fails, with what the test printed, and the test isn't run again",
    () =>
      withHookRun(withCommand(TESTED_PREVIEW_DEPLOY, "bun test", { exitCode: 1, stdout: "", stderr: "(fail) signs in\n" }), (run) => {
        expect(run.calls.slice(2).map((call) => commandOf(call).argv.slice(0, 2))).toEqual([
          ["playwright", "install"],
          ["bun", "test"],
        ]);
        expect(run.stderr).toEndWith(
          `(fail) signs in\n✗ The preview is deployed at ${PREVIEW_URL}, but the app's test of it failed: bun test ./e2e/signIn.preview.ts exited with code 1\n`,
        );
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a named environment never runs the tests of a preview",
    () =>
      withHookRun({ ...TESTED_PREVIEW_DEPLOY, environment: deployJob("Production") }, (run) => {
        expect(run.calls).toEqual([DEPLOY_WEB_ONLY]);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a rerun of a commit promotes the deployment it made the first time",
    () =>
      withHookRun(
        withCommand(
          withCommand(WEB_ONLY, "eas deploy ", failing('Your app already has a hosting deployment with the "production-1a2b3c4d" deployment identifier.')),
          "eas deploy:alias",
          printed(
            '{ "identifier": "production-1a2b3c4d", "url": "https://my-app--production-1a2b3c4d.expo.app", "production": { "url": "https://my-app.expo.app" } }',
          ),
        ),
        (run) => {
          expect(run.calls).toEqual([DEPLOY_WEB_ONLY, eas("deploy:alias", "--id", "production-1a2b3c4d", "--prod")]);
          expect(run.stderr).toContain("Deployment production-1a2b3c4d already exists; promoting it again\n");
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );
});

/** Each step of a deploy failing: what had run by then, and the reason the hook ends with. */
const failures: ReadonlyArray<{ readonly name: string; readonly input: HookInput; readonly calls: ReadonlyArray<string>; readonly problem: string }> = [
  {
    name: "the environment is not one the app deploys",
    input: { ...PRODUCTION_DEPLOY, environment: deployJob("Elsewhere") },
    calls: [],
    problem: '"Elsewhere" is not an environment this package deploys',
  },
  {
    name: "the app has no preview and a pull request deploys one",
    input: {
      ...PREVIEW_DEPLOY,
      files: { "package.json": manifestOf({ ...NATIVE_APP, preview: Option.none() }).replace('"previews":true', '"previews":false') },
    },
    calls: [],
    problem: '"Preview" is not an environment this package deploys',
  },
  ...[without(WEB_ONLY, "EXPO_TOKEN"), { ...WEB_ONLY, environment: { ...WEB_ONLY.environment, EXPO_TOKEN: "" } }].map((input) => ({
    name: `the job's Expo token is ${Record.has(input.environment, "EXPO_TOKEN") ? "empty" : "not set"}`,
    input,
    calls: [],
    problem:
      "EXPO_TOKEN is not set. EAS authenticates CI with an access token (https://docs.expo.dev/accounts/programmatic-access/); add it to the repository's secrets",
  })),
  {
    name: "Expo CLI is not installed",
    input: { ...PRODUCTION_DEPLOY, tools: TOOLS.filter((tool) => !tool.endsWith("/expo")) },
    calls: [],
    problem: '<package>/node_modules/.bin/expo does not exist; the app must depend on "expo" and have its dependencies installed',
  },
  {
    name: "EAS CLI is not installed",
    input: { ...WEB_ONLY, tools: TOOLS.filter((tool) => !tool.endsWith("/eas")) },
    calls: [],
    problem: '<package>/node_modules/.bin/eas does not exist; the app must depend on "eas-cli" and have its dependencies installed',
  },
  {
    name: "Expo CLI cannot read the app's config",
    input: withCommand(PRODUCTION_DEPLOY, "expo config", { exitCode: 2, stdout: "partial", stderr: "app.json is broken" }),
    calls: [READ_CONFIG],
    problem: "<package>/node_modules/.bin/expo config --json --type public exited with code 2:\npartial\napp.json is broken",
  },
  {
    name: "Expo CLI prints something that is not JSON",
    input: withCommand(PRODUCTION_DEPLOY, "expo config", printed("Starting…")),
    calls: [READ_CONFIG],
    problem: 'expo config printed something other than JSON: JSON Parse error: Unexpected identifier "Starting"',
  },
  {
    name: "Expo CLI prints null",
    input: withCommand(PRODUCTION_DEPLOY, "expo config", printed("null")),
    calls: [READ_CONFIG],
    problem: "The app's Expo config is not usable:\nExpected object",
  },
  {
    name: "the app's Expo config sets a field to null",
    input: withCommand(PRODUCTION_DEPLOY, "expo config", printed('{ "slug": "my-app", "version": "1.0.0", "owner": null }')),
    calls: [READ_CONFIG],
    problem: 'The app\'s Expo config is not usable:\nExpected string\n  at ["owner"]',
  },
  {
    name: "the runtime version follows a policy only a build resolves",
    input: withCommand(PRODUCTION_DEPLOY, "expo config", printed(JSON.stringify({ ...EXPO_CONFIG, runtimeVersion: { policy: "fingerprint" } }))),
    calls: [READ_CONFIG],
    problem:
      'expo.runtimeVersion\'s "fingerprint" policy is not supported; use "appVersion" or a literal version, which this abstract can resolve without building',
  },
  ...[
    { field: "runtimeVersion", name: "expo.runtimeVersion" },
    { field: "owner", name: "expo.owner" },
  ].map(({ field, name }) => ({
    name: `${name} is not set`,
    input: withCommand(PRODUCTION_DEPLOY, "expo config", printed(JSON.stringify(Record.remove(EXPO_CONFIG, field)))),
    calls: [READ_CONFIG],
    problem: `${name} is not set; build should have stopped on this`,
  })),
  {
    name: "expo.android.package is not set when a build must be proven",
    input: withCommand(PRODUCTION_DEPLOY, "expo config", printed(JSON.stringify(Record.remove(EXPO_CONFIG, "android")))),
    calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD, VIEW_BUILD],
    problem: "expo.android.package is not set; build should have stopped on this",
  },
  {
    name: "the EAS project is not set when the association files need it",
    input: withCommand(SAME_BUILD, "expo config", printed(JSON.stringify({ ...EXPO_CONFIG, extra: {} }))),
    calls: SAME_BUILD_CALLS.slice(0, 4),
    problem: "expo.extra.eas.projectId is not set; build should have stopped on this",
  },
  {
    name: "the site cannot answer for its install links",
    input: withReply(SAME_BUILD, "install-links.json", { status: 503, contentType: "text/html", body: "Unavailable" }),
    calls: SAME_BUILD_CALLS.slice(0, 2),
    problem: "https://my-app.expo.app/install-links.json answered HTTP 503: Unavailable",
  },
  {
    name: "the site serves broken install links",
    input: withReply(SAME_BUILD, "install-links.json", answered('{ "android": ')),
    calls: SAME_BUILD_CALLS.slice(0, 2),
    problem: "https://my-app.expo.app/install-links.json is not an install-links.json: it is not JSON",
  },
  {
    name: "the site serves null as its install links",
    input: withReply(SAME_BUILD, "install-links.json", answered("null")),
    calls: SAME_BUILD_CALLS.slice(0, 2),
    problem: "https://my-app.expo.app/install-links.json is not an install-links.json: Expected object",
  },
  {
    name: "EAS refuses to list builds",
    input: withCommand(SAME_BUILD, "build:list", failing("Entity not authorized\n")),
    calls: SAME_BUILD_CALLS.slice(0, 3),
    problem:
      "eas build:list --platform android --build-profile production --runtime-version 1.0.0 --limit 10 --json --non-interactive exited with code 1:\nEntity not authorized",
  },
  {
    name: "EAS lists builds as something that is not JSON",
    input: withCommand(SAME_BUILD, "build:list", printed("No builds\n")),
    calls: SAME_BUILD_CALLS.slice(0, 3),
    problem: 'eas build:list printed something other than JSON: JSON Parse error: Unexpected identifier "No"\nNo builds',
  },
  {
    name: "EAS lists builds as null",
    input: withCommand(SAME_BUILD, "build:list", printed("null")),
    calls: SAME_BUILD_CALLS.slice(0, 3),
    problem: "eas build:list printed JSON of an unexpected shape:\nExpected array",
  },
  {
    name: "EAS lists a build whose artifacts are not an object",
    input: withCommand(SAME_BUILD, "build:list", printed('[{ "id": "b", "status": "FINISHED", "artifacts": "none" }]')),
    calls: SAME_BUILD_CALLS.slice(0, 3),
    problem: 'eas build:list printed JSON of an unexpected shape:\nExpected object | null\n  at [0]["artifacts"]',
  },
  ...[
    '{ "id": "new-android", "status": "FINISHED", "artifacts": null }',
    '{ "id": "new-android", "status": "FINISHED", "artifacts": { "buildUrl": null } }',
    '{ "id": "new-android", "status": "FINISHED" }',
  ].map((build) => ({
    name: `the finished build has no download link: ${build}`,
    input: withCommand(SAME_BUILD, "build:list", printed(`[${build}]`)),
    calls: SAME_BUILD_CALLS.slice(0, 3),
    problem: "EAS reports build new-android finished without a download link",
  })),
  {
    name: "EAS starts no build",
    input: withCommand(PRODUCTION_DEPLOY, "eas build --platform", printed("[]")),
    calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD],
    problem: "eas build reported no build",
  },
  {
    name: "the build fails",
    input: withCommand(PRODUCTION_DEPLOY, "eas build:view", printed(buildText("new-android", "ERRORED", {}))),
    calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD, VIEW_BUILD],
    problem: "build new-android ended ERRORED; see its page on expo.dev",
  },
  ...[without(PRODUCTION_DEPLOY, "ANDROID_HOME"), { ...PRODUCTION_DEPLOY, environment: { ...PRODUCTION_DEPLOY.environment, ANDROID_HOME: "" } }].map(
    (input) => ({
      name: `ANDROID_HOME is ${Record.has(input.environment, "ANDROID_HOME") ? "empty" : "not set"}`,
      input,
      calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD, VIEW_BUILD, ...DOWNLOADS],
      problem: "ANDROID_HOME is not set, so there is no Android SDK to run the deploy's emulator checks with; GitHub's ubuntu runners set it",
    }),
  ),
  {
    name: "the APK phones have can no longer be downloaded",
    input: withReply(PRODUCTION_DEPLOY, "old-android.apk", { status: 404, contentType: "text/plain", body: "expired" }),
    calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD, VIEW_BUILD, ...DOWNLOADS.slice(0, 1)],
    problem: "Cannot download build old-android's APK from https://expo.dev/artifacts/eas/old-android.apk: HTTP 404",
  },
  {
    name: "the new APK runs another runtime",
    input: withCommand(PRODUCTION_DEPLOY, "aapt2 dump resources", printed('    resource 0x7f0f0062 string/expo_runtime_version\n      () "0.9.0"\n')),
    calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD, VIEW_BUILD, ...DOWNLOADS, ...READ_APK],
    problem: "the new APK carries runtime 0.9.0, not 1.0.0",
  },
  {
    name: "the runner has no passwordless sudo",
    input: withCommand(PRODUCTION_DEPLOY, "sudo", failing("sudo: a password is required\n")),
    calls: [READ_CONFIG, READ_LINKS, findBuild("android"), START_BUILD, VIEW_BUILD, ...DOWNLOADS, ...READ_APK, ...PREPARE_EMULATOR.slice(0, 3)],
    problem: `The emulator needs KVM, opened with passwordless sudo as on GitHub's Linux runners; this runner refused: sudo -n sh -c echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' > /etc/udev/rules.d/99-jive-deploy-check-kvm.rules && udevadm control --reload-rules && udevadm trigger --name-match=kvm exited with code 1`,
  },
  {
    name: "Expo refuses to read the signing credentials",
    input: withReply(SAME_BUILD, "JiveAppExpoIosSigning", {
      status: 403,
      contentType: "application/json",
      body: '{ "data": null, "errors": [{ "message": "Not allowed", "extensions": null }, { "message": "Ask the owner" }] }',
    }),
    calls: SAME_BUILD_CALLS.slice(0, 5),
    problem: "Cannot read the iOS signing credentials of com.example.app: Expo's API refused JiveAppExpoIosSigning: Not allowed; Ask the owner",
  },
  {
    name: "Expo's API answers something that is not JSON",
    input: withReply(SAME_BUILD, "JiveAppExpoIosSigning", { status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" }),
    calls: SAME_BUILD_CALLS.slice(0, 5),
    problem:
      "Cannot read the iOS signing credentials of com.example.app: JiveAppExpoIosSigning against Expo's API failed: HTTP 502 with a body that is not JSON",
  },
  {
    name: "Expo's API answers null",
    input: withReply(SAME_BUILD, "JiveAppExpoIosSigning", answered("null")),
    calls: SAME_BUILD_CALLS.slice(0, 5),
    problem:
      "Cannot read the iOS signing credentials of com.example.app: JiveAppExpoIosSigning against Expo's API failed: HTTP 200 with a body that is not a GraphQL response:\nExpected object",
  },
  {
    name: "Expo's API answers neither data nor errors",
    input: withReply(SAME_BUILD, "JiveAppExpoIosSigning", answered('{ "data": null, "errors": [] }')),
    calls: SAME_BUILD_CALLS.slice(0, 5),
    problem:
      "Cannot read the iOS signing credentials of com.example.app: JiveAppExpoIosSigning against Expo's API failed: HTTP 200 with neither data nor errors",
  },
  {
    name: "EAS holds a keystore whose fingerprint cannot be read",
    input: withReply(
      SAME_BUILD,
      "JiveAppExpoAndroidSigning",
      answered(
        '{ "data": { "app": { "byId": { "androidAppCredentials": [{ "androidAppBuildCredentialsList": [{ "androidKeystore": { "sha256CertificateFingerprint": "AB:CD" } }] }] } } } }',
      ),
    ),
    calls: SAME_BUILD_CALLS.slice(0, 6),
    problem: 'EAS reported "AB:CD" as a keystore\'s SHA-256 fingerprint for com.example.app, which is not 32 bytes of hex',
  },
  {
    name: "EAS refuses the web app",
    input: withCommand(SAME_BUILD, "eas deploy ", failing("Entity not authorized\n")),
    calls: SAME_BUILD_CALLS.slice(0, 7),
    problem:
      "eas deploy --export-dir dist/web/Production --dev-domain my-app --environment production --id production-1a2b3c4d --prod --json --non-interactive exited with code 1:\nEntity not authorized",
  },
  {
    name: "EAS does not report where production is served",
    input: withCommand(SAME_BUILD, "eas deploy ", printed('{ "identifier": "d", "url": "https://my-app--d.expo.app", "aliases": [] }')),
    calls: SAME_BUILD_CALLS.slice(0, 7),
    problem:
      'EAS did not report the URL for its Production promotion:\n{"identifier":"d","url":"https://my-app--d.expo.app","aliases":{"_id":"Option","_tag":"Some","value":[]},"production":{"_id":"Option","_tag":"None"}}',
  },
  {
    name: "EAS serves the web app somewhere deploy:plan did not announce",
    input: withCommand(
      SAME_BUILD,
      "eas deploy ",
      printed('{ "identifier": "d", "url": "https://my-app--d.expo.app", "production": { "url": "https://other.expo.app" } }'),
    ),
    calls: SAME_BUILD_CALLS.slice(0, 7),
    problem: "EAS served deployment d at https://other.expo.app, but deploy:plan announced https://my-app.expo.app/",
  },
  {
    name: "Expo refuses to read the domain",
    input: withReply(SAME_BUILD, "JiveAppExpoFindCustomDomain", answered('{ "errors": [{ "message": "Not allowed" }] }')),
    calls: SAME_BUILD_CALLS.slice(0, 8),
    problem: `Cannot read the custom domain of EAS project ${PROJECT_ID}. Expo's API refused JiveAppExpoFindCustomDomain: Not allowed`,
  },
  {
    name: "Expo refuses to register the domain",
    input: withReply(SAME_BUILD, "JiveAppExpoRegisterCustomDomain", answered('{ "errors": [{ "message": "Upgrade your plan" }] }')),
    calls: SAME_BUILD_CALLS.slice(0, 9),
    problem: `EAS refused to register app.example.com as the custom domain of project ${PROJECT_ID}: Upgrade your plan. Custom domains need a paid EAS plan on the account that owns the project (https://expo.dev/pricing), and the EXPO_TOKEN's role must be allowed to change the project's hosting settings.`,
  },
  {
    name: "domain-host refuses to read a DNS record set",
    input: withCommand(
      SAME_BUILD,
      'domain-host.record-set get --input @<temporary>/input.json input {"id":"example.com/app/cname"}',
      failing('repository:1 has no grant of "read" on the recordSet "example.com/app/cname"\n'),
    ),
    calls: SAME_BUILD_CALLS.slice(0, 12),
    problem:
      'Cannot read DNS record set "example.com/app/cname" in example\'s domain-host (domain-host.record-set get requires the "read" permission on "example.com/app/cname"): jive org example on domain-host.record-set get exited with code 1: repository:1 has no grant of "read" on the recordSet "example.com/app/cname"',
  },
  {
    name: "domain-host refuses to create a missing DNS record set",
    input: withCommand(
      SAME_BUILD,
      "domain-host.record-set create",
      failing('repository:1 has no grant of "write" on the recordSet "example.com/_cf.app/txt"\n'),
    ),
    calls: SAME_BUILD_CALLS.slice(0, 14),
    problem:
      'Cannot create DNS TXT record set "example.com/_cf.app/txt" -> [proof] (domain-host.record-set create requires the "write" permission on "example.com/_cf.app/txt"): jive org example on domain-host.record-set create exited with code 1: repository:1 has no grant of "write" on the recordSet "example.com/_cf.app/txt"',
  },
  {
    name: "domain-host rejects a conflicting CNAME record set",
    input: withCommand(
      withCommand(
        SAME_BUILD,
        'domain-host.record-set get --input @<temporary>/input.json input {"id":"example.com/app/cname"}',
        printed('{"status":"missing"}\n'),
      ),
      "domain-host.record-set create",
      failing('cannot set CNAME record set for "app.example.com": conflicting A record already exists at "app.example.com"\n'),
    ),
    calls: [
      ...SAME_BUILD_CALLS.slice(0, 13),
      jive("domain-host.record-set", "create", { spec: { zone: "example.com", name: "app", type: "CNAME", values: ["my-app.expo.app"] } }),
    ],
    problem:
      'Cannot create DNS CNAME record set "example.com/app/cname" -> [my-app.expo.app] (domain-host.record-set create requires the "write" permission on "example.com/app/cname"): jive org example on domain-host.record-set create exited with code 1: cannot set CNAME record set for "app.example.com": conflicting A record already exists at "app.example.com"',
  },
  {
    name: "EAS refuses the first platform's update",
    input: withCommand(SAME_BUILD, "eas update", failing("No channel\n")),
    calls: SAME_BUILD_CALLS.slice(0, 15),
    problem: `eas update --platform android --channel production --environment production --message ${MESSAGE} --input-dir dist/eas-update --json --non-interactive exited with code 1:\nNo channel`,
  },
];

describe("deploy stops, saying why, when", () => {
  test.concurrent.each([...failures])(
    "$name",
    ({ input, calls, problem }) =>
      withHookRun(input, (run) => {
        expect(run.calls).toEqual([...calls]);
        expect(run.stdout).toBe("");
        expect(run.stderr.slice(run.stderr.lastIndexOf("✗ "))).toBe(`✗ ${problem}\n`);
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "the emulator exits before it boots",
    () =>
      withHookRun(
        { ...withCommand(withCommand(PRODUCTION_DEPLOY, "getprop", printed("\n")), "emulator -avd", failing("Unknown AVD name\n")), keepsRunning: [] },
        (run) => {
          expect(run.calls).toContain(EMULATOR);
          expect(run.calls).not.toContain(adb("root"));
          expect(run.stderr).toContain("Unknown AVD name\n");
          expect(run.stderr).toEndWith("✗ the emulator exited with code 1 before it finished booting; its output above says why\n");
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );
});

const BUILD: HookInput = { ...PRODUCTION_DEPLOY, hook: "build", environment: {}, files: { "package.json": manifestOf(NATIVE_APP) } };
const NO_TOKEN = "{}";
const exported = (environment: string) =>
  ran(["expo", "export", "--platform", "web", "--output-dir", `dist/web/${environment}`], `{"EXPO_PUBLIC_LABEL":"${environment}"}`);
const BUILD_CALLS = [ran(["expo", "config", "--json", "--type", "public"], NO_TOKEN), exported("Staging"), exported("Production"), exported("Preview")];

const EAS_JSON = `{
  "cli": {
    "version": ">= 25.3.0",
    "appVersionSource": "remote"
  },
  "build": {
    "staging": {
      "channel": "staging",
      "distribution": "internal",
      "environment": "preview",
      "env": {
        "EXPO_PUBLIC_LABEL": "Staging"
      },
      "autoIncrement": true,
      "android": {
        "buildType": "apk"
      }
    },
    "production": {
      "channel": "production",
      "distribution": "internal",
      "environment": "production",
      "env": {
        "EXPO_PUBLIC_LABEL": "Production"
      },
      "autoIncrement": true,
      "android": {
        "buildType": "apk"
      }
    }
  }
}
`;
const APP_CONFIG = `// @generated by jive-abstract-app-expo from jive["app-expo"] in package.json, on every build.
// Expo reads it over app.json. Keep it out of .gitignore, since EAS Build uploads only files git does not
// ignore, and out of commits, since the next build rewrites it.

const domain = \`app.example.com\`;

/** @type {Record<string, Record<string, ReadonlyArray<unknown>>>} */
const additions = {
  ios: { associatedDomains: [\`applinks:\${domain}\`] },
  android: {
    intentFilters: [{ action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: domain }], category: ["BROWSABLE", "DEFAULT"] }],
  },
};

/**
 * A section of the app's config, with no fields when the config lacks it.
 * @param {unknown} section
 * @returns {Record<string, unknown>}
 */
const fieldsOf = (section) => (typeof section === "object" ? { ...section } : {});

/**
 * A list in the app's config, empty when the config lacks it.
 * @param {unknown} list
 * @returns {ReadonlyArray<unknown>}
 */
const itemsOf = (list) => {
  if (Array.isArray(list)) return list;
  if (list) throw new Error(\`app.json has \${JSON.stringify(list)} where Expo takes a list\`);
  return [];
};

/** @param {{ config: Record<string, unknown> }} input */
module.exports = ({ config }) => {
  const result = { ...config };
  for (const [platform, fields] of Object.entries(additions)) {
    const section = fieldsOf(result[platform]);
    for (const [field, items] of Object.entries(fields)) {
      const existing = itemsOf(section[field]);
      const present = new Set(existing.map((item) => JSON.stringify(item)));
      section[field] = [...existing, ...items.filter((item) => !present.has(JSON.stringify(item)))];
    }
    result[platform] = section;
  }
  return result;
};
`;

/** What the build writes for EXAMPLE_CONFIG, whose three environments set one EXPO_PUBLIC_ variable. */
const PROCESS_ENV = `// Written from package.json by every build of jive-abstract-app-expo: the EXPO_PUBLIC_ variables Expo inlines into the app.
declare namespace NodeJS {
  interface ProcessEnv {
    readonly EXPO_PUBLIC_LABEL: string | undefined;
  }
}
`;

describe("build", () => {
  test.concurrent(
    "writes both generated files and package.schema.json, then exports each environment with its variables, contacting nobody",
    () =>
      withHookRun(BUILD, (run) => {
        expect(run.calls).toEqual(BUILD_CALLS);
        expect(Record.remove(run.files, "package.json")).toEqual({
          "app.config.cjs": APP_CONFIG,
          "eas.json": EAS_JSON,
          [PACKAGE_SCHEMA_FILE]: renderPackageSchema(PackageJsonSchema),
          [PROCESS_ENV_DECLARATION_FILE]: PROCESS_ENV,
        });
        expect(run.stdout).toBe("");
        expect(run.stderr).toBe(
          lines(
            `Updated ${PACKAGE_SCHEMA_FILE}`,
            "Wrote app.config.cjs, which makes app.example.com the universal link and App Link domain of: android, ios",
            `Wrote ${PROCESS_ENV_DECLARATION_FILE}, which types the EXPO_PUBLIC_ variables of package.json as properties of process.env`,
            "Wrote eas.json with a build profile per environment: Staging, Production",
            "Exporting the web app for Staging into dist/web/Staging",
            "Exporting the web app for Production into dist/web/Production",
            "Exporting the web app for Preview into dist/web/Preview",
            "Build complete",
          ),
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  const CLIENT = "@example/server-client";
  const withClient = examplePlanApp({
    ...EXAMPLE_CONFIG,
    preview: Option.map(EXAMPLE_CONFIG.preview, (preview) => ({ ...preview, client: Option.some(CLIENT) })),
  });
  const PULL_REQUEST = contextFor({ type: "PULL_REQUEST", id: "42", destinationBranch: "main" });
  const TAG = previewBranchTag("main");
  const ASKED = `GET https://registry.npmjs.org/@example%2fserver-client/${TAG} (no authorization)`;
  const CLIENT_BUILD: HookInput = {
    ...BUILD,
    environment: { JIVE_PIPELINE_CONTEXT: PULL_REQUEST },
    files: {
      "package.json": packageJsonText({ ...withClient, dependencies: Option.some({ [CLIENT]: "1.3.0" }) }),
      [`node_modules/${CLIENT}/package.json`]: `{ "name": "${CLIENT}", "version": "1.3.0" }`,
    },
    replies: [{ matching: TAG, reply: { status: 404, contentType: "application/json", body: `"version not found: ${TAG}"` } }],
  };

  test.concurrent(
    "a pull request asks npm for its branch's client only once every other environment is exported, and its preview says which it got",
    () =>
      withHookRun(CLIENT_BUILD, (run) => {
        expect(run.calls).toEqual([...BUILD_CALLS.slice(0, -1), ASKED, exported("Preview")]);
        expect(Record.get(run.files, "dist/web/Preview/preview-client.json")).toEqual(
          Option.some(lines("{", '  "branch": "main",', `  "commit": "${SHA}",`, `  "client": "${CLIENT}@1.3.0",`, '  "isOfSameBranch": false', "}")),
        );
        expect(run.stderr).toContain(
          `Preview talks to the server of ${CLIENT}@1.3.0, the app's own dependency: npm has no ${CLIENT} tagged "${TAG}" for branch "main"\n`,
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops before the preview's export when npm can't say whether the branch has a client",
    () =>
      withHookRun(withReply(CLIENT_BUILD, TAG, { status: 503, contentType: "text/plain", body: "busy" }), (run) => {
        expect(run.calls).toEqual([...BUILD_CALLS.slice(0, -1), ASKED]);
        expect(run.stderr).toContain("✗ Cannot tell whether npm has a preview for this branch: ");
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  const others: ReadonlyArray<{ readonly name: string; readonly environment: HookInput["environment"] }> = [
    { name: "a push to main", environment: { JIVE_PIPELINE_CONTEXT: contextFor({ type: "COMMIT" }) } },
    { name: "a build by hand", environment: {} },
  ];
  for (const { name, environment } of others) {
    test.concurrent(
      `${name} exports every environment with what is installed, asking npm nothing`,
      () =>
        withHookRun({ ...CLIENT_BUILD, environment }, (run) => {
          expect(run.calls).toEqual(BUILD_CALLS);
          expect(Object.keys(run.files)).not.toContain("dist/web/Preview/preview-client.json");
          expect(run.exitCode).toBe(0);
        }),
      TIMEOUT_MS,
    );
  }

  test.concurrent(
    "store builds have no APK profile",
    () =>
      withHookRun({ ...BUILD, files: filesOf({ ...NATIVE_APP, native: { platforms: ["android"], distribution: "store" } }) }, (run) => {
        expect(Record.get(run.files, "eas.json")).toEqual(
          Option.some(EAS_JSON.replaceAll('"internal"', '"store"').replaceAll(',\n      "android": {\n        "buildType": "apk"\n      }', "")),
        );
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a web-only app gets neither Expo generated file, writes package.schema.json and its variables' types, and removes a stale app.config.cjs",
    () =>
      withHookRun({ ...BUILD, files: { "package.json": manifestOf(EXAMPLE_CONFIG), "app.config.cjs": APP_CONFIG } }, (run) => {
        expect(run.calls).toEqual(BUILD_CALLS);
        expect(Object.keys(run.files)).toEqual([PROCESS_ENV_DECLARATION_FILE, "package.json", PACKAGE_SCHEMA_FILE]);
        expect(Record.get(run.files, PACKAGE_SCHEMA_FILE)).toEqual(Option.some(renderPackageSchema(PackageJsonSchema)));
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops on every setting the app's Expo config lacks, before any export",
    () =>
      withHookRun(withCommand(BUILD, "expo config", printed('{ "slug": "my-app", "version": "1.0.0" }')), (run) => {
        expect(run.calls).toEqual(BUILD_CALLS.slice(0, 1));
        const hint =
          "Link the app to an EAS project once with `eas init --account <account>`, which writes both (https://docs.expo.dev/accounts/programmatic-access/#access-tokens-usage)";
        expect(run.stderr).toEndWith(
          lines(
            "✗ The app's Expo config is not ready to deploy:",
            `  - expo.owner is not set. ${hint}`,
            `  - expo.extra.eas.projectId is not set. ${hint}`,
            '  - expo.runtimeVersion is not set; set it to {"policy": "appVersion"} so updates reach only builds they are compatible with (https://docs.expo.dev/eas-update/runtime-versions/)',
            "  - expo.android.package is not set; EAS Build cannot ask for it in a pipeline",
            "  - expo.ios.bundleIdentifier is not set; EAS Build cannot ask for it in a pipeline",
          ),
        );
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops when the app would download updates from somewhere else",
    () =>
      withHookRun(withCommand(BUILD, "expo config", printed(JSON.stringify({ ...EXPO_CONFIG, updates: {} }))), (run) => {
        expect(run.stderr).toEndWith(
          `  - expo.updates.url must be "https://u.expo.dev/${PROJECT_ID}" so builds download updates from this project (https://docs.expo.dev/eas-update/getting-started/)\n`,
        );
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "stops at the first export that fails",
    () =>
      withHookRun(withCommand(BUILD, "expo export", failing("Metro failed\n")), (run) => {
        expect(run.calls).toEqual(BUILD_CALLS.slice(0, 2));
        expect(run.stderr).toEndWith(
          "Metro failed\n✗ <package>/node_modules/.bin/expo export --platform web --output-dir dist/web/Staging exited with code 1\n",
        );
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "skips web exports on a device audit JIVE_BUILD_TARGET leg while still validating Expo config and writing generated files",
    () =>
      withHookRun({ ...BUILD, environment: { JIVE_BUILD_TARGET: "android" } }, (run) => {
        expect(run.calls).toEqual(BUILD_CALLS.slice(0, 1));
        expect(Record.remove(run.files, "package.json")).toEqual({
          "app.config.cjs": APP_CONFIG,
          "eas.json": EAS_JSON,
          [PACKAGE_SCHEMA_FILE]: renderPackageSchema(PackageJsonSchema),
          [PROCESS_ENV_DECLARATION_FILE]: PROCESS_ENV,
        });
        expect(run.stderr).toContain("Skipping web exports for device audit target android (android)\n");
        expect(run.stderr).toContain("Build complete (android)\n");
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "preserves downloaded dist/web exports without re-exporting on JIVE_BUILD_TARGET=base, and fails if any export is missing",
    () =>
      withHookRun(
        {
          ...BUILD,
          environment: { JIVE_BUILD_TARGET: "base" },
          files: {
            "package.json": packageJsonText(examplePlanApp(NATIVE_APP)),
            "dist/web/Staging/index.html": "<title>Staging</title>",
            "dist/web/Production/index.html": "<title>Production</title>",
            "dist/web/Preview/index.html": "<title>Preview</title>",
          },
        },
        (run) => {
          expect(run.calls).toEqual(BUILD_CALLS.slice(0, 1));
          expect(Record.get(run.files, "dist/web/Production/index.html")).toEqual(Option.some("<title>Production</title>"));
          expect(Record.get(run.files, "app.config.cjs")).toEqual(Option.some(APP_CONFIG));
          expect(Record.get(run.files, "eas.json")).toEqual(Option.some(EAS_JSON));
          expect(run.stderr).toContain("Preserved existing web exports in dist/web for base assembly\n");
          expect(run.exitCode).toBe(0);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "fails base assembly when a downloaded web export is missing",
    () =>
      withHookRun(
        {
          ...BUILD,
          environment: { JIVE_BUILD_TARGET: "base" },
          files: { "package.json": packageJsonText(examplePlanApp(NATIVE_APP)), "dist/web/Production/index.html": "<title>Production</title>" },
        },
        (run) => {
          expect(run.calls).toEqual(BUILD_CALLS.slice(0, 1));
          expect(run.stderr).toEndWith(
            '✗ Missing web export for Staging (dist/web/Staging/index.html), Preview (dist/web/Preview/index.html) during base assembly; ensure the "web" build target ran and uploaded dist/\n',
          );
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "rejects an unknown JIVE_BUILD_TARGET",
    () =>
      withHookRun({ ...BUILD, environment: { JIVE_BUILD_TARGET: "banana" } }, (run) => {
        expect(run.calls).toEqual([]);
        expect(run.stderr).toBe(lines(`Updated ${PACKAGE_SCHEMA_FILE}`, '✗ Unknown JIVE_BUILD_TARGET "banana". Expected one of: web, base, android, ios'));
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );
});

describe("the hooks that contact nobody", () => {
  const hookOf = (hook: string, files: HookInput["files"], environment: HookInput["environment"] = {}): HookInput => ({
    ...PRODUCTION_DEPLOY,
    hook,
    files,
    environment,
  });

  test.concurrent(
    "get-config prints the jive block with its nulls",
    () =>
      withHookRun(hookOf("get-config", filesOf({ ...EXAMPLE_CONFIG, native: { platforms: ["ios"], distribution: "store" } })), (run) => {
        expect(run.stdout).toBe(
          '{"cicd":{"deploy":{"verb":"Deploy to","branches":{"main":["Staging","Production"]},"previews":true,"sequentially":true},"requiredSecrets":["EXPO_TOKEN"],"runsOnPullRequests":true,"runsOn":"ubuntu-latest"},"app-expo":{"web":{"subdomain":"my-app"},"domain":null,"native":{"platforms":["ios"],"distribution":"store"},"environments":{"Staging":{"web":{"alias":"staging"},"easEnvironment":"preview","variables":{"EXPO_PUBLIC_LABEL":"Staging"}},"Production":{"web":"production","easEnvironment":"production","variables":{"EXPO_PUBLIC_LABEL":"Production"}}},"preview":{"easEnvironment":"preview","variables":{"EXPO_PUBLIC_LABEL":"Preview"}}}}\n',
        );
        expect(run.calls).toEqual([]);
        expect(run.exitCode).toBe(0);
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "every hook refuses a manifest that contradicts itself",
    () =>
      withHookRun(
        hookOf("get-config", { "package.json": manifestOf({ ...EXAMPLE_CONFIG, preview: Option.none() }).replace(',"requiredSecrets":["EXPO_TOKEN"]', "") }),
        (run) => {
          expect(run.stdout).toBe("");
          expect(run.stderr).toBe(
            lines(
              "✗ package.json is inconsistent:",
              '  - cicd.requiredSecrets must include "EXPO_TOKEN": every deploy runs EAS CLI, which authenticates with that access token (https://docs.expo.dev/accounts/programmatic-access/), and the pipeline only passes listed secrets to the hooks',
              "  - cicd.deploy.previews is true, so jive.app-expo.preview must be set",
            ),
          );
          expect(run.exitCode).toBe(1);
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "a variable Expo would not inline is refused by name",
    () =>
      withHookRun(hookOf("get-config", { "package.json": manifestOf(EXAMPLE_CONFIG).replace('"EXPO_PUBLIC_LABEL":"Staging"', '"SERVER_URL":"x"') }), (run) => {
        expect(run.stderr).toBe(
          lines(
            "✗ package.json does not match the abstract's schema:",
            '"SERVER_URL": only EXPO_PUBLIC_ variables are inlined into the app',
            '  at ["jive"]["app-expo"]["environments"]["Staging"]["variables"]',
          ),
        );
        expect(run.exitCode).toBe(1);
      }),
    TIMEOUT_MS,
  );

  test.concurrent.each([
    { environment: "Production", url: "https://app.example.com/" },
    { environment: "Staging", url: "https://my-app--staging.expo.app/" },
    { environment: "Preview", url: "https://my-app--branch-main-1a2b3c4d.expo.app/" },
  ])(
    "deploy-plan announces where $environment is served",
    ({ environment, url }) =>
      withHookRun(hookOf("deploy-plan", filesOf(NATIVE_APP), deployJob(environment)), (run) => {
        expect(run).toMatchObject({ calls: [], stdout: `{"deploy":true,"url":"${url}"}\n`, stderr: `${environment} is served at ${url}\n`, exitCode: 0 });
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "deploy-plan refuses an environment the app does not deploy",
    () =>
      withHookRun(hookOf("deploy-plan", filesOf(NATIVE_APP), deployJob("Elsewhere")), (run) => {
        expect(run).toMatchObject({ calls: [], stdout: "", stderr: '✗ "Elsewhere" is not an environment this package deploys\n', exitCode: 1 });
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "upload-artifacts uploads nothing",
    () =>
      withHookRun(hookOf("upload-artifacts", filesOf(NATIVE_APP), deployJob("Production")), (run) => {
        expect(run).toMatchObject({ calls: [], stdout: "", stderr: "Nothing to upload for example/my-app\n", exitCode: 0 });
      }),
    TIMEOUT_MS,
  );

  test.concurrent(
    "build-plan prints a valid BuildPlan with web and configured device-audit legs",
    () =>
      withHookRun(
        hookOf(
          "build-plan",
          {
            "package.json": packageJsonText(
              examplePlanApp({
                ...NATIVE_APP,
                audits: Option.some({
                  web: Option.none(),
                  devices: Option.some({
                    android: { platform: "android", runsOn: Option.none(), requiredSecrets: Option.none() },
                    ios: { platform: "ios", runsOn: Option.none(), requiredSecrets: Option.none() },
                  }),
                }),
              }),
            ),
          },
          { JIVE_PIPELINE_CONTEXT: contextFor({ type: "COMMIT" }) },
        ),
        (run) => {
          expect(run.exitCode, run.stderr).toBe(0);
          expect(run.calls).toEqual([]);
          const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(run.stdout);
          expect(decoded).toEqual({
            tasks: [
              { id: "web", runsOn: "ubuntu-latest", requiredSecrets: [] },
              { id: "android", runsOn: "ubuntu-latest", requiredSecrets: [] },
              { id: "ios", runsOn: "macos-latest", requiredSecrets: [] },
            ],
            ordering: "parallel",
          });
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "unified deploy-plan prints UnifiedDeployPlan when JIVE_DEPLOY_ENVIRONMENT is unset",
    () =>
      withHookRun(
        hookOf("deploy-plan", { "package.json": packageJsonText(examplePlanApp(NATIVE_APP)) }, { JIVE_PIPELINE_CONTEXT: contextFor({ type: "COMMIT" }) }),
        (run) => {
          expect(run.exitCode, run.stderr).toBe(0);
          expect(run.calls).toEqual([]);
          const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(run.stdout);
          expect(decoded).toEqual({
            tasks: [
              {
                name: "Deploy Staging",
                environment: "Staging",
                url: "https://my-app--staging.expo.app/",
                runsOn: "ubuntu-latest",
                requiredSecrets: ["EXPO_TOKEN"],
              },
              {
                name: "Deploy Production",
                environment: "Production",
                url: "https://app.example.com/",
                runsOn: "ubuntu-latest",
                requiredSecrets: ["EXPO_TOKEN"],
              },
            ],
            ordering: "sequential",
          });
        },
      ),
    TIMEOUT_MS,
  );

  test.concurrent(
    "get-config fails cleanly when jive.cicd is omitted from a migrated package.json",
    () =>
      withHookRun(hookOf("get-config", { "package.json": packageJsonText(examplePlanApp(EXAMPLE_CONFIG)) }), (run) => {
        expect(run.exitCode).toBe(1);
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain("jive.cicd is missing from package.json");
      }),
    TIMEOUT_MS,
  );
});
