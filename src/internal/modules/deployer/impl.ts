import { Array as Arr, Effect, FileSystem, Option, Scope, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { dirname, join } from "node:path";
import { webExportDir } from "../../common/web-export";
import { describeCustomDomain } from "../../hosting/custom-domain-report";
import { environmentSettings, planWebDeployment, productionExpoAppUrl } from "../../hosting/web-target";
import { APPLE_APP_SITE_ASSOCIATION_PATH, ASSET_LINKS_PATH, renderAppleAppSiteAssociation, renderAssetLinks } from "../../linking/well-known";
import { nativeChannel } from "../../native/eas-json";
import {
  INSTALL_LINKS_PATH,
  buildPageUrl,
  renderInstallLinks,
  type InstallLink,
  type InstallLinks,
  type PublishedInstallLinks,
  type PublishedLink,
} from "../../native/install-links";
import { ABSTRACT_KEY, PREVIEW_ENVIRONMENT, type AppExpoConfig, type NativePlatform } from "../../public/manifest";
import type { SharedEmulator } from "../android-sdk/interface";
import type { NativeBuild, PublishedUpdate } from "../eas/interface";
import type { AppConfig } from "../expo/interface";
import { appExpoModules } from "../index";
import type { AndroidSigning, LiveSite } from "../live-site-check/interface";
import { AppleTeam } from "../signing-credentials/interface";
import type { IDeployer } from "./interface";

export class DeployerImpl
  extends implementing(appExpoModules.Deployer).uses(
    appExpoModules.Package,
    appExpoModules.Expo,
    appExpoModules.Eas,
    appExpoModules.CustomDomains,
    appExpoModules.SigningCredentials,
    appExpoModules.SiteInstallLinks,
    appExpoModules.AndroidSdk,
    appExpoModules.AndroidUpgradeCheck,
    appExpoModules.OverTheAirCheck,
    appExpoModules.LiveSiteCheck,
    appExpoModules.PreviewTests,
    FileSystem.FileSystem,
  )
  implements IDeployer
{
  *deploy(input: { readonly environment: string; readonly context: PipelineContext }): EffectGen<void, string> {
    yield* pipe(effunct(() => this.deployInScope(input))(), Effect.scoped);
  }

  private *deployInScope(input: { readonly environment: string; readonly context: PipelineContext }): EffectGen<void, string, Scope.Scope> {
    const { environment, context } = input;
    const { Package, Expo, Eas } = this.dependencies;
    const config = (yield* Package.load()).jive[ABSTRACT_KEY];
    const maybePlan = planWebDeployment({ config, environment, context });
    const maybeSettings = environmentSettings(config, environment);
    if (Option.isNone(maybePlan) || Option.isNone(maybeSettings)) {
      return yield* Effect.fail(`"${environment}" is not an environment this package deploys`);
    }
    const plan = maybePlan.value;
    const settings = maybeSettings.value;
    const message = `${context.sourceBranch}@${context.sourceCommitSha}`;
    const { platforms } = config.native;
    const updatesNativeApps = environment !== PREVIEW_ENVIRONMENT && platforms.length > 0;
    const maybeAppConfig = platforms.length > 0 || Option.isSome(config.domain) ? Option.some(yield* Expo.readAppConfig()) : Option.none<AppConfig>();
    // Where EAS serves this environment, before and after the upload. EAS reports production at its expo.app URL
    // even when a custom domain is set, and that URL answers whatever the domain's DNS says.
    const servedAt = Option.isSome(config.domain) && plan.promotion._tag === "Production" ? productionExpoAppUrl(config.web.subdomain) : plan.url;
    const installLinks = new Map<NativePlatform, InstallLink>();
    // Booting takes over a minute, so the first check that needs the emulator boots it, and it runs until the deploy ends.
    const deployScope = yield* Effect.scope;
    const emulator = yield* Effect.cached(pipe(effunct(() => this.dependencies.AndroidSdk.startEmulator())(), Scope.provide(deployScope)));

    // Builds start first: a project's first one generates its Android keystore, whose fingerprint the web
    // export's assetlinks.json must carry from the first release on.
    if (updatesNativeApps) {
      if (Option.isNone(maybeAppConfig)) return yield* Effect.fail("the Expo config was not read; this is a bug");
      const { runtimeVersion, owner, slug } = maybeAppConfig.value;
      if (Option.isNone(runtimeVersion)) return yield* Effect.fail("expo.runtimeVersion is not set; build should have stopped on this");
      if (Option.isNone(owner)) return yield* Effect.fail("expo.owner is not set; build should have stopped on this");
      // What phones were told to install until now, read before this deploy replaces it.
      const maybePublished =
        config.native.distribution === "internal" && platforms.includes("android")
          ? yield* this.dependencies.SiteInstallLinks.read({ siteUrl: servedAt })
          : Option.none<PublishedInstallLinks>();
      for (const platform of platforms) {
        const profile = nativeChannel(environment);
        const maybeExisting = yield* Eas.findBuild({ platform, profile, runtimeVersion: runtimeVersion.value });
        let build: NativeBuild;
        if (Option.isSome(maybeExisting)) {
          build = maybeExisting.value;
          yield* Effect.log(`${platform}: build ${build.id} (${build.status}) already runs runtime ${runtimeVersion.value}`);
        } else {
          build = yield* Eas.startBuild({ platform, profile, message });
          yield* Effect.log(`${platform}: no build runs runtime ${runtimeVersion.value}, so started build ${build.id}`);
        }
        if (config.native.distribution !== "internal") continue;
        // An installed app takes the link as word that a newer build exists, so it names only a build it can install.
        if (build.status !== "FINISHED") {
          yield* Effect.log(`${platform}: waiting for build ${build.id} to finish, so the install link names a binary that exists`);
          build = yield* Eas.waitForBuild({ buildId: build.id });
        }
        if (Option.isNone(build.artifactUrl)) return yield* Effect.fail(`EAS reports build ${build.id} finished without a download link`);
        if (platform === "android") {
          yield* this.proveAndroidUpgrade({
            installed: Option.flatMap(maybePublished, ({ android }) => android),
            build: { buildId: build.id, artifactUrl: build.artifactUrl.value, runtimeVersion: runtimeVersion.value },
            packageName: maybeAppConfig.value.androidPackage,
            emulator,
          });
        }
        installLinks.set(platform, {
          buildId: build.id,
          url: buildPageUrl({ owner: owner.value, slug, buildId: build.id }),
          runtimeVersion: runtimeVersion.value,
          artifactUrl: build.artifactUrl.value,
        });
      }
      if (config.native.distribution === "internal") {
        yield* this.writeExportFile({ exportDir: webExportDir(environment), path: INSTALL_LINKS_PATH, content: renderInstallLinks(installLinks) });
      }
    }

    const maybeAndroidSigning =
      Option.isSome(config.domain) && platforms.length > 0 && Option.isSome(maybeAppConfig)
        ? yield* this.writeAppSiteFiles({ config, appConfig: maybeAppConfig.value, exportDir: webExportDir(environment) })
        : Option.none<AndroidSigning>();

    yield* Effect.log(`Deploying the ${environment} web app as ${plan.id}, served at ${plan.url}`);
    const deployment = yield* Eas.deployWeb({
      exportDir: webExportDir(environment),
      subdomain: config.web.subdomain,
      id: plan.id,
      promotion: plan.promotion,
      easEnvironment: settings.easEnvironment,
    });
    // deploy:plan already announced a URL, and the pipeline links to it; EAS reporting another means that
    // link would mislead.
    if (new URL(deployment.url).href !== new URL(servedAt).href) {
      return yield* Effect.fail(`EAS served deployment ${deployment.identifier} at ${deployment.url}, but deploy:plan announced ${servedAt}`);
    }
    yield* Effect.log(`Deployed ${deployment.identifier}; ${environment} is live at ${servedAt}`);

    // Where people reach production now: at its domain only once EAS has set that up, which needs DNS records this
    // deploy doesn't create.
    let siteUrl = servedAt;
    if (Option.isSome(config.domain) && plan.promotion._tag === "Production" && Option.isSome(maybeAppConfig)) {
      const projectId = yield* this.projectId(maybeAppConfig.value);
      const report = describeCustomDomain(yield* this.dependencies.CustomDomains.ensure({ projectId, hostname: config.domain.value }));
      yield* report.ready ? Effect.log(report.text) : Effect.logWarning(report.text);
      if (report.active) siteUrl = plan.url;
    }

    if (environment === PREVIEW_ENVIRONMENT) {
      if (platforms.length > 0) yield* Effect.log("Previews deploy the web app only; native apps update from branch deploys");
      yield* this.dependencies.PreviewTests.run({ previewUrl: plan.url });
      return;
    }
    if (!updatesNativeApps) return;
    const channel = nativeChannel(environment);
    const updates: Array<PublishedUpdate> = [];
    for (const platform of platforms) {
      const published = yield* Eas.publishUpdate({ platform, channel, easEnvironment: settings.easEnvironment, message, variables: settings.variables });
      updates.push(...published);
      for (const update of published) {
        const messageText = Option.match(update.message, { onNone: () => "no message", onSome: (text) => `message "${text}"` });
        yield* Effect.log(
          `${update.platform}: published an update to channel ${channel}: update ${update.id}, group ${update.group}, runtime version ${update.runtimeVersion}, ${messageText}`,
        );
      }
    }

    if (plan.promotion._tag !== "Production") {
      yield* Effect.log(`${environment}: not checked that installed apps take these updates, which a deploy checks for production only`);
      return;
    }
    // Everything is published by now, so each check runs whatever the other finds, and the release fails with all they found.
    const maybePackageName = Option.flatMap(maybeAppConfig, ({ androidPackage }) => androidPackage);
    const released = { native: config.native, updates, installLinks, maybePackageName, emulator };
    const updatesProven = yield* Effect.result(effunct(() => this.proveUpdatesReachInstalledApps(released))());
    const siteProven = yield* Effect.result(effunct(() => this.proveLiveSite({ siteUrl, announcedUrl: plan.url, maybeAndroidSigning, installLinks }))());
    const problems = Arr.getFailures([updatesProven, siteProven]);
    if (problems.length > 0) return yield* Effect.fail(problems.join("\n"));
  }

  /** Checks what the live site serves, for an app whose phones read anything from it. */
  private *proveLiveSite(input: LiveSite & { readonly announcedUrl: string }): EffectGen<void, string> {
    const { announcedUrl, ...site } = input;
    if (Option.isNone(site.maybeAndroidSigning) && site.installLinks.size === 0) return;
    if (site.siteUrl !== announcedUrl) {
      yield* Effect.logWarning(`EAS does not serve ${announcedUrl} yet, so this release is checked at ${site.siteUrl} instead`);
    }
    yield* this.dependencies.LiveSiteCheck.prove(site);
  }

  /**
   * Writes the association files the custom domain must serve for each native app into the web export about
   * to be uploaded. One whose signing identity EAS does not report is left out with a warning, which says whether EAS
   * holds nothing yet (iOS before its credentials are set up, Android before its first build) or holds a keystore or
   * credentials without the value the file needs. Returns how the Android app is signed, none when it isn't built.
   */
  private *writeAppSiteFiles(input: {
    readonly config: AppExpoConfig;
    readonly appConfig: AppConfig;
    readonly exportDir: string;
  }): EffectGen<Option.Option<AndroidSigning>, string> {
    const { config, appConfig, exportDir } = input;
    let maybeAndroidSigning = Option.none<AndroidSigning>();
    const credentials = this.dependencies.SigningCredentials;
    const projectId = yield* this.projectId(appConfig);
    const files: Array<{ readonly path: string; readonly content: string }> = [];

    if (config.native.platforms.includes("ios")) {
      if (Option.isNone(appConfig.iosBundleIdentifier)) return yield* Effect.fail("expo.ios.bundleIdentifier is not set; build should have stopped on this");
      const bundleIdentifier = appConfig.iosBundleIdentifier.value;
      const team = yield* credentials.appleTeam({ projectId, bundleIdentifier });
      const withoutFile = `so this export has no ${APPLE_APP_SITE_ASSOCIATION_PATH} and universal links will not open the app`;
      yield* AppleTeam.$match(team, {
        Team: ({ id }) =>
          Effect.sync(() => {
            files.push({ path: APPLE_APP_SITE_ASSOCIATION_PATH, content: renderAppleAppSiteAssociation({ appleTeamId: id, bundleIdentifier }) });
          }),
        NoCredentials: () =>
          Effect.logWarning(`ios: EAS holds no credentials for ${bundleIdentifier} yet, ${withoutFile} until a deploy after its credentials are set up`),
        NoTeam: () =>
          Effect.logWarning(
            `ios: EAS holds credentials for ${bundleIdentifier} but reports no Apple team for them, ${withoutFile} until a deploy after EAS reports one`,
          ),
      });
    }

    if (config.native.platforms.includes("android")) {
      if (Option.isNone(appConfig.androidPackage)) return yield* Effect.fail("expo.android.package is not set; build should have stopped on this");
      const packageName = appConfig.androidPackage.value;
      const { sha256Fingerprints, someWithoutFingerprint } = yield* credentials.androidKeystores({ projectId, packageName });
      maybeAndroidSigning = Option.some({ packageName, sha256Fingerprints });
      const hasFingerprint = sha256Fingerprints.length > 0;
      if (hasFingerprint) files.push({ path: ASSET_LINKS_PATH, content: renderAssetLinks({ packageName, sha256Fingerprints }) });
      if (someWithoutFingerprint) {
        const outcome = hasFingerprint ? `${ASSET_LINKS_PATH} leaves it out` : `this export has no ${ASSET_LINKS_PATH}`;
        yield* Effect.logWarning(
          `android: EAS holds a keystore for ${packageName} but reports no SHA-256 fingerprint for it, so ${outcome} and App Links will not open an app signed with that keystore`,
        );
      } else if (!hasFingerprint) {
        yield* Effect.logWarning(
          `android: EAS holds no keystore for ${packageName} yet, so this export has no ${ASSET_LINKS_PATH} and App Links will not open the app until a deploy after its first build`,
        );
      }
    }

    for (const { path, content } of files) yield* this.writeExportFile({ exportDir, path, content });
    return maybeAndroidSigning;
  }

  /**
   * Before an Android build is named in install-links.json, proves in an emulator that it upgrades the build named
   * there today, so a build phones can't install over the one they have never reaches them. A deploy naming the
   * same build again (an over-the-air update only) has nothing to prove, and neither has the first one. A file that
   * names a build without its APK (written before 0.9.0) gets that build's APK from EAS, and fails the deploy when EAS
   * has none, so no build is named without the proof.
   */
  private *proveAndroidUpgrade(input: {
    readonly installed: Option.Option<PublishedLink>;
    readonly build: { readonly buildId: string; readonly artifactUrl: string; readonly runtimeVersion: string };
    readonly packageName: Option.Option<string>;
    readonly emulator: SharedEmulator;
  }): EffectGen<void, string> {
    const { build } = input;
    if (Option.isNone(input.installed)) {
      yield* Effect.log(`android: install-links.json names no Android build yet, so build ${build.buildId} has nothing to upgrade`);
      return;
    }
    const installed = input.installed.value;
    if (installed.buildId === build.buildId) return;
    if (Option.isNone(input.packageName)) return yield* Effect.fail("expo.android.package is not set; build should have stopped on this");
    let installedApk: string;
    if (Option.isSome(installed.artifactUrl)) {
      installedApk = installed.artifactUrl.value;
    } else {
      yield* Effect.log(
        `android: install-links.json names build ${installed.buildId} without its APK (written before jive-abstract-app-expo 0.9.0); asking EAS for it`,
      );
      const found = yield* pipe(
        effunct(() => this.dependencies.Eas.waitForBuild({ buildId: installed.buildId }))(),
        Effect.mapError(
          (reason) =>
            `install-links.json names build ${installed.buildId}, whose APK EAS can't give, so build ${build.buildId} can't be proven to upgrade it: ${reason}`,
        ),
      );
      if (Option.isNone(found.artifactUrl)) return yield* Effect.fail(`EAS reports build ${installed.buildId} finished without a download link`);
      installedApk = found.artifactUrl.value;
    }
    yield* this.dependencies.AndroidUpgradeCheck.prove({
      packageName: input.packageName.value,
      installed: { buildId: installed.buildId, artifactUrl: installedApk },
      upgrade: build,
      emulator: input.emulator,
    });
  }

  /**
   * After production's updates are published, proves in an emulator that the Android build people install takes its update.
   * Every update nothing can prove here is named in the log, with the reason.
   */
  private *proveUpdatesReachInstalledApps(input: {
    readonly native: AppExpoConfig["native"];
    readonly updates: ReadonlyArray<PublishedUpdate>;
    readonly installLinks: InstallLinks;
    readonly maybePackageName: Option.Option<string>;
    readonly emulator: SharedEmulator;
  }): EffectGen<void, string> {
    const { native, updates, installLinks, maybePackageName, emulator } = input;
    if (native.platforms.includes("ios")) {
      yield* Effect.log("ios: not checked that an installed app takes this update: that needs an iOS simulator, and a deploy runs only an Android emulator");
    }
    if (!native.platforms.includes("android")) return;
    if (native.distribution === "store") {
      yield* Effect.log("android: not checked that an installed app takes this update: a store build is an app bundle, which an emulator can't install");
      return;
    }
    const maybeLink = Option.fromUndefinedOr(installLinks.get("android"));
    const maybeUpdate = Arr.findFirst(updates, ({ platform }) => platform === "android");
    if (Option.isNone(maybeLink)) return yield* Effect.fail("no Android build was found or started; this is a bug");
    if (Option.isNone(maybeUpdate)) return yield* Effect.fail("The release is published, but EAS reported no Android update in it, so installed apps get none");
    if (Option.isNone(maybePackageName)) return yield* Effect.fail("expo.android.package is not set; build should have stopped on this");
    const { buildId, artifactUrl, runtimeVersion } = maybeLink.value;
    const { id, runtimeVersion: updateRuntimeVersion } = maybeUpdate.value;
    yield* this.dependencies.OverTheAirCheck.prove({
      packageName: maybePackageName.value,
      build: { buildId, artifactUrl, runtimeVersion },
      update: { id, runtimeVersion: updateRuntimeVersion },
      emulator,
    });
  }

  /** Writes a file into the web export about to be uploaded, at `path` relative to the export's root. */
  private *writeExportFile(input: { readonly exportDir: string; readonly path: string; readonly content: string }): EffectGen<void, string> {
    const target = join(input.exportDir, input.path);
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).makeDirectory(dirname(target), { recursive: true }),
      Effect.andThen(this.getDependency(FileSystem.FileSystem).writeFileString(target, input.content)),
      Effect.mapError((e) => `Cannot write ${target}: ${e.message}`),
    );
    yield* Effect.log(`Wrote ${target}`);
  }

  private *projectId(appConfig: AppConfig): EffectGen<string, string> {
    if (Option.isNone(appConfig.projectId)) return yield* Effect.fail("expo.extra.eas.projectId is not set; build should have stopped on this");
    return appConfig.projectId.value;
  }
}
