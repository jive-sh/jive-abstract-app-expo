import { describe, expect, test as buntest } from "bun:test";
import { Effect, FileSystem, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { effectTests, failureOf } from "../../common/test-support.test";
import { Promotion } from "../../hosting/web-target";
import type { PublishedInstallLinks } from "../../native/install-links";
import { EXAMPLE_CONFIG, exampleApp } from "../../public/example-app.test";
import type { AppExpoConfig, NativePlatform, PackageJson } from "../../public/manifest";
import { AndroidUpgradeCheckImpl } from "../android-upgrade-check/impl";
import { CustomDomainsImpl } from "../custom-domains/impl";
import { CustomDomainChange, type CustomDomain, type CustomDomainChange as Change } from "../custom-domains/interface";
import { EasImpl } from "../eas/impl";
import type { NativeBuild, PublishedUpdate, WebDeployment } from "../eas/interface";
import { ExpoImpl } from "../expo/impl";
import type { AppConfig } from "../expo/interface";
import { AppExpoModules, appExpoModules } from "../index";
import { LiveSiteCheckImpl } from "../live-site-check/impl";
import { PackageImpl } from "../package/impl";
import { SigningCredentialsImpl } from "../signing-credentials/impl";
import { AppleTeam, type AndroidKeystores } from "../signing-credentials/interface";
import { SiteInstallLinksImpl } from "../site-install-links/impl";
import { DeployerImpl } from "./impl";

const test = effectTests(buntest);

const FINGERPRINT = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");
const PROJECT_ID = "00000000-0000-0000-0000-000000000000";

/** An app for Android, installed straight from EAS, without a domain. */
const ANDROID_APP: AppExpoConfig = { ...EXAMPLE_CONFIG, native: { platforms: ["android"], distribution: "internal" } };
const STORE_APP: AppExpoConfig = { ...EXAMPLE_CONFIG, native: { platforms: ["android"], distribution: "store" } };
const withDomain = (...platforms: ReadonlyArray<NativePlatform>): AppExpoConfig => ({
  ...EXAMPLE_CONFIG,
  domain: Option.some("app.example.com"),
  native: { platforms, distribution: "internal" },
});

const appConfig: AppConfig = {
  slug: "my-app",
  version: "1.0.0",
  owner: Option.some("jive-sh"),
  projectId: Option.some(PROJECT_ID),
  runtimeVersion: Option.some("1.0.0"),
  updatesUrl: Option.some(`https://u.expo.dev/${PROJECT_ID}`),
  androidPackage: Option.some("sh.jive.myapp"),
  iosBundleIdentifier: Option.some("sh.jive.myapp"),
};

const registeredDomain: CustomDomain = {
  id: "domain-1",
  hostname: "app.example.com",
  records: [{ purpose: "routing", type: "CNAME", name: "app.example.com", content: "my-app.expo.app", isConfigured: false }],
  setup: Option.some({ status: "PENDING", verificationStatus: Option.none(), sslStatus: Option.none(), errors: [] }),
};

const commit: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "app" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};
const pullRequest: PipelineContext = { ...commit, sourceBranch: "feature", event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" } };

interface Scenario {
  readonly environment: string;
  readonly context: PipelineContext;
  readonly servedUrl: string;
  readonly app: AppExpoConfig;
  readonly maybeExistingBuild: Option.Option<NativeBuild>;
  readonly keystores: AndroidKeystores;
  readonly appleTeam: AppleTeam;
  /** The install-links.json the site serves before this deploy. */
  readonly maybePublished: Option.Option<PublishedInstallLinks>;
  /** Why the emulator check refuses the upgrade, when it does. */
  readonly maybeUpgradeRefusal: Option.Option<string>;
  /** Builds whose APK EAS can no longer give (expired, or never finished). */
  readonly buildsEasCannotGive: ReadonlyArray<string>;
  /** The custom domain as EAS describes it once the deploy has registered it. */
  readonly domain: CustomDomain;
  /** What the live site serves wrong after the deploy, when it does. */
  readonly maybeLiveSiteProblem: Option.Option<string>;
}

/** A commit's deploy to production of an app whose first Android build this is, which nothing refuses. */
const PRODUCTION: Scenario = {
  environment: "Production",
  context: commit,
  servedUrl: "https://my-app.expo.app",
  app: ANDROID_APP,
  maybeExistingBuild: Option.none(),
  keystores: { sha256Fingerprints: [FINGERPRINT], someWithoutFingerprint: false },
  appleTeam: AppleTeam.Team({ id: "ABCDE12345" }),
  maybePublished: Option.none(),
  maybeUpgradeRefusal: Option.none(),
  buildsEasCannotGive: [],
  domain: registeredDomain,
  maybeLiveSiteProblem: Option.none(),
};
const STAGING: Scenario = { ...PRODUCTION, environment: "Staging", servedUrl: "https://my-app--staging.expo.app" };
const PREVIEW: Scenario = { ...PRODUCTION, environment: "Preview", context: pullRequest, servedUrl: "https://my-app--pr-42-1a2b3c4d.expo.app" };

interface Call {
  readonly method: string;
  readonly input: unknown;
}

/** Deploys against fake modules and file system, returning how it ended and every call they saw, in order. */
function deploying(scenario: Scenario) {
  const calls: Array<Call> = [];
  const record = (method: string, input: unknown) => {
    calls.push({ method, input });
  };
  const eas = EasImpl.mockLayer({
    *deployWeb(request): EffectGen<WebDeployment, string> {
      record("deployWeb", request);
      return { identifier: request.id, url: scenario.servedUrl };
    },
    *findBuild(request): EffectGen<Option.Option<NativeBuild>, string> {
      record("findBuild", request);
      return scenario.maybeExistingBuild;
    },
    *startBuild(request: { readonly platform: NativePlatform; readonly profile: string; readonly message: string }): EffectGen<NativeBuild, string> {
      record("startBuild", request);
      return { id: "new-build", status: "NEW", artifactUrl: Option.none() };
    },
    *waitForBuild(request): EffectGen<NativeBuild, string> {
      record("waitForBuild", request);
      if (scenario.buildsEasCannotGive.includes(request.buildId)) return yield* Effect.fail(`build ${request.buildId} ended EXPIRED`);
      return { id: request.buildId, status: "FINISHED", artifactUrl: Option.some(`https://expo.dev/artifacts/eas/${request.buildId}.apk`) };
    },
    *publishUpdate(request): EffectGen<ReadonlyArray<PublishedUpdate>, string> {
      record("publishUpdate", request);
      return [{ id: "update", group: "group", platform: request.platform, runtimeVersion: "1.0.0", message: Option.some(request.message) }];
    },
  });
  const credentials = SigningCredentialsImpl.mockLayer({
    *androidKeystores(request): EffectGen<AndroidKeystores, string> {
      record("androidKeystores", request);
      return scenario.keystores;
    },
    *appleTeam(request): EffectGen<AppleTeam, string> {
      record("appleTeam", request);
      return scenario.appleTeam;
    },
  });
  const customDomains = CustomDomainsImpl.mockLayer({
    *ensure(request): EffectGen<{ readonly change: Change; readonly domain: CustomDomain }, string> {
      record("ensureCustomDomain", request);
      return { change: CustomDomainChange.Registered(), domain: scenario.domain };
    },
  });
  const fileSystem = FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, content) => Effect.sync(() => record("writeFile", { path, content: JSON.parse(content) })),
  });
  const siteInstallLinks = SiteInstallLinksImpl.mockLayer({
    *read(request): EffectGen<Option.Option<PublishedInstallLinks>, string> {
      record("readInstallLinks", request);
      return scenario.maybePublished;
    },
  });
  const upgradeCheck = AndroidUpgradeCheckImpl.mockLayer({
    *prove(request): EffectGen<void, string> {
      record("proveAndroidUpgrade", request);
      if (Option.isSome(scenario.maybeUpgradeRefusal)) return yield* Effect.fail(scenario.maybeUpgradeRefusal.value);
    },
  });
  const liveSiteCheck = LiveSiteCheckImpl.mockLayer({
    *prove(request): EffectGen<void, string> {
      record("checkLiveSite", request);
      if (Option.isSome(scenario.maybeLiveSiteProblem)) return yield* Effect.fail(scenario.maybeLiveSiteProblem.value);
    },
  });
  const pkg = PackageImpl.mockLayer({
    *load(): EffectGen<PackageJson, string> {
      return exampleApp(scenario.app);
    },
  });
  const expo = ExpoImpl.mockLayer({
    *readAppConfig(): EffectGen<AppConfig, string> {
      return appConfig;
    },
  });
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppExpoModules.Deployer> {
        yield* (yield* appExpoModules.Deployer).deploy({ environment: scenario.environment, context: scenario.context });
      })(),
    ),
    Effect.map((result) => ({ result, calls })),
    Effect.provide(
      pipe(
        DeployerImpl.Layer,
        Layer.provide(Layer.mergeAll(eas, credentials, customDomains, siteInstallLinks, upgradeCheck, liveSiteCheck, fileSystem, pkg, expo)),
      ),
    ),
  );
}

