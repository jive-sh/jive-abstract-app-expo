import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, Formatter, Option, Record, Schema } from "effect";
import { encodeTemplate, renderTemplate, type TemplateFile } from "jive-abstract-abstraction";
import { currentEnvironment } from "jive-abstract-library";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { GENERATED_APP_CONFIG_FILE, renderAppConfig } from "../src/internal/linking/app-config";
import { ABSTRACT_KEY, type NativePlatform } from "../src/internal/public/manifest";
import { PROCESS_ENV_DECLARATION_FILE } from "../src/internal/variables/process-env-declaration";

/**
 * Makes an app from src/template the way `jive create app expo` does (the template step's encoding, then create's
 * rendering) and checks it is a working Tamagui app: it installs, its build hook exports the web app, and its audit passes.
 * Two settings differ from what `jive create` writes, both because this repository never deploys: the app gets this
 * checkout in place of the published jive-abstract-app-expo, which isn't on npm yet during its own release, and
 * its Expo config names the fixture's EAS project, which build requires and never contacts.
 */

setDefaultTimeout(10 * 60 * 1000);

const ABSTRACT = "jive-abstract-app-expo";
const PACKAGE_DIR = resolve(import.meta.dir, "..");
const BUILT_ABSTRACT_DIR = join(PACKAGE_DIR, "dist", "base");
const TEMPLATE_DIR = join(PACKAGE_DIR, "src", "template");
const APP_NAME = "jive-abstract-app-expo-template";
const HOOK_ENTRYPOINT = join(PACKAGE_DIR, "src", "entrypoints", "jive-app-expo.ts");
/** Outside this repository, whose .gitignore would hide an app in it from the linter. */
const APP_DIR = realpathSync(mkdtempSync(join(tmpdir(), "jive-app-expo-template-")));
const FAKE_BIN_DIR = realpathSync(mkdtempSync(join(tmpdir(), "jive-app-expo-template-bin-")));
afterAll(() => {
  rmSync(APP_DIR, { recursive: true, force: true });
  rmSync(FAKE_BIN_DIR, { recursive: true, force: true });
});

/** Every file under `directory` but node_modules, as the template step reads the sample. */
function readSample(directory: string): ReadonlyArray<TemplateFile> {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .filter((path) => !path.split("/").includes("node_modules"))
    .map((path) => ({ path, contents: readFileSync(join(directory, path), "utf8") }));
}

const ISOLATED_ENV_VARS = new Set(["EXPO_TOKEN", "JIVE_BUILD_TARGET", "JIVE_DEPLOY_ENVIRONMENT", "JIVE_PIPELINE_CONTEXT"]);

function runWithEnv(envOverrides: Readonly<Record<string, string>>, ...command: ReadonlyArray<string>) {
  const result = Bun.spawnSync([...command], {
    cwd: APP_DIR,
    env: { ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_ENV_VARS.has(name)), CI: "1", ...envOverrides },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

function run(...command: ReadonlyArray<string>) {
  return runWithEnv({}, ...command);
}

const Strings = Schema.Record(Schema.String, Schema.String);
const Fields = Schema.Record(Schema.String, Schema.Unknown);
const AbstractManifest = Schema.Struct({ version: Schema.String, jive: Schema.Struct({ abstract: Schema.Struct({ replacements: Strings }) }) });
const AppManifest = Schema.Struct({ scripts: Strings, devDependencies: Schema.StructWithRest(Schema.Struct({ [ABSTRACT]: Schema.String }), [Strings]) });
const AppConfig = Schema.Struct({ expo: Fields });
const AppPackage = Schema.Struct({ jive: Schema.StructWithRest(Schema.Struct({ [ABSTRACT_KEY]: Fields }), [Fields]) });
const EasProject = Schema.Struct({ extra: Schema.Struct({ eas: Schema.Struct({ projectId: Schema.String }) }) });

const readJson = <A>(schema: Schema.Codec<A, unknown, never, never>, path: string): A =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema))(readFileSync(path, "utf8"));
/** Rewrites some of the top-level fields of a JSON file and leaves the others as they are. */
const rewriteJson = (path: string, fields: Readonly<Record<string, unknown>>) =>
  writeFileSync(path, Formatter.formatJson({ ...readJson(Fields, path), ...fields }, { space: 2 }));

const abstractManifest = readJson(AbstractManifest, join(PACKAGE_DIR, "package.json"));

