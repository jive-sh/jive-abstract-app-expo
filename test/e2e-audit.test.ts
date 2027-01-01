import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Option, Record } from "effect";
import { AUDIT_BASE_ENV, AUDIT_FULL_ENV, PACKAGE_SCHEMA_FILE, currentEnvironment, renderPackageSchema } from "jive-abstract-library";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { EXAMPLE_CONFIG, examplePlanApp, packageJsonText } from "../src/internal/public/example-app.test";
import { PackageJsonSchema, type AppExpoConfig } from "../src/internal/public/manifest";

/**
 * End-to-end process tests for `jive-app-expo cicd audit`'s incremental web (Playwright) and native (Maestro) E2E
 * selection in a real git repository with a fake GitHub Actions API, fake Playwright CLI, fake Expo CLI, and fake
 * Maestro CLI.
 */

setDefaultTimeout(120_000);

const PACKAGE_DIR = resolve(import.meta.dir, "..");
const ENTRYPOINT = resolve(PACKAGE_DIR, "src/entrypoints/jive-app-expo.ts");
const NODE_MODULES = resolve(PACKAGE_DIR, "node_modules");

const tempDirs: Array<string> = [];
let maybeLastPassedCommit = Option.none<string>();
const apiRequests: Array<URL> = [];

const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    apiRequests.push(new URL(request.url));
    return Response.json({
      workflow_runs: Option.toArray(maybeLastPassedCommit).map((head_sha) => ({
        head_sha,
        html_url: "https://github.com/jive-sh/sample-expo/actions/runs/99",
      })),
    });
  },
});

afterAll(() => {
  api.stop(true);
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(input: { readonly cwd: string; readonly args: ReadonlyArray<string> }): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...input.args], { cwd: input.cwd });
  if (result.exitCode !== 0) throw new Error(`git ${input.args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

interface RepoFixture {
  readonly dir: string;
  readonly binDir: string;
  readonly maestroLog: string;
  readonly playwrightLog: string;
  readonly baseCommit: string;
}

function makeExpoRepo(options: { readonly maestroExitCode: number; readonly maybeAudits: AppExpoConfig["audits"] }): RepoFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "expo-e2e-audit-")));
  tempDirs.push(root);
  const dir = join(root, "app");
  const binDir = join(root, "bin");
  mkdirSync(dir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const maestroLog = join(root, "maestro.log");
  const playwrightLog = join(root, "playwright.log");

  const manifest = examplePlanApp({
    ...EXAMPLE_CONFIG,
    web: { subdomain: "sample-expo" },
    domain: Option.none(),
    native: { platforms: ["android"], distribution: "internal" },
    environments: { Production: { web: "production", easEnvironment: "production", variables: {}, branch: Option.none() } },
    preview: Option.none(),
    audits: options.maybeAudits,
  });
  const packageJson = packageJsonText({
    ...manifest,
    name: "sample-expo",
    private: Option.some(true),
  });

  writeFiles(dir, {
    ".gitignore": `node_modules\ndist\n.e2e\n${PACKAGE_SCHEMA_FILE}\n`,
    "package.json": `${packageJson}\n`,
    [PACKAGE_SCHEMA_FILE]: renderPackageSchema(PackageJsonSchema),
    "renovate.json": `${JSON.stringify({ $schema: "https://docs.renovatebot.com/renovate-schema.json", extends: ["github>jive-sh/.github"] })}\n`,
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: { module: "preserve", moduleResolution: "bundler", noEmit: true, strict: true, skipLibCheck: true, types: ["bun"] },
      include: ["index.ts", "src", "e2e"],
    })}\n`,
    "app.json": `${JSON.stringify({ expo: { name: "Sample", slug: "sample", version: "1.0.0", android: { package: "sh.jive.sample" } } })}\n`,
    "index.ts": 'import { app } from "./src/App";\nexport const started = app;\n',
    "src/App.ts": 'import { device } from "./device";\nexport const app = device;\n',
    "src/device/index.web.ts": 'export const device = "web";\n',
    "src/device/index.ts": 'export const device = "native";\n',
    "e2e/a.e2e.ts": 'import { expect, test } from "bun:test";\n\ntest("web a", () => {\n  expect(1).toBe(1);\n});\n',
    "e2e/b.e2e.ts": 'import { expect, test } from "bun:test";\n\ntest("web b", () => {\n  expect(2).toBe(2);\n});\n',
    // Fails if it is ever run: the audit has no preview to run it against.
    "e2e/live.preview.ts": 'import { expect, test } from "bun:test";\n\ntest("preview", () => {\n  expect(1).toBe(2);\n});\n',
    "e2e/native/subflows/auth.yaml": 'appId: ${APP_ID}\n---\n- tapOn: "Sign in"\n',
    "e2e/native/login.yaml": "appId: ${APP_ID}\n---\n- launchApp\n- runFlow: subflows/auth.yaml\n",
    "e2e/native/settings.yaml": 'appId: ${APP_ID}\n---\n- launchApp\n- assertVisible: "Settings"\n',
    "README.md": "# Sample\n",
  });

  // Wire node_modules so tsc finds @types/bun and typescript, plus fake expo and playwright CLIs.
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(NODE_MODULES, "@types"), join(dir, "node_modules", "@types"));
  symlinkSync(join(NODE_MODULES, "typescript"), join(dir, "node_modules", "typescript"));

  const fakeExpo = join(dir, "node_modules", ".bin", "expo");
  writeFileSync(fakeExpo, `#!/bin/sh\necho '{"slug":"sample","version":"1.0.0","android":{"package":"sh.jive.sample"}}'\n`);
  chmodSync(fakeExpo, 0o755);

  const fakePlaywright = join(dir, "node_modules", ".bin", "playwright");
  writeFileSync(fakePlaywright, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${playwrightLog}"\n`);
  chmodSync(fakePlaywright, 0o755);

  const fakeMaestro = join(binDir, "maestro");
  writeFileSync(
    fakeMaestro,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${maestroLog}"`,
      'if [ "$1" = "--version" ]; then echo "1.39.0"; exit 0; fi',
      `exit ${options.maestroExitCode}`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeMaestro, 0o755);

  // Built web export required by audit.
  mkdirSync(join(dir, "dist", "web", "Production"), { recursive: true });
  writeFileSync(join(dir, "dist", "web", "Production", "index.html"), "<html></html>\n");

  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["add", "."] });
  git({ cwd: dir, args: ["commit", "--quiet", "-m", "base"] });
  const baseCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
  return { dir, binDir, maestroLog, playwrightLog, baseCommit };
}

