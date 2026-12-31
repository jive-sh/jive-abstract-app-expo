import { afterAll, describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Duration, Effect, Exit, Fiber, FileSystem, Layer, Option, Scope, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectTests, replaceVariable } from "../../common/test-support.test";
import { AndroidSdkImpl } from "../android-sdk/impl";
import { appExpoModules } from "../index";
import { ProcessImpl } from "../process/impl";
import type { ProcessInput, ProcessResult } from "../process/interface";
import { writePulledDatabases, type UpdateRow } from "./expo-updates-database.test";
import { OverTheAirCheckImpl, RUN_TIMES } from "./impl";
import type { ReleasedAndroidUpdate } from "./interface";

/**
 * OverTheAirCheckImpl and the AndroidSdkImpl under it against a fake emulator that holds one app: a fake Process answers each
 * SDK tool, and `adb pull` writes a real SQLite database with what expo-updates would have recorded by that launch. A test
 * clock stands in for the time the app runs.
 */

const test = effectTests(buntest);

const ANDROID_HOME = "/sdk";
const adb = `${ANDROID_HOME}/platform-tools/adb`;
const ROOT = mkdtempSync(join(tmpdir(), "jive-app-expo-over-the-air-"));
afterAll(replaceVariable({ name: "ANDROID_HOME", value: ANDROID_HOME }));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const UPDATE = "01a177ab-0c1d-7e2f-8a3b-4c5d6e7f8091";
const OTHER_UPDATE = "01a177aa-0c1d-7e2f-8a3b-4c5d6e7f8091";
const RELEASED: ReleasedAndroidUpdate = {
  packageName: "sh.jive.app",
  build: { buildId: "new-build", artifactUrl: "https://expo.dev/artifacts/eas/new-build.apk", runtimeVersion: "1.0.0" },
  update: { id: UPDATE, runtimeVersion: "1.0.0" },
};
const PUBLISHED_BUT = `The release is published, but Android build new-build (runtime 1.0.0), which people install, was not seen running its update ${UPDATE}: `;

type Recorded = ReadonlyArray<UpdateRow>;
const builtIn = (launches: number): UpdateRow => ({
  id: "0d9c1c6e-7b1a-4c55-9d5e-2f1f3c0a9b77",
  isBuiltIn: true,
  status: 1,
  launches,
  failedLaunches: 0,
});
const DOWNLOADED: UpdateRow = { id: UPDATE, isBuiltIn: false, status: 1, launches: 0, failedLaunches: 0 };
const inEveryLaunch = (record: (launch: number) => Recorded): Arr.NonEmptyReadonlyArray<Recorded> => Arr.makeBy(RUN_TIMES.length, (index) => record(index + 1));

interface App {
  /** What expo-updates has recorded by the end of each launch; the last stands for every later one. */
  readonly records: Arr.NonEmptyReadonlyArray<Recorded>;
  /** The launch Android reports a crash of the app in. */
  readonly maybeCrashingLaunch: Option.Option<number>;
  /** The launch the app is gone after, with no crash reported. */
  readonly maybeEndingLaunch: Option.Option<number>;
  /** How long the emulator lives once it has booted. */
  readonly maybeEmulatorLife: Option.Option<Duration.Duration>;
  /** An adb command that never answers. */
  readonly maybeHangingCommand: Option.Option<string>;
  /** Whether the app has made any database. */
  readonly hasDatabases: boolean;
}

/** An app that downloads the update in its first launch and runs it in its second, as expo-updates does by default. */
const UPDATING: App = {
  records: [
    [builtIn(1), DOWNLOADED],
    [builtIn(1), { ...DOWNLOADED, launches: 1 }],
  ],
  maybeCrashingLaunch: Option.none(),
  maybeEndingLaunch: Option.none(),
  maybeEmulatorLife: Option.none(),
  maybeHangingCommand: Option.none(),
  hasDatabases: true,
};

let runs = 0;

