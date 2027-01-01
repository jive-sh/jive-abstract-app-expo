import { Effect, Option, Result } from "effect";
import { Cli, loadPackageJson, runDevServer } from "jive-abstract-library";
import { ABSTRACT_KEY, PackageJsonSchema } from "../public/manifest";
import { PROCESS_ENV_DECLARATION_FILE, writeProcessEnvDeclaration } from "../variables/process-env-declaration";

/**
 * `jive-app-expo dev`: writes the types of the app's EXPO_PUBLIC_ variables once, so an editor checks their reads before any
 * build, then keeps the package's package.schema.json current while its package.json is edited.
 */
export const dev = Cli.command({
  description: "write the types of the app's EXPO_PUBLIC_ variables, then watch this package and keep its generated package.schema.json current while you work",
  flags: {},
  *run() {
    const written = yield* Effect.result(
      Effect.gen(function* () {
        const { jive } = yield* loadPackageJson(PackageJsonSchema);
        yield* writeProcessEnvDeclaration({ path: PROCESS_ENV_DECLARATION_FILE, config: jive[ABSTRACT_KEY] });
      }),
    );
    // A package.json being edited may not read yet; the next build writes the file.
    if (Result.isFailure(written)) yield* Effect.logWarning(`${PROCESS_ENV_DECLARATION_FILE} is not written: ${written.failure}`);
    yield* Effect.promise(() => runDevServer({ genPackageJsonSchema: Effect.succeed(PackageJsonSchema), maybeWatchPaths: Option.some(["package.json"]) }));
  },
});
