import { Duration, Effect, FileSystem, Option, Scope, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { join } from "node:path";
import type { AndroidDevice, SharedEmulator } from "../android-sdk/interface";
import { androidPackageName, installedPackageState, type AndroidPackageName, type InstalledPackageState } from "../android-sdk/package-state";
import { appExpoModules } from "../index";
import type { AndroidUpgrade, IAndroidUpgradeCheck } from "./interface";

/** Where the proof leaves its mark in the app's private data, which an upgrade must keep. */
const MARKER_FILE = "jive-upgrade-check";
/**
 * What the mark says. The check owns it, so nothing read from a site or EAS (a build id) is ever written into the
 * device's shell; the emulator starts wiped (`-wipe-data`), so the mark can only come from this run.
 */
export const MARKER_VALUE = "written-before-the-upgrade";
/** How long an app must stay running after its launch to count as launched. */
const SETTLE_TIME = Duration.seconds(15);

export class AndroidUpgradeCheckImpl
  extends implementing(appExpoModules.AndroidUpgradeCheck).uses(appExpoModules.AndroidSdk, FileSystem.FileSystem)
  implements IAndroidUpgradeCheck
{
  *prove(input: AndroidUpgrade & { readonly emulator: SharedEmulator }): EffectGen<void, string> {
    yield* pipe(effunct(() => this.proveInScope(input))(), Effect.scoped);
  }

  private *proveInScope(input: AndroidUpgrade & { readonly emulator: SharedEmulator }): EffectGen<void, string, Scope.Scope> {
    const startedAt = Date.now();
    const { AndroidSdk } = this.dependencies;
    const { installed, upgrade } = input;
    const packageName = yield* Effect.fromResult(androidPackageName(input.packageName));
    yield* Effect.log(
      `android: proving build ${upgrade.buildId} (runtime ${upgrade.runtimeVersion}) upgrades build ${installed.buildId}, which install-links.json names today`,
    );

    const folder = yield* pipe(
      this.getDependency(FileSystem.FileSystem).makeTempDirectoryScoped(),
      Effect.mapError((e) => `Cannot make a folder for the APKs: ${e.message}`),
    );
    const installedApk = join(folder, "installed.apk");
    const upgradeApk = join(folder, "upgrade.apk");
    yield* AndroidSdk.downloadApk({ build: installed, path: installedApk });
    yield* AndroidSdk.downloadApk({ build: upgrade, path: upgradeApk });
    const upgradeVersionCode = yield* this.checkUpgradeApk({ apk: upgradeApk, packageName, runtimeVersion: upgrade.runtimeVersion });

    const device = yield* input.emulator;
    const { buildId } = upgrade;
    yield* device.adb(["install", installedApk], `install build ${installed.buildId}`);
    yield* device.launch({ packageName, buildId: installed.buildId, runFor: SETTLE_TIME });
    yield* device.adb(["shell", `echo ${MARKER_VALUE} > /data/data/${packageName}/${MARKER_FILE}`], "write the marker into the app's data");
    const before = yield* this.packageState({ device, packageName });

    yield* device.adb(["install", "-r", upgradeApk], `install build ${buildId} over build ${installed.buildId}`);
    yield* device.launch({ packageName, buildId, runFor: SETTLE_TIME });
    const after = yield* this.packageState({ device, packageName });
    const marker = (yield* device.adb(["shell", `cat /data/data/${packageName}/${MARKER_FILE}`], "read the marker back")).trim();

    if (marker !== MARKER_VALUE)
      return yield* Effect.fail(`build ${buildId} lost the app's data: the marker read "${marker}" after the upgrade, not "${MARKER_VALUE}"`);
    if (after.firstInstallTime !== before.firstInstallTime) {
      return yield* Effect.fail(
        `build ${buildId} installed as a new app, not an upgrade: its first-install time changed from ${before.firstInstallTime} to ${after.firstInstallTime}`,
      );
    }
    if (after.versionCode !== upgradeVersionCode) {
      return yield* Effect.fail(`the device runs version code ${after.versionCode} after the upgrade, not build ${buildId}'s ${upgradeVersionCode}`);
    }
    yield* Effect.log(
      `android: build ${buildId} upgrades build ${installed.buildId}, keeps its data and runs runtime ${upgrade.runtimeVersion}; the check took ${Math.round((Date.now() - startedAt) / 1000)} s`,
    );
  }

  /** Checks the APK is the app's and carries the runtime version, before any emulator starts; returns its version code. */
  private *checkUpgradeApk(input: {
    readonly apk: string;
    readonly packageName: AndroidPackageName;
    readonly runtimeVersion: string;
  }): EffectGen<string, string> {
    const { packageName, versionCode, maybeRuntimeVersion } = yield* this.dependencies.AndroidSdk.readApk(input.apk);
    if (packageName !== input.packageName) return yield* Effect.fail(`the new APK is ${packageName}, not ${input.packageName}`);
    if (Option.isNone(maybeRuntimeVersion)) return yield* Effect.fail("the new APK has no expo_runtime_version string resource, so it carries no runtime");
    if (maybeRuntimeVersion.value !== input.runtimeVersion) {
      return yield* Effect.fail(`the new APK carries runtime ${maybeRuntimeVersion.value}, not ${input.runtimeVersion}`);
    }
    return versionCode;
  }

  private *packageState(input: { readonly device: AndroidDevice; readonly packageName: AndroidPackageName }): EffectGen<InstalledPackageState, string> {
    const dumpsys = yield* input.device.adb(["shell", "dumpsys", "package", input.packageName], `read ${input.packageName}'s install record`);
    return yield* pipe(
      Effect.fromResult(installedPackageState(dumpsys)),
      Effect.mapError((problem) => `${input.packageName} ${problem}`),
    );
  }
}