/** `step` is how far the clock moves at a time. */
function proveOn(app: App, { released, step }: { readonly released: ReleasedAndroidUpdate; readonly step: Duration.Duration }) {
  runs += 1;
  const folder = join(ROOT, `run-${runs}`);
  const adbCommands: Array<string> = [];
  const downloads: Array<string> = [];
  let launches = 0;
  const answer = (input: ProcessInput): ProcessResult => {
    const ok = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
    if (input.command !== adb) return ok("");
    const line = input.args.join(" ");
    adbCommands.push(line.replaceAll(folder, "<work>"));
    if (line.startsWith("shell getprop ")) return ok("1\n");
    if (line === "shell id -u") return ok("0\n");
    if (line.startsWith("shell monkey ")) launches += 1;
    if (line === "logcat -b crash -d" && Option.contains(app.maybeCrashingLaunch, launches)) {
      return ok("E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: sh.jive.app, PID: 4242\nE AndroidRuntime: java.lang.Error: broken\n");
    }
    if (line.startsWith("shell pidof ")) return Option.contains(app.maybeEndingLaunch, launches) ? { exitCode: 1, stdout: "", stderr: "" } : ok("4242\n");
    if (line.startsWith("pull ")) {
      if (!app.hasDatabases) return { exitCode: 1, stdout: "", stderr: "adb: error: failed to stat remote object: No such file or directory\n" };
      const rows = Option.getOrElse(Arr.get(app.records, launches - 1), () => Arr.lastNonEmpty(app.records));
      writePulledDatabases({ folder: Option.getOrThrow(Arr.last(input.args)), rows });
    }
    return ok("");
  };
  const processes = ProcessImpl.mockLayer({
    *result(input): EffectGen<ProcessResult, string> {
      return answer(input);
    },
    *output(input): EffectGen<string, string> {
      if (Option.exists(app.maybeHangingCommand, (command) => input.args.join(" ").startsWith(command))) return yield* Effect.never;
      const { exitCode, stdout, stderr } = answer(input);
      if (exitCode !== 0) return yield* Effect.fail(`adb exited with code ${exitCode}: ${stderr.trim()}`);
      return stdout;
    },
    *run(input): EffectGen<void, string> {
      answer(input);
    },
    *background() {
      return { exitCode: Option.match(app.maybeEmulatorLife, { onNone: () => Effect.never, onSome: (life) => Effect.as(Effect.sleep(life), 1) }) };
    },
  });
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      downloads.push(url.href);
      return HttpClientResponse.fromWeb(request, new Response(new Uint8Array(1024), { status: 200 }));
    }),
  );
  const fileSystem = FileSystem.layerNoop({
    makeTempDirectoryScoped: () => Effect.succeed(folder),
    makeDirectory: () => Effect.void,
    writeFile: () => Effect.void,
  });
  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      pipe(
        effunct(function* () {
          const sdk = yield* appExpoModules.AndroidSdk;
          const emulator = pipe(effunct(() => sdk.startEmulator())(), Scope.provide(yield* Effect.scope));
          yield* (yield* appExpoModules.OverTheAirCheck).prove({ ...released, emulator });
        })(),
        Effect.scoped,
        Effect.exit,
      ),
    );
    while (Option.isNone(Option.fromUndefinedOr(fiber.pollUnsafe()))) {
      yield* TestClock.adjust(step);
      yield* Effect.yieldNow;
    }
    return yield* Fiber.join(fiber);
  });
  return pipe(
    program,
    Effect.map((exit) => ({ exit, adbCommands, downloads, launches })),
    Effect.provide(
      pipe(
        OverTheAirCheckImpl.Layer,
        Layer.provideMerge(AndroidSdkImpl.Layer),
        Layer.provide(Layer.mergeAll(processes, Layer.succeed(HttpClient.HttpClient, client), fileSystem)),
      ),
    ),
    Effect.provide(TestClock.layer()),
  );
}

const BY_SECOND = { released: RELEASED, step: Duration.seconds(1) };