/** The calls of a deploy that succeeds. */
const deploy = (scenario: Scenario) =>
  pipe(
    deploying(scenario),
    Effect.flatMap(({ result, calls }) => Effect.as(Effect.fromResult(result), calls)),
  );

const methods = (calls: ReadonlyArray<Call>) => calls.map(({ method }) => method);
/** What each call of `method` was given, in order. */
const inputsOf = (calls: ReadonlyArray<Call>, method: string) => calls.filter((call) => call.method === method).map(({ input }) => input);

const NEW_BUILD_LINKS = {
  android: {
    buildId: "new-build",
    url: "https://expo.dev/accounts/jive-sh/projects/my-app/builds/new-build",
    runtimeVersion: "1.0.0",
    artifactUrl: "https://expo.dev/artifacts/eas/new-build.apk",
  },
};
const OLD_BUILD: NativeBuild = { id: "old-build", status: "FINISHED", artifactUrl: Option.some("https://expo.dev/artifacts/eas/old-build.apk") };

describe("deploy", () => {
  test("a branch environment starts the Android build it lacks, deploys its web export, then publishes an update to its channel", function* () {
    expect(yield* deploy(STAGING)).toEqual([
      { method: "readInstallLinks", input: { siteUrl: "https://my-app--staging.expo.app/" } },
      { method: "findBuild", input: { platform: "android", profile: "staging", runtimeVersion: "1.0.0" } },
      { method: "startBuild", input: { platform: "android", profile: "staging", message: "main@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678" } },
      { method: "waitForBuild", input: { buildId: "new-build" } },
      { method: "writeFile", input: { path: "dist/web/Staging/install-links.json", content: NEW_BUILD_LINKS } },
      {
        method: "deployWeb",
        input: {
          exportDir: "dist/web/Staging",
          subdomain: "my-app",
          id: "alias-staging-1a2b3c4d",
          promotion: Promotion.Alias({ alias: "staging" }),
          easEnvironment: "preview",
        },
      },
      {
        method: "publishUpdate",
        input: {
          platform: "android",
          channel: "staging",
          easEnvironment: "preview",
          message: "main@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
          variables: { EXPO_PUBLIC_LABEL: "Staging" },
        },
      },
    ]);
  });

  test("a build already made for the runtime version is reused, and only an update is published", function* () {
    const calls = yield* deploy({ ...PRODUCTION, maybeExistingBuild: Option.some(OLD_BUILD) });
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "writeFile", "deployWeb", "publishUpdate", "checkLiveSite"]);
    expect(inputsOf(calls, "writeFile")).toEqual([
      {
        path: "dist/web/Production/install-links.json",
        content: {
          android: {
            buildId: "old-build",
            url: "https://expo.dev/accounts/jive-sh/projects/my-app/builds/old-build",
            runtimeVersion: "1.0.0",
            artifactUrl: "https://expo.dev/artifacts/eas/old-build.apk",
          },
        },
      },
    ]);
  });

  test("install-links.json names each platform's build, in the manifest's order", function* () {
    const calls = yield* deploy({ ...PRODUCTION, app: { ...EXAMPLE_CONFIG, native: { platforms: ["ios", "android"], distribution: "internal" } } });
    expect(inputsOf(calls, "writeFile").map((input) => JSON.stringify(input))).toEqual([
      JSON.stringify({ path: "dist/web/Production/install-links.json", content: { ios: NEW_BUILD_LINKS.android, android: NEW_BUILD_LINKS.android } }),
    ]);
  });

  test("a store build installs from the stores, so no install links are written", function* () {
    expect(methods(yield* deploy({ ...PRODUCTION, app: STORE_APP }))).toEqual(["findBuild", "startBuild", "deployWeb", "publishUpdate"]);
  });

  test("a pull request deploys the web app only", function* () {
    expect(methods(yield* deploy(PREVIEW))).toEqual(["deployWeb"]);
  });

  test("fails, before publishing any update, when EAS serves the web app somewhere deploy:plan did not announce", function* () {
    const { result, calls } = yield* deploying({ ...STAGING, servedUrl: "https://my-app--elsewhere.expo.app" });
    expect(failureOf(result)).toContain("deploy:plan announced https://my-app--staging.expo.app/");
    expect(methods(calls)).not.toContain("publishUpdate");
  });

  test("refuses an environment the package does not deploy", function* () {
    const { result, calls } = yield* deploying({ ...PRODUCTION, environment: "Elsewhere" });
    expect(failureOf(result)).toBe('"Elsewhere" is not an environment this package deploys');
    expect(calls).toEqual([]);
  });
});

