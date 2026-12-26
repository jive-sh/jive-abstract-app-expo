import { Effect, Option, String as Str, pipe } from "effect";
import { Headers, HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { INSTALL_LINKS_PATH, parsePublishedInstallLinks, type PublishedInstallLinks } from "../../native/install-links";
import { appExpoModules } from "../index";
import type { ISiteInstallLinks } from "./interface";

export class SiteInstallLinksImpl extends implementing(appExpoModules.SiteInstallLinks).uses(HttpClient.HttpClient) implements ISiteInstallLinks {
  *read(input: { readonly siteUrl: string }): EffectGen<Option.Option<PublishedInstallLinks>, string> {
    const url = new URL(INSTALL_LINKS_PATH, input.siteUrl).href;
    const response = yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(url)),
      Effect.mapError((e) => `Cannot read ${url}: ${e.message}`),
    );
    if (response.status === 404) return Option.none();
    const text = yield* pipe(
      response.text,
      Effect.mapError((e) => `Cannot read ${url}: ${e.message}`),
    );
    if (response.status !== 200) return yield* Effect.fail(`${url} answered HTTP ${response.status}: ${text.slice(0, 500)}`);
    // EAS Hosting answers a path the deployment lacks with the app's HTML page, 200, rather than a 404.
    const maybeContentType = Option.filter(Headers.get(response.headers, "content-type"), Str.isNonEmpty);
    if (!Option.exists(maybeContentType, (contentType) => /^application\/json\b/i.test(contentType))) {
      yield* Effect.log(
        `${url} answered ${Option.getOrElse(maybeContentType, () => "with no content type")}, not JSON, so this deployment serves no install-links.json yet`,
      );
      return Option.none();
    }
    return Option.some(
      yield* pipe(
        parsePublishedInstallLinks(text),
        Effect.mapError((reason) => `${url} is not an install-links.json: ${reason}`),
      ),
    );
  }
}
