import type { EffectGen } from "effective-modules";

/** An internal Android build: its EAS build id and where its APK downloads from. */
export interface AndroidBuildApk {
  readonly buildId: string;
  readonly artifactUrl: string;
}

export interface AndroidUpgrade {
  /** `expo.android.package`, which the installed app and its upgrade share. */
  readonly packageName: string;
  /** The build the site's install-links.json names today, which phones have installed. */
  readonly installed: AndroidBuildApk;
  /** The build the deploy is about to name instead, and the runtime version it must run. */
  readonly upgrade: AndroidBuildApk & { readonly runtimeVersion: string };
}

/**
 * Proves on this machine, in an Android emulator, that a new build upgrades the one phones have installed, before any
 * phone is told about it. The emulator and everything it downloads exist only for the length of one proof.
 */
export interface IAndroidUpgradeCheck {
  /**
   * Installs and launches `installed`, writes a marker into its data, installs `upgrade` over it and launches it.
   * Succeeds only when the install is accepted, the marker and the first-install time are unchanged, the device runs
   * `upgrade`'s version code, its APK carries `upgrade.runtimeVersion`, and it is still running after launch. Fails
   * with the step that broke and its output otherwise.
   */
  prove(input: AndroidUpgrade): EffectGen<void, string>;
}