describe("deploy of a new Android build", () => {
  const publishedBuild = (buildId: string, maybeArtifactUrl: Option.Option<string>): Option.Option<PublishedInstallLinks> =>
    Option.some({
      android: Option.some({ buildId, url: Option.none(), runtimeVersion: Option.some("0.9.0"), artifactUrl: maybeArtifactUrl }),
      ios: Option.none(),
    });
  const INSTALLED_APK = "https://expo.dev/artifacts/eas/installed-build.apk";
  const UPGRADING: Scenario = { ...PRODUCTION, maybePublished: publishedBuild("installed-build", Option.some(INSTALLED_APK)) };
  const UPGRADING_FROM_BEFORE_0_9: Scenario = { ...PRODUCTION, maybePublished: publishedBuild("installed-build", Option.none()) };
  const PROOF = {
    packageName: "sh.jive.myapp",
    installed: { buildId: "installed-build", artifactUrl: INSTALLED_APK },
    upgrade: { buildId: "new-build", artifactUrl: "https://expo.dev/artifacts/eas/new-build.apk", runtimeVersion: "1.0.0" },
  };

  test("proves the new build upgrades the one install-links.json names, read from the live site, before naming it", function* () {
    const calls = yield* deploy(UPGRADING);
    expect(methods(calls)).toEqual([
      "readInstallLinks",
      "findBuild",
      "startBuild",
      "waitForBuild",
      "proveAndroidUpgrade",
      "writeFile",
      "deployWeb",
      "publishUpdate",
      "checkLiveSite",
    ]);
    expect(inputsOf(calls, "readInstallLinks")).toEqual([{ siteUrl: "https://my-app.expo.app/" }]);
    expect(inputsOf(calls, "proveAndroidUpgrade")).toEqual([PROOF]);
  });

  test("with a custom domain, reads the links from the expo.app URL, which answers whatever the domain's DNS says", function* () {
    expect(inputsOf(yield* deploy({ ...UPGRADING, app: withDomain("android") }), "readInstallLinks")).toEqual([{ siteUrl: "https://my-app.expo.app/" }]);
  });

  test("a refused upgrade fails the deploy before install-links.json, the website or the update change", function* () {
    const { result, calls } = yield* deploying({ ...UPGRADING, maybeUpgradeRefusal: Option.some("INSTALL_FAILED_UPDATE_INCOMPATIBLE") });
    expect(failureOf(result)).toBe("INSTALL_FAILED_UPDATE_INCOMPATIBLE");
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "startBuild", "waitForBuild", "proveAndroidUpgrade"]);
  });

  test("a deploy that names the build already named ships an update only, with no emulator", function* () {
    const calls = yield* deploy({
      ...PRODUCTION,
      maybeExistingBuild: Option.some(OLD_BUILD),
      maybePublished: publishedBuild("old-build", OLD_BUILD.artifactUrl),
    });
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "writeFile", "deployWeb", "publishUpdate", "checkLiveSite"]);
  });

  test("the first build, with no install-links.json served yet, has nothing to upgrade", function* () {
    expect(methods(yield* deploy(PRODUCTION))).not.toContain("proveAndroidUpgrade");
  });

  test("links written before 0.9.0, which name no APK, get that build's APK from EAS and are proven against it", function* () {
    const calls = yield* deploy(UPGRADING_FROM_BEFORE_0_9);
    expect(methods(calls)).toEqual([
      "readInstallLinks",
      "findBuild",
      "startBuild",
      "waitForBuild",
      "waitForBuild",
      "proveAndroidUpgrade",
      "writeFile",
      "deployWeb",
      "publishUpdate",
      "checkLiveSite",
    ]);
    expect(inputsOf(calls, "waitForBuild")).toEqual([{ buildId: "new-build" }, { buildId: "installed-build" }]);
    expect(inputsOf(calls, "proveAndroidUpgrade")).toEqual([PROOF]);
  });

  test("links naming a build whose APK EAS can't give fail the deploy before anything is published", function* () {
    const { result, calls } = yield* deploying({ ...UPGRADING_FROM_BEFORE_0_9, buildsEasCannotGive: ["installed-build"] });
    expect(failureOf(result)).toContain("install-links.json names build installed-build, whose APK EAS can't give");
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "startBuild", "waitForBuild", "waitForBuild"]);
  });

  test("store builds and iOS-only apps read no install links", function* () {
    expect(methods(yield* deploy({ ...UPGRADING, app: STORE_APP }))).not.toContain("readInstallLinks");
    const ios = yield* deploy({ ...UPGRADING, app: { ...EXAMPLE_CONFIG, native: { platforms: ["ios"], distribution: "internal" } } });
    expect(methods(ios)).not.toContain("readInstallLinks");
    expect(methods(ios)).not.toContain("proveAndroidUpgrade");
  });
});

