import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { encodeTemplate, renderTemplate, type TemplateFile } from "jive-abstract-abstraction";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Makes an app from src/template the way `jive create app expo` does (the template step's encoding, then create's
 * rendering) and checks it is a working Tamagui app: it installs, type-checks, and its build hook exports the web app.
 * Two settings differ from what `jive create` writes, both because this repository never deploys: the app runs this
 * checkout's hooks rather than the published jive-abstract-app-expo, which isn't on npm yet during its own release, and
 * its Expo config names the fixture's EAS project, which build requires and never contacts.
 */

const PACKAGE_DIR = resolve(import.meta.dir, "..");
const TEMPLATE_DIR = join(PACKAGE_DIR, "src", "template");
const APP_DIR = join(import.meta.dir, "template-app");
const APP_NAME = "jive-abstract-app-expo-template";
const HOOK_ENTRYPOINT = join(PACKAGE_DIR, "src", "entrypoints", "jive-app-expo.ts");
const TIMEOUT = 10 * 60 * 1000;

/** Every file under `directory` but node_modules, as the template step reads the sample. */
function readSample(directory: string): ReadonlyArray<TemplateFile> {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .filter((path) => !path.split("/").includes("node_modules"))
    .map((path) => ({ path, contents: readFileSync(join(directory, path), "utf8") }));
}

function run(command: ReadonlyArray<string>) {
  const result = Bun.spawnSync([...command], { cwd: APP_DIR, env: { ...process.env, EXPO_TOKEN: undefined, CI: "1" }, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

function createApp() {
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"));
  const encoded = encodeTemplate({ files: readSample(TEMPLATE_DIR), replacements: manifest.jive.abstract.replacements });
  expect(encoded.literalsNeverFound).toEqual([]);
  const files = Effect.runSync(renderTemplate({ files: encoded.files, inputs: { packageName: APP_NAME } }));
  rmSync(APP_DIR, { recursive: true, force: true });
  for (const file of files) {
    mkdirSync(dirname(join(APP_DIR, file.path)), { recursive: true });
    writeFileSync(join(APP_DIR, file.path), file.contents);
  }

  const appPackage = JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8"));
  delete appPackage.devDependencies["jive-abstract-app-expo"];
  for (const [script, command] of Object.entries<string>(appPackage.scripts)) {
    appPackage.scripts[script] = command.replaceAll("jive-app-expo ", `bun ${HOOK_ENTRYPOINT} `);
  }
  writeFileSync(join(APP_DIR, "package.json"), JSON.stringify(appPackage, null, 2));

  const fixtureExpo = JSON.parse(readFileSync(join(import.meta.dir, "fixture", "app.json"), "utf8")).expo;
  const appConfig = JSON.parse(readFileSync(join(APP_DIR, "app.json"), "utf8"));
  appConfig.expo.owner = fixtureExpo.owner;
  appConfig.expo.extra = fixtureExpo.extra;
  writeFileSync(join(APP_DIR, "app.json"), JSON.stringify(appConfig, null, 2));
}

describe("an app made from src/template", () => {
  test("installs, type-checks, and builds a web export drawn with Tamagui", () => {
    createApp();
    const install = run(["bun", "install"]);
    expect(install.exitCode, install.output).toBe(0);

    const typeCheck = run(["bunx", "tsc", "--noEmit", "-p", "tsconfig.json"]);
    expect(typeCheck.exitCode, typeCheck.output).toBe(0);

    const build = run(["bun", "run", "jive:cicd:build"]);
    expect(build.exitCode, build.output).toBe(0);
    const bundleDir = join(APP_DIR, "dist", "web", "Production", "_expo", "static", "js", "web");
    const bundle = readdirSync(bundleDir).map((file) => readFileSync(join(bundleDir, file), "utf8")).join("\n");
    expect(bundle).toContain("An Expo app built with Tamagui and deployed by Jive.");
    expect(bundle).toContain("TamaguiProvider");

    const audit = run(["bun", "run", "jive:cicd:audit"]);
    expect(audit.exitCode, audit.output).toBe(0);
  }, TIMEOUT);
});
