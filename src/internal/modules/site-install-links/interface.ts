import type { Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { PublishedInstallLinks } from "../../native/install-links";

/** The install-links.json an environment's site serves right now, which installed apps compare themselves with. */
export interface ISiteInstallLinks {
  /**
   * Reads `install-links.json` from the site at `siteUrl`. None when the deployment serves none, as before the
   * environment's first native deploy: EAS Hosting then answers 200 with the app's HTML page, and other hosts 404.
   * Fails when the site can't be reached, answers another status, or serves JSON that isn't an install-links.json.
   */
  read(input: { readonly siteUrl: string }): EffectGen<Option.Option<PublishedInstallLinks>, string>;
}
