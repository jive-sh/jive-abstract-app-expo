import { describe, expect, test as buntest } from "bun:test";
import { Effect, FileSystem, Layer, Option, Result, pipe } from "effect";
import { effectTests } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { ProcessImpl } from "../process/impl";
import type { ProcessInput } from "../process/interface";
import { MaestroImpl, buildMaestroTestArgs } from "./impl";

const test = effectTests(buntest);

describe("buildMaestroTestArgs", () => {
  test("places --platform before test, passes -e APP_ID when present, and lists every flow", function* () {
    expect(
      buildMaestroTestArgs({
        platform: "android",
        flows: ["e2e/native/home.yaml", "e2e/native/android/passkey.yaml"],
        maybeAppId: Option.some("sh.jive.app"),
      }),
    ).toEqual(["--platform", "android", "test", "-e", "APP_ID=sh.jive.app", "e2e/native/home.yaml", "e2e/native/android/passkey.yaml"]);

    expect(
      buildMaestroTestArgs({
        platform: "ios",
        flows: ["e2e/native/home.yaml"],
        maybeAppId: Option.none(),
      }),
    ).toEqual(["--platform", "ios", "test", "e2e/native/home.yaml"]);
  });
});

function makeMaestroLayer(input: {
  readonly existingPaths: ReadonlySet<string>;
  readonly commands: Array<ProcessInput>;
  readonly versionOutput: Result.Result<string, string>;
  readonly runResult: Result.Result<void, string>;
}) {
  const fs = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(input.existingPaths.has(path)),
  });
  const processMock = ProcessImpl.mockLayer({
    *output(cmd: ProcessInput) {
      input.commands.push(cmd);
      return yield* Effect.fromResult(input.versionOutput);
    },
    *run(cmd: ProcessInput) {
      input.commands.push(cmd);
      yield* Effect.fromResult(input.runResult);
    },
  });
  return pipe(MaestroImpl.Layer, Layer.provide(processMock), Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)));
}

function withEnv(overrides: Readonly<Record<string, string>>, run: () => Effect.Effect<void, string>): Effect.Effect<void, string> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = new Map<string, Option.Option<string>>();
      for (const [key, value] of Object.entries(overrides)) {
        saved.set(key, Option.fromUndefinedOr(process.env[key]));
        process.env[key] = value;
      }
      return saved;
    }),
    run,
    (saved) =>
      Effect.sync(() => {
        for (const [key, maybePrevious] of saved) {
          Option.match(maybePrevious, {
            onNone: () => {
              delete process.env[key];
            },
            onSome: (value) => {
              process.env[key] = value;
            },
          });
        }
      }),
  );
}

describe("MaestroImpl", () => {
  test("resolves maestro from ~/.maestro/bin/maestro, checks --version, and runs the selected flows", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeMaestroLayer({
      existingPaths: new Set(["/fake/home/.maestro/bin/maestro"]),
      commands,
      versionOutput: Result.succeed("1.39.0\n"),
      runResult: Result.void,
    });
    yield* withEnv({ PATH: "/fake/bin", HOME: "/fake/home" }, () =>
      pipe(
        Effect.gen(function* () {
          yield* (yield* appExpoModules.Maestro).runFlows({
            platform: "android",
            flows: ["e2e/native/home.yaml"],
            maybeAppId: Option.some("com.example.app"),
          });
        }),
        Effect.provide(layer),
      ),
    );
    expect(commands.map(({ command, args }) => ({ command, args }))).toEqual([
      { command: "/fake/home/.maestro/bin/maestro", args: ["--version"] },
      { command: "/fake/home/.maestro/bin/maestro", args: ["--platform", "android", "test", "-e", "APP_ID=com.example.app", "e2e/native/home.yaml"] },
    ]);
  });

  test("fails closed with install instructions when Maestro CLI is not found", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeMaestroLayer({
      existingPaths: new Set(),
      commands,
      versionOutput: Result.succeed("1.39.0\n"),
      runResult: Result.void,
    });
    const result = yield* Effect.result(
      withEnv({ PATH: "/fake/bin", HOME: "/fake/home" }, () =>
        pipe(
          Effect.gen(function* () {
            yield* (yield* appExpoModules.Maestro).runFlows({
              platform: "ios",
              flows: ["e2e/native/home.yaml"],
              maybeAppId: Option.none(),
            });
          }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(commands).toEqual([]);
    expect(result).toEqual(
      Result.fail(
        "Maestro CLI was not found on PATH or at /fake/home/.maestro/bin/maestro; install Maestro (https://docs.maestro.dev/getting-started/installing-maestro) to run ios native E2E flows: e2e/native/home.yaml",
      ),
    );
  });

  test("propagates non-zero maestro test failure with platform and flow names", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeMaestroLayer({
      existingPaths: new Set(["/fake/bin/maestro"]),
      commands,
      versionOutput: Result.succeed("1.39.0\n"),
      runResult: Result.fail("maestro exited with code 1"),
    });
    const result = yield* Effect.result(
      withEnv({ PATH: "/fake/bin", HOME: "/fake/home" }, () =>
        pipe(
          Effect.gen(function* () {
            yield* (yield* appExpoModules.Maestro).runFlows({
              platform: "android",
              flows: ["e2e/native/home.yaml"],
              maybeAppId: Option.some("com.example.app"),
            });
          }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(result).toEqual(Result.fail("maestro (android) E2E failed for e2e/native/home.yaml: maestro exited with code 1"));
  });

  test("does nothing when flows is empty", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeMaestroLayer({
      existingPaths: new Set(),
      commands,
      versionOutput: Result.succeed("1.39.0\n"),
      runResult: Result.void,
    });
    yield* pipe(
      Effect.gen(function* () {
        yield* (yield* appExpoModules.Maestro).runFlows({ platform: "android", flows: [], maybeAppId: Option.none() });
      }),
      Effect.provide(layer),
    );
    expect(commands).toEqual([]);
  });
});
