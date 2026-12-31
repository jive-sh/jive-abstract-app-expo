import { Duration, Effect, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import type { IProcess } from "../process/interface";
import type { AndroidDevice } from "./interface";
import { crashesOf, type AndroidPackageName } from "./package-state";

/** The one emulator this machine runs, driven through the SDK's adb. */
export class EmulatorDevice implements AndroidDevice {
  readonly exited: Effect.Effect<never, string>;

  constructor(private readonly input: { readonly process: IProcess; readonly adbPath: string; readonly emulatorExitCode: Effect.Effect<number, string> }) {
    this.exited = pipe(
      input.emulatorExitCode,
      Effect.flatMap((code) => Effect.fail(`the emulator exited with code ${code} during the check; its output above says why`)),
    );
  }

  *adb(args: ReadonlyArray<string>, step: string): EffectGen<string, string> {
    const { process: processes, adbPath } = this.input;
    return yield* pipe(
      effunct(() => processes.output({ command: adbPath, args, cwd: process.cwd(), env: {} }))(),
      Effect.mapError((reason) => `The emulator check could not ${step}: ${reason}`),
    );
  }

  *launch(input: { readonly packageName: AndroidPackageName; readonly buildId: string; readonly runFor: Duration.Duration }): EffectGen<void, string> {
    const { packageName, buildId, runFor } = input;
    yield* this.adb(["logcat", "-b", "crash", "-c"], "clear the crash log");
    yield* this.adb(["shell", "monkey", "-p", packageName, "-c", "android.intent.category.LAUNCHER", "1"], `launch build ${buildId}`);
    yield* Effect.sleep(runFor);
    const crashes = crashesOf({ crashLog: yield* this.adb(["logcat", "-b", "crash", "-d"], "read the crash log"), packageName });
    if (crashes.length > 0) return yield* Effect.fail(`build ${buildId} crashed after launch:\n${crashes.join("\n")}`);
    const running = yield* this.input.process.result({ command: this.input.adbPath, args: ["shell", "pidof", packageName], cwd: process.cwd(), env: {} });
    // pidof itself says nothing when the app isn't running, so an error printed is adb failing to ask.
    if (running.exitCode !== 0 && running.stderr.trim() !== "") {
      return yield* Effect.fail(`The emulator check could not see whether build ${buildId} is running: ${running.stderr.trim()}`);
    }
    if (running.exitCode !== 0 || running.stdout.trim() === "") {
      return yield* Effect.fail(`build ${buildId} was not running ${Duration.format(runFor)} after its launch`);
    }
    yield* Effect.log(`android: build ${buildId} launched and is running`);
  }
}
