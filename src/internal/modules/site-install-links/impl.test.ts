import { describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { effunct, type EffectGen } from "effective-modules";
import { appExpoModules } from "../index";
import { SiteInstallLinksImpl } from "./impl";

/** SiteInstallLinksImpl against a fake HTTP client; no request leaves the process. */

function test(name: string, body: () => EffectGen<void, any, never>) {
  buntest(name, async () => { await Effect.runPromise(effunct(body)()); });
}

const JSON_TYPE = "application/json";
/** What EAS Hosting answers for a path a deployment lacks: the app's page (seen on jive-sh.expo.app, 2026-12-10). */
const HTML_TYPE = "text/html";

function readWith(answer: { readonly status: number; readonly body: string; readonly contentType: string }) {
  const requested: Array<string> = [];
  const client = HttpClient.make((request, url) => Effect.sync(() => {
    requested.push(url.href);
    return HttpClientResponse.fromWeb(request, new Response(answer.body, { status: answer.status, headers: { "content-type": answer.contentType } }));
  }));
  return pipe(
    Effect.result(effunct(function* () {
      return yield* (yield* appExpoModules.SiteInstallLinks).read({ siteUrl: "https://my-app--staging.expo.app/" });
    })()),
    Effect.map((result) => ({ result, requested })),
    Effect.provide(pipe(SiteInstallLinksImpl.Layer, Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))),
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
    const { result, requested } = yield* readWith({ status: 200, body: JSON.stringify(served), contentType: JSON_TYPE });
    expect(requested).toEqual(["https://my-app--staging.expo.app/install-links.json"]);
    expect(result._tag === "Success" ? result.success : undefined).toEqual(Option.some({
      android: Option.some({ buildId: "0b2b654f", runtimeVersion: Option.some("0.8.0"), artifactUrl: Option.some("https://expo.dev/artifacts/eas/0b2b654f.apk") }),
      ios: Option.none(),
    }));
  });

  test("a file written before 0.9.0 decodes with no runtime version or APK", function* () {
    const { result } = yield* readWith({ status: 200, body: JSON.stringify({ android: { buildId: "b", url: "u" } }), contentType: `${JSON_TYPE}; charset=utf-8` });
    expect(result._tag === "Success" ? result.success : undefined).toEqual(Option.some({
      android: Option.some({ buildId: "b", runtimeVersion: Option.none(), artifactUrl: Option.none() }),
      ios: Option.none(),
    }));
  });

  test("a deployment without the file, which EAS Hosting answers with the app's HTML page and 200, reads as none", function* () {
    const { result } = yield* readWith({ status: 200, body: "<!doctype html><html><body><div id=\"root\"></div></body></html>", contentType: `${HTML_TYPE}; charset=utf-8` });
    expect(result._tag === "Success" ? result.success : undefined).toEqual(Option.none());
  });

  test("a host that answers a missing file with 404 reads as none", function* () {
    const { result } = yield* readWith({ status: 404, body: "Not Found", contentType: "text/plain" });
    expect(result._tag === "Success" ? result.success : undefined).toEqual(Option.none());
  });

  test("any other answer fails the read, so a deploy never skips the proof because the site misbehaved", function* () {
    const unavailable = yield* readWith({ status: 503, body: "Service Unavailable", contentType: HTML_TYPE });
    expect(unavailable.result._tag === "Failure" ? unavailable.result.failure : "").toContain("answered HTTP 503");
    const broken = yield* readWith({ status: 200, body: "{\"android\":", contentType: JSON_TYPE });
    expect(broken.result._tag === "Failure" ? broken.result.failure : "").toContain("is not an install-links.json: it is not JSON");
    const shape = yield* readWith({ status: 200, body: JSON.stringify({ android: { url: "u" } }), contentType: JSON_TYPE });
    expect(shape.result._tag === "Failure" ? shape.result.failure : "").toContain("is not an install-links.json");
  });
});
