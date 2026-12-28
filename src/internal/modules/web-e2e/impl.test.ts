import { describe, expect, test as buntest } from "bun:test";
import { Effect, FileSystem, Layer, Option, Result, pipe } from "effect";
import { resolve } from "node:path";
import { effectTests } from "../../common/test-support.test";
import { appExpoModules } from "../index";
import { ProcessImpl } from "../process/impl";
import type { ProcessInput } from "../process/interface";
import { WebE2eImpl, buildWebE2eArgs } from "./impl";

const test = effectTests(buntest);

function makeWebE2eLayer(input: {
  readonly playwrightExists: boolean;
  readonly commands: Array<ProcessInput>;
  readonly onRun: (cmd: ProcessInput) => Result.Result<void, string>;
}) {
  const playwrightBin = resolve(process.cwd(), "node_modules", ".bin", "playwright");
  const fs = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(input.playwrightExists && path === playwrightBin),
  });
  const processMock = ProcessImpl.mockLayer({
    *run(cmd: ProcessInput) {
      input.commands.push(cmd);
      yield* Effect.fromResult(input.onRun(cmd));
    },
  });
  return pipe(WebE2eImpl.Layer, Layer.provide(processMock), Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)));
}

describe("WebE2eImpl", () => {
  test("buildWebE2eArgs prefixes each file with ./ for bun test", function* () {
    expect(buildWebE2eArgs(["e2e/app.e2e.ts", "e2e/nested/profile.e2e.ts"])).toEqual(["test", "./e2e/app.e2e.ts", "./e2e/nested/profile.e2e.ts"]);
  });

  test("installs Chromium headless shell into .e2e/browsers and runs selected files with bun test", function* () {
    const maybePrevious = Option.fromUndefinedOr(process.env["PLAYWRIGHT_BROWSERS_PATH"]);
    delete process.env["PLAYWRIGHT_BROWSERS_PATH"];
    try {
      const commands: Array<ProcessInput> = [];
      const layer = makeWebE2eLayer({ playwrightExists: true, commands, onRun: () => Result.void });
      yield* pipe(
        Effect.gen(function* () {
          yield* (yield* appExpoModules.WebE2e).run({ files: ["e2e/a.e2e.ts", "e2e/b.e2e.ts"] });
        }),
        Effect.provide(layer),
      );
      const expectedBrowsers = resolve(process.cwd(), ".e2e/browsers");
      expect(commands).toEqual([
        {
          command: resolve(process.cwd(), "node_modules/.bin/playwright"),
          args: ["install", "--only-shell", "chromium"],
          cwd: process.cwd(),
          env: { PLAYWRIGHT_BROWSERS_PATH: expectedBrowsers },
        },
        {
          command: "bun",
          args: ["test", "./e2e/a.e2e.ts", "./e2e/b.e2e.ts"],
          cwd: process.cwd(),
          env: { PLAYWRIGHT_BROWSERS_PATH: expectedBrowsers },
        },
      ]);
    } finally {
      if (Option.isSome(maybePrevious)) process.env["PLAYWRIGHT_BROWSERS_PATH"] = maybePrevious.value;
    }
  });

  test("fails closed when playwright is not installed", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeWebE2eLayer({ playwrightExists: false, commands, onRun: () => Result.void });
    const result = yield* pipe(
      Effect.gen(function* () {
        yield* (yield* appExpoModules.WebE2e).run({ files: ["e2e/a.e2e.ts"] });
      }),
      Effect.result,
      Effect.provide(layer),
    );
    expect(commands).toEqual([]);
    expect(result).toEqual(
      Result.fail(
        `${resolve(process.cwd(), "node_modules/.bin/playwright")} does not exist; an app with web E2E tests (e2e/**/*.e2e.ts) must depend on "playwright" and have its dependencies installed`,
      ),
    );
  });

  test("propagates non-zero bun test failure", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeWebE2eLayer({
      playwrightExists: true,
      commands,
      onRun: (cmd) => (cmd.command === "bun" ? Result.fail("bun test exited with code 1") : Result.void),
    });
    const result = yield* pipe(
      Effect.gen(function* () {
        yield* (yield* appExpoModules.WebE2e).run({ files: ["e2e/a.e2e.ts"] });
      }),
      Effect.result,
      Effect.provide(layer),
    );
    expect(result).toEqual(Result.fail("web e2e failed for e2e/a.e2e.ts: bun test exited with code 1"));
  });

  test("does nothing when files is empty", function* () {
    const commands: Array<ProcessInput> = [];
    const layer = makeWebE2eLayer({ playwrightExists: false, commands, onRun: () => Result.void });
    yield* pipe(
      Effect.gen(function* () {
        yield* (yield* appExpoModules.WebE2e).run({ files: [] });
      }),
      Effect.provide(layer),
    );
    expect(commands).toEqual([]);
  });
});
