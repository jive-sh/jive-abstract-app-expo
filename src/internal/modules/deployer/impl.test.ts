import { describe, expect, test as buntest } from "bun:test";
import { Effect, FileSystem, Layer, Option, Result, Scope, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { effectTests, failureOf } from "../../common/test-support.test";
import { Promotion } from "../../hosting/web-target";
import type { PublishedInstallLinks } from "../../native/install-links";
import { EXAMPLE_CONFIG, exampleApp } from "../../public/example-app.test";
import type { AppExpoConfig, NativePlatform, PackageJson } from "../../public/manifest";
import { AndroidSdkImpl } from "../android-sdk/impl";
import type { AndroidDevice } from "../android-sdk/interface";
import { AndroidUpgradeCheckImpl } from "../android-upgrade-check/impl";
import { CustomDomainsImpl } from "../custom-domains/impl";
import { CustomDomainChange, type CustomDomain, type CustomDomainChange as Change } from "../custom-domains/interface";
import { DomainHostImpl, recordSetId } from "../domain-host/impl";
import type { DnsRecordSet, DnsZone } from "../domain-host/interface";
import { EasImpl } from "../eas/impl";
import type { NativeBuild, PublishedUpdate, WebDeployment } from "../eas/interface";
import { ExpoImpl } from "../expo/impl";
import type { AppConfig } from "../expo/interface";
import { AppExpoModules, appExpoModules } from "../index";
import { LiveSiteCheckImpl } from "../live-site-check/impl";
import { OverTheAirCheckImpl } from "../over-the-air-check/impl";
import { PackageImpl } from "../package/impl";
import { PreviewTestsImpl } from "../preview-tests/impl";
import { SigningCredentialsImpl } from "../signing-credentials/impl";
import { AppleTeam, type AndroidKeystores } from "../signing-credentials/interface";
import { SiteInstallLinksImpl } from "../site-install-links/impl";
import { DeployerImpl, candidateZonesFor, desiredRecordSets, normalizeDnsName, normalizeDnsValue, recordSetValuesMatch, relativeDnsNameInZone } from "./impl";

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

const EXAMPLE_ZONE: DnsZone = { id: "example.com", name: "example.com", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
const JIVE_ZONE: DnsZone = { id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
const SUB_ZONE: DnsZone = { id: "sub.example.com", name: "sub.example.com", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };

type RecordSetSpec = { readonly zone: string; readonly name: string; readonly type: string; readonly values: ReadonlyArray<string> };

const dnsRecordSet = (spec: RecordSetSpec): DnsRecordSet => ({ id: recordSetId(spec), ...spec, maybeTtlSeconds: Option.none() });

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
  /** Answers for `domain-host.zone` and `domain-host.recordSet` during custom-domain DNS reconciliation. */
  readonly getZone: (zone: string) => Result.Result<Option.Option<DnsZone>, string>;
  readonly getRecordSet: (id: string) => Result.Result<Option.Option<DnsRecordSet>, string>;
  readonly createRecordSet: (spec: RecordSetSpec) => Result.Result<DnsRecordSet, string>;
  /** Whether EAS says it published the updates it was asked for. */
  readonly easReportsUpdates: boolean;
  /** Why no emulator was seen running the update, when none was. */
  readonly maybeUpdateProblem: Option.Option<string>;
  /** What the live site serves wrong after the deploy, when it does. */
  readonly maybeLiveSiteProblem: Option.Option<string>;
  /** Why the app's test of its preview failed, when it did. */
  readonly maybePreviewProblem: Option.Option<string>;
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
  getZone: (zone) => (zone === "example.com" ? Result.succeed(Option.some(EXAMPLE_ZONE)) : Result.succeed(Option.none())),
  getRecordSet: () => Result.succeed(Option.none()),
  createRecordSet: (spec) => Result.succeed(dnsRecordSet(spec)),
  easReportsUpdates: true,
  maybeUpdateProblem: Option.none(),
  maybeLiveSiteProblem: Option.none(),
  maybePreviewProblem: Option.none(),
};
const STAGING: Scenario = { ...PRODUCTION, environment: "Staging", servedUrl: "https://my-app--staging.expo.app" };
const PREVIEW: Scenario = { ...PRODUCTION, environment: "Preview", context: pullRequest, servedUrl: "https://my-app--pr-42-1a2b3c4d.expo.app" };

interface Call {
  readonly method: string;
  readonly input: unknown;
}

const DEVICE: AndroidDevice = {
  exited: Effect.never,
  *adb(): EffectGen<string, string> {
    return "";
  },
  *launch(): EffectGen<void, string> {
    yield* Effect.void;
  },
};

/**
 * Deploys against fake modules and file system, returning how it ended, every call they saw, in order, and what became of
 * the emulator, which each check in it asks for as the real one does.
 */
function deploying(scenario: Scenario) {
  const calls: Array<Call> = [];
  const emulator: Array<"started" | "stopped"> = [];
  const androidSdk = AndroidSdkImpl.mockLayer({
    *startEmulator(): EffectGen<AndroidDevice, string, Scope.Scope> {
      return yield* Effect.acquireRelease(
        Effect.sync(() => {
          emulator.push("started");
          return DEVICE;
        }),
        () =>
          Effect.sync(() => {
            emulator.push("stopped");
          }),
      );
    },
  });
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
      if (!scenario.easReportsUpdates) return [];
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
  const domainHost = DomainHostImpl.mockLayer({
    *getZone(organization: string, zone: string): EffectGen<Option.Option<DnsZone>, string> {
      record("getZone", { organization, zone });
      return yield* Effect.fromResult(scenario.getZone(zone));
    },
    *getRecordSet(organization: string, id: string): EffectGen<Option.Option<DnsRecordSet>, string> {
      record("getRecordSet", { organization, id });
      return yield* Effect.fromResult(scenario.getRecordSet(id));
    },
    *createRecordSet(organization: string, spec: RecordSetSpec): EffectGen<DnsRecordSet, string> {
      record("createRecordSet", { organization, spec });
      return yield* Effect.fromResult(scenario.createRecordSet(spec));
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
    *prove({ emulator: shared, ...request }): EffectGen<void, string> {
      record("proveAndroidUpgrade", request);
      yield* shared;
      if (Option.isSome(scenario.maybeUpgradeRefusal)) return yield* Effect.fail(scenario.maybeUpgradeRefusal.value);
    },
  });
  const overTheAirCheck = OverTheAirCheckImpl.mockLayer({
    *prove({ emulator: shared, ...request }): EffectGen<void, string> {
      record("checkInstalledUpdate", request);
      yield* shared;
      if (Option.isSome(scenario.maybeUpdateProblem)) return yield* Effect.fail(scenario.maybeUpdateProblem.value);
    },
  });
  const liveSiteCheck = LiveSiteCheckImpl.mockLayer({
    *prove(request): EffectGen<void, string> {
      record("checkLiveSite", request);
      if (Option.isSome(scenario.maybeLiveSiteProblem)) return yield* Effect.fail(scenario.maybeLiveSiteProblem.value);
    },
  });
  const previewTests = PreviewTestsImpl.mockLayer({
    *run(request): EffectGen<void, string> {
      record("testPreview", request);
      if (Option.isSome(scenario.maybePreviewProblem)) return yield* Effect.fail(scenario.maybePreviewProblem.value);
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
    Effect.map((result) => ({ result, calls, emulator })),
    Effect.provide(
      pipe(
        DeployerImpl.Layer,
        Layer.provide(
          Layer.mergeAll(
            eas,
            credentials,
            customDomains,
            domainHost,
            siteInstallLinks,
            androidSdk,
            upgradeCheck,
            overTheAirCheck,
            liveSiteCheck,
            previewTests,
            fileSystem,
            pkg,
            expo,
          ),
        ),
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
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "writeFile", "deployWeb", "publishUpdate", "checkInstalledUpdate", "checkLiveSite"]);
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

  test("a pull request deploys the web app only, then tests it at its own address", function* () {
    const calls = yield* deploy(PREVIEW);
    expect(methods(calls)).toEqual(["deployWeb", "testPreview"]);
    expect(inputsOf(calls, "testPreview")).toEqual([{ previewUrl: "https://my-app--pr-42-1a2b3c4d.expo.app/" }]);
  });

  test("a preview that fails its test fails the deploy", function* () {
    const { result } = yield* deploying({ ...PREVIEW, maybePreviewProblem: Option.some("nobody can sign in") });
    expect(failureOf(result)).toBe("nobody can sign in");
  });

  test("no environment but a preview runs those tests", function* () {
    for (const scenario of [STAGING, PRODUCTION]) expect(methods(yield* deploy(scenario))).not.toContain("testPreview");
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
      "checkInstalledUpdate",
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

  test("a deploy that names the build already named ships an update only, with no upgrade to prove", function* () {
    const calls = yield* deploy({
      ...PRODUCTION,
      maybeExistingBuild: Option.some(OLD_BUILD),
      maybePublished: publishedBuild("old-build", OLD_BUILD.artifactUrl),
    });
    expect(methods(calls)).toEqual(["readInstallLinks", "findBuild", "writeFile", "deployWeb", "publishUpdate", "checkInstalledUpdate", "checkLiveSite"]);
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
      "checkInstalledUpdate",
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

  test("production writes assetlinks.json from the keystore the build created, deploys, registers the domain, reconciles DNS, then updates", function* () {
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
      "getZone",
      "getZone",
      "getRecordSet",
      "createRecordSet",
      "publishUpdate",
      "checkInstalledUpdate",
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
    expect(inputsOf(calls, "getZone")).toEqual([
      { organization: "jive-sh", zone: "app.example.com" },
      { organization: "jive-sh", zone: "example.com" },
    ]);
    expect(inputsOf(calls, "getRecordSet")).toEqual([{ organization: "jive-sh", id: "example.com/app/cname" }]);
    expect(inputsOf(calls, "createRecordSet")).toEqual([
      { organization: "jive-sh", spec: { zone: "example.com", name: "app", type: "CNAME", values: ["my-app.expo.app"] } },
    ]);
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
    expect(methods(yield* deploy({ ...PREVIEW, app: withDomain("android") }))).toEqual(["androidKeystores", "writeFile", "deployWeb", "testPreview"]);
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

  test("a web-only app registers the domain and reconciles DNS without reading any signing credentials", function* () {
    expect(methods(yield* deploy({ ...PRODUCTION, app: withDomain() }))).toEqual([
      "deployWeb",
      "ensureCustomDomain",
      "getZone",
      "getZone",
      "getRecordSet",
      "createRecordSet",
    ]);
  });

  test("reconciles missing routing, ownership verification, and certificate validation record sets through domain-host.recordSet", function* () {
    const fullDomain: CustomDomain = {
      id: "domain-1",
      hostname: "app.example.com",
      records: [
        { purpose: "routing", type: "CNAME", name: "app.example.com", content: "my-app.expo.app", isConfigured: false },
        { purpose: "ownership verification", type: "TXT", name: "_cf-custom-hostname.app.example.com", content: "verify-Token-123", isConfigured: false },
        {
          purpose: "certificate validation",
          type: "CNAME",
          name: "_acme-challenge.app.example.com",
          content: "app.example.com.abc.dcv.cloudflare.com",
          isConfigured: false,
        },
      ],
      setup: Option.some({ status: "PENDING", verificationStatus: Option.some("PENDING"), sslStatus: Option.none(), errors: [] }),
    };
    const noAppZone = Result.fail('repository:1 has no grant of "read" on the zone "app.example.com"');
    const calls = yield* deploy({
      ...PRODUCTION,
      app: withDomain(),
      domain: fullDomain,
      getZone: (zone) => (zone === "example.com" ? Result.succeed(Option.some(EXAMPLE_ZONE)) : noAppZone),
      getRecordSet: () => Result.succeed(Option.none()),
    });
    expect(inputsOf(calls, "getZone")).toEqual([
      { organization: "jive-sh", zone: "app.example.com" },
      { organization: "jive-sh", zone: "example.com" },
    ]);
    expect(inputsOf(calls, "getRecordSet")).toEqual([
      { organization: "jive-sh", id: "example.com/app/cname" },
      { organization: "jive-sh", id: "example.com/_cf-custom-hostname.app/txt" },
      { organization: "jive-sh", id: "example.com/_acme-challenge.app/cname" },
    ]);
    expect(inputsOf(calls, "createRecordSet")).toEqual([
      { organization: "jive-sh", spec: { zone: "example.com", name: "app", type: "CNAME", values: ["my-app.expo.app"] } },
      { organization: "jive-sh", spec: { zone: "example.com", name: "_cf-custom-hostname.app", type: "TXT", values: ["verify-Token-123"] } },
      {
        organization: "jive-sh",
        spec: { zone: "example.com", name: "_acme-challenge.app", type: "CNAME", values: ["app.example.com.abc.dcv.cloudflare.com"] },
      },
    ]);
  });

  test("is idempotent when existing record sets already match (case/trailing-dot-insensitive for CNAME, exact for TXT)", function* () {
    const fullDomain: CustomDomain = {
      id: "domain-1",
      hostname: "app.example.com",
      records: [
        { purpose: "routing", type: "CNAME", name: "app.example.com", content: "my-app.expo.app", isConfigured: true },
        { purpose: "ownership verification", type: "TXT", name: "_cf-custom-hostname.app.example.com", content: "verify-Token-123", isConfigured: true },
      ],
      setup: Option.some({ status: "ACTIVE", verificationStatus: Option.some("ACTIVE"), sslStatus: Option.some("ACTIVE"), errors: [] }),
    };
    const existingById: Readonly<Record<string, DnsRecordSet>> = {
      "example.com/app/cname": dnsRecordSet({ zone: "example.com", name: "app", type: "CNAME", values: ["MY-APP.EXPO.APP."] }),
      "example.com/_cf-custom-hostname.app/txt": dnsRecordSet({
        zone: "example.com",
        name: "_cf-custom-hostname.app",
        type: "TXT",
        values: ["verify-Token-123"],
      }),
    };
    const calls = yield* deploy({
      ...PRODUCTION,
      app: withDomain(),
      domain: fullDomain,
      getRecordSet: (id) => Result.succeed(Option.fromUndefinedOr(existingById[id])),
    });
    expect(methods(calls)).toEqual(["deployWeb", "ensureCustomDomain", "getZone", "getZone", "getRecordSet", "getRecordSet"]);
  });

  test("leaves a conflicting TXT set intact even when an earlier routing set is missing", function* () {
    const domain: CustomDomain = {
      ...registeredDomain,
      records: [
        ...registeredDomain.records,
        { purpose: "ownership verification", type: "TXT", name: "_cf.app.example.com", content: "proof", isConfigured: false },
      ],
    };
    const txt = dnsRecordSet({ zone: "example.com", name: "_cf.app", type: "TXT", values: ["proof", "another-product"] });
    const { calls, result } = yield* deploying({
      ...PRODUCTION,
      app: withDomain(),
      domain,
      getRecordSet: (id) => Result.succeed(id === txt.id ? Option.some(txt) : Option.none()),
    });
    expect(failureOf(result)).toContain(`DNS record set "${txt.id}" has different values. Release it through the product that owns it`);
    expect(methods(calls)).toEqual(["deployWeb", "ensureCustomDomain", "getZone", "getZone", "getRecordSet", "getRecordSet"]);
  });

  test("does not report success when the DNS host returns a different value after create", function* () {
    const { calls, result } = yield* deploying({
      ...PRODUCTION,
      app: withDomain("android"),
      createRecordSet: (spec) => Result.succeed(dnsRecordSet({ ...spec, values: ["other.expo.app"] })),
    });
    expect(failureOf(result)).toContain('different values for "example.com/app/cname"');
    expect(methods(calls)).not.toContain("publishUpdate");
  });

  test("reconciles an apex domain under <zone>/@/<type> and <zone>/_cf-custom-hostname/txt, and supports delegated sub-zones", function* () {
    const apexDomain: CustomDomain = {
      id: "domain-apex",
      hostname: "jive.sh",
      records: [
        { purpose: "routing", type: "CNAME", name: "jive.sh", content: "my-app.expo.app", isConfigured: false },
        { purpose: "ownership verification", type: "TXT", name: "_cf-custom-hostname.jive.sh", content: "apex-token", isConfigured: false },
      ],
      setup: Option.some({ status: "PENDING", verificationStatus: Option.none(), sslStatus: Option.none(), errors: [] }),
    };
    const apexCalls = yield* deploy({
      ...PRODUCTION,
      app: { ...withDomain(), domain: Option.some("jive.sh") },
      domain: apexDomain,
      getZone: (zone) => (zone === "jive.sh" ? Result.succeed(Option.some(JIVE_ZONE)) : Result.succeed(Option.none())),
    });
    expect(inputsOf(apexCalls, "getZone")).toEqual([{ organization: "jive-sh", zone: "jive.sh" }]);
    expect(inputsOf(apexCalls, "createRecordSet")).toEqual([
      { organization: "jive-sh", spec: { zone: "jive.sh", name: "@", type: "CNAME", values: ["my-app.expo.app"] } },
      { organization: "jive-sh", spec: { zone: "jive.sh", name: "_cf-custom-hostname", type: "TXT", values: ["apex-token"] } },
    ]);

    const subDomain: CustomDomain = {
      id: "domain-sub",
      hostname: "app.sub.example.com",
      records: [{ purpose: "routing", type: "CNAME", name: "app.sub.example.com", content: "my-app.expo.app", isConfigured: false }],
      setup: Option.some({ status: "PENDING", verificationStatus: Option.none(), sslStatus: Option.none(), errors: [] }),
    };
    const subCalls = yield* deploy({
      ...PRODUCTION,
      app: { ...withDomain(), domain: Option.some("app.sub.example.com") },
      domain: subDomain,
      getZone: (zone) => (zone === "sub.example.com" ? Result.succeed(Option.some(SUB_ZONE)) : Result.succeed(Option.none())),
    });
    expect(inputsOf(subCalls, "getZone")).toEqual([
      { organization: "jive-sh", zone: "app.sub.example.com" },
      { organization: "jive-sh", zone: "sub.example.com" },
    ]);
    expect(inputsOf(subCalls, "createRecordSet")).toEqual([
      { organization: "jive-sh", spec: { zone: "sub.example.com", name: "app", type: "CNAME", values: ["my-app.expo.app"] } },
    ]);
  });

  test("a pull request or an unmapped branch cannot request the production domain by naming its environment", function* () {
    for (const context of [pullRequest, { ...commit, sourceBranch: "feature" }]) {
      const { result, calls } = yield* deploying({ ...PRODUCTION, context, app: withDomain() });
      expect(failureOf(result)).toContain("Use a branch configured to deploy Production");
      expect(calls).toEqual([]);
    }
  });

  test("checks the EAS hostname and every record owner before contacting the DNS host", function* () {
    const otherHost = { ...registeredDomain, hostname: "other.example.com" };
    const otherRecord: CustomDomain = {
      ...registeredDomain,
      records: [
        ...registeredDomain.records,
        { purpose: "ownership verification", type: "TXT", name: "_cf.other.example.com", content: "proof", isConfigured: false },
      ],
    };
    for (const domain of [otherHost, otherRecord]) {
      const { result, calls } = yield* deploying({ ...PRODUCTION, app: withDomain(), domain });
      expect(failureOf(result)).toContain("other.example.com");
      expect(methods(calls)).toEqual(["deployWeb", "ensureCustomDomain"]);
    }
  });

  test("a different zone returned by the DNS host cannot redirect a write or trigger a parent lookup", function* () {
    const { result, calls } = yield* deploying({ ...PRODUCTION, app: withDomain(), getZone: () => Result.succeed(Option.some(JIVE_ZONE)) });
    expect(failureOf(result)).toContain('returned zone "jive.sh" for "app.example.com"');
    expect(methods(calls)).toEqual(["deployWeb", "ensureCustomDomain", "getZone"]);
  });

  test("fails hard before publishing updates when zone lookup, recordSet read/write, or a server-side conflict is refused", function* () {
    const missingZone = yield* deploying({ ...PRODUCTION, app: withDomain("android"), getZone: () => Result.succeed(Option.none()) });
    expect(failureOf(missingZone.result)).toBe(
      "No DNS zone matching \"app.example.com\" was found in jive-sh's domain-host (checked app.example.com, example.com). Ensure the zone exists in jive-sh's domain-host connector and is within its reach.",
    );
    expect(methods(missingZone.calls)).not.toContain("publishUpdate");

    const refusedZones = yield* deploying({
      ...PRODUCTION,
      app: withDomain("android"),
      getZone: (zone) => Result.fail(`has no grant of "read" on the zone "${zone}"`),
    });
    expect(failureOf(refusedZones.result)).toBe(
      'Cannot resolve DNS zone for "app.example.com" in jive-sh\'s domain-host (checked app.example.com, example.com): has no grant of "read" on the zone "app.example.com"; has no grant of "read" on the zone "example.com"',
    );
    expect(methods(refusedZones.calls)).not.toContain("publishUpdate");

    const refusedGet = yield* deploying({
      ...PRODUCTION,
      app: withDomain("android"),
      getRecordSet: () => Result.fail('has no grant of "read" on the recordSet "example.com/app/cname"'),
    });
    expect(failureOf(refusedGet.result)).toBe('has no grant of "read" on the recordSet "example.com/app/cname"');
    expect(methods(refusedGet.calls)).not.toContain("createRecordSet");
    expect(methods(refusedGet.calls)).not.toContain("publishUpdate");

    const refusedCreate = yield* deploying({
      ...PRODUCTION,
      app: withDomain("android"),
      createRecordSet: () => Result.fail('has no grant of "write" on the recordSet "example.com/app/cname"'),
    });
    expect(failureOf(refusedCreate.result)).toBe('has no grant of "write" on the recordSet "example.com/app/cname"');
    expect(methods(refusedCreate.calls)).not.toContain("publishUpdate");

    const conflictCreate = yield* deploying({
      ...PRODUCTION,
      app: withDomain("android"),
      createRecordSet: () => Result.fail('Conflicting A record set already exists at "app" in zone "example.com" (example.com/app/a)'),
    });
    expect(failureOf(conflictCreate.result)).toBe('Conflicting A record set already exists at "app" in zone "example.com" (example.com/app/a)');
    expect(methods(conflictCreate.calls)).not.toContain("publishUpdate");
  });

  test("with domain null, nothing reads credentials, writes association files or touches the domain", function* () {
    const calls = yield* deploy(PRODUCTION);
    expect(methods(calls)).toEqual([
      "readInstallLinks",
      "findBuild",
      "startBuild",
      "waitForBuild",
      "writeFile",
      "deployWeb",
      "publishUpdate",
      "checkInstalledUpdate",
      "checkLiveSite",
    ]);
    expect(inputsOf(calls, "writeFile")).toEqual([INSTALL_LINKS_WRITTEN]);
  });
});

describe("the check that installed apps take the update", () => {
  const RELEASED = {
    packageName: "sh.jive.myapp",
    build: { buildId: "new-build", artifactUrl: "https://expo.dev/artifacts/eas/new-build.apk", runtimeVersion: "1.0.0" },
    update: { id: "update", runtimeVersion: "1.0.0" },
  };
  const checksOf = (scenario: Scenario) => Effect.map(deploy(scenario), (calls) => inputsOf(calls, "checkInstalledUpdate"));

  test("is given the build install-links.json names and the Android update just published", function* () {
    expect(yield* checksOf(PRODUCTION)).toEqual([RELEASED]);
    const both: AppExpoConfig = { ...EXAMPLE_CONFIG, native: { platforms: ["ios", "android"], distribution: "internal" } };
    expect(yield* checksOf({ ...PRODUCTION, app: both })).toEqual([RELEASED]);
  });

  test("runs for production alone, and only for an app whose Android build an emulator can install", function* () {
    const ios: AppExpoConfig = { ...EXAMPLE_CONFIG, native: { platforms: ["ios"], distribution: "internal" } };
    for (const scenario of [STAGING, PREVIEW]) expect(yield* checksOf(scenario)).toEqual([]);
    for (const app of [EXAMPLE_CONFIG, ios, STORE_APP]) expect(yield* checksOf({ ...PRODUCTION, app })).toEqual([]);
  });

  test("shares one emulator with the upgrade check, which stops when the deploy ends", function* () {
    const installed = { buildId: "installed-build", url: Option.none(), runtimeVersion: Option.none(), artifactUrl: Option.some("https://expo.dev/old.apk") };
    const upgrading = yield* deploying({ ...PRODUCTION, maybePublished: Option.some({ android: Option.some(installed), ios: Option.none() }) });
    expect(methods(upgrading.calls)).toContain("proveAndroidUpgrade");
    expect(methods(upgrading.calls)).toContain("checkInstalledUpdate");
    expect(upgrading.emulator).toEqual(["started", "stopped"]);
  });

  test("a deploy with nothing to check starts no emulator", function* () {
    for (const scenario of [STAGING, PREVIEW, { ...PRODUCTION, app: STORE_APP }]) expect((yield* deploying(scenario)).emulator).toEqual([]);
  });

  test("an update no installed app runs fails the release, and the live site is still checked", function* () {
    const { result, calls, emulator } = yield* deploying({ ...PRODUCTION, maybeUpdateProblem: Option.some("never ran") });
    expect(failureOf(result)).toBe("never ran");
    expect(methods(calls).slice(-3)).toEqual(["publishUpdate", "checkInstalledUpdate", "checkLiveSite"]);
    expect(emulator).toEqual(["started", "stopped"]);
  });

  test("a release with both wrong fails with both", function* () {
    const { result } = yield* deploying({ ...PRODUCTION, maybeUpdateProblem: Option.some("never ran"), maybeLiveSiteProblem: Option.some("no install link") });
    expect(failureOf(result)).toBe("never ran\nno install link");
  });

  test("fails when EAS reports no Android update, which no installed app can take", function* () {
    const { result, calls } = yield* deploying({ ...PRODUCTION, easReportsUpdates: false });
    expect(failureOf(result)).toBe("The release is published, but EAS reported no Android update in it, so installed apps get none");
    expect(methods(calls)).not.toContain("checkInstalledUpdate");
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
    expect(methods(calls).slice(-3)).toEqual(["publishUpdate", "checkInstalledUpdate", "checkLiveSite"]);
  });
});

describe("DNS helpers", () => {
  buntest("candidateZonesFor walks suffixes most-specific first down to 2 labels", () => {
    expect(candidateZonesFor("app.example.com")).toEqual(["app.example.com", "example.com"]);
    expect(candidateZonesFor("a.b.example.com.")).toEqual(["a.b.example.com", "b.example.com", "example.com"]);
    expect(candidateZonesFor("jive.sh")).toEqual(["jive.sh"]);
  });

  buntest("normalizeDnsName and relativeDnsNameInZone normalize case, trailing dots, apex, and subdomains", () => {
    expect(normalizeDnsName("  App.Example.Com. ")).toBe("app.example.com");
    expect(relativeDnsNameInZone("jive.sh", "jive.sh")).toBe("@");
    expect(relativeDnsNameInZone("JIVE.SH.", "jive.sh.")).toBe("@");
    expect(relativeDnsNameInZone("app.example.com", "example.com")).toBe("app");
    expect(relativeDnsNameInZone("_cf-custom-hostname.app.example.com.", "Example.Com.")).toBe("_cf-custom-hostname.app");
    expect(relativeDnsNameInZone("app.sub.example.com", "sub.example.com")).toBe("app");
  });

  buntest("normalizeDnsValue and recordSetValuesMatch respect record type semantics", () => {
    expect(normalizeDnsValue("CNAME", "My-App.Expo.App.")).toBe("my-app.expo.app");
    expect(normalizeDnsValue("TXT", "  CaseSensitiveToken  ")).toBe("CaseSensitiveToken");
    expect(recordSetValuesMatch("CNAME", ["MY-APP.EXPO.APP."], ["my-app.expo.app"])).toBe(true);
    expect(recordSetValuesMatch("CNAME", ["my-app.expo.app", "other.expo.app"], ["my-app.expo.app"])).toBe(false);
    expect(recordSetValuesMatch("TXT", ["Token"], ["token"])).toBe(false);
    expect(recordSetValuesMatch("TXT", ["b", "a"], ["a", "b"])).toBe(true);
  });

  buntest("desiredRecordSets groups records by canonical id and rejects conflicting CNAME targets or empty values", () => {
    expect(
      desiredRecordSets("example.com", [
        { purpose: "routing", type: "CNAME", name: "app.example.com", content: "my-app.expo.app.", isConfigured: true },
        { purpose: "ownership verification", type: "TXT", name: "_cf.app.example.com", content: "proof", isConfigured: false },
      ]),
    ).toEqual(
      Result.succeed([
        { id: "example.com/app/cname", zone: "example.com", name: "app", fqdn: "app.example.com", type: "CNAME", values: ["my-app.expo.app"] },
        { id: "example.com/_cf.app/txt", zone: "example.com", name: "_cf.app", fqdn: "_cf.app.example.com", type: "TXT", values: ["proof"] },
      ]),
    );

    expect(
      desiredRecordSets("example.com", [
        { purpose: "routing", type: "CNAME", name: "app.example.com", content: "a.expo.app", isConfigured: false },
        { purpose: "certificate validation", type: "CNAME", name: "app.example.com", content: "b.expo.app", isConfigured: false },
      ]),
    ).toEqual(Result.fail('DNS CNAME record set "example.com/app/cname" has multiple conflicting target values: [a.expo.app, b.expo.app]'));

    expect(desiredRecordSets("example.com", [{ purpose: "routing", type: "CNAME", name: "app.example.com", content: "   ", isConfigured: false }])).toEqual(
      Result.fail('DNS CNAME record set "example.com/app/cname" has an empty target value'),
    );
  });
});
