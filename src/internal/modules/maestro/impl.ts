import { Effect, FileSystem, Option, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { delimiter, join } from "node:path";
import { environmentVariable } from "../../common/environment";
import { appExpoModules } from "../index";
import type { IMaestro, MaestroRunInput } from "./interface";

const MAESTRO_INSTALL_URL = "https://docs.maestro.dev/getting-started/installing-maestro";

/**
 * Builds the `maestro` CLI arguments for running `flows` on `platform`.
 * `--platform` is a Maestro global option and must precede the `test` subcommand.
 */
export function buildMaestroTestArgs(input: MaestroRunInput): ReadonlyArray<string> {
  return [
    "--platform",
    input.platform,
    "test",
    ...Option.match(input.maybeAppId, {
      onNone: () => [],
      onSome: (appId) => ["-e", `APP_ID=${appId}`],
    }),
    ...input.flows,
  ];
}

export class MaestroImpl extends implementing(appExpoModules.Maestro).uses(appExpoModules.Process, FileSystem.FileSystem) implements IMaestro {
  *runFlows(input: MaestroRunInput): EffectGen<void, string> {
    if (input.flows.length === 0) return;

    const maestroPath = yield* this.resolveMaestroBinary(input);
    const version = (yield* pipe(
      effunct(() => this.dependencies.Process.output({ command: maestroPath, args: ["--version"], cwd: process.cwd(), env: {} }))(),
      Effect.mapError((reason) => `maestro (${input.platform}): Maestro CLI at ${maestroPath} could not report its version: ${reason}`),
    )).trim();

    const appIdSummary = Option.match(input.maybeAppId, {
      onNone: () => "no APP_ID override",
      onSome: (appId) => `APP_ID=${appId}`,
    });
    yield* Effect.log(
      `maestro (${input.platform}): using ${maestroPath} (${version}), ${appIdSummary}, running ${input.flows.length} flow(s):\n  ${input.flows.join("\n  ")}`,
    );

    yield* pipe(
      effunct(() =>
        this.dependencies.Process.run({
          command: maestroPath,
          args: buildMaestroTestArgs(input),
          cwd: process.cwd(),
          env: {},
        }),
      )(),
      Effect.mapError((reason) => `maestro (${input.platform}) E2E failed for ${input.flows.join(", ")}: ${reason}`),
    );
  }

  /** Looks for `maestro` on `PATH`, then at Maestro's default install path `~/.maestro/bin/maestro`. */
  private *resolveMaestroBinary(input: MaestroRunInput): EffectGen<string, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const binaryNames = process.platform === "win32" ? ["maestro.bat", "maestro"] : ["maestro"];
    const pathDirs = Option.match(environmentVariable("PATH"), {
      onNone: () => [],
      onSome: (value) => value.split(delimiter).filter((dir) => dir !== ""),
    });
    const candidates: Array<string> = [];
    for (const dir of pathDirs) {
      for (const name of binaryNames) candidates.push(join(dir, name));
    }
    const maybeHome = environmentVariable("HOME");
    if (Option.isSome(maybeHome)) {
      for (const name of binaryNames) candidates.push(join(maybeHome.value, ".maestro", "bin", name));
    }
    for (const candidate of candidates) {
      const exists = yield* pipe(
        fs.exists(candidate),
        Effect.mapError((e) => `Cannot check for ${candidate}: ${e.message}`),
      );
      if (exists) return candidate;
    }
    const defaultLocation = Option.match(maybeHome, {
      onNone: () => "~/.maestro/bin/maestro",
      onSome: (home) => join(home, ".maestro", "bin", "maestro"),
    });
    return yield* Effect.fail(
      `Maestro CLI was not found on PATH or at ${defaultLocation}; install Maestro (${MAESTRO_INSTALL_URL}) to run ${input.platform} native E2E flows: ${input.flows.join(", ")}`,
    );
  }
}
