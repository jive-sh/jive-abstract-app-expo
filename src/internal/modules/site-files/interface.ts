import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** The files an environment's site serves right now, read with no credential, as a browser or a phone reads them. */
export interface ISiteFiles {
  /**
   * The text of the JSON file at `path` on the site at `siteUrl`. None when the deployment serves none: EAS Hosting then
   * answers 200 with the app's HTML page, and other hosts 404. Fails when the site can't be reached or answers another
   * status.
   */
  readJson(input: { readonly siteUrl: string; readonly path: string }): EffectGen<Option.Option<string>, string>;
}
