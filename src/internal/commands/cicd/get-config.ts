import { Effect, Option, Schema } from "effect";
import { appExpoModules } from "../../modules";
import { JivePackageConfig } from "../../public/manifest";
import { makeCicdCommand } from "../../common/command";

export const getConfig = makeCicdCommand(
  "get-config",
  "legacy fallback: print this package's validated jive config as JSON for the pipeline's context job",
  function* () {
    const { jive } = yield* (yield* appExpoModules.Package).load();
    if (Option.isNone(jive.cicd)) {
      return yield* Effect.fail(
        "jive.cicd is missing from package.json — get-config is only for packages using legacy jive.cicd config; migrated packages use jive:cicd:build:plan instead",
      );
    }
    process.stdout.write(`${Schema.encodeSync(Schema.fromJsonString(JivePackageConfig))(jive)}\n`);
  },
);
