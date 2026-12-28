import { Effect, FileSystem, Option, pipe } from "effect";
import { runLibraryHook, withCiStepTiming } from "jive-abstract-library";
import { join } from "node:path";
import { makeCicdCommand } from "../../common/command";
import { webExportDir } from "../../common/web-export";
import { deployableEnvironments } from "../../hosting/web-target";
import { appExpoModules } from "../../modules";
import type { AppConfig } from "../../modules/expo/interface";
import { ABSTRACT_KEY } from "../../public/manifest";

export const audit = makeCicdCommand(
  "audit",
  "type-check, unit-test, lint and format-check the app, verify every web export, and run affected web (Playwright) and native (Maestro) E2E suites",
  function* () {
    yield* runLibraryHook("audit");
    const config = (yield* (yield* appExpoModules.Package).load()).jive[ABSTRACT_KEY];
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

    const plan = yield* (yield* appExpoModules.E2eSelection).plan({ nativePlatforms: config.native.platforms });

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

    let maybeAppConfig = Option.none<AppConfig>();
    for (const { platform, selection } of plan.native) {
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
  },
);
