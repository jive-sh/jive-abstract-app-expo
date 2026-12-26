import { Duration, Effect, FileSystem, Option, Scope, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { join } from "node:path";
import { environmentVariable } from "../../common/environment";
import { appExpoModules } from "../index";
import type { ProcessInput } from "../process/interface";
import type { AndroidBuildApk, AndroidUpgrade, IAndroidUpgradeCheck } from "./interface";
import { apkPackageOf, defaultStringResourceOf } from "./apk-dump";
import { crashesOf, installedPackageState, isAndroidPackageName, type InstalledPackageState } from "./package-state";

/**
 * The emulator's system image. A Google APIs image (unlike a Google Play one) lets adb run as root, which writing into
 * an app's private data needs; API 35 is what @jive-sh/app's own emulator test runs.
 */
export const SYSTEM_IMAGE = "system-images;android-35;google_apis;x86_64";
/**
 * The build tools whose aapt2 reads the new APK. aapt2 reads the binary manifest and resource table directly; the
 * cmdline-tools' apkanalyzer instead re-parses its own decoded manifest as XML, which fails on an attribute value
 * holding a quote, such as the `{"expo-channel-name":"production"}` request headers expo-updates writes. 37.0.0 is
 * the newest on GitHub's ubuntu-26.04 and ubuntu-24.04 images (December 2026), so installing it there finds it in place.
 */
export const BUILD_TOOLS_VERSION = "37.0.0";
const AVD_NAME = "jive-upgrade-check";
/** Where the proof leaves its mark in the app's private data, which an upgrade must keep. */
const MARKER_FILE = "jive-upgrade-check";
/**
 * What the mark says. The check owns it, so nothing read from a site or EAS (a build id) is ever written into the
 * device's shell; the emulator starts wiped (`-wipe-data`), so the mark can only come from this run.
 */
export const MARKER_VALUE = "written-before-the-upgrade";
const BOOT_LIMIT = Duration.minutes(10);
/** How long an app must stay running after its launch to count as launched. */
const SETTLE_TIME = Duration.seconds(15);

/** The Android SDK tools the proof drives, all under ANDROID_HOME. */
interface SdkTools {
  readonly sdkmanager: string;
  readonly avdmanager: string;
  readonly aapt2: string;
  readonly emulator: string;
  readonly adb: string;
}

function sdkTools(androidHome: string): SdkTools {
  const cmdlineTools = join(androidHome, "cmdline-tools", "latest", "bin");
  return {
    sdkmanager: join(cmdlineTools, "sdkmanager"),
    avdmanager: join(cmdlineTools, "avdmanager"),
    aapt2: join(androidHome, "build-tools", BUILD_TOOLS_VERSION, "aapt2"),
    emulator: join(androidHome, "emulator", "emulator"),
    adb: join(androidHome, "platform-tools", "adb"),
  };
}

function seconds(startedAt: number): string {
  return `${Math.round((Date.now() - startedAt) / 1000)} s`;
}

export class AndroidUpgradeCheckImpl
  extends implementing(appExpoModules.AndroidUpgradeCheck).uses(appExpoModules.Process, HttpClient.HttpClient, FileSystem.FileSystem)
  implements IAndroidUpgradeCheck
{
  *prove(input: AndroidUpgrade): EffectGen<void, string> {
    yield* pipe(effunct(() => this.proveInScope(input))(), Effect.scoped);
  }

  private *proveInScope(input: AndroidUpgrade): EffectGen<void, string, Scope.Scope> {
    const startedAt = Date.now();
    const maybeAndroidHome = environmentVariable("ANDROID_HOME");
    if (Option.isNone(maybeAndroidHome)) {
      return yield* Effect.fail("ANDROID_HOME is not set, so there is no Android SDK to run the upgrade check's emulator with; GitHub's ubuntu runners set it");
    }
    const tools = sdkTools(maybeAndroidHome.value);
    const { packageName, installed, upgrade } = input;
    // adb joins a `shell` command's arguments into one line the device's shell parses, so the package name, which
    // reaches that line, must be one Android itself would accept, and so free of anything the shell interprets.
    if (!isAndroidPackageName(packageName)) return yield* Effect.fail(`"${packageName}" is not an Android package name`);
    yield* Effect.log(
      `android: proving build ${upgrade.buildId} (runtime ${upgrade.runtimeVersion}) upgrades build ${installed.buildId}, which install-links.json names today`,
    );

    const folder = yield* pipe(
      this.getDependency(FileSystem.FileSystem).makeTempDirectoryScoped(),
      Effect.mapError((e) => `Cannot make a folder for the APKs: ${e.message}`),
    );
    const installedApk = yield* this.download({ build: installed, path: join(folder, "installed.apk") });
    const upgradeApk = yield* this.download({ build: upgrade, path: join(folder, "upgrade.apk") });
    yield* this.run({ command: "sh", args: ["-c", `yes | "${tools.sdkmanager}" --licenses > /dev/null`] });
    yield* this.run({ command: tools.sdkmanager, args: ["--install", `build-tools;${BUILD_TOOLS_VERSION}`] });
    const upgradeVersionCode = yield* this.checkUpgradeApk({ tools, apk: upgradeApk, packageName, runtimeVersion: upgrade.runtimeVersion });

    // avdmanager and the emulator each find the AVD folder their own way: cmdline-tools 20.0 looks under
    // $XDG_CONFIG_HOME/.android first, which GitHub's ubuntu runners set, while emulator 37.3 never reads
    // XDG_CONFIG_HOME. ANDROID_AVD_HOME is the one place both read first.
    const avdHome = join(folder, "avd");
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).makeDirectory(avdHome),
      Effect.mapError((e) => `Cannot make a folder for the emulator's AVD: ${e.message}`),
    );
    yield* this.startEmulator({ tools, avdHome });

    yield* this.adb(tools, ["install", installedApk], `install build ${installed.buildId}`);
    yield* this.launch({ tools, packageName, build: installed.buildId });
    yield* this.adb(tools, ["shell", `echo ${MARKER_VALUE} > /data/data/${packageName}/${MARKER_FILE}`], "write the marker into the app's data");
    const before = yield* this.packageState({ tools, packageName });

    yield* this.adb(tools, ["install", "-r", upgradeApk], `install build ${upgrade.buildId} over build ${installed.buildId}`);
    yield* this.launch({ tools, packageName, build: upgrade.buildId });
    const after = yield* this.packageState({ tools, packageName });
    const marker = (yield* this.adb(tools, ["shell", `cat /data/data/${packageName}/${MARKER_FILE}`], "read the marker back")).trim();

    if (marker !== MARKER_VALUE)
      return yield* Effect.fail(`build ${upgrade.buildId} lost the app's data: the marker read "${marker}" after the upgrade, not "${MARKER_VALUE}"`);
    if (after.firstInstallTime !== before.firstInstallTime) {
      return yield* Effect.fail(
        `build ${upgrade.buildId} installed as a new app, not an upgrade: its first-install time changed from ${before.firstInstallTime} to ${after.firstInstallTime}`,
      );
    }
    if (after.versionCode !== upgradeVersionCode) {
      return yield* Effect.fail(`the device runs version code ${after.versionCode} after the upgrade, not build ${upgrade.buildId}'s ${upgradeVersionCode}`);
    }
    yield* Effect.log(
      `android: build ${upgrade.buildId} upgrades build ${installed.buildId}, keeps its data and runs runtime ${upgrade.runtimeVersion}; the check took ${seconds(startedAt)}`,
    );
  }

  private *download(input: { readonly build: AndroidBuildApk; readonly path: string }): EffectGen<string, string> {
    const startedAt = Date.now();
    const { build, path } = input;
    const failed = (reason: string) => `Cannot download build ${build.buildId}'s APK from ${build.artifactUrl}: ${reason}`;
    const response = yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(build.artifactUrl)),
      Effect.mapError((e) => failed(e.message)),
    );
    if (response.status !== 200) return yield* Effect.fail(failed(`HTTP ${response.status}`));
    const bytes = yield* pipe(
      response.arrayBuffer,
      Effect.mapError((e) => failed(e.message)),
    );
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).writeFile(path, new Uint8Array(bytes)),
      Effect.mapError((e) => failed(e.message)),
    );
    yield* Effect.log(`android: downloaded build ${build.buildId}'s APK (${Math.round(bytes.byteLength / 1_000_000)} MB) in ${seconds(startedAt)}`);
    return path;
  }

  /** Checks the APK is the app's and carries the runtime version, before any emulator starts; returns its version code. */
  private *checkUpgradeApk(input: {
    readonly tools: SdkTools;
    readonly apk: string;
    readonly packageName: string;
    readonly runtimeVersion: string;
  }): EffectGen<string, string> {
    const { tools, apk } = input;
    const { packageName, versionCode } = yield* pipe(
      Effect.fromResult(apkPackageOf(yield* this.output({ command: tools.aapt2, args: ["dump", "badging", apk] }))),
      Effect.mapError((printed) => `aapt2 dump badging printed ${printed} for the new APK`),
    );
    if (packageName !== input.packageName) return yield* Effect.fail(`the new APK is ${packageName}, not ${input.packageName}`);
    const maybeRuntimeVersion = defaultStringResourceOf({
      resources: yield* this.output({ command: tools.aapt2, args: ["dump", "resources", apk] }),
      name: "expo_runtime_version",
    });
    if (Option.isNone(maybeRuntimeVersion)) return yield* Effect.fail("the new APK has no expo_runtime_version string resource, so it carries no runtime");
    if (maybeRuntimeVersion.value !== input.runtimeVersion) {
      return yield* Effect.fail(`the new APK carries runtime ${maybeRuntimeVersion.value}, not ${input.runtimeVersion}`);
    }
    return versionCode;
  }

  /**
   * Installs the emulator and its system image, creates its AVD in `avdHome`, boots it headless with adb as root, and
   * shuts it down when the scope closes.
   */
  private *startEmulator(input: { readonly tools: SdkTools; readonly avdHome: string }): EffectGen<void, string, Scope.Scope> {
    const { tools } = input;
    const avdEnv = { ANDROID_AVD_HOME: input.avdHome };
    const startedAt = Date.now();
    yield* this.run({ command: tools.sdkmanager, args: ["--install", "emulator", "platform-tools", SYSTEM_IMAGE] });
    // The emulator needs KVM, which GitHub's Linux runners have but don't open to the runner's user.
    yield* pipe(
      effunct(() =>
        this.run({
          command: "sudo",
          args: [
            "-n",
            "sh",
            "-c",
            `echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' > /etc/udev/rules.d/99-jive-upgrade-check-kvm.rules && udevadm control --reload-rules && udevadm trigger --name-match=kvm`,
          ],
        }),
      )(),
      Effect.mapError((reason) => `The emulator needs KVM, opened with passwordless sudo as on GitHub's Linux runners; this runner refused: ${reason}`),
    );
    yield* this.dependencies.Process.run({
      command: "sh",
      args: ["-c", `echo no | "${tools.avdmanager}" create avd --force --name ${AVD_NAME} --package "${SYSTEM_IMAGE}" --device pixel_6`],
      cwd: process.cwd(),
      env: avdEnv,
    });
    yield* Effect.log(`android: installed the emulator in ${seconds(startedAt)}`);

    const bootStartedAt = Date.now();
    const emulator = yield* this.dependencies.Process.background({
      command: tools.emulator,
      args: ["-avd", AVD_NAME, "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-wipe-data", "-gpu", "swiftshader_indirect"],
      cwd: process.cwd(),
      env: avdEnv,
    });
    const exitedBeforeBoot = pipe(
      emulator.exitCode,
      Effect.flatMap((code) => Effect.fail(`the emulator exited with code ${code} before it finished booting; its output above says why`)),
    );
    yield* pipe(
      effunct(() => this.waitForBoot(tools))(),
      Effect.raceFirst(exitedBeforeBoot),
      Effect.timeoutOrElse({ duration: BOOT_LIMIT, orElse: () => Effect.fail(`the emulator did not finish booting in ${Duration.format(BOOT_LIMIT)}`) }),
    );
    yield* this.adb(tools, ["root"], "restart adb as root");
    yield* this.adb(tools, ["wait-for-device"], "reconnect to the emulator");
    const user = (yield* this.adb(tools, ["shell", "id", "-u"], "check adb runs as root")).trim();
    if (user !== "0") return yield* Effect.fail(`adb runs as user ${user} on the emulator, not root, so it can't reach the app's data`);
    yield* Effect.log(`android: booted the emulator in ${seconds(bootStartedAt)}`);
  }

  private *waitForBoot(tools: SdkTools): EffectGen<void, string> {
    yield* this.adb(tools, ["wait-for-device"], "connect to the emulator");
    while (
      (yield* this.dependencies.Process.result({
        command: tools.adb,
        args: ["shell", "getprop", "sys.boot_completed"],
        cwd: process.cwd(),
        env: {},
      })).stdout.trim() !== "1"
    ) {
      yield* Effect.sleep(Duration.seconds(5));
    }
  }

  /** Launches the app from its launcher icon and fails unless it is still running, uncrashed, once it has settled. */
  private *launch(input: { readonly tools: SdkTools; readonly packageName: string; readonly build: string }): EffectGen<void, string> {
    const { tools, packageName, build } = input;
    yield* this.adb(tools, ["logcat", "-b", "crash", "-c"], "clear the crash log");
    yield* this.adb(tools, ["shell", "monkey", "-p", packageName, "-c", "android.intent.category.LAUNCHER", "1"], `launch build ${build}`);
    yield* Effect.sleep(SETTLE_TIME);
    const crashes = crashesOf({ crashLog: yield* this.adb(tools, ["logcat", "-b", "crash", "-d"], "read the crash log"), packageName });
    if (crashes.length > 0) return yield* Effect.fail(`build ${build} crashed after launch:\n${crashes.join("\n")}`);
    const running = yield* this.dependencies.Process.result({ command: tools.adb, args: ["shell", "pidof", packageName], cwd: process.cwd(), env: {} });
    // pidof itself says nothing when the app isn't running, so an error printed is adb failing to ask.
    if (running.exitCode !== 0 && running.stderr.trim() !== "") {
      return yield* Effect.fail(`The upgrade check could not see whether build ${build} is running: ${running.stderr.trim()}`);
    }
    if (running.exitCode !== 0 || running.stdout.trim() === "") {
      return yield* Effect.fail(`build ${build} was not running ${Duration.format(SETTLE_TIME)} after its launch`);
    }
    yield* Effect.log(`android: build ${build} launched and is running`);
  }

  private *packageState(input: { readonly tools: SdkTools; readonly packageName: string }): EffectGen<InstalledPackageState, string> {
    const dumpsys = yield* this.adb(input.tools, ["shell", "dumpsys", "package", input.packageName], `read ${input.packageName}'s install record`);
    return yield* pipe(
      Effect.fromResult(installedPackageState(dumpsys)),
      Effect.mapError((problem) => `${input.packageName} ${problem}`),
    );
  }

  /** Runs adb against the one emulator; `step` says in the failure what the proof was doing. */
  private *adb(tools: SdkTools, args: ReadonlyArray<string>, step: string): EffectGen<string, string> {
    return yield* pipe(
      effunct(() => this.output({ command: tools.adb, args }))(),
      Effect.mapError((reason) => `The upgrade check could not ${step}: ${reason}`),
    );
  }

  private *output(input: Pick<ProcessInput, "command" | "args">): EffectGen<string, string> {
    return yield* this.dependencies.Process.output({ ...input, cwd: process.cwd(), env: {} });
  }

  private *run(input: Pick<ProcessInput, "command" | "args">): EffectGen<void, string> {
    yield* this.dependencies.Process.run({ ...input, cwd: process.cwd(), env: {} });
  }
}
