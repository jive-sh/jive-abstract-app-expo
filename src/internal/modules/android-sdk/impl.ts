import { Duration, Effect, FileSystem, Option, Scope, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { join } from "node:path";
import { environmentVariable } from "../../common/environment";
import { appExpoModules } from "../index";
import type { ProcessInput } from "../process/interface";
import { apkPackageOf, defaultStringResourceOf } from "./apk-dump";
import { EmulatorDevice } from "./device";
import type { AndroidBuildApk, AndroidDevice, ApkContents, IAndroidSdk } from "./interface";

/**
 * The emulator's system image. A Google APIs image (unlike a Google Play one) lets adb run as root, which reaching an
 * app's private data needs; API 35 is what @jive-sh/app's own emulator test runs.
 */
export const SYSTEM_IMAGE = "system-images;android-35;google_apis;x86_64";
/**
 * The build tools whose aapt2 reads an APK. aapt2 reads the binary manifest and resource table directly; the
 * cmdline-tools' apkanalyzer instead re-parses its own decoded manifest as XML, which fails on an attribute value
 * holding a quote, such as the `{"expo-channel-name":"production"}` request headers expo-updates writes. 37.0.0 is
 * the newest on GitHub's ubuntu-26.04 and ubuntu-24.04 images (December 2026), so installing it there finds it in place.
 */
export const BUILD_TOOLS_VERSION = "37.0.0";
const AVD_NAME = "jive-deploy-check";
const BOOT_LIMIT = Duration.minutes(10);

/** The Android SDK's tools, all under ANDROID_HOME. */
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

export class AndroidSdkImpl
  extends implementing(appExpoModules.AndroidSdk).uses(appExpoModules.Process, HttpClient.HttpClient, FileSystem.FileSystem)
  implements IAndroidSdk
{
  *downloadApk({ build, path }: { readonly build: AndroidBuildApk; readonly path: string }): EffectGen<void, string> {
    const startedAt = Date.now();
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
  }

  *readApk(path: string): EffectGen<ApkContents, string> {
    const tools = yield* this.installPackages([`build-tools;${BUILD_TOOLS_VERSION}`]);
    const { packageName, versionCode } = yield* pipe(
      Effect.fromResult(apkPackageOf(yield* this.output({ command: tools.aapt2, args: ["dump", "badging", path] }))),
      Effect.mapError((printed) => `aapt2 dump badging printed ${printed} for the APK`),
    );
    const resources = yield* this.output({ command: tools.aapt2, args: ["dump", "resources", path] });
    return { packageName, versionCode, maybeRuntimeVersion: defaultStringResourceOf({ resources, name: "expo_runtime_version" }) };
  }

  *startEmulator(): EffectGen<AndroidDevice, string, Scope.Scope> {
    // avdmanager and the emulator each find the AVD folder their own way: cmdline-tools 20.0 looks under
    // $XDG_CONFIG_HOME/.android first, which GitHub's ubuntu runners set, while emulator 37.3 never reads
    // XDG_CONFIG_HOME. ANDROID_AVD_HOME is the one place both read first.
    const avdHome = yield* this.makeAvdHome();
    const avdEnv = { ANDROID_AVD_HOME: avdHome };
    const startedAt = Date.now();
    const tools = yield* this.installPackages(["emulator", "platform-tools", SYSTEM_IMAGE]);
    // The emulator needs KVM, which GitHub's Linux runners have but don't open to the runner's user.
    yield* pipe(
      effunct(() =>
        this.run({
          command: "sudo",
          args: [
            "-n",
            "sh",
            "-c",
            `echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' > /etc/udev/rules.d/99-jive-deploy-check-kvm.rules && udevadm control --reload-rules && udevadm trigger --name-match=kvm`,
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
    const device = new EmulatorDevice({ process: this.dependencies.Process, adbPath: tools.adb, emulatorExitCode: emulator.exitCode });
    const exitedBeforeBoot = pipe(
      emulator.exitCode,
      Effect.flatMap((code) => Effect.fail(`the emulator exited with code ${code} before it finished booting; its output above says why`)),
    );
    yield* pipe(
      effunct(() => this.waitForBoot({ device, adbPath: tools.adb }))(),
      Effect.raceFirst(exitedBeforeBoot),
      Effect.timeoutOrElse({ duration: BOOT_LIMIT, orElse: () => Effect.fail(`the emulator did not finish booting in ${Duration.format(BOOT_LIMIT)}`) }),
    );
    yield* device.adb(["root"], "restart adb as root");
    yield* device.adb(["wait-for-device"], "reconnect to the emulator");
    const user = (yield* device.adb(["shell", "id", "-u"], "check adb runs as root")).trim();
    if (user !== "0") return yield* Effect.fail(`adb runs as user ${user} on the emulator, not root, so it can't reach the app's data`);
    yield* Effect.log(`android: booted the emulator in ${seconds(bootStartedAt)}`);
    return device;
  }

  private *makeAvdHome(): EffectGen<string, string, Scope.Scope> {
    const fileSystem = this.getDependency(FileSystem.FileSystem);
    return yield* pipe(
      fileSystem.makeTempDirectoryScoped(),
      Effect.map((folder) => join(folder, "avd")),
      Effect.tap((avdHome) => fileSystem.makeDirectory(avdHome)),
      Effect.mapError((e) => `Cannot make a folder for the emulator's AVD: ${e.message}`),
    );
  }

  /** Accepts the SDK's licenses, installs `packages` where they are missing, and returns the SDK's tools. */
  private *installPackages(packages: ReadonlyArray<string>): EffectGen<SdkTools, string> {
    const maybeAndroidHome = environmentVariable("ANDROID_HOME");
    if (Option.isNone(maybeAndroidHome)) {
      return yield* Effect.fail("ANDROID_HOME is not set, so there is no Android SDK to run the deploy's emulator checks with; GitHub's ubuntu runners set it");
    }
    const tools = sdkTools(maybeAndroidHome.value);
    yield* this.run({ command: "sh", args: ["-c", `yes | "${tools.sdkmanager}" --licenses > /dev/null`] });
    yield* this.run({ command: tools.sdkmanager, args: ["--install", ...packages] });
    return tools;
  }

  private *waitForBoot({ device, adbPath }: { readonly device: AndroidDevice; readonly adbPath: string }): EffectGen<void, string> {
    yield* device.adb(["wait-for-device"], "connect to the emulator");
    while (
      (yield* this.dependencies.Process.result({
        command: adbPath,
        args: ["shell", "getprop", "sys.boot_completed"],
        cwd: process.cwd(),
        env: {},
      })).stdout.trim() !== "1"
    ) {
      yield* Effect.sleep(Duration.seconds(5));
    }
  }

  private *output(input: Pick<ProcessInput, "command" | "args">): EffectGen<string, string> {
    return yield* this.dependencies.Process.output({ ...input, cwd: process.cwd(), env: {} });
  }

  private *run(input: Pick<ProcessInput, "command" | "args">): EffectGen<void, string> {
    yield* this.dependencies.Process.run({ ...input, cwd: process.cwd(), env: {} });
  }
}