async function createApp() {
  const encoded = encodeTemplate({ files: readSample(TEMPLATE_DIR), replacements: abstractManifest.jive.abstract.replacements });
  expect(encoded.literalsNeverFound).toEqual([]);
  const files = Effect.runSync(renderTemplate({ files: encoded.files, inputs: { packageName: APP_NAME } }));
  await Promise.all(files.map((file) => Bun.write(join(APP_DIR, file.path), file.contents)));

  const packageJson = join(APP_DIR, "package.json");
  const { scripts, devDependencies } = readJson(AppManifest, packageJson);
  rewriteJson(packageJson, {
    scripts: Record.map(scripts, (command) => command.replaceAll("jive-app-expo ", `bun ${HOOK_ENTRYPOINT} `)),
    devDependencies: Record.remove(devDependencies, ABSTRACT),
  });

  const appJson = join(APP_DIR, "app.json");
  const easProject = Record.filter(
    readJson(AppConfig, join(import.meta.dir, "fixture", "app.json")).expo,
    (_, field) => field === "owner" || field === "extra",
  );
  rewriteJson(appJson, { expo: { ...readJson(AppConfig, appJson).expo, ...easProject } });
}

test("a new app installs a version of this package that has what its files use", () => {
  const { devDependencies } = readJson(AppManifest, join(TEMPLATE_DIR, "package.json"));
  expect(Bun.semver.satisfies(abstractManifest.version, devDependencies[ABSTRACT])).toBe(true);
});

/** The longest name DNS allows, 253 characters. */
const LONGEST_DOMAIN = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
const PLATFORMS: ReadonlyArray<ReadonlyArray<NativePlatform>> = [["ios"], ["android"], ["ios", "android"]];

