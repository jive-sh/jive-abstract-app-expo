import { describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Clock, Effect, Fiber, Layer, Option, Record, Result, pipe } from "effect";
import { Headers, HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { effectTests, failureOf } from "../../common/test-support.test";
import { ASSET_LINKS_PATH, renderAssetLinks } from "../../linking/well-known";
import { INSTALL_LINKS_PATH, renderInstallLinks, type InstallLink, type InstallLinks } from "../../native/install-links";
import { appExpoModules } from "../index";
import { SiteFilesImpl } from "../site-files/impl";
import { SiteInstallLinksImpl } from "../site-install-links/impl";
import { LiveSiteCheckImpl, READS } from "./impl";
import type { LiveSite } from "./interface";

/**
 * LiveSiteCheckImpl against a fake site and a fake expo.dev, with a test clock for the time between reads. Which HTTP
 * answers mean that a site serves no file is tested with SiteInstallLinksImpl, and test/hook-calls.test.ts runs the check
 * over HTTP.
 */

const test = effectTests(buntest);

const CERTIFICATE = Array.from({ length: 32 }, () => "AB").join(":");
const OTHER_CERTIFICATE = Array.from({ length: 32 }, () => "CD").join(":");
const PACKAGE = "com.example.app";
const linkTo = (buildId: string): InstallLink => ({
  buildId,
  url: `https://expo.dev/accounts/example/projects/my-app/builds/${buildId}`,
  runtimeVersion: "1.0.0",
  artifactUrl: `https://expo.dev/artifacts/eas/${buildId}.apk`,
});
const NEW_LINKS: InstallLinks = new Map([["android", linkTo("new-build")]]);
const OLD_LINKS: InstallLinks = new Map([["android", linkTo("old-build")]]);

const RELEASE: LiveSite = {
  siteUrl: "https://app.example.com/",
  maybeAndroidSigning: Option.some({ packageName: PACKAGE, sha256Fingerprints: [CERTIFICATE] }),
  installLinks: NEW_LINKS,
};
const ASSET_LINKS_URL = "https://app.example.com/.well-known/assetlinks.json";
const INSTALL_LINKS_URL = "https://app.example.com/install-links.json";
const APK_URL = "https://expo.dev/artifacts/eas/new-build.apk";

/** What reading a file of the site comes to. */
type Answer = Effect.Effect<Option.Option<string>, string>;
const json = (text: string): Answer => Effect.succeedSome(text);
const NO_FILE: Answer = Effect.succeedNone;
const assetLinksOf = (...sha256Fingerprints: ReadonlyArray<string>) => json(renderAssetLinks({ packageName: PACKAGE, sha256Fingerprints }));

interface World {
  /** What each file of the site answers, read by read; the last answer stands for every later read. */
  readonly files: Readonly<Record<string, Arr.NonEmptyReadonlyArray<Answer>>>;
  /** What expo.dev answers a request for the APK. */
  readonly apkStatus: number;
}
/** expo.dev answers 206 for the one byte the check asks for (seen 2026-12-31). */
const GOOD: World = {
  files: { [ASSET_LINKS_PATH]: [assetLinksOf(CERTIFICATE)], [INSTALL_LINKS_PATH]: [json(renderInstallLinks(NEW_LINKS))] },
  apkStatus: 206,
};
const serving = (path: string, ...answers: Arr.NonEmptyReadonlyArray<Answer>): World => ({ ...GOOD, files: { ...GOOD.files, [path]: answers } });

/** Checks `release` against `world`, returning how it ended, each address read in order, and when. */
function checking({ release, world }: { readonly release: LiveSite; readonly world: World }) {
  const reads: Array<{ readonly url: string; readonly at: number }> = [];
  const ranges: Array<Option.Option<string>> = [];
  const siteFiles = SiteFilesImpl.mockLayer({
    *readJson({ siteUrl, path }): EffectGen<Option.Option<string>, string> {
      const url = new URL(path, siteUrl).href;
      const earlier = reads.filter((read) => read.url === url).length;
      reads.push({ url, at: yield* Clock.currentTimeMillis });
      const answers = Option.getOrThrow(Record.get(world.files, path));
      return yield* Option.getOrElse(Arr.get(answers, earlier), () => Arr.lastNonEmpty(answers));
    },
  });
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      reads.push({ url: url.href, at: yield* Clock.currentTimeMillis });
      ranges.push(Headers.get(request.headers, "range"));
      return HttpClientResponse.fromWeb(request, new Response("P", { status: world.apkStatus }));
    }),
  );
  return pipe(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          effunct(function* () {
            yield* (yield* appExpoModules.LiveSiteCheck).prove(release);
          })(),
        ),
      );
      while (Option.isNone(Option.fromUndefinedOr(fiber.pollUnsafe()))) {
        yield* TestClock.adjust("10 seconds");
        yield* Effect.yieldNow;
      }
      return { result: yield* Fiber.join(fiber), reads, ranges };
    }),
    Effect.provide(
      pipe(
        LiveSiteCheckImpl.Layer,
        Layer.provide(SiteInstallLinksImpl.Layer),
        Layer.provide(siteFiles),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      ),
    ),
    Effect.provide(TestClock.layer()),
  );
}

