import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { AppExpoModules, appExpoModules } from "../index";
import { JIVE_CLI_PACKAGE, JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";
import type { OrganizationAction } from "./interface";

const action: OrganizationAction = { organization: "jive-sh", resource: "domain-host.zone", action: "get", input: { id: "jive.sh" } };

const run = (layer: Layer.Layer<AppExpoModules.JiveCli>, asked: OrganizationAction = action) =>
  Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<unknown, string, AppExpoModules.JiveCli> {
          return yield* (yield* appExpoModules.JiveCli).on(asked);
        })(),
      ),
      Effect.provide(layer),
    ),
  );

const platform = (maybeJive: Option.Option<string>, answer: (input: SpawnProcessInput) => ProcessResult) => {
  const spawned: Array<SpawnProcessInput> = [];
  const layer = pipe(
    JiveCliImpl.Layer,
    Layer.provide(
      OSPlatformImpl.mockLayer({
        *findExecutable(): EffectGen<Option.Option<string>> {
          return maybeJive;
        },
        *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
          spawned.push(input);
          return answer(input);
        },
      }),
    ),
    Layer.provide(BunFileSystem.layer),
  );
  return { layer, spawned };
};

const VERSION: ProcessResult = { exitCode: 0, stdout: "0.49.0\n", stderr: "" };
const withoutJive = (answer: ProcessResult) => platform(Option.none(), (input) => (input.args.includes("--version") ? VERSION : answer));

describe("JiveCliImpl", () => {
  test("installs @jive-sh/jive once via bun x when jive is absent from PATH", async () => {
    const { layer, spawned } = withoutJive({ exitCode: 0, stdout: '{"status":"missing"}\n', stderr: "" });
    const twice = Effect.runPromise(
      pipe(
        effunct(function* (): EffectGen<ReadonlyArray<unknown>, string, AppExpoModules.JiveCli> {
          const jive = yield* appExpoModules.JiveCli;
          return [
            yield* jive.on({ ...action, resource: "domain-host.zone", action: "get", input: { id: "jive.sh" } }),
            yield* jive.on({ ...action, resource: "domain-host.record-set", action: "get", input: { id: "jive.sh/app/cname" } }),
          ];
        })(),
        Effect.provide(layer),
      ),
    );
    expect(await twice).toEqual([{ status: "missing" }, { status: "missing" }]);
    expect(spawned.map(({ command, args, maybeTimeoutMs }) => ({ command, args: args.slice(0, 8), maybeTimeoutMs }))).toEqual([
      { command: "bun", args: ["x", JIVE_CLI_PACKAGE, "--version"], maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS) },
      {
        command: "bun",
        args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "domain-host.zone", "get", "--input"],
        maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
      },
      {
        command: "bun",
        args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "domain-host.record-set", "get", "--input"],
        maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
      },
    ]);
  });

  test("runs directly against jive on PATH when present", async () => {
    const { layer, spawned } = platform(Option.some("/usr/local/bin/jive"), () => ({ exitCode: 0, stdout: '{"status":"missing"}', stderr: "" }));
    expect(await run(layer)).toEqual(Result.succeed({ status: "missing" }));
    expect(spawned.map(({ command, args }) => ({ command, args: args.slice(0, 6) }))).toEqual([
      { command: "/usr/local/bin/jive", args: ["org", "jive-sh", "on", "domain-host.zone", "get", "--input"] },
    ]);
  });

  test("fails cleanly quoting stderr on non-zero exit and reporting non-JSON stdout", async () => {
    const refused = platform(Option.some("/usr/local/bin/jive"), () => ({ exitCode: 1, stdout: "", stderr: "permission denied\n" }));
    expect(await run(refused.layer)).toEqual(Result.fail("jive org jive-sh on domain-host.zone get exited with code 1: permission denied"));

    const silent = platform(Option.some("/usr/local/bin/jive"), () => ({ exitCode: 2, stdout: "", stderr: "" }));
    expect(await run(silent.layer)).toEqual(Result.fail("jive org jive-sh on domain-host.zone get exited with code 2 and said nothing"));

    const invalid = platform(Option.some("/usr/local/bin/jive"), () => ({ exitCode: 0, stdout: "not json", stderr: "" }));
    expect(await run(invalid.layer)).toEqual(Result.fail("jive org jive-sh on domain-host.zone get printed something other than JSON on stdout: not json"));
  });
});
