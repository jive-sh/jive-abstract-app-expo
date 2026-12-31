import type { Duration, Effect, Option, Scope } from "effect";
import type { EffectGen } from "effective-modules";
import type { AndroidPackageName } from "./package-state";

/** An internal Android build: its EAS build id and where its APK downloads from. */
export interface AndroidBuildApk {
  readonly buildId: string;
  readonly artifactUrl: string;
}

/** What an APK declares about itself. */
export interface ApkContents {
  readonly packageName: string;
  readonly versionCode: string;
  /** The runtime version over-the-air updates are matched on; none for an APK that names none. */
  readonly maybeRuntimeVersion: Option.Option<string>;
}

/** A booted emulator, with adb as root, so an app's private data can be read although a release APK isn't debuggable. */
export interface AndroidDevice {
  /** Fails when the emulator exits, saying so, and never succeeds: race a check against it. */
  readonly exited: Effect.Effect<never, string>;
  /**
   * Runs adb and returns what it printed; `step` says in the failure what was being done. The device's shell parses what
   * follows `shell`, so pass only fixed text and an `AndroidPackageName` there.
   */
  adb(args: ReadonlyArray<string>, step: string): EffectGen<string, string>;
  /** Launches the app from its launcher icon and fails unless it is still running, uncrashed, `runFor` later. */
  launch(input: { readonly packageName: AndroidPackageName; readonly buildId: string; readonly runFor: Duration.Duration }): EffectGen<void, string>;
}

/** The one emulator of a deploy: the first check to run this boots it, and every later one gets the same device. */
export type SharedEmulator = Effect.Effect<AndroidDevice, string>;

/** Reads EAS's Android builds and runs them on this machine, with the Android SDK in `ANDROID_HOME`. */
export interface IAndroidSdk {
  /** Downloads a build's APK to `path`. */
  downloadApk(input: { readonly build: AndroidBuildApk; readonly path: string }): EffectGen<void, string>;
  /** Reads the APK at `path` with the SDK's build tools, which it installs. */
  readApk(path: string): EffectGen<ApkContents, string>;
  /** Installs the emulator, boots it with nothing on it, and shuts it down when the scope closes. */
  startEmulator(): EffectGen<AndroidDevice, string, Scope.Scope>;
}
