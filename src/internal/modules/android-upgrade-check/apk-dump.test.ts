import { expect, test } from "bun:test";
import { Option, Result } from "effect";
import { apkPackageOf, defaultStringResourceOf } from "./apk-dump";

/**
 * Real aapt2 2.20 (build tools 37.0.0) output for build 0b2b654f-ac09-4e63-a1a5-a50f03cf71d8, the runtime 0.8.0 APK
 * jive.sh's install-links.json named on 2026-12-10. apkanalyzer failed on this APK's manifest, as it did on build
 * b253652f's in the 0.62.0 deploy, because the decoded manifest holds
 * `android:value="{"expo-channel-name":"production"}"`; aapt2 reads the binary manifest and needs no XML re-parse.
 */
const badging = [
  "package: name='sh.jive.app' versionCode='5' versionName='0.8.0' platformBuildVersionName='17' platformBuildVersionCode='37' compileSdkVersion='37' compileSdkVersionCodename='17'",
  "minSdkVersion:'24'",
  "targetSdkVersion:'36'",
].join("\n");

/**
 * Lines copied unchanged from the same build's 12,000-line resource dump: its header, the start and end of the
 * translated default_error_msg string (lines between them left out), and the strings after it.
 */
const resources = [
  "Binary APK",
  "Package name=sh.jive.app id=7f",
  "  type anim id=01 entryCount=31",
  "    resource 0x7f0f0060 string/default_error_msg",
  "      () \"Unknown error\"",
  "      (ca) \"Error desconegut\"",
  "      (da) \"Ukendt fejl\"",
  "      (es-rUS) \"Error desconocido\"",
  "      (pt-rPT) \"Erro desconhecido.\"",
  "      (en-rAU) \"Unknown error\"",
  "      (zh-rTW) \"不明的錯誤\"",
  "    resource 0x7f0f0061 string/expo_notifications_fallback_channel_name",
  "      () \"Miscellaneous\"",
  "    resource 0x7f0f0062 string/expo_runtime_version",
  "      () \"0.8.0\"",
  "    resource 0x7f0f0063 string/expo_splash_screen_resize_mode",
  "      () \"contain\"",
].join("\n");

test("reads the application id and version code from aapt2's package line", () => {
  expect(apkPackageOf(badging)).toEqual(Result.succeed({ packageName: "sh.jive.app", versionCode: "5" }));
});

test("says what the output lacks: the package line, or the name or version code in it", () => {
  expect(apkPackageOf("ERROR: dump failed because no AndroidManifest.xml found")).toEqual(Result.fail("no package line"));
  expect(apkPackageOf("package: versionCode='5' versionName='0.8.0'")).toEqual(Result.fail("a package line without a name"));
  // What aapt2 prints for a manifest that declares no version code.
  expect(apkPackageOf("package: name='sh.jive.app' versionCode='' versionName=''")).toEqual(Result.fail("a package line without a version code"));
});

test("reads a string resource's default value", () => {
  expect(defaultStringResourceOf({ resources, name: "expo_runtime_version" })).toEqual(Option.some("0.8.0"));
  expect(defaultStringResourceOf({ resources, name: "default_error_msg" })).toEqual(Option.some("Unknown error"));
});

test("an APK without the resource, or with one whose name only begins the same, has none", () => {
  expect(defaultStringResourceOf({ resources, name: "expo_runtime" })).toEqual(Option.none());
});

/** Shaped like the dump above, for orders of configurations this build doesn't have. */
test("the default value is found after translated ones", () => {
  const translated = ["    resource 0x7f0f0062 string/expo_runtime_version", "      (fr) \"1.0.0\"", "      () \"0.9.0\""].join("\n");
  expect(defaultStringResourceOf({ resources: translated, name: "expo_runtime_version" })).toEqual(Option.some("0.9.0"));
});

test("a string with only translated values has no default value, and never borrows the next resource's", () => {
  const translatedOnly = ["    resource 0x7f0f0062 string/expo_runtime_version", "      (fr) \"1.0.0\"", "    resource 0x7f0f0063 string/expo_splash_screen_resize_mode", "      () \"contain\""].join("\n");
  expect(defaultStringResourceOf({ resources: translatedOnly, name: "expo_runtime_version" })).toEqual(Option.none());
});
