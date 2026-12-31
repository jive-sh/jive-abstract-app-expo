import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { Git, PipelineHistory, TEST_FILE, TestSelector, findChangedFiles, type ChangedFiles, type TestSelection } from "jive-abstract-library";
import { resolve } from "node:path";
import * as ts from "typescript";
import { decodeJsonText } from "../../common/json";
import { discoverMaestroFlows, discoverWebE2eFiles, isMaestroYamlFile } from "../../e2e/conventions";
import { selectMaestroFlowsAffectedBy } from "../../e2e/maestro-graph";
import { assessAppBundleImpact } from "../../e2e/platform-impact";
import type { NativePlatform } from "../../public/manifest";
import { appExpoModules } from "../index";
import { E2eSuiteSelection, type E2ePlan, type E2eSelectionInput, type IE2eSelection, type PlatformMaestroPlan } from "./interface";

const PackageMain = Schema.Struct({ main: Schema.OptionFromOptionalKey(Schema.NonEmptyString) });
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

function toSuiteSelection(input: { readonly selection: TestSelection; readonly allFiles: ReadonlyArray<string> }): E2eSuiteSelection {
  if (input.selection._tag === "Everything") {
    return E2eSuiteSelection.Everything({ files: input.allFiles, reason: input.selection.reason });
  }
  return E2eSuiteSelection.Affected({ files: input.selection.testFiles, total: input.selection.total });
}

