import { afterAll, describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Effect, Fiber, FileSystem, Layer, Option, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { join } from "node:path";
import { effectTests, failureOf, replaceVariable } from "../../common/test-support.test";
import { Promotion } from "../../hosting/web-target";
import { AppExpoModules, appExpoModules } from "../index";
import type { ProcessInput, ProcessResult } from "../process/interface";
import { ProcessImpl } from "../process/impl";
import { EasImpl, UPDATE_EXPORT_DIR } from "./impl";

/**
 * EasImpl against eas-cli output recorded from a real project (see recorded/README.md): each test scripts what
 * the CLI prints and checks the arguments this module passed and what it made of the answer.
 */

const test = effectTests(buntest);

const recorded = (file: string) => Bun.file(join(import.meta.dir, "recorded", file)).text();

/** Runs `program` with eas answering each call from `answers`, in order, and returns the argv it was given. */
function withEas<A>(
  answers: ReadonlyArray<ProcessResult>,
  program: () => EffectGen<A, string, AppExpoModules.Eas>,
): Effect.Effect<{ readonly value: A; readonly calls: ReadonlyArray<ProcessInput> }, string> {
  const calls: Array<ProcessInput> = [];
  const process = ProcessImpl.mockLayer({
    *result(input: ProcessInput): EffectGen<ProcessResult, string> {
      calls.push(input);
      return yield* Option.match(Arr.get(answers, calls.length - 1), {
        onNone: () => Effect.fail(`unexpected eas call ${calls.length}: ${input.args.join(" ")}`),
        onSome: (answer) => Effect.succeed(answer),
      });
    },
  });
  const fileSystem = FileSystem.layerNoop({ exists: () => Effect.succeed(true) });
  return pipe(
    effunct(program)(),
    Effect.map((value) => ({ value, calls })),
    Effect.provide(pipe(EasImpl.Layer, Layer.provide(Layer.mergeAll(process, fileSystem)))),
  );
}

const ok = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
const argsOf = (calls: ReadonlyArray<ProcessInput>) => calls.map(({ args }) => args);

/** The recorded builds with some of their fields replaced. */
const recordedBuilds = (change: object) =>
  pipe(
    Effect.promise(() => recorded("build-list-in-progress.json")),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))))),
    Effect.map(Arr.map((build) => ({ ...build, ...change }))),
  );

const stagingDeploy = {
  exportDir: "dist/web/Staging",
  subdomain: "jive-abstract-app-expo-fixture",
  id: "repro-alias-1",
  promotion: Promotion.Alias({ alias: "staging" }),
  easEnvironment: "preview",
};

afterAll(replaceVariable({ name: "EXPO_TOKEN", value: "test-token" }));

const STAGING_DEPLOY_ARGS = [
  "deploy",
  "--export-dir",
  "dist/web/Staging",
  "--dev-domain",
  "jive-abstract-app-expo-fixture",
  "--environment",
  "preview",
  "--id",
  "repro-alias-1",
  "--alias",
  "staging",
  "--json",
  "--non-interactive",
];

describe("deployWeb", () => {
  test("deploys with the per-commit id and alias, and reports the alias URL", function* () {
    const { value, calls } = yield* withEas([ok(yield* Effect.promise(() => recorded("deploy-alias.json")))], function* () {
      return yield* (yield* appExpoModules.Eas).deployWeb(stagingDeploy);
    });
    expect(value).toEqual({ identifier: "repro-alias-1", url: "https://jive-abstract-app-expo-fixture--staging.expo.app" });
    expect(argsOf(calls)).toEqual([STAGING_DEPLOY_ARGS]);
  });

  test("on a rerun of the same commit, points the alias at the deployment that already exists", function* () {
    const existing: ProcessResult = { exitCode: 1, stdout: "", stderr: yield* Effect.promise(() => recorded("deploy-existing.stderr.txt")) };
    const { value, calls } = yield* withEas([existing, ok(yield* Effect.promise(() => recorded("deploy-alias.json")))], function* () {
      return yield* (yield* appExpoModules.Eas).deployWeb(stagingDeploy);
    });
    expect(value.url).toBe("https://jive-abstract-app-expo-fixture--staging.expo.app");
    expect(argsOf(calls)).toEqual([STAGING_DEPLOY_ARGS, ["deploy:alias", "--id", "repro-alias-1", "--alias", "staging", "--json", "--non-interactive"]]);
  });

  test("on a rerun of an unaliased preview, reuses the deployment without another call", function* () {
    const existing: ProcessResult = { exitCode: 1, stdout: "", stderr: yield* Effect.promise(() => recorded("deploy-existing.stderr.txt")) };
    const { value, calls } = yield* withEas([existing], function* () {
      return yield* (yield* appExpoModules.Eas).deployWeb({ ...stagingDeploy, promotion: Promotion.None() });
    });
    expect(value.url).toBe("https://jive-abstract-app-expo-fixture--repro-alias-1.expo.app/");
    expect(calls).toHaveLength(1);
  });

  test("fails with EAS's message on any other error", function* () {
    const result = yield* Effect.result(
      withEas([{ exitCode: 1, stdout: "", stderr: "Entity not authorized" }], function* () {
        return yield* (yield* appExpoModules.Eas).deployWeb(stagingDeploy);
      }),
    );
    expect(failureOf(result)).toContain("Entity not authorized");
  });

  test("fails when EAS reports no alias for a deployment that asked for one", function* () {
    for (const aliases of ["", ', "aliases": []']) {
      const result = yield* Effect.result(
        withEas([ok(`{ "identifier": "d", "url": "https://d.expo.app"${aliases} }`)], function* () {
          return yield* (yield* appExpoModules.Eas).deployWeb(stagingDeploy);
        }),
      );
      expect(failureOf(result)).toContain("EAS did not report the URL for its Alias promotion");
    }
  });
});

