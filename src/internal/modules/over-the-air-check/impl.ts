import { Array as Arr, Duration, Effect, FileSystem, Option, Result, Scope, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { join } from "node:path";
import type { AndroidDevice, SharedEmulator } from "../android-sdk/interface";
import { androidPackageName, type AndroidPackageName } from "../android-sdk/package-state";
import { appExpoModules } from "../index";
import type { IOverTheAirCheck, ReleasedAndroidUpdate } from "./interface";
import { UPDATES_DATABASE, describeHeldUpdates, readHeldUpdates, type HeldUpdate } from "./update-record";

/**
 * How long the app runs in each launch before it is stopped. expo-updates downloads an update in one launch and runs it in
 * the next, and an app that restarts itself into the download needs the next one too, to be recorded, so two launches are
 * usual. The later, longer ones are for a slow runner or a slow download: what a launch has downloaded, the next one keeps.
 */
export const RUN_TIMES = [15, 15, 30, 30, 60].map((seconds) => Duration.seconds(seconds));
/** For all of the check, an emulator that takes its full 10 minutes to boot included. */
const LIMIT = Duration.minutes(15);

export class OverTheAirCheckImpl
  extends implementing(appExpoModules.OverTheAirCheck).uses(appExpoModules.AndroidSdk, FileSystem.FileSystem)
  implements IOverTheAirCheck
{
  *prove(input: ReleasedAndroidUpdate & { readonly emulator: SharedEmulator }): EffectGen<void, string> {
    const { build, update } = input;
    yield* pipe(
      effunct(() => this.proveInScope(input))(),
      Effect.scoped,
      Effect.timeoutOrElse({ duration: LIMIT, orElse: () => Effect.fail(`the check did not finish in ${Duration.format(LIMIT)}`) }),
      Effect.mapError(
        (problem) =>
          `The release is published, but Android build ${build.buildId} (runtime ${build.runtimeVersion}), which people install, was not seen running its update ${update.id}: ${problem}`,
      ),
    );
  }

  private *proveInScope(input: ReleasedAndroidUpdate & { readonly emulator: SharedEmulator }): EffectGen<void, string, Scope.Scope> {
    const startedAt = Date.now();
    const { build, update } = input;
    const packageName = yield* Effect.fromResult(androidPackageName(input.packageName));
    if (update.runtimeVersion !== build.runtimeVersion) {
      return yield* Effect.fail(`EAS published the update for runtime ${update.runtimeVersion}, and an app downloads only updates for its own`);
    }
    yield* Effect.log(`android: checking that build ${build.buildId}, which people install, takes update ${update.id}`);
    const folder = yield* pipe(
      this.getDependency(FileSystem.FileSystem).makeTempDirectoryScoped(),
      Effect.mapError((e) => `cannot make a folder for the APK: ${e.message}`),
    );
    const apk = join(folder, "newest.apk");
    yield* this.dependencies.AndroidSdk.downloadApk({ build, path: apk });
    const device = yield* input.emulator;
    yield* pipe(
      effunct(() => this.launchUntilItRuns({ device, packageName, buildId: build.buildId, apk, updateId: update.id.toLowerCase(), folder }))(),
      Effect.raceFirst(device.exited),
    );
    yield* Effect.log(`android: build ${build.buildId} runs update ${update.id}; the check took ${Math.round((Date.now() - startedAt) / 1000)} s`);
  }

  private *launchUntilItRuns(input: {
    readonly device: AndroidDevice;
    readonly packageName: AndroidPackageName;
    readonly buildId: string;
    readonly apk: string;
    readonly updateId: string;
    readonly folder: string;
  }): EffectGen<void, string> {
    const { device, packageName, buildId, updateId, folder } = input;
    // The upgrade check may have installed this very build already, which -r keeps.
    yield* device.adb(["install", "-r", input.apk], `install build ${buildId}`);
    let held: ReadonlyArray<HeldUpdate> = [];
    for (const [index, runFor] of RUN_TIMES.entries()) {
      const readRecord = effunct(() => this.stopAndReadRecord({ device, packageName, copyTo: join(folder, `databases-${index}`) }));
      const launched = yield* Effect.result(effunct(() => device.launch({ packageName, buildId, runFor }))());
      if (Result.isFailure(launched)) {
        // Best effort: an emulator that died can't be asked, and the launch's own failure is what matters.
        const maybeHeld = yield* Effect.option(readRecord());
        const holds = Option.match(maybeHeld, { onNone: () => "", onSome: (found) => `\nThe app holds ${describeHeldUpdates(found)}` });
        return yield* Effect.fail(`${launched.failure}${holds}`);
      }
      held = yield* readRecord();
      const maybeUpdate = Arr.findFirst(held, ({ id }) => id === updateId);
      if (Option.exists(maybeUpdate, ({ failedLaunches }) => failedLaunches > 0)) {
        return yield* Effect.fail(
          `it crashed before its first screen, and expo-updates never launches such an update again. The app holds ${describeHeldUpdates(held)}`,
        );
      }
      if (Option.exists(maybeUpdate, ({ launches }) => launches > 0)) return;
      yield* Effect.log(`android: launch ${index + 1} of at most ${RUN_TIMES.length} did not run the update yet; the app holds ${describeHeldUpdates(held)}`);
    }
    const outcome = Option.match(
      Arr.findFirst(held, ({ id }) => id === updateId),
      {
        onNone: () => "never downloaded it",
        onSome: ({ isDownloaded }) => (isDownloaded ? "downloaded it but kept running other code" : "never finished downloading it"),
      },
    );
    return yield* Effect.fail(`in ${RUN_TIMES.length} launches the app ${outcome}. It holds ${describeHeldUpdates(held)}`);
  }

  /** Stops the app, so nothing writes to its databases, and reads expo-updates' record from a copy of them. */
  private *stopAndReadRecord(input: {
    readonly device: AndroidDevice;
    readonly packageName: AndroidPackageName;
    /** A folder that doesn't exist yet: adb copies into one that does under another path. */
    readonly copyTo: string;
  }): EffectGen<ReadonlyArray<HeldUpdate>, string> {
    const { device, packageName, copyTo } = input;
    yield* device.adb(["shell", "am", "force-stop", packageName], "stop the app");
    yield* device.adb(["pull", `/data/data/${packageName}/databases`, copyTo], "copy the app's databases");
    return yield* readHeldUpdates(join(copyTo, UPDATES_DATABASE));
  }
}