export class E2eSelectionImpl
  extends implementing(appExpoModules.E2eSelection).uses(Git, PipelineHistory, TestSelector, FileSystem.FileSystem)
  implements IE2eSelection
{
  *plan(input: E2eSelectionInput): EffectGen<E2ePlan, string> {
    let allFiles: ReadonlyArray<string>;
    if (Option.isSome(input.maybeAuditContext)) {
      allFiles = input.maybeAuditContext.value.trackedFiles;
    } else {
      allFiles = yield* this.dependencies.Git.listFiles();
    }
    const webFiles = discoverWebE2eFiles(allFiles);
    const nativeSuites = input.nativePlatforms.map((platform) => ({
      platform,
      flows: discoverMaestroFlows({ files: allFiles, platform }),
    }));

    const hasAnyE2e = webFiles.length > 0 || nativeSuites.some(({ flows }) => flows.length > 0);
    if (!hasAnyE2e) {
      return {
        web: E2eSuiteSelection.Empty(),
        native: nativeSuites.map(({ platform }) => ({ platform, selection: E2eSuiteSelection.Empty() })),
      };
    }

    let changed: ChangedFiles;
    if (Option.isSome(input.maybeAuditContext)) {
      changed = input.maybeAuditContext.value.changed;
    } else {
      changed = yield* pipe(
        Effect.gen(findChangedFiles),
        Effect.provideService(PipelineHistory, this.dependencies.PipelineHistory),
        Effect.provideService(Git, this.dependencies.Git),
      );
    }
    if (changed._tag === "Unavailable") {
      return {
        web: webFiles.length === 0 ? E2eSuiteSelection.Empty() : E2eSuiteSelection.Everything({ files: webFiles, reason: changed.reason }),
        native: nativeSuites.map(({ platform, flows }) => ({
          platform,
          selection: flows.length === 0 ? E2eSuiteSelection.Empty() : E2eSuiteSelection.Everything({ files: flows, reason: changed.reason }),
        })),
      };
    }

    if (changed.files.length === 0) {
      return {
        web: webFiles.length === 0 ? E2eSuiteSelection.Empty() : E2eSuiteSelection.Affected({ files: [], total: webFiles.length }),
        native: nativeSuites.map(({ platform, flows }) => ({
          platform,
          selection: flows.length === 0 ? E2eSuiteSelection.Empty() : E2eSuiteSelection.Affected({ files: [], total: flows.length }),
        })),
      };
    }

    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    const maybeMain = yield* this.readPackageMain();
    const pathAliases = yield* this.readTsconfigPaths();
    const appSourceContents = yield* this.readFiles(trackedFiles.filter((file) => !file.startsWith("e2e/") && CODE_FILE.test(file) && !TEST_FILE.test(file)));

    let web: E2eSuiteSelection = E2eSuiteSelection.Empty();
    if (webFiles.length > 0) {
      const impact = assessAppBundleImpact({
        platform: "web",
        maybeMain,
        trackedFiles,
        changedFiles: changed.files,
        fileContents: appSourceContents,
        pathAliases,
      });
      if (impact._tag === "Affected") {
        web = E2eSuiteSelection.Everything({ files: webFiles, reason: impact.reason });
      } else {
        let selected: TestSelection;
        if (Option.isSome(input.maybeAuditContext)) {
          selected = input.maybeAuditContext.value.selectAffected(webFiles);
        } else {
          selected = yield* this.dependencies.TestSelection.selectFilesAffectedBy({ changedFiles: changed.files, candidateFiles: webFiles });
        }
        web = toSuiteSelection({ selection: selected, allFiles: webFiles });
      }
    }

    const hasNativeFlows = nativeSuites.some(({ flows }) => flows.length > 0);
    const yamlContents = hasNativeFlows ? yield* this.readFiles(trackedFiles.filter(isMaestroYamlFile)) : new Map<string, string>();

    const native: Array<PlatformMaestroPlan> = [];
    for (const { platform, flows } of nativeSuites) {
      if (flows.length === 0) {
        native.push({ platform, selection: E2eSuiteSelection.Empty() });
        continue;
      }
      const impact = assessAppBundleImpact({
        platform,
        maybeMain,
        trackedFiles,
        changedFiles: changed.files,
        fileContents: appSourceContents,
        pathAliases,
      });
      if (impact._tag === "Affected") {
        native.push({ platform, selection: E2eSuiteSelection.Everything({ files: flows, reason: impact.reason }) });
      } else {
        const selected = selectMaestroFlowsAffectedBy({
          flows,
          trackedFiles,
          yamlContents,
          changedFiles: changed.files,
        });
        native.push({ platform, selection: toSuiteSelection({ selection: selected, allFiles: flows }) });
      }
    }

    return { web, native };
  }

  private *readPackageMain(): EffectGen<Option.Option<string>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const packagePath = resolve(process.cwd(), "package.json");
    const exists = yield* pipe(
      fs.exists(packagePath),
      Effect.mapError((e) => `Cannot check for ${packagePath}: ${e.message}`),
    );
    if (!exists) return Option.none();
    const text = yield* pipe(
      fs.readFileString(packagePath),
      Effect.mapError((e) => `Cannot read ${packagePath}: ${e.message}`),
    );
    const decoded = yield* decodeJsonText({
      schema: PackageMain,
      text,
      notJson: (reason) => `package.json is not valid JSON: ${reason}`,
      wrongShape: (problem) => `package.json has an unexpected main field:\n${problem}`,
    });
    return decoded.main;
  }

  private *readTsconfigPaths(): EffectGen<ReadonlyMap<string, ReadonlyArray<string>>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const tsconfigPath = resolve(process.cwd(), "tsconfig.json");
    const exists = yield* pipe(
      fs.exists(tsconfigPath),
      Effect.mapError((e) => `Cannot check for ${tsconfigPath}: ${e.message}`),
    );
    if (!exists) return new Map();
    const maybeParsed = Option.fromUndefinedOr(
      ts.getParsedCommandLineOfConfigFile(tsconfigPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }),
    );
    const maybePaths = Option.flatMap(maybeParsed, (parsed) => Option.fromUndefinedOr(parsed.options.paths));
    if (Option.isNone(maybePaths)) return new Map();
    return new Map(Object.entries(maybePaths.value));
  }

  private *readFiles(files: ReadonlyArray<string>): EffectGen<ReadonlyMap<string, string>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const contents = new Map<string, string>();
    for (const file of files) {
      const absolutePath = resolve(process.cwd(), file);
      const text = yield* pipe(
        fs.readFileString(absolutePath),
        Effect.mapError((e) => `Cannot read ${file}: ${e.message}`),
      );
      contents.set(file, text);
    }
    return contents;
  }
}