describe("an app made from src/template", () => {
  beforeAll(async () => {
    if (!existsSync(join(BUILT_ABSTRACT_DIR, "package.json"))) {
      throw new Error(`${BUILT_ABSTRACT_DIR} does not exist; run bun run jive:cicd:build before running test/template.test.ts`);
    }
    await createApp();
    const install = run("bun", "install");
    expect(install.exitCode, install.output).toBe(0);
    symlinkSync(BUILT_ABSTRACT_DIR, join(APP_DIR, "node_modules", ABSTRACT));
    // The audit reads the app's files as git lists them.
    expect(run("git", "init", "--quiet", ".").exitCode).toBe(0);
  });

  test("builds a web export drawn with Tamagui, plans builds and deploys, and passes its audit including real Playwright web E2E as created", () => {
    const buildPlan = run("bun", "run", "jive:cicd:build:plan");
    expect(buildPlan.exitCode, buildPlan.output).toBe(0);
    expect(buildPlan.output).toContain('"id":"web"');

    const deployPlan = runWithEnv(
      {
        JIVE_PIPELINE_CONTEXT: JSON.stringify({
          provider: "Github",
          repository: { owner: "jive-sh", name: APP_NAME },
          sourceBranch: "main",
          sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
          event: { type: "COMMIT" },
        }),
      },
      "bun",
      "run",
      "jive:cicd:deploy:plan",
    );
    expect(deployPlan.exitCode, deployPlan.output).toBe(0);
    expect(deployPlan.output).toContain('"name":"Deploy Production"');

    // A variable the app reads below, which the build types as a property of process.env.
    const packageJson = join(APP_DIR, "package.json");
    const manifestText = readFileSync(packageJson, "utf8");
    expect(manifestText.split('"variables": {}')).toHaveLength(2);
    writeFileSync(packageJson, manifestText.replace('"variables": {}', '"variables": { "EXPO_PUBLIC_SERVER_URL": "https://api.example.com" }'));
    const build = run("bun", "run", "jive:cicd:build");
    expect(build.exitCode, build.output).toBe(0);
    expect(readFileSync(join(APP_DIR, PROCESS_ENV_DECLARATION_FILE), "utf8")).toContain("readonly EXPO_PUBLIC_SERVER_URL: string | undefined;");
    const bundleDir = join(APP_DIR, "dist", "web", "Production", "_expo", "static", "js", "web");
    const bundle = readdirSync(bundleDir)
      .map((file) => readFileSync(join(bundleDir, file), "utf8"))
      .join("\n");
    expect(bundle).toContain("An Expo app built with Tamagui and deployed by Jive.");
    expect(bundle).toContain("TamaguiProvider");

    // The one way to read a variable that Expo puts into the app, with a dot, which passes the library's settings since it is
    // typed as a property.
    writeFileSync(
      join(APP_DIR, "src", "server.ts"),
      ['import * as Option from "effect/Option";', "", "export const maybeServer = Option.fromUndefinedOr(process.env.EXPO_PUBLIC_SERVER_URL);", ""].join("\n"),
    );
    const audit = run("bun", "run", "jive:cicd:audit");
    expect(audit.exitCode, audit.output).toBe(0);
    expect(audit.output).toContain("--noEmit -p tsconfig.json");
    expect(audit.output).not.toContain("The rules that need types leave out");
    expect(audit.output).toContain("Every environment has a web export");
    expect(audit.output).toContain("Running all 1 web E2E test file(s):");
    expect(audit.output).toContain("renders the home screen and counts taps");
    expect(audit.output).toContain("Skipping native E2E (Maestro): jive.app-expo.native.platforms is empty");
  });

  test("passes its audit after a build with a domain and native apps, invoking Maestro for ios and android", () => {
    const packageJson = join(APP_DIR, "package.json");
    const appJson = join(APP_DIR, "app.json");
    const { jive } = readJson(AppPackage, packageJson);
    const { expo } = readJson(AppConfig, appJson);
    rewriteJson(packageJson, {
      jive: {
        ...jive,
        [ABSTRACT_KEY]: { ...jive[ABSTRACT_KEY], domain: "app.example.com", native: { platforms: ["ios", "android"], distribution: "internal" } },
      },
    });
    const id = "sh.jive.abstractappexpo.template";
    rewriteJson(appJson, {
      expo: {
        ...expo,
        runtimeVersion: { policy: "appVersion" },
        updates: { url: `https://u.expo.dev/${Schema.decodeUnknownSync(EasProject)(expo).extra.eas.projectId}` },
        android: { package: id },
        ios: { bundleIdentifier: id },
      },
    });
    // What the audit reads is what git doesn't ignore. The build may write one such file and change none.
    expect(run("git", "add", "--all").exitCode).toBe(0);
    const build = run("bun", "run", "jive:cicd:build");
    expect(build.exitCode, build.output).toBe(0);
    expect(
      run("git", "status", "--porcelain")
        .output.split("\n")
        .filter((line) => !line.startsWith("A  ")),
    ).toEqual([`?? ${GENERATED_APP_CONFIG_FILE}`, ""]);

    // The other files a build can generate, each as an app's config in a folder of its own, read by the same audit.
    for (const platforms of PLATFORMS) {
      for (const domain of ["a.co", "app.example.com", LONGEST_DOMAIN]) {
        const maybeSource = renderAppConfig({ domain: Option.some(domain), native: { platforms, distribution: "internal" } });
        const folder = join(APP_DIR, "generated", `${platforms.join("-")}-${domain.length}`);
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, GENERATED_APP_CONFIG_FILE), Option.getOrThrow(maybeSource));
      }
    }

    const maestroLog = join(FAKE_BIN_DIR, "maestro-calls.log");
    const fakeMaestro = join(FAKE_BIN_DIR, "maestro");
    writeFileSync(fakeMaestro, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${maestroLog}"\nif [ "$1" = "--version" ]; then echo "1.39.0"; fi\n`);
    chmodSync(fakeMaestro, 0o755);
    const currentPath = Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => "/usr/bin:/bin");
    const audit = runWithEnv({ PATH: `${FAKE_BIN_DIR}:${currentPath}` }, "bun", "run", "jive:cicd:audit");
    rmSync(join(APP_DIR, "generated"), { recursive: true });
    expect(audit.exitCode, audit.output).toBe(0);
    expect(audit.output).toContain("Every environment has a web export");
    expect(audit.output).toContain("Running all 1 ios Maestro flow(s):");
    expect(audit.output).toContain("Running all 1 android Maestro flow(s):");
    expect(readFileSync(maestroLog, "utf8").trim().split("\n")).toEqual([
      "--version",
      `--platform ios test -e APP_ID=${id} e2e/native/home.yaml`,
      "--version",
      `--platform android test -e APP_ID=${id} e2e/native/home.yaml`,
    ]);
  });

  test("fails its audit on a null, an Option without maybe, a value that can be null and an unformatted file", () => {
    const added = join(APP_DIR, "src", "Greeting.tsx");
    writeFileSync(
      added,
      [
        'import * as Option from "effect/Option";',
        'import { useColorScheme } from "react-native";',
        'import { Paragraph } from "tamagui";',
        "",
        "export const nobody = null;",
        'export const name = Option.some("Ann");',
        "",
        "export function Greeting() {",
        "  const scheme = useColorScheme();",
        "    return <Paragraph>{scheme}</Paragraph>;",
        "}",
        "",
      ].join("\n"),
    );
    const audit = run("bun", "run", "jive:cicd:audit");
    rmSync(added);
    expect(audit.exitCode, audit.output).toBe(1);
    for (const problem of [
      /null is banned.*\n +at src\/Greeting\.tsx:5:23/,
      /maybe-prefix\n +at src\/Greeting\.tsx:6:14/,
      /no-inferred-nullish\n +at src\/Greeting\.tsx:9:18/,
      /^src\/Greeting\.tsx$/m,
    ]) {
      expect(audit.output).toMatch(problem);
    }
  });
});