describe("findBuild", () => {
  const find = function* () {
    return yield* (yield* appExpoModules.Eas).findBuild({ platform: "android", profile: "staging", runtimeVersion: "1.0.0" });
  };

  test("finds a build still in progress, so no second one is started", function* () {
    const { value, calls } = yield* withEas([ok(yield* Effect.promise(() => recorded("build-list-in-progress.json")))], find);
    expect(value).toEqual(Option.some({ id: "41ff85c5-10d3-4adc-93a8-bfed79e7e629", status: "IN_PROGRESS", artifactUrl: Option.none() }));
    expect(argsOf(calls)).toEqual([
      ["build:list", "--platform", "android", "--build-profile", "staging", "--runtime-version", "1.0.0", "--limit", "10", "--json", "--non-interactive"],
    ]);
  });

  test("finds nothing when the only builds failed or were cancelled", function* () {
    const cancelled = JSON.stringify(yield* recordedBuilds({ status: "CANCELED" }));
    expect((yield* withEas([ok(cancelled)], find)).value).toEqual(Option.none());
    expect((yield* withEas([ok(yield* Effect.promise(() => recorded("build-list-empty.json")))], find)).value).toEqual(Option.none());
  });

  test("passes over a failed build for an older one that can be used", function* () {
    const builds = '[{ "id": "failed", "status": "ERRORED" }, { "id": "usable", "status": "FINISHED", "artifacts": { "buildUrl": "https://expo.dev/a.apk" } }]';
    expect((yield* withEas([ok(builds)], find)).value).toEqual(
      Option.some({ id: "usable", status: "FINISHED", artifactUrl: Option.some("https://expo.dev/a.apk") }),
    );
  });
});

describe("waitForBuild", () => {
  const wait = function* () {
    return yield* (yield* appExpoModules.Eas).waitForBuild({ buildId: "41ff85c5-10d3-4adc-93a8-bfed79e7e629" });
  };
  const viewed = (change: object) =>
    pipe(
      recordedBuilds(change),
      Effect.flatMap((builds) => Effect.fromOption(Arr.head(builds))),
      Effect.map((build) => ok(JSON.stringify(build))),
    );

  test("returns a finished build with its binary's download link", function* () {
    const finished = yield* viewed({ status: "FINISHED", artifacts: { buildUrl: "https://expo.dev/artifacts/eas/abc.apk" } });
    const { value, calls } = yield* withEas([finished], wait);
    expect(value).toEqual({
      id: "41ff85c5-10d3-4adc-93a8-bfed79e7e629",
      status: "FINISHED",
      artifactUrl: Option.some("https://expo.dev/artifacts/eas/abc.apk"),
    });
    expect(argsOf(calls)).toEqual([["build:view", "41ff85c5-10d3-4adc-93a8-bfed79e7e629", "--json"]]);
  });

  test("asks again every 30 seconds until the build finishes", function* () {
    const building = yield* viewed({ status: "IN_PROGRESS" });
    const finished = yield* viewed({ status: "FINISHED", artifacts: { buildUrl: "https://expo.dev/artifacts/eas/abc.apk" } });
    yield* pipe(
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(withEas([building, building, finished], wait), { startImmediately: true });
        yield* TestClock.adjust("59 seconds");
        expect(Option.isNone(Option.fromUndefinedOr(waiting.pollUnsafe()))).toBe(true);
        yield* TestClock.adjust("1 second");
        const { value, calls } = yield* Fiber.join(waiting);
        expect(value.artifactUrl).toEqual(Option.some("https://expo.dev/artifacts/eas/abc.apk"));
        expect(calls).toHaveLength(3);
      }),
      Effect.provide(TestClock.layer()),
    );
  });

  test("fails for a build that errored, and for a finished one with no download link", function* () {
    const failures = [
      { change: { status: "ERRORED" }, reason: "ended ERRORED; see its page on expo.dev" },
      { change: { status: "CANCELED" }, reason: "ended CANCELED; see its page on expo.dev" },
      { change: { status: "FINISHED", artifacts: {} }, reason: "finished without a download link" },
    ];
    for (const { change, reason } of failures) {
      expect(failureOf(yield* Effect.result(withEas([yield* viewed(change)], wait)))).toEndWith(reason);
    }
  });
});

test("an update bundles into its own folder, so it cannot delete the web exports", function* () {
  const { calls } = yield* withEas([ok("[]")], function* () {
    yield* (yield* appExpoModules.Eas).publishUpdate({
      platform: "android",
      channel: "staging",
      easEnvironment: "preview",
      message: "main@abc",
      variables: { EXPO_PUBLIC_ENVIRONMENT_LABEL: "Staging" },
    });
  });
  expect(argsOf(calls)).toEqual([
    [
      "update",
      "--platform",
      "android",
      "--channel",
      "staging",
      "--environment",
      "preview",
      "--message",
      "main@abc",
      "--input-dir",
      UPDATE_EXPORT_DIR,
      "--json",
      "--non-interactive",
    ],
  ]);
  expect(calls.map(({ env }) => env)).toEqual([{ EXPO_PUBLIC_ENVIRONMENT_LABEL: "Staging" }]);
});