const ISOLATED_ENV_VARS = new Set(["EXPO_TOKEN", "JIVE_BUILD_TARGET", "JIVE_DEPLOY_ENVIRONMENT", "JIVE_PIPELINE_CONTEXT", AUDIT_BASE_ENV, AUDIT_FULL_ENV]);

async function runAuditPr(fixture: RepoFixture, extraEnv: Readonly<Record<string, string>> = {}) {
  apiRequests.length = 0;
  const currentPath = Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => "/usr/bin:/bin");
  const child = Bun.spawn(["bun", ENTRYPOINT, "cicd", "audit"], {
    cwd: fixture.dir,
    env: {
      ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_ENV_VARS.has(name)),
      PATH: `${fixture.binDir}:${currentPath}`,
      NODE_DISABLE_COMPILE_CACHE: "1",
      GITHUB_TOKEN: "run-token",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_NAME: "17/merge",
      GITHUB_BASE_REF: "main",
      GITHUB_HEAD_REF: "feature/e2e",
      GITHUB_REPOSITORY: "jive-sh/sample-expo",
      GITHUB_WORKFLOW_REF: "jive-sh/sample-expo/.github/workflows/pipeline.yml@refs/pull/17/merge",
      GITHUB_API_URL: api.url.origin,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const readLog = (path: string) => {
    try {
      return readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line !== "");
    } catch {
      return [];
    }
  };
  return { exitCode, output: `${stdout}\n${stderr}`, maestroCalls: readLog(fixture.maestroLog), playwrightCalls: readLog(fixture.playwrightLog) };
}

