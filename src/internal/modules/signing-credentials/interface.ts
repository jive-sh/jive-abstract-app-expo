import { Data } from "effect";
import type { EffectGen } from "effective-modules";

/** The keystores EAS holds for an Android app, as far as assetlinks.json needs them. Both are empty when EAS holds none. */
export interface AndroidKeystores {
  /** The SHA-256 certificate fingerprints EAS reports, each once, as `AA:BB:…`. */
  readonly sha256Fingerprints: ReadonlyArray<string>;
  /** Whether EAS holds a keystore it reports no SHA-256 fingerprint for. */
  readonly someWithoutFingerprint: boolean;
}

/** The Apple Developer team an iOS app is signed under, as far as EAS knows it. */
export type AppleTeam = Data.TaggedEnum<{
  Team: { readonly id: string };
  /** EAS holds no credentials for the app, as before they are set up. */
  NoCredentials: {};
  /** EAS holds credentials for the app, but neither they nor its app identifier name a team. */
  NoTeam: {};
}>;
export const AppleTeam = Data.taggedEnum<AppleTeam>();

/**
 * The signing identities EAS Build signs a project's apps with, read from the EAS credentials service through
 * Expo's API (the queries `eas credentials` runs). Read-only: it never selects keystore files or passwords.
 */
export interface ISigningCredentials {
  /**
   * Every keystore EAS holds for the Android package, whose fingerprints the domain's assetlinks.json must list. EAS
   * holds none until the package's first EAS Build generates one.
   */
  androidKeystores(input: { readonly projectId: string; readonly packageName: string }): EffectGen<AndroidKeystores, string>;
  /** The team of the iOS app with this bundle identifier, whose ID prefixes its app ID in apple-app-site-association. */
  appleTeam(input: { readonly projectId: string; readonly bundleIdentifier: string }): EffectGen<AppleTeam, string>;
}
