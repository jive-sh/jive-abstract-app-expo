import { Brand, Option, Result } from "effect";
import { firstGroup } from "./first-group";

/** An Android application id that holds nothing a shell interprets, so adb can name it to the device's shell. */
export type AndroidPackageName = Brand.Branded<string, "AndroidPackageName">;
const asPackageName = Brand.nominal<AndroidPackageName>();

export function androidPackageName(name: string): Result.Result<AndroidPackageName, string> {
  return isAndroidPackageName(name) ? Result.succeed(asPackageName(name)) : Result.fail(`"${name}" is not an Android package name`);
}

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
 * The installed package's version code and first-install time from `dumpsys package` output. The first match is the
 * installed package's own section, which dumpsys prints first. Fails with what is wrong with the package: output with
 * neither value is a package that isn't installed, and output with one of them is a record this can't read.
 */
export function installedPackageState(dumpsys: string): Result.Result<InstalledPackageState, string> {
  const maybeVersionCode = firstGroup(dumpsys, /\bversionCode=(\d+)/);
  const maybeFirstInstallTime = Option.map(firstGroup(dumpsys, /\bfirstInstallTime=([^\r\n]+)/), (time) => time.trim());
  if (Option.isSome(maybeVersionCode) && Option.isSome(maybeFirstInstallTime)) {
    return Result.succeed({ versionCode: maybeVersionCode.value, firstInstallTime: maybeFirstInstallTime.value });
  }
  if (Option.isSome(maybeVersionCode)) return Result.fail("has an install record without a first-install time");
  if (Option.isSome(maybeFirstInstallTime)) return Result.fail("has an install record without a version code");
  return Result.fail("is not installed on the emulator");
}

/** The crash reports in `adb logcat -b crash -d` output that came from `packageName`'s process. */
export function crashesOf(input: { readonly crashLog: string; readonly packageName: string }): ReadonlyArray<string> {
  return input.crashLog
    .split(/^(?=.*FATAL EXCEPTION)/m)
    .filter((report) => report.includes("FATAL EXCEPTION") && report.includes(`Process: ${input.packageName},`));
}
