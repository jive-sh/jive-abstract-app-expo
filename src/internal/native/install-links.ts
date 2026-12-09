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
