import { Duration, Effect, FileSystem, Schedule, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { WEB_E2E_DIR, discoverPreviewTestFiles } from "../../e2e/conventions";
import { appExpoModules } from "../index";
import type { IPreviewTests } from "./interface";

/**
 * Five minutes in all for a preview that answers at once with an error. A new EAS address has answered 404 for a minute
 * (README, "How it is tested"). Its page is never an older one: the address holds the commit, and EAS doesn't replace a
 * deployment.
 */
export const READS = 31;
const READ_INTERVAL = Duration.seconds(10);
const READ_LIMIT = Duration.seconds(10);

/** For installing the browser and running every test, so one that hangs can't hold the deploy. */
const RUN_LIMIT = Duration.minutes(10);

const secondsSince = (startedAt: number): string => `${Math.round((Date.now() - startedAt) / 1000)} s`;

export class PreviewTestsImpl
  extends implementing(appExpoModules.PreviewTests).uses(appExpoModules.WebE2e, FileSystem.FileSystem, HttpClient.HttpClient)
  implements IPreviewTests
{
  *run({ previewUrl }: { readonly previewUrl: string }): EffectGen<void, string> {
    const files = yield* this.findFiles();
    if (files.length === 0) {
      yield* Effect.log("Nothing to run against the preview: the app has no e2e/**/*.preview.ts file");
      return;
    }
    const startedAt = Date.now();
    yield* pipe(
      effunct(() => this.readOnce(previewUrl))(),
      Effect.timeoutOrElse({ duration: READ_LIMIT, orElse: () => Effect.fail(`it did not answer within ${Duration.format(READ_LIMIT)}`) }),
      Effect.retry({ schedule: Schedule.spaced(READ_INTERVAL), times: READS - 1 }),
      Effect.mapError(
        (problem) =>
          `The preview is deployed, but ${previewUrl} still can't be tested after ${READS} reads, ${Duration.format(READ_INTERVAL)} apart: ${problem}`,
      ),
    );
    yield* Effect.log(`${previewUrl} answers after ${secondsSince(startedAt)}; running against it:\n  ${files.join("\n  ")}`);
    yield* pipe(
      effunct(() => this.dependencies.WebE2e.runOnPreview({ files, previewUrl }))(),
      Effect.timeoutOrElse({
        duration: RUN_LIMIT,
        orElse: () => Effect.fail(`${files.join(", ")} did not finish within ${Duration.format(RUN_LIMIT)}, so it was stopped`),
      }),
      Effect.mapError((problem) => `The preview is deployed at ${previewUrl}, but the app's test of it failed: ${problem}`),
    );
    // Not "passed": a test may have skipped itself, which bun test's own summary above says.
    yield* Effect.log(`No test of the preview failed; reaching it, installing the browser and running them took ${secondsSince(startedAt)}`);
  }

  /** Read from the folder, not from git: the deploy job gets the app's files without being sure to get its repository. */
  private *findFiles(): EffectGen<ReadonlyArray<string>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const found: ReadonlyArray<string> = yield* pipe(
      Effect.gen(function* () {
        if (!(yield* fs.exists(WEB_E2E_DIR))) return [];
        return yield* fs.readDirectory(WEB_E2E_DIR, { recursive: true });
      }),
      Effect.mapError((e) => `Cannot look for tests of the preview in ${WEB_E2E_DIR}: ${e.message}`),
    );
    return discoverPreviewTestFiles(found.map((path) => `${WEB_E2E_DIR}/${path}`));
  }

  private *readOnce(previewUrl: string): EffectGen<void, string> {
    const response = yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(previewUrl)),
      Effect.mapError((e) => `it can't be read: ${e.message}`),
    );
    if (response.status !== 200) return yield* Effect.fail(`it answered HTTP ${response.status}`);
  }
}
