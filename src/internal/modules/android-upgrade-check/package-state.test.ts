import { expect, test } from "bun:test";
import { Result } from "effect";
import { crashesOf, installedPackageState, isAndroidPackageName } from "./package-state";

test("accepts application ids as Android documents them, and nothing a shell would interpret", () => {
  expect(["sh.jive.app", "com.Example_1.my_app", "a.b"].filter(isAndroidPackageName)).toEqual(["sh.jive.app", "com.Example_1.my_app", "a.b"]);
  expect(["app", "sh..app", ".sh.app", "sh.app.", "sh._app", "sh.1app", "sh.app;id", "sh.app id", "sh.$(id)", "sh.app\n"].filter(isAndroidPackageName)).toEqual(
    [],
  );
});

/** Shaped like `adb shell dumpsys package <name>` on Android 15; the installed package's section comes first. */
const dumpsys = [
  "Packages:",
  "  Package [sh.jive.app] (a1b2c3):",
  "    userId=10190",
  "    versionCode=12 minSdk=24 targetSdk=35",
  "    versionName=0.9.0",
  "    firstInstallTime=2026-12-10 06:28:00",
  "    lastUpdateTime=2026-12-10 06:31:12",
  "Hidden system packages:",
  "  Package [sh.jive.app] (d4e5f6):",
  "    versionCode=1 minSdk=24 targetSdk=35",
  "    firstInstallTime=2026-01-01 00:00:00",
].join("\n");

test("reads the installed package's version code and first-install time from its own section", () => {
  expect(installedPackageState(dumpsys)).toEqual(Result.succeed({ versionCode: "12", firstInstallTime: "2026-12-10 06:28:00" }));
});

test("a package that isn't installed has no state, which is not the same as a record missing one of its values", () => {
  expect(installedPackageState("Unable to find package: sh.jive.app")).toEqual(Result.fail("is not installed on the emulator"));
  expect(installedPackageState("    versionCode=12 minSdk=24")).toEqual(Result.fail("has an install record without a first-install time"));
  expect(installedPackageState("    firstInstallTime=2026-12-10 06:28:00")).toEqual(Result.fail("has an install record without a version code"));
});

const crashLog = [
  "--------- beginning of crash",
  "12-10 06:31:20.101  4242  4242 E AndroidRuntime: FATAL EXCEPTION: main",
  "12-10 06:31:20.101  4242  4242 E AndroidRuntime: Process: sh.jive.app, PID: 4242",
  "12-10 06:31:20.101  4242  4242 E AndroidRuntime: java.lang.UnsatisfiedLinkError: dlopen failed",
  "12-10 06:31:21.300  5151  5151 E AndroidRuntime: FATAL EXCEPTION: main",
  "12-10 06:31:21.300  5151  5151 E AndroidRuntime: Process: com.android.other, PID: 5151",
].join("\n");

test("keeps only the crash reports of the app's own process", () => {
  expect(crashesOf({ crashLog, packageName: "sh.jive.app" })).toEqual([expect.stringContaining("UnsatisfiedLinkError")]);
  expect(crashesOf({ crashLog, packageName: "sh.jive.ap" })).toEqual([]);
  expect(crashesOf({ crashLog: "--------- beginning of crash\n", packageName: "sh.jive.app" })).toEqual([]);
});
