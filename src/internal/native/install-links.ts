import { Effect, Schema, SchemaIssue, pipe } from "effect";
import type { NativePlatform } from "../public/manifest";

/**
 * Where each internally distributed native app installs from, served by every web export so the web app can show
 * it (a QR code on a computer, a link on a phone) and an installed app can tell that a build newer than its own
 * exists and fetch it. An internal build's page on expo.dev installs the app for anyone with its URL
 * (https://docs.expo.dev/build/internal-distribution/), and its binary downloads from `artifactUrl` the same way. The
 * build is the newest of the environment's profile for the app's runtime version, which the deploy has just found or
 * started and waited for. Store builds install from the stores, so `"distribution": "store"` writes no file.
 */
export const INSTALL_LINKS_PATH = "install-links.json";

export interface InstallLink {
  readonly buildId: string;
  /** The build's page on expo.dev. */
  readonly url: string;
  /** The runtime version the build runs, which over-the-air updates are matched on. */
  readonly runtimeVersion: string;
  /** Where the build's binary (an APK) downloads from. */
  readonly artifactUrl: string;
}

export type InstallLinks = Partial<Record<NativePlatform, InstallLink>>;

export function buildPageUrl(input: { readonly owner: string; readonly slug: string; readonly buildId: string }): string {
  return `https://expo.dev/accounts/${encodeURIComponent(input.owner)}/projects/${encodeURIComponent(input.slug)}/builds/${encodeURIComponent(input.buildId)}`;
}

export function renderInstallLinks(links: InstallLinks): string {
  return `${JSON.stringify(links, null, 2)}\n`;
}

/**
 * install-links.json as a site serves it. Files written before 0.9.0 of this abstract name neither the runtime version
 * nor the APK, so both may be missing; fields this abstract doesn't write are ignored.
 */
const PublishedLink = Schema.Struct({
  buildId: Schema.NonEmptyString,
  runtimeVersion: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  artifactUrl: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
});
const PublishedInstallLinksSchema = Schema.Struct({
  android: Schema.OptionFromOptionalKey(PublishedLink),
  ios: Schema.OptionFromOptionalKey(PublishedLink),
});
export type PublishedInstallLinks = typeof PublishedInstallLinksSchema.Type;
export type PublishedLink = typeof PublishedLink.Type;

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** Decodes the text of a served install-links.json, failing with a readable reason when it is not one. */
export function parsePublishedInstallLinks(text: string): Effect.Effect<PublishedInstallLinks, string> {
  return pipe(
    Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => "it is not JSON" }),
    Effect.flatMap((json) => pipe(
      Schema.decodeUnknownEffect(PublishedInstallLinksSchema, { onExcessProperty: "ignore" })(json),
      Effect.mapError((e) => formatSchemaError(e.issue)),
    )),
  );
}