/** Why the check failed, or that it passed. */
const outcomeOf = (exit: Exit.Exit<void, string>): string => Option.getOrElse(Exit.findErrorOption(exit), () => "passed");

describe("prove", () => {
  test("installs the build, then launches it from a stopped app until expo-updates records that the update ran", function* () {
    const { exit, adbCommands, downloads } = yield* proveOn(UPDATING, BY_SECOND);
    expect(outcomeOf(exit)).toBe("passed");
    expect(downloads).toEqual([RELEASED.build.artifactUrl]);
    const launchAndRead = (index: number) => [
      "logcat -b crash -c",
      "shell monkey -p sh.jive.app -c android.intent.category.LAUNCHER 1",
      "logcat -b crash -d",
      "shell pidof sh.jive.app",
      "shell am force-stop sh.jive.app",
      `pull /data/data/sh.jive.app/databases <work>/databases-${index}`,
    ];
    expect(adbCommands).toEqual([
      "wait-for-device",
      "shell getprop sys.boot_completed",
      "root",
      "wait-for-device",
      "shell id -u",
      "install -r <work>/newest.apk",
      ...launchAndRead(0),
      ...launchAndRead(1),
    ]);
  });

  test("needs one launch of an app that restarts itself into the update and has that recorded", function* () {
    const { exit, launches } = yield* proveOn({ ...UPDATING, records: [[builtIn(1), { ...DOWNLOADED, launches: 1 }]] }, BY_SECOND);
    expect(outcomeOf(exit)).toBe("passed");
    expect(launches).toBe(1);
  });

  test("a download that takes several launches still counts", function* () {
    const unfinished: Recorded = [builtIn(1), { ...DOWNLOADED, status: 3 }];
    const { exit, launches } = yield* proveOn({ ...UPDATING, records: [[builtIn(1)], unfinished, ...UPDATING.records] }, BY_SECOND);
    expect(outcomeOf(exit)).toBe("passed");
    expect(launches).toBe(4);
  });

  test("matches the update's id whatever case EAS writes it in", function* () {
    const released = { ...RELEASED, update: { ...RELEASED.update, id: UPDATE.toUpperCase() } };
    expect(outcomeOf((yield* proveOn(UPDATING, { ...BY_SECOND, released })).exit)).toBe("passed");
  });

  const APK_CODE = "the code its APK was built with (ran in 5 launches)";
  const neverRan: ReadonlyArray<{ readonly name: string; readonly records: App["records"]; readonly problem: string }> = [
    {
      name: "never downloads the update",
      records: inEveryLaunch((launch) => [builtIn(launch)]),
      problem: `in 5 launches the app never downloaded it. It holds ${APK_CODE}`,
    },
    {
      name: "never finishes downloading it",
      records: inEveryLaunch((launch) => [builtIn(launch), { ...DOWNLOADED, status: 3 }]),
      problem: `in 5 launches the app never finished downloading it. It holds ${APK_CODE}; update ${UPDATE} (not fully downloaded)`,
    },
    {
      name: "downloads it but keeps running the old code",
      records: inEveryLaunch((launch) => [builtIn(launch), DOWNLOADED]),
      problem: `in 5 launches the app downloaded it but kept running other code. It holds ${APK_CODE}; update ${UPDATE} (no launch of it recorded)`,
    },
    {
      name: "runs another update",
      records: inEveryLaunch((launch) => [builtIn(1), { ...DOWNLOADED, id: OTHER_UPDATE, launches: launch - 1 }]),
      problem: `in 5 launches the app never downloaded it. It holds the code its APK was built with (ran in 1 launch); update ${OTHER_UPDATE} (ran in 4 launches)`,
    },
  ];
  for (const { name, records, problem } of neverRan) {
    test(`fails when the app ${name}, saying what it ran`, function* () {
      const { exit, launches } = yield* proveOn({ ...UPDATING, records }, BY_SECOND);
      expect(outcomeOf(exit)).toBe(`${PUBLISHED_BUT}${problem}`);
      expect(launches).toBe(RUN_TIMES.length);
    });
  }

  test("fails at once when the update crashes before its first screen, though the app goes back to older code and stays up", function* () {
    const records: App["records"] = [
      [builtIn(1), DOWNLOADED],
      [builtIn(2), { ...DOWNLOADED, failedLaunches: 1 }],
    ];
    const { exit, launches } = yield* proveOn({ ...UPDATING, records }, BY_SECOND);
    expect(outcomeOf(exit)).toBe(
      `${PUBLISHED_BUT}it crashed before its first screen, and expo-updates never launches such an update again. The app holds the code its APK was built with (ran in 2 launches); update ${UPDATE} (crashed in 1 launch)`,
    );
    expect(launches).toBe(2);
  });

  test("fails when the app crashes, although the update had drawn a screen by then, with the crash and what the app held", function* () {
    const { exit, launches } = yield* proveOn({ ...UPDATING, maybeCrashingLaunch: Option.some(2) }, BY_SECOND);
    expect(outcomeOf(exit)).toStartWith(`${PUBLISHED_BUT}build new-build crashed after launch:\nE AndroidRuntime: FATAL EXCEPTION: main\n`);
    expect(outcomeOf(exit)).toEndWith(`\nThe app holds the code its APK was built with (ran in 1 launch); update ${UPDATE} (ran in 1 launch)`);
    expect(launches).toBe(2);
  });

  test("fails when the app is gone after a launch", function* () {
    const { exit } = yield* proveOn({ ...UPDATING, maybeEndingLaunch: Option.some(1) }, BY_SECOND);
    expect(outcomeOf(exit)).toStartWith(`${PUBLISHED_BUT}build new-build was not running 15s after its launch\nThe app holds `);
  });

  test("fails as soon as the emulator dies, blaming it and not the update", function* () {
    const { exit, launches } = yield* proveOn({ ...UPDATING, maybeEmulatorLife: Option.some(Duration.seconds(20)) }, BY_SECOND);
    expect(outcomeOf(exit)).toBe(`${PUBLISHED_BUT}the emulator exited with code 1 during the check; its output above says why`);
    expect(launches).toBe(2);
  });

  test("gives up on an emulator that never answers", function* () {
    const { exit } = yield* proveOn({ ...UPDATING, maybeHangingCommand: Option.some("install ") }, { released: RELEASED, step: Duration.minutes(1) });
    expect(outcomeOf(exit)).toBe(`${PUBLISHED_BUT}the check did not finish in 15m`);
  });

  test("fails when the app keeps no record of its updates", function* () {
    const { exit } = yield* proveOn({ ...UPDATING, hasDatabases: false }, BY_SECOND);
    expect(outcomeOf(exit)).toStartWith(`${PUBLISHED_BUT}The emulator check could not copy the app's databases: `);
  });

  const refusals: ReadonlyArray<{ readonly name: string; readonly released: ReleasedAndroidUpdate; readonly problem: string }> = [
    {
      name: "an update for another runtime than the build's",
      released: { ...RELEASED, update: { id: UPDATE, runtimeVersion: "1.1.0" } },
      problem: "EAS published the update for runtime 1.1.0, and an app downloads only updates for its own",
    },
    {
      name: "a package name a shell would interpret",
      released: { ...RELEASED, packageName: "sh.jive.app; reboot" },
      problem: '"sh.jive.app; reboot" is not an Android package name',
    },
  ];
  for (const { name, released, problem } of refusals) {
    test(`fails on ${name} before downloading or starting anything`, function* () {
      const { exit, adbCommands, downloads } = yield* proveOn(UPDATING, { ...BY_SECOND, released });
      expect(outcomeOf(exit)).toBe(`${PUBLISHED_BUT}${problem}`);
      expect(downloads).toEqual([]);
      expect(adbCommands).toEqual([]);
    });
  }
});
