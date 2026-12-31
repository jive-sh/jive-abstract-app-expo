import { Duration, Effect, Option, Schedule, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { ASSET_LINKS_PATH, parseCertificateFingerprints } from "../../linking/well-known";
import { INSTALL_LINKS_PATH, type InstallLink, type InstallLinks } from "../../native/install-links";
import type { NativePlatform } from "../../public/manifest";
import { appExpoModules } from "../index";
import type { AndroidSigning, ILiveSiteCheck, LiveSite } from "./interface";

/**
 * Five minutes in all. EAS Hosting drops its cache when a deployment is promoted, whatever max-age a file is served with
 * (https://docs.expo.dev/eas/hosting/reference/caching/#asset-caching), yet a new alias has answered 404 for a minute
 * (README, "How it is tested").
 */
export const READS = 16;
const READ_INTERVAL = Duration.seconds(20);
/** How long one read of the whole site may take, so an answer that never comes can't hold the deploy. */
const READ_LIMIT = Duration.seconds(30);

const NO_SUCH_FILE = "the site serves no such file: it answered HTTP 404 or something other than JSON";

export class LiveSiteCheckImpl
  extends implementing(appExpoModules.LiveSiteCheck).uses(appExpoModules.SiteFiles, appExpoModules.SiteInstallLinks, HttpClient.HttpClient)
  implements ILiveSiteCheck
{
  *prove(input: LiveSite): EffectGen<void, string> {
    const { siteUrl, maybeAndroidSigning, installLinks } = input;
    if (Option.isSome(maybeAndroidSigning) && maybeAndroidSigning.value.sha256Fingerprints.length === 0) {
      return yield* Effect.fail(
        `The release is published, but EAS reports no signing certificate for ${maybeAndroidSigning.value.packageName}, so ${new URL(ASSET_LINKS_PATH, siteUrl).href} can't list the one its APK is signed with, and the domain's links will not open the app`,
      );
    }
    yield* Effect.log(`Reading ${siteUrl} to check that it serves this release`);
    yield* pipe(
      effunct(() => this.readOnce(input))(),
      Effect.timeoutOrElse({
        duration: READ_LIMIT,
        orElse: () => Effect.fail(`reading ${siteUrl} and the builds it links to took over ${Duration.format(READ_LIMIT)}`),
      }),
      Effect.retry({ schedule: Schedule.spaced(READ_INTERVAL), times: READS - 1 }),
      Effect.mapError(
        (problem) => `The release is published, but the live site is still wrong after ${READS} reads, ${Duration.format(READ_INTERVAL)} apart: ${problem}`,
      ),
    );
    const proven = [
      ...Option.toArray(Option.map(maybeAndroidSigning, ({ packageName }) => `${ASSET_LINKS_PATH} lists the certificate of ${packageName}`)),
      ...Array.from(installLinks, ([platform, { buildId }]) => `${INSTALL_LINKS_PATH} links to ${platform} build ${buildId}, which downloads`),
    ];
    yield* Effect.log(`${siteUrl} serves this release: ${proven.join("; ")}`);
  }

  private *readOnce({ siteUrl, maybeAndroidSigning, installLinks }: LiveSite): EffectGen<void, string> {
    if (Option.isSome(maybeAndroidSigning)) yield* this.checkCertificates({ siteUrl, signing: maybeAndroidSigning.value });
    if (installLinks.size > 0) yield* this.checkInstallLinks({ siteUrl, installLinks });
  }

  private *checkCertificates(input: { readonly siteUrl: string; readonly signing: AndroidSigning }): EffectGen<void, string> {
    const { siteUrl } = input;
    const { packageName, sha256Fingerprints } = input.signing;
    const url = new URL(ASSET_LINKS_PATH, siteUrl).href;
    const expected = (fingerprints: ReadonlyArray<string>) =>
      `${url} should list the certificate ${packageName} is signed with (SHA-256 ${fingerprints.join(", ")})`;
    const maybeText = yield* this.dependencies.SiteFiles.readJson({ siteUrl, path: ASSET_LINKS_PATH });
    if (Option.isNone(maybeText)) return yield* Effect.fail(`${expected(sha256Fingerprints)}, but ${NO_SUCH_FILE}`);
    const served = yield* pipe(
      parseCertificateFingerprints({ text: maybeText.value, packageName }),
      Effect.mapError((reason) => `${url} is not an assetlinks.json: ${reason}`),
    );
    const missing = sha256Fingerprints.filter((fingerprint) => !served.includes(fingerprint));
    if (missing.length > 0) {
      return yield* Effect.fail(`${expected(missing)}, but it lists ${served.length === 0 ? "none" : `only ${served.join(", ")}`} for that app`);
    }
  }

  private *checkInstallLinks({ siteUrl, installLinks }: { readonly siteUrl: string; readonly installLinks: InstallLinks }): EffectGen<void, string> {
    const url = new URL(INSTALL_LINKS_PATH, siteUrl).href;
    const maybePublished = yield* this.dependencies.SiteInstallLinks.read({ siteUrl });
    if (Option.isNone(maybePublished)) return yield* Effect.fail(`${url} should hold the install links the page shows, but ${NO_SUCH_FILE}`);
    for (const [platform, link] of installLinks) {
      const maybeServedUrl = Option.flatMap(maybePublished.value[platform], (published) => published.url);
      if (!Option.contains(maybeServedUrl, link.url)) {
        const served = Option.match(maybeServedUrl, { onNone: () => `it has no ${platform} link`, onSome: (other) => `it links to ${other}` });
        return yield* Effect.fail(`${url} should link to ${link.url} to install the ${platform} app, but ${served}`);
      }
      yield* this.checkDownload({ platform, link });
    }
  }

  /**
   * Asks for the build's first byte. Its page on expo.dev can't tell whether it installs, since expo.dev answers 200 for
   * a build that doesn't exist.
   */
  private *checkDownload({ platform, link }: { readonly platform: NativePlatform; readonly link: InstallLink }): EffectGen<void, string> {
    const expected = `${link.artifactUrl} should download ${platform} build ${link.buildId}, which the site links to`;
    const response = yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(link.artifactUrl, { headers: { range: "bytes=0-0" } })),
      Effect.mapError((e) => `${expected}, but it can't be read: ${e.message}`),
    );
    if (response.status !== 200 && response.status !== 206) {
      return yield* Effect.fail(
        `${expected}, but it answered HTTP ${response.status}. EAS expires internal builds after 90 days; a new app version makes a new build`,
      );
    }
  }
}
