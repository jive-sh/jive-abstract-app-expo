import { Effect, FileSystem, Option, pipe } from "effect";
import { OSPlatform, buildPackageManifest, readOptionalPipelineContext } from "jive-abstract-library";
import { join } from "node:path";
import { BUILD_TARGET_ENV_VAR_NAME, resolveBuildTarget, selectDeployEnvironments } from "../../common/build-target";
import { makeCicdCommand } from "../../common/command";
import { environmentVariable } from "../../common/environment";
import { webExportDir } from "../../common/web-export";
import { appConfigErrors } from "../../eas-project/requirements";
import { PREVIEW_CLIENT_PATH, renderPreviewClient } from "../../hosting/preview-client-file";
import { deployableEnvironments } from "../../hosting/web-target";
import { GENERATED_APP_CONFIG_FILE, renderAppConfig } from "../../linking/app-config";
import { appExpoModules } from "../../modules";
import { validateAppExpoManifest } from "../../modules/package/impl";
import { renderEasJson } from "../../native/eas-json";
import { ABSTRACT_KEY, PREVIEW_ENVIRONMENT, PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { PROCESS_ENV_DECLARATION_FILE, writeProcessEnvDeclaration } from "../../variables/process-env-declaration";

/**
 * In a run that deploys a preview, chooses the client the preview is built with, and answers the file that says which. None
 * for an app that names no client, and for any other run, whose exports are all built with what is installed.
 */
function* clientForPreview(input: { readonly rootDir: string; readonly packageJson: PackageJson }) {
  const config = input.packageJson.jive[ABSTRACT_KEY];
  const maybeClient = Option.flatMap(config.preview, (preview) => preview.client);
  if (Option.isNone(maybeClient)) return Option.none<string>();
  const maybeContext = Option.filter(yield* readOptionalPipelineContext("build"), (context) =>
    selectDeployEnvironments({ config, maybeCicd: input.packageJson.jive.cicd, context }).includes(PREVIEW_ENVIRONMENT),
  );
  if (Option.isNone(maybeContext)) return Option.none<string>();
  const context = maybeContext.value;
  const clients = yield* appExpoModules.PreviewClients;
  const client = yield* clients.useForBranch({ appDir: input.rootDir, packageName: maybeClient.value, branch: context.sourceBranch });
  return Option.some(renderPreviewClient({ client, context }));
}

export const build = makeCicdCommand(
  "build",
  "validate package.json, check the app is ready to deploy, write eas.json, package.schema.json, the types of its EXPO_PUBLIC_ variables and the universal links config, and export the web app once per environment (target-aware via JIVE_BUILD_TARGET)",
  function* () {
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    const packageJson = yield* buildPackageManifest({ rootDir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() }, validateAppExpoManifest);
    const config = packageJson.jive[ABSTRACT_KEY];
    const target = yield* resolveBuildTarget(config, environmentVariable(BUILD_TARGET_ENV_VAR_NAME));
    const expo = yield* appExpoModules.Expo;

    // Written first, so the checks below, the exports and every later Expo and EAS command read the same config.
    const maybeAppConfig = renderAppConfig(config);
    yield* expo.writeGeneratedConfig(maybeAppConfig);
    if (Option.isSome(maybeAppConfig)) {
      yield* Effect.log(
        `Wrote ${GENERATED_APP_CONFIG_FILE}, which makes ${Option.getOrThrow(config.domain)} the universal link and App Link domain of: ${config.native.platforms.join(", ")}`,
      );
    }

    // Before the type check, which reads it: the app's code reads each variable as a property of process.env.
    yield* writeProcessEnvDeclaration({ path: join(rootDir, PROCESS_ENV_DECLARATION_FILE), config });
    yield* Effect.log(`Wrote ${PROCESS_ENV_DECLARATION_FILE}, which types the EXPO_PUBLIC_ variables of package.json as properties of process.env`);

    const appConfig = yield* expo.readAppConfig();
    const errors = appConfigErrors(appConfig, config);
    if (errors.length > 0) {
      return yield* Effect.fail(`The app's Expo config is not ready to deploy:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
    }

    if (config.native.platforms.length > 0) {
      yield* (yield* appExpoModules.Eas).writeConfig(renderEasJson(config));
      yield* Effect.log(`Wrote eas.json with a build profile per environment: ${Object.keys(config.environments).join(", ")}`);
    }

    if (target._tag === "Device") {
      yield* Effect.log(`Skipping web exports for device audit target ${target.id} (${target.platform})`);
      yield* Effect.log(`Build complete (${target.id})`);
      return;
    }

    if (target._tag === "Base") {
      const fs = yield* FileSystem.FileSystem;
      const missing: Array<string> = [];
      for (const { name } of deployableEnvironments(config)) {
        const indexHtml = join(webExportDir(name), "index.html");
        const exists = yield* pipe(
          fs.exists(indexHtml),
          Effect.mapError((e) => `Cannot check for ${indexHtml}: ${e.message}`),
        );
        if (!exists) missing.push(`${name} (${indexHtml})`);
      }
      if (missing.length > 0) {
        return yield* Effect.fail(`Missing web export for ${missing.join(", ")} during base assembly; ensure the "web" build target ran and uploaded dist/`);
      }
      yield* Effect.log("Preserved existing web exports in dist/web for base assembly");
      yield* Effect.log("Build complete (base)");
      return;
    }

    // One export per environment, because each inlines its own variables; deploy then uploads the one it needs. Preview is
    // the last, so every other one is exported before the branch's client takes the installed one's place.
    for (const { name, settings } of deployableEnvironments(config)) {
      const outputDir = webExportDir(name);
      const maybePreviewClient = name === PREVIEW_ENVIRONMENT ? yield* clientForPreview({ rootDir, packageJson }) : Option.none<string>();
      yield* Effect.log(`Exporting the web app for ${name} into ${outputDir}`);
      yield* expo.exportWeb({ outputDir, variables: settings.variables });
      if (Option.isSome(maybePreviewClient)) {
        const fs = yield* FileSystem.FileSystem;
        const file = join(outputDir, PREVIEW_CLIENT_PATH);
        yield* pipe(
          fs.makeDirectory(outputDir, { recursive: true }),
          Effect.andThen(fs.writeFileString(file, maybePreviewClient.value)),
          Effect.mapError((e) => `Cannot write ${file}: ${e.message}`),
        );
      }
    }
    yield* Effect.log("Build complete");
  },
);
