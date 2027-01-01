import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { AppExpoConfig } from "../public/manifest";

/** Where the build writes the types of the app's EXPO_PUBLIC_ variables, beside package.json. The template's .gitignore lists it. */
export const PROCESS_ENV_DECLARATION_FILE = "expo-public-env.d.ts";

/** The EXPO_PUBLIC_ names any environment or the preview sets, each once, in order. */
export function publicVariableNames(config: AppExpoConfig): ReadonlyArray<string> {
  const settings = [...Object.values(config.environments), ...Option.toArray(config.preview)];
  return Arr.dedupe(settings.flatMap(({ variables }) => Object.keys(variables))).toSorted();
}

/**
 * Types each of the app's EXPO_PUBLIC_ variables as a property of `process.env`, so the app reads it the one way Expo inlines
 * it, `process.env.EXPO_PUBLIC_NAME`, with `noPropertyAccessFromIndexSignature` on: that option refuses only a name that comes
 * from an index signature. Each can be undefined, since an environment that doesn't set it, and `expo start` by hand, give
 * none.
 */
export function renderProcessEnvDeclaration(config: AppExpoConfig): string {
  const properties = publicVariableNames(config).map((name) => `    readonly ${name}: string | undefined;\n`);
  return [
    "// Written from package.json by every build of jive-abstract-app-expo: the EXPO_PUBLIC_ variables Expo inlines into the app.\n",
    "declare namespace NodeJS {\n",
    "  interface ProcessEnv {\n",
    ...properties,
    "  }\n",
    "}\n",
  ].join("");
}

export function* writeProcessEnvDeclaration(input: { readonly path: string; readonly config: AppExpoConfig }): EffectGen<void, string, FileSystem.FileSystem> {
  const { path, config } = input;
  yield* pipe(
    (yield* FileSystem.FileSystem).writeFileString(path, renderProcessEnvDeclaration(config)),
    Effect.mapError((e) => `Cannot write ${path}: ${e.message}`),
  );
}
