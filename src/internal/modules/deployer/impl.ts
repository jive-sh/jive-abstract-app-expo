import { Array as Arr, Effect, FileSystem, Option, Result, Scope, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { dirname, join } from "node:path";
import { selectDeployEnvironments } from "../../common/build-target";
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
import type { CustomDomain, DnsRecord } from "../custom-domains/interface";
import { recordSetId } from "../domain-host/impl";
import type { DnsZone } from "../domain-host/interface";
import type { NativeBuild, PublishedUpdate } from "../eas/interface";
import type { AppConfig } from "../expo/interface";
import { appExpoModules } from "../index";
import type { AndroidSigning, LiveSite } from "../live-site-check/interface";
import { AppleTeam } from "../signing-credentials/interface";
import type { IDeployer } from "./interface";

/** Normalizes a DNS hostname for case-insensitive comparison without trailing dots. */
export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Relative DNS record name for `domain` inside `zone` (`"@"` when `domain` is the zone apex, otherwise the lowercase
 * prefix stripped of `.${normalizedZone}`).
 */
export function relativeDnsNameInZone(domain: string, zone: string): string {
  const normalizedZone = normalizeDnsName(zone);
  const normalizedDomain = normalizeDnsName(domain);
  if (normalizedDomain === "" || normalizedDomain === "@" || normalizedDomain === normalizedZone) return "@";
  const suffix = `.${normalizedZone}`;
  if (normalizedDomain.endsWith(suffix)) return normalizedDomain.slice(0, -suffix.length);
  return normalizedDomain;
}

/**
 * Candidate DNS zone names for `domain`, ordered most-specific first (e.g. `"app.example.com"` ->
 * `["app.example.com", "example.com"]`), stopping at 2-label parent zones. Walking suffixes via `domain-host.zone get`
 * lets deploy jobs hold a least-privilege grant scoped strictly to the target zone rather than a wildcard `*`
 * zone-list grant.
 */
export function candidateZonesFor(domain: string): ReadonlyArray<string> {
  const labels = normalizeDnsName(domain)
    .split(".")
    .filter((label) => label.length > 0);
  const candidates: Array<string> = [];
  for (let start = 0; start <= labels.length - 2; start += 1) {
    candidates.push(labels.slice(start).join("."));
  }
  return candidates;
}

/** Normalizes one DNS record value for comparison according to its record type. */
export function normalizeDnsValue(type: string, value: string): string {
  const upperType = type.trim().toUpperCase();
  if (upperType === "CNAME" || upperType === "NS") return normalizeDnsName(value);
  if (upperType === "AAAA") return value.trim().toLowerCase();
  return value.trim();
}

/** Whether an existing record set's values already match the desired RRset values (order-independent). */
export function recordSetValuesMatch(type: string, existingValues: ReadonlyArray<string>, desiredValues: ReadonlyArray<string>): boolean {
  if (existingValues.length !== desiredValues.length) return false;
  const existingSet = new Set(existingValues.map((value) => normalizeDnsValue(type, value)));
  const desiredSet = new Set(desiredValues.map((value) => normalizeDnsValue(type, value)));
  if (existingSet.size !== desiredSet.size) return false;
  for (const value of desiredSet) {
    if (!existingSet.has(value)) return false;
  }
  return true;
}

export interface DesiredRecordSet {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly fqdn: string;
  readonly type: string;
  readonly values: ReadonlyArray<string>;
}

/**
 * Groups the DNS records EAS requires for a custom domain into canonical `<zone>/<relativeName>/<type>` record sets,
 * deduplicating identical values and failing if any record has an empty value or multiple conflicting CNAME targets.
 */
export function desiredRecordSets(zoneName: string, records: ReadonlyArray<DnsRecord>): Result.Result<ReadonlyArray<DesiredRecordSet>, string> {
  const normalizedZone = normalizeDnsName(zoneName);
  const byId = new Map<string, { readonly id: string; readonly name: string; readonly fqdn: string; readonly type: string; readonly values: Array<string> }>();
  for (const record of records) {
    const type = record.type.trim().toUpperCase();
    const name = relativeDnsNameInZone(record.name, zoneName);
    const id = recordSetId({ zone: zoneName, name, type });
    const value = normalizeDnsValue(type, record.content);
    if (value === "") return Result.fail(`DNS ${type} record set "${id}" has an empty target value`);
    const fqdn = name === "@" ? normalizedZone : `${name}.${normalizedZone}`;
    const maybeExisting = Option.fromUndefinedOr(byId.get(id));
    if (Option.isSome(maybeExisting)) {
      if (!maybeExisting.value.values.includes(value)) maybeExisting.value.values.push(value);
    } else {
      byId.set(id, { id, name, fqdn, type, values: [value] });
    }
  }
  const result: Array<DesiredRecordSet> = [];
  for (const entry of byId.values()) {
    if (entry.type === "CNAME" && entry.values.length > 1) {
      return Result.fail(`DNS CNAME record set "${entry.id}" has multiple conflicting target values: [${entry.values.join(", ")}]`);
    }
    result.push({ id: entry.id, zone: zoneName, name: entry.name, fqdn: entry.fqdn, type: entry.type, values: entry.values });
  }
  return Result.succeed(result);
}

const formatRecordValues = (values: ReadonlyArray<string>): string => (values.length === 1 ? Option.getOrThrow(Arr.head(values)) : `[${values.join(", ")}]`);

export class DeployerImpl
  extends implementing(appExpoModules.Deployer).uses(
    appExpoModules.Package,
    appExpoModules.Expo,
    appExpoModules.Eas,
    appExpoModules.CustomDomains,
    appExpoModules.DomainHost,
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
    const { jive } = yield* Package.load();
    const config = jive[ABSTRACT_KEY];
    const maybePlan = planWebDeployment({ config, environment, context });
    const maybeSettings = environmentSettings(config, environment);
    if (Option.isNone(maybePlan) || Option.isNone(maybeSettings)) {
      return yield* Effect.fail(`"${environment}" is not an environment this package deploys`);
    }
    const plan = maybePlan.value;
    if (plan.promotion._tag === "Production" && Option.isSome(config.domain)) {
      const authorized = selectDeployEnvironments({ config, maybeCicd: jive.cicd, context });
      if (!authorized.includes(environment)) {
        return yield* Effect.fail(`Cannot deploy ${config.domain.value} from this run. Use a branch configured to deploy ${environment}.`);
      }
    }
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

    // Where people reach production now: at its domain once EAS reports it ACTIVE. Each deploy reconciles the DNS
    // records EAS needs through the organization's domain-host connector (domain-host.recordSet) before reporting status.
    let siteUrl = servedAt;
    if (Option.isSome(config.domain) && plan.promotion._tag === "Production" && Option.isSome(maybeAppConfig)) {
      const projectId = yield* this.projectId(maybeAppConfig.value);
      const customDomain = yield* this.dependencies.CustomDomains.ensure({ projectId, hostname: config.domain.value });
      if (normalizeDnsName(customDomain.domain.hostname) !== normalizeDnsName(config.domain.value)) {
        return yield* Effect.fail(`EAS returned ${customDomain.domain.hostname} for ${config.domain.value}. Check the project's custom domain.`);
      }
      yield* this.reconcileCustomDomainDns({ organization: context.repository.owner.toLowerCase(), domain: customDomain.domain });
      const report = describeCustomDomain(customDomain);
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

  /**
   * Idempotently reconciles every DNS record set required by EAS for `domain` through `domain-host.zone` and
   * least-privilege `domain-host.recordSet` (`<zone>/<relativeName>/<type>`). Fails hard on missing zones,
   * permission refusals, or provider conflicts.
   */
  private *reconcileCustomDomainDns(input: { readonly organization: string; readonly domain: CustomDomain }): EffectGen<void, string> {
    const { DomainHost } = this.dependencies;
    const { organization, domain } = input;
    const host = normalizeDnsName(domain.hostname);
    for (const record of domain.records) {
      const owner = normalizeDnsName(record.name);
      const matches = owner === host || (record.purpose !== "routing" && owner.endsWith(`.${host}`));
      if (!matches) {
        return yield* Effect.fail(`EAS returned a ${record.purpose} record for "${record.name}" outside ${host}. Check the project's custom domain.`);
      }
    }
    const zone = yield* this.resolveZone(organization, domain.hostname);
    const desired = yield* Effect.fromResult(desiredRecordSets(zone.name, domain.records));
    // A grant applies to the whole record set. The provider cannot tell us which product owns a conflicting value.
    const missing: Array<DesiredRecordSet> = [];
    for (const target of desired) {
      const maybeExisting = yield* DomainHost.getRecordSet(organization, target.id);
      if (Option.isNone(maybeExisting)) {
        missing.push(target);
        continue;
      }
      if (!recordSetValuesMatch(target.type, maybeExisting.value.values, target.values)) {
        return yield* Effect.fail(`DNS record set "${target.id}" has different values. Release it through the product that owns it before deploying again.`);
      }
      yield* Effect.log(`DNS ${target.type} ${target.fqdn} -> ${formatRecordValues(target.values)} is already configured in zone ${zone.name} (${target.id})`);
    }
    for (const target of missing) {
      const renderedValues = formatRecordValues(target.values);
      yield* Effect.log(`Creating DNS ${target.type} ${target.fqdn} -> ${renderedValues} (${target.id})`);
      const created = yield* DomainHost.createRecordSet(organization, { zone: zone.name, name: target.name, type: target.type, values: target.values });
      if (!recordSetValuesMatch(target.type, created.values, target.values)) {
        return yield* Effect.fail(`The DNS host returned different values for "${target.id}". Check the record set before deploying again.`);
      }
      yield* Effect.log(`DNS ${target.type} ${target.fqdn} -> ${renderedValues} is configured (${target.id})`);
    }
  }

  /**
   * Walks domain suffixes most-specific first via `domain-host.zone get` so a least-privilege grant on the owning zone
   * (e.g. `jive.sh`) succeeds even when narrower sub-zone probes (e.g. `app.jive.sh`) are refused or missing. Fails
   * hard with the collected refusal(s) when no candidate zone resolves.
   */
  private *resolveZone(organization: string, domain: string): EffectGen<DnsZone, string> {
    const { DomainHost } = this.dependencies;
    const candidates = candidateZonesFor(domain);
    const refusals: Array<string> = [];
    for (const candidate of candidates) {
      const attempt = yield* Effect.result(
        Effect.gen(function* () {
          return yield* DomainHost.getZone(organization, candidate);
        }),
      );
      if (Result.isFailure(attempt)) {
        refusals.push(attempt.failure);
        continue;
      }
      if (Option.isSome(attempt.success)) {
        const zone = attempt.success.value;
        if (zone.id !== candidate || normalizeDnsName(zone.name) !== candidate) {
          return yield* Effect.fail(`The DNS host returned zone "${zone.name}" for "${candidate}". Check the organization's domain host connection.`);
        }
        return zone;
      }
    }
    if (refusals.length > 0) {
      return yield* Effect.fail(
        `Cannot resolve DNS zone for "${domain}" in ${organization}'s domain-host (checked ${candidates.join(", ")}): ${refusals.join("; ")}`,
      );
    }
    return yield* Effect.fail(
      `No DNS zone matching "${domain}" was found in ${organization}'s domain-host (checked ${candidates.join(", ")}). Ensure the zone exists in ${organization}'s domain-host connector and is within its reach.`,
    );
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
