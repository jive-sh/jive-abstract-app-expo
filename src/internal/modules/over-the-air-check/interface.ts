import type { EffectGen } from "effective-modules";
import type { AndroidBuildApk, SharedEmulator } from "../android-sdk/interface";

/** An over-the-air update a release has just published, and the build people install, which must take it. */
export interface ReleasedAndroidUpdate {
  /** `expo.android.package`. */
  readonly packageName: string;
  /** The environment's newest build, which install-links.json names, and the runtime version it runs. */
  readonly build: AndroidBuildApk & { readonly runtimeVersion: string };
  readonly update: { readonly id: string; readonly runtimeVersion: string };
}

/** Proves on this machine, in an Android emulator, that an installed app takes the over-the-air update of its release. */
export interface IOverTheAirCheck {
  /**
   * Installs `build` and launches it, each time from a stopped app, until expo-updates records in the app's own data that
   * it launched `update` and drew its first screen. Fails when the update crashes, when it hasn't run after every launch,
   * or when the check takes over 15 minutes. The update is published by then, so the failure says that, what should have
   * run, and which updates the app holds and ran.
   */
  prove(input: ReleasedAndroidUpdate & { readonly emulator: SharedEmulator }): EffectGen<void, string>;
}
