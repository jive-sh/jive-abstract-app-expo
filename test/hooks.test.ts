import { describe, expect, test } from "bun:test";
import { Array as Arr, Option, Record, Schema, pipe } from "effect";
import {
  AUDIT_BASE_ENV,
  AUDIT_FULL_ENV,
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  PACKAGE_SCHEMA_FILE,
  currentEnvironment,
  renderPackageSchema,
} from "jive-abstract-library";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GENERATED_APP_CONFIG_FILE, renderAppConfig } from "../src/internal/linking/app-config";
import { ABSTRACT_KEY, PackageJsonSchema } from "../src/internal/public/manifest";

/**
 * Runs the hooks against the fixture app in test/fixture the way Jive's pipeline does, up to the point where
 * they would contact EAS: this repository is a library and never deploys. What happens on EAS is covered by
 * src/internal/modules/eas/impl.test.ts, against eas-cli output recorded from a real project, and live by the
 * first app's own pipeline.
 */

const FIXTURE_DIR = resolve(import.meta.dir, "fixture");
const LABELS = ["Staging", "Production", "Preview"] as const;
const TIMEOUT = 10 * 60 * 1000;

const pullRequest = JSON.stringify({
  provider: "Github",
  repository: { owner: "jive-sh", name: "jive-abstract-app-expo" },
  sourceBranch: "feature",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "PULL_REQUEST", id: "7", destinationBranch: "main" },
});

const readFixture = (file: string) => readFileSync(join(FIXTURE_DIR, file), "utf8");

const EasJson = Schema.fromJsonString(Schema.Struct({ build: Schema.Record(Schema.String, Schema.Unknown) }));

/** What `expo config --type introspect` says a native build of the app would contain, as far as the links test reads it. */
const Introspection = Schema.fromJsonString(
  Schema.Struct({
    _internal: Schema.Struct({
      modResults: Schema.Struct({
        android: Schema.Struct({
          manifest: Schema.Struct({
            manifest: Schema.Struct({
              application: Schema.Array(Schema.Struct({ activity: Schema.Array(Schema.Struct({ "intent-filter": Schema.Array(Schema.Unknown) })) })),
            }),
          }),
        }),
        ios: Schema.Struct({ entitlements: Schema.Record(Schema.String, Schema.Unknown) }),
      }),
    }),
  }),
);

const ISOLATED_ENV_VARS = new Set([
  "EXPO_TOKEN",
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "GITHUB_REPOSITORY",
  "GITHUB_WORKFLOW_REF",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "JIVE_BUILD_TARGET",
  "JIVE_DEPLOY_ENVIRONMENT",
  "JIVE_PIPELINE_CONTEXT",
  AUDIT_BASE_ENV,
  AUDIT_FULL_ENV,
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
]);

