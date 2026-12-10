import { afterAll, beforeAll, describe, expect, test as buntest } from "bun:test";
import { Effect, Exit, Fiber, FileSystem, Layer, Option, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { appExpoModules } from "../index";
import { ProcessImpl } from "../process/impl";
import type { ProcessInput, ProcessResult } from "../process/interface";
import { AndroidUpgradeCheckImpl, BUILD_TOOLS_VERSION, MARKER_VALUE, SYSTEM_IMAGE } from "./impl";
import type { AndroidUpgrade } from "./interface";

/**
 * AndroidUpgradeCheckImpl against a fake device: a fake Process answers each SDK tool the way an emulator would, keeping
 * what is installed and what the app's data holds, so each way an upgrade can go wrong is played out without an
 * emulator, an SDK or a download. A test clock stands in for the boot wait and the launch settling time.
 */

function test(name: string, body: () => EffectGen<void, any, never>) {
  buntest(name, async () => { await Effect.runPromise(effunct(body)()); });
}

const ANDROID_HOME = "/sdk";
const adb = `${ANDROID_HOME}/platform-tools/adb`;
const aapt2 = `${ANDROID_HOME}/build-tools/${BUILD_TOOLS_VERSION}/aapt2`;

const upgrade: AndroidUpgrade = {
  packageName: "sh.jive.app",
  installed: { buildId: "installed-build", artifactUrl: "https://expo.dev/artifacts/eas/installed-build.apk" },
  upgrade: { buildId: "new-build", artifactUrl: "https://expo.dev/artifacts/eas/new-build.apk", runtimeVersion: "0.9.0" },
};

/** How the fake device behaves where a real upgrade could fail; each field left out behaves like a good upgrade. */
interface Device {
  readonly apkRuntime?: string;
  readonly apkPackage?: string;
  readonly apkVersionCode?: string;
  readonly refusesUpgrade?: boolean;
  readonly wipesDataOnUpgrade?: boolean;
  readonly reinstallsOnUpgrade?: boolean;
  readonly crashesAfterUpgrade?: boolean;
  readonly diesAfterUpgrade?: boolean;
  readonly adbUser?: string;
  /** The emulator exits with this code at once, as it does for an AVD it can't find, and never boots. */
  readonly emulatorExitCode?: number;
}

function proveOn(device: Device, request: AndroidUpgrade = upgrade) {
  const commands: Array<string> = [];
  /** The environment each command was given on top of this process's own, by the tool it ran. */
  const environments: Array<{ readonly command: string; readonly env: Readonly<Record<string, string>> }> = [];
  const directories: Array<string> = [];
  const downloads: Array<string> = [];
  const state = { installed: "none" as "none" | "old" | "new", versionCode: "0", firstInstallTime: "", marker: "" };
  const answer = (input: ProcessInput): ProcessResult => {
    commands.push([input.command.replace(`${ANDROID_HOME}/`, ""), ...input.args].join(" "));
    environments.push({ command: [input.command, ...input.args].join(" "), env: input.env });
    const ok = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
    const [first, second] = input.args;
    if (input.command === aapt2) {
      if (second === "badging") return ok(`package: name='${device.apkPackage ?? "sh.jive.app"}' versionCode='${device.apkVersionCode ?? "13"}' versionName='0.9.0'\nminSdkVersion:'24'\n`);
      return ok(`Binary APK\nPackage name=sh.jive.app id=7f\n    resource 0x7f0f0062 string/expo_runtime_version\n      () "${device.apkRuntime ?? "0.9.0"}"\n`);
    }
    if (input.command !== adb) return ok("");
    if (first === "install" && second === "-r") {
      if (device.refusesUpgrade === true) return { exitCode: 1, stdout: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]", stderr: "" };
      state.installed = "new";
      state.versionCode = "13";
      if (device.wipesDataOnUpgrade === true) state.marker = "";
      if (device.reinstallsOnUpgrade === true) state.firstInstallTime = "2026-12-10 07:00:00";
      return ok("Success\n");
    }
    if (first === "install") {
      state.installed = "old";
      state.versionCode = "12";
      state.firstInstallTime = "2026-12-10 06:28:00";
      return ok("Success\n");
    }
    if (first === "shell" && second === "getprop") return ok(device.emulatorExitCode === undefined ? "1\n" : "\n");
    if (first === "shell" && second === "id") return ok(`${device.adbUser ?? "0"}\n`);
    if (first === "shell" && second?.startsWith("echo ")) {
      state.marker = second.slice("echo ".length).split(" ")[0]!;
      return ok("");
    }
    if (first === "shell" && second?.startsWith("cat ")) return ok(`${state.marker}\n`);
    if (first === "shell" && second === "dumpsys") {
      return ok(`  Package [sh.jive.app] (a1):\n    versionCode=${state.versionCode} minSdk=24 targetSdk=35\n    firstInstallTime=${state.firstInstallTime}\n`);
    }
    if (first === "shell" && second === "pidof") {
      return state.installed === "new" && device.diesAfterUpgrade === true ? { exitCode: 1, stdout: "", stderr: "" } : ok("4242\n");
    }
    if (first === "logcat" && input.args.includes("-d")) {
      return state.installed === "new" && device.crashesAfterUpgrade === true
        ? ok("E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: sh.jive.app, PID: 4242\nE AndroidRuntime: java.lang.UnsatisfiedLinkError\n")
        : ok("");
    }
    return ok("");
  };
  const failure = (input: ProcessInput, result: ProcessResult) => `${[input.command, ...input.args].join(" ")} exited with code ${result.exitCode}:\n${result.stdout}`;
  const processes = ProcessImpl.mockLayer({
    *result(input): EffectGen<ProcessResult, string> { return answer(input); },
    *output(input): EffectGen<string, string> {
      const result = answer(input);
      if (result.exitCode !== 0) return yield* Effect.fail(failure(input, result));
      return result.stdout;
    },
    *run(input): EffectGen<void, string> {
      const result = answer(input);
      if (result.exitCode !== 0) return yield* Effect.fail(failure(input, result));
    },
    *background(input) {
      commands.push(["background", input.command.replace(`${ANDROID_HOME}/`, ""), ...input.args].join(" "));
      environments.push({ command: [input.command, ...input.args].join(" "), env: input.env });
      return { exitCode: device.emulatorExitCode === undefined ? Effect.never : Effect.succeed(device.emulatorExitCode) };
    },
  });
  const client = HttpClient.make((request, url) => Effect.sync(() => {
    downloads.push(url.href);
    return HttpClientResponse.fromWeb(request, new Response(new Uint8Array(1024), { status: 200 }));
  }));
  const fileSystem = FileSystem.layerNoop({
    makeTempDirectoryScoped: () => Effect.succeed("/work"),
    makeDirectory: (path) => Effect.sync(() => { directories.push(path); }),
    writeFile: () => Effect.void,
  });
  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effunct(function* () {
      yield* (yield* appExpoModules.AndroidUpgradeCheck).prove(request);
    })()));
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("1 minute");
      yield* Effect.yieldNow;
    }
    return yield* Fiber.join(fiber);
  });
  return pipe(
    program,
    Effect.map((exit) => ({ exit, commands, downloads, environments, directories })),
    Effect.provide(pipe(
      AndroidUpgradeCheckImpl.Layer,
      Layer.provide(Layer.mergeAll(processes, Layer.succeed(HttpClient.HttpClient, client), fileSystem)),
    )),
    Effect.provide(TestClock.layer()),
  );
}

