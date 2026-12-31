import type { Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { InstallLinks } from "../../native/install-links";

/** The Android app a domain vouches for, and the certificates its builds are signed with. */
export interface AndroidSigning {
  readonly packageName: string;
  /** What EAS reports for the app's keystores, as `AA:BB:…`; empty when it reports none. */
  readonly sha256Fingerprints: ReadonlyArray<string>;
}

/** What production must serve once a release is out. */
export interface LiveSite {
  /** Where production is served: its domain once EAS serves it there, else its expo.app URL. */
  readonly siteUrl: string;
  /** None for an app that needs no assetlinks.json: one with no domain, or not built for Android. */
  readonly maybeAndroidSigning: Option.Option<AndroidSigning>;
  /** The links this release wrote; empty for an app that installs from the stores or has no native build. */
  readonly installLinks: InstallLinks;
}

/** Reads the live site after a production release, as the phones and people that use it do. */
export interface ILiveSiteCheck {
  /**
   * Succeeds once the site's assetlinks.json lists every certificate of `maybeAndroidSigning`, its install-links.json
   * links to each build of `installLinks`, and each of those builds downloads. Reads again for five minutes while it
   * doesn't, since the site can answer from the deployment before this one for a short time, then fails with what was
   * expected, what the site served and the address. An app EAS reports no certificate for fails at once.
   */
  prove(input: LiveSite): EffectGen<void, string>;
}
