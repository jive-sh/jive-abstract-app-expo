import { Effect, FileSystem, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { loadPackageJson } from "jive-abstract-library";
import { ABSTRACT_KEY, PackageJsonSchema, crossFieldErrors, previewClientErrors, type PackageJson } from "../../public/manifest";
import { appExpoModules } from "../index";
import type { IPackage } from "./interface";

export function validateAppExpoManifest(manifest: PackageJson): Effect.Effect<void, string> {
  const errors = [...crossFieldErrors(manifest.jive.cicd, manifest.jive[ABSTRACT_KEY]), ...previewClientErrors(manifest)];
  return errors.length > 0 ? Effect.fail(`package.json is inconsistent:\n${errors.map((error) => `  - ${error}`).join("\n")}`) : Effect.void;
}

export class PackageImpl extends implementing(appExpoModules.Package).uses(FileSystem.FileSystem) implements IPackage {
  *load(): EffectGen<PackageJson, string> {
    const packageJson = yield* pipe(
      loadPackageJson(PackageJsonSchema),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );
    yield* validateAppExpoManifest(packageJson);
    return packageJson;
  }
}
