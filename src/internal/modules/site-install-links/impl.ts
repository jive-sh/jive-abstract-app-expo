import { Effect, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { INSTALL_LINKS_PATH, parsePublishedInstallLinks, type PublishedInstallLinks } from "../../native/install-links";
import { appExpoModules } from "../index";
import type { ISiteInstallLinks } from "./interface";

export class SiteInstallLinksImpl extends implementing(appExpoModules.SiteInstallLinks).uses(appExpoModules.SiteFiles) implements ISiteInstallLinks {
  *read({ siteUrl }: { readonly siteUrl: string }): EffectGen<Option.Option<PublishedInstallLinks>, string> {
    const maybeText = yield* this.dependencies.SiteFiles.readJson({ siteUrl, path: INSTALL_LINKS_PATH });
    if (Option.isNone(maybeText)) return Option.none();
    return Option.some(
      yield* pipe(
        parsePublishedInstallLinks(maybeText.value),
        Effect.mapError((reason) => `${new URL(INSTALL_LINKS_PATH, siteUrl).href} is not an install-links.json: ${reason}`),
      ),
    );
  }
}
