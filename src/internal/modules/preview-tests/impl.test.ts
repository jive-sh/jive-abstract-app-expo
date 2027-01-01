import { describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Clock, Effect, Fiber, FileSystem, Layer, Option, Result, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { effectTests, failureOf } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { WebE2eImpl } from "../web-e2e/impl";
import { PreviewTestsImpl, READS } from "./impl";

/**
 * PreviewTestsImpl against a fake preview and a fake test run, with a test clock for the time between reads. What the tests
 * are run with is tested with WebE2eImpl, and test/hook-calls.test.ts runs a whole deploy over HTTP and real processes.
 */

const test = effectTests(buntest);

const PREVIEW_URL = "https://my-app--pr-42-1a2b3c4d.expo.app/";

/** The HTTP status a read of the preview is answered with, or an answer that never comes. */
type Answer = Effect.Effect<number>;
const OK: Answer = Effect.succeed(200);
/** What EAS answers for an address it doesn't serve yet. */
const NOT_YET: Answer = Effect.succeed(404);

interface World {
  /** What the app's e2e folder holds, folders included, as a recursive listing gives it; none without the folder. */
  readonly maybeE2eFolder: Option.Option<ReadonlyArray<string>>;
  /** What the preview answers, read by read; the last answer stands for every later read. */
  readonly answers: Arr.NonEmptyReadonlyArray<Answer>;
  /** How the app's tests end. */
  readonly testRun: Effect.Effect<void, string>;
}
const GOOD: World = {
  maybeE2eFolder: Option.some(["support", "support/browser.ts", "signIn.e2e.ts", "signIn.preview.ts", "pay.preview.ts"]),
  answers: [OK],
  testRun: Effect.void,
};
const FILES = ["e2e/pay.preview.ts", "e2e/signIn.preview.ts"];

/** Runs the preview's tests in `world`, returning how that ended, when the preview was read, and what the tests were run with. */
function running(world: World) {
  const reads: Array<{ readonly url: string; readonly at: number }> = [];
  const testRuns: Array<{ readonly files: ReadonlyArray<string>; readonly previewUrl: string }> = [];
  let stopped = 0;
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const answer = Option.getOrElse(Arr.get(world.answers, reads.length), () => Arr.lastNonEmpty(world.answers));
      reads.push({ url: url.href, at: yield* Clock.currentTimeMillis });
      return HttpClientResponse.fromWeb(request, new Response("<!doctype html>", { status: yield* answer }));
    }),
  );
  const fileSystem = FileSystem.layerNoop({
    exists: (path) => Effect.succeed(path === "e2e" && Option.isSome(world.maybeE2eFolder)),
    readDirectory: () => Effect.succeed([...Option.getOrThrow(world.maybeE2eFolder)]),
  });
  const webE2e = WebE2eImpl.mockLayer({
    *runOnPreview(input): EffectGen<void, string> {
      testRuns.push(input);
      yield* pipe(
        world.testRun,
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            stopped += 1;
          }),
        ),
      );
    },
  });
  return pipe(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          effunct(function* () {
            yield* (yield* appExpoModules.PreviewTests).run({ previewUrl: PREVIEW_URL });
          })(),
        ),
      );
      while (Option.isNone(Option.fromUndefinedOr(fiber.pollUnsafe()))) {
        yield* TestClock.adjust("10 seconds");
        yield* Effect.yieldNow;
      }
      return { result: yield* Fiber.join(fiber), reads, testRuns, stopped };
    }),
    Effect.provide(pipe(PreviewTestsImpl.Layer, Layer.provide(webE2e), Layer.provide(fileSystem), Layer.provide(Layer.succeed(HttpClient.HttpClient, client)))),
    Effect.provide(TestClock.layer()),
  );
}

const secondsSinceFirst = (reads: ReadonlyArray<{ readonly at: number }>) =>
  reads.map(({ at }) => (at - Option.getOrThrow(Option.map(Arr.head(reads), (first) => first.at))) / 1000);

describe("run", () => {
  test("runs every test of the preview once, with its address, and none that the audit runs", function* () {
    const { result, reads, testRuns } = yield* running(GOOD);
    expect(Result.isSuccess(result)).toBe(true);
    expect(reads.map(({ url }) => url)).toEqual([PREVIEW_URL]);
    expect(testRuns).toEqual([{ files: FILES, previewUrl: PREVIEW_URL }]);
  });

  test("does nothing, not even read the preview, for an app with no such file or no e2e folder", function* () {
    for (const maybeE2eFolder of [Option.some(["app.e2e.ts"]), Option.none()]) {
      const { result, reads, testRuns } = yield* running({ ...GOOD, maybeE2eFolder });
      expect(Result.isSuccess(result)).toBe(true);
      expect(reads).toEqual([]);
      expect(testRuns).toEqual([]);
    }
  });

  test("waits for an address that EAS doesn't serve yet", function* () {
    const { result, reads, testRuns } = yield* running({ ...GOOD, answers: [NOT_YET, NOT_YET, OK] });
    expect(Result.isSuccess(result)).toBe(true);
    expect(secondsSinceFirst(reads)).toEqual([0, 10, 20]);
    expect(testRuns).toHaveLength(1);
  });

  test("fails after five minutes of a preview that isn't served, running no test", function* () {
    const { result, reads, testRuns } = yield* running({ ...GOOD, answers: [NOT_YET] });
    expect(failureOf(result)).toBe(`The preview is deployed, but ${PREVIEW_URL} still can't be tested after 31 reads, 10s apart: it answered HTTP 404`);
    expect(reads).toHaveLength(READS);
    expect(secondsSinceFirst(reads).slice(-1)).toEqual([300]);
    expect(testRuns).toEqual([]);
  });

  test("fails for a preview that never answers, instead of holding the deploy", function* () {
    const { result, reads, testRuns } = yield* running({ ...GOOD, answers: [Effect.never] });
    expect(failureOf(result)).toEndWith("it did not answer within 10s");
    expect(reads).toHaveLength(READS);
    expect(testRuns).toEqual([]);
  });

  test("fails when a test fails, and doesn't run it again", function* () {
    const { result, testRuns } = yield* running({ ...GOOD, testRun: Effect.fail("bun test exited with code 1") });
    expect(failureOf(result)).toBe(`The preview is deployed at ${PREVIEW_URL}, but the app's test of it failed: bun test exited with code 1`);
    expect(testRuns).toHaveLength(1);
  });

  test("stops tests that hang after ten minutes, and fails", function* () {
    const { result, testRuns, stopped } = yield* running({ ...GOOD, testRun: Effect.never });
    expect(failureOf(result)).toBe(
      `The preview is deployed at ${PREVIEW_URL}, but the app's test of it failed: ${FILES.join(", ")} did not finish within 10m, so it was stopped`,
    );
    expect(testRuns).toHaveLength(1);
    expect(stopped).toBe(1);
  });
});