/** Why a site that never changes fails the release. */
const problemOf = (world: World, release = RELEASE) => Effect.map(checking({ release, world }), ({ result }) => failureOf(result));
const urlsOf = (reads: ReadonlyArray<{ readonly url: string }>) => reads.map(({ url }) => url);
/** The seconds between one read of assetlinks.json, which each round starts with, and the next. */
const secondsBetweenRounds = (reads: ReadonlyArray<{ readonly url: string; readonly at: number }>) => {
  const rounds = reads.filter(({ url }) => url === ASSET_LINKS_URL);
  return Arr.zipWith(Arr.drop(rounds, 1), rounds, (later, earlier) => (later.at - earlier.at) / 1000);
};

describe("prove", () => {
  test("passes when the site lists the certificate and links to the build, and the build downloads", function* () {
    const { result, reads, ranges } = yield* checking({ release: RELEASE, world: GOOD });
    expect(Result.isSuccess(result)).toBe(true);
    expect(urlsOf(reads)).toEqual([ASSET_LINKS_URL, INSTALL_LINKS_URL, APK_URL]);
    expect(ranges).toEqual([Option.some("bytes=0-0")]);
  });

  test("reads only what the app has: no assetlinks.json without a domain, no install link for a store build", function* () {
    const withoutDomain = yield* checking({ release: { ...RELEASE, maybeAndroidSigning: Option.none() }, world: GOOD });
    expect(Result.isSuccess(withoutDomain.result)).toBe(true);
    expect(urlsOf(withoutDomain.reads)).toEqual([INSTALL_LINKS_URL, APK_URL]);
    const storeBuild = yield* checking({ release: { ...RELEASE, installLinks: new Map() }, world: GOOD });
    expect(Result.isSuccess(storeBuild.result)).toBe(true);
    expect(urlsOf(storeBuild.reads)).toEqual([ASSET_LINKS_URL]);
  });

  test("a certificate counts beside others and beside statements about a website", function* () {
    const website = { relation: ["delegate_permission/common.get_login_creds"], target: { namespace: "web", site: "https://example.com" } };
    const app = { relation: [], target: { namespace: "android_app", package_name: PACKAGE, sha256_cert_fingerprints: [OTHER_CERTIFICATE, CERTIFICATE] } };
    const { result } = yield* checking({ release: RELEASE, world: serving(ASSET_LINKS_PATH, json(JSON.stringify([website, app]))) });
    expect(Result.isSuccess(result)).toBe(true);
  });

  test("reads again while the CDN serves the deployment before this one, and passes once it serves this one", function* () {
    const files = {
      [ASSET_LINKS_PATH]: [NO_FILE, assetLinksOf(CERTIFICATE)] as const,
      [INSTALL_LINKS_PATH]: [json(renderInstallLinks(OLD_LINKS)), json(renderInstallLinks(NEW_LINKS))] as const,
    };
    const { result, reads } = yield* checking({ release: RELEASE, world: { ...GOOD, files } });
    expect(Result.isSuccess(result)).toBe(true);
    expect(urlsOf(reads)).toEqual([ASSET_LINKS_URL, ASSET_LINKS_URL, INSTALL_LINKS_URL, ASSET_LINKS_URL, INSTALL_LINKS_URL, APK_URL]);
    expect(secondsBetweenRounds(reads)).toEqual([20, 20]);
  });

  test("gives up after five minutes, saying what was expected, what the site served and the address", function* () {
    const { result, reads } = yield* checking({ release: RELEASE, world: serving(ASSET_LINKS_PATH, assetLinksOf(OTHER_CERTIFICATE)) });
    expect(failureOf(result)).toBe(
      `The release is published, but the live site is still wrong after 16 reads, 20s apart: ${ASSET_LINKS_URL} should list the certificate ${PACKAGE} is signed with (SHA-256 ${CERTIFICATE}), but it lists only ${OTHER_CERTIFICATE} for that app`,
    );
    expect(reads).toHaveLength(READS);
    expect(secondsBetweenRounds(reads)).toEqual(Array.from({ length: READS - 1 }, () => 20));
  });

  test("fails when assetlinks.json is missing, broken or unreadable, or lists nothing for the app", function* () {
    const otherApp = renderAssetLinks({ packageName: "com.example.other", sha256Fingerprints: [CERTIFICATE] });
    const problems = [
      { answer: NO_FILE, problem: "but the site serves no such file: it answered HTTP 404 or something other than JSON" },
      { answer: json("[]"), problem: "but it lists none for that app" },
      { answer: json(otherApp), problem: "but it lists none for that app" },
      { answer: json("[{"), problem: `${ASSET_LINKS_URL} is not an assetlinks.json: it is not JSON` },
      { answer: json("{}"), problem: `${ASSET_LINKS_URL} is not an assetlinks.json: Expected array` },
      { answer: Effect.fail(`${ASSET_LINKS_URL} answered HTTP 503: Unavailable`), problem: `${ASSET_LINKS_URL} answered HTTP 503: Unavailable` },
    ];
    for (const { answer, problem } of problems) expect(yield* problemOf(serving(ASSET_LINKS_PATH, answer))).toEndWith(problem);
  });

  test("names only the certificates that are missing, when EAS holds several keystores", function* () {
    const release = { ...RELEASE, maybeAndroidSigning: Option.some({ packageName: PACKAGE, sha256Fingerprints: [CERTIFICATE, OTHER_CERTIFICATE] }) };
    expect(yield* problemOf(GOOD, release)).toEndWith(`is signed with (SHA-256 ${OTHER_CERTIFICATE}), but it lists only ${CERTIFICATE} for that app`);
  });

  test("fails when the page has no install link to show, or another build's", function* () {
    const expected = `${INSTALL_LINKS_URL} should link to https://expo.dev/accounts/example/projects/my-app/builds/new-build to install the android app`;
    const problems = [
      { answer: NO_FILE, problem: `${INSTALL_LINKS_URL} should hold the install links the page shows, but the site serves no such file` },
      { answer: json("{}"), problem: `${expected}, but it has no android link` },
      { answer: json('{ "android": { "buildId": "new-build" } }'), problem: `${expected}, but it has no android link` },
      {
        answer: json(renderInstallLinks(OLD_LINKS)),
        problem: `${expected}, but it links to https://expo.dev/accounts/example/projects/my-app/builds/old-build`,
      },
    ];
    for (const { answer, problem } of problems) expect(yield* problemOf(serving(INSTALL_LINKS_PATH, answer))).toContain(problem);
  });

  test("fails when the build the page links to no longer downloads", function* () {
    // expo.dev answers 400 for a build that isn't there (seen 2026-12-31).
    expect(yield* problemOf({ ...GOOD, apkStatus: 400 })).toContain(
      `${APK_URL} should download android build new-build, which the site links to, but it answered HTTP 400. EAS expires internal builds after 90 days`,
    );
  });

  test("a site that never answers fails too, instead of holding the deploy", function* () {
    expect(yield* problemOf(serving(ASSET_LINKS_PATH, Effect.never))).toEndWith("reading https://app.example.com/ and the builds it links to took over 30s");
  });

  test("fails at once, reading nothing, when EAS reports no certificate for the app", function* () {
    const release = { ...RELEASE, maybeAndroidSigning: Option.some({ packageName: PACKAGE, sha256Fingerprints: [] }) };
    const { result, reads } = yield* checking({ release, world: GOOD });
    expect(failureOf(result)).toStartWith(`The release is published, but EAS reports no signing certificate for ${PACKAGE}, so ${ASSET_LINKS_URL} can't list`);
    expect(reads).toEqual([]);
  });
});
