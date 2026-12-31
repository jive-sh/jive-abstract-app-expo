import { describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import { effectTests, failureOf } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { SiteFilesImpl } from "../site-files/impl";
import { SiteInstallLinksImpl } from "./impl";

/** SiteInstallLinksImpl and the SiteFilesImpl it reads with against a fake HTTP client; no request leaves the process. */

const test = effectTests(buntest);

const JSON_TYPE = { "content-type": "application/json" };
/** What EAS Hosting answers for a path a deployment lacks: the app's page (seen on jive-sh.expo.app, 2026-12-10). */
const HTML_TYPE = { "content-type": "text/html; charset=utf-8" };

function readWith(answer: { readonly status: number; readonly body: string; readonly headers: Readonly<Record<string, string>> }) {
  const requested: Array<string> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requested.push(url.href);
      // A body of bytes, since Response gives one of text a content type of its own.
      return HttpClientResponse.fromWeb(request, new Response(new TextEncoder().encode(answer.body), { status: answer.status, headers: answer.headers }));
    }),
  );
  return pipe(
    Effect.result(
      effunct(function* () {
        return yield* (yield* appExpoModules.SiteInstallLinks).read({ siteUrl: "https://my-app--staging.expo.app/" });
      })(),
    ),
    Effect.map((result) => ({ result, requested })),
    Effect.provide(pipe(SiteInstallLinksImpl.Layer, Layer.provide(SiteFilesImpl.Layer), Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))),
  );
}

const served = {
  android: {
    buildId: "0b2b654f",
    url: "https://expo.dev/accounts/jive-sh/projects/jive-sh/builds/0b2b654f",
    runtimeVersion: "0.8.0",
    artifactUrl: "https://expo.dev/artifacts/eas/0b2b654f.apk",
  },
};

describe("read", () => {
  test("reads install-links.json at the site's root and decodes each platform's link", function* () {
    const { result, requested } = yield* readWith({ status: 200, body: JSON.stringify(served), headers: JSON_TYPE });
    expect(requested).toEqual(["https://my-app--staging.expo.app/install-links.json"]);
    expect(result).toEqual(
      Result.succeed(
        Option.some({
          android: Option.some({
            buildId: "0b2b654f",
            url: Option.some("https://expo.dev/accounts/jive-sh/projects/jive-sh/builds/0b2b654f"),
            runtimeVersion: Option.some("0.8.0"),
            artifactUrl: Option.some("https://expo.dev/artifacts/eas/0b2b654f.apk"),
          }),
          ios: Option.none(),
        }),
      ),
    );
  });

  test("a file written before 0.9.0 decodes with no runtime version or APK", function* () {
    const { result } = yield* readWith({
      status: 200,
      body: JSON.stringify({ android: { buildId: "b", url: "u" } }),
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    expect(result).toEqual(
      Result.succeed(
        Option.some({
          android: Option.some({ buildId: "b", url: Option.some("u"), runtimeVersion: Option.none(), artifactUrl: Option.none() }),
          ios: Option.none(),
        }),
      ),
    );
  });

  test("a deployment without the file, which EAS Hosting answers with the app's HTML page and 200, reads as none", function* () {
    const { result } = yield* readWith({ status: 200, body: '<!doctype html><html><body><div id="root"></div></body></html>', headers: HTML_TYPE });
    expect(result).toEqual(Result.succeed(Option.none()));
  });

  test("an answer that doesn't say it is JSON reads as none, even without a content type", function* () {
    for (const headers of [{}, { "content-type": "" }]) {
      const { result } = yield* readWith({ status: 200, body: JSON.stringify(served), headers });
      expect(result).toEqual(Result.succeed(Option.none()));
    }
  });

  test("a host that answers a missing file with 404 reads as none", function* () {
    const { result } = yield* readWith({ status: 404, body: "Not Found", headers: { "content-type": "text/plain" } });
    expect(result).toEqual(Result.succeed(Option.none()));
  });

  test("any other answer fails the read, so a deploy never skips the proof because the site misbehaved", function* () {
    const unavailable = yield* readWith({ status: 503, body: "Service Unavailable", headers: HTML_TYPE });
    expect(failureOf(unavailable.result)).toContain("answered HTTP 503");
    const broken = yield* readWith({ status: 200, body: '{"android":', headers: JSON_TYPE });
    expect(failureOf(broken.result)).toContain("is not an install-links.json: it is not JSON");
    const shape = yield* readWith({ status: 200, body: JSON.stringify({ android: { url: "u" } }), headers: JSON_TYPE });
    expect(failureOf(shape.result)).toContain("is not an install-links.json: Missing key");
  });
});