function hook(script: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bun", "run", script], {
    cwd: FIXTURE_DIR,
    env: {
      ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_ENV_VARS.has(name)),
      [CI_TELEMETRY_DISABLED_ENV]: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

/** The one environment label inlined into an export's JavaScript bundle. */
function labelsIn(environment: string): ReadonlyArray<string> {
  const dir = join(FIXTURE_DIR, "dist", "web", environment, "_expo", "static", "js", "web");
  const bundle = readdirSync(dir)
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n");
  return LABELS.filter((label) => bundle.includes(`"${label}"`));
}

describe("the hooks, run against test/fixture", () => {
  test(
    "get-config prints only the validated jive block on stdout",
    () => {
      const { exitCode, stdout } = hook("jive:cicd:get-config");
      expect(exitCode).toBe(0);
      expect(Object.keys(JSON.parse(stdout)).sort()).toEqual(["app-expo", "cicd"]);
    },
    TIMEOUT,
  );

  test(
    "build exports each environment with its own variables, and audit checks the app's code and every export",
    () => {
      const build = hook("jive:cicd:build");
      expect(build.exitCode, build.stderr).toBe(0);
      for (const environment of LABELS) expect(labelsIn(environment)).toEqual([environment]);
      expect(Object.keys(Schema.decodeUnknownSync(EasJson)(readFixture("eas.json")).build).sort()).toEqual(["production", "staging"]);
      expect(readFixture(PACKAGE_SCHEMA_FILE)).toBe(renderPackageSchema(PackageJsonSchema));
      expect(readdirSync(FIXTURE_DIR)).not.toContain(GENERATED_APP_CONFIG_FILE);

      const audit = hook("jive:cicd:audit", { [AUDIT_FULL_ENV]: "1" });
      expect(audit.exitCode, `${audit.stdout}${audit.stderr}`).toBe(0);
      expect(audit.stderr).toContain("--noEmit -p tsconfig.json");
      expect(audit.stderr).toContain("Every environment has a web export\n");
      expect(audit.stderr).toContain("Nothing to run for web E2E: the package has no e2e/**/*.e2e.ts file\n");
      expect(audit.stderr).toContain("Nothing to run for android native E2E (Maestro): the package has no e2e/native/**/*.yaml flow for android\n");

      const schemaPath = join(FIXTURE_DIR, PACKAGE_SCHEMA_FILE);
      const originalSchema = readFixture(PACKAGE_SCHEMA_FILE);
      const packageJsonPath = join(FIXTURE_DIR, "package.json");
      const originalPackageJson = readFixture("package.json");
      try {
        rmSync(schemaPath);
        const missingSchema = hook("jive:cicd:audit");
        expect(missingSchema.exitCode).toBe(1);
        expect(missingSchema.stderr).toContain("package.schema.json is missing. Run `bun run jive:cicd:build` or `bun run dev`");

        writeFileSync(schemaPath, "{}\n");
        const staleSchema = hook("jive:cicd:audit");
        expect(staleSchema.exitCode).toBe(1);
        expect(staleSchema.stderr).toContain(
          "package.schema.json is out of date and does not match this abstract's generated schema. Run `bun run jive:cicd:build` or `bun run dev`",
        );

        writeFileSync(schemaPath, originalSchema);
        const parsed: Record<string, unknown> = JSON.parse(originalPackageJson);
        writeFileSync(packageJsonPath, `${JSON.stringify({ ...parsed, $schema: "./wrong.schema.json" }, JSON.parse("null"), 2)}\n`);
        const wrongRef = hook("jive:cicd:audit");
        expect(wrongRef.exitCode).toBe(1);
        expect(wrongRef.stderr).toContain('package.json must declare "$schema": "./package.schema.json"');

        writeFileSync(packageJsonPath, `${JSON.stringify(Record.remove(parsed, "$schema"), JSON.parse("null"), 2)}\n`);
        const missingRef = hook("jive:cicd:audit");
        expect(missingRef.exitCode).toBe(1);
        expect(missingRef.stderr).toContain('package.json must declare "$schema": "./package.schema.json"');
      } finally {
        writeFileSync(packageJsonPath, originalPackageJson);
        writeFileSync(schemaPath, originalSchema);
      }

      for (const environment of ["Staging", "Preview"]) rmSync(join(FIXTURE_DIR, "dist", "web", environment, "index.html"));
      const incomplete = hook("jive:cicd:audit");
      expect(incomplete.exitCode).toBe(1);
      expect(incomplete.stderr).toEndWith(
        '✗ No web export for Staging (dist/web/Staging/index.html), Preview (dist/web/Preview/index.html); run jive:cicd:build first\nerror: script "jive:cicd:audit" exited with code 1\n',
      );
    },
    TIMEOUT,
  );

  test(
    "deploy:plan plans a deploy to exactly one URL per environment and refuses an unknown one",
    () => {
      const urls = Object.fromEntries(
        LABELS.map((environment) => [
          environment,
          hook("jive:cicd:deploy:plan", { JIVE_DEPLOY_ENVIRONMENT: environment, JIVE_PIPELINE_CONTEXT: pullRequest }).stdout,
        ]),
      );
      expect(urls).toEqual({
        Staging: '{"deploy":true,"url":"https://jive-abstract-app-expo-fixture--staging.expo.app/"}\n',
        Production: '{"deploy":true,"url":"https://jive-abstract-app-expo-fixture.expo.app/"}\n',
        Preview: '{"deploy":true,"url":"https://jive-abstract-app-expo-fixture--pr-7-1a2b3c4d.expo.app/"}\n',
      });
      const unknown = hook("jive:cicd:deploy:plan", { JIVE_DEPLOY_ENVIRONMENT: "Elsewhere", JIVE_PIPELINE_CONTEXT: pullRequest });
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stdout).toBe("");
    },
    TIMEOUT,
  );

  test(
    "Expo builds the generated config's universal links into the Android manifest and iOS entitlements",
    () => {
      // The fixture keeps domain null so no run of its pipeline could register a domain on its real EAS
      // project; this writes what build would generate for a domain on both platforms.
      const config = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(readFixture("package.json")).jive[ABSTRACT_KEY];
      const maybeAppConfig = renderAppConfig({
        ...config,
        domain: Option.some("fixture.example.com"),
        native: { ...config.native, platforms: ["ios", "android"] },
      });
      const generated = join(FIXTURE_DIR, GENERATED_APP_CONFIG_FILE);
      writeFileSync(generated, Option.getOrThrow(maybeAppConfig));
      try {
        const result = Bun.spawnSync([join(FIXTURE_DIR, "node_modules", ".bin", "expo"), "config", "--json", "--type", "introspect"], {
          cwd: FIXTURE_DIR,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const { modResults } = Schema.decodeUnknownSync(Introspection)(result.stdout.toString())._internal;
        const mainActivity = pipe(
          modResults.android.manifest.manifest.application,
          Arr.head,
          Option.flatMap(({ activity }) => Arr.head(activity)),
          Option.getOrThrow,
        );
        const verified = mainActivity["intent-filter"].filter((filter) => JSON.stringify(filter).includes('"android:autoVerify":"true"'));
        expect(verified).toEqual([
          {
            $: { "android:autoVerify": "true", "data-generated": "true" },
            action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
            data: [{ $: { "android:scheme": "https", "android:host": "fixture.example.com" } }],
            category: [{ $: { "android:name": "android.intent.category.BROWSABLE" } }, { $: { "android:name": "android.intent.category.DEFAULT" } }],
          },
        ]);
        expect(modResults.ios.entitlements["com.apple.developer.associated-domains"]).toEqual(["applinks:fixture.example.com"]);
      } finally {
        rmSync(generated, { force: true });
      }
    },
    TIMEOUT,
  );

  test(
    "deploy stops before contacting EAS when the pipeline gave it no Expo token",
    () => {
      const { exitCode, stderr } = hook("jive:cicd:deploy", { JIVE_DEPLOY_ENVIRONMENT: "Preview", JIVE_PIPELINE_CONTEXT: pullRequest });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("EXPO_TOKEN is not set");
    },
    TIMEOUT,
  );
});
