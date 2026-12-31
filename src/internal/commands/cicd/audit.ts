import { Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import {
  AuditBuildTargetMode,
  AuditPhaseTrigger,
  BaseAuditMode,
  OSPlatform,
  auditPackageManifest,
  defineAuditCommand,
  withCiStepTiming,
  type AuditContext,
} from "jive-abstract-library";
import { join } from "node:path";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { BUILD_TARGET_ENV_VAR_NAME, deviceAuditTargetIdsByPlatform, resolveBuildTarget } from "../../common/build-target";
import { environmentVariable } from "../../common/environment";
import { layerLive } from "../../common/layer";
import { webExportDir } from "../../common/web-export";
import { deployableEnvironments } from "../../hosting/web-target";
import { appExpoModules } from "../../modules";
import type { PlatformMaestroPlan } from "../../modules/e2e-selection/interface";
import type { AppConfig } from "../../modules/expo/interface";
import { validateAppExpoManifest } from "../../modules/package/impl";
import { ABSTRACT_KEY, PackageJsonSchema, WEB_BUILD_TARGET, type AppExpoConfig, type NativePlatform } from "../../public/manifest";

function* verifyWebExports(config: AppExpoConfig): EffectGen<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  yield* withCiStepTiming(
    "audit:web-export-check",
    Effect.gen(function* () {
      const missing: Array<string> = [];
      for (const { name: environment } of deployableEnvironments(config)) {
        const indexHtml = join(webExportDir(environment), "index.html");
        const exists = yield* pipe(
          fs.exists(indexHtml),
          Effect.mapError((e) => `Cannot check for ${indexHtml}: ${e.message}`),
        );
        if (!exists) missing.push(`${environment} (${indexHtml})`);
      }
      if (missing.length > 0) return yield* Effect.fail(`No web export for ${missing.join(", ")}; run jive:cicd:build first`);
      yield* Effect.log("Every environment has a web export");
    }),
  );
}

function* runNativeMaestroPlans(nativePlans: ReadonlyArray<PlatformMaestroPlan>) {
  let maybeAppConfig = Option.none<AppConfig>();
  for (const { platform, selection } of nativePlans) {
    if (selection._tag === "Empty") {
      yield* Effect.log(`Nothing to run for ${platform} native E2E (Maestro): the package has no e2e/native/**/*.yaml flow for ${platform}`);
      continue;
    }
    if (selection._tag === "Affected" && selection.files.length === 0) {
      yield* Effect.log(`None of the ${selection.total} ${platform} Maestro flow(s) depends on a changed file, so no ${platform} native E2E flow runs`);
      continue;
    }
    yield* Effect.log(
      selection._tag === "Everything"
        ? `Running all ${selection.files.length} ${platform} Maestro flow(s): ${selection.reason}\n  ${selection.files.join("\n  ")}`
        : `Running the ${selection.files.length} of ${selection.total} ${platform} Maestro flow(s) that depend on a changed file:\n  ${selection.files.join("\n  ")}`,
    );
    let appConfig: AppConfig;
    if (Option.isSome(maybeAppConfig)) {
      appConfig = maybeAppConfig.value;
    } else {
      appConfig = yield* (yield* appExpoModules.Expo).readAppConfig();
      maybeAppConfig = Option.some(appConfig);
    }
    const maybeAppId = platform === "android" ? appConfig.androidPackage : appConfig.iosBundleIdentifier;
    const maestro = yield* appExpoModules.Maestro;
    const nativeFlows = selection.files;
    yield* withCiStepTiming(
      "audit:e2e-native",
      Effect.gen(() => maestro.runFlows({ platform, flows: nativeFlows, maybeAppId })),
    );
  }
}

function handleCustomBuildTarget(target: string): Effect.Effect<"handled" | "continue", string> {
  if (target === "" || target === WEB_BUILD_TARGET) {
    return Effect.succeed("continue" as const);
  }
  return pipe(
    Effect.gen(function* () {
      const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
      const packageJson = yield* withCiStepTiming(
        "audit:manifest",
        auditPackageManifest({ rootDir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() }, validateAppExpoManifest),
      );
      const config = packageJson.jive[ABSTRACT_KEY];
      const resolved = yield* resolveBuildTarget(config, Option.some(target));

      if (resolved._tag === "Base") {
        yield* verifyWebExports(config);
        yield* Effect.log("Base assembly audit complete");
        return "handled" as const;
      }

      if (resolved._tag === "Device") {
        yield* Effect.log(`Running device audit target ${resolved.id} (${resolved.platform})`);
        const plan = yield* (yield* appExpoModules.E2eSelection).plan({ nativePlatforms: [resolved.platform], maybeAuditContext: Option.none() });
        yield* runNativeMaestroPlans(plan.native);
        return "handled" as const;
      }

      return "continue" as const;
    }),
    Effect.provide(layerLive),
  );
}