describe("deploy with a custom domain", () => {
  const INSTALL_LINKS_WRITTEN = { path: "dist/web/Production/install-links.json", content: NEW_BUILD_LINKS };

  test("production writes assetlinks.json from the keystore the build created, deploys, registers the domain, then updates", function* () {
    const calls = yield* deploy({ ...PRODUCTION, app: withDomain("android") });
    expect(methods(calls)).toEqual([
      "readInstallLinks",
      "findBuild",
      "startBuild",
      "waitForBuild",
      "writeFile",
      "androidKeystores",
      "writeFile",
      "deployWeb",
      "ensureCustomDomain",
      "publishUpdate",
      "checkLiveSite",
    ]);
    expect(inputsOf(calls, "androidKeystores")).toEqual([{ projectId: PROJECT_ID, packageName: "sh.jive.myapp" }]);
    expect(inputsOf(calls, "writeFile")).toEqual([
      INSTALL_LINKS_WRITTEN,
      {
        path: "dist/web/Production/.well-known/assetlinks.json",
        content: [
          {
            relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
            target: { namespace: "android_app", package_name: "sh.jive.myapp", sha256_cert_fingerprints: [FINGERPRINT] },
          },
        ],
      },
    ]);
    expect(inputsOf(calls, "ensureCustomDomain")).toEqual([{ projectId: PROJECT_ID, hostname: "app.example.com" }]);
  });

  test("an iOS app gets apple-app-site-association naming its team and bundle identifier", function* () {
    const calls = yield* deploy({ ...PRODUCTION, app: withDomain("ios") });
    expect(inputsOf(calls, "appleTeam")).toEqual([{ projectId: PROJECT_ID, bundleIdentifier: "sh.jive.myapp" }]);
    expect(inputsOf(calls, "writeFile")).toContainEqual({
      path: "dist/web/Production/.well-known/apple-app-site-association",
      content: { applinks: { apps: [], details: [{ appID: "ABCDE12345.sh.jive.myapp", paths: ["*"] }] } },
    });
  });

  test("an aliased environment and a preview get the association files but leave the domain alone", function* () {
    expect(methods(yield* deploy({ ...STAGING, app: withDomain("android") }))).toEqual([
      "readInstallLinks",
      "findBuild",
      "startBuild",
      "waitForBuild",
      "writeFile",
      "androidKeystores",
      "writeFile",
      "deployWeb",
      "publishUpdate",
    ]);
    expect(methods(yield* deploy({ ...PREVIEW, app: withDomain("android") }))).toEqual(["androidKeystores", "writeFile", "deployWeb"]);
  });

  test("a file whose signing identity EAS does not hold yet is left out, and everything is still published", function* () {
    const calls = yield* deploy({
      ...PRODUCTION,
      app: withDomain("android", "ios"),
      keystores: { sha256Fingerprints: [], someWithoutFingerprint: false },
      appleTeam: AppleTeam.NoCredentials(),
    });
    expect(inputsOf(calls, "writeFile")).toEqual([{ path: "dist/web/Production/install-links.json", content: expect.anything() }]);
    expect(methods(calls)).toContain("ensureCustomDomain");
    expect(methods(calls)).toContain("publishUpdate");
  });

  test("a web-only app registers the domain without reading any signing credentials", function* () {
    expect(methods(yield* deploy({ ...PRODUCTION, app: withDomain() }))).toEqual(["deployWeb", "ensureCustomDomain"]);
  });

  test("with domain null, nothing reads credentials, writes association files or touches the domain", function* () {
    const calls = yield* deploy(PRODUCTION);
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "startBuild", "waitForBuild", "writeFile", "deployWeb", "publishUpdate", "checkLiveSite"]);
    expect(inputsOf(calls, "writeFile")).toEqual([INSTALL_LINKS_WRITTEN]);
  });
});

