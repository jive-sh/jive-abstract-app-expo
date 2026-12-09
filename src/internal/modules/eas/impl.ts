import { Effect, FileSystem, Option, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { Promotion, deploymentUrl } from "../../hosting/web-target";
import { readExpoToken } from "../../common/expo-token";
import type { NativePlatform } from "../../public/manifest";
import { appExpoModules } from "../index";
import type { ProcessResult } from "../process/interface";
import type { IEas, NativeBuild, WebDeployment } from "./interface";

const EAS_JSON_FILE = "eas.json";

/**
 * Where `eas update` exports the native bundle. It clears the folder it exports into, and its default is
 * `dist`, which would delete the web exports `build` left there for the other environments' deploys.
 */
export const UPDATE_EXPORT_DIR = "dist/eas-update";

/** Statuses of a build that is, or will become, installable; anything else means a new one is needed. */
const USABLE_BUILD_STATUSES = new Set(["NEW", "IN_QUEUE", "IN_PROGRESS", "FINISHED"]);

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** `eas deploy --json`, from eas-cli's `formatWorkerDeploymentJson`. */
const DeployOutput = Schema.Struct({
  identifier: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  aliases: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ url: Schema.NonEmptyString }))),
  production: Schema.OptionFromOptionalKey(Schema.Struct({ url: Schema.NonEmptyString })),
});

/** A build as `eas build:list --json` and `eas build:view --json` print it; `artifacts` is empty until it finishes. */
const Build = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  artifacts: Schema.optionalKey(Schema.NullOr(Schema.Struct({ buildUrl: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)) }))),
});
const Builds = Schema.Array(Build);

const nativeBuildOf = (build: typeof Build.Type): NativeBuild => ({
  id: build.id,
  status: build.status,
  artifactUrl: Option.fromNullishOr(build.artifacts?.buildUrl),
});

/** How often, and for how long, a deploy checks on a build it waits for. EAS builds usually take 10 to 30 minutes. */
const BUILD_POLL_INTERVAL = "30 seconds";
const BUILD_WAIT_LIMIT_MS = 2 * 60 * 60 * 1000;
const FAILED_BUILD_STATUSES = new Set(["ERRORED", "CANCELED"]);