function* runWebAndNativeAudit(context: AuditContext) {
  const packageJson = yield* (yield* appExpoModules.Package).load();
  const config = packageJson.jive[ABSTRACT_KEY];
  const target = yield* resolveBuildTarget(config, environmentVariable(BUILD_TARGET_ENV_VAR_NAME));

  yield* verifyWebExports(config);

  let nativePlatformsForThisLeg: ReadonlyArray<NativePlatform> = config.native.platforms;
  if (target._tag === "Web") {
    const coveredByDeviceTargets = deviceAuditTargetIdsByPlatform(config);
    const deferred: Array<{ readonly platform: NativePlatform; readonly targetIds: ReadonlyArray<string> }> = [];
    const remaining: Array<NativePlatform> = [];
    for (const platform of config.native.platforms) {
      const maybeTargetIds = Option.fromUndefinedOr(coveredByDeviceTargets.get(platform));
      if (Option.isSome(maybeTargetIds)) {
        deferred.push({ platform, targetIds: maybeTargetIds.value });
      } else {
        remaining.push(platform);
      }
    }
    for (const { platform, targetIds } of deferred) {
      yield* Effect.log(`Deferring ${platform} native E2E (Maestro) to dedicated device audit target(s): ${targetIds.join(", ")}`);
    }
    nativePlatformsForThisLeg = remaining;
  }

  const plan = yield* (yield* appExpoModules.E2eSelection).plan({ nativePlatforms: nativePlatformsForThisLeg, maybeAuditContext: Option.some(context) });

  // Web E2E (Playwright)
  if (plan.web._tag === "Empty") {
    yield* Effect.log("Nothing to run for web E2E: the package has no e2e/**/*.e2e.ts file");
  } else if (plan.web._tag === "Affected" && plan.web.files.length === 0) {
    yield* Effect.log(`None of the ${plan.web.total} web E2E test file(s) depends on a changed file, so no web E2E test runs`);
  } else {
    yield* Effect.log(
      plan.web._tag === "Everything"
        ? `Running all ${plan.web.files.length} web E2E test file(s): ${plan.web.reason}\n  ${plan.web.files.join("\n  ")}`
        : `Running the ${plan.web.files.length} of ${plan.web.total} web E2E test file(s) that depend on a changed file:\n  ${plan.web.files.join("\n  ")}`,
    );
    const webE2e = yield* appExpoModules.WebE2e;
    const webFiles = plan.web.files;
    yield* withCiStepTiming(
      "audit:e2e-web",
      Effect.gen(() => webE2e.run({ files: webFiles })),
    );
  }

  // Native E2E (Maestro)
  if (config.native.platforms.length === 0) {
    yield* Effect.log("Skipping native E2E (Maestro): jive.app-expo.native.platforms is empty");
    return;
  }
  if (nativePlatformsForThisLeg.length === 0) return;

  yield* runNativeMaestroPlans(plan.native);
}

export const audit = defineAuditCommand({
  abstraction: PACKAGE_NAME,
  description:
    "validate package.json and package.schema.json, type-check, unit-test, lint and format-check the app, verify every web export, and run affected web (Playwright) and native (Maestro) E2E suites (target-aware via JIVE_BUILD_TARGET)",
  layer: layerLive,
  maybeManifest: Option.some({ schema: PackageJsonSchema, maybeJsonSchema: Option.none(), validate: validateAppExpoManifest }),
  globalInputMatchers: [],
  lintExtensions: [],
  phases: [
    {
      id: "app-expo",
      timingStep: "audit:app-expo",
      trigger: AuditPhaseTrigger.Always(),
      run: ({ context }) => Effect.gen(() => runWebAndNativeAudit(context)),
    },
  ],
  buildTargetMode: AuditBuildTargetMode.Custom({ handle: handleCustomBuildTarget }),
  baseAuditMode: BaseAuditMode.InProcess(),
});
