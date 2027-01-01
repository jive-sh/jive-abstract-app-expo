import { expect, test as buntest } from "bun:test";
import { Effect, Layer, Logger, PlatformError, Result, Sink, Stream, pipe } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { BunChildProcessSpawner, BunFileSystem, BunPath } from "@effect/platform-bun";
import { effectTests, failureOf, replaceVariable } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { ProcessImpl } from "./impl";

const test = effectTests(buntest);

const layer = pipe(ProcessImpl.Layer, Layer.provide(BunChildProcessSpawner.layer), Layer.provide(BunFileSystem.layer), Layer.provide(BunPath.layer));

test("background reports the exit code of a command that exits on its own, as an emulator does when it can't start", function* () {
  const exitCode = yield* pipe(
    Effect.gen(function* () {
      const started = yield* (yield* appExpoModules.Process).background({ command: "sh", args: ["-c", "exit 3"], cwd: process.cwd(), env: {} });
      return yield* started.exitCode;
    }),
    Effect.scoped,
    Effect.provide(layer),
  );
  expect(exitCode).toBe(3);
});

test("background says so when it can no longer read what a command prints, instead of leaving the log silent", function* () {
  const lost = PlatformError.systemError({ _tag: "Unknown", module: "ChildProcess", method: "stdout", description: "the pipe broke" });
  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.fail(lost),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    ),
  );
  const logged: Array<string> = [];
  yield* pipe(
    Effect.gen(function* () {
      yield* (yield* appExpoModules.Process).background({ command: "emulator", args: ["-avd", "x"], cwd: process.cwd(), env: {} });
      while (logged.length === 0) yield* Effect.yieldNow;
    }),
    Effect.scoped,
    Effect.provide(pipe(ProcessImpl.Layer, Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)))),
    Effect.provide(
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          logged.push(`${logLevel} ${String(message)}`);
        }),
      ]),
    ),
  );
  expect(logged).toEqual([`Warn Lost the output of emulator -avd x: ${lost.message}`]);
});

test("runIsolated gives a command the variables it names and none of this process's, which run passes on", function* () {
  const restore = replaceVariable({ name: "EXPO_TOKEN", value: "expo-token" });
  const script = { command: "sh", args: ["-c", 'test "$NAMED" = yes && test -z "${EXPO_TOKEN+set}"'], cwd: process.cwd() };
  const variables = { PATH: "/usr/bin:/bin", NAMED: "yes" };
  try {
    const { isolated, inheriting } = yield* pipe(
      Effect.gen(function* () {
        const processes = yield* appExpoModules.Process;
        return {
          isolated: yield* Effect.result(Effect.gen(() => processes.runIsolated({ ...script, environment: variables }))),
          inheriting: yield* Effect.result(Effect.gen(() => processes.run({ ...script, env: variables }))),
        };
      }),
      Effect.provide(layer),
    );
    expect(Result.isSuccess(isolated)).toBe(true);
    expect(failureOf(inheriting)).toEndWith("exited with code 1");
  } finally {
    restore();
  }
});

/** The command is given five seconds to stop, which is Bun's own limit for a test. */
buntest(
  "a runIsolated command past its caller's time limit is gone when the caller goes on, even one that ignores SIGTERM",
  () =>
    Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const processes = yield* appExpoModules.Process;
          const environment = { PATH: "/usr/bin:/bin" };
          const result = yield* pipe(
            Effect.gen(() => processes.runIsolated({ command: "sh", args: ["-c", "trap '' TERM; sleep 120"], cwd: process.cwd(), environment })),
            Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.fail("took too long") }),
            Effect.result,
          );
          expect(failureOf(result)).toBe("took too long");
        }),
        Effect.provide(layer),
      ),
    ),
  30_000,
);