const failureOf = (exit: Exit.Exit<void, string>): string => Option.getOrElse(Exit.findErrorOption(exit), () => "");

let savedAndroidHome: string | undefined;
beforeAll(() => { savedAndroidHome = process.env["ANDROID_HOME"]; process.env["ANDROID_HOME"] = ANDROID_HOME; });
afterAll(() => { if (savedAndroidHome === undefined) delete process.env["ANDROID_HOME"]; else process.env["ANDROID_HOME"] = savedAndroidHome; });

describe("prove", () => {
  test("installs the build phones have, marks its data, upgrades it, and checks the upgrade kept everything", function* () {
    const { exit, commands, downloads } = yield* proveOn({});
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(downloads).toEqual([upgrade.installed.artifactUrl, upgrade.upgrade.artifactUrl]);
    const launch = [
      "logcat -b crash -c",
      "shell monkey -p sh.jive.app -c android.intent.category.LAUNCHER 1",
      "logcat -b crash -d",
      "shell pidof sh.jive.app",
    ];
    expect(commands.filter((command) => command.startsWith("platform-tools/adb ")).map((command) => command.slice("platform-tools/adb ".length))).toEqual([
      "wait-for-device",
      "shell getprop sys.boot_completed",
      "root",
      "wait-for-device",
      "shell id -u",
      "install /work/installed.apk",
      ...launch,
      "shell echo written-before-the-upgrade > /data/data/sh.jive.app/jive-upgrade-check",
      "shell dumpsys package sh.jive.app",
      "install -r /work/upgrade.apk",
      ...launch,
      "shell dumpsys package sh.jive.app",
      "shell cat /data/data/sh.jive.app/jive-upgrade-check",
    ]);
    expect(commands.some((command) => command.startsWith("background emulator/emulator -avd jive-upgrade-check -no-window"))).toBe(true);
  });

  test("reads the new APK with aapt2, which reads the binary manifest, before installing the emulator", function* () {
    const { commands } = yield* proveOn({});
    expect(commands.slice(0, 5)).toEqual([
      "sh -c yes | \"/sdk/cmdline-tools/latest/bin/sdkmanager\" --licenses > /dev/null",
      `cmdline-tools/latest/bin/sdkmanager --install build-tools;${BUILD_TOOLS_VERSION}`,
      `build-tools/${BUILD_TOOLS_VERSION}/aapt2 dump badging /work/upgrade.apk`,
      `build-tools/${BUILD_TOOLS_VERSION}/aapt2 dump resources /work/upgrade.apk`,
      `cmdline-tools/latest/bin/sdkmanager --install emulator platform-tools ${SYSTEM_IMAGE}`,
    ]);
  });

  test("checks the new APK is the app's and runs the runtime before starting any emulator", function* () {
    const runtime = yield* proveOn({ apkRuntime: "0.8.0" });
    expect(failureOf(runtime.exit)).toBe("the new APK carries runtime 0.8.0, not 0.9.0");
    expect(runtime.commands.some((command) => command.startsWith("background"))).toBe(false);
    const other = yield* proveOn({ apkPackage: "sh.jive.other" });
    expect(failureOf(other.exit)).toBe("the new APK is sh.jive.other, not sh.jive.app");
  });

  test("checks the version code the device runs after the upgrade against the one the new APK declares", function* () {
    const { exit } = yield* proveOn({ apkVersionCode: "14" });
    expect(failureOf(exit)).toBe("the device runs version code 13 after the upgrade, not build new-build's 14");
  });

  test("gives avdmanager and the emulator one AVD folder inside its own temp folder, and nothing else of its own", function* () {
    const { exit, environments, directories } = yield* proveOn({});
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(directories).toEqual(["/work/avd"]);
    const avdmanager = environments.filter(({ command }) => command.includes("/cmdline-tools/latest/bin/avdmanager"));
    const emulator = environments.filter(({ command }) => command.startsWith(`${ANDROID_HOME}/emulator/emulator `));
    expect(avdmanager.map(({ env }) => env)).toEqual([{ ANDROID_AVD_HOME: "/work/avd" }]);
    expect(emulator.map(({ env }) => env)).toEqual([{ ANDROID_AVD_HOME: "/work/avd" }]);
  });

  test("fails as soon as the emulator exits, instead of waiting out the boot limit", function* () {
    const { exit, commands } = yield* proveOn({ emulatorExitCode: 1 });
    expect(failureOf(exit)).toBe("the emulator exited with code 1 before it finished booting; its output above says why");
    expect(commands.some((command) => command.includes("install /work/installed.apk"))).toBe(false);
  });

  const refusals = [
    { name: "an install Android refuses", device: { refusesUpgrade: true }, failure: "could not install build new-build over build installed-build" },
    { name: "an upgrade that loses the app's data", device: { wipesDataOnUpgrade: true }, failure: "lost the app's data" },
    { name: "a new install in place of an upgrade", device: { reinstallsOnUpgrade: true }, failure: "installed as a new app, not an upgrade" },
    { name: "a crash after the upgrade", device: { crashesAfterUpgrade: true }, failure: "build new-build crashed after launch" },
    { name: "an app that stops after the upgrade", device: { diesAfterUpgrade: true }, failure: "build new-build was not running" },
    { name: "an adb that can't become root", device: { adbUser: "2000" }, failure: "not root" },
  ];
  for (const { name, device, failure } of refusals) {
    test(`fails on ${name}`, function* () {
      const { exit } = yield* proveOn(device);
      expect(failureOf(exit)).toContain(failure);
    });
  }

  test("writes only its own marker into the device's shell, never a build id read from the site or EAS", function* () {
    const hostile = "x; reboot #";
    const request: AndroidUpgrade = {
      ...upgrade,
      installed: { buildId: hostile, artifactUrl: upgrade.installed.artifactUrl },
      upgrade: { ...upgrade.upgrade, buildId: `${hostile}2` },
    };
    const { exit, commands } = yield* proveOn({}, request);
    expect(Exit.isSuccess(exit)).toBe(true);
    const shellCommands = commands.filter((command) => command.startsWith("platform-tools/adb shell"));
    expect(shellCommands.some((command) => command.includes(hostile))).toBe(false);
    expect(shellCommands).toContain(`platform-tools/adb shell echo ${MARKER_VALUE} > /data/data/sh.jive.app/jive-upgrade-check`);
  });

  const unsafePackageNames = [
    { name: "a shell command after it", packageName: "sh.jive.app; reboot" },
    { name: "a command substitution", packageName: "sh.jive.$(id)" },
    { name: "a path", packageName: "sh.jive.app/../../system" },
    { name: "one segment", packageName: "app" },
    { name: "a segment starting with a digit", packageName: "sh.1jive.app" },
  ];
  for (const { name, packageName } of unsafePackageNames) {
    test(`refuses a package name with ${name} before running anything`, function* () {
      const { exit, commands, downloads } = yield* proveOn({}, { ...upgrade, packageName });
      expect(failureOf(exit)).toBe(`"${packageName}" is not an Android package name`);
      expect(commands).toEqual([]);
      expect(downloads).toEqual([]);
    });
  }

  test("fails without an Android SDK", function* () {
    delete process.env["ANDROID_HOME"];
    const { exit, commands } = yield* proveOn({});
    process.env["ANDROID_HOME"] = ANDROID_HOME;
    expect(failureOf(exit)).toContain("ANDROID_HOME is not set");
    expect(commands).toEqual([]);
  });
});