describe("jive-app-expo cicd audit incremental E2E selection on pull requests", () => {
  test("runs only the changed web E2E file and skips Maestro flows", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 0, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "e2e/b.e2e.ts"), 'import { expect, test } from "bun:test";\n\ntest("web b updated", () => {\n  expect(2).toBe(2);\n});\n');
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "update b.e2e.ts"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode, run.output).toBe(0);
    expect(apiRequests.length).toBe(1);
    expect(apiRequests.some((url) => Option.contains(Option.fromNullOr(url.searchParams.get("branch")), "main"))).toBe(true);
    expect(run.output).toContain("Running the 1 of 2 web E2E test file(s) that depend on a changed file:\n  e2e/b.e2e.ts");
    expect(run.output).toContain("web b updated");
    expect(run.output).not.toContain("web a");
    expect(run.output).toContain("None of the 2 android Maestro flow(s) depends on a changed file, so no android native E2E flow runs");
    expect(run.playwrightCalls).toEqual(["install --only-shell chromium"]);
    expect(run.maestroCalls).toEqual([]);
  });

  test("runs only Maestro flows referencing a changed subflow and skips web E2E", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 0, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "e2e/native/subflows/auth.yaml"), 'appId: ${APP_ID}\n---\n- tapOn: "Continue"\n');
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "update auth subflow"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain("None of the 2 web E2E test file(s) depends on a changed file, so no web E2E test runs");
    expect(run.output).toContain("Running the 1 of 2 android Maestro flow(s) that depend on a changed file:\n  e2e/native/login.yaml");
    expect(run.playwrightCalls).toEqual([]);
    expect(run.maestroCalls).toEqual(["--version", "--platform android test -e APP_ID=sh.jive.sample e2e/native/login.yaml"]);
  });

  test("runs all web E2E and skips Maestro when a .web.ts file changes", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 0, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "src/device/index.web.ts"), 'export const device = "web-v2";\n');
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "update web device"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain("Running all 2 web E2E test file(s): src/device/index.web.ts is bundled into the web app");
    expect(run.output).toContain("web a");
    expect(run.output).toContain("web b");
    expect(run.maestroCalls).toEqual([]);
  });

  test("runs all Maestro flows and skips web E2E when a native-only file changes", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 0, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "src/device/index.ts"), 'export const device = "native-v2";\n');
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "update native device"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.playwrightCalls).toEqual([]);
    expect(run.maestroCalls).toEqual(["--version", "--platform android test -e APP_ID=sh.jive.sample e2e/native/login.yaml e2e/native/settings.yaml"]);
  });

  test("skips both web E2E and Maestro when only README.md changes", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 0, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "README.md"), "# Sample updated\n");
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "docs"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.playwrightCalls).toEqual([]);
    expect(run.maestroCalls).toEqual([]);
  });

  test("fails closed when Maestro exits non-zero", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 1, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "e2e/native/settings.yaml"), 'appId: ${APP_ID}\n---\n- launchApp\n- assertVisible: "Prefs"\n');
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "update settings flow"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("maestro (android) E2E failed for e2e/native/settings.yaml");
  });

  test("fails closed when a selected web E2E test fails", async () => {
    const fixture = makeExpoRepo({ maestroExitCode: 0, maybeAudits: Option.none() });
    maybeLastPassedCommit = Option.some(fixture.baseCommit);
    writeFileSync(join(fixture.dir, "e2e/a.e2e.ts"), 'import { expect, test } from "bun:test";\n\ntest("web a fails", () => {\n  expect(1).toBe(2);\n});\n');
    git({ cwd: fixture.dir, args: ["commit", "--quiet", "-am", "break web a"] });

    const run = await runAuditPr(fixture);
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("web e2e failed for e2e/a.e2e.ts");
  });

  test("splits web and android device audits when JIVE_BUILD_TARGET is set with audits.devices", async () => {
    const fixture = makeExpoRepo({
      maestroExitCode: 0,
      maybeAudits: Option.some({
        web: Option.none(),
        devices: Option.some({
          android: { platform: "android", runsOn: Option.none(), requiredSecrets: Option.none() },
        }),
      }),
    });
    maybeLastPassedCommit = Option.none();

    const webRun = await runAuditPr(fixture, { JIVE_BUILD_TARGET: "web" });
    expect(webRun.exitCode, webRun.output).toBe(0);
    expect(webRun.output).toContain("Deferring android native E2E (Maestro) to dedicated device audit target(s): android");
    expect(webRun.playwrightCalls).toEqual(["install --only-shell chromium"]);
    expect(webRun.maestroCalls).toEqual([]);

    const androidRun = await runAuditPr(fixture, { JIVE_BUILD_TARGET: "android" });
    expect(androidRun.exitCode, androidRun.output).toBe(0);
    expect(androidRun.output).toContain("Running device audit target android (android)");
    expect(androidRun.output).not.toContain("--noEmit -p tsconfig.json");
    expect(androidRun.playwrightCalls).toEqual(["install --only-shell chromium"]);
    expect(androidRun.maestroCalls).toEqual(["--version", "--platform android test -e APP_ID=sh.jive.sample e2e/native/login.yaml e2e/native/settings.yaml"]);

    const baseRun = await runAuditPr(fixture, { JIVE_BUILD_TARGET: "base" });
    expect(baseRun.exitCode, baseRun.output).toBe(0);
    expect(baseRun.output).toContain("Base assembly audit complete");
  });
});
