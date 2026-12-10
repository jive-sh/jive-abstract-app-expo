import { Option } from "effect";

/**
 * Whether `name` is an Android application id as Android Studio documents it: at least two dot-separated segments, each
 * starting with a letter and holding only letters, digits and underscores
 * (https://developer.android.com/build/configure-app-module#set-application-id). Nothing else a shell interprets fits.
 */
export function isAndroidPackageName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(name);
}

/** What `adb shell dumpsys package <name>` says about one installed package. */
export interface InstalledPackageState {
  readonly versionCode: string;
  /** As dumpsys prints it (`2026-12-10 06:28:00`); compared as text, never parsed. */
  readonly firstInstallTime: string;
}

/**
 * The installed package's version code and first-install time from `dumpsys package` output, or None when the
 * package isn't installed. The first match is the installed package's own section, which dumpsys prints first.
 */
export function installedPackageState(dumpsys: string): Option.Option<InstalledPackageState> {
  const versionCode = /\bversionCode=(\d+)/.exec(dumpsys)?.[1];
  const firstInstallTime = /\bfirstInstallTime=([^\r\n]+)/.exec(dumpsys)?.[1]?.trim();
  if (versionCode === undefined || firstInstallTime === undefined) return Option.none();
  return Option.some({ versionCode, firstInstallTime });
}

/** The crash reports in `adb logcat -b crash -d` output that came from `packageName`'s process. */
export function crashesOf(input: { readonly crashLog: string; readonly packageName: string }): ReadonlyArray<string> {
  return input.crashLog
    .split(/^(?=.*FATAL EXCEPTION)/m)
    .filter((report) => report.includes("FATAL EXCEPTION") && report.includes(`Process: ${input.packageName},`));
}