function decodeJson<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  what: string,
  stdout: string,
): Effect.Effect<S["Type"], string> {
  return pipe(
    Effect.try({
      try: () => JSON.parse(stdout) as unknown,
      catch: (e) => `${what} printed something other than JSON: ${(e as Error).message}\n${stdout.trim()}`,
    }),
    Effect.flatMap((json) => Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" })(json)),
    Effect.catchTag("SchemaError", (e) => Effect.fail(`${what} printed JSON of an unexpected shape:\n${formatSchemaError(e.issue)}`)),
  );
}

export class EasImpl extends implementing(appExpoModules.Eas).uses(appExpoModules.Process, FileSystem.FileSystem) implements IEas {
  *deployWeb(input: {
    readonly exportDir: string;
    readonly subdomain: string;
    readonly id: string;
    readonly promotion: Promotion;
    readonly easEnvironment: string;
  }): EffectGen<WebDeployment, string> {
    const promotionArgs = Promotion.$match(input.promotion, {
      Production: () => ["--prod"],
      Alias: ({ alias }) => ["--alias", alias],
      None: () => [],
    });
    const deployArgs = [
      "deploy",
      "--export-dir", input.exportDir,
      "--dev-domain", input.subdomain,
      "--environment", input.easEnvironment,
      "--id", input.id,
      ...promotionArgs,
      "--json", "--non-interactive",
    ];
    const deployed = yield* this.easResult(deployArgs);
    if (deployed.exitCode === 0) return yield* this.promotedUrl(input.promotion, yield* decodeJson(DeployOutput, "eas deploy", deployed.stdout));

    // Deployments are immutable and the id is per commit, so a rerun of the same commit finds its deployment
    // already there. Pointing the promotion at it again makes the rerun succeed, and rerunning an older
    // commit's deploy roll back to it.
    if (!deployed.stderr.includes(`already has a hosting deployment with the "${input.id}" deployment identifier`)) {
      return yield* Effect.fail(`eas ${deployArgs.join(" ")} exited with code ${deployed.exitCode}:\n${deployed.stderr.trim()}`);
    }
    yield* Effect.log(`Deployment ${input.id} already exists; promoting it again`);
    if (input.promotion._tag === "None") {
      return { identifier: input.id, url: deploymentUrl(input.subdomain, input.id) };
    }
    const realiased = yield* this.eas(["deploy:alias", "--id", input.id, ...promotionArgs, "--json", "--non-interactive"]);
    return yield* this.promotedUrl(input.promotion, yield* decodeJson(DeployOutput, "eas deploy:alias", realiased));
  }

  /** The URL `eas deploy` or `eas deploy:alias` reports for the promotion that was asked for. */
  private *promotedUrl(promotion: Promotion, output: Schema.Schema.Type<typeof DeployOutput>): EffectGen<WebDeployment, string> {
    const url = Promotion.$match(promotion, {
      Production: () => Option.map(output.production, ({ url }) => url),
      Alias: () => pipe(output.aliases, Option.flatMap((aliases) => Option.fromNullishOr(aliases[0])), Option.map(({ url }) => url)),
      None: () => Option.some(output.url),
    });
    if (Option.isNone(url)) return yield* Effect.fail(`EAS did not report the URL for its ${promotion._tag} promotion:\n${JSON.stringify(output)}`);
    return { identifier: output.identifier, url: url.value };
  }

  *writeConfig(easJson: string): EffectGen<void, string> {
    const path = resolve(process.cwd(), EAS_JSON_FILE);
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).writeFileString(path, easJson),
      Effect.mapError((e) => `Cannot write ${path}: ${e.message}`),
    );
  }

  *findBuild(input: {
    readonly platform: NativePlatform;
    readonly profile: string;
    readonly runtimeVersion: string;
  }): EffectGen<Option.Option<NativeBuild>, string> {
    const builds = yield* decodeJson(Builds, "eas build:list", yield* this.eas([
      "build:list",
      "--platform", input.platform,
      "--build-profile", input.profile,
      "--runtime-version", input.runtimeVersion,
      "--limit", "10",
      "--json", "--non-interactive",
    ]));
    return Option.map(Option.fromNullishOr(builds.find(({ status }) => USABLE_BUILD_STATUSES.has(status))), nativeBuildOf);
  }

  *waitForBuild(input: { readonly buildId: string }): EffectGen<NativeBuild, string> {
    const startedAt = Date.now();
    while (true) {
      const build = nativeBuildOf(yield* decodeJson(Build, "eas build:view", yield* this.eas(["build:view", input.buildId, "--json", "--non-interactive"])));
      if (build.status === "FINISHED") {
        if (Option.isNone(build.artifactUrl)) return yield* Effect.fail(`EAS reports build ${build.id} finished without a download link`);
        return build;
      }
      if (FAILED_BUILD_STATUSES.has(build.status)) return yield* Effect.fail(`build ${build.id} ended ${build.status}; see its page on expo.dev`);
      if (Date.now() - startedAt > BUILD_WAIT_LIMIT_MS) return yield* Effect.fail(`build ${build.id} is still ${build.status} after two hours`);
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
    }
  }

  *startBuild(input: {
    readonly platform: NativePlatform;
    readonly profile: string;
    readonly message: string;
  }): EffectGen<NativeBuild, string> {
    const builds = yield* decodeJson(Builds, "eas build", yield* this.eas([
      "build",
      "--platform", input.platform,
      "--profile", input.profile,
      "--message", input.message,
      "--no-wait",
      "--json", "--non-interactive",
    ]));
    const [build] = builds;
    if (build === undefined) return yield* Effect.fail("eas build reported no build");
    return nativeBuildOf(build);
  }

  *publishUpdate(input: {
    readonly platform: NativePlatform;
    readonly channel: string;
    readonly easEnvironment: string;
    readonly message: string;
    readonly variables: Readonly<Record<string, string>>;
  }): EffectGen<void, string> {
    yield* this.eas([
      "update",
      "--platform", input.platform,
      "--channel", input.channel,
      "--environment", input.easEnvironment,
      "--message", input.message,
      "--input-dir", UPDATE_EXPORT_DIR,
      "--json", "--non-interactive",
    ], input.variables);
  }

  /** Runs the package's own EAS CLI (the `eas-cli` peer dependency) and returns its stdout. */
  private *eas(args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}): EffectGen<string, string> {
    const result = yield* this.easResult(args, env);
    if (result.exitCode !== 0) return yield* Effect.fail(`eas ${args.join(" ")} exited with code ${result.exitCode}:\n${result.stderr.trim()}`);
    return result.stdout;
  }

  private *easResult(args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}): EffectGen<ProcessResult, string> {
    yield* readExpoToken();
    const binary = resolve(process.cwd(), "node_modules", ".bin", "eas");
    const exists = yield* pipe(
      this.getDependency(FileSystem.FileSystem).exists(binary),
      Effect.mapError((e) => `Cannot check for ${binary}: ${e.message}`),
    );
    if (!exists) return yield* Effect.fail(`${binary} does not exist; the app must depend on "eas-cli" and have its dependencies installed`);
    return yield* this.dependencies.Process.result({ command: binary, args, cwd: process.cwd(), env });
  }
}
