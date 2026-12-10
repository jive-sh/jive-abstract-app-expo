import { expect, test } from "bun:test";
import { Effect, Layer, pipe } from "effect";
import { BunChildProcessSpawner, BunFileSystem, BunPath } from "@effect/platform-bun";
import { effunct } from "effective-modules";
import { appExpoModules } from "../index";
import { ProcessImpl } from "./impl";

const layer = pipe(
  ProcessImpl.Layer,
  Layer.provide(BunChildProcessSpawner.layer),
  Layer.provide(BunFileSystem.layer),
  Layer.provide(BunPath.layer),
);

test("background reports the exit code of a command that exits on its own, as an emulator does when it can't start", async () => {
  const exitCode = await Effect.runPromise(pipe(
    effunct(function* () {
      const started = yield* (yield* appExpoModules.Process).background({ command: "sh", args: ["-c", "exit 3"], cwd: process.cwd(), env: {} });
      return yield* started.exitCode;
    })(),
    Effect.scoped,
    Effect.provide(layer),
  ));
  expect(exitCode).toBe(3);
});