describe("the check of the live site", () => {
  const maybeSigning = Option.some({ packageName: "sh.jive.myapp", sha256Fingerprints: [FINGERPRINT] });
  const LINKS = new Map(Object.entries(NEW_BUILD_LINKS));
  /** As EAS describes jive.sh, which it serves while it reports a record missing. */
  const ACTIVE_DOMAIN: CustomDomain = {
    ...registeredDomain,
    setup: Option.some({ status: "ACTIVE", verificationStatus: Option.some("ACTIVE"), sslStatus: Option.some("ACTIVE"), errors: [] }),
  };
  const checksOf = (scenario: Scenario) => Effect.map(deploy(scenario), (calls) => inputsOf(calls, "checkLiveSite"));

  test("reads the domain once EAS serves production there, even with a DNS record EAS reports missing", function* () {
    expect(yield* checksOf({ ...PRODUCTION, app: withDomain("android"), domain: ACTIVE_DOMAIN })).toEqual([
      { siteUrl: "https://app.example.com/", maybeAndroidSigning: maybeSigning, installLinks: LINKS },
    ]);
  });

  test("reads the expo.app URL while the domain isn't set up, as on the deploy that first prints its DNS records", function* () {
    for (const maybeSetup of [registeredDomain.setup, Option.none()]) {
      expect(yield* checksOf({ ...PRODUCTION, app: withDomain("android"), domain: { ...registeredDomain, setup: maybeSetup } })).toEqual([
        { siteUrl: "https://my-app.expo.app/", maybeAndroidSigning: maybeSigning, installLinks: LINKS },
      ]);
    }
  });

  test("without a domain, has no certificate to check but still checks the install link", function* () {
    expect(yield* checksOf(PRODUCTION)).toEqual([{ siteUrl: "https://my-app.expo.app/", maybeAndroidSigning: Option.none(), installLinks: LINKS }]);
  });

  test("a store build on a domain has a certificate to check and no install link", function* () {
    const app: AppExpoConfig = { ...withDomain("android"), native: { platforms: ["android"], distribution: "store" } };
    expect(yield* checksOf({ ...PRODUCTION, app, domain: ACTIVE_DOMAIN })).toEqual([
      { siteUrl: "https://app.example.com/", maybeAndroidSigning: maybeSigning, installLinks: new Map<string, unknown>() },
    ]);
  });

  test("an Android app EAS reports no certificate for is still checked, so the release fails", function* () {
    const keystores: AndroidKeystores = { sha256Fingerprints: [], someWithoutFingerprint: true };
    expect(yield* checksOf({ ...PRODUCTION, app: withDomain("android"), keystores, domain: ACTIVE_DOMAIN })).toEqual([
      { siteUrl: "https://app.example.com/", maybeAndroidSigning: Option.some({ packageName: "sh.jive.myapp", sha256Fingerprints: [] }), installLinks: LINKS },
    ]);
  });

  test("runs for production alone, and only for an app with a certificate or an install link", function* () {
    for (const scenario of [STAGING, PREVIEW]) expect(yield* checksOf({ ...scenario, app: withDomain("android") })).toEqual([]);
    for (const app of [EXAMPLE_CONFIG, withDomain(), STORE_APP]) expect(yield* checksOf({ ...PRODUCTION, app })).toEqual([]);
  });

  test("a live site that is wrong fails the release, once everything is published", function* () {
    const { result, calls } = yield* deploying({ ...PRODUCTION, maybeLiveSiteProblem: Option.some("no install link") });
    expect(failureOf(result)).toBe("no install link");
    expect(methods(calls).slice(-2)).toEqual(["publishUpdate", "checkLiveSite"]);
  });
});
