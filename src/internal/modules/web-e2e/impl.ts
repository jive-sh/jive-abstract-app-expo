import { Effect, FileSystem, Option, Record, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { currentEnvironment } from "jive-abstract-library";
import { resolve } from "node:path";
import { environmentVariable } from "../../common/environment";
import { PLAYWRIGHT_BROWSERS_RELATIVE_DIR, PREVIEW_URL_VARIABLE } from "../../e2e/conventions";
import { appExpoModules } from "../index";
import type { IWebE2e } from "./interface";

/** Builds the `bun test` arguments for the selected web E2E files, prefixing `./` so Bun treats each as a file path. */
export const buildWebE2eArgs = (files: ReadonlyArray<string>): ReadonlyArray<string> => ["test", ...files.map((file) => `./${file}`)];

const INSTALL_CHROMIUM = ["install", "--only-shell", "chromium"];

/** All that a test of a preview gets of a deploy's environment: where commands, settings and temporary files are. */
const INHERITED_BY_PREVIEW_TESTS = ["PATH", "HOME", "TMPDIR"];

interface Playwright {
  readonly cwd: string;
  readonly playwrightPath: string;
  readonly browsersPath: string;
}

export class WebE2eImpl extends implementing(appExpoModules.WebE2e).uses(appExpoModules.Process, FileSystem.FileSystem) implements IWebE2e {
  *run(input: { readonly files: ReadonlyArray<string> }): EffectGen<void, string> {
    if (input.files.length === 0) return;

    const { cwd, playwrightPath, browsersPath } = yield* this.findPlaywright({ neededFor: "web E2E tests (e2e/**/*.e2e.ts)" });
    const env = { PLAYWRIGHT_BROWSERS_PATH: browsersPath };

    yield* Effect.log(
      `web e2e: using Playwright at ${playwrightPath}, browsers in ${browsersPath}, running ${input.files.length} file(s):\n  ${input.files.join("\n  ")}`,
    );

    yield* pipe(
      effunct(() => this.dependencies.Process.run({ command: playwrightPath, args: INSTALL_CHROMIUM, cwd, env }))(),
      Effect.mapError((reason) => `web e2e: Playwright Chromium installation failed: ${reason}`),
    );

    yield* pipe(
      effunct(() => this.dependencies.Process.run({ command: "bun", args: buildWebE2eArgs(input.files), cwd, env }))(),
      Effect.mapError((reason) => `web e2e failed for ${input.files.join(", ")}: ${reason}`),
    );
  }

  *runOnPreview({ files, previewUrl }: { readonly files: ReadonlyArray<string>; readonly previewUrl: string }): EffectGen<void, string> {
    const { cwd, playwrightPath, browsersPath } = yield* this.findPlaywright({ neededFor: "tests of its preview (e2e/**/*.preview.ts)" });
    const environment = {
      ...Record.filter(currentEnvironment(), (_, name) => INHERITED_BY_PREVIEW_TESTS.includes(name)),
      PLAYWRIGHT_BROWSERS_PATH: browsersPath,
      [PREVIEW_URL_VARIABLE]: previewUrl,
    };
    yield* pipe(
      effunct(() => this.dependencies.Process.runIsolated({ command: playwrightPath, args: INSTALL_CHROMIUM, cwd, environment }))(),
      Effect.mapError((reason) => `Playwright Chromium installation failed: ${reason}`),
    );
    yield* this.dependencies.Process.runIsolated({ command: "bun", args: buildWebE2eArgs(files), cwd, environment });
  }

  private *findPlaywright({ neededFor }: { readonly neededFor: string }): EffectGen<Playwright, string> {
    const cwd = process.cwd();
    const playwrightPath = resolve(cwd, "node_modules", ".bin", "playwright");
    const hasPlaywright = yield* pipe(
      this.getDependency(FileSystem.FileSystem).exists(playwrightPath),
      Effect.mapError((e) => `Cannot check for ${playwrightPath}: ${e.message}`),
    );
    if (!hasPlaywright) {
      return yield* Effect.fail(`${playwrightPath} does not exist; an app with ${neededFor} must depend on "playwright" and have its dependencies installed`);
    }
    const browsersPath = Option.getOrElse(environmentVariable("PLAYWRIGHT_BROWSERS_PATH"), () => resolve(cwd, PLAYWRIGHT_BROWSERS_RELATIVE_DIR));
    return { cwd, playwrightPath, browsersPath };
  }
}
